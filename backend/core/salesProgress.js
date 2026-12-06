const ctx = require('./usage/context');
const bus = require('./eventBus');

/**
 * Live progress of a Sales Manager run, for the Sales page.
 *
 * NOT a second progress system: it listens to the SAME events the Console shows
 * (activityLog.record -> core/eventBus). A run started from the Sales page sends
 * its own id (X-Progress-Run); attach() puts that id and the signed-in user into
 * the request's context, so every event recorded while the run works carries
 * them - no agent code changes, no extra AI or API calls.
 *
 * Only short plain-language steps and counts are kept - never the raw events
 * (no queries, keys, tokens, file paths, errors or tool output). A failure is a
 * fixed friendly message. Everything here is wrapped so a bug in it can never
 * break the run itself.
 */

const clock = { now: () => Date.now() }; // overridable in tests
const runs = new Map(); // runId -> run
const MAX_RUNS = 500;
const MAX_STEPS = 60;
const KEEP_FINISHED_MS = 60 * 60 * 1000; // drop finished runs after about an hour
const MAX_RUN_MS = 6 * 60 * 60 * 1000; // and anything older than 6 hours
const RUN_ID = /^[A-Za-z0-9-]{8,64}$/;

// The steps the Sales page can show (key -> label). Labels are fixed text.
const LABELS = {
  start: 'Getting started',
  search: 'Searching the web for leads',
  choose: 'Reading the results and picking the best businesses',
  more: 'Searching more widely for leads',
  contacts: 'Looking up contact details',
  websites: 'Checking who already has a website',
  drafts: 'Writing pitches',
  working: 'Working on it',
  done: 'Done',
};

const FRIENDLY_FAILURES = [
  [/cap|credit|quota|billing|insufficient/i, "The AI service is out of credit or has reached its limit, so the run stopped. Please try again later or ask the owner."],
  [/overload|unavailable|timeout|timed out|503|429|rate/i, 'The AI or search service is busy right now. Please try again in a few minutes.'],
];
const GENERIC_FAILURE = "Something went wrong and the run couldn't finish. Please try again.";

function friendlyFailure(raw) {
  const text = String(raw || '');
  for (const [re, msg] of FRIENDLY_FAILURES) if (re.test(text)) return msg;
  return GENERIC_FAILURE;
}

function sweep() {
  const now = clock.now();
  for (const [id, r] of runs) {
    if ((r.finishedAt && now - r.finishedAt > KEEP_FINISHED_MS) || now - r.startedAt > MAX_RUN_MS) runs.delete(id);
  }
}
const sweeper = setInterval(sweep, 5 * 60 * 1000);
sweeper.unref?.();

/** Register a run (from the Sales page) for this user. Returns the run or null. */
function startRun({ runId, userId, workspaceId = null }) {
  if (!RUN_ID.test(String(runId || '')) || !userId) return null;
  const existing = runs.get(runId);
  if (existing) return existing.userId === userId ? existing : null; // never take over someone else's id
  sweep();
  if (runs.size >= MAX_RUNS) runs.delete(runs.keys().next().value);
  const run = {
    id: runId, userId, workspaceId, status: 'running', startedAt: clock.now(), finishedAt: null,
    steps: [], planned: 0, planDone: 0, inPlan: false, failureMessage: null, sawFailure: false, sawCompletion: false,
  };
  runs.set(runId, run);
  addStep(run, 'start');
  return run;
}

/** Current step stays open (spinner); a new kind of step closes the previous one (tick). */
function addStep(run, key, { count = null, total = null } = {}) {
  const last = run.steps[run.steps.length - 1];
  if (last && last.key === key && !last.done) {
    if (count !== null) last.count = count;
    if (total !== null) last.total = total;
    return last;
  }
  if (last) last.done = true;
  const step = { key, label: LABELS[key] || LABELS.working, count, total, at: new Date(clock.now()).toISOString(), done: false };
  run.steps.push(step);
  if (run.steps.length > MAX_STEPS) run.steps.splice(1, run.steps.length - MAX_STEPS);
  return step;
}

function countOf(run, key) {
  const s = [...run.steps].reverse().find((x) => x.key === key);
  return s?.count || 0;
}

