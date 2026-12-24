import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

export const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const SCRYPT = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };

const derive = promisify(scrypt);
const hashPassword = (password, salt) => derive(password, salt, 64, SCRYPT);
// Only a digest of each session token is stored, so a leaked database can't be used to log in.
export const sessionId = (token) => createHash('sha256').update(token).digest('hex');

export function openUserStore(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      salt BLOB NOT NULL,
      password_hash BLOB NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
  `);

  const findByName = db.prepare('SELECT * FROM users WHERE username = ?');
  const insertUser = db.prepare(
    `INSERT INTO users (username, salt, password_hash, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (username) DO NOTHING RETURNING id, username`,
  );
  const insertSession = db.prepare('INSERT INTO sessions VALUES (?, ?, ?)');
  const findSession = db.prepare(
    `SELECT users.id, users.username FROM sessions JOIN users ON users.id = sessions.user_id
     WHERE sessions.id = ? AND sessions.expires_at > ?`,
  );
  const deleteSession = db.prepare('DELETE FROM sessions WHERE id = ?');
  const deleteExpired = db.prepare('DELETE FROM sessions WHERE expires_at <= ?');

  return {
    db,
    /** Resolves to the new user, or null if the name is taken. */
    async createUser(username, password) {
      const salt = randomBytes(16);
      const hash = await hashPassword(password, salt);
      return insertUser.get(username, salt, hash, Date.now()) ?? null;
    },
    async checkPassword(username, password) {
      const user = findByName.get(username);
      // Hash even for unknown names, so response time doesn't reveal which accounts exist.
      const hash = await hashPassword(password, user?.salt ?? randomBytes(16));
      if (!user || !timingSafeEqual(hash, user.password_hash)) return null;
      return { id: user.id, username: user.username };
    },
    createSession(userId) {
      deleteExpired.run(Date.now());
      const token = randomBytes(32).toString('base64url');
      insertSession.run(sessionId(token), userId, Date.now() + SESSION_MS);
      return token;
    },
    findUser: (id) => findSession.get(id, Date.now()) ?? null,
    deleteSession: (id) => deleteSession.run(id),
    close: () => db.close(),
  };
}
