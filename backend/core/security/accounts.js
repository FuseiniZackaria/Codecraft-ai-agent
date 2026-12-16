const config = require('../../config');
const { clock } = require('./counters');
const { normEmail, isEmail } = require('./sanitize');

/**
 * Account lookups and Supabase password-reset emails, done SERVER-side.
 *
 *  - accountExists(email): one admin-API lookup (cached for 10 minutes), so the
 *    login page never has to reveal whether an email has an account.
 *  - signIn(email, password): Supabase sign-in with the PUBLIC anon key, a fresh
 *    client per call (no session kept, no token refresh). The password is never
 *    logged or stored.
 *  - sendResetEmail(email): Supabase's own standard reset email (approved
 *    exception - see mailer.js), only to an existing account that isn't locked,
 *    at most 1 per SECURITY_RESET_EMAIL_COOLDOWN_MINUTES and
 *    SECURITY_RESET_EMAIL_MAX_PER_DAY per account (shared by the login page's
 *    "reset link" step and the Forgot password page).
 */

const hooks = {
  // Tests replace these; production uses Supabase.
  lookup: null, // async (email) => boolean
  signIn: null, // async (email, password) => { data, error }
  sendReset: null, // async (email, redirectTo) => { error }
  sendCode: null, // async (email) => { error }
  verifyCode: null, // async (email, token) => { data, error }
};

const cache = new Map(); // email -> { exists, at }
const CACHE_MS = 10 * 60 * 1000;
const CAP = 10000;

let serviceClient;
function service() {
  if (serviceClient !== undefined) return serviceClient;
  serviceClient = config.supabase.url && config.supabase.serviceKey
    ? require('@supabase/supabase-js').createClient(config.supabase.url, config.supabase.serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })
    : null;
  return serviceClient;
}

