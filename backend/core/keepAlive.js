/**
 * Keep-alive: stops Render's free tier putting the backend to sleep.
 *
 * Render's free web services sleep after 15 minutes with no incoming
 * requests, and the next visitor then waits 30-60 seconds while it wakes.
 * Every few minutes this calls the service's own PUBLIC address (/health),
 * which counts as an incoming request, so it never goes idle. Free: no
 * outside service, no account. (Render's free tier includes 750 hours a
 * month, enough for one service to run all month.)
 *
 * On by default on Render only (Render sets RENDER_EXTERNAL_URL itself).
 *   KEEP_ALIVE=false            turn it off (e.g. on a paid plan that never sleeps)
 *   KEEP_ALIVE_URL=https://...  ping this address instead
 *   KEEP_ALIVE_MINUTES=10       how often (1-14; must stay under Render's 15)
 */
const DEFAULT_MINUTES = 10;

function settings(env = process.env) {
  if (String(env.KEEP_ALIVE || '').toLowerCase() === 'false') return null;
  const base = (env.KEEP_ALIVE_URL || env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) return null;
  const n = Number(env.KEEP_ALIVE_MINUTES);
  const minutes = Number.isFinite(n) && n >= 1 && n <= 14 ? n : DEFAULT_MINUTES;
  return { url: env.KEEP_ALIVE_URL ? base : `${base}/health`, minutes };
}

let timer = null;

/** Start pinging (no-op when not on Render or turned off). Returns the settings used, or null. */
function start({ env = process.env, fetchImpl = globalThis.fetch, log = console } = {}) {
  const s = settings(env);
  if (!s || !fetchImpl) return null;
  if (timer) return s; // already running
  const ping = async () => {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 20000);
      const res = await fetchImpl(s.url, { signal: ctrl.signal, headers: { 'User-Agent': 'CodeCraft-keep-alive' } });
      clearTimeout(t);
      if (!res.ok) log.warn?.(`[keep-alive] ${s.url} answered ${res.status}`);
    } catch (err) {
      log.warn?.(`[keep-alive] ping failed: ${err.message}`);
    }
  };
  timer = setInterval(ping, s.minutes * 60 * 1000);
  timer.unref?.();
  log.log?.(`[keep-alive] pinging ${s.url} every ${s.minutes} min so the server doesn't sleep`);
  return s;
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { start, stop, settings };
