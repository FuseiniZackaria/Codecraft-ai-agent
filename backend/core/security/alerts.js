const config = require('../../config');
const { clock } = require('./counters');
const { clean } = require('./sanitize');

/**
 * Security alerts to the owner (Telegram first, then WhatsApp - see
 * notifications.notifySecurity) and the security_events table.
 *
 * Flood protection, so an attacker can't spam the owner's phone:
 *   - cooldown: the same (rule, IP or email) alerts again only after
 *     SECURITY_ALERT_COOLDOWN_MINUTES, with the updated count;
 *   - hourly cap: after SECURITY_MAX_ALERTS_PER_HOUR alerts, the rest are held and
 *     ONE summary goes out when the hour ends. HIGH alerts always go through.
 *   - lock / unlock alerts skip the cooldown too (bypassCooldown).
 *
 * One row per alert-worthy event (when an alert is sent or held) - never one
 * per request. Never throws: callers fire and forget.
 */

const lastSent = new Map(); // "type|key" -> time last alerted
const LAST_SENT_MAX = 10000;
const cap = { windowStart: 0, sent: 0, held: [], timer: null };

const minutes = (n) => n * 60 * 1000;

function utc(t = clock.now()) {
  return `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** The alert text. Every value from a request is cleaned (no line breaks, <= ~100 chars). */
function format({ severity, title, lines = [], meaning = null, footer = null }) {
  const out = [`SECURITY ALERT (${severity}): ${title}`];
  for (const [label, value] of lines) {
    if (value === null || value === undefined || value === '') continue;
    out.push(`${label}: ${clean(value)}`);
  }
  if (meaning) out.push(`What it means: ${meaning}`);
  if (footer) out.push(footer);
  return out.join('\n');
}

async function store(row) {
  try {
    await require('../../memory').saveSecurityEvent(row);
  } catch (err) {
    console.warn(`[security] event not saved (${row.type}): ${err.message}`);
  }
}

async function send(text) {
  if (!config.security.alertsEnabled) return false;
  try {
    const results = await require('../notifications').notifySecurity(text);
    const ok = results && (results.telegram === 'sent' || results.whatsapp === 'sent');
    if (!ok) console.warn(`[security] alert not delivered on any channel: ${JSON.stringify(results)}`);
    return !!ok;
  } catch (err) {
    console.warn(`[security] alert sender failed: ${err.message}`);
    return false;
  }
}

function scheduleSummary() {
  if (cap.timer) return;
  const wait = Math.max(0, cap.windowStart + minutes(60) - clock.now());
  cap.timer = setTimeout(() => { flushSummary().catch(() => {}); }, wait);
  cap.timer.unref?.();
}

/** The one summary for alerts held back by the hourly cap. */
async function flushSummary() {
  if (cap.timer) { clearTimeout(cap.timer); cap.timer = null; }
  const held = cap.held.splice(0);
  cap.windowStart = clock.now();
  cap.sent = 0;
  if (!held.length) return null;
  const byIp = new Map();
  for (const h of held) if (h.ip) byIp.set(h.ip, (byIp.get(h.ip) || 0) + 1);
  const top = [...byIp.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([ip, n]) => `${clean(ip, 45)} (${n})`).join(', ');
  const types = [...new Set(held.map((h) => h.title))].slice(0, 5).join(', ');
  const text = [
    `SECURITY ALERT (SUMMARY): ${held.length} more event${held.length === 1 ? '' : 's'} suppressed in the last hour (alert limit reached)`,
    top ? `Top IPs: ${top}` : null,
    types ? `Types: ${types}` : null,
    'Details: GET /api/security/events',
  ].filter(Boolean).join('\n');
  await send(text);
  return text;
}

/**
 * Raise a security event.
 * @param {object} e
 *   type, severity ('HIGH'|'MEDIUM'|'LOW'), title, key (cooldown key: IP or email),
 *   ip, email, path, method, userAgent, count, details, lines, meaning, footer,
 *   bypassCooldown (lock/unlock), alert (false = store only, e.g. LOW events)
 * @returns {Promise<{stored: boolean, alerted: boolean, suppressed?: string}>}
 */
async function raise(e) {
  try {
    const now = clock.now();
    const row = {
      type: e.type,
      severity: e.severity,
      ip: e.ip ? clean(e.ip, 45) : null,
      email_attempted: e.email ? clean(e.email, 100) : null,
      path: e.path ? clean(e.path) : null,
      method: e.method ? clean(e.method, 10) : null,
      user_agent: e.userAgent ? clean(e.userAgent) : null,
      count: Number.isFinite(e.count) ? e.count : null,
      details: e.details || {},
      alerted: false,
      created_at: new Date(now).toISOString(),
    };

    if (e.alert === false || e.severity === 'LOW') {
      await store(row);
      return { stored: true, alerted: false };
    }

    // Cooldown: same rule + same IP/email -> nothing new (no alert, no row).
    const cdKey = `${e.type}|${e.key || e.ip || e.email || ''}`;
    if (!e.bypassCooldown) {
      const last = lastSent.get(cdKey);
      if (last && now - last < minutes(config.security.alertCooldownMinutes)) return { stored: false, alerted: false, suppressed: 'cooldown' };
    }
    if (!lastSent.has(cdKey) && lastSent.size >= LAST_SENT_MAX) lastSent.delete(lastSent.keys().next().value);
    lastSent.set(cdKey, now);

    // Hourly cap (HIGH always goes through).
    if (!cap.windowStart || now - cap.windowStart >= minutes(60)) {
      if (cap.held.length) await flushSummary();
      cap.windowStart = now;
      cap.sent = 0;
    }
    if (e.severity !== 'HIGH' && cap.sent >= config.security.maxAlertsPerHour) {
      cap.held.push({ ip: row.ip, title: e.title });
      scheduleSummary();
      row.details = { ...row.details, held: 'hourly alert limit' };
      await store(row);
      return { stored: true, alerted: false, suppressed: 'cap' };
    }
    cap.sent++;

    row.alerted = await send(format(e));
    await store(row);
    return { stored: true, alerted: row.alerted };
  } catch (err) {
    console.warn(`[security] could not raise ${e?.type}: ${err.message}`);
    return { stored: false, alerted: false };
  }
}

function _reset() {
  lastSent.clear();
  if (cap.timer) clearTimeout(cap.timer);
  Object.assign(cap, { windowStart: 0, sent: 0, held: [], timer: null });
}

module.exports = { raise, format, flushSummary, utc, _reset, _cap: cap };
