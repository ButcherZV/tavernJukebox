import { createApp } from './lib/app.js';

const { env } = process;
const port = Number(env.PORT) || 3000;
const host = env.HOST || undefined;

const siteKey = env.RECAPTCHA_SITE_KEY;
const secretKey = env.RECAPTCHA_SECRET_KEY;
if (Boolean(siteKey) !== Boolean(secretKey)) {
  throw new Error('Set both RECAPTCHA_SITE_KEY and RECAPTCHA_SECRET_KEY, or neither.');
}
if (!siteKey) console.warn('reCAPTCHA is OFF: no keys are set.');

const app = createApp({
  dbFile: env.DB_FILE || undefined,
  recaptcha: siteKey && { siteKey, secretKey, minScore: Number(env.RECAPTCHA_MIN_SCORE) || 0.5 },
  // Production means HTTPS: the login cookie is then never sent over plain http.
  secureCookies: env.NODE_ENV === 'production',
  trustProxy: Number(env.TRUST_PROXY) || 0,
});

app.server.listen(port, host, () => {
  console.log(`Song Queue is running at http://localhost:${port}`);
});
