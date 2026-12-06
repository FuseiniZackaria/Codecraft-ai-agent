/**
 * Text that came from an attacker (a path, an email they typed, a user agent)
 * is made safe before it goes into an alert, an email, a log line or a row:
 * control characters and line breaks removed (so it can't fake extra lines in
 * an alert), and cut to ~100 characters.
 */
const MAX = 100;

// C0/C1 control characters (incl. CR, LF, TAB), Unicode line/paragraph separators and
// bidi overrides (they could fake extra lines or reorder text). Built from code points
// so no invisible characters sit in this file.
const UNSAFE_RANGES = [[0x00, 0x1f], [0x7f, 0x9f], [0x2028, 0x2029], [0x202a, 0x202e], [0x2066, 0x2069]];
const isUnsafe = (code) => UNSAFE_RANGES.some(([a, b]) => code >= a && code <= b);
const stripUnsafe = (s) => Array.from(s, (ch) => (isUnsafe(ch.codePointAt(0)) ? ' ' : ch)).join('');

function clean(value, max = MAX) {
  if (value === null || value === undefined) return '';
  const s = stripUnsafe(String(value))
    .replace(/\s{2,}/g, ' ')
    .trim();
  return s.length > max ? `${s.slice(0, max)}...` : s;
}

/** Lowercased, trimmed email (the lock key). Not validated here. */
function normEmail(email) {
  return String(email || '').trim().toLowerCase();
}

const EMAIL_RE = /^[^\s@<>()",;:\\]+@[^\s@<>()",;:\\]+\.[a-z]{2,}$/i;
function isEmail(email) {
  const e = normEmail(email);
  return e.length <= 254 && EMAIL_RE.test(e);
}

module.exports = { clean, normEmail, isEmail };
