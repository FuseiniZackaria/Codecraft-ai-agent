const config = require('../../config');

/**
 * Plain-text emails to an ACCOUNT HOLDER about their own account being locked
 * or unlocked, over SMTP (nodemailer).
 *
 * APPROVED EXCEPTION (owner's decision): outbound messages normally wait for the
 * owner's approval. These two fixed templates - plus Supabase's own password-reset
 * email (see accounts.js) - are allowed to go out automatically, ONLY to existing
 * accounts and within the limits in locks.js / accounts.js. Do not reuse this
 * sender for anything else.
 *
 * Not configured (SMTP_HOST / SECURITY_EMAIL_FROM unset) -> nothing is sent, one
 * warning is logged, and everything else (the lock itself, alerts) still works.
 */

let transport = null;
let warned = false;
const hooks = { transport: null }; // tests put a fake transport here

function isConfigured() {
  const e = config.security.email;
  return !!(e.smtpHost && e.from);
}

function support() {
  return config.security.supportContact || 'the CodeCraft team';
}

const TEMPLATES = {
  locked: () => ({
    subject: 'Your CodeCraft account has been locked',
    text:
      "Hi, someone tried to sign in to your CodeCraft account several times with the wrong password, so we locked it to keep it safe. " +
      `If that was you, please contact the CodeCraft team to unlock it: ${support()}. ` +
      "If it wasn't you, you don't need to do anything, but it's a good idea to change your password after it's unlocked.",
  }),
  unlocked: () => ({
    subject: 'Your CodeCraft account has been unlocked',
    text: `Hi, your account has been unlocked. You can sign in again. If you have any questions, contact the CodeCraft team: ${support()}.`,
  }),
};

/** Send one of the fixed templates. Returns 'sent' | 'not_configured' | 'failed: ...'. Never throws. */
async function sendTemplate(to, name) {
  const tpl = TEMPLATES[name];
  if (!tpl) return 'failed: unknown template';
  const t = hooks.transport || (isConfigured() ? (transport ||= createTransport()) : null);
  if (!t) {
    if (!warned) {
      warned = true;
      console.warn('[security] account emails are off: set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS and SECURITY_EMAIL_FROM to send lock/unlock emails');
    }
    return 'not_configured';
  }
  try {
    const { subject, text } = tpl();
    await t.sendMail({ from: config.security.email.from, to, subject, text });
    return 'sent';
  } catch (err) {
    console.warn(`[security] ${name} email failed: ${err.message}`);
    return `failed: ${err.message}`;
  }
}

function createTransport() {
  const e = config.security.email;
  return require('nodemailer').createTransport({
    host: e.smtpHost,
    port: e.smtpPort,
    secure: Number(e.smtpPort) === 465,
    auth: e.smtpUser ? { user: e.smtpUser, pass: e.smtpPass || '' } : undefined,
  });
}

function _reset() { warned = false; transport = null; }

module.exports = { sendTemplate, isConfigured, TEMPLATES, hooks, _reset };
