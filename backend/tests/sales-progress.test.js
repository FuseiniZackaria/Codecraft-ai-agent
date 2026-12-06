// Live progress of a Sales run (core/salesProgress): it listens to the SAME
// events the Console shows (activityLog -> eventBus), tags them with the run and
// the user who started it, keeps only plain-language steps, and serves them only
// to that user. Display only: a failure in it never affects the run.

process.env.CC_TESTING = '1';
process.env.CC_FORCE_MEMORY_STORE = '1';

const assert = require('assert');
const http = require('http');
const express = require('express');
const ctx = require('../core/usage/context');
const activityLog = require('../core/activityLog');
const salesProgress = require('../core/salesProgress');

const ALICE = { id: 'user-alice', email: 'alice@example.com', role: 'admin', workspaceId: 'ws-1' };
const BOB = { id: 'user-bob', email: 'bob@example.com', role: 'client', workspaceId: 'ws-1' };
const RUN = 'run-0000-aaaa-1111';
const SECRET = 'FAKE-KEY-NOT-REAL-77341'; // a made-up marker: no error text may reach the page

// A fake "agent" that records the same events SalesAgent does for a lead search.
async function fakeLeadRun(taskId, { fail = false } = {}) {
  const r = (action, target, meta = {}) => activityLog.record('Sales Agent', action, target, { taskId, workspaceId: 'ws-1', ...meta });
  await r('task_started', 'sales', { instruction: 'Find 10 salons in Accra' });
  await r('plan_created', 'sales', { stepCount: 3 });
  for (let i = 0; i < 2; i++) {
    await r('step_started', 'websearch.search', { stepType: 'tool_call' });
    await r('tool_call', 'websearch.search', { args: { query: `salons accra ${i} key=${SECRET}` }, status: 'done' });
  }
  await r('step_started', 'thinking', { stepType: 'llm_call' });
  await r('llm_call', 'anthropic', { status: 'done' });
  await r('tool_call', 'websearch.search', { args: { query: '"Glow Salon" Accra contact email phone "contact us"' }, status: 'done' });
  await r('tool_call', 'websearch.search', { args: { query: 'Glow Salon Accra official website' }, status: 'done' });
  await r('approval_required', 'whatsapp.sendMessage', {});
  await r('approval_required', 'gmail.sendEmail', {});
  if (fail) {
    await r('task_failed', 'sales', { error: `Error: boom at /srv/app/agents/sales/SalesAgent.js:1180\n    at run (${SECRET})` });
    throw new Error('run failed');
  }
  await r('task_completed', 'sales', { stepCount: 3 });
}

