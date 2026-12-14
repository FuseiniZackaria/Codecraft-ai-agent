/**
 * Picks the most natural-sounding voice built into this phone or computer for
 * Ian to speak with (free - no voice service). Best first:
 *   - iPhone / Mac "Premium" and "Enhanced" voices (Siri-quality, downloaded in
 *     Settings > Accessibility > Spoken Content > Voices)
 *   - Microsoft Edge "Natural" voices, Chrome's "Google US/UK English"
 *   - any other English voice; Apple's novelty voices (Bubbles, Zarvox...) never.
 * You can also choose one yourself in Ian's settings; that choice is remembered
 * on this device.
 */
const STORAGE_KEY = 'cc_assistant_voice';

const NOVELTY = /\b(Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Deranged|Good News|Hysterical|Jester|Organ|Pipe Organ|Superstar|Trinoids|Whisper|Wobble|Zarvox|Fred|Junior|Ralph|Kathy|Grandma|Grandpa|Rocko|Shelley|Sandy|Flo|Eddy|Reed)\b/i;
// Apple's best everyday voices, when no Premium/Enhanced one is installed.
const GOOD_APPLE = /\b(Ava|Zoe|Allison|Samantha|Evan|Nathan|Tom|Susan|Serena|Daniel|Kate|Karen|Moira|Tessa)\b/i;

function score(v) {
  if (!/^en[-_]/i.test(v.lang || '')) return -100;
  const id = `${v.name} ${v.voiceURI}`;
  if (NOVELTY.test(v.name)) return -50;
  let s = 0;
  if (/premium/i.test(id)) s += 60;
  else if (/enhanced/i.test(id)) s += 50;
  if (/Natural/i.test(v.name)) s += 50; // Edge neural voices
  if (/Google (US|UK) English/i.test(v.name)) s += 30;
  if (/Online/i.test(v.name)) s += 25;
  if (GOOD_APPLE.test(v.name)) s += 20;
  if (/compact/i.test(v.voiceURI || '')) s -= 10; // iOS low-quality builds
  const mine = (typeof navigator !== 'undefined' && navigator.language) || 'en-US';
  if ((v.lang || '').toLowerCase().replace('_', '-') === mine.toLowerCase()) s += 5;
  return s;
}

/** English voices on this device, most natural first. */
export function englishVoices() {
  if (typeof window === 'undefined' || !window.speechSynthesis) return [];
  return window.speechSynthesis.getVoices()
    .filter((v) => score(v) > -50)
    .sort((a, b) => score(b) - score(a) || a.name.localeCompare(b.name));
}

export function savedVoiceId() {
  try { return localStorage.getItem(STORAGE_KEY) || ''; } catch { return ''; }
}

export function saveVoiceId(id) {
  try {
    if (id) localStorage.setItem(STORAGE_KEY, id);
    else localStorage.removeItem(STORAGE_KEY);
  } catch { /* private mode etc. */ }
}

/** The voice Ian should use: your choice if it's still on this device, else the best one. */
export function pickVoice() {
  const voices = englishVoices();
  const chosen = savedVoiceId();
  return (chosen && voices.find((v) => v.voiceURI === chosen)) || voices[0] || null;
}

/** Calls `fn` now and whenever the browser finishes loading its voice list. Returns an unsubscribe. */
export function onVoicesChanged(fn) {
  if (typeof window === 'undefined' || !window.speechSynthesis) return () => {};
  fn();
  window.speechSynthesis.addEventListener?.('voiceschanged', fn);
  return () => window.speechSynthesis.removeEventListener?.('voiceschanged', fn);
}
