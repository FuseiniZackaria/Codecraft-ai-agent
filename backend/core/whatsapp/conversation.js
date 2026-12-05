const config = require('../../config');
const store = require('./store');

/**
 * conversation.js - what the WhatsApp agent reads before it writes a reply.
 *
 * Every message of the chat, labelled by who wrote it:
 *   "Customer" - the other person
 *   "Owner"    - the business owner: typed on their phone (WAHA fromMe, saved as
 *                "owner_phone"), sent from the CodeCraft Inbox ("manual"), or an
 *                approved outreach message ("outreach")
 *   "Agent"    - CodeCraft's own replies
 *
 * Saved messages come first. When nothing is saved for the chat, or the first
 * saved message is the customer's (the owner may have written first from their
 * phone before CodeCraft could see it), WAHA's own copy of the chat is fetched
 * and merged in - no duplicates, in time order - and the owner's messages found
 * there are saved so the takeover / long-gap rules see them next time.
 *
 * Window: the last N messages or the last D days, whichever covers more
 * (config.whatsapp.historyMessages / historyDays). The owner's opening
 * message(s) - their first message plus any sent within 10 minutes of it - are
 * always included word for word, even when older than the window.
 */

const OWNER_SOURCES = new Set(['owner_phone', 'manual', 'outreach']);
const OPENING_SPAN_MS = 10 * 60 * 1000;
const OPENING_CAP_CHARS = 1500;
const STORED_LIMIT = 300;
const COMPLETE_TTL_MS = 6 * 60 * 60 * 1000;
const verifiedComplete = new Map(); // session|contact -> when WAHA was checked and had nothing earlier

/** "Customer" | "Owner" | "Agent" for a saved message row. */
function labelOf(row) {
  if (row.direction === 'in') return 'Customer';
  return OWNER_SOURCES.has(row.source) ? 'Owner' : 'Agent';
}

/** True when the owner personally typed it (phone or Inbox) - what the takeover window counts. */
const ownerTyped = (row) => row.direction === 'out' && store.OWNER_TYPED_SOURCES.includes(row.source);

const time = (row) => new Date(row.sent_at).getTime();
const byTime = (a, b) => time(a) - time(b);

/** "2026-12-05 14:03" (UTC = Ghana time). */
function stamp(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 16).replace('T', ' ');
}

/**
 * Load the conversation for one chat.
 * @param {object} o
 * @param {string} o.sessionName
 * @param {string} o.contactNumber
 * @param {string} [o.excludeWaId] - the message being answered (left out of the history)
 * @param {string} [o.excludeBody] - fallback when there is no id: the last customer message with this text is left out
 * @param {Date}   [o.now]
 * @param {boolean} [o.canFetch] - WAHA can be asked for the chat's past messages
 * @param {string} [o.userId] / [o.workspaceId] - owner of the session (for saving the owner's fetched messages)
 * @returns {Promise<{history, opening, initiatedBy, ownerInvolved, loaded, origin, openingOutsideWindow, lastOwnerAt, lastOwnerTypedAt, error}>}
 *   history: [{ direction, body, sent_at, source, label }] oldest first (the window)
 *   opening: null | { text, sentAt, count, truncated } - the owner's opening message(s) from outside the window
 *   initiatedBy: 'customer' | 'owner' | 'unknown'
 *   origin: 'stored' | 'fetched' | 'both' | 'none'
 */
