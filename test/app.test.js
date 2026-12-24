import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { io } from 'socket.io-client';
import { createApp } from '../lib/app.js';
import { Room } from '../lib/room.js';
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
  t.after(() => {
    sockets.forEach((s) => s.close());
    ioServer.close();
  });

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

  return { post, signup, connect };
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

  host.emit('leave');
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