/** A Supabase client with the public anon key, made for one call only. */
function anonClient() {
  if (!config.supabase.url || !config.supabase.anonKey) return null;
  return require('@supabase/supabase-js').createClient(config.supabase.url, config.supabase.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

/** True when this email belongs to an existing account (admin API; cached). Unknown -> false. */
async function accountExists(email) {
  const e = normEmail(email);
  if (!isEmail(e)) return false;
  const hit = cache.get(e);
  if (hit && clock.now() - hit.at < CACHE_MS) return hit.exists;
  let exists = false;
  try {
    if (hooks.lookup) exists = !!(await hooks.lookup(e));
    else {
      const sb = service();
      if (sb) {
        for (let page = 1; page <= 20; page++) {
          const { data, error } = await sb.auth.admin.listUsers({ page, perPage: 1000 });
          if (error) throw error;
          const users = data?.users || [];
          if (users.some((u) => normEmail(u.email) === e)) { exists = true; break; }
          if (users.length < 1000) break;
        }
      }
    }
  } catch (err) {
    console.warn(`[security] account lookup failed: ${err.message}`);
    return false; // not cached: try again next time
  }
  if (!cache.has(e) && cache.size >= CAP) cache.delete(cache.keys().next().value);
  cache.set(e, { exists, at: clock.now() });
  return exists;
}

/** Supabase sign-in (anon key, per call). Returns { data, error } like supabase-js. */
async function signIn(email, password) {
  if (hooks.signIn) return hooks.signIn(email, password);
  const sb = anonClient();
  if (!sb) return { data: null, error: { status: 503, message: 'not configured' } };
  return sb.auth.signInWithPassword({ email, password });
}

// ---- reset-email limits (per account) ----
const sent = new Map(); // email -> [times]

function resetLimitReason(e) {
  const now = clock.now();
  const times = (sent.get(e) || []).filter((t) => now - t < 24 * 60 * 60 * 1000);
  sent.set(e, times);
  const cooldownMs = config.security.resetEmailCooldownMinutes * 60 * 1000;
  if (times.length && now - times[times.length - 1] < cooldownMs) return 'cooldown';
  if (times.length >= config.security.resetEmailMaxPerDay) return 'daily limit';
  return null;
}

/** Where the reset link lands: FRONTEND_URL, else the page's own origin if it is an allowed one. */
function resetRedirect(origin = null) {
  if (config.frontendUrl) return `${config.frontendUrl}/reset-password`;
  if (origin && (config.cors?.allowedOrigins || []).includes(origin)) return `${origin}/reset-password`;
  return undefined; // Supabase then uses the project's Site URL
}

/**
 * Send Supabase's standard reset email, within the limits.
 * Returns 'sent' | 'skipped: <why>' | 'failed: <why>'. Never throws.
 * `requireAccount`: check the account exists first (the login-page step).
 */
async function sendResetEmail(email, { origin = null, requireAccount = true } = {}) {
  try {
    const e = normEmail(email);
    if (!isEmail(e)) return 'skipped: not an email';
    if (await require('./locks').isLocked(e)) return 'skipped: account locked';
    if (requireAccount && !(await accountExists(e))) return 'skipped: no account';
    const limited = resetLimitReason(e);
    if (limited) return `skipped: ${limited}`;
    if (!sent.has(e) && sent.size >= CAP) sent.delete(sent.keys().next().value);
    sent.get(e).push(clock.now());
    const redirectTo = resetRedirect(origin);
    let result;
    if (hooks.sendReset) result = await hooks.sendReset(e, redirectTo);
    else {
      const sb = anonClient();
      if (!sb) return 'skipped: SUPABASE_ANON_KEY not set';
      result = await sb.auth.resetPasswordForEmail(e, redirectTo ? { redirectTo } : {});
    }
    if (result?.error) return `failed: ${result.error.message}`;
    return 'sent';
  } catch (err) {
    return `failed: ${err.message}`;
  }
}

// ---- email sign-in codes (per account) ----
const codesSent = new Map(); // email -> [times], last hour

/** Seconds until another code may be sent to this email (0 = now). Same for every email, so it reveals nothing. */
function codeWaitSeconds(e) {
  const now = clock.now();
  const times = (codesSent.get(e) || []).filter((t) => now - t < 60 * 60 * 1000);
  codesSent.set(e, times);
  const cooldownMs = config.security.loginCodeCooldownSeconds * 1000;
  const last = times[times.length - 1];
  if (last && now - last < cooldownMs) return Math.ceil((cooldownMs - (now - last)) / 1000);
  if (times.length >= config.security.loginCodeMaxPerHour) return Math.ceil((times[0] + 60 * 60 * 1000 - now) / 1000);
  return 0;
}

/**
 * Email a one-time sign-in code (Supabase's own code email) to an EXISTING
 * account only - never creates one. Returns
 *   { status: 'sent' | 'wait' | 'skipped' | 'failed', waitSeconds?, reason? }
 * 'skipped' (no account / locked) looks the same as 'sent' to the visitor.
 */
async function sendLoginCode(email) {
  const e = normEmail(email);
  if (!isEmail(e)) return { status: 'skipped', reason: 'not an email' };
  const wait = codeWaitSeconds(e);
  if (wait > 0) return { status: 'wait', waitSeconds: wait };
  if (!codesSent.has(e) && codesSent.size >= CAP) codesSent.delete(codesSent.keys().next().value);
  codesSent.get(e).push(clock.now());
  try {
    if (await require('./locks').isLocked(e)) return { status: 'skipped', reason: 'account locked' };
    let result;
    if (hooks.sendCode) result = await hooks.sendCode(e);
    else {
      const sb = anonClient();
      if (!sb) return { status: 'failed', reason: 'not configured' };
      result = await sb.auth.signInWithOtp({ email: e, options: { shouldCreateUser: false } });
    }
    if (result?.error) {
      // No such account: say nothing different to the visitor.
      if (/signups? not allowed|user not found/i.test(result.error.message || '')) return { status: 'skipped', reason: 'no account' };
      return { status: 'failed', reason: result.error.message };
    }
    return { status: 'sent' };
  } catch (err) {
    return { status: 'failed', reason: err.message };
  }
}

/** Check a sign-in code. Returns { data, error } like supabase-js verifyOtp. */
async function verifyLoginCode(email, token) {
  if (hooks.verifyCode) return hooks.verifyCode(email, token);
  const sb = anonClient();
  if (!sb) return { data: null, error: { status: 503, message: 'not configured' } };
  return sb.auth.verifyOtp({ email, token, type: 'email' });
}

function _reset() { cache.clear(); sent.clear(); codesSent.clear(); }

module.exports = { accountExists, signIn, sendResetEmail, resetRedirect, sendLoginCode, verifyLoginCode, hooks, _reset };
