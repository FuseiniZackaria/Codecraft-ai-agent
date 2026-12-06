const config = require('../../config');
const { windows, clock } = require('./counters');
const { clean, normEmail } = require('./sanitize');
const alerts = require('./alerts');
const locks = require('./locks');
const accounts = require('./accounts');

/**
 * The rules. Each one counts in memory (core/security/counters.js) and raises
 * an alert (core/security/alerts.js) when its threshold is reached. Nothing
 * here blocks or slows a request: the login route waits only for the in-memory
 * counting; alerts, lookups and emails run afterwards.
 *
 * Fixed rule sizes (the login ones are in config, SECURITY_*):
 */
const RULES = {
  distinctEmailsPerIp: 3, //    one IP tries 3+ different emails in SECURITY_WINDOW_MINUTES
  scanner404: { count: 15, minutes: 5 }, // unmatched-route 404s from one IP
  unauthorized: { count: 10, minutes: 5 }, // 401s on protected API routes from one IP
  forbidden: { count: 5, minutes: 10 }, //  403s for one logged-in user
  webhookSecret: { count: 3, minutes: 10 }, // wrong webhook secret / verify token from one IP
};

const MIN = 60 * 1000;
const S = () => config.security;
const fire = (p) => { Promise.resolve(p).catch(() => {}); };

function reqInfo(req) {
  return {
    ip: req?.ip || null,
    method: req?.method || null,
    path: (req?.originalUrl || req?.url || '').split('?')[0],
    userAgent: req?.get ? req.get('user-agent') : null,
  };
}

// ======================= sign-in =======================

/**
 * A failed password sign-in (NOT counted when the account is already locked).
 * Returns { hint: 'reset_sent' | null, locked: lock | null } at once.
 */
function onLoginFailure({ email, ip = null, userAgent = null }) {
  const e = normEmail(email);
  windows.hit(`lf:ip:${ip}`, e);
  windows.hit(`lf:em:${e}`, ip);

  const fast = windows.count(`lf:em:${e}`, S().lockWindowMinutes * MIN);
  const hourly = windows.count(`lf:em:${e}`, 60 * MIN);

  // Step 2: lock (fast tier, then the slower hourly tier).
  const fastHit = S().lockThreshold > 0 && fast >= S().lockThreshold;
  const hourHit = S().lockHourlyThreshold > 0 && hourly >= S().lockHourlyThreshold;
  if (fastHit || hourHit) {
    const windowMs = fastHit ? S().lockWindowMinutes * MIN : 60 * MIN;
    const ips = windows.recent(`lf:em:${e}`, windowMs).map((h) => h.v);
    const l = locks.lock(e, {
      count: fastHit ? fast : hourly, windowLabel: fastHit ? `${S().lockWindowMinutes} min` : '60 min', ips, ip,
    });
    return { hint: null, locked: l };
  }

  // Step 1: the gentle "reset link" note (same for every email - nothing revealed).
  let hint = null;
  if (S().softThreshold > 0 && fast >= S().softThreshold) {
    hint = 'reset_sent';
    if (fast === S().softThreshold) fire(softStep(e, ip));
  }

  // Alerts (MEDIUM, cooldown + hourly cap).
  const win = S().windowMinutes * MIN;
  const ipCount = windows.count(`lf:ip:${ip}`, win);
  const emCount = windows.count(`lf:em:${e}`, win);
  const distinct = windows.distinct(`lf:ip:${ip}`, win);
  const meaning = 'someone is guessing passwords. No action needed unless this was you. If a login succeeded afterwards, change that password now.';
  if (ip && ipCount >= S().failedLoginThreshold) {
    fire(alerts.raise({
      type: 'failed_login_ip', severity: 'MEDIUM', key: ip, title: 'Repeated failed logins', ip, email: e, userAgent, count: ipCount,
      lines: [['IP', ip], ['Email tried', e], ['Attempts', `${ipCount} in ${S().windowMinutes} min`], ['Last attempt', alerts.utc()]], meaning,
    }));
  }
  if (emCount >= S().failedLoginThreshold) {
    const ips = [...new Set(windows.recent(`lf:em:${e}`, win).map((h) => h.v).filter(Boolean))];
    fire(alerts.raise({
      type: 'failed_login_email', severity: 'MEDIUM', key: e, title: 'Repeated failed logins on one account', ip, email: e, count: emCount,
      details: { ips: ips.slice(0, 5) },
      lines: [['Email tried', e], ['IP(s)', ips.slice(0, 5).join(', ')], ['Attempts', `${emCount} in ${S().windowMinutes} min`], ['Last attempt', alerts.utc()]], meaning,
    }));
  }
  if (ip && distinct >= RULES.distinctEmailsPerIp) {
    fire(alerts.raise({
      type: 'failed_login_many_emails', severity: 'MEDIUM', key: ip, title: 'One IP trying many accounts', ip, userAgent, count: distinct,
      lines: [['IP', ip], ['Different emails tried', `${distinct} in ${S().windowMinutes} min`], ['Last email tried', e], ['Last attempt', alerts.utc()]],
      meaning: 'someone is trying passwords on several accounts (credential stuffing). No action needed unless you recognise this IP.',
    }));
  }
  return { hint, locked: null };
}

