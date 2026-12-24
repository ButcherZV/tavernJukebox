import express from 'express';
import { createLimiter } from './rateLimit.js';
import { SESSION_MS, sessionId } from './users.js';

const COOKIE = 'sid';
const USERNAME = /^[A-Za-z0-9_-]{3,24}$/;
const MINUTE = 60_000;

/** The id of the session named in a Cookie header, if any. */
export function sessionFromCookies(header = '') {
  const match = header.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]+)`));
  return match ? sessionId(match[1]) : null;
}

export function authRouter({ users, siteKey, verifyCaptcha, secureCookies, onLogout }) {
  const router = express.Router();
  const loginByIp = createLimiter(30, 15 * MINUTE);
  const loginByAccount = createLimiter(10, 15 * MINUTE);
  const signupByIp = createLimiter(5, 60 * MINUTE);
  const cookie = { httpOnly: true, sameSite: 'lax', secure: secureCookies, path: '/' };

  const fail = (res, status, error) => res.status(status).json({ error });
  const tooMany = (res) => fail(res, 429, 'Too many attempts. Please wait a while and try again.');

  function startSession(res, user) {
    res.cookie(COOKIE, users.createSession(user.id), { ...cookie, maxAge: SESSION_MS });
    res.json({ username: user.username });
  }

  async function passesCaptcha(req, action) {
    return !verifyCaptcha || verifyCaptcha(req.body.captcha, action, req.ip);
  }

  // Requiring a JSON body also stops other websites from posting forms here.
  router.use(express.json({ limit: '10kb' }));
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.method === 'POST' && !req.is('application/json')) return fail(res, 415, 'Expected JSON.');
    req.body ??= {};
    next();
  });

  router.get('/config', (req, res) => res.json({ recaptchaSiteKey: siteKey ?? null }));

  router.get('/me', (req, res) => {
    const user = users.findUser(sessionFromCookies(req.headers.cookie));
    res.json({ username: user?.username ?? null });
  });

  router.post('/signup', async (req, res) => {
    const { username, password } = req.body;
    if (typeof username !== 'string' || !USERNAME.test(username)) {
      return fail(res, 400, 'Usernames are 3–24 letters, numbers, _ or -.');
    }
    if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
      return fail(res, 400, 'Passwords need 8 to 128 characters.');
    }
    // Without a known address every visitor would share one limit, so skip it then.
    if (req.ip && !signupByIp(req.ip)) return tooMany(res);
    if (!(await passesCaptcha(req, 'signup'))) {
      return fail(res, 403, 'The bot check failed. Please try again.');
    }
    const user = await users.createUser(username, password);
    if (!user) return fail(res, 409, 'That username is taken.');
    startSession(res, user);
  });

  router.post('/login', async (req, res) => {
    const { username, password } = req.body;
    if (typeof username !== 'string' || typeof password !== 'string' || password.length > 128) {
      return fail(res, 400, 'Enter your username and password.');
    }
    if (req.ip && !loginByIp(req.ip)) return tooMany(res);
    if (!loginByAccount(`${req.ip}|${username.toLowerCase().slice(0, 24)}`)) return tooMany(res);
    if (!(await passesCaptcha(req, 'login'))) {
      return fail(res, 403, 'The bot check failed. Please try again.');
    }
    const user = await users.checkPassword(username, password);
    if (!user) return fail(res, 401, 'Wrong username or password.');
    startSession(res, user);
  });

  router.post('/logout', (req, res) => {
    const id = sessionFromCookies(req.headers.cookie);
    if (id) {
      users.deleteSession(id);
      onLogout(id);
    }
    res.clearCookie(COOKIE, cookie).json({});
  });

  router.use((error, req, res, next) => {
    if (!error.status) console.error(error);
    fail(res, error.status ?? 500, 'Something went wrong.');
  });

  return router;
}
