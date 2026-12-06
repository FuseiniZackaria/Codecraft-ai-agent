const config = require('../../config');
const { clock } = require('./counters');
const { clean, normEmail } = require('./sanitize');
const alerts = require('./alerts');

/**
 * Account locks after too many failed sign-ins. ONLY THE OWNER CAN UNLOCK:
 * the Telegram "unlock <email>" command, POST /api/security/unlock, or SQL.
 * A lock never lifts on its own (unless SECURITY_LOCK_DURATION_MINUTES > 0)
 * and a password reset does NOT lift it - there is no self-service unlock.
 *
 *  - Keyed on the normalized email; the login answer is the same whether or not
 *    the email has an account (no account enumeration).
 *  - Checked in memory (fast). Locks of REAL accounts are written to the
 *    account_locks table and reloaded at startup, so a restart frees nobody.
 *    Locks of emails with no account stay in memory only (capped at 10,000), so
 *    nobody can flood the database with made-up emails. Real or not is decided
 *    by ONE admin lookup when the lock is created.
 *  - A lock cleared directly in SQL is noticed on the next sign-in attempt
 *    (the table is re-read for a locked real account at most once a minute).
 */

const active = new Map(); // email -> lock
const NON_REAL_CAP = 10000;
const DB_RECHECK_MS = 60 * 1000;
const dailyMail = new Map(); // "kind|email" -> [times] (lock / unlock emails, max 3 a day each)

const memory = () => require('../../memory');

function durationMs() {
  return Math.max(0, Number(config.security.lockDurationMinutes) || 0) * 60 * 1000;
}

function view(l) {
  return { email: l.email, locked_at: l.locked_at, locked_until: l.locked_until, failed_count: l.failed_count, real: l.real };
}

/** The active lock for this email, or null. Expired timed locks are unlocked here ("timer"). */
function getLock(email) {
  const e = normEmail(email);
  const l = active.get(e);
  if (!l) return null;
  if (l.locked_until && clock.now() >= new Date(l.locked_until).getTime()) {
    unlock(e, 'timer').catch(() => {});
    return null;
  }
  return l;
}

/** For the login route: the lock, re-checking the table now and then for a real account (SQL unlocks). */
async function check(email) {
  const l = getLock(email);
  if (!l || l.real !== true) return l;
  if (clock.now() - (l.lastDbCheck || 0) < DB_RECHECK_MS) return l;
  l.lastDbCheck = clock.now();
  try {
    const row = await memory().getAccountLock(l.email);
    if (row && row.cleared_at) {
      active.delete(l.email);
      console.log(`[security] ${l.email} was unlocked in the database (${row.cleared_by || 'sql'})`);
      afterUnlock(l, 'database (SQL)').catch(() => {});
      return null;
    }
  } catch { /* table unreachable: keep the lock */ }
  return l;
}

async function isLocked(email) { return !!getLock(email); }

function evictNonReal() {
  let nonReal = 0;
  for (const l of active.values()) if (l.real !== true) nonReal++;
  if (nonReal < NON_REAL_CAP) return;
  for (const [k, l] of active) {
    if (l.real !== true) { active.delete(k); return; }
  }
}

/**
 * Lock this email NOW (synchronous, so the very next attempt is refused). The
 * account lookup, the table write, the owner alert and the holder's email
 * happen afterwards, without holding up the request.
 */
function lock(email, { count, windowLabel, ips = [], ip = null } = {}) {
  const e = normEmail(email);
  const existing = getLock(e);
  if (existing) return existing;
  evictNonReal();
  const now = clock.now();
  const ms = durationMs();
  const l = {
    email: e,
    locked_at: new Date(now).toISOString(),
    locked_until: ms ? new Date(now + ms).toISOString() : null,
    failed_count: count || 0,
    last_ip: ip ? clean(ip, 45) : null,
    ips: [...new Set(ips.filter(Boolean).map((x) => clean(x, 45)))].slice(0, 5),
    windowLabel: windowLabel || '',
    real: null, // decided by one lookup below
    attemptsWhileLocked: 0,
    lockEmailSent: false,
    lastDbCheck: now,
  };
  active.set(e, l);
  afterLock(l).catch((err) => console.warn(`[security] after-lock work failed: ${err.message}`));
  return l;
}

