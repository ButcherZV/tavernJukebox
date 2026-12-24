import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server } from 'socket.io';
import { authRouter, sessionFromCookies } from './auth.js';
import { createCaptchaVerifier } from './captcha.js';
import { createLimiter } from './rateLimit.js';
import { Room } from './room.js';
import { openRoomStore } from './roomStore.js';
import { openUserStore } from './users.js';
import { fetchTitle as defaultFetchTitle, parseVideoId } from './youtube.js';

const MAX_ROOMS = 100;
const EMPTY_ROOM_TTL_MS = 10 * 60 * 1000;
const ACTIVITY_CHECKPOINT_MS = 15 * 1000;

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const clean = (value, max) =>
  typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';

// Cross-site pages must not be able to open a socket with a visitor's cookie.
function sameOrigin({ headers }) {
  if (!headers.origin) return true;
  try {
    return new URL(headers.origin).host === headers.host;
  } catch {
    return false;
  }
}

export function createApp({
  fetchTitle = defaultFetchTitle,
  dbFile = path('../data/jukebox.db'),
  recaptcha,
  verifyCaptcha = recaptcha && createCaptchaVerifier(recaptcha),
  secureCookies = false,
  trustProxy = 0,
} = {}) {
  const users = openUserStore(dbFile);
  const roomStore = openRoomStore(users.db);
  const app = express();
  app.set('trust proxy', trustProxy);
  app.use(
    '/api',
    authRouter({
      users,
      siteKey: recaptcha?.siteKey,
      verifyCaptcha,
      secureCookies,
      onLogout: (id) => {
        io.in(`session:${id}`).emit('unauthorized');
        io.in(`session:${id}`).disconnectSockets();
      },
    }),
  );
  app.use(express.static(path('../public')));
  for (const font of ['cinzel', 'marcellus']) {
    app.use(`/fonts/${font}`, express.static(path(`../node_modules/@fontsource/${font}`)));
  }

  const server = createServer(app);
  const io = new Server(server, {
    maxHttpBufferSize: 10_000,
    allowRequest: (req, callback) => callback(null, sameOrigin(req)),
  });
  const rooms = new Map();
  const expiries = new Map();
  const serverId = randomBytes(16).toString('hex');
  const mayCreateRoom = createLimiter(3, 10 * 60 * 1000);
  const mayAddSong = createLimiter(15, 5 * 60 * 1000);

  const roomList = () => [...rooms.values()].map((room) => room.summary());
  const publishRooms = () => io.emit('rooms', roomList());
  const roomState = (room) => ({ ...room.state(), serverId });

  function onRoomChange(room) {
    if (rooms.get(room.id) !== room) return;
    if (room.members.size > 0) room.lastActiveAt = Date.now();
    roomStore.save(room);
    io.to(room.id).emit('state', roomState(room));
    publishRooms();
  }

  function scheduleExpiry(room) {
    clearTimeout(expiries.get(room.id));
    if (room.members.size > 0) return;
    const timer = setTimeout(() => {
      roomStore.remove(room.id);
      room.dispose();
      rooms.delete(room.id);
      expiries.delete(room.id);
      publishRooms();
    }, Math.max(0, room.lastActiveAt + EMPTY_ROOM_TTL_MS - Date.now()));
    timer.unref();
    expiries.set(room.id, timer);
  }

  for (const saved of roomStore.load()) {
    // A crash can happen between checkpoints; don't expire a formerly connected room early.
    if (saved.wasConnected) {
      saved.lastActiveAt = Math.min(Date.now(), saved.lastActiveAt + ACTIVITY_CHECKPOINT_MS);
    }
    if (saved.lastActiveAt + EMPTY_ROOM_TTL_MS <= Date.now()) {
      roomStore.remove(saved.id);
      continue;
    }
    const room = new Room({ ...saved, onChange: onRoomChange });
    rooms.set(room.id, room);
    roomStore.save(room);
    scheduleExpiry(room);
  }

  const activityCheckpoint = setInterval(() => {
    for (const room of rooms.values()) {
      if (room.members.size === 0) continue;
      room.lastActiveAt = Date.now();
      roomStore.save(room);
    }
  }, ACTIVITY_CHECKPOINT_MS);
  activityCheckpoint.unref();

  io.use((socket, next) => {
    const session = sessionFromCookies(socket.handshake.headers.cookie);
    const user = session && users.findUser(session);
    if (!user) return next(new Error('Please log in'));
    Object.assign(socket.data, { session, userId: user.id, name: user.username, room: null });
    next();
  });

  io.on('connection', (socket) => {
    const { session, userId, name } = socket.data;
    const reply = (ack, payload) => typeof ack === 'function' && ack(payload);
    socket.join(`session:${session}`);

    // Re-check on every action: the login may have expired since the socket connected.
    socket.use((packet, next) => {
      if (users.findUser(session)) return next();
      socket.emit('unauthorized');
      socket.disconnect(true);
    });

    function leaveRoom() {
      const { room } = socket.data;
      if (!room) return;
      socket.data.room = null;
      socket.leave(room.id);
      if (room.members.size === 1) room.lastActiveAt = Date.now();
      room.leave(socket.id);
      scheduleExpiry(room);
    }

    function closeRoom(room) {
      roomStore.remove(room.id);
      socket.to(room.id).emit('closed', { id: room.id });
      for (const memberId of room.members.keys()) {
        const member = io.sockets.sockets.get(memberId);
        if (!member) continue;
        member.data.room = null;
        member.leave(room.id);
      }
      room.dispose();
      clearTimeout(expiries.get(room.id));
      expiries.delete(room.id);
      rooms.delete(room.id);
      publishRooms();
    }

    socket.emit('rooms', roomList());

    socket.on('create', (data, ack) => {
      const roomName = clean(data?.name, 40);
      if (!roomName) return reply(ack, { error: 'Give your room a name.' });
      if (rooms.size >= MAX_ROOMS) return reply(ack, { error: 'Too many rooms, join one instead.' });

      if (!mayCreateRoom(userId)) {
        return reply(ack, { error: "You're creating rooms too fast. Try again in a few minutes." });
      }

      const id = randomBytes(5).toString('hex');
      const room = new Room({
        id,
        name: roomName,
        adminId: userId,
        adminName: name,
        onChange: onRoomChange,
      });
      rooms.set(id, room);
      roomStore.save(room);
      scheduleExpiry(room);
      publishRooms();
      reply(ack, { id });
    });

    socket.on('join', (data, ack) => {
      const room = rooms.get(data?.id);
      if (!room) return reply(ack, { error: 'That room no longer exists.' });
      leaveRoom();
      socket.data.room = room;
      socket.join(room.id);
      reply(ack, { isAdmin: room.isAdmin(userId) });
      room.join(socket.id, { name, userId });
      scheduleExpiry(room);
    });

    // A host who leaves on purpose either hands the room over or closes it.
    // A dropped connection or reload does neither.
    socket.on('leave', (data, ack) => {
      const { room } = socket.data;
      if (!room?.isAdmin(userId)) {
        leaveRoom();
      } else if (data?.close === true) {
        closeRoom(room);
      } else if (data?.newHost && room.transferHost(userId, data.newHost)) {
        leaveRoom();
      } else {
        return reply(ack, { error: data?.newHost
          ? 'That user is no longer in the room.'
          : 'Choose whether to close the room or transfer hosting.' });
      }
      reply(ack, {});
    });
    socket.on('disconnect', leaveRoom);
    socket.on('remove', (data) => socket.data.room?.remove(userId, data?.trackId));

    socket.on('sync', () => {
      if (socket.data.room) socket.emit('state', roomState(socket.data.room));
    });

    socket.on('add', (data, ack) => {
      const { room } = socket.data;
      if (!room) return reply(ack, { error: 'Join a room first.' });
      const videoId = parseVideoId(data?.url);
      if (!videoId) return reply(ack, { error: "That doesn't look like a YouTube video link." });

      if (!mayAddSong(userId)) {
        return reply(ack, { error: "You're adding songs too fast. Try again in a few minutes." });
      }

      // Chained so songs keep the order they were submitted in, even if title lookups don't.
      const title = fetchTitle(videoId);
      room.addQueue = room.addQueue.then(async () => {
        const resolved = await title;
        if (resolved === null) {
          return reply(ack, { error: 'That video is private, missing or cannot be embedded.' });
        }
        const added = room.add({ videoId, title: resolved, addedBy: name });
        reply(ack, added ? {} : { error: 'This playlist is full.' });
      });
    });

    socket.on('skip', (data) => socket.data.room?.skip(userId, data?.trackId));
    socket.on('duration', (data) =>
      socket.data.room?.reportDuration(userId, data?.trackId, data?.seconds, data?.played),
    );
    socket.on('playbackError', (data) => socket.data.room?.reportError(userId, data?.trackId));
  });

  server.on('close', () => {
    clearInterval(activityCheckpoint);
    for (const timer of expiries.values()) clearTimeout(timer);
    for (const room of rooms.values()) room.dispose();
    users.close();
  });

  return { server, io };
}
