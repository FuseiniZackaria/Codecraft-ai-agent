// In test mode (CC_TESTING=1) the runner scripts set every env var we
// care about explicitly, and several tests do
//   delete process.env.FOO;
//   delete require.cache[require.resolve('../config')];
//   const fresh = require('../config');  // expects FOO to be absent
// If dotenv.config() ran here, it would re-populate FOO from .env on
// that fresh require, defeating the test. Skipping dotenv in test mode
// also means `npm test` can never see a real credential from .env, even
// if the runner forgets to blank a specific key.
if (process.env.CC_TESTING !== '1') {
  require('dotenv').config();
}

// A number from an env var where 0 is a real value (e.g. "0 = off"); unset or not a number -> the default.
function numberOr(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
const fs = require('fs');
const path = require('path');

function loadBusinessContext() {
  try {
    const raw = fs.readFileSync(path.join(__dirname, 'business.json'), 'utf-8');
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

module.exports = {
  port: process.env.PORT || 4000,
  llm: {
    // Real providers read keys from env. If absent, router falls back to the
    // mock provider so the system is runnable out of the box.
    openaiKey: process.env.OPENAI_API_KEY || null,
    // Which AI service Ian and the agents use: 'anthropic' (Claude, paid) or
    // 'gemini' (Google, free tier). AI_PROVIDER picks; if unset, Anthropic is
    // used whenever ANTHROPIC_API_KEY is set, otherwise Gemini.
    provider: (process.env.AI_PROVIDER || (process.env.ANTHROPIC_API_KEY ? 'anthropic' : 'gemini')).trim().toLowerCase(),
    anthropicKey: process.env.ANTHROPIC_API_KEY || null,
    // Google Gemini key shared with Ian (assistant.apiKey below).
    geminiKey: process.env.GEMINI_API_KEY || null,
    model: process.env.LLM_MODEL || 'gemini-3.8-flash',
    // Used for Ian and the agents when the main model is rate-limited (429),
    // overloaded (5xx) or slower than firstChunkTimeoutMs to start answering.
    fallbackModel: process.env.LLM_FALLBACK_MODEL || 'gemini-3.5-flash-lite',
    firstChunkTimeoutMs: Number(process.env.LLM_FIRST_CHUNK_TIMEOUT_MS) || 10000,
    // The last model tried has nothing to switch to, so it gets longer.
    lastAttemptTimeoutMs: Number(process.env.LLM_LAST_ATTEMPT_TIMEOUT_MS) || 45000,
    // After the main model fails, go straight to the fallback for this long.
    cooldownMs: Number(process.env.LLM_COOLDOWN_MS) || 120000,
  },
  assistant: {
    // Google Gemini key (aistudio.google.com/apikey) for Ian. Without it Ian
    // falls back to the keyword router, same as before.
    apiKey: process.env.GEMINI_API_KEY || null,
    model: process.env.ASSISTANT_MODEL || 'gemini-3.8-flash',
    // Daily spend cap below (ASSISTANT_DAILY_USD_CAP) counts Claude usage too.
    maxTokens: Number(process.env.ASSISTANT_MAX_TOKENS) || 1024,
    dailyUsdCap: Number(process.env.ASSISTANT_DAILY_USD_CAP ?? 5),
    historyLimit: Number(process.env.ASSISTANT_HISTORY_LIMIT) || 30,
    name: process.env.ASSISTANT_NAME || 'Ian',
    nameVariations: (process.env.ASSISTANT_NAME_VARIATIONS || 'Ian,Ean,Ion,Eon,Ayan,Iain,Jan')
      .split(',').map((s) => s.trim()).filter(Boolean),
  },
  anthropic: {
    // Used when llm.provider is 'anthropic' - for Ian and every agent.
    // claude-sonnet-5-5 costs half as much as Opus ($2/$10 vs $4/$20 per million tokens).
    model: process.env.ANTHROPIC_MODEL || 'claude-opus-5-5',
    // How hard Claude thinks: low | medium | high | xhigh | max. Low keeps chat
    // and WhatsApp replies quick and cheap.
    effort: process.env.ANTHROPIC_EFFORT || 'low',
  },
  supabase: {
    url: process.env.SUPABASE_URL || null,
    serviceKey: process.env.SUPABASE_SERVICE_KEY || null,
    // The PUBLIC anon key (same one the frontend uses). The backend signs people in
    // with it (POST /api/auth/login) so failed logins can be seen, alerted on and locked.
    anonKey: process.env.SUPABASE_ANON_KEY || null,
  },
  // The web app's address, e.g. for the "reset your password" link in emails.
  frontendUrl: (process.env.FRONTEND_URL || '').trim().replace(/\/+$/, '') || null,
  // Security alerts, the "reset link" step and account locks (core/security).
  security: {
    alertsEnabled: process.env.SECURITY_ALERTS_ENABLED !== 'false',
    failedLoginThreshold: numberOr(process.env.SECURITY_FAILED_LOGIN_THRESHOLD, 5),
    windowMinutes: numberOr(process.env.SECURITY_WINDOW_MINUTES, 10),
    alertCooldownMinutes: numberOr(process.env.SECURITY_ALERT_COOLDOWN_MINUTES, 30),
    maxAlertsPerHour: numberOr(process.env.SECURITY_MAX_ALERTS_PER_HOUR, 10),
    softThreshold: numberOr(process.env.SECURITY_SOFT_THRESHOLD, 3),
    lockThreshold: numberOr(process.env.SECURITY_LOCK_THRESHOLD, 5),
    lockWindowMinutes: numberOr(process.env.SECURITY_LOCK_WINDOW_MINUTES, 5),
    lockHourlyThreshold: numberOr(process.env.SECURITY_LOCK_HOURLY_THRESHOLD, 10),
    // 0 = locked until the owner unlocks it; a positive number = unlocks itself after that many minutes.
    lockDurationMinutes: numberOr(process.env.SECURITY_LOCK_DURATION_MINUTES, 0),
    resetEmailCooldownMinutes: numberOr(process.env.SECURITY_RESET_EMAIL_COOLDOWN_MINUTES, 15),
    resetEmailMaxPerDay: numberOr(process.env.SECURITY_RESET_EMAIL_MAX_PER_DAY, 3),
    // Email sign-in codes: at most one per account per cooldown, and a cap per hour.
    loginCodeCooldownSeconds: numberOr(process.env.SECURITY_LOGIN_CODE_COOLDOWN_SECONDS, 60),
    loginCodeMaxPerHour: numberOr(process.env.SECURITY_LOGIN_CODE_MAX_PER_HOUR, 5),
    // Who locked-out people should contact (shown on the login page and in the lock email).
    supportContact: (process.env.SECURITY_SUPPORT_CONTACT || '').trim() || null,
    // SMTP for the lock / unlock emails to the account holder. Unset = those emails are skipped.
    email: {
      from: (process.env.SECURITY_EMAIL_FROM || '').trim() || null,
      smtpHost: (process.env.SMTP_HOST || '').trim() || null,
      smtpPort: numberOr(process.env.SMTP_PORT, 587),
      smtpUser: process.env.SMTP_USER || null,
      smtpPass: process.env.SMTP_PASS || null,
    },
  },
  search: {
    tavilyKey: process.env.TAVILY_API_KEY || null,
    youtubeKey: process.env.YOUTUBE_API_KEY || null,
  },
  composio: {
    apiKey: process.env.COMPOSIO_API_KEY || null,
    // Fallback user ID for tools with no specific connected account pinned below.
    userId: process.env.COMPOSIO_USER_ID || 'default',    // Pin specific connected accounts (from the Composio dashboard) per toolkit,
    // so we never have to guess which userId a given connection belongs to.
    connectedAccountIds: {
      gmail: process.env.COMPOSIO_GMAIL_CONNECTED_ACCOUNT_ID || null,
      reddit: process.env.COMPOSIO_REDDIT_CONNECTED_ACCOUNT_ID || null,
      github: process.env.COMPOSIO_GITHUB_CONNECTED_ACCOUNT_ID || null,
    },
  },
  whatsapp: {
    // Direct Meta Graph API - bypasses Composio entirely.
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || null,
    accessToken: process.env.WHATSAPP_ACCESS_TOKEN || null,
    webhookVerifyToken: process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || null,
    // "waha" (self-hosted WhatsApp Web, one session per admin), "twilio", or
    // "meta" (official WhatsApp Cloud API, the vars above). Anything else -> "waha".
    provider: ['twilio', 'meta'].includes((process.env.WHATSAPP_PROVIDER || '').toLowerCase())
      ? process.env.WHATSAPP_PROVIDER.toLowerCase()
      : 'waha',
    // Country code used when a number is written locally ("024..." -> "23324...").
    defaultCountryCode: (process.env.WHATSAPP_DEFAULT_COUNTRY_CODE || '233').replace(/\D/g, ''),
    // Outreach: max messages per WhatsApp session per day, and the random gap between sends.
    dailyLimit: Number(process.env.DAILY_WA_LIMIT) || 20,
    // Never below 20s, whatever the env says - fast sending is what gets numbers banned.
    outreachMinGapMs: Math.max(20_000, Number(process.env.WA_OUTREACH_MIN_GAP_MS) || 30_000),
    outreachMaxGapMs: Math.max(20_000, Number(process.env.WA_OUTREACH_MAX_GAP_MS) || 90_000),
    // Outreach only to contacts who messaged this number first (or sent START). "false" turns it off - not advised.
    outreachRequireConsent: process.env.WA_OUTREACH_REQUIRE_CONSENT !== 'false',
    // Replies to incoming messages: auto-send (after the safety check) unless set to "false".
    autoReply: process.env.WA_AUTO_REPLY !== 'false',
    // Auto-replies to one contact per hour (stops endless back-and-forth with another bot).
    // When it's reached, the owner is alerted to take over (nothing is silently dropped).
    autoReplyMaxPerContactPerHour: Number(process.env.WA_AUTO_REPLY_MAX_PER_CONTACT_HOUR) || 10,
    // Human takeover: the agent stays quiet in a chat for this many minutes after
    // the owner personally typed in it (phone or Inbox). 0 = off.
    takeoverMinutes: numberOr(process.env.WHATSAPP_TAKEOVER_MINUTES, 60),
    // The owner started the chat and the customer replies more than this many hours
    // after the owner's last message: the reply is drafted and held for approval. 0 = off.
    holdAfterGapHours: numberOr(process.env.WHATSAPP_HOLD_AFTER_GAP_HOURS, 24),
    // History the agent reads before replying: the last N messages or the last D days, whichever covers more.
    historyMessages: Math.max(1, numberOr(process.env.WHATSAPP_HISTORY_MESSAGES, 30)),
    historyDays: Math.max(0, numberOr(process.env.WHATSAPP_HISTORY_DAYS, 14)),
  },
  waha: {
    // WAHA (image devlikeapro/waha) running as its own Render web service. Unset = WAHA features report "not configured".
    baseUrl: (process.env.WAHA_BASE_URL || '').replace(/\/$/, '') || null,
    apiKey: process.env.WAHA_API_KEY || null,
    // Single-session mode (default): every admin uses this one WAHA session; only
    // one admin can have it connected at a time. Works on any WAHA version.
    sessionName: (process.env.WAHA_SESSION_NAME || 'default').trim() || 'default',
    // "true": one session per admin (admin_<id>), each with their own WhatsApp
    // and private chats. Needs WAHA 2026.6.1+ (or WAHA Plus on older versions).
    multiSession: process.env.WAHA_MULTI_SESSION === 'true',
    // Shared secret WAHA signs webhooks with (HMAC-SHA512). Required to accept incoming messages.
    webhookSecret: process.env.WAHA_WEBHOOK_SECRET || null,
    // Public URL of THIS backend that WAHA posts incoming messages to. Defaults to Render's own address.
    publicBackendUrl: (process.env.WAHA_WEBHOOK_BASE_URL || process.env.RENDER_EXTERNAL_URL || process.env.BASE_URL || '').replace(/\/$/, '') || null,
    timeoutMs: Number(process.env.WAHA_TIMEOUT_MS) || 15_000,
  },
  twilio: {
    accountSid: process.env.TWILIO_ACCOUNT_SID || null,
    authToken: process.env.TWILIO_AUTH_TOKEN || null,
    // Twilio's shared Sandbox number - works immediately with zero business
    // verification, as long as the recipient has texted "join <keyword>" to
    // it first. Override once you have your own approved Twilio sender.
    whatsappFrom: process.env.TWILIO_WHATSAPP_FROM || 'whatsapp:+14155238886',
  },
  telegram: {
    // Get this from @BotFather on Telegram ("/newbot") - no OAuth, no
    // business verification, works in minutes.
    botToken: process.env.TELEGRAM_BOT_TOKEN || null,
    // Optional but recommended: an arbitrary string you choose, set via
    // setWebhook's secret_token param (see .env.example for the exact
    // command). Telegram echoes it back in the X-Telegram-Bot-Api-Secret-Token
    // header on every webhook call, so we can verify a request genuinely
    // came from Telegram - similar spirit to Meta's WHATSAPP_WEBHOOK_VERIFY_TOKEN.
    webhookSecret: process.env.TELEGRAM_WEBHOOK_SECRET || null,
  },
  business: loadBusinessContext(),
  browserExtension: {
    // Shared secret the extension must send on every request. Deliberately
    // has no default - an unset token means the endpoint stays closed, not
    // open, so a malicious page's own JS can't just POST fake visits in.
    token: process.env.BROWSER_EXTENSION_TOKEN || null,
  },
  scheduler: {
    // 0/unset = disabled (default). Set to auto-run inbox triage on a timer
    // instead of only when manually asked in chat.
    gmailTriageIntervalMinutes: Number(process.env.GMAIL_TRIAGE_INTERVAL_MINUTES) || 0,
  },
  outreach: {
    // manual | semi_automatic | automatic - default is the most conservative.
    mode: process.env.OUTREACH_MODE || 'manual',
    // Automatic mode additionally requires this explicit opt-in, even if
    // OUTREACH_MODE=automatic is set - two separate switches on purpose, so
    // a single misconfigured env var can't silently turn on auto-sending.
    automaticEnabled: process.env.OUTREACH_AUTOMATIC_ENABLED === 'true',
    // Minimum opportunity score (0-100) required before outreach can be
    // drafted at all, regardless of mode.
    verificationThreshold: Number(process.env.OUTREACH_VERIFICATION_THRESHOLD) || 75,
    // Whether LIKELY_CURRENT-tier jobs (not just fully VERIFIED) may proceed
    // to outreach. Off by default per spec: "Only VERIFIED and, if I
    // explicitly allow it, LIKELY_CURRENT jobs may proceed."
    allowLikelyCurrent: process.env.OUTREACH_ALLOW_LIKELY_CURRENT === 'true',
    // Hard cap on total outreach sends per day, checked before Automatic
    // mode is allowed to auto-send anything.
    dailySendLimit: Number(process.env.OUTREACH_DAILY_SEND_LIMIT) || 10,
    // Follow-up sequence, in days-since-sent. Default matches spec section
    // 13's worked example (Day 4 / Day 10 / Day 21). Comma-separated env
    // override, e.g. "3,7,14".
    followUpDays: process.env.OUTREACH_FOLLOWUP_DAYS
      ? process.env.OUTREACH_FOLLOWUP_DAYS.split(',').map((n) => Number(n.trim())).filter((n) => !isNaN(n))
      : [4, 10, 21],
    // Caps how many of the followUpDays entries actually get used - lets a
    // user keep the day spacing above but only send e.g. the first 2,
    // matching section 22's separate "Maximum follow-ups" control.
    maxFollowUps: Number(process.env.OUTREACH_MAX_FOLLOWUPS) || 3,
  },
  scheduling: {
    // Working days as JS Date.getDay() numbers (0=Sun..6=Sat). Default Mon-Fri.
    workingDays: process.env.SCHEDULING_WORKING_DAYS
      ? process.env.SCHEDULING_WORKING_DAYS.split(',').map((n) => Number(n.trim())).filter((n) => !isNaN(n))
      : [1, 2, 3, 4, 5],
    startHour: Number(process.env.SCHEDULING_START_HOUR) || 9,
    endHour: Number(process.env.SCHEDULING_END_HOUR) || 17,
    slotMinutes: Number(process.env.SCHEDULING_SLOT_MINUTES) || 30,
    daysAhead: Number(process.env.SCHEDULING_DAYS_AHEAD) || 7,
    // IANA timezone name (e.g. "America/New_York"). Passed through to the
    // calendar event; slot math itself runs in server-local time.
    timezone: process.env.SCHEDULING_TIMEZONE || null,
    // Minutes before the event to remind - defaults match spec section 12:
    // 24h / 1h / 15m before.
    reminderMinutesBefore: process.env.SCHEDULING_REMINDER_MINUTES
      ? process.env.SCHEDULING_REMINDER_MINUTES.split(',').map((n) => Number(n.trim())).filter((n) => !isNaN(n))
      : [1440, 60, 15],
    // How many free slots to propose in a single reply.
    slotsToPropose: Number(process.env.SCHEDULING_SLOTS_TO_PROPOSE) || 3,
  },
  automation: {
    // 0/unset = disabled (default, same pattern as gmailTriageIntervalMinutes).
    // How often (in minutes) to automatically check the inbox for replies
    // to sent job outreach.
    responseCheckIntervalMinutes: Number(process.env.OUTREACH_RESPONSE_CHECK_INTERVAL_MINUTES) || 0,
    // How often (in minutes) to automatically check for and queue due
    // follow-ups. 1440 = once a day is a sensible value if you enable this.
    followUpCheckIntervalMinutes: Number(process.env.OUTREACH_FOLLOWUP_CHECK_INTERVAL_MINUTES) || 0,
  },
  autoReply: {
    // Off by default for both channels, same as everywhere else - an
    // explicit opt-in per channel, not a single global switch, so turning
    // one channel on never silently affects the other.
    telegram: { enabled: process.env.TELEGRAM_AUTO_REPLY_ENABLED === 'true' },
    whatsapp: { enabled: process.env.WHATSAPP_AUTO_REPLY_ENABLED === 'true' },
    // A reply longer than this never auto-sends, regardless of how "safe"
    // the classifier thinks it is - longer replies are more likely to
    // contain commitments or nuance that deserve a human's eyes first.
    maxDraftLength: Number(process.env.AUTO_REPLY_MAX_LENGTH) || 300,
    // Hard cap on total auto-sends per day, PER CHANNEL - checked before
    // anything is allowed to auto-send, same spirit as the outreach
    // pipeline's dailySendLimit.
    dailyLimitPerChannel: Number(process.env.AUTO_REPLY_DAILY_LIMIT) || 20,
  },
  notifications: {
    // Your OWN Telegram chat id and/or WhatsApp number - where you get
    // pinged the moment a customer message needs your approval (i.e. it
    // did NOT auto-send). Either or both can be set independently. Leave
    // unset to skip that channel's alert entirely - no error, just silence.
    ownerTelegramChatId: process.env.OWNER_TELEGRAM_CHAT_ID || null,
    ownerWhatsappNumber: process.env.OWNER_WHATSAPP_NUMBER || null,
  },
  computerOperator: {
    // DEFAULT-DENY: empty unless explicitly set. Comma-separated list of
    // absolute folder paths this agent is allowed to search/read/open -
    // e.g. "C:\Users\Dell\Documents,C:\Users\Dell\Desktop". Nothing outside
    // these folders is ever touched, no matter what a user or the AI asks
    // for. Adding "C:\" itself is possible but strongly discouraged - scope
    // this to only the folders you actually want an AI agent reaching.
    allowedRoots: process.env.COMPUTER_ALLOWED_ROOTS
      ? process.env.COMPUTER_ALLOWED_ROOTS.split(',').map((p) => p.trim()).filter(Boolean)
      : [],
    // DEFAULT-DENY, same spirit as allowedRoots but a SEPARATE allowlist -
    // being inside an allowed root never implies launch permission.
    // Format: "Name1|C:\path\to\app1.exe,Name2|C:\path\to\app2.exe"
    // e.g. "Telegram Desktop|C:\Users\Dell\AppData\Roaming\Telegram Desktop\Telegram.exe,Notepad|C:\Windows\notepad.exe"
    allowedApps: process.env.COMPUTER_ALLOWED_APPS
      ? Object.fromEntries(
          process.env.COMPUTER_ALLOWED_APPS.split(',')
            .map((entry) => entry.trim())
            .filter(Boolean)
            .map((entry) => entry.split('|').map((s) => s.trim()))
            .filter(([name, exePath]) => name && exePath)
        )
      : {},
    // Hard cap on how many results a single search/listing returns - keeps
    // a huge folder from generating an unusably large response.
    maxSearchResults: Number(process.env.COMPUTER_MAX_SEARCH_RESULTS) || 200,
    // Hard cap on how many files/folders can be moved to the Recycle Bin
    // in a single approval - a single "yes" click must never be able to
    // wipe out an unbounded number of items, even from a legitimate scan.
    maxDeleteBatch: Number(process.env.COMPUTER_MAX_DELETE_BATCH) || 20,
  },
  browserAutomation: {
    // A dedicated Chromium profile directory - isolated from any real
    // browser on this machine, so it starts with zero saved logins,
    // cookies, or autofill data. Playwright creates this folder itself on
    // first launch if it doesn't exist.
    userDataDir: process.env.BROWSER_PROFILE_DIR || path.join(__dirname, '..', 'data', 'browser-profile'),
    // true = no visible window (default, safer/faster for unattended use).
    // Set to 'false' in .env if you want to watch it work in real time.
    headless: process.env.BROWSER_HEADLESS !== 'false',
  },
  // Applicant profile used when auto-applying for jobs via the browser.
  // Set these in .env - none are required but the more you fill in the
  // better the auto-apply field mapping will be.
  // Inbox-triage skip list: email addresses the admin owns. Any inbound
  // message with a "From" matching one of these is deterministically dropped
  // before the triage LLM sees it, so PA can never draft a reply to the
  // admin's own sent mail. Comma-separated. Phase 2 moves this into the
  // workspace's business_profile.extra_email_addresses column; Phase 1 reads
  // it from env so the fix lands immediately. The applicant.email below is
  // always treated as "mine" even if it isn't listed here.
  myEmailAddresses: (process.env.MY_EMAIL_ADDRESSES || '')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  applicant: {
    fullName:           process.env.APPLICANT_FULL_NAME           || '',
    email:              process.env.APPLICANT_EMAIL               || '',
    phone:              process.env.APPLICANT_PHONE               || '',
    linkedinUrl:        process.env.APPLICANT_LINKEDIN_URL        || '',
    portfolioUrl:       process.env.APPLICANT_PORTFOLIO_URL       || '',
    location:           process.env.APPLICANT_LOCATION            || '',
    yearsOfExperience:  process.env.APPLICANT_YEARS_EXPERIENCE    || '',
    skills:             process.env.APPLICANT_SKILLS              || '',
    // A short paragraph used as the cover letter when a form asks for one.
    coverLetter:        process.env.APPLICANT_COVER_LETTER        || '',
  },
    cors: {
    // Comma-separated list of exact origins allowed to call this API from
    // a browser. Update this env var (no code change needed) once you know
    // your real Vercel URL, and again later when you attach a custom
    // domain - just add it to the list, don't replace what's already there.
    allowedOrigins: process.env.CORS_ALLOWED_ORIGINS
      ? process.env.CORS_ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean)
      : ['http://localhost:5173'],
  },


};