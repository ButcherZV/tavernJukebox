const MAX_TRACKS = 500;
const MAX_DURATION = 12 * 60 * 60;
// Slack so clients that are slightly behind can hear the end of a song.
const END_BUFFER_MS = 2000;
// How long the host gets to confirm a song's length before guests' figure is trusted.
const HOST_REPORT_GRACE_MS = 30_000;

/**
 * Playback state of one room. The server owns the clock; browsers only tell it
 * how long a video is (there is no key-less way to look that up server-side).
 */
export class Room {
  tracks = [];
  index = 0;
  members = new Map();
  addQueue = Promise.resolve();
  #nextTrackId = 1;
  #timer = null;

  constructor({
    id, name, adminId, adminName, tracks = [], index = 0, nextTrackId = 1,
    lastActiveAt = Date.now(), onChange = () => {},
  }) {
    Object.assign(this, { id, name, adminId, adminName, tracks, index, lastActiveAt, onChange });
    this.#nextTrackId = nextTrackId;
    this.#resetClock();
  }

  get nextTrackId() {
    return this.#nextTrackId;
  }

  get current() {
    return this.tracks[this.index] ?? null;
  }

  isAdmin(userId) {
    return userId === this.adminId;
  }

  /** Makes another listener, picked by username, the host. */
  transferHost(userId, newHostName) {
    if (!this.isAdmin(userId)) return false;
    const next = [...this.members.values()].find((m) => m.name === newHostName && m.userId !== userId);
    if (!next) return false;
    this.adminId = next.userId;
    this.adminName = next.name;
    this.#schedule();
    this.onChange(this);
    return true;
  }

  remove(userId, trackId) {
    const at = this.tracks.findIndex((track) => track.id === trackId);
    if (!this.isAdmin(userId) || at === -1) return false;
    this.tracks.splice(at, 1);
    if (at < this.index) this.index--;
    else if (at === this.index) this.#resetClock(); // the next song slides into this place
    this.onChange(this);
    return true;
  }

  join(memberId, { name, userId }) {
    this.members.set(memberId, { name, userId });
    this.#schedule();
    this.onChange(this);
  }

  leave(memberId) {
    if (!this.members.delete(memberId)) return;
    this.#schedule();
    this.#skipIfUnplayable();
    this.onChange(this);
  }

  add({ videoId, title, addedBy }) {
    if (this.tracks.length >= MAX_TRACKS) return false;
    this.tracks.push({ id: this.#nextTrackId++, videoId, title, addedBy });
    this.onChange(this);
    return true;
  }

  skip(userId, trackId) {
    if (!this.isAdmin(userId) || this.current?.id !== trackId) return false;
    this.#advance();
    return true;
  }

  reportDuration(userId, trackId, seconds, playedSeconds = 0) {
    if (this.current?.id !== trackId) return;
    if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_DURATION) return;
    if (this.reports.get(userId) === seconds) return;
    this.reports.set(userId, seconds);

    const sorted = [...this.reports.values()].sort((a, b) => a - b);
    const duration = this.reports.get(this.adminId) ?? sorted[Math.floor(sorted.length / 2)];
    const changed = duration !== this.duration;
    this.duration = duration;
    // The first reporter has already been playing for a moment; backdate the clock to match.
    this.startedAt ??= Date.now() - Math.min(Math.max(Number(playedSeconds) || 0, 0), 5) * 1000;
    this.#schedule();
    if (changed) this.onChange(this);
  }

  reportError(userId, trackId) {
    if (this.current?.id !== trackId) return;
    this.errors.add(userId);
    this.#skipIfUnplayable();
  }

  elapsed() {
    return this.startedAt === null ? null : (Date.now() - this.startedAt) / 1000;
  }

  state() {
    return {
      id: this.id,
      name: this.name,
      tracks: this.tracks,
      index: this.index,
      elapsed: this.elapsed(),
      duration: this.duration,
      host: this.adminName,
      members: this.#listeners().map((m) => ({
        name: m.name,
        isAdmin: this.isAdmin(m.userId),
      })),
    };
  }

  summary() {
    return {
      id: this.id,
      name: this.name,
      host: this.adminName,
      listeners: this.#listeners().length,
      nowPlaying: this.current?.title ?? null,
    };
  }

  dispose() {
    clearTimeout(this.#timer);
  }

  // One entry per person, however many tabs they have open.
  #listeners() {
    return [...new Map([...this.members.values()].map((m) => [m.userId, m])).values()];
  }

  #skipIfUnplayable() {
    if (!this.current || this.members.size === 0) return;
    if ([...this.members.values()].every((m) => this.errors.has(m.userId))) this.#advance();
  }

  #advance() {
    this.index++;
    this.#resetClock();
    this.onChange(this);
  }

  #resetClock() {
    clearTimeout(this.#timer);
    this.startedAt = null;
    this.duration = null;
    this.reports = new Map();
    this.errors = new Set();
  }

  #schedule() {
    clearTimeout(this.#timer);
    if (this.startedAt === null) return;

    let end = this.startedAt + this.duration * 1000 + END_BUFFER_MS;
    const hostPresent = [...this.members.values()].some((m) => this.isAdmin(m.userId));
    if (hostPresent && !this.reports.has(this.adminId)) {
      end = Math.max(end, this.startedAt + HOST_REPORT_GRACE_MS);
    }
    this.#timer = setTimeout(() => this.#advance(), Math.max(0, end - Date.now()));
  }
}
