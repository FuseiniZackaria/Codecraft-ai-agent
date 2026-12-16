import { supabase } from './supabaseClient';

const BASE_URL = import.meta.env.VITE_API_URL || 'http://localhost:4000/api';
const BROWSER_TOKEN = import.meta.env.VITE_BROWSER_EXTENSION_TOKEN || null;

// One shared /public-config request per page load (see getPublicConfig).
let publicConfigPromise = null;

// --- Session-wide "stop background work" flags ---
// Once an auth check fails, the shell is responsible for signing the user
// out and routing to Login - we don't want every polling caller to keep
// hitting /api until that lands. Browser-token mismatches are tracked
// separately because they're a config problem for a different endpoint
// (/api/browser/*) and shouldn't log the user out of the whole app.
let authFailed = false;
let browserAuthFailed = false;

export function hasAuthFailed() { return authFailed; }

/**
 * Clear the "not authorized" latch. Called when a fresh session loads the
 * account (after signing in again) - without this, one 401 blocked every
 * request until a full page reload, so signing back in silently failed.
 */
export function resetAuthFailure() { authFailed = false; }

function emitAuthFailure() {
  if (authFailed) return;
  authFailed = true;
  try { window.dispatchEvent(new CustomEvent('cc:unauthorized')); } catch { /* non-browser env */ }
}

function emitUnreachable(message) {
  try { window.dispatchEvent(new CustomEvent('cc:unreachable', { detail: { message } })); } catch { /* non-browser env */ }
}

function emitReachable() {
  try { window.dispatchEvent(new CustomEvent('cc:reachable')); } catch { /* non-browser env */ }
}

async function request(path, options = {}) {
  if (authFailed) throw new Error('Not authorized');

  const { data: { session } } = await supabase.auth.getSession();
  const headers = { 'Content-Type': 'application/json' };
  if (session?.access_token) headers['Authorization'] = `Bearer ${session.access_token}`;

  // Extra headers (e.g. X-Progress-Run) are added to - never replace - the auth headers.
  const { headers: extraHeaders, ...fetchOptions } = options;
  let res;
  try {
    res = await fetch(`${BASE_URL}${path}`, { headers: { ...headers, ...(extraHeaders || {}) }, ...fetchOptions });
  } catch (err) {
    // fetch() throws TypeError on connection refused / DNS failure / CORS.
    // Signal "backend unreachable" once; the shell shows one banner with
    // its own backoff - we don't retry inside this helper.
    emitUnreachable(err.message);
    throw err;
  }
  emitReachable();
  if (res.status === 401) {
    emitAuthFailure();
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || 'Not authorized');
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const err = new Error(body.error || `Request failed: ${res.status}`);
    // Keep the server's extra info (e.g. a list of validation problems).
    err.status = res.status;
    err.details = body.details || null;
    err.body = body;
    throw err;
  }
  return res.json();
}

// /api/browser/* is token-gated (same secret the extension uses) because
// CORS is wide open on this backend - without a check, any website's own
// JS could read your browsing history cross-origin. This mirrors that
// token into the frontend's own requests via a matching Vite env var.
//
// Returns null for every "nothing to show" case, including a 401 from a
// mismatched token. Callers must not retry on null - the browser prompt
// feature is a one-shot hint, not a polling loop.
async function browserRequest(path) {
  if (!BROWSER_TOKEN || browserAuthFailed) return null;
  let res;
  try {
    res = await fetch(`${BASE_URL}${path}`, {
      headers: { 'X-CodeCraft-Token': BROWSER_TOKEN },
    });
  } catch {
    return null; // network error - fail quiet, no retry loop
  }
  if (res.status === 401 || res.status === 503) {
    // Token mismatch or server has no browser token configured. Latch so
    // we don't keep calling this endpoint for the rest of the session.
    browserAuthFailed = true;
    return null;
  }
  if (!res.ok) return null;
  return res.json();
}