/** Turn one Console event into a plain-language step for this run. */
function apply(run, event) {
  const { action, target } = event;
  const meta = event.metadata || {};
  switch (action) {
    case 'plan_created':
      run.planned = Number(meta.stepCount) || 0;
      run.planDone = 0;
      run.inPlan = run.planned > 0;
      run.searchTotal = run.planned > 1 ? run.planned - 1 : run.planned; // lead plans end with one "pick the leads" step
      run.searchDone = 0;
      break;
    case 'step_started':
      if (run.inPlan && target === 'websearch.search') addStep(run, 'search', { count: (run.searchDone || 0) + 1, total: run.searchTotal || null });
      else if (run.inPlan && meta.stepType === 'llm_call') addStep(run, 'choose');
      break;
    case 'tool_call':
    case 'llm_call': {
      if (meta.status === 'deferred_for_approval') break;
      if (run.inPlan) {
        run.planDone++;
        if (action === 'tool_call' && target === 'websearch.search') run.searchDone = (run.searchDone || 0) + 1;
        if (run.planDone >= run.planned) run.inPlan = false;
        break;
      }
      if (action !== 'tool_call' || target !== 'websearch.search') break;
      // After the plan: what kind of search it is (the query itself is never kept).
      const q = String(meta.args?.query || '').toLowerCase();
      if (/contact email phone|"contact us"/.test(q)) addStep(run, 'contacts', { count: countOf(run, 'contacts') + 1 });
      else if (/directory listing|reviews|email phone website|profile/.test(q) && !run.steps.some((s) => s.key === 'websites' || s.key === 'contacts')) addStep(run, 'more');
      else addStep(run, 'websites', { count: countOf(run, 'websites') + 1 });
      break;
    }
    case 'approval_required':
      addStep(run, 'drafts', { count: countOf(run, 'drafts') + 1 });
      break;
    case 'task_completed':
      run.sawCompletion = true;
      break;
    case 'task_failed':
      run.sawFailure = true;
      run.failureMessage = friendlyFailure(meta.error);
      break;
    default:
      break;
  }
}

// The one extra listener on the Console's event bus.
function onEvent(event) {
  try {
    const c = ctx.current();
    const runId = c?.progressRunId;
    if (!runId) return;
    const run = runs.get(runId);
    if (!run || run.status !== 'running') return;
    // Tagged by run AND user: an event from another person's request never lands here.
    if (c.userId && c.userId !== run.userId) return;
    apply(run, event);
  } catch { /* progress display must never affect the run */ }
}
bus.on('event', onEvent);

/** Mark a run finished (when the request that started it ends). */
function finishRun(runId, { ok = true, error = null } = {}) {
  const run = runs.get(runId);
  if (!run || run.status !== 'running') return;
  const failed = !ok || (run.sawFailure && !run.sawCompletion);
  run.status = failed ? 'failed' : 'done';
  run.finishedAt = clock.now();
  const last = run.steps[run.steps.length - 1];
  if (failed) {
    run.failureMessage = run.failureMessage || friendlyFailure(error);
  } else {
    if (last) last.done = true;
    addStep(run, 'done');
    run.steps[run.steps.length - 1].done = true;
  }
}

/**
 * Express middleware for the routes that start a run (POST /orchestrator/goal,
 * POST /chat/stream). With a valid X-Progress-Run header: registers the run for
 * this user and runs the rest of the request inside its context; marks it done
 * or failed when the response ends. Never blocks or changes the request.
 */
function attach(req, res, next) {
  let run = null;
  try {
    const runId = req.get('x-progress-run');
    if (runId && req.user?.id) run = startRun({ runId, userId: req.user.id, workspaceId: req.user.workspaceId || null });
  } catch { run = null; }
  if (!run) return next();
  // Finished when the route ENDS its response - not when the browser goes away
  // (a refresh or leaving the page must not end a run that is still working).
  // Ian's chat stream reports a failure as an "error" event with a 200 status.
  const write = res.write;
  res.write = function patchedWrite(chunk, ...rest) {
    try {
      const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : '';
      if (text.includes('"type":"error"')) {
        run.sawFailure = true;
        run.failureMessage = run.failureMessage || friendlyFailure(text);
      }
    } catch { /* never affects the response */ }
    return write.call(this, chunk, ...rest);
  };
  const end = res.end;
  res.end = function patchedEnd(...args) {
    try { finishRun(run.id, { ok: res.statusCode < 400 }); } catch { /* never affects the response */ }
    return end.apply(this, args);
  };
  return ctx.withDetails({ progressRunId: run.id }, next);
}

/** What the Sales page sees for one run - only if it is this user's. */
function viewFor(runId, userId) {
  const run = runs.get(String(runId || ''));
  if (!run || !userId || run.userId !== userId) return null;
  const plan = run.planned > 0 ? { done: Math.min(run.planDone, run.planned), total: run.planned } : null;
  return {
    id: run.id,
    status: run.status,
    startedAt: new Date(run.startedAt).toISOString(),
    finishedAt: run.finishedAt ? new Date(run.finishedAt).toISOString() : null,
    // Overall bar: known while the planned steps run; after that the page shows an animated bar.
    progress: run.status === 'running' && plan && run.inPlan ? plan : null,
    steps: run.steps.map(({ key, label, count, total, at, done }) => ({ key, label, count, total, at, done })),
    message: run.status === 'failed' ? run.failureMessage || GENERIC_FAILURE : null,
  };
}

function _reset() { runs.clear(); }

module.exports = { attach, startRun, finishRun, viewFor, friendlyFailure, sweep, LABELS, clock, _reset, _runs: runs, _onEvent: onEvent };
