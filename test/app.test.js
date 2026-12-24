import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { io } from 'socket.io-client';
import { createApp } from '../lib/app.js';
import { Room } from '../lib/room.js';
import { openRoomStore } from '../lib/roomStore.js';
import { openUserStore } from '../lib/users.js';
import { formatTitle, parseVideoId } from '../lib/youtube.js';

test('shows songs as "Artist - Song" without repeating the artist', () => {
  assert.equal(formatTitle('Hello', 'AdeleVEVO'), 'Adele - Hello');
  assert.equal(formatTitle('Time - Remastered', 'Pink Floyd - Topic'), 'Pink Floyd - Time - Remastered');
  assert.equal(formatTitle('Queen of Hearts', 'Queen - Topic'), 'Queen - Queen of Hearts');
  assert.equal(formatTitle('Toto - Africa', 'Some Uploader'), 'Toto - Africa');
  assert.equal(formatTitle('Toto: Africa', 'Toto'), 'Toto: Africa');
});

test('parses the usual YouTube link shapes and rejects others', () => {
  const id = 'dQw4w9WgXcQ';
  for (const url of [
    `https://www.youtube.com/watch?v=${id}&list=abc&t=10`,
    `https://youtu.be/${id}?si=xyz`,
    `youtube.com/shorts/${id}`,
    `https://music.youtube.com/watch?v=${id}`,
    `https://m.youtube.com/live/${id}`,
  ]) {
    assert.equal(parseVideoId(url), id, url);
  }
  for (const url of ['', 'hello', `https://evil.com/watch?v=${id}`, 'https://youtu.be/short']) {
    assert.equal(parseVideoId(url), null, url);
  }
});

function roomWithTwoSongs(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const room = new Room({ id: 'r', name: 'r', adminId: 'host', adminName: 'Host' });
  room.join('g', { name: 'Guest', userId: 'guest' });
  room.add({ videoId: 'a', title: 'A', addedBy: 'Guest' });
  room.add({ videoId: 'b', title: 'B', addedBy: 'Guest' });
  return room;
}

test('advances when the song ends', (t) => {
  const room = roomWithTwoSongs(t);
  room.reportDuration('guest', 1, 100);
  t.mock.timers.tick(101_000);
  assert.equal(room.index, 0);
  t.mock.timers.tick(1_000);
  assert.equal(room.index, 1);
  assert.equal(room.elapsed(), null);
});

test('a guest cannot cut a song short while the host is around', (t) => {
  const room = roomWithTwoSongs(t);
  room.join('h', { name: 'Host', userId: 'host' });
  room.reportDuration('guest', 1, 1);
  t.mock.timers.tick(5_000);
  assert.equal(room.index, 0);
  room.reportDuration('host', 1, 200);
  t.mock.timers.tick(60_000);
  assert.equal(room.index, 0);
});

test('removing songs keeps the current one playing, or moves on if it was removed', (t) => {
  const room = roomWithTwoSongs(t);
  room.add({ videoId: 'c', title: 'C', addedBy: 'Guest' });
  room.skip('host', 1);
  room.reportDuration('guest', 2, 100);

  room.remove('host', 1);
  assert.equal(room.current.id, 2);
  assert.equal(room.duration, 100);

  room.remove('host', 2);
  assert.equal(room.current.id, 3);
  assert.equal(room.elapsed(), null);
});

test('skips a video only once nobody can play it', (t) => {
  const room = roomWithTwoSongs(t);
  room.join('h', { name: 'Host', userId: 'host' });
  room.reportError('guest', 1);
  assert.equal(room.index, 0);
  room.reportError('host', 1);
  assert.equal(room.index, 1);
});

const newApp = (options) =>
  createApp({ dbFile: ':memory:', fetchTitle: async (id) => `Title ${id}`, ...options });

async function start(t, options) {
  const { server, io: ioServer } = newApp(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  const sockets = [];
  let stopped = false;
  async function stop() {
    if (stopped) return;
    stopped = true;
    sockets.forEach((s) => s.close());
    await new Promise((resolve) => ioServer.close(resolve));
  }
  t.after(stop);

  const post = (path, body, cookie = '') =>
    fetch(`${url}/api/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(body),
    });

  async function signup(username) {
    const res = await post('signup', { username, password: 'correct horse' });
    assert.equal(res.status, 200);
    return res.headers.get('set-cookie').split(';')[0];
  }

  async function connect(cookie) {
    const socket = io(url, { extraHeaders: { Cookie: cookie }, transports: ['websocket'] });
    sockets.push(socket);
    socket.on('state', (state) => (socket.state = state));
    await new Promise((resolve, reject) => {
      socket.on('connect', resolve);
      socket.on('connect_error', reject);
    });
    return socket;
  }

  return { post, signup, connect, stop };
}

const ask = (socket, event, data) => socket.timeout(2000).emitWithAck(event, data);

async function until(check) {
  for (let i = 0; i < 100 && !check(); i++) await sleep(10);
  assert.ok(check());
}

test('rooms stay in sync, keep add order and only let the host skip', async (t) => {
  const { signup, connect } = await start(t, {
    // The first song's lookup is deliberately the slowest.
    fetchTitle: async (id) => {
      await sleep(id.startsWith('a') ? 100 : 0);
      return `Title ${id}`;
    },
  });

  const host = await connect(await signup('host'));
  const guest = await connect(await signup('guest'));
  const { id } = await ask(host, 'create', { name: 'Tavern' });
  assert.deepEqual(await ask(host, 'join', { id }), { isAdmin: true });
  assert.deepEqual(await ask(guest, 'join', { id }), { isAdmin: false });

  await Promise.all(
    ['aaaaaaaaaaa', 'bbbbbbbbbbb'].map((v) => ask(host, 'add', { url: `https://youtu.be/${v}` })),
  );
  await until(() => guest.state?.tracks.length === 2);
  assert.deepEqual(guest.state.tracks.map((s) => s.videoId), ['aaaaaaaaaaa', 'bbbbbbbbbbb']);

  guest.emit('skip', { trackId: guest.state.tracks[0].id });
  await sleep(50);
  assert.equal(guest.state.index, 0);

  host.emit('skip', { trackId: host.state.tracks[0].id });
  await until(() => guest.state.index === 1 && host.state.index === 1);
});

test('the room closes when the host leaves, but not when a guest does', async (t) => {
  const { signup, connect } = await start(t);
  const host = await connect(await signup('host'));
  const guest = await connect(await signup('guest'));
  guest.on('closed', ({ id }) => (guest.closedRoom = id));
  const { id } = await ask(host, 'create', { name: 'Tavern' });
  await ask(host, 'join', { id });
  await ask(guest, 'join', { id });

  guest.emit('leave');
  assert.deepEqual(await ask(guest, 'join', { id }), { isAdmin: false });

  host.emit('leave', { close: true });
  await until(() => guest.closedRoom === id);
  assert.ok((await ask(guest, 'join', { id })).error);
});

test('the host can hand the room over, and only the host can remove songs', async (t) => {
  const { signup, connect } = await start(t);
  const host = await connect(await signup('host'));
  const guest = await connect(await signup('guest'));
  const { id } = await ask(host, 'create', { name: 'Tavern' });
  await ask(host, 'join', { id });
  await ask(guest, 'join', { id });
  await ask(host, 'add', { url: 'https://youtu.be/aaaaaaaaaaa' });
  await until(() => guest.state?.tracks.length === 1);
  const [{ id: trackId }] = guest.state.tracks;

  guest.emit('remove', { trackId });
  assert.ok((await ask(host, 'leave', { newHost: 'nobody' })).error);
  assert.equal(guest.state.tracks.length, 1);

  assert.deepEqual(await ask(host, 'leave', { newHost: 'guest' }), {});
  await until(() => guest.state.host === 'guest' && guest.state.members.length === 1);
  guest.emit('remove', { trackId });
  await until(() => guest.state.tracks.length === 0);
});

test('only logged-in users get in, and logging out ends their live connection', async (t) => {
  const { post, signup, connect } = await start(t);
  await assert.rejects(connect(''), /Please log in/);

  const cookie = await signup('Jaina');
  assert.equal((await post('signup', { username: 'jaina', password: 'another pass' })).status, 409);
  assert.equal((await post('login', { username: 'Jaina', password: 'wrong password' })).status, 401);

  const socket = await connect(cookie);
  await post('logout', {}, cookie);
  await until(() => socket.disconnected);
  await assert.rejects(connect(cookie), /Please log in/);
});

test('a failed captcha blocks sign-up and log-in', async (t) => {
  const { post } = await start(t, { verifyCaptcha: async (token) => token === 'human' });
  const account = { username: 'Thrall', password: 'correct horse' };
  assert.equal((await post('signup', { ...account, captcha: 'bot' })).status, 403);
  assert.equal((await post('signup', { ...account, captcha: 'human' })).status, 200);
  assert.equal((await post('login', account)).status, 403);
});

test('limits how fast one user can add songs', async (t) => {
  const { signup, connect } = await start(t);
  const socket = await connect(await signup('Spammer'));
  const { id } = await ask(socket, 'create', { name: 'Tavern' });
  await ask(socket, 'join', { id });
  const add = () => ask(socket, 'add', { url: 'https://youtu.be/aaaaaaaaaaa' });
  for (let i = 0; i < 15; i++) assert.equal((await add()).error, undefined);
  assert.ok((await add()).error);
});

function temporaryDatabase(t, apps) {
  const dir = mkdtempSync(join(tmpdir(), 'jukebox-test-'));
  const file = join(dir, 'test.db');
  t.after(async () => {
    for (const app of apps) await app.stop();
    for (const suffix of ['', '-journal', '-wal', '-shm']) rmSync(file + suffix, { force: true });
    rmdirSync(dir);
  });
  return file;
}