async function afterLock(l) {
  l.real = await require('./accounts').accountExists(l.email);
  if (l.real) {
    await memory().upsertAccountLock({
      email: l.email, locked_at: l.locked_at, locked_until: l.locked_until, failed_count: l.failed_count, last_ip: l.last_ip,
    }).catch((err) => console.warn(`[security] lock not saved to account_locks (run migration 0015?): ${err.message}`));
  }
  await alerts.raise({
    type: 'account_locked', severity: 'HIGH', bypassCooldown: true, key: l.email,
    title: 'Account locked', ip: l.last_ip, email: l.email, count: l.failed_count,
    details: { real_account: l.real, window: l.windowLabel, ips: l.ips, locked_until: l.locked_until },
    lines: [
      ['Account', l.email],
      ['Failed attempts', `${l.failed_count} in ${l.windowLabel}`],
      ['IP(s)', l.ips.join(', ') || l.last_ip],
      ['Locked at', alerts.utc(new Date(l.locked_at).getTime())],
      ['Unlocks automatically at', l.locked_until ? alerts.utc(new Date(l.locked_until).getTime()) : null],
    ],
    footer: `To unlock it, reply here: unlock ${l.email}`,
  });
  // The holder's email: only for a real account, once per lock, at most 3 a day.
  if (l.real && !l.lockEmailSent && mailAllowed('locked', l.email)) {
    l.lockEmailSent = true;
    await require('./mailer').sendTemplate(l.email, 'locked');
  }
}

/** Unlock. method: 'telegram' | 'endpoint' | 'timer' | 'database (SQL)'. Returns false when it wasn't locked. */
async function unlock(email, method, { by = null } = {}) {
  const e = normEmail(email);
  const l = active.get(e);
  let row = null;
  if (!l) {
    // Not in memory (e.g. set in another instance): clear the table row if there is one.
    row = await memory().getAccountLock(e).catch(() => null);
    if (!row || row.cleared_at) return false;
  }
  active.delete(e);
  await memory().clearAccountLock(e, { clearedBy: by ? `${method}: ${clean(by)}` : method })
    .catch((err) => console.warn(`[security] unlock not saved to account_locks: ${err.message}`));
  await afterUnlock(l || { email: e, real: true }, method);
  return true;
}

async function afterUnlock(l, method) {
  await alerts.raise({
    type: 'account_unlocked', severity: 'HIGH', bypassCooldown: true, key: `${l.email}|${clock.now()}`,
    title: 'Account unlocked', email: l.email,
    details: { method },
    lines: [['Account', l.email], ['How', method], ['Unlocked at', alerts.utc()]],
  });
  const real = l.real === null || l.real === undefined ? await require('./accounts').accountExists(l.email) : l.real;
  if (real && mailAllowed('unlocked', l.email)) await require('./mailer').sendTemplate(l.email, 'unlocked');
}

function mailAllowed(kind, email) {
  const key = `${kind}|${email}`;
  const now = clock.now();
  const times = (dailyMail.get(key) || []).filter((t) => now - t < 24 * 60 * 60 * 1000);
  if (times.length >= 3) { dailyMail.set(key, times); return false; }
  times.push(now);
  if (!dailyMail.has(key) && dailyMail.size >= NON_REAL_CAP) dailyMail.delete(dailyMail.keys().next().value);
  dailyMail.set(key, times);
  return true;
}

/** Someone keeps trying a locked account: one MEDIUM alert (then the normal cooldown). The lock itself is unchanged. */
function attemptWhileLocked(l, { ip = null, userAgent = null } = {}) {
  l.attemptsWhileLocked = (l.attemptsWhileLocked || 0) + 1;
  if (l.attemptsWhileLocked < 3) return;
  alerts.raise({
    type: 'locked_account_attempts', severity: 'MEDIUM', key: l.email,
    title: 'Someone keeps trying a locked account', ip, email: l.email, userAgent, count: l.attemptsWhileLocked,
    lines: [['Account', l.email], ['IP', ip], ['Attempts since the lock', l.attemptsWhileLocked], ['Last attempt', alerts.utc()]],
    meaning: 'the account stays locked and nothing gets in. No action needed unless you want to unlock it.',
  }).catch(() => {});
}

function list() {
  return [...active.values()].filter((l) => getLock(l.email)).map(view);
}

/** Startup: reload active locks of real accounts, so a restart frees nobody. */
async function loadFromStore() {
  try {
    const rows = await memory().listActiveAccountLocks();
    for (const r of rows) {
      const e = normEmail(r.email);
      active.set(e, {
        email: e, locked_at: r.locked_at, locked_until: r.locked_until, failed_count: r.failed_count || 0, last_ip: r.last_ip || null,
        ips: r.last_ip ? [r.last_ip] : [], windowLabel: '', real: true, attemptsWhileLocked: 0, lockEmailSent: true, lastDbCheck: clock.now(),
      });
    }
    if (rows.length) console.log(`[security] ${rows.length} locked account(s) reloaded`);
    return rows.length;
  } catch (err) {
    console.warn(`[security] couldn't reload account locks (run migration 0015?): ${err.message}`);
    return 0;
  }
}

/** Timed locks (SECURITY_LOCK_DURATION_MINUTES > 0): unlock and alert when they end. */
const sweeper = setInterval(() => { for (const l of [...active.values()]) getLock(l.email); }, 60 * 1000);
sweeper.unref?.();

function _reset() { active.clear(); dailyMail.clear(); }

module.exports = { lock, unlock, getLock, check, isLocked, list, attemptWhileLocked, loadFromStore, _reset, _active: active };
