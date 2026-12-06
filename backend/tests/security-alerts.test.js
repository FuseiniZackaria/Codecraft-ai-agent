// Security alerts, the "reset link" step and account locks (core/security),
// through the real routes on a local server. Supabase sign-in, the account
// lookup, reset emails, SMTP, Telegram and WhatsApp are stubbed: nothing leaves
// the machine. A fake clock drives the time windows.

process.env.CC_TESTING = '1';
process.env.CC_FORCE_MEMORY_STORE = '1';
process.env.SUPABASE_URL = 'http://supabase.test';
process.env.SUPABASE_SERVICE_KEY = 'test-service-key';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';
process.env.FRONTEND_URL = 'https://app.example.com';
process.env.OWNER_TELEGRAM_CHAT_ID = '999001';
process.env.TELEGRAM_WEBHOOK_SECRET = 'right-telegram-secret';
process.env.SECURITY_SUPPORT_CONTACT = 'support@example.com';
delete process.env.SECURITY_LOCK_DURATION_MINUTES;

const assert = require('assert');
const http = require('http');
const express = require('express');
const config = require('../config');
const memory = require('../memory');
const notifications = require('../core/notifications');
const telegramProvider = require('../core/telegramProvider');
const security = require('../core/security');
const { clock } = require('../core/security/counters');
const accounts = require('../core/security/accounts');
const locks = require('../core/security/locks');
const alerts = require('../core/security/alerts');
const mailer = require('../core/security/mailer');
const { clean } = require('../core/security/sanitize');
const { requireAuth, requireRole } = require('../core/auth');

const SECRET_PASSWORD = 'Pa55-SECRET-do-not-leak-7731';
const MIN = 60 * 1000;

// ---- fake clock ----
let T = Date.UTC(2026, 11, 5, 13, 0, 0);
clock.now = () => T;
const advance = (ms) => { T += ms; };

// ---- capture everything that would leave the machine ----
const sentAlerts = [];
let alertMode = 'ok'; // 'ok' | 'throw' | 'fail'
notifications.notifySecurity = async (text) => {
  if (alertMode === 'throw') throw new Error('sender exploded');
  sentAlerts.push(text);
  return alertMode === 'fail' ? { telegram: 'failed: x', whatsapp: 'failed: y' } : { telegram: 'sent', whatsapp: 'sent' };
};
const telegramReplies = [];
telegramProvider.sendMessage = async (chatId, text) => { telegramReplies.push({ chatId, text }); };
const mails = [];
mailer.hooks.transport = { sendMail: async (m) => { mails.push(m); } };
const realAccounts = new Map(); // email -> password
accounts.hooks.lookup = async (email) => realAccounts.has(email);
let signInCalls = 0;
accounts.hooks.signIn = async (email, password) => {
  signInCalls++;
  if (realAccounts.get(email) === password) return { data: { session: { access_token: `at-${email}`, refresh_token: `rt-${email}` } }, error: null };
  return { data: { session: null }, error: { status: 400, message: 'Invalid login credentials' } };
};
const resets = [];
let resetDelay = 0;
accounts.hooks.sendReset = async (email, redirectTo) => {
  if (resetDelay) await new Promise((r) => setTimeout(r, resetDelay));
  resets.push({ email, redirectTo });
  return { error: null };
};

// ---- console capture (to prove the password is never logged) ----
const logged = [];
for (const k of ['log', 'warn', 'error']) {
  const orig = console[k].bind(console);
  console[k] = (...a) => { logged.push(a.map(String).join(' ')); orig(...a); };
}