test('a brief host disconnect preserves the room, playlist and host role', async (t) => {
  const { signup, connect } = await start(t);
  const cookie = await signup('host');
  const host = await connect(cookie);
  const returning = await connect(cookie);
  returning.on('rooms', (rooms) => (returning.rooms = rooms));
  const { id } = await ask(host, 'create', { name: 'Tavern' });
  await ask(host, 'join', { id });
  await ask(host, 'add', { url: 'https://youtu.be/aaaaaaaaaaa' });
  assert.ok((await ask(host, 'leave', {})).error);
  host.disconnect();
  await until(() => returning.rooms?.some((room) => room.id === id && room.listeners === 0));
  assert.deepEqual(await ask(returning, 'join', { id }), { isAdmin: true });
  await until(() => returning.state?.tracks.length === 1);
  assert.equal(returning.state.tracks[0].videoId, 'aaaaaaaaaaa');
});

test('restart restores room, transferred host, playlist and current song from the beginning', async (t) => {
  const apps = [];
  const dbFile = temporaryDatabase(t, apps);
  const first = await start(t, { dbFile });
  apps.push(first);
  const hostCookie = await first.signup('host');
  const guestCookie = await first.signup('guest');
  const host = await first.connect(hostCookie);
  const guest = await first.connect(guestCookie);
  const { id } = await ask(host, 'create', { name: 'Tavern' });
  await ask(host, 'join', { id });
  await ask(guest, 'join', { id });
  await ask(host, 'add', { url: 'https://youtu.be/aaaaaaaaaaa' });
  await ask(host, 'add', { url: 'https://youtu.be/bbbbbbbbbbb' });
  await ask(host, 'add', { url: 'https://youtu.be/ccccccccccc' });
  await until(() => guest.state?.tracks.length === 3);
  host.emit('remove', { trackId: 3 });
  await until(() => guest.state.tracks.length === 2);
  host.emit('skip', { trackId: 1 });
  await until(() => guest.state.index === 1);
  guest.emit('duration', { trackId: 2, seconds: 200, played: 5 });
  await until(() => guest.state.elapsed !== null);
  const oldServerId = guest.state.serverId;
  assert.deepEqual(await ask(host, 'leave', { newHost: 'guest' }), {});
  await first.stop();

  const second = await start(t, { dbFile });
  apps.push(second);
  const restored = await second.connect(guestCookie);
  assert.deepEqual(await ask(restored, 'join', { id }), { isAdmin: true });
  await until(() => restored.state?.tracks.length === 2);
  assert.equal(restored.state.host, 'guest');
  assert.equal(restored.state.index, 1);
  assert.equal(restored.state.elapsed, null);
  assert.equal(restored.state.duration, null);
  assert.notEqual(restored.state.serverId, oldServerId);
  await ask(restored, 'add', { url: 'https://youtu.be/ddddddddddd' });
  await until(() => restored.state.tracks.length === 3);
  assert.deepEqual(restored.state.tracks.map((track) => track.id), [1, 2, 4]);

  assert.deepEqual(await ask(restored, 'leave', { close: true }), {});
  await second.stop();
  const third = await start(t, { dbFile });
  apps.push(third);
  const returning = await third.connect(hostCookie);
  assert.equal((await ask(returning, 'join', { id })).error, 'That room no longer exists.');
});

test('an empty room expires after exactly ten minutes', async (t) => {
  const apps = [];
  const dbFile = temporaryDatabase(t, apps);
  const users = openUserStore(dbFile);
  const host = await users.createUser('host', 'correct horse');
  const store = openRoomStore(users.db);
  const now = Date.now();
  store.save(new Room({ id: 'room', name: 'Tavern', adminId: host.id, adminName: host.username, lastActiveAt: now }));
  store.save(new Room({
    id: 'expired', name: 'Expired', adminId: host.id, adminName: host.username,
    lastActiveAt: now - 600_000,
  }));
  const interrupted = new Room({
    id: 'interrupted', name: 'Interrupted', adminId: host.id, adminName: host.username,
    lastActiveAt: now - 599_000,
  });
  interrupted.join('socket', { userId: host.id, name: host.username });
  store.save(interrupted);
  users.close();

  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now });
  const { server, io: ioServer } = newApp({ dbFile });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const db = new DatabaseSync(dbFile);
  let stopped = false;
  apps.push({ async stop() {
    if (stopped) return;
    stopped = true;
    db.close();
    await new Promise((resolve) => ioServer.close(resolve));
  } });
  const exists = (id) => Boolean(db.prepare('SELECT id FROM rooms WHERE id = ?').get(id));
  assert.equal(exists('expired'), false);
  t.mock.timers.tick(15_999);
  assert.equal(exists('interrupted'), true);
  t.mock.timers.tick(1);
  assert.equal(exists('interrupted'), false);
  t.mock.timers.tick(583_999);
  assert.equal(exists('room'), true);
  t.mock.timers.tick(1);
  assert.equal(exists('room'), false);
  await apps[0].stop();
});
