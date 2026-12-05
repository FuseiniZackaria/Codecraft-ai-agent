// The WhatsApp agent reads the whole conversation before it replies - including
// what the owner typed on their own phone - and stays out of the owner's way:
//   - fromMe messages are saved and never answered; CodeCraft's own echoes are told
//     apart from the owner's typing (even when the echo beats the send's answer);
//   - owner-initiated chats: the owner's pitch is in the prompt (word for word, even
//     when old), with the "don't re-ask / don't re-introduce" rule;
//   - human takeover, long-gap hold, fail-safe hold, and customer-started chats unchanged.
// WAHA, the AI, sends and alerts are stubbed - nothing leaves the machine.

process.env.CC_TESTING = '1';
process.env.CC_FORCE_MEMORY_STORE = '1';
process.env.CC_FORCE_MOCK_PROVIDER = '1';
process.env.WHATSAPP_PROVIDER = 'waha';
process.env.WAHA_BASE_URL = 'http://waha.test';
process.env.WAHA_WEBHOOK_SECRET = 'test-webhook-secret';
process.env.ALLOW_REAL_SENDS = '1'; // WAHA's send is stubbed below - the only "network"
delete process.env.WA_AUTO_REPLY;
delete process.env.WHATSAPP_TAKEOVER_MINUTES;
delete process.env.WHATSAPP_HOLD_AFTER_GAP_HOURS;

const assert = require('assert');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const config = require('../config');
const mockProvider = require('../core/providers/mockProvider');
const orchestrator = require('../core/orchestrator');
const notifications = require('../core/notifications');
const memory = require('../memory');
const store = require('../core/whatsapp/store');
const waha = require('../core/whatsapp/WahaProvider');
const messaging = require('../core/whatsapp/messaging');
const conversation = require('../core/whatsapp/conversation');
const WhatsAppAgent = require('../agents/whatsapp/WhatsAppAgent');

const WS = 'aaaaaaaa-0000-0000-0000-0000000000c7';
const SESSION = 'default';
const USER = 'admin-oc-1';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ago = (ms) => new Date(Date.now() - ms).toISOString();

// ---- the AI ----
let aiCalls = 0;
let lastPrompt = null;
let aiReply = { reply: 'Sure - happy to help with that.', hold: false, reason: '', sources: [], photos: [] };
mockProvider.complete = async (req) => {
  aiCalls++;
  lastPrompt = req;
  return { provider: 'mock', text: JSON.stringify(aiReply) };
};

// ---- everything that would leave the building ----
const sends = [];
orchestrator.approveTask = async (taskId) => {
  const t = await memory.getTask(taskId);
  sends.push(t.payload);
  return { ...t, status: 'done' };
};
const approvals = [];
const realCreate = WhatsAppAgent.prototype.createApprovalTask;
WhatsAppAgent.prototype.createApprovalTask = async function (args) {
  const task = await realCreate.call(this, args);
  approvals.push({ ...args, id: task.id });
  return task;
};
const pendingAlerts = [];
const attentionAlerts = [];
notifications.notifyOwnerPendingApproval = async (a) => { pendingAlerts.push(a); return {}; };
notifications.notifyOwnerAttention = async (a) => { attentionAlerts.push(a); return {}; };
notifications.notifyOwnerFyi = async () => 'sent';
notifications.notifyOwner = async () => ({});
let fetched = []; // what WAHA "has" for the chat being tested
let fetchError = null;
let fetchCalls = 0;
waha.fetchChatMessages = async () => { fetchCalls++; if (fetchError) throw fetchError; return fetched; };
waha.sendTyping = async () => {};
messaging.timing.sleep = async () => {};
messaging.ownEcho.pollMs = 10;
memory.getBusinessProfile = async () => ({ business_name: 'CodeCraft GH' });

const defaults = { takeover: config.whatsapp.takeoverMinutes, hold: config.whatsapp.holdAfterGapHours };
function reset() {
  aiCalls = 0; lastPrompt = null; sends.length = 0; approvals.length = 0; pendingAlerts.length = 0; attentionAlerts.length = 0;
  fetched = []; fetchError = null; fetchCalls = 0;
  config.whatsapp.takeoverMinutes = defaults.takeover;
  config.whatsapp.holdAfterGapHours = defaults.hold;
  aiReply = { reply: 'Sure - happy to help with that.', hold: false, reason: '', sources: [], photos: [] };
  conversation._reset();
}

