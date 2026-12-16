// Rate limits on the sign-in endpoints (api/loginRoutes.js), through the real
// routes on a local server: password sign-in, email sign-in codes (send +
// verify) and forgot-password. Supabase, emails and alerts are stubbed -
// nothing leaves the machine. Also the keep-alive settings (core/keepAlive.js).

process.env.CC_TESTING = '1';
process.env.CC_FORCE_MEMORY_STORE = '1';
process.env.SUPABASE_URL = 'http://supabase.test';
process.env.SUPABASE_SERVICE_KEY = 'test-service-key';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';
delete process.env.SECURITY_LOCK_DURATION_MINUTES;

const assert = require('assert');
const http = require('http');
const express = require('express');
const config = require('../config');
const notifications = require('../core/notifications');
const security = require('../core/security');
const { clock } = require('../core/security/counters');
const accounts = require('../core/security/accounts');
const locks = require('../core/security/locks');
const alerts = require('../core/security/alerts');
const mailer = require('../core/security/mailer');
const keepAlive = require('../core/keepAlive');

let T = Date.UTC(2026, 11, 16, 9, 0, 0);
clock.now = () => T;
const advance = (ms) => { T += ms; };

notifications.notifySecurity = async () => ({ telegram: 'sent', whatsapp: 'sent' });
mailer.hooks.transport = { sendMail: async () => {} };
const realAccounts = new Map([['owner@example.com', 'right-password']]);
const goodCodes = new Map([['owner@example.com', '123456']]);
accounts.hooks.lookup = async (email) => realAccounts.has(email);
accounts.hooks.signIn = async (email, password) => (realAccounts.get(email) === password
  ? { data: { session: { access_token: 'at', refresh_token: 'rt' } }, error: null }
  : { data: { session: null }, error: { status: 400, message: 'Invalid login credentials' } });
const codesEmailed = [];
accounts.hooks.sendCode = async (email) => {
  if (!realAccounts.has(email)) return { error: { message: 'Signups not allowed for otp' } };
  codesEmailed.push(email);
  return { error: null };
};
accounts.hooks.verifyCode = async (email, token) => (goodCodes.get(email) === token
  ? { data: { session: { access_token: 'at-code', refresh_token: 'rt-code' } }, error: null }
  : { data: { session: null }, error: { status: 403, message: 'Token has expired or is invalid' } });
const resets = [];
accounts.hooks.sendReset = async (email) => { resets.push(email); return { error: null }; };

const app = express();
app.set('trust proxy', 1);
app.use(express.json());
app.use('/api/auth', require('../api/loginRoutes'));

let port;
function post(path, body, ip) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1', port, path, method: 'POST',
      headers: { 'X-Forwarded-For': ip, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* not json */ } resolve({ status: res.statusCode, body: json, text }); });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}
let ipN = 0;
const newIp = () => `198.51.100.${++ipN}`;
const tick = () => new Promise((r) => setTimeout(r, 40));
function resetAll() {
  security.detector._reset();
  alerts._reset();
  locks._reset();
  accounts._reset();
  codesEmailed.length = 0;
  resets.length = 0;
  config.security.lockDurationMinutes = 0;
}