// ---- the app (same middleware order as server.js) ----
const app = express();
app.set('trust proxy', 1);
app.use(security.requestMonitor);
app.use(express.json());
app.use('/api/auth', require('../api/loginRoutes'));
app.use('/webhooks', require('../api/webhookRoutes'));
// A real route whose own "not found" is normal (must not count as scanning).
app.get('/api/workflows/:id', (req, res) => res.status(404).json({ error: 'Workflow not found' }));
// Protected route with the real requireAuth (401 rule).
app.get('/api/protected', requireAuth, (req, res) => res.json({ ok: true }));
// Logged-in users without the real Supabase check (403 rule + owner endpoints).
const fakeUsers = { 'x-owner': { id: 'u-owner', email: 'boss@example.com', role: 'owner' }, 'x-client': { id: 'u-client', email: 'client@example.com', role: 'client' } };
const fakeAuth = (req, res, next) => { req.user = fakeUsers[req.get('authorization')]; if (!req.user) return res.status(401).json({ error: 'no' }); next(); };
app.use('/api/security', fakeAuth, requireRole('owner'), require('../api/securityRoutes'));
app.use(security.notFoundHandler);

let base;
function raw(method, path, { ip = '198.51.100.1', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      hostname: '127.0.0.1', port: base, path, method,
      headers: { 'X-Forwarded-For': ip, 'User-Agent': 'test-agent', ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers },
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* not json */ } resolve({ status: res.statusCode, body: json, text }); });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const login = (email, password, ip) => raw('POST', '/api/auth/login', { ip, body: { email, password } });
const tick = () => new Promise((r) => setTimeout(r, 40));
const alertsSince = (n) => sentAlerts.slice(n);

function resetAll() {
  security.detector._reset();
  alerts._reset();
  locks._reset();
  accounts._reset();
  mailer._reset();
  sentAlerts.length = 0; mails.length = 0; resets.length = 0; telegramReplies.length = 0;
  alertMode = 'ok'; resetDelay = 0; signInCalls = 0;
  config.security.maxAlertsPerHour = 10;
  config.security.lockDurationMinutes = 0;
  mailer.hooks.transport = { sendMail: async (m) => { mails.push(m); } };
}

let ipN = 0;
const newIp = () => `203.0.113.${++ipN}`;

