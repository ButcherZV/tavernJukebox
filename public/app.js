'use strict';

const $ = (id) => document.getElementById(id);
const params = () => new URLSearchParams(location.search);
const UNLOCK_LABEL = 'Click to listen';
const TAP_LABEL = 'Now tap the video above';

const socket = io({ autoConnect: false });
let roomId = params().get('room');
let state = null;
let stateReceivedAt = 0;
let isAdmin = false;
let loggedIn = false;
let signingUp = false;
let captchaKey = null;

let player = null;
let playerReady = false;
let loadedTrackId = null;
let failedTrackId = null;
let reportedDuration = null;
let aligned = false;
let stalledSince = null;
let muted = localStorage.getItem('muted') === 'true';
let noticeTimer;
let toastTimer;
let scrolledTo;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function notify(message) {
  $('notice').textContent = message;
  $('notice').hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => ($('notice').hidden = true), 6000);
}

function toast(message) {
  $('toast').textContent = message;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($('toast').hidden = true), 3000);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // The clipboard API is missing over plain http on a LAN address.
    const area = el('textarea');
    area.value = text;
    document.body.append(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    return copied;
  }
}

function show(view) {
  for (const id of ['login', 'lobby', 'room']) $(id).hidden = id !== view;
}

/* ---------- Accounts ---------- */