(async () => {
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  port = server.address().port;
  try {
    // 1. Password sign-in: 10 attempts per connection per 15 minutes.
    {
      resetAll();
      const ip = newIp();
      const statuses = [];
      for (let i = 0; i < 11; i++) {
        // A different email each time, so only the per-connection limit applies.
        statuses.push((await post('/api/auth/login', { email: `nobody${i}@example.com`, password: 'wrong' }, ip)).status);
      }
      assert.deepStrictEqual(statuses.slice(0, 10), Array(10).fill(401));
      assert.strictEqual(statuses[10], 429, 'the 11th try from one connection is refused');
      console.log('✓ password sign-in: 10 tries per connection, then 429');
    }

    // 2. Password sign-in: wrong passwords for ONE email lock it, from any connection.
    {
      resetAll();
      let last;
      for (let i = 0; i < 5; i++) last = await post('/api/auth/login', { email: 'owner@example.com', password: 'wrong' }, newIp());
      assert.strictEqual(last.status, 429);
      assert.strictEqual(last.body.code, 'account_locked');
      const right = await post('/api/auth/login', { email: 'owner@example.com', password: 'right-password' }, newIp());
      assert.strictEqual(right.status, 429, 'locked even with the right password');
      console.log('✓ password sign-in: 5 wrong passwords for one email lock it (per email, any connection)');
    }

    // 3. Email code: one per email per minute, and the same answer for unknown emails.
    {
      resetAll();
      const a = await post('/api/auth/email-code', { email: 'owner@example.com' }, newIp());
      assert.strictEqual(a.status, 200);
      assert.deepStrictEqual(codesEmailed, ['owner@example.com']);
      const again = await post('/api/auth/email-code', { email: 'owner@example.com' }, newIp());
      assert.strictEqual(again.status, 429, 'a second code within the cooldown is refused, even from another connection');
      assert.strictEqual(again.body.code, 'code_wait');
      assert.ok(again.body.waitSeconds > 0 && again.body.waitSeconds <= 60);
      assert.strictEqual(codesEmailed.length, 1);
      const unknown = await post('/api/auth/email-code', { email: 'stranger@example.com' }, newIp());
      assert.strictEqual(unknown.status, 200, 'unknown emails get the same answer');
      assert.deepStrictEqual(unknown.body, a.body);
      advance(61 * 1000);
      assert.strictEqual((await post('/api/auth/email-code', { email: 'owner@example.com' }, newIp())).status, 200, 'allowed again after the cooldown');
      console.log('✓ email code: 1 per email per minute (any connection), same answer for unknown emails');
    }

    // 4. Email code: at most 5 per email per hour.
    {
      resetAll();
      const statuses = [];
      for (let i = 0; i < 6; i++) {
        statuses.push((await post('/api/auth/email-code', { email: 'owner@example.com' }, newIp())).status);
        advance(61 * 1000);
      }
      assert.deepStrictEqual(statuses, [200, 200, 200, 200, 200, 429]);
      assert.strictEqual(codesEmailed.length, 5);
      console.log('✓ email code: at most 5 per email per hour');
    }

    // 5. Email code: 10 requests per connection per 15 minutes.
    {
      resetAll();
      const ip = newIp();
      const statuses = [];
      for (let i = 0; i < 11; i++) statuses.push((await post('/api/auth/email-code', { email: `person${i}@example.com` }, ip)).status);
      assert.deepStrictEqual(statuses.slice(0, 10), Array(10).fill(200));
      assert.strictEqual(statuses[10], 429);
      console.log('✓ email code: 10 requests per connection, then 429');
    }

    // 6. Code check: right code signs in; wrong codes count like wrong passwords and lock the account.
    {
      resetAll();
      const ok = await post('/api/auth/email-code/verify', { email: 'owner@example.com', code: '123456' }, newIp());
      assert.strictEqual(ok.status, 200);
      assert.strictEqual(ok.body.access_token, 'at-code');
      const bad = await post('/api/auth/email-code/verify', { email: 'owner@example.com', code: '000000' }, newIp());
      assert.strictEqual(bad.status, 401);
      let last;
      for (let i = 0; i < 4; i++) last = await post('/api/auth/email-code/verify', { email: 'owner@example.com', code: '000000' }, newIp());
      assert.strictEqual(last.status, 429);
      assert.strictEqual(last.body.code, 'account_locked');
      const right = await post('/api/auth/email-code/verify', { email: 'owner@example.com', code: '123456' }, newIp());
      assert.strictEqual(right.status, 429, 'a locked account cannot sign in with a code either');
      const pw = await post('/api/auth/login', { email: 'owner@example.com', password: 'right-password' }, newIp());
      assert.strictEqual(pw.status, 429, 'and the lock covers password sign-in too');
      const badShape = await post('/api/auth/email-code/verify', { email: 'owner@example.com', code: 'abc' }, newIp());
      assert.strictEqual(badShape.status, 400);
      console.log('✓ code check: right code signs in; 5 wrong codes lock the account (codes and passwords)');
    }

    // 7. Code check: 10 tries per connection per 15 minutes (shared with password sign-in).
    {
      resetAll();
      const ip = newIp();
      const statuses = [];
      for (let i = 0; i < 11; i++) statuses.push((await post('/api/auth/email-code/verify', { email: `x${i}@example.com`, code: '999999' }, ip)).status);
      assert.deepStrictEqual(statuses.slice(0, 10), Array(10).fill(401));
      assert.strictEqual(statuses[10], 429);
      console.log('✓ code check: 10 tries per connection, then 429');
    }

    // 8. Forgot password: per connection, and per email (cooldown).
    {
      resetAll();
      const ip = newIp();
      const statuses = [];
      for (let i = 0; i < 11; i++) statuses.push((await post('/api/auth/forgot-password', { email: 'owner@example.com' }, ip)).status);
      assert.deepStrictEqual(statuses.slice(0, 10), Array(10).fill(200), 'same quick answer every time');
      assert.strictEqual(statuses[10], 429);
      await tick();
      assert.strictEqual(resets.length, 1, 'only one reset email despite 10 accepted requests (per-email cooldown)');
      console.log('✓ forgot password: 10 per connection, and only 1 email per account per cooldown');
    }

    // 9. Keep-alive: on Render only, every 10 minutes by default, can be turned off.
    {
      assert.strictEqual(keepAlive.settings({}), null, 'off when not on Render');
      assert.deepStrictEqual(keepAlive.settings({ RENDER_EXTERNAL_URL: 'https://codecraft.example.com/' }), { url: 'https://codecraft.example.com/health', minutes: 10 });
      assert.strictEqual(keepAlive.settings({ RENDER_EXTERNAL_URL: 'https://x.example.com', KEEP_ALIVE: 'false' }), null);
      assert.strictEqual(keepAlive.settings({ RENDER_EXTERNAL_URL: 'https://x.example.com', KEEP_ALIVE_MINUTES: '30' }).minutes, 10, 'never longer than Render\'s 15-minute sleep');
      assert.strictEqual(keepAlive.settings({ KEEP_ALIVE_URL: 'https://ping.example.com/health', KEEP_ALIVE_MINUTES: '5' }).url, 'https://ping.example.com/health');
      const calls = [];
      const s = keepAlive.start({ env: { RENDER_EXTERNAL_URL: 'https://x.example.com' }, fetchImpl: async (u) => { calls.push(u); return { ok: true }; }, log: {} });
      assert.strictEqual(s.url, 'https://x.example.com/health');
      keepAlive.stop();
      console.log('✓ keep-alive: pings /health every 10 min on Render, off elsewhere or with KEEP_ALIVE=false');
    }
  } finally {
    server.close();
  }
  console.log('\nauth-limits: all checks passed');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
