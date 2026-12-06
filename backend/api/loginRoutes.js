const express = require('express');
const config = require('../config');
const security = require('../core/security');
const { normEmail } = require('../core/security/sanitize');
const { loginLimiter } = require('../core/rateLimits');

/**
 * /api/auth - sign-in goes through the backend (no login yet, so this is mounted
 * OUTSIDE requireAuth), so failed logins can be counted, alerted on and locked.
 *
 * POST /api/auth/login { email, password }
 *   200 { access_token, refresh_token }            -> the page calls supabase.auth.setSession
 *   401 { error: "Incorrect email or password." }   (+ hint: "reset_sent" after a few misses)
 *   429 { code: "account_locked", message, support }
 *   Same answers whether or not the email has an account. The password is never logged or stored.
 *
 * POST /api/auth/forgot-password { email } -> always 200; the reset email follows within the limits.
 */
const router = express.Router();

const LOCKED_MESSAGE = 'Your account has been locked to keep it safe after too many unsuccessful sign-in attempts. Please contact the CodeCraft team to unlock it.';

function lockedBody() {
  return { code: 'account_locked', error: LOCKED_MESSAGE, message: LOCKED_MESSAGE, support: config.security.supportContact || 'the CodeCraft team' };
}

router.post('/login', loginLimiter, async (req, res) => {
  const email = normEmail(req.body?.email);
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!email || !password) return res.status(400).json({ error: 'Enter both email and password.' });
  if (!config.supabase.url || !config.supabase.anonKey) {
    // The page then signs in the old way, so nobody is shut out before SUPABASE_ANON_KEY is set.
    return res.status(503).json({ code: 'login_not_configured', error: 'Sign-in through the server is not set up yet.' });
  }
  const ip = req.ip;
  const userAgent = req.get('user-agent') || null;

  // Locked: refuse WITHOUT asking Supabase, even with the right password.
  const lock = await security.locks.check(email);
  if (lock) {
    security.onLockedAttempt(lock, { ip, userAgent });
    return res.status(429).json(lockedBody());
  }

  let result;
  try {
    result = await security.accounts.signIn(email, password);
  } catch {
    return res.status(503).json({ error: "Can't reach the sign-in service right now. Try again in a moment." });
  }
  const { data, error } = result || {};
  if (error && Number(error.status) >= 500) {
    return res.status(503).json({ error: "Can't reach the sign-in service right now. Try again in a moment." });
  }
  if (error || !data?.session) {
    const r = security.onLoginFailure({ email, ip, userAgent });
    if (r.locked) return res.status(429).json(lockedBody());
    return res.status(401).json({ error: 'Incorrect email or password.', ...(r.hint ? { hint: r.hint } : {}) });
  }

  security.onLoginSuccess({ email, ip, userAgent });
  res.json({ access_token: data.session.access_token, refresh_token: data.session.refresh_token });
});

router.post('/forgot-password', loginLimiter, (req, res) => {
  const email = normEmail(req.body?.email);
  const origin = req.get('origin') || null;
  // Same answer for everyone, at once; the email (if allowed) goes out afterwards.
  res.json({ ok: true });
  if (!email) return;
  setImmediate(() => {
    security.accounts.sendResetEmail(email, { origin, requireAccount: false })
      .then((r) => { if (!r.startsWith('sent')) console.log(`[security] forgot-password email not sent (${r})`); })
      .catch(() => {});
  });
});

router._lockedBody = lockedBody;
module.exports = router;
