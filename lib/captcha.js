/** Checks a reCAPTCHA v3 token with Google. Fails closed if Google can't be reached. */
export function createCaptchaVerifier({ secretKey, minScore = 0.5 }) {
  return async (token, action, ip) => {
    if (typeof token !== 'string' || !token) return false;
    const body = new URLSearchParams({ secret: secretKey, response: token });
    if (ip) body.set('remoteip', ip);
    try {
      const res = await fetch('https://www.google.com/recaptcha/api/siteverify', {
        method: 'POST',
        body,
        signal: AbortSignal.timeout(5000),
      });
      const result = await res.json();
      return result.success === true && result.action === action && result.score >= minScore;
    } catch (error) {
      console.error('reCAPTCHA check failed:', error.message);
      return false;
    }
  };
}