(async () => {
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  base = server.address().port;
  try {
    // ---------------- failed-login alerts ----------------
    {
      resetAll();
      const ip = newIp();
      for (let i = 0; i < 4; i++) await login(i % 2 ? 'ghost-b@example.com' : 'ghost-a@example.com', 'wrong', ip);
      await tick();
      assert.strictEqual(sentAlerts.length, 0, `4 failures: no alert (${sentAlerts.join(' | ')})`);
      await login('ghost-a@example.com', 'wrong', ip);
      await tick();
      assert.strictEqual(sentAlerts.length, 1, sentAlerts.join(' | '));
      assert.ok(sentAlerts[0].startsWith('SECURITY ALERT (MEDIUM): Repeated failed logins'));
      assert.ok(sentAlerts[0].includes(`IP: ${ip}`) && sentAlerts[0].includes('Attempts: 5 in 10 min'));
      console.log('✓ 5 failed logins from one IP: one alert; 4: none');
    }
    {
      resetAll();
      for (let i = 0; i < 5; i++) { await login('spread@example.com', 'wrong', newIp()); advance(1.5 * MIN); }
      await tick();
      assert.ok(sentAlerts.some((a) => a.includes('Repeated failed logins on one account') && a.includes('spread@example.com')), sentAlerts.join(' | '));
      console.log('✓ 5 failures on one email from different IPs: alert');
    }
    {
      resetAll();
      const ip = newIp();
      for (const e of ['a1@example.com', 'a2@example.com', 'a3@example.com']) await login(e, 'wrong', ip);
      await tick();
      assert.ok(sentAlerts.some((a) => a.includes('One IP trying many accounts') && a.includes('Different emails tried: 3')), sentAlerts.join(' | '));
      console.log('✓ one IP trying 3 different emails: alert');
    }
    {
      resetAll();
      realAccounts.set('ama@example.com', SECRET_PASSWORD);
      const ip = newIp();
      for (let i = 0; i < 5; i++) await login(i % 2 ? 'x1@example.com' : 'x2@example.com', 'wrong', ip);
      const ok = await login('ama@example.com', SECRET_PASSWORD, ip);
      await tick();
      assert.strictEqual(ok.status, 200);
      assert.deepStrictEqual(Object.keys(ok.body).sort(), ['access_token', 'refresh_token']);
      assert.ok(sentAlerts.some((a) => a.startsWith('SECURITY ALERT (HIGH): Possible break-in')), sentAlerts.join(' | '));
      console.log('✓ a successful login right after the failure threshold: HIGH alert');
    }

    // ---------------- probes, scanners, 401/403, webhooks ----------------
    {
      resetAll();
      for (const p of ['/.env', '/.git/config', '/wp-admin', '/static/..%2f..%2fetc/passwd']) {
        const before = sentAlerts.length;
        const r = await raw('GET', p, { ip: newIp() });
        await tick();
        assert.strictEqual(r.status, 404, `${p} still answered normally`);
        assert.strictEqual(sentAlerts.length, before + 1, `${p} -> alert`);
        assert.ok(sentAlerts[sentAlerts.length - 1].includes('Probing for sensitive files'));
        assert.ok(sentAlerts[sentAlerts.length - 1].includes(`Tried: GET ${p}`), sentAlerts[sentAlerts.length - 1]);
      }
      assert.ok(!security.isProbe('/api/skills/abc/backup'), 'a real route that contains "backup" is not a probe');
      assert.ok(!security.isProbe('/api/public-config'));
      console.log('✓ GET /.env, /.git/config, /wp-admin and a path traversal each raise an alert');
    }
    {
      resetAll();
      const ip = newIp();
      for (let i = 0; i < 20; i++) await raw('GET', `/api/workflows/missing-${i}`, { ip });
      await tick();
      assert.strictEqual(sentAlerts.length, 0, 'normal JSON 404s from a real route are not scanning');
      const ip2 = newIp();
      for (let i = 0; i < 14; i++) await raw('GET', `/nothing-here-${i}`, { ip: ip2 });
      await tick();
      assert.strictEqual(sentAlerts.length, 0, '14 unknown pages: not yet');
      await raw('GET', '/nothing-here-15', { ip: ip2 });
      await tick();
      assert.strictEqual(sentAlerts.length, 1);
      assert.ok(sentAlerts[0].includes('Scanner hitting unknown pages') && sentAlerts[0].includes('15 in 5 min'));
      console.log('✓ real-route JSON 404s are ignored; 15 unmatched-route 404s in 5 min raise the scanner alert');
    }
    {
      resetAll();
      const ip = newIp();
      for (let i = 0; i < 10; i++) await raw('GET', '/api/protected', { ip });
      await tick();
      assert.ok(sentAlerts.some((a) => a.includes('Repeated requests without a valid login')), 'ten 401s: alert');
      for (let i = 0; i < 5; i++) assert.strictEqual((await raw('GET', '/api/security/events', { ip: newIp(), headers: { authorization: 'x-client' } })).status, 403);
      await tick();
      const a403 = sentAlerts.find((a) => a.includes('trying pages their role does not allow'));
      assert.ok(a403 && a403.includes('Account: client@example.com') && a403.includes('Route: GET /api/security/events'), sentAlerts.join(' | '));
      console.log('✓ repeated 401s raise an alert; 403s from a logged-in client raise one with their email and the route');
    }
    {
      resetAll();
      const ip = newIp();
      for (let i = 0; i < 3; i++) {
        const r = await raw('POST', '/webhooks/telegram', { ip, headers: { 'X-Telegram-Bot-Api-Secret-Token': 'wrong' }, body: { message: { message_id: i, chat: { id: 5 }, text: 'hi' } } });
        assert.strictEqual(r.status, 200);
      }
      await tick();
      assert.ok(sentAlerts.some((a) => a.includes('Wrong webhook secret') && a.includes('Telegram secret token')), sentAlerts.join(' | '));
      console.log('✓ a bad webhook secret 3 times raises an alert');
    }

    // ---------------- flood protection ----------------
    {
      resetAll();
      const first = await alerts.raise({ type: 't1', severity: 'MEDIUM', title: 'x', key: '1.1.1.1', ip: '1.1.1.1' });
      const again = await alerts.raise({ type: 't1', severity: 'MEDIUM', title: 'x', key: '1.1.1.1', ip: '1.1.1.1' });
      assert.strictEqual(first.alerted, true);
      assert.strictEqual(again.suppressed, 'cooldown');
      advance(31 * MIN);
      assert.strictEqual((await alerts.raise({ type: 't1', severity: 'MEDIUM', title: 'x', key: '1.1.1.1', ip: '1.1.1.1' })).alerted, true, 'repeats after the cooldown');

      resetAll();
      config.security.maxAlertsPerHour = 2;
      for (let i = 0; i < 5; i++) await alerts.raise({ type: 'cap', severity: 'MEDIUM', title: 'Capped thing', key: `k${i}`, ip: `10.0.0.${i % 2}` });
      assert.strictEqual(sentAlerts.length, 2, 'only 2 sent');
      const lockAlert = await alerts.raise({ type: 'account_locked', severity: 'HIGH', bypassCooldown: true, title: 'Account locked', key: 'z@example.com' });
      assert.strictEqual(lockAlert.alerted, true, 'lock alerts bypass the cap');
      const summary = await alerts.flushSummary();
      assert.ok(summary.includes('3 more events suppressed'), summary);
      assert.strictEqual(sentAlerts.filter((a) => a.includes('SUMMARY')).length, 1, 'one summary');
      console.log('✓ cooldown suppresses repeats; the hourly cap holds the rest and sends ONE summary; lock alerts bypass it');
    }

    // ---------------- sanitizing, secrets, failing sender ----------------
    {
      resetAll();
      await raw('GET', '/.env%0D%0ASECURITY%20ALERT%20(HIGH):%20fake%0Aline', { ip: newIp() });
      const ip = newIp();
      for (let i = 0; i < 5; i++) await login(`evil${i}@example.com\r\nSECURITY ALERT (HIGH): fake`, 'wrong', ip);
      await tick();
      for (const a of sentAlerts) {
        assert.strictEqual(a.split('\n').filter((l) => l.startsWith('SECURITY ALERT')).length, 1, `no injected line: ${JSON.stringify(a)}`);
        assert.ok(!/[\u0000-\u0008\u000b-\u001f]/.test(a));
      }
      assert.strictEqual(clean(['a', 'b', 'c', 'd', 'e'].join(String.fromCharCode(10)).replace('c', 'c' + String.fromCharCode(0x2028)).replace('d', String.fromCharCode(13) + 'd' + String.fromCharCode(7))), 'a b c d e');
      assert.ok(clean('x'.repeat(500)).length <= 103);
      console.log('✓ attacker text with line breaks / control characters is cleaned in alerts');
    }
    {
      resetAll();
      alertMode = 'throw';
      const r = await raw('GET', '/.git/HEAD', { ip: newIp() });
      await tick();
      assert.strictEqual(r.status, 404, 'the request completes normally');
      const ev = (await memory.listSecurityEvents({ type: 'probe' }))[0];
      assert.ok(ev && ev.alerted === false, 'the event is still stored');
      alertMode = 'fail';
      await raw('GET', '/phpmyadmin', { ip: newIp() });
      await tick();
      assert.strictEqual((await memory.listSecurityEvents({ type: 'probe' }))[0].alerted, false, 'both channels failed: stored, not alerted');
      console.log('✓ if the alert sender throws or both channels fail, the request completes and the event is stored');
    }

    // ---------------- soft step ----------------
    {
      resetAll();
      realAccounts.set('kofi@example.com', 'right-one');
      const ip = newIp();
      const r1 = await login('kofi@example.com', 'wrong', ip);
      const r2 = await login('kofi@example.com', 'wrong', ip);
      assert.strictEqual(r2.status, 401);
      assert.deepStrictEqual(r2.body, { error: 'Incorrect email or password.' }, '2 failures: no hint');
      const r3 = await login('kofi@example.com', 'wrong', ip);
      await tick();
      assert.deepStrictEqual(r3.body, { error: 'Incorrect email or password.', hint: 'reset_sent' });
      assert.strictEqual(resets.length, 1, 'one reset email');
      assert.strictEqual(resets[0].redirectTo, 'https://app.example.com/reset-password');
      assert.strictEqual(sentAlerts.length, 0, 'no phone alert');
      assert.ok((await memory.listSecurityEvents({ type: 'soft_reset_step' })).some((e) => e.severity === 'LOW'), 'stored as LOW');
      assert.strictEqual(r1.body.error, r3.body.error);

      const ghostIp = newIp();
      let g;
      for (let i = 0; i < 3; i++) g = await login('nobody-here@example.com', 'wrong', ghostIp);
      await tick();
      assert.deepStrictEqual(g.body, r3.body, 'identical for an email with no account');
      assert.strictEqual(resets.length, 1, 'no email for it');
      console.log('✓ soft step: 3 failures -> reset_sent hint + one reset email, no phone alert; identical for unknown emails (no email)');
    }
    {
      resetAll();
      realAccounts.set('limits@example.com', 'pw');
      assert.strictEqual(await accounts.sendResetEmail('limits@example.com'), 'sent');
      assert.strictEqual(await accounts.sendResetEmail('limits@example.com'), 'skipped: cooldown');
      advance(16 * MIN);
      assert.strictEqual(await accounts.sendResetEmail('limits@example.com'), 'sent');
      advance(16 * MIN);
      assert.strictEqual(await accounts.sendResetEmail('limits@example.com'), 'sent');
      advance(16 * MIN);
      assert.strictEqual(await accounts.sendResetEmail('limits@example.com'), 'skipped: daily limit');
      locks.lock('limits2@example.com', { count: 5, windowLabel: '5 min' });
      realAccounts.set('limits2@example.com', 'pw');
      assert.strictEqual(await accounts.sendResetEmail('limits2@example.com'), 'skipped: account locked');
      const f1 = await raw('POST', '/api/auth/forgot-password', { ip: newIp(), body: { email: 'limits@example.com' } });
      const f2 = await raw('POST', '/api/auth/forgot-password', { ip: newIp(), body: { email: 'not-a-user@example.com' } });
      assert.deepStrictEqual(f1.body, f2.body, 'the Forgot password answer is the same whatever happens');
      console.log('✓ reset emails: max 1 per 15 min and 3 a day per account, never to a locked account; same answer when skipped');
    }
    {
      resetAll();
      realAccounts.set('slow@example.com', 'pw');
      resetDelay = 3000;
      const ip = newIp();
      await login('slow@example.com', 'x', ip);
      await login('slow@example.com', 'x', ip);
      const t0 = Date.now();
      const r = await login('slow@example.com', 'x', ip);
      assert.strictEqual(r.body.hint, 'reset_sent');
      assert.ok(Date.now() - t0 < 1000, `the login answer didn't wait for the email (${Date.now() - t0} ms)`);
      console.log('✓ soft step: the login response does not wait for the email to send');
    }
    {
      resetAll();
      realAccounts.set('clear@example.com', 'good');
      const ip = newIp();
      await login('clear@example.com', 'bad', ip);
      await login('clear@example.com', 'bad', ip);
      assert.strictEqual((await login('clear@example.com', 'good', ip)).status, 200);
      await login('clear@example.com', 'bad', ip);
      const r = await login('clear@example.com', 'bad', ip);
      assert.ok(!r.body.hint, 'the counter started again after the successful login');
      console.log('✓ a successful login clears the failure counter');
    }

    // ---------------- lockout ----------------
    {
      resetAll();
      realAccounts.set('lockme@example.com', SECRET_PASSWORD);
      const ip = newIp();
      for (let i = 0; i < 4; i++) assert.strictEqual((await login('lockme@example.com', 'wrong', ip)).status, 401);
      assert.ok(!locks.getLock('lockme@example.com'), '4 failures: not locked');
      const fifth = await login('lockme@example.com', 'wrong', ip);
      assert.strictEqual(fifth.status, 429);
      await tick();
      const calls = signInCalls;
      const sixth = await login('lockme@example.com', SECRET_PASSWORD, ip);
      assert.strictEqual(sixth.status, 429, 'the right password is refused while locked');
      assert.strictEqual(signInCalls, calls, 'Supabase was not called');
      assert.deepStrictEqual(sixth.body, {
        code: 'account_locked',
        error: 'Your account has been locked to keep it safe after too many unsuccessful sign-in attempts. Please contact the CodeCraft team to unlock it.',
        message: 'Your account has been locked to keep it safe after too many unsuccessful sign-in attempts. Please contact the CodeCraft team to unlock it.',
        support: 'support@example.com',
      });
      const lockAlert = sentAlerts.find((a) => a.startsWith('SECURITY ALERT (HIGH): Account locked'));
      assert.ok(lockAlert, sentAlerts.join(' | '));
      for (const line of ['Account: lockme@example.com', 'Failed attempts: 5 in 5 min', `IP(s): ${ip}`, 'Locked at: 2026-12-05', 'To unlock it, reply here: unlock lockme@example.com']) {
        assert.ok(lockAlert.includes(line), `${line} in ${lockAlert}`);
      }
      assert.strictEqual(mails.length, 1, 'one email to the account holder');
      assert.strictEqual(mails[0].to, 'lockme@example.com');
      assert.ok(!mails[0].text.includes(ip) && !mails[0].text.includes(SECRET_PASSWORD) && mails[0].text.includes('support@example.com'));
      assert.ok((await memory.getAccountLock('lockme@example.com')), 'a real account\'s lock is in the table');

      // Attempts while locked don't change the lock.
      const before = { ...locks.getLock('lockme@example.com') };
      for (let i = 0; i < 4; i++) await login('lockme@example.com', 'wrong', ip);
      const after = locks.getLock('lockme@example.com');
      assert.strictEqual(after.locked_at, before.locked_at);
      assert.strictEqual(after.locked_until, before.locked_until);
      assert.strictEqual(after.failed_count, before.failed_count);
      await tick();
      assert.ok(sentAlerts.some((a) => a.includes('keeps trying a locked account')), 'one MEDIUM alert for repeated tries');

      // No expiry by default.
      advance(30 * 24 * 60 * MIN);
      assert.strictEqual((await login('lockme@example.com', SECRET_PASSWORD, newIp())).status, 429, 'still locked 30 days later');
      // A password reset does not unlock.
      realAccounts.set('lockme@example.com', 'brand-new-password');
      assert.strictEqual((await login('lockme@example.com', 'brand-new-password', newIp())).status, 429, 'a reset password does not unlock it');
      console.log('✓ lock: 5 failures in 5 min lock it (4 don\'t); the right password is refused (429, Supabase not called); attempts don\'t extend it; no expiry; a reset doesn\'t unlock');

      // Survives a restart.
      locks._reset();
      assert.strictEqual(await locks.loadFromStore(), 1);
      assert.strictEqual((await login('lockme@example.com', 'brand-new-password', newIp())).status, 429, 'reloaded after a restart');
      console.log('✓ lock: a real account\'s lock survives a restart (reloaded from the table)');
    }
    {
      resetAll();
      const ip = newIp();
      for (let i = 0; i < 5; i++) { await login('spaced@example.com', 'wrong', ip); advance(1.5 * MIN); }
      assert.ok(!locks.getLock('spaced@example.com'), '5 spread over 6 minutes: not the fast tier');

      resetAll();
      const ip2 = newIp();
      for (let i = 0; i < 10; i++) { await login('hourly@example.com', 'wrong', ip2); advance(5.5 * MIN); }
      assert.ok(locks.getLock('hourly@example.com'), '10 failures within an hour lock it (slower tier)');
      console.log('✓ lock: 5 spread over 6 min don\'t lock; the slower tier locks at 10 within an hour');
    }
    {
      resetAll();
      realAccounts.set('real@example.com', 'pw');
      const ipA = newIp();
      const ipB = newIp();
      let a;
      let b;
      for (let i = 0; i < 5; i++) { a = await login('real@example.com', 'wrong', ipA); b = await login('fake-person@example.com', 'wrong', ipB); }
      await tick();
      assert.deepStrictEqual(a, b, 'the same answer for an email with no account');
      assert.strictEqual(await memory.getAccountLock('fake-person@example.com'), null, 'never written to the table');
      assert.ok(await memory.getAccountLock('real@example.com'));
      assert.strictEqual(mails.filter((m) => m.to === 'fake-person@example.com').length, 0, 'no email to a non-account');
      console.log('✓ lock: an email with no account gets the same answer; its lock is memory-only and no email is sent');
    }
    {
      resetAll();
      config.security.lockDurationMinutes = 1;
      realAccounts.set('timed@example.com', 'pw');
      const ip = newIp();
      for (let i = 0; i < 5; i++) await login('timed@example.com', 'wrong', ip);
      assert.strictEqual((await login('timed@example.com', 'pw', ip)).status, 429);
      advance(2 * MIN);
      assert.strictEqual((await login('timed@example.com', 'pw', newIp())).status, 200, 'a timed lock ends by itself');
      await tick();
      assert.ok(sentAlerts.some((a) => a.includes('Account unlocked') && a.includes('How: timer')));
      console.log('✓ lock: with SECURITY_LOCK_DURATION_MINUTES set, it unlocks itself (and says so)');
    }
    {
      resetAll();
      config.security.maxAlertsPerHour = 0; // the cap is "full": only lock/unlock (HIGH) get through
      realAccounts.set('tg@example.com', 'pw');
      const ip = newIp();
      for (let i = 0; i < 5; i++) await login('tg@example.com', 'wrong', ip);
      await tick();
      assert.ok(sentAlerts.some((a) => a.includes('Account locked')), 'lock alert not capped');

      assert.strictEqual(await security.telegramCommands.handle('12345', 'unlock tg@example.com'), null, 'another chat: not a command');
      assert.ok(locks.getLock('tg@example.com'), 'still locked');
      const listReply = await raw('POST', '/webhooks/telegram', { ip: newIp(), headers: { 'X-Telegram-Bot-Api-Secret-Token': 'right-telegram-secret' }, body: { message: { message_id: 501, chat: { id: 999001 }, text: 'locks' } } });
      assert.strictEqual(listReply.status, 200);
      await tick();
      assert.ok(telegramReplies.some((r) => r.text.includes('tg@example.com')), JSON.stringify(telegramReplies));
      const bad = await security.telegramCommands.handle('999001', 'unlock not-an-email\nSECURITY ALERT');
      assert.ok(/isn't a valid email/.test(bad));
      await raw('POST', '/webhooks/telegram', { ip: newIp(), headers: { 'X-Telegram-Bot-Api-Secret-Token': 'right-telegram-secret' }, body: { message: { message_id: 502, chat: { id: 999001 }, text: 'unlock TG@example.com' } } });
      await tick();
      assert.ok(telegramReplies.some((r) => r.text === 'Unlocked tg@example.com'), JSON.stringify(telegramReplies));
      assert.strictEqual(locks.getLock('tg@example.com'), null);
      assert.ok((await memory.getAccountLock('tg@example.com')).cleared_by.startsWith('telegram'));
      assert.ok(sentAlerts.some((a) => a.includes('Account unlocked') && a.includes('How: telegram')), 'unlock alert not capped');
      assert.ok(mails.some((m) => m.to === 'tg@example.com' && /unlocked/i.test(m.subject)), 'unlock email');

      // Locked again right away: the alert isn't held back by the cooldown either.
      for (let i = 0; i < 5; i++) await login('tg@example.com', 'wrong', ip);
      await tick();
      assert.strictEqual(sentAlerts.filter((a) => a.includes('Account locked')).length, 2, 'second lock alert sent');
      console.log('✓ Telegram "locks"/"unlock" work from the owner chat only, reject a bad email; lock/unlock alerts skip the cooldown and cap');

      const deny = await raw('POST', '/api/security/unlock', { ip: newIp(), headers: { authorization: 'x-client' }, body: { email: 'tg@example.com' } });
      assert.strictEqual(deny.status, 403);
      const ok = await raw('POST', '/api/security/unlock', { ip: newIp(), headers: { authorization: 'x-owner' }, body: { email: 'tg@example.com' } });
      assert.deepStrictEqual(ok.body, { email: 'tg@example.com', unlocked: true });
      assert.strictEqual(locks.getLock('tg@example.com'), null);
      const events = await raw('GET', '/api/security/events?type=account_locked', { ip: newIp(), headers: { authorization: 'x-owner' } });
      assert.ok(events.body.length >= 2 && events.body.every((e) => e.type === 'account_locked'));
      console.log('✓ POST /api/security/unlock works for the owner, 403 for a client; GET /api/security/events filters by type');
    }
    {
      resetAll();
      // Email limits: at most 3 lock emails a day per account.
      realAccounts.set('often@example.com', 'pw');
      for (let round = 0; round < 4; round++) {
        const ip = newIp();
        for (let i = 0; i < 5; i++) await login('often@example.com', 'wrong', ip);
        await tick();
        await locks.unlock('often@example.com', 'endpoint');
        advance(1 * MIN);
      }
      assert.strictEqual(mails.filter((m) => /locked/i.test(m.subject) && !/unlocked/i.test(m.subject)).length, 3, 'max 3 lock emails a day');
      // SMTP not configured: the lock still works, one warning.
      resetAll();
      mailer.hooks.transport = null;
      const warnsBefore = logged.filter((l) => l.includes('account emails are off')).length;
      realAccounts.set('nosmtp@example.com', 'pw');
      const ip = newIp();
      for (let i = 0; i < 5; i++) await login('nosmtp@example.com', 'wrong', ip);
      await tick();
      assert.ok(locks.getLock('nosmtp@example.com'), 'still locked');
      realAccounts.set('nosmtp2@example.com', 'pw');
      const ip2 = newIp();
      for (let i = 0; i < 5; i++) await login('nosmtp2@example.com', 'wrong', ip2);
      await tick();
      assert.strictEqual(logged.filter((l) => l.includes('account emails are off')).length - warnsBefore, 1, 'one warning');
      console.log('✓ email: max 3 lock emails a day per account; without SMTP the lock still works and one warning is logged');
    }
    {
      resetAll();
      const ip = newIp();
      for (let i = 0; i < 11; i++) await login(`rl${i}@example.com`, 'wrong', ip);
      await tick();
      assert.ok(sentAlerts.some((a) => a.includes('Rate limit hit') && a.includes('Limit: sign-in')), 'rate limit alert');
      console.log('✓ hitting a rate limit raises an alert');
    }

    // ---------------- the password never leaks ----------------
    {
      const everything = [
        ...sentAlerts, ...mails.map((m) => JSON.stringify(m)), ...logged, ...telegramReplies.map((r) => r.text),
        JSON.stringify(await memory.listSecurityEvents({ limit: 5000 })),
        JSON.stringify(await memory.listActiveAccountLocks()),
      ].join('\n');
      assert.ok(!everything.includes(SECRET_PASSWORD), 'the password never appears in an alert, email, log line or row');
      console.log('✓ the password never appears in any alert, email, log line or stored row');
    }
  } finally {
    server.close();
  }
  console.log('\nsecurity-alerts: all checks passed');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