let n = 0;
const newContact = () => `2332400${String(++n).padStart(5, '0')}`;
const save = (contact, direction, text, sentAt, source, id = `seed-${crypto.randomUUID()}`) => store.saveMessage({
  provider: 'waha', sessionName: SESSION, userId: USER, workspaceId: WS, direction, contactNumber: contact,
  text, waMessageId: id, timestamp: sentAt, source,
});
const incoming = (contact, text, extra = {}) => messaging.handleIncomingMessage({
  providerName: 'waha', sessionName: SESSION, userId: USER, workspaceId: WS,
  message: { waMessageId: `false_${contact}@c.us_${crypto.randomUUID().slice(0, 8)}`, contactNumber: contact, contactName: 'Akosua', text, timestamp: new Date().toISOString(), ...extra },
});
const rowsOf = async (contact) => (await store.listSessionMessages(SESSION, contact, 500));

(async () => {
  await store.upsertSession({ session_name: SESSION, user_id: USER, workspace_id: WS, status: 'WORKING' });

  // 1. A fromMe message (from the real webhook) is saved and never answered.
  {
    reset();
    const C = newContact();
    const app = express();
    app.use('/wh', express.raw({ type: () => true }), require('../api/whatsappWebhook'));
    const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
    const body = JSON.stringify({
      event: 'message.any', session: SESSION, me: { id: '233500000000@c.us' },
      payload: { id: `true_${C}@c.us_OWNERTYPED1`, from: '233500000000@c.us', to: `${C}@c.us`, fromMe: true, source: 'app', body: 'Hi Akosua, I build websites for salons - here is what I can do for you...', timestamp: Math.floor(Date.now() / 1000) },
    });
    const hmac = crypto.createHmac('sha512', 'test-webhook-secret').update(body).digest('hex');
    await new Promise((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port: server.address().port, path: '/wh', method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Webhook-Hmac': hmac, 'X-Webhook-Hmac-Algorithm': 'sha512' } }, (res) => { res.resume(); res.on('end', resolve); });
      req.on('error', reject);
      req.end(body);
    });
    await new Promise((r) => setTimeout(r, 150));
    server.close();
    const rows = await rowsOf(C);
    assert.strictEqual(rows.length, 1, JSON.stringify(rows));
    assert.strictEqual(rows[0].source, 'owner_phone');
    assert.strictEqual(rows[0].direction, 'out');
    assert.strictEqual(aiCalls, 0, 'no reply was drafted');
    assert.strictEqual(sends.length + approvals.length, 0, 'nothing sent, nothing to approve');
    console.log('✓ a fromMe message is saved (as the owner\'s) and never triggers a reply');
  }

  // 2. CodeCraft's own echo is "Agent", even when the echo arrives before the send has answered.
  {
    reset();
    const C = newContact();
    await save(C, 'in', 'Hello', ago(5 * MIN), 'contact'); // so the reply-only tier allows a send
    let release;
    waha.sendMessage = () => new Promise((resolve) => { release = () => resolve({ id: `true_${C}@c.us_ECHOFAST1` }); });
    const sending = messaging.sendAndRecord({ sessionName: SESSION, to: C, text: 'Our reply', userId: USER, workspaceId: WS, source: 'auto_reply' });
    await new Promise((r) => setTimeout(r, 30)); // the send is in flight, its id not known yet
    const echo = messaging.handleOwnMessage({ sessionName: SESSION, userId: USER, workspaceId: WS, message: { waMessageId: `true_${C}@c.us_ECHOFAST1`, contactNumber: C, text: 'Our reply', timestamp: new Date().toISOString(), origin: 'api' } });
    await new Promise((r) => setTimeout(r, 60));
    release();
    await sending;
    const r = await echo;
    assert.strictEqual(r.label, 'Agent', JSON.stringify(r));
    const outs = (await rowsOf(C)).filter((m) => m.direction === 'out');
    assert.strictEqual(outs.length, 1, 'the echo is not saved a second time');
    assert.strictEqual(outs[0].source, 'auto_reply');
    // A send that returns the bare id, echoed later with the full id: still ours.
    waha.sendMessage = async () => ({ id: 'BAREID77' });
    await messaging.sendAndRecord({ sessionName: SESSION, to: C, text: 'Second reply', userId: USER, workspaceId: WS, source: 'auto_reply' });
    const r2 = await messaging.handleOwnMessage({ sessionName: SESSION, message: { waMessageId: `true_${C}@c.us_BAREID77`, contactNumber: C, text: 'Second reply', timestamp: new Date().toISOString() } });
    assert.strictEqual(r2.label, 'Agent');
    console.log('✓ CodeCraft\'s own sends come back labelled Agent - including an echo that arrives before the id is saved');
  }

  // 3. A message the owner typed is "Owner".
  {
    reset();
    const C = newContact();
    const r = await messaging.handleOwnMessage({ sessionName: SESSION, userId: USER, workspaceId: WS, message: { waMessageId: `true_${C}@c.us_TYPED9`, contactNumber: C, text: 'Typed on my phone', timestamp: new Date().toISOString(), origin: 'app' } });
    assert.strictEqual(r.label, 'Owner');
    assert.strictEqual(r.stored, true);
    const row = (await rowsOf(C))[0];
    assert.strictEqual(conversation.labelOf(row), 'Owner');
    const again = await messaging.handleOwnMessage({ sessionName: SESSION, message: { waMessageId: `true_${C}@c.us_TYPED9`, contactNumber: C, text: 'Typed on my phone' } });
    assert.strictEqual(again.stored, false, 'a repeat delivery is not saved twice');
    console.log('✓ a message the owner typed is labelled Owner (saved once)');
  }

  // 4. Owner-initiated chat: the pitch is in the history, labelled Owner, with the "don't re-ask" rule.
  {
    reset();
    const C = newContact();
    const pitch = 'Hi Akosua! I saw your salon on Instagram. I build booking websites for salons in Accra - online bookings, prices and a gallery.';
    await save(C, 'out', pitch, ago(3 * HOUR), 'owner_phone');
    const r = await incoming(C, 'That sounds nice. Can you show me some examples?');
    assert.strictEqual(r.routed, true, JSON.stringify(r));
    assert.ok(lastPrompt.prompt.includes(`Owner: ${pitch}`), lastPrompt.prompt);
    assert.ok(lastPrompt.system.includes('reached out to this person FIRST'), 'told the owner started it');
    assert.ok(/Don't ask for anything the owner's messages already contain/.test(lastPrompt.system), 'the "don\'t re-ask" rule');
    assert.ok(/don't introduce the business or yourself from scratch/.test(lastPrompt.system));
    assert.ok(!lastPrompt.system.includes('first time they have ever messaged'), 'not treated as a first contact');
    assert.strictEqual(r.reply.context.initiatedBy, 'owner');
    assert.strictEqual(r.reply.context.rule, 'normal reply');
    assert.strictEqual(sends.length, 1, `answered normally (3h < 24h gap): ${JSON.stringify({ held: r.reply.held, reason: r.reply.reason })}`);
    console.log('✓ owner-initiated chat: the owner\'s pitch is in the history (labelled Owner) with the "don\'t re-ask / re-introduce" rule');
  }

  // 5. Older than the window: the opening is still included, word for word - and not twice when inside.
  {
    reset();
    config.whatsapp.holdAfterGapHours = 0; // this check is about the history only
    const C = newContact();
    const pitch = 'Good morning! This is Zack from CodeCraft - I make AI WhatsApp assistants that answer your customers 24/7.';
    await save(C, 'out', pitch, ago(40 * DAY), 'owner_phone');
    for (let i = 0; i < 34; i++) await save(C, i % 2 ? 'out' : 'in', `message ${i}`, ago(10 * DAY - i * HOUR), i % 2 ? 'auto_reply' : 'contact');
    await incoming(C, 'ok so how much is it?');
    assert.ok(lastPrompt.prompt.includes("Owner's opening message(s)"), lastPrompt.prompt.slice(0, 400));
    assert.ok(lastPrompt.prompt.includes(pitch), 'word for word');
    assert.strictEqual(lastPrompt.prompt.split(pitch).length - 1, 1, 'once');

    reset();
    const C2 = newContact();
    await save(C2, 'out', pitch, ago(5 * HOUR), 'owner_phone');
    await incoming(C2, 'Interesting, tell me more');
    assert.ok(!lastPrompt.prompt.includes("Owner's opening message(s)"), 'no separate block when the opening is in the window');
    assert.strictEqual(lastPrompt.prompt.split(pitch).length - 1, 1, 'not duplicated');
    console.log('✓ an opening older than the window is still included word for word, and never duplicated when inside it');
  }

  // 6. A multi-message opening (within 10 minutes) is all there - and capped with a note.
  {
    reset();
    config.whatsapp.holdAfterGapHours = 0;
    const C = newContact();
    const t0 = 50 * DAY;
    const m1 = `PART-ONE ${'a'.repeat(300)}`;
    const m2 = `PART-TWO ${'b'.repeat(300)}`;
    const m3 = `PART-THREE ${'c'.repeat(1200)}`;
    await save(C, 'out', m1, ago(t0), 'owner_phone');
    await save(C, 'out', m2, ago(t0 - 3 * MIN), 'owner_phone');
    await save(C, 'out', m3, ago(t0 - 8 * MIN), 'owner_phone');
    await save(C, 'out', 'LATER-NOT-OPENING', ago(t0 - 25 * MIN), 'owner_phone');
    for (let i = 0; i < 32; i++) await save(C, i % 2 ? 'out' : 'in', `chat ${i}`, ago(5 * DAY - i * HOUR), i % 2 ? 'auto_reply' : 'contact');
    await incoming(C, 'So when can we start?');
    const block = lastPrompt.prompt.split('Conversation so far')[0];
    assert.ok(block.includes('PART-ONE') && block.includes('PART-TWO') && block.includes('PART-THREE'), 'all three opening messages');
    assert.ok(!block.includes('LATER-NOT-OPENING'), 'a message 25 minutes later is not part of the opening');
    assert.ok(block.includes('[... the rest of the owner\'s opening was cut'), 'truncation is noted');
    const openingText = block.split('word for word):\n')[1];
    assert.ok(openingText.length < conversation.OPENING_CAP_CHARS + 200, `capped (${openingText.length})`);
    console.log('✓ a multi-message opening is all included, and capped at ~1,500 characters with a note');
  }

  // 7. Customer-initiated chat, no owner activity: as before.
  {
    reset();
    const C = newContact();
    await save(C, 'in', 'Hi, do you build websites?', ago(2 * HOUR), 'contact');
    await save(C, 'out', 'Yes we do! What kind of business is it for?', ago(2 * HOUR - MIN), 'auto_reply');
    const r = await incoming(C, 'A restaurant');
    assert.strictEqual(r.routed, true);
    assert.strictEqual(sends.length, 1, 'auto-sent as before');
    assert.ok(!lastPrompt.system.includes('business owner'), 'no owner rules in the prompt');
    assert.ok(lastPrompt.prompt.includes('Customer: Hi, do you build websites?'));
    assert.strictEqual(r.reply.context.initiatedBy, 'customer');
    assert.strictEqual(r.reply.context.rule, 'normal reply');
    assert.strictEqual(approvals.length, 1, 'only the normal send task');
    console.log('✓ customer-initiated chat with no owner activity: unchanged');
  }

  // 8. Empty or failed history where the owner may have started it: held, owner told why.
  {
    reset();
    const C = newContact();
    fetchError = new Error('WAHA timed out');
    const r = await incoming(C, 'Yes I am interested, what next?');
    assert.strictEqual(sends.length, 0, 'not auto-sent');
    assert.strictEqual(r.reply.held, true);
    assert.strictEqual(r.reply.context.rule, 'fail-safe hold');
    assert.strictEqual(pendingAlerts.length, 1);
    assert.ok(/couldn't load the earlier messages/.test(pendingAlerts[0].reason), pendingAlerts[0].reason);

    reset();
    const C2 = newContact();
    await save(C2, 'out', 'My pitch', ago(3 * HOUR), 'owner_phone');
    const realList = store.listSessionMessages;
    store.listSessionMessages = async () => { throw new Error('database down'); };
    fetchError = new Error('WAHA down');
    const r2 = await incoming(C2, 'Sounds good');
    store.listSessionMessages = realList;
    assert.strictEqual(sends.length, 0);
    assert.strictEqual(r2.reply.context.rule, 'fail-safe hold');
    assert.ok(/couldn't load the earlier messages/.test(pendingAlerts[0].reason));
    console.log('✓ owner-initiated (or unknown) chat with empty/failed history: no auto-send, draft held, owner told why');
  }

  // 9. Merging saved and fetched history: no duplicates, right order.
  {
    reset();
    const C = newContact();
    const tPitch = Date.now() - 6 * HOUR;
    await save(C, 'in', 'Thanks for the message!', ago(5 * HOUR), 'contact', `false_${C}@c.us_MSG1`);
    await save(C, 'out', 'You are welcome', ago(4 * HOUR), 'auto_reply', 'MSG2'); // saved with the bare id
    fetched = [
      { waMessageId: `false_${C}@c.us_MSG1`, fromMe: false, text: 'Thanks for the message!', timestamp: ago(5 * HOUR) },
      { waMessageId: `true_${C}@c.us_PITCH0`, fromMe: true, text: 'The pitch from my phone', timestamp: new Date(tPitch).toISOString() },
      { waMessageId: `true_${C}@c.us_MSG2`, fromMe: true, text: 'You are welcome', timestamp: ago(4 * HOUR) },
    ];
    const convo = await conversation.load({ sessionName: SESSION, contactNumber: C, canFetch: true, userId: USER, workspaceId: WS });
    assert.deepStrictEqual(convo.history.map((m) => `${m.label}:${m.body}`), ['Owner:The pitch from my phone', 'Customer:Thanks for the message!', 'Agent:You are welcome']);
    assert.strictEqual(convo.origin, 'both');
    assert.strictEqual(convo.initiatedBy, 'owner');
    assert.ok((await rowsOf(C)).some((m) => m.source === 'owner_phone' && m.body === 'The pitch from my phone'), 'the fetched pitch is saved for next time');
    console.log('✓ saved + fetched history merge with no duplicates, in order (and the fetched pitch is saved)');
  }

  // 11-14. Human takeover.
  {
    reset();
    const C = newContact();
    await save(C, 'out', 'Let me call you in a minute', ago(10 * MIN), 'owner_phone');
    const r = await incoming(C, 'Ok, I am free now');
    assert.strictEqual(r.rule, 'takeover', JSON.stringify(r));
    assert.strictEqual(aiCalls, 0, 'no draft');
    assert.strictEqual(approvals.length + sends.length, 0, 'no reply, no approval task');
    assert.ok((await rowsOf(C)).some((m) => m.direction === 'in' && m.body === 'Ok, I am free now'), 'still saved');
    const audit = await memory.getAuditLog(50, { workspaceId: WS });
    assert.ok(audit.some((e) => e.action === 'reply_skipped_owner_active' && /owner active in this chat 10 minutes ago/.test(JSON.stringify(e))), 'one audit line');
    console.log('✓ takeover: a customer message 10 minutes after the owner typed gets no reply and no draft, and is still saved');

    reset();
    config.whatsapp.takeoverMinutes = 2;
    const C2 = newContact();
    await save(C2, 'out', 'Typed a while ago', ago(10 * MIN), 'owner_phone');
    const r2 = await incoming(C2, 'Hello again');
    assert.strictEqual(r2.routed, true, 'after the window it goes on to the next checks');
    assert.strictEqual(aiCalls, 1);
    console.log('✓ takeover: after the (short, configured) window the message goes on to the next checks');

    reset();
    const C3 = newContact();
    await save(C3, 'out', 'My pitch', ago(3 * HOUR), 'owner_phone');
    await save(C3, 'out', 'Agent reply', ago(2 * MIN), 'auto_reply');
    const r3 = await incoming(C3, 'Another question');
    assert.strictEqual(r3.routed, true, 'agent replies never start or extend the window');
    assert.notStrictEqual(r3.reply?.context?.rule, 'takeover');
    console.log('✓ takeover: the agent\'s own replies don\'t start or extend the window');

    reset();
    config.whatsapp.takeoverMinutes = 0;
    const C4 = newContact();
    await save(C4, 'out', 'Just typed', ago(1 * MIN), 'owner_phone');
    const r4 = await incoming(C4, 'Thanks');
    assert.strictEqual(r4.routed, true, 'WHATSAPP_TAKEOVER_MINUTES=0 turns takeover off');
    console.log('✓ takeover: WHATSAPP_TAKEOVER_MINUTES=0 disables it');
  }

  // 15-19. Long-gap hold.
  {
    reset();
    const C = newContact();
    await save(C, 'out', 'Hi! Pitch from my phone.', ago(30 * HOUR), 'owner_phone');
    const r = await incoming(C, 'Sorry for the late reply - yes, interested');
    assert.strictEqual(sends.length, 0, 'nothing sent');
    assert.strictEqual(r.reply.held, true);
    assert.strictEqual(r.reply.context.rule, 'long-gap hold');
    assert.strictEqual(approvals.length, 1, 'a pending approval task');
    assert.strictEqual(approvals[0].payload.body, aiReply.reply, 'the draft is in the task');
    assert.strictEqual(approvals[0].payload.customerMessage, 'Sorry for the late reply - yes, interested');
    assert.strictEqual(pendingAlerts.length, 1);
    assert.strictEqual(pendingAlerts[0].reason, 'Client Akosua replied after 30 hours. Draft ready for your approval.');
    console.log('✓ long gap: owner-initiated, reply 30h after the owner\'s message - draft held for approval, owner notified, nothing sent');

    reset();
    const C2 = newContact();
    await save(C2, 'out', 'Pitch', ago(2 * HOUR), 'owner_phone');
    await incoming(C2, 'Yes please');
    assert.strictEqual(sends.length, 1, '2 hours: normal reply path');
    console.log('✓ long gap: a reply 2h after the owner\'s message takes the normal path');

    reset();
    const C3 = newContact();
    await save(C3, 'in', 'Hello, I need a website', ago(4 * DAY), 'contact');
    await save(C3, 'out', 'Sure, I will get back to you', ago(30 * HOUR), 'owner_phone');
    const r3 = await incoming(C3, 'Any news?');
    assert.strictEqual(sends.length, 1, 'not for customer-initiated chats');
    assert.strictEqual(r3.reply.context.initiatedBy, 'customer');
    console.log('✓ long gap: doesn\'t apply to customer-initiated chats');

    reset();
    config.whatsapp.holdAfterGapHours = 0;
    const C4 = newContact();
    await save(C4, 'out', 'Pitch', ago(30 * HOUR), 'owner_phone');
    await incoming(C4, 'Yes!');
    assert.strictEqual(sends.length, 1, 'WHATSAPP_HOLD_AFTER_GAP_HOURS=0 turns the hold off');
    console.log('✓ long gap: WHATSAPP_HOLD_AFTER_GAP_HOURS=0 disables it');

    reset();
    config.whatsapp.holdAfterGapHours = 0.05; // 3 minutes, so both rules would apply
    const C5 = newContact();
    await save(C5, 'out', 'Pitch, typed 10 minutes ago', ago(10 * MIN), 'owner_phone');
    const r5 = await incoming(C5, 'Ok');
    assert.strictEqual(r5.rule, 'takeover', 'takeover wins');
    assert.strictEqual(aiCalls + approvals.length + sends.length, 0, 'nothing drafted');
    console.log('✓ takeover and long-gap both apply: takeover wins, nothing is drafted');
  }

  // A session webhook from before (no "message.any") is stale, so opening Connections re-registers it.
  {
    const url = 'https://backend.example.com/api/webhooks/whatsapp';
    const hook = (events) => ({ url, events, hmac: { key: 'test-webhook-secret' }, customHeaders: [{ name: waha.FINGERPRINT_HEADER, value: waha.secretFingerprint() }] });
    assert.deepStrictEqual(waha.staleWebhooks([hook(['message', 'session.status'])], url), [url]);
    assert.deepStrictEqual(waha.staleWebhooks([hook(waha.WEBHOOK_EVENTS)], url), []);
    console.log('✓ an old webhook without "message.any" is repaired automatically (Toolbox -> Connections)');
  }

  console.log('\nwhatsapp-owner-context: all checks passed');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
