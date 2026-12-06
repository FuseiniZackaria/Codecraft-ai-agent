/**
 * core/security - security alerts, the "reset link" step and account locks.
 *
 *   detector.js         the rules (failed logins, probes, scanners, 401/403, rate limits, webhooks)
 *   locks.js            account locks (only the owner unlocks)
 *   accounts.js         server-side sign-in, account lookup, Supabase reset emails (+ limits)
 *   alerts.js           alert text, cooldown, hourly cap + summary, security_events rows
 *   mailer.js           lock / unlock emails to the account holder (SMTP)
 *   telegramCommands.js owner-only "unlock" / "locks" over Telegram
 *
 * No automatic IP blocking: the only automatic actions are the account lock and
 * the fixed emails.
 */
const detector = require('./detector');
const locks = require('./locks');
const accounts = require('./accounts');
const alerts = require('./alerts');
const sanitize = require('./sanitize');
const telegramCommands = require('./telegramCommands');

const KEEP_DAYS = 90;

/** Startup: reload locks (a restart frees nobody) and start the daily 90-day cleanup. */
async function init() {
  await locks.loadFromStore();
  const cleanup = async () => {
    try {
      const before = new Date(Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000).toISOString();
      const n = await require('../../memory').deleteSecurityEventsBefore(before);
      if (n) console.log(`[security] removed ${n} security event(s) older than ${KEEP_DAYS} days`);
    } catch (err) {
      console.warn(`[security] cleanup failed: ${err.message}`);
    }
  };
  const first = setTimeout(cleanup, 60 * 1000);
  first.unref?.();
  const daily = setInterval(cleanup, 24 * 60 * 60 * 1000);
  daily.unref?.();
}

module.exports = { ...detector, detector, locks, accounts, alerts, sanitize, telegramCommands, init };