async function load({ sessionName, contactNumber, excludeWaId = null, excludeBody = null, now = new Date(), canFetch = false, userId = null, workspaceId = null }) {
  const out = {
    history: [], opening: null, initiatedBy: 'unknown', ownerInvolved: false, loaded: 0, origin: 'none',
    openingOutsideWindow: false, lastOwnerAt: null, lastOwnerTypedAt: null, error: null,
  };
  if (!sessionName) {
    out.initiatedBy = 'customer'; // no saved chat to read (e.g. Twilio sandbox) - as before
    return out;
  }

  // ---- saved messages ----
  let stored = [];
  let storedFailed = null;
  try {
    const [recent, first] = await Promise.all([
      store.listSessionMessages(sessionName, contactNumber, STORED_LIMIT),
      store.firstSessionMessages(sessionName, contactNumber, 20),
    ]);
    stored = dedupe([...first, ...recent]).sort(byTime);
  } catch (err) {
    storedFailed = err.message;
  }
  const excludeBare = store.bareWaId(excludeWaId);
  stored = stored.filter((m) => !(excludeBare && store.bareWaId(m.wa_message_id) === excludeBare));
  if (!excludeBare && excludeBody !== null) {
    const last = [...stored].reverse().find((m) => m.direction === 'in');
    if (last && last === stored[stored.length - 1] && String(last.body || '') === String(excludeBody)) stored = stored.slice(0, -1);
  }

  // ---- WAHA's copy, when ours is empty or may be missing the start ----
  const key = `${sessionName}|${contactNumber}`;
  const firstSaved = [...stored].sort(byTime)[0];
  const mayBeIncomplete = !!storedFailed || stored.length === 0 || firstSaved?.direction === 'in';
  const checkedRecently = Date.now() - (verifiedComplete.get(key) || 0) < COMPLETE_TTL_MS;
  let fetchedNew = [];
  let fetchFailed = null;
  // No WAHA set up (e.g. a Twilio/Meta-only install): nothing to ask, so nothing has failed.
  const wahaReady = canFetch && require('./WahaProvider').isConfigured();
  if (wahaReady && mayBeIncomplete && !checkedRecently) {
    try {
      const fetched = await require('./WahaProvider').fetchChatMessages(sessionName, contactNumber);
      fetchedNew = mergeFetched(stored, fetched, excludeBare);
      verifiedComplete.set(key, Date.now());
      // The owner's own messages found there are saved, so the takeover and long-gap rules see them.
      for (const m of fetchedNew.filter((x) => x.source === 'owner_phone')) {
        await store.saveMessage({
          provider: 'waha', sessionName, userId, workspaceId, direction: 'out', contactNumber, text: m.body, waMessageId: m.wa_message_id,
          timestamp: m.sent_at, source: 'owner_phone',
        }).catch(() => {});
      }
    } catch (err) {
      fetchFailed = err.message;
    }
  }

  const all = [...stored, ...fetchedNew].sort(byTime);
  out.loaded = all.length;
  out.origin = stored.length && fetchedNew.length ? 'both' : fetchedNew.length ? 'fetched' : stored.length ? 'stored' : 'none';

  // Couldn't read the chat at all - the caller must not guess.
  if (storedFailed && (fetchFailed || !wahaReady || !fetchedNew.length)) {
    out.error = `couldn't load the earlier messages (${storedFailed})`;
  } else if (fetchFailed && stored.length === 0) {
    // Nothing saved and WAHA couldn't be asked: whether the owner wrote first is unknown.
    out.error = `couldn't load the earlier messages (${fetchFailed})`;
  }

  const labelled = all.map((m) => ({ ...m, label: labelOf(m) }));
  if (labelled.length) out.initiatedBy = labelled[0].direction === 'in' ? 'customer' : 'owner';
  else if (!out.error) out.initiatedBy = 'customer';
  const owners = labelled.filter((m) => m.label === 'Owner');
  out.ownerInvolved = out.initiatedBy === 'owner' || owners.length > 0;
  out.lastOwnerAt = owners.length ? owners[owners.length - 1].sent_at : null;
  const typed = labelled.filter(ownerTyped);
  out.lastOwnerTypedAt = typed.length ? typed[typed.length - 1].sent_at : null;

  // ---- the window: last N messages or last D days, whichever covers more ----
  const n = config.whatsapp.historyMessages;
  const cutoff = now.getTime() - config.whatsapp.historyDays * 24 * 60 * 60 * 1000;
  const inDays = labelled.filter((m) => time(m) >= cutoff);
  const windowRows = inDays.length >= n ? inDays : labelled.slice(-n);
  out.history = windowRows.map(({ direction, body, sent_at, source, label, wa_message_id }) => ({ direction, body: body || '', sent_at, source, label, wa_message_id }));

  // ---- the owner's opening message(s), word for word, when outside the window ----
  if (owners.length) {
    const firstOwner = owners[0];
    const group = owners.filter((m) => time(m) <= time(firstOwner) + OPENING_SPAN_MS);
    const inWindow = new Set(windowRows);
    const outside = group.filter((m) => !inWindow.has(m));
    if (outside.length) {
      let text = outside.map((m) => String(m.body || '')).join('\n');
      let truncated = false;
      if (text.length > OPENING_CAP_CHARS) {
        text = `${text.slice(0, OPENING_CAP_CHARS).trimEnd()}\n[... the rest of the owner's opening was cut to keep this short]`;
        truncated = true;
      }
      out.opening = { text, sentAt: firstOwner.sent_at, count: outside.length, truncated };
      out.openingOutsideWindow = true;
    }
  }
  return out;
}

/** Rows without repeats (same id, or same saved row). */
function dedupe(rows) {
  const seen = new Set();
  return rows.filter((m) => {
    const k = m.id || store.bareWaId(m.wa_message_id) || `${m.direction}|${m.sent_at}|${m.body}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * WAHA's messages that are not saved yet, as rows like ours. Matched by message
 * id (full or bare), then by same side + same text within 2 minutes (a saved
 * row with no id). The message being answered is left out.
 */
function mergeFetched(stored, fetched, excludeBare) {
  const ids = new Set(stored.map((m) => store.bareWaId(m.wa_message_id)).filter(Boolean));
  const rows = [];
  for (const f of fetched || []) {
    const bare = store.bareWaId(f.waMessageId);
    if (!bare || ids.has(bare) || bare === excludeBare) continue;
    const direction = f.fromMe ? 'out' : 'in';
    const t = new Date(f.timestamp).getTime();
    const sameText = stored.some((m) => m.direction === direction && String(m.body || '') === String(f.text || '') && Math.abs(time(m) - t) <= 120000);
    if (sameText) continue;
    ids.add(bare);
    rows.push({
      id: null, wa_message_id: f.waMessageId, direction, body: f.text || '', sent_at: f.timestamp,
      // Not sent by CodeCraft (its sends are all saved): typed by the owner - unless WAHA says another API tool sent it.
      source: f.fromMe ? (f.origin === 'api' ? 'api_other' : 'owner_phone') : 'contact',
      fetched: true,
    });
  }
  return rows;
}

/**
 * The conversation as text for the model: the owner's opening block (when it is
 * outside the window), then the messages, oldest first, with time and who wrote it.
 */
function transcript(convo, agentName = 'Agent') {
  const parts = [];
  if (convo.opening) {
    parts.push(`Owner's opening message(s) (sent ${stamp(convo.opening.sentAt)}, word for word):\n${convo.opening.text}`);
  }
  if (convo.history.length) {
    const who = (m) => (m.label === 'Agent' ? agentName : m.label);
    parts.push(`Conversation so far (oldest first):\n${convo.history.map((m) => `[${stamp(m.sent_at)}] ${who(m)}: ${m.body}`).join('\n')}`);
  }
  return parts.length ? `${parts.join('\n\n')}\n\n` : '';
}

/** Test hook. */
function _reset() { verifiedComplete.clear(); }

module.exports = { load, transcript, labelOf, mergeFetched, OPENING_CAP_CHARS, OWNER_SOURCES, _reset };