// Same token gate, but for POSTs where the error body itself is useful to
// show (e.g. "server responded with HTTP 404") rather than just failing
// quiet like the read-only browserRequest above.
async function browserPost(path, body) {
  if (!BROWSER_TOKEN) return { ok: false, error: 'VITE_BROWSER_EXTENSION_TOKEN is not configured in the frontend.' };
  if (browserAuthFailed) return { ok: false, error: 'Browser extension token was rejected earlier in this session.' };
  try {
    const res = await fetch(`${BASE_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CodeCraft-Token': BROWSER_TOKEN },
      body: JSON.stringify(body),
    });
    if (res.status === 401 || res.status === 503) {
      browserAuthFailed = true;
      return { ok: false, error: 'Browser extension token was rejected.' };
    }
    return await res.json();
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * Calls made BEFORE anyone is signed in (sign-in, forgot password). No token is
 * sent, and a 401 here is a wrong password - not an expired session - so it never
 * trips the app-wide "not authorized" latch. Resolves { status, body }.
 */
async function publicPost(path, payload) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

export const api = {
  // Sign-in through the backend (failed logins are counted and can lock an account).
  login: (email, password) => publicPost('/auth/login', { email, password }),
  forgotPassword: (email) => publicPost('/auth/forgot-password', { email }),
  // Email sign-in codes through the backend (rate-limited; wrong codes count like wrong passwords).
  sendEmailCode: (email) => publicPost('/auth/email-code', { email }),
  verifyEmailCode: (email, code) => publicPost('/auth/email-code/verify', { email, code }),
  getDashboardSummary: () => request('/dashboard/summary'),
  getMe: () => request('/me'),
  getAgents: () => request('/agents'),
  getTasks: () => request('/tasks'),
  getTask: (id) => request(`/tasks/${id}`),
  submitGoal: (goal, payload, overrideProvider) =>
    request('/orchestrator/goal', {
      method: 'POST',
      body: JSON.stringify({ goal, payload, overrideProvider }),
    }),
  // progressRunId: lets the Sales page follow this run live (GET /sales/runs/:id/events).
  submitDepartmentGoal: (goal, departmentKey, agentKey, { progressRunId = null } = {}) =>
    request('/orchestrator/goal', {
      method: 'POST',
      body: JSON.stringify({ goal, departmentKey, agentKey }),
      ...(progressRunId ? { headers: { 'X-Progress-Run': progressRunId } } : {}),
    }),
  getSalesRunEvents: (runId) => request(`/sales/runs/${encodeURIComponent(runId)}/events`),
  approveTask: (id) => request(`/tasks/${id}/approve`, { method: 'POST' }),
  rejectTask: (id) => request(`/tasks/${id}/reject`, { method: 'POST' }),
  updateTaskPayload: (id, payload) =>
    request(`/tasks/${id}/payload`, { method: 'PATCH', body: JSON.stringify({ payload }) }),
  deleteTask: (id) => request(`/tasks/${id}`, { method: 'DELETE' }),
  bulkDeleteTasks: (ids) => request('/tasks/bulk-delete', { method: 'POST', body: JSON.stringify({ ids }) }),
  markAllTasksRead: () => request('/tasks/mark-all-read', { method: 'POST' }),
  chat: (message, history, attachments) =>
    request('/chat', { method: 'POST', body: JSON.stringify({ message, history, attachments }) }),
  chatStream: async (message, { scope = null, attachments = [], voice = false, onEvent, signal, progressRunId = null }) => {
    const { data: { session } } = await supabase.auth.getSession();
    const headers = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
    if (session?.access_token) headers['Authorization'] = `Bearer ${session.access_token}`;
    if (progressRunId) headers['X-Progress-Run'] = progressRunId;

    const res = await fetch(`${BASE_URL}/chat/stream`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ message, scope, attachments, voice }),
      signal,
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new Error(body.error || `Stream failed: ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split('\n\n');
      buffer = parts.pop();
      for (const part of parts) {
        const line = part.split('\n').find((l) => l.startsWith('data: '));
        if (!line) continue;
        try {
          const event = JSON.parse(line.slice(6));
          onEvent?.(event);
          if (event.type === 'done' || event.type === 'error') return event;
        } catch {}
      }
    }
    return { type: 'done', task_ids: [] };
  },
  getAssistantUsage: () => request('/assistant/usage'),
  // Fetched once per page load and shared: every caller gets the same promise.
  // A failed fetch is forgotten so the next caller can try again.
  getPublicConfig: () => {
    if (!publicConfigPromise) {
      publicConfigPromise = fetch(`${BASE_URL}/public-config`)
        .then((res) => {
          if (!res.ok) throw new Error(`Public config failed: ${res.status}`);
          return res.json();
        })
        .catch((err) => {
          publicConfigPromise = null;
          throw err;
        });
    }
    return publicConfigPromise;
  },
  getGmailStatus: () => request('/composio/gmail/status'),
  getRedditStatus: () => request('/composio/reddit/status'),
  getWhatsappStatus: () => request('/composio/whatsapp/status'),
  getTelegramStatus: () => request('/composio/telegram/status'),
  getGithubStatus: () => request('/composio/github/status'),
   getGooglecalendarStatus: () => request('/composio/googlecalendar/status'),
  getRecentEvents: (limit = 200) => request(`/events/recent?limit=${limit}`),
  eventsStreamUrl: () => `${BASE_URL}/events/stream`,
  getEventsStreamUrl: async () => {
    const { data: { session } } = await supabase.auth.getSession();
    const token = session?.access_token || '';
    return `${BASE_URL}/events/stream${token ? `?token=${encodeURIComponent(token)}` : ''}`;
  },

  // --- Universal Skill Installer ---
  listSkills: () => request('/skills'),
  getSkill: (id) => request(`/skills/${id}`),
  searchRegistry: (q) => request(`/skills/registry/search?q=${encodeURIComponent(q || '')}`),
  previewInstall: (source) => request('/skills/preview', { method: 'POST', body: JSON.stringify({ source }) }),
  installSkill: (source, approvedPermissions) =>
    request('/skills/install', { method: 'POST', body: JSON.stringify({ source, approvedPermissions }) }),
  enableSkill: (id) => request(`/skills/${id}/enable`, { method: 'POST' }),
  disableSkill: (id) => request(`/skills/${id}/disable`, { method: 'POST' }),
  removeSkill: (id) => request(`/skills/${id}`, { method: 'DELETE' }),
  repairSkill: (id) => request(`/skills/${id}/repair`, { method: 'POST' }),
  checkSkillUpdate: (id) => request(`/skills/${id}/update-check`),
  updateSkill: (id, approvedPermissions) =>
    request(`/skills/${id}/update`, { method: 'POST', body: JSON.stringify({ approvedPermissions }) }),

  // --- Workflows ---
  listWorkflows: () => request('/workflows'),
  createWorkflow: (workflow) => request('/workflows', { method: 'POST', body: JSON.stringify(workflow) }),
  updateWorkflow: (id, patch) => request(`/workflows/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteWorkflow: (id) => request(`/workflows/${id}`, { method: 'DELETE' }),
  runWorkflowNow: (id) => request(`/workflows/${id}/run-now`, { method: 'POST' }),

  // --- Chat history ---
  getChatHistory: (limit = 200) => request(`/chat/history?limit=${limit}`),

  // --- Graph-based workflows (Phase 1) ---
  listWorkflowDefinitions: () => request('/workflow-definitions'),
  createWorkflowDefinition: (def) => request('/workflow-definitions', { method: 'POST', body: JSON.stringify(def) }),
  runWorkflowDefinition: (id) => request(`/workflow-definitions/${id}/run`, { method: 'POST' }),
  resumeWorkflowRun: (runId) => request(`/workflow-definitions/runs/${runId}/resume`, { method: 'POST' }),
  cancelWorkflowRun: (runId) => request(`/workflow-definitions/runs/${runId}/cancel`, { method: 'POST' }),
  searchWorkflowRegistry: (q = '') => request(`/workflow-definitions/registry/search?q=${encodeURIComponent(q)}`),
  installWorkflowFromRegistry: (id) => request(`/workflow-definitions/registry/${id}/install`, { method: 'POST' }),
  getAnalyticsSummary: (sinceDays = 30) => request(`/analytics/summary?sinceDays=${sinceDays}`),
    getBriefingDashboard: (goal) => request(`/dashboard/briefing?goal=${encodeURIComponent(goal)}`),
  // Returns null if VITE_BROWSER_EXTENSION_TOKEN isn't configured, or if the
  // request fails for any reason - callers should treat null as "nothing to
  // show" rather than an error state.
  getBrowserPrompt: () => browserRequest('/browser/prompt'),

  // --- Team (admin management) ---
  listTeam: () => request('/team'),
  addAdmin: (email, mode, confirmed) => request('/team', { method: 'POST', body: JSON.stringify({ email, mode, confirmed }) }),
  resendInvite: (userId) => request(`/team/resend/${userId}`, { method: 'POST' }),
  cancelInvite: (userId) => request(`/team/cancel/${userId}`, { method: 'POST' }),
  removeAdmin: (userId) => request(`/team/${userId}`, { method: 'DELETE' }),
  closeAccount: (userId, action, confirmEmail) =>
    request(`/team/close/${userId}`, { method: 'POST', body: JSON.stringify({ action, confirmEmail }) }),
  enableAccount: (userId) => request(`/team/enable/${userId}`, { method: 'POST' }),

  // --- API usage (estimated cost): own numbers for any admin; everyone's + caps for the owner ---
  getMyUsage: () => request('/usage/me'),

  // --- My computer (Computer Helper): only the signed-in person's OWN computer ---
  getMyComputer: () => request('/computer'),
  connectMyComputer: () => request('/computer/connect', { method: 'POST' }),
  getComputerHelper: (code, format = '') => request(`/computer/helper?code=${encodeURIComponent(code || '')}${format ? `&format=${encodeURIComponent(format)}` : ''}`),
  pauseMyComputer: (id, paused) => request(`/computer/devices/${encodeURIComponent(id)}/pause`, { method: 'POST', body: JSON.stringify({ paused }) }),
  disconnectMyComputer: (id) => request(`/computer/devices/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getUsage: () => request('/usage'),
  setUsageCap: (userId, monthlyCapUsd) =>
    request(`/usage/caps/${encodeURIComponent(userId)}`, { method: 'PUT', body: JSON.stringify({ monthly_cap_usd: monthlyCapUsd }) }),

  // --- Workspace (admin-only observability) ---
  getWorkspaceShadowLog: (limit = 200) => request(`/workspace/shadow-log?limit=${limit}`),
  clearWorkspaceShadowLog: () => request('/workspace/shadow-log/clear', { method: 'POST' }),

  // --- Business profile (Phase 2.4) ---
  getBusinessProfile: () => request('/business-profile'),
  saveBusinessProfile: (patch) => request('/business-profile', { method: 'PATCH', body: JSON.stringify(patch) }),

  // Agent instructions (Settings -> General -> Agent instructions), with version history.
  getAgentSettings: () => request('/agent-settings'),
  getAgentSettingsVersion: (id) => request(`/agent-settings/versions/${encodeURIComponent(id)}`),
  saveAgentSettings: (body) => request('/agent-settings', { method: 'POST', body: JSON.stringify(body) }),
  restoreAgentSettingsVersion: (id) => request(`/agent-settings/versions/${encodeURIComponent(id)}/restore`, { method: 'POST' }),

  // Knowledge base: Q&A entries.
  listQa: () => request('/knowledge/qa'),
  createQa: (entry) => request('/knowledge/qa', { method: 'POST', body: JSON.stringify(entry) }),
  updateQa: (id, patch) => request(`/knowledge/qa/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteQa: (id) => request(`/knowledge/qa/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // Knowledge base: documents. `file` = { filename, mime_type, data (base64) }.
  listDocuments: () => request('/knowledge/documents'),
  uploadDocument: (file) => request('/knowledge/documents', { method: 'POST', body: JSON.stringify(file) }),
  replaceDocument: (id, file) => request(`/knowledge/documents/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(file) }),
  reprocessDocument: (id) => request(`/knowledge/documents/${encodeURIComponent(id)}/reprocess`, { method: 'POST' }),
  deleteDocument: (id) => request(`/knowledge/documents/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getDocumentText: (id) => request(`/knowledge/documents/${encodeURIComponent(id)}/text`),

  // Test chat: talk to the WhatsApp agent without anything being sent.
  getTestChat: () => request('/knowledge/test-chat'),
  // image (optional) = { data (base64), mimetype } - handled like a WhatsApp photo.
  sendTestChat: (text, image = null) => request('/knowledge/test-chat', { method: 'POST', body: JSON.stringify({ text, image }) }),
  clearTestChat: () => request('/knowledge/test-chat', { method: 'DELETE' }),

  // "Correct this answer": kind 'test' (Test chat) or 'whatsapp' (Inbox).
  saveCorrection: ({ kind, messageId, question, answer }) =>
    request('/knowledge/corrections', { method: 'POST', body: JSON.stringify({ kind, messageId, question, answer }) }),
  getCorrections: () => request('/knowledge/corrections'),

  // Products (Settings -> General -> Products).
  getProducts: () => request('/products'),
  createProduct: (p) => request('/products', { method: 'POST', body: JSON.stringify(p) }),
  updateProduct: (id, patch) => request(`/products/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteProduct: (id) => request(`/products/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  importProductsFile: (file) => request('/products/import-csv', { method: 'POST', body: JSON.stringify(file) }),
  addProductWebsite: (url, dailySync) => request('/products/sources', { method: 'POST', body: JSON.stringify({ url, daily_sync: dailySync }) }),
  syncProductWebsite: (id) => request(`/products/sources/${encodeURIComponent(id)}/sync`, { method: 'POST' }),
  setProductWebsiteDaily: (id, dailySync) => request(`/products/sources/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ daily_sync: dailySync }) }),
  removeProductWebsite: (id) => request(`/products/sources/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  addProductWord: (term, means) => request('/products/synonyms', { method: 'POST', body: JSON.stringify({ term, means }) }),
  removeProductWord: (id) => request(`/products/synonyms/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  searchProducts: (q) => request(`/products/search?q=${encodeURIComponent(q)}`),
  // Onboarding: welcome screen, setup checklist, guided tour.
  getOnboarding: () => request('/onboarding'),
  onboardingWelcomeSeen: () => request('/onboarding/welcome-seen', { method: 'POST' }),
  onboardingSkip: (step, skipped = true) => request('/onboarding/skip', { method: 'POST', body: JSON.stringify({ step, skipped }) }),
  onboardingHide: (hidden = true) => request('/onboarding/hide', { method: 'POST', body: JSON.stringify({ hidden }) }),
  onboardingTourSeen: () => request('/onboarding/tour-seen', { method: 'POST' }),
  // Leads (Work -> Leads).
  getLeads: () => request('/leads'),
  updateLead: (id, patch) => request(`/leads/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  saveLeadSettings: (s) => request('/leads/settings', { method: 'PUT', body: JSON.stringify(s) }),
  previewLeadSummary: () => request('/leads/summary'),

  // --- Connections (Phase 2.5) ---
  listConnections: () => request('/connections'),
  getConnectionStatus: (provider) => request(`/connections/${provider}/status`),
  connectTelegram: (botToken) => request('/connections/telegram/connect', { method: 'POST', body: JSON.stringify({ botToken }) }),
  testTelegram: (chatId) => request('/connections/telegram/test', { method: 'POST', body: JSON.stringify({ chatId }) }),
  disconnectTelegram: () => request('/connections/telegram', { method: 'DELETE' }),
  connectWhatsApp: (data) => request('/connections/whatsapp/connect', { method: 'POST', body: JSON.stringify(data) }),
  testWhatsApp: (to) => request('/connections/whatsapp/test', { method: 'POST', body: JSON.stringify({ to }) }),
  disconnectWhatsApp: () => request('/connections/whatsapp', { method: 'DELETE' }),
  // WhatsApp through WAHA: each admin's own linked phone (backend/api/whatsappRoutes.js)
  getWhatsappSession: () => request('/whatsapp/session'),
  startWhatsappSession: () => request('/whatsapp/session/start', { method: 'POST' }),
  whatsappPairingCode: (phoneNumber) => request('/whatsapp/session/pairing-code', { method: 'POST', body: JSON.stringify({ phoneNumber }) }),
  disconnectWhatsappSession: () => request('/whatsapp/session/disconnect', { method: 'POST' }),
  getWhatsappConversations: () => request('/whatsapp/conversations'),
  getWhatsappMessages: (number) => request(`/whatsapp/conversations/${encodeURIComponent(number)}/messages`),
  replyWhatsapp: (number, text) =>
    request(`/whatsapp/conversations/${encodeURIComponent(number)}/reply`, { method: 'POST', body: JSON.stringify({ text }) }),
  // recipients: [{ number, text }] or, on a Meta number, [{ number, template: { name, language, params } }]
  queueWhatsappOutreach: (recipients) =>
    request('/whatsapp/outreach', { method: 'POST', body: JSON.stringify({ recipients }) }),
  // This business's own WhatsApp settings (alert number, town, language, auto-reply)
  getWhatsappSettings: () => request('/whatsapp/settings'),
  saveWhatsappSettings: (data) => request('/whatsapp/settings', { method: 'PUT', body: JSON.stringify(data) }),
  // Content Studio video editor (backend/api/videoRoutes.js). Files go straight to storage with the returned links.
  getVideoStatus: () => request('/video/status'),
  checkVideoStorage: () => request('/video/storage-check', { method: 'POST' }),
  getVideoJobs: () => request('/video/jobs'),
  getVideoJob: (id) => request(`/video/jobs/${id}`),
  startVideoJob: (data) => request('/video/jobs', { method: 'POST', body: JSON.stringify(data) }),
  videoUploaded: (id) => request(`/video/jobs/${id}/uploaded`, { method: 'POST' }),
  deleteVideoJob: (id) => request(`/video/jobs/${id}`, { method: 'DELETE' }),
  approveVideoJob: (id) => request(`/video/jobs/${id}/approve`, { method: 'POST' }),
  reviseVideoJob: (id, description) => request(`/video/jobs/${id}/revise`, { method: 'POST', body: JSON.stringify({ description }) }),
  // `login` is sealed in the browser for the video worker (never plain text, never stored).
  videoJobLogin: (id, login) => request(`/video/jobs/${id}/login`, { method: 'POST', body: JSON.stringify({ login }) }),
  videoTestClip: (platform) => request('/video/test-clip', { method: 'POST', body: JSON.stringify({ platform }) }),
  getBrandKit: () => request('/video/brand-kit'),
  saveBrandKit: (data) => request('/video/brand-kit', { method: 'PUT', body: JSON.stringify(data) }),
  brandAssetUpload: (data) => request('/video/brand-kit/assets', { method: 'POST', body: JSON.stringify(data) }),
  brandAssetConfirm: (data) => request('/video/brand-kit/assets/confirm', { method: 'POST', body: JSON.stringify(data) }),
  deleteBrandAsset: (key) => request('/video/brand-kit/assets', { method: 'DELETE', body: JSON.stringify({ key }) }),
  // App owner only: every client business (backend/api/clientsRoutes.js)
  getClients: () => request('/clients'),
  saveClientSettings: (id, data) => request(`/clients/${id}/settings`, { method: 'PUT', body: JSON.stringify(data) }),
  addClientOptIns: (id, data) => request(`/clients/${id}/consent`, { method: 'POST', body: JSON.stringify(data) }),
  getClientWhatsapp: (id) => request(`/clients/${id}/whatsapp`),
  startClientWhatsapp: (id) => request(`/clients/${id}/whatsapp/start`, { method: 'POST' }),
  clientPairingCode: (id, phoneNumber) => request(`/clients/${id}/whatsapp/pairing-code`, { method: 'POST', body: JSON.stringify({ phoneNumber }) }),
  disconnectClientWhatsapp: (id) => request(`/clients/${id}/whatsapp/disconnect`, { method: 'POST' }),
  connectComposio: (provider, data) => request(`/connections/${provider}/connect`, { method: 'POST', body: JSON.stringify(data || {}) }),
  checkComposio: (provider, connectionId) => request(`/connections/${provider}/check`, { method: 'POST', body: JSON.stringify({ connectionId }) }),
  disconnectProvider: (provider) => request(`/connections/${provider}`, { method: 'DELETE' }),
  connectSheets: (sheet) => request('/connections/googlesheets/sheet', { method: 'POST', body: JSON.stringify({ sheet }) }),
  trackerStatus: () => request('/client-tracker/status'),
  trackerActivity: () => request('/client-tracker/activity'),
  trackerSetup: (settings) => request('/client-tracker/setup', { method: 'POST', body: JSON.stringify(settings) }),
  trackerSettings: (settings) => request('/client-tracker/settings', { method: 'POST', body: JSON.stringify(settings) }),
  trackerImport: (leads) => request('/client-tracker/import', { method: 'POST', body: JSON.stringify({ leads }) }),
  trackerOutreach: (payload) => request('/client-tracker/outreach', { method: 'POST', body: JSON.stringify(payload) }),
  trackerCheckReplies: () => request('/client-tracker/check-replies', { method: 'POST' }),
  trackerFollowUps: () => request('/client-tracker/follow-ups', { method: 'POST' }),

  connectMCP: (url) => browserPost('/mcp/connect', { url }),

  // Turns a page's own text into a reference skill for agents to consult -
  // never runs the command itself. See core/cliImport.js for the safety
  // reasoning: it's always guidance-kind, never executable.
  importCLIAsSkill: (url, command) => browserPost('/browser/cli/import', { url, command }),
};

// Shown when the backend isn't reachable, so the shell is still browsable on its own.
export const DEMO = {
  summary: {
    activeAgents: 9,
    installedTools: ['gmail.sendEmail', 'gmail.readInbox', 'whatsapp.sendMessage', 'github.createRepository', 'reddit.postComment', 'websearch.search'],
    availableProviders: ['mock', 'ai'],
    tasks: { total: 12, pending_approval: 2, done: 9, failed: 1 },
    auditLog: [
      { actor: 'system', action: 'plugin_loaded', target: 'gmail', at: new Date(Date.now() - 1000 * 60 * 40).toISOString() },
      { actor: 'Research Agent', action: 'llm_call', target: 'ai', at: new Date(Date.now() - 1000 * 60 * 12).toISOString() },
      { actor: 'orchestrator', action: 'approval_required', target: 'gmail.sendEmail', at: new Date(Date.now() - 1000 * 60 * 5).toISOString() },
    ],
  },
  agentSections: [
    { key: 'sales',       label: 'Sales Manager',                      icon: 'TrendingUp'    },
    { key: 'marketing',   label: 'Marketing & Content',                 icon: 'Megaphone'     },
    { key: 'support',     label: 'Customer Support & Communication',    icon: 'Headphones'    },
    { key: 'strategy',    label: 'Strategy & Research',                 icon: 'Compass'       },
    { key: 'development', label: 'Development & Operations',            icon: 'Code2'         },
    { key: 'other',       label: 'Other',                               icon: 'MoreHorizontal'},
  ],
  agents: [
    { key: 'research',          section: 'strategy',    description: 'Looks up information and answers questions through a focused web search.',               role: 'Research Agent',           goals: ['Gather accurate, relevant information for other agents and the user'],                    tools: ['websearch.search'],                                        backgroundJobs: [] },
    { key: 'personal-assistant',section: 'support',     description: 'Triages the Gmail inbox and drafts replies to messages that need a response.',           role: 'Personal Assistant Agent', goals: ['Keep the inbox triaged - draft replies to what genuinely needs one, leave the rest'],   tools: ['gmail.readInbox', 'gmail.replyToThread'],                  backgroundJobs: [] },
    { key: 'sales',             section: 'sales',       description: 'Finds job leads, drafts personalised outreach emails, and manages the pipeline.',        role: 'Sales Agent',              goals: ['Move qualified leads toward a close with relevant, personalised outreach'],              tools: ['websearch.search', 'gmail.sendEmail', 'reddit.postComment'],backgroundJobs: [{ name: 'Queues follow-up emails (Day 4, 10 and 21)', intervalMinutes: 0, enabled: false }] },
    { key: 'whatsapp',          section: 'support',     description: 'Sends WhatsApp messages to contacts on your behalf.',                                    role: 'WhatsApp Agent',           goals: ['Draft timely, on-brand replies to incoming customer messages for human approval'],       tools: ['whatsapp.sendMessage'],                                    backgroundJobs: [] },
    { key: 'support',           section: 'support',     description: 'Drafts replies to individual customer questions, complaints, and issues.',               role: 'Customer Support Agent',   goals: ['Resolve customer questions and issues clearly and quickly'],                            tools: ['gmail.sendEmail'],                                         backgroundJobs: [] },
    { key: 'marketing',         section: 'marketing',   description: 'Drafts individual pieces of marketing content — emails, social posts, and ads.',         role: 'Marketing Agent',          goals: ['Draft compelling, on-brand marketing content - social posts, ad copy, campaigns'],      tools: ['websearch.search'],                                        backgroundJobs: [] },
    { key: 'ceo',               section: 'strategy',    description: 'Gives real recommendations on business strategy, priorities, and tradeoffs.',            role: 'CEO Agent',                goals: ['Think through strategy, priorities, and tradeoffs like a co-founder would'],             tools: ['websearch.search'],                                        backgroundJobs: [] },
    { key: 'coding',            section: 'development', description: 'Builds websites, apps, and systems by writing real files into a workspace.',             role: 'Coding Agent',             goals: ['Build real, working websites and small systems from a plain-language request'],          tools: ['filesystem.writeFile', 'filesystem.listFiles', 'filesystem.zipProject'], backgroundJobs: [] },
    { key: 'content-studio',    section: 'marketing',   description: 'Turns one idea into a full content package: research, campaign strategy, scripts, captions, hashtags.', role: 'Content Studio Agent', goals: ['Turn one idea into a complete, ready-to-use content package: research, strategy, scripts, captions, hashtags'], tools: ['websearch.search'], backgroundJobs: [] },
  ],
  tasks: [
    {
      id: 'demo-1',
      agent: 'research',
      instruction: 'Research our top 3 competitors',
      status: 'done',
      irreversible: false,
      created_at: new Date(Date.now() - 1000 * 60 * 30).toISOString(),
      result: [
        {
          answer: 'Zapier, n8n, and AutoGPT are the leading automation platforms competing in this space.',
          results: [
            { title: 'Zapier vs n8n: 2026 Comparison', url: 'https://example.com/zapier-vs-n8n', content: 'A breakdown of pricing, integrations, and ease of use between the two leading workflow automation tools.' },
            { title: 'AutoGPT Overview', url: 'https://example.com/autogpt', content: 'AutoGPT positions itself as an autonomous agent framework rather than a no-code workflow tool.' },
          ],
        },
        { text: '**Zapier** leads on integration breadth (6000+ apps) but is priced per-task, which gets expensive at scale. **n8n** is open-source and self-hostable, appealing to technical teams. **AutoGPT** targets a different segment entirely — autonomous agents rather than triggered workflows.', provider: 'ai', costEstimate: 0.003 },
        { text: 'Bottom line: your differentiation isn\'t workflow breadth (Zapier wins that) — it\'s the multi-agent business-operations angle that none of the three directly target.', provider: 'ai', costEstimate: 0.003 },
      ],
    },
    { id: 'demo-2', agent: 'sales', instruction: 'Send a follow-up email to the prospect', status: 'pending_approval', irreversible: true, created_at: new Date(Date.now() - 1000 * 60 * 5).toISOString(), payload: { to: 'prospect@example.com', subject: 'Following up', body: 'Hi there — just checking in after our call last week. Would love to hear your thoughts on the proposal when you get a chance.' } },
    { id: 'demo-3', agent: 'support', instruction: 'Draft reply to angry customer ticket #4521', status: 'pending_approval', irreversible: true, created_at: new Date(Date.now() - 1000 * 60 * 2).toISOString() },
  ],
};
