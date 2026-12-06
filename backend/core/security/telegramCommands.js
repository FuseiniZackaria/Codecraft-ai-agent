const config = require('../../config');
const { clean, normEmail, isEmail } = require('./sanitize');
const locks = require('./locks');

/**
 * Owner-only Telegram commands, from the chat whose id is OWNER_TELEGRAM_CHAT_ID:
 *   "unlock someone@example.com" -> clears that lock
 *   "locks"                      -> lists the locked accounts
 * Returns the reply text, or null when the message is not an owner command - then
 * the normal Telegram flow carries on untouched. Messages from any other chat are
 * never treated as commands.
 */
// The rest of the message may span lines (it's then rejected as "not a valid email").
const COMMAND = /^\s*\/?(unlock|locks)\b\s*([\s\S]*)$/i;

async function handle(chatId, text) {
  const owner = String(config.notifications?.ownerTelegramChatId || '').trim();
  if (!owner || String(chatId) !== owner) return null;
  const m = String(text || '').match(COMMAND);
  if (!m) return null;
  const cmd = m[1].toLowerCase();

  if (cmd === 'locks') {
    if (m[2].trim()) return null; // "locks something" isn't the command
    const all = locks.list();
    if (!all.length) return 'No accounts are locked.';
    return ['Locked accounts:', ...all.map((l) => `- ${l.email} (since ${l.locked_at.slice(0, 16).replace('T', ' ')} UTC${l.locked_until ? `, until ${l.locked_until.slice(0, 16).replace('T', ' ')} UTC` : ''})`)].join('\n');
  }

  const email = normEmail(m[2]);
  if (!isEmail(email)) return `That isn't a valid email address: "${clean(m[2], 60)}". Send: unlock someone@example.com`;
  const done = await locks.unlock(email, 'telegram');
  return done ? `Unlocked ${email}` : `${email} wasn't locked.`;
}

module.exports = { handle };