/** The "reset link" step: Supabase's reset email to a real, unlocked account (limits in accounts.js) + a LOW event. */
async function softStep(email, ip) {
  const result = await accounts.sendResetEmail(email, { requireAccount: true });
  await alerts.raise({
    type: 'soft_reset_step', severity: 'LOW', alert: false, ip, email,
    count: S().softThreshold, details: { reset_email: result.startsWith('sent') ? 'sent' : result },
  });
}

/** A successful sign-in: HIGH alert if it came right after many failures; clears this email's counter. */
function onLoginSuccess({ email, ip = null, userAgent = null }) {
  const e = normEmail(email);
  const win = S().windowMinutes * MIN;
  const emFails = windows.count(`lf:em:${e}`, win);
  const ipFails = ip ? windows.count(`lf:ip:${ip}`, win) : 0;
  if (emFails >= S().failedLoginThreshold || ipFails >= S().failedLoginThreshold) {
    fire(alerts.raise({
      type: 'login_after_failures', severity: 'HIGH', key: `${e}|${ip}`, title: 'Possible break-in: login succeeded after failed attempts',
      ip, email: e, userAgent, count: Math.max(emFails, ipFails),
      lines: [['Account', e], ['IP', ip], ['Failed attempts before it', `${emFails} on this account, ${ipFails} from this IP (${S().windowMinutes} min)`], ['Signed in at', alerts.utc()]],
      meaning: "if this wasn't the account owner, change that password now and check the account.",
    }));
  }
  windows.clear(`lf:em:${e}`);
}

/** A sign-in attempt on a locked account (refused without calling Supabase). */
function onLockedAttempt(l, { ip = null, userAgent = null } = {}) {
  locks.attemptWhileLocked(l, { ip, userAgent });
}

// ======================= requests =======================

const PROBE_ANYWHERE = new Set(['.env', '.git', '.aws', 'wp-admin', 'wp-login.php', 'phpmyadmin', 'server-status']);
const PROBE_FIRST = new Set(['config', 'backup']); // only as the first part: /api/skills/:id/backup is a real route

/** True for requests probing for secrets / admin panels / path traversal. */
function isProbe(url) {
  const raw = String(url || '');
  const [pathPart, query = ''] = raw.split('?');
  const lowerPath = pathPart.toLowerCase();
  const lowerQuery = query.toLowerCase();
  if (lowerPath.includes('..') || lowerPath.includes('%2e%2e') || lowerPath.includes('%2e.') || lowerPath.includes('.%2e')) return true;
  if (/(\.\.\/|\.\.%2f|%2e%2e|\.\.\\|\.\.%5c)/.test(lowerQuery)) return true;
  let decoded = lowerPath;
  try { decoded = decodeURIComponent(lowerPath); } catch { /* keep raw */ }
  if (decoded.includes('etc/passwd') || lowerQuery.includes('etc/passwd') || lowerQuery.includes('etc%2fpasswd')) return true;
  const segs = decoded.split('/').filter(Boolean);
  if (segs.some((s) => PROBE_ANYWHERE.has(s) || s.startsWith('.env.') || s.startsWith('.git'))) return true;
  const first = segs[0] || '';
  return PROBE_FIRST.has(first) || PROBE_FIRST.has(first.split('.')[0]);
}

function recordProbe(req) {
  const { ip, method, path, userAgent } = reqInfo(req);
  windows.hit(`probe:${ip}`);
  const count = windows.count(`probe:${ip}`, S().windowMinutes * MIN);
  fire(alerts.raise({
    type: 'probe', severity: 'MEDIUM', key: ip, title: 'Probing for sensitive files', ip, path, method, userAgent, count,
    lines: [['IP', ip], ['Tried', `${method} ${clean(path)}`], ['User agent', userAgent], ['Probes', `${count} in ${S().windowMinutes} min`], ['Last attempt', alerts.utc()]],
    meaning: 'an automated scanner is looking for secrets or admin pages. Nothing is exposed; no action needed.',
  }));
}

function recordNotFound(req) {
  const { ip, method, path, userAgent } = reqInfo(req);
  windows.hit(`nf:${ip}`);
  const count = windows.count(`nf:${ip}`, RULES.scanner404.minutes * MIN);
  if (count < RULES.scanner404.count) return;
  fire(alerts.raise({
    type: 'scanner', severity: 'MEDIUM', key: ip, title: 'Scanner hitting unknown pages', ip, path, method, userAgent, count,
    lines: [['IP', ip], ['Unknown pages', `${count} in ${RULES.scanner404.minutes} min`], ['Last tried', `${method} ${clean(path)}`], ['User agent', userAgent], ['Last attempt', alerts.utc()]],
    meaning: 'something is scanning the server for weak spots. No action needed.',
  }));
}

function recordUnauthorized(req) {
  const { ip, method, path, userAgent } = reqInfo(req);
  windows.hit(`401:${ip}`);
  const count = windows.count(`401:${ip}`, RULES.unauthorized.minutes * MIN);
  if (count < RULES.unauthorized.count) return;
  fire(alerts.raise({
    type: 'unauthorized', severity: 'MEDIUM', key: ip, title: 'Repeated requests without a valid login', ip, path, method, userAgent, count,
    lines: [['IP', ip], ['Refused (401)', `${count} in ${RULES.unauthorized.minutes} min`], ['Last tried', `${method} ${clean(path)}`], ['Last attempt', alerts.utc()]],
    meaning: 'someone is calling the API with a missing or fake token. No action needed unless it keeps growing.',
  }));
}

function recordForbidden(req) {
  const { ip, method, path, userAgent } = reqInfo(req);
  const who = normEmail(req?.user?.email) || String(req?.user?.id || 'unknown user');
  windows.hit(`403:${who}`);
  const count = windows.count(`403:${who}`, RULES.forbidden.minutes * MIN);
  if (count < RULES.forbidden.count) return;
  fire(alerts.raise({
    type: 'forbidden', severity: 'MEDIUM', key: who, title: 'Logged-in user trying pages their role does not allow', ip, email: who, path, method, userAgent, count,
    details: { role: req?.user?.role || null },
    lines: [['Account', who], ['Role', req?.user?.role], ['Route', `${method} ${clean(path)}`], ['Refused (403)', `${count} in ${RULES.forbidden.minutes} min`], ['IP', ip]],
    meaning: 'this account is trying admin-only pages. Check whether that is expected.',
  }));
}

function recordRateLimited(req, limiter) {
  const { ip, method, path, userAgent } = reqInfo(req);
  fire(alerts.raise({
    type: 'rate_limited', severity: 'MEDIUM', key: `${ip}|${limiter}`, title: 'Rate limit hit', ip, path, method, userAgent,
    details: { limiter },
    lines: [['IP', ip], ['Limit', limiter], ['Last tried', `${method} ${clean(path)}`], ['At', alerts.utc()]],
    meaning: 'one address is sending too many requests and is being slowed down automatically.',
  }));
}

function recordWebhookSecret(req, kind) {
  const { ip, method, path, userAgent } = reqInfo(req);
  windows.hit(`wh:${ip}`);
  const count = windows.count(`wh:${ip}`, RULES.webhookSecret.minutes * MIN);
  if (count < RULES.webhookSecret.count) return;
  fire(alerts.raise({
    type: 'webhook_secret', severity: 'MEDIUM', key: ip, title: 'Wrong webhook secret', ip, path, method, userAgent, count,
    details: { kind },
    lines: [['IP', ip], ['Webhook', kind], ['Wrong secrets', `${count} in ${RULES.webhookSecret.minutes} min`], ['Last tried', `${method} ${clean(path)}`]],
    meaning: 'someone is posting fake messages to your webhooks. They are rejected; no action needed.',
  }));
}

/** Express middleware: looks at each request AFTER it finished. Never slows, changes or breaks it. */
function requestMonitor(req, res, next) {
  try {
    if (req.path !== '/health') {
      res.on('finish', () => {
        setImmediate(() => {
          try {
            if (isProbe(req.originalUrl)) recordProbe(req);
            else if (res.statusCode === 404 && res.locals?.securityUnmatched) recordNotFound(req);
          } catch { /* never affects anything */ }
        });
      });
    }
  } catch { /* never affects the request */ }
  next();
}

/** The final 404 for routes that don't exist (only these count for the scanner rule). */
function notFoundHandler(req, res) {
  res.locals.securityUnmatched = true;
  res.status(404).json({ error: 'Not found' });
}

function _reset() { windows.reset(); }

module.exports = {
  onLoginFailure, onLoginSuccess, onLockedAttempt, softStep,
  isProbe, recordProbe, recordNotFound, recordUnauthorized, recordForbidden, recordRateLimited, recordWebhookSecret,
  requestMonitor, notFoundHandler, RULES, clock, _reset,
};