// The app: fake auth (as requireAuth would: user context for the whole request),
// the real attach middleware on a "start run" route, and the real progress route.
const app = express();
app.use(express.json());
const users = { alice: ALICE, bob: BOB };
app.use((req, res, next) => {
  req.user = users[req.get('x-user')];
  if (!req.user) return res.status(401).json({ error: 'no' });
  ctx.runForUser(req.user, next);
});
app.post('/api/orchestrator/goal', salesProgress.attach, async (req, res) => {
  try {
    await fakeLeadRun(`task-${Date.now()}`, { fail: !!req.body?.fail });
    res.json({ tasks: [] });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
app.use('/api/sales', require('../api/salesProgressRoutes'));

let port;
function call(method, path, { user = 'alice', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: { 'x-user': user, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: t, body: (() => { try { return JSON.parse(t); } catch { return null; } })() }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

(async () => {
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  port = server.address().port;
  try {
    // 1. Events are tagged by run and user, turned into plain-language steps.
    {
      salesProgress._reset();
      const r = await call('POST', '/api/orchestrator/goal', { headers: { 'X-Progress-Run': RUN } });
      assert.strictEqual(r.status, 200);
      const v = (await call('GET', `/api/sales/runs/${RUN}/events`)).body;
      assert.strictEqual(v.status, 'done');
      assert.deepStrictEqual(v.steps.map((s) => s.key), ['start', 'search', 'choose', 'contacts', 'websites', 'drafts', 'done']);
      const search = v.steps.find((s) => s.key === 'search');
      assert.strictEqual(search.label, 'Searching the web for leads');
      assert.strictEqual(search.count, 2);
      assert.strictEqual(search.total, 2);
      assert.strictEqual(v.steps.find((s) => s.key === 'drafts').count, 2);
      assert.ok(v.steps.every((s) => s.done), 'all ticked when done');
      console.log('✓ a run\'s events are tagged and turned into plain steps (search 2 of 2, choose, contacts, websites, 2 pitches, done)');
    }

    // 2. Another user can't read it; events from a request without the run id are ignored.
    {
      assert.strictEqual((await call('GET', `/api/sales/runs/${RUN}/events`, { user: 'bob' })).status, 404, "bob can't read alice's run");
      assert.strictEqual((await call('GET', '/api/sales/runs/no-such-run-123/events')).status, 404);
      const before = JSON.stringify(salesProgress.viewFor(RUN, ALICE.id).steps);
      await ctx.runForUser(BOB, () => activityLog.record('Sales Agent', 'approval_required', 'x', { taskId: 't-bob', workspaceId: 'ws-1' }));
      await activityLog.record('Sales Agent', 'approval_required', 'x', { taskId: 't-none', workspaceId: 'ws-1' });
      assert.strictEqual(JSON.stringify(salesProgress.viewFor(RUN, ALICE.id).steps), before, 'other requests never land in this run');
      // Bob can't take over Alice's run id either.
      const r = await call('POST', '/api/orchestrator/goal', { user: 'bob', headers: { 'X-Progress-Run': RUN } });
      assert.strictEqual(r.status, 200, "bob's own request still works");
      assert.strictEqual((await call('GET', `/api/sales/runs/${RUN}/events`, { user: 'bob' })).status, 404);
      console.log('✓ a user can\'t read another user\'s run (404), and other requests\' events never mix in');
    }

    // 3. Secrets, paths, queries and stack traces never reach the page; failures are friendly.
    {
      salesProgress._reset();
      const RUN2 = 'run-0000-bbbb-2222';
      const r = await call('POST', '/api/orchestrator/goal', { headers: { 'X-Progress-Run': RUN2 }, body: { fail: true } });
      assert.strictEqual(r.status, 500);
      const res = await call('GET', `/api/sales/runs/${RUN2}/events`);
      assert.strictEqual(res.body.status, 'failed');
      assert.strictEqual(res.body.message, "Something went wrong and the run couldn't finish. Please try again.");
      for (const bad of [SECRET, '/srv/app', 'SalesAgent.js', 'salons accra', 'Glow Salon', 'at run', 'boom']) {
        assert.ok(!res.text.includes(bad), `"${bad}" must not reach the page`);
      }
      assert.strictEqual(salesProgress.friendlyFailure('AI provider error: Anthropic account is out of credit'), "The AI service is out of credit or has reached its limit, so the run stopped. Please try again later or ask the owner.");
      console.log('✓ secrets, queries, file paths and stack traces are stripped; a failure is a short friendly message');
    }

    // 4. Finished runs expire after about an hour.
    {
      const realNow = salesProgress.clock.now;
      const RUN3 = 'run-0000-cccc-3333';
      await call('POST', '/api/orchestrator/goal', { headers: { 'X-Progress-Run': RUN3 } });
      assert.ok(salesProgress.viewFor(RUN3, ALICE.id));
      const t0 = Date.now();
      salesProgress.clock.now = () => t0 + 59 * 60 * 1000;
      salesProgress.sweep();
      assert.ok(salesProgress.viewFor(RUN3, ALICE.id), 'kept for an hour');
      salesProgress.clock.now = () => t0 + 62 * 60 * 1000;
      salesProgress.sweep();
      assert.strictEqual(salesProgress.viewFor(RUN3, ALICE.id), null, 'gone after about an hour');
      assert.strictEqual((await call('GET', `/api/sales/runs/${RUN3}/events`)).status, 404);
      salesProgress.clock.now = realNow;
      console.log('✓ finished runs are dropped after about an hour');
    }

    // 5. A failure inside the progress code never breaks the run.
    {
      salesProgress._reset();
      const RUN4 = 'run-0000-dddd-4444';
      const runsMap = salesProgress._runs;
      const realGet = runsMap.get.bind(runsMap);
      runsMap.get = (k) => { if (k === RUN4) throw new Error('progress exploded'); return realGet(k); };
      const r = await call('POST', '/api/orchestrator/goal', { headers: { 'X-Progress-Run': RUN4 } });
      runsMap.get = realGet;
      assert.strictEqual(r.status, 200, 'the run itself completed normally');
      assert.deepStrictEqual(r.body, { tasks: [] });
      // A bad run id is simply ignored.
      assert.strictEqual((await call('POST', '/api/orchestrator/goal', { headers: { 'X-Progress-Run': '../../etc' } })).status, 200);
      console.log('✓ a failure in the progress code (or a bad run id) never breaks the run');
    }

    // 6. While running: the step count and an overall bar are known.
    {
      salesProgress._reset();
      const run = salesProgress.startRun({ runId: 'run-0000-eeee-5555', userId: ALICE.id });
      await ctx.runForUser(ALICE, () => ctx.withDetails({ progressRunId: run.id }, async () => {
        await activityLog.record('Sales Agent', 'plan_created', 'sales', { taskId: 't', stepCount: 4 });
        await activityLog.record('Sales Agent', 'step_started', 'websearch.search', { taskId: 't', stepType: 'tool_call' });
        await activityLog.record('Sales Agent', 'tool_call', 'websearch.search', { taskId: 't', args: { query: 'x' }, status: 'done' });
      }));
      const v = salesProgress.viewFor('run-0000-eeee-5555', ALICE.id);
      assert.strictEqual(v.status, 'running');
      assert.deepStrictEqual(v.progress, { done: 1, total: 4 });
      assert.strictEqual(v.steps[v.steps.length - 1].done, false, 'the current step is still open');
      console.log('✓ while running: overall progress (1 of 4) and the current step are reported');
    }
  } finally {
    server.close();
  }
  console.log('\nsales-progress: all checks passed');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