async function api(path, body) {
  const res = await fetch(`/api/${path}`, body && {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

function loadCaptcha(key) {
  captchaKey = key;
  if (!key) return;
  const script = document.createElement('script');
  script.src = `https://www.google.com/recaptcha/api.js?render=${encodeURIComponent(key)}`;
  document.head.append(script);
}

/** A fresh reCAPTCHA v3 token; they expire quickly, so one is fetched per submit. */
async function captchaToken(action) {
  if (!captchaKey) return undefined;
  if (!window.grecaptcha) {
    throw new Error('reCAPTCHA did not load. Check your connection or ad blocker.');
  }
  await new Promise((resolve) => grecaptcha.ready(resolve));
  return grecaptcha.execute(captchaKey, { action });
}

function showLogin(signup) {
  signingUp = signup;
  const invited = Boolean(roomId);
  $('login-title').textContent = invited ? "You've been invited!" : 'Who goes there?';
  $('login-hint').textContent = `${signup ? 'Create an account' : 'Log in'} to ${invited ? 'join the party' : 'step inside'}.`;
  $('tab-login').setAttribute('aria-pressed', !signup);
  $('tab-signup').setAttribute('aria-pressed', signup);
  $('login-submit').textContent = signup ? 'Create Account' : 'Enter World';
  $('password').autocomplete = signup ? 'new-password' : 'current-password';
  $('confirm').hidden = $('confirm').disabled = !signup;
  $('login-error').textContent = '';
  show('login');
}

function startSession(username) {
  loggedIn = true;
  $('whoami').textContent = username;
  $('account').hidden = false;
  $('login-form').reset();
  socket.connect();
  loadYouTubeApi();
}

async function boot() {
  try {
    const [config, me] = await Promise.all([api('config'), api('me')]);
    loadCaptcha(config.recaptchaSiteKey);
    if (me.username) startSession(me.username);
    else showLogin(false);
  } catch {
    notify('Could not reach the server. Reload the page to try again.');
  }
}

/* ---------- Rooms ---------- */

function join(id) {
  socket.emit('join', { id }, (res) => {
    if (res.error) {
      notify(res.error);
      exitRoom();
      history.replaceState(null, '', '/');
      return;
    }
    isAdmin = res.isAdmin;
    show('room');
    createPlayer();
  });
}

function enterRoom(id) {
  roomId = id;
  state = null;
  history.pushState(null, '', `?room=${id}`);
  join(id);
}

function exitRoom() {
  roomId = null;
  state = null;
  isAdmin = false;
  $('leave-dialog').close();
  $('toast').hidden = true;
  show('lobby');
  tick();
}

function renderRooms(rooms) {
  $('room-list').replaceChildren(
    ...rooms.map((room) => {
      const info = el('div');
      info.append(
        el('strong', room.name),
        el('small', `Host: ${room.host} · ${room.listeners} listening`),
        el('small', room.nowPlaying ? `♪ ${room.nowPlaying}` : 'Silence…'),
      );
      const button = el('button', 'Join');
      button.addEventListener('click', () => enterRoom(room.id));
      const item = el('li');
      item.append(info, button);
      return item;
    }),
  );
  $('no-rooms').hidden = rooms.length > 0;
}

function renderRoom() {
  const current = state.tracks[state.index];
  // Hosting can be handed over while we're in the room.
  isAdmin = state.host === $('whoami').textContent;
  $('room-title').textContent = state.name;
  $('playlist').replaceChildren(
    ...state.tracks.map((track, i) => {
      const item = el('li', undefined, i < state.index ? 'played' : i === state.index ? 'current' : '');
      const info = el('div');
      info.append(el('strong', track.title), el('small', `Added by ${track.addedBy}`));
      item.append(el('span', String(i + 1), 'number'), info);
      if (isAdmin) {
        const button = el('button', '✕', 'remove');
        button.type = 'button';
        button.title = 'Remove song';
        button.setAttribute('aria-label', `Remove ${track.title}`);
        button.addEventListener('click', () => socket.emit('remove', { trackId: track.id }));
        item.append(button);
      }
      return item;
    }),
  );
  $('empty-playlist').hidden = state.tracks.length > 0;
  // Follow the music when the song changes, without fighting someone who is scrolling.
  const playing = $('playlist').querySelector('.current');
  const key = `${state.id}:${current?.id}`;
  if (playing && key !== scrolledTo) {
    scrolledTo = key;
    $('playlist').scrollTop = playing.offsetTop - playing.offsetHeight;
  }
  $('party-title').textContent = `Party (${state.members.length})`;
  $('party').replaceChildren(
    ...state.members.map((m) => el('li', m.isAdmin ? `👑 ${m.name}` : m.name, m.isAdmin ? 'gold' : '')),
  );
  $('now-playing').textContent = current ? current.title : '';
  $('stage').classList.toggle('empty', !current);
  $('skip').hidden = !isAdmin || !current;
  if ($('leave-dialog').open) {
    if (isAdmin) listNewHosts();
    else $('leave-dialog').close();
  }
}

/* ---------- Leaving ---------- */

let afterLeave;

function listNewHosts() {
  const others = state.members.map((m) => m.name).filter((name) => name !== $('whoami').textContent);
  const chosen = $('new-host').value;
  $('new-host').replaceChildren(
    ...(others.length ? others.map((name) => new Option(name)) : [new Option('No one else is here', '')]),
  );
  if (others.includes(chosen)) $('new-host').value = chosen;
  $('new-host').disabled = $('leave-transfer').disabled = !others.length;
}

function leaveNow() {
  history.pushState(null, '', '/');
  exitRoom();
  afterLeave?.();
}

function leaveGuest(onSuccess, onFailure = () => {}) {
  if (!socket.connected) {
    notify('Reconnect before leaving the room.');
    onFailure();
    return;
  }
  socket.timeout(5000).emit('leave', {}, (error, res) => {
    if (error || res.error) {
      notify(res?.error ?? 'Could not leave the room. Please try again.');
      onFailure();
      return;
    }
    onSuccess();
  });
}

/** Guests leave at once; the host has to choose what happens to the room. */
function requestLeave(then) {
  afterLeave = then;
  if (!state) return notify('Waiting for the room to reconnect. Please try again.');
  if (isAdmin) {
    listNewHosts();
    $('leave-dialog').showModal();
  } else {
    leaveGuest(leaveNow);
  }
}

async function logout() {
  // Disconnect first, or the server's "unauthorized" reload can beat the redirect below.
  socket.disconnect();
  try {
    await api('logout', {});
    location.assign('/');
  } catch {
    socket.connect();
    notify('Could not log out. Please try again.');
  }
}

/* ---------- Player ---------- */

function loadYouTubeApi() {
  if (document.querySelector('script[src*="iframe_api"]')) return;
  const script = document.createElement('script');
  script.src = 'https://www.youtube.com/iframe_api';
  script.onerror = () => notify('Could not load the YouTube player. Check your connection or ad blocker.');
  document.head.append(script);
}

window.onYouTubeIframeAPIReady = () => createPlayer();

function createPlayer() {
  if (player || !window.YT?.Player || $('room').hidden) return;
  player = new YT.Player('player', {
    width: '100%',
    height: '100%',
    playerVars: {
      autoplay: 1,
      controls: 0,
      disablekb: 1,
      fs: 0,
      rel: 0,
      iv_load_policy: 3,
      playsinline: 1,
      origin: location.origin,
    },
    events: {
      onReady: () => {
        playerReady = true;
        player.getIframe().tabIndex = -1;
        applyVolume();
        tick();
      },
      onStateChange: () => tick(),
      onAutoplayBlocked: () => ($('unlock').hidden = false),
      onError: ({ data }) => {
        const track = state?.tracks[state.index];
        if (!track || ![2, 5, 100, 101, 150].includes(data)) return;
        failedTrackId = track.id;
        notify("This video can't be played in your browser.");
        // 5 means this browser's player failed; the video itself may be fine, so don't ask to skip it.
        if (data !== 5) socket.emit('playbackError', { trackId: track.id });
      },
    },
  });
}

/** Seconds into the current song according to the server, or null if not started. */
function position() {
  if (!state || state.elapsed === null) return null;
  return state.elapsed + (performance.now() - stateReceivedAt) / 1000;
}

function hideUnlock() {
  stalledSince = null;
  $('unlock').hidden = true;
  $('unlock').textContent = UNLOCK_LABEL;
  $('stage').classList.remove('tappable');
}

/** Keeps the local player matched to the room. Runs often and is safe to repeat. */
function tick() {
  const track = state?.tracks[state.index];
  renderCastbar(track);
  if (!playerReady) return;

  if (!track) {
    if (loadedTrackId !== null) player.stopVideo();
    loadedTrackId = null;
    hideUnlock();
    return;
  }

  if (loadedTrackId !== track.id) {
    loadedTrackId = track.id;
    reportedDuration = null;
    aligned = false;
    hideUnlock();
    player.loadVideoById({ videoId: track.videoId, startSeconds: position() ?? 0 });
    return;
  }

  const playerState = player.getPlayerState();
  if (playerState === YT.PlayerState.PLAYING) {
    hideUnlock();
    const duration = Math.round(player.getDuration());
    if (player.getVideoData().video_id !== track.videoId || !duration) return;
    if (duration !== reportedDuration) {
      reportedDuration = duration;
      socket.emit('duration', { trackId: track.id, seconds: duration, played: player.getCurrentTime() });
    }
    const target = position();
    if (target === null || target >= duration - 2) return;
    // Loading leaves a newcomer slightly behind, so catch up closely once. After that only
    // correct larger drift, or slow connections would stutter from constant seeking.
    if (Math.abs(player.getCurrentTime() - target) > (aligned ? 2 : 0.5)) player.seekTo(target, true);
    aligned = true;
  } else if (playerState !== YT.PlayerState.ENDED && failedTrackId !== track.id) {
    // Pausing isn't allowed: media keys and the like get overridden.
    if (playerState === YT.PlayerState.PAUSED) player.playVideo();
    stalledSince ??= performance.now();
    if (performance.now() - stalledSince > 3000) $('unlock').hidden = false;
  }
}

function formatTime(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function renderCastbar(track) {
  const duration = track ? state.duration : null;
  const elapsed = duration ? Math.min(position(), duration) : 0;
  $('castbar-fill').style.width = duration ? `${(elapsed / duration) * 100}%` : '0';
  $('castbar-time').textContent = duration
    ? `${formatTime(elapsed)} / ${formatTime(duration)}`
    : track ? 'Casting…' : '';
}

function applyVolume() {
  $('mute').textContent = muted ? 'Unmute' : 'Mute';
  if (!playerReady) return;
  player.setVolume(Number($('volume').value));
  if (muted) player.mute();
  else player.unMute();
}

/* ---------- Events ---------- */

$('volume').value = localStorage.getItem('volume') ?? '80';
applyVolume();

$('tab-login').addEventListener('click', () => showLogin(false));
$('tab-signup').addEventListener('click', () => showLogin(true));

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const username = $('username').value.trim();
  const password = $('password').value;
  if (signingUp && password !== $('confirm').value) {
    $('login-error').textContent = "The passwords don't match.";
    return;
  }
  const action = signingUp ? 'signup' : 'login';
  $('login-submit').disabled = true;
  $('login-error').textContent = '';
  try {
    await api(action, { username, password, captcha: await captchaToken(action) });
    const me = await api('me');
    if (!me.username) throw new Error('Your browser did not keep the login. Use https and allow cookies.');
    startSession(me.username);
  } catch (error) {
    $('login-error').textContent = error.message;
  } finally {
    $('login-submit').disabled = false;
  }
});

$('logout').addEventListener('click', () => {
  if (roomId) requestLeave(logout);
  else logout();
});

$('leave-close').addEventListener('click', () => {
  if (!socket.connected) return notify('Reconnect before closing the room.');
  socket.timeout(5000).emit('leave', { close: true }, (error, res) => {
    if (error || res.error) return notify(res?.error ?? 'Could not close the room. Please try again.');
    leaveNow();
  });
});

$('leave-transfer').addEventListener('click', () => {
  if (!socket.connected) return notify('Reconnect before transferring the room.');
  socket.timeout(5000).emit('leave', { newHost: $('new-host').value }, (error, res) => {
    if (error || res.error) return notify(res?.error ?? 'Could not hand over the room. Please try again.');
    leaveNow();
  });
});

$('leave-cancel').addEventListener('click', () => $('leave-dialog').close());

$('create-form').addEventListener('submit', (event) => {
  event.preventDefault();
  socket.emit('create', { name: $('room-name').value }, (res) => {
    if (res.error) return notify(res.error);
    $('room-name').value = '';
    enterRoom(res.id);
  });
});

$('add-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const input = $('song-url');
  const url = input.value;
  input.value = '';
  socket.emit('add', { url }, (res) => {
    if (!res.error) return;
    notify(res.error);
    input.value ||= url;
  });
});

$('leave').addEventListener('click', () => requestLeave());

$('share').addEventListener('click', async () => {
  const link = `${location.origin}/?room=${roomId}`;
  if (!(await copyText(link))) {
    window.prompt('Copy this invite link:', link);
    return;
  }
  const local = ['localhost', '127.0.0.1'].includes(location.hostname);
  toast(local ? 'Link copied! (localhost links only work on this computer)' : 'Link copied!');
});

$('skip').addEventListener('click', () => {
  const track = state?.tracks[state.index];
  if (track) socket.emit('skip', { trackId: track.id });
});

$('unlock').addEventListener('click', () => {
  applyVolume();
  const target = position();
  if (target !== null) player.seekTo(target, true);
  player.playVideo();
  // Some mobile browsers only accept a tap on the video itself, so let one through.
  setTimeout(() => {
    if ($('unlock').hidden) return;
    $('unlock').textContent = TAP_LABEL;
    $('stage').classList.add('tappable');
  }, 2500);
});

$('mute').addEventListener('click', () => {
  muted = !muted;
  localStorage.setItem('muted', muted);
  applyVolume();
});

$('volume').addEventListener('input', () => {
  muted = false;
  localStorage.setItem('muted', muted);
  localStorage.setItem('volume', $('volume').value);
  applyVolume();
});

window.addEventListener('popstate', () => {
  if (!loggedIn) {
    roomId = params().get('room');
    return;
  }
  const id = params().get('room');
  if (id) {
    roomId = id;
    state = null;
    tick(); // Track ids repeat between rooms, so unload the old room's song first.
    join(id);
  } else if (!roomId) {
    show('lobby');
  } else if (isAdmin || !state) {
    // Back button: stay in the room and ask first.
    history.pushState(null, '', `?room=${roomId}`);
    requestLeave();
  } else {
    leaveGuest(exitRoom, () => history.replaceState(null, '', `?room=${roomId}`));
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden || !loggedIn) return;
  if (socket.connected) socket.emit('sync');
  else socket.connect();
});

socket.on('connect', () => {
  $('notice').hidden = true;
  if (roomId) join(roomId);
  else show('lobby');
});
socket.on('disconnect', (reason) => {
  if (reason !== 'io client disconnect') notify('Connection lost. Reconnecting…');
});
socket.on('connect_error', (error) => {
  if (error.message === 'Please log in') location.reload();
  else notify(`Could not connect: ${error.message}`);
});
// The login ended (logged out in another tab, or expired): back to the login screen.
socket.on('unauthorized', () => location.reload());
socket.on('rooms', renderRooms);
socket.on('closed', ({ id }) => {
  if (id !== roomId) return;
  history.replaceState(null, '', '/');
  exitRoom();
  notify('The host closed the room.');
});
socket.on('state', (next) => {
  if (next.id !== roomId) return;
  if (state && next.serverId !== state.serverId) loadedTrackId = null;
  state = next;
  stateReceivedAt = performance.now();
  renderRoom();
  tick();
});

setInterval(tick, 500);
boot();
