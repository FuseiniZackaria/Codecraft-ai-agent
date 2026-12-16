const rateLimit = require('express-rate-limit');

/**
 * Same answer as before (the limiter's own status and message), plus a security
 * alert for the IP (core/security, cooldown + hourly cap). Never breaks the response.
 */
function reportingHandler(name) {
  return (req, res, _next, options) => {
    try { require('./security/detector').recordRateLimited(req, name); } catch { /* never affects the response */ }
    res.status(options.statusCode).json(options.message);
  };
}

/**
 * General limiter for all authenticated /api routes - defense-in-depth
 * against a leaked session token or a runaway client bug, not the primary
 * access control (that's requireAuth/requireRole in server.js).
 */
const generalApiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests - please slow down and try again shortly.' },
  handler: reportingHandler('general API'),
});

/**
 * Much stricter limit specifically on submitting a new goal - this is the
 * single most expensive/consequential action in the whole system (real AI
 * calls, potentially real WhatsApp sends, potentially irreversible actions
 * once approved), so it gets its own tighter budget independent of the
 * general limiter above.
 */
const goalSubmissionLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many goals submitted this hour - please wait before submitting more.' },
  handler: reportingHandler('goal submissions'),
});

/**
 * /webhooks has no login (WhatsApp/Telegram can't authenticate as a user),
 * so this is its ONLY layer of abuse protection. Deliberately more generous
 * than the API limiters since real webhook traffic can legitimately burst.
 */
const webhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many webhook calls - rate limited.' },
  handler: reportingHandler('webhooks'),
});

/**
 * Admin-management mutations (grant/revoke admin role). Low cap because
 * these are rare, consequential actions - no legitimate workflow needs
 * dozens per hour, and a tight ceiling limits damage if an admin session
 * is compromised.
 */
const teamMutationLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many admin changes this hour - please wait before trying again.' },
  handler: reportingHandler('team changes'),
});

/**
 * Sign-in (POST /api/auth/login, /api/auth/forgot-password): about 10 tries per
 * 15 minutes per IP. The per-account "reset link" step and the account lock are
 * separate (core/security).
 */
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many sign-in attempts from this connection - please wait 15 minutes and try again.' },
  handler: reportingHandler('sign-in'),
});

/**
 * Sending email sign-in codes, per connection (IP). Separate from loginLimiter
 * so asking for codes doesn't use up someone's password attempts. Each email
 * also has its own cooldown and hourly cap (core/security/accounts.js).
 */
const loginCodeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many sign-in codes requested from this connection - please wait 15 minutes and try again.' },
  handler: reportingHandler('sign-in code'),
});

module.exports = { generalApiLimiter, goalSubmissionLimiter, webhookLimiter, teamMutationLimiter, loginLimiter, loginCodeLimiter };