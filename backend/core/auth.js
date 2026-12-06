const { createClient } = require('@supabase/supabase-js');
const config = require('../config');
const usageContext = require('./usage/context');

const supabase = config.supabase.url && config.supabase.serviceKey
  ? createClient(config.supabase.url, config.supabase.serviceKey)
  : null;

// --- Auth result cache (avoids a Supabase round-trip on every request) ---
const authCache = new Map();
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX = 200;

function getCached(token) {
  const e = authCache.get(token);
  if (!e) return null;
  if (Date.now() - e.at > CACHE_TTL_MS) { authCache.delete(token); return null; }
  return e.user;
}
function setCache(token, user) {
  if (authCache.size >= CACHE_MAX) authCache.delete(authCache.keys().next().value);
  authCache.set(token, { user, at: Date.now() });
}

// Security alerts (core/security): repeated 401s from one IP, repeated 403s for one
// user. Counted in memory and reported afterwards - the response is unchanged.
function report(kind, req) {
  try {
    const d = require('./security/detector');
    if (kind === 401) d.recordUnauthorized(req); else d.recordForbidden(req);
  } catch { /* never affects the request */ }
}

// Rate-limited error logging — one line per 30 s, not one per request.
let lastErrLog = 0;
function logAuthError(msg) {
  const now = Date.now();
  if (now - lastErrLog < 30_000) return;
  lastErrLog = now;
  console.warn(`[auth] ${msg}`);
}

async function requireAuth(req, res, next) {
  if (!supabase) {
    return res.status(500).json({ error: 'Auth is not configured on this server (missing SUPABASE_URL/SUPABASE_SERVICE_KEY)' });
  }

  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7)
    : (req.query.token || null);   // fallback for SSE (EventSource can't set headers)
  if (!token) {
    report(401, req);
    return res.status(401).json({ error: 'Missing Authorization header' });
  }

  const cached = getCached(token);
  if (cached) {
    req.user = cached;
    // Everything this request does (agents, AI calls) is attributed to this person.
    return usageContext.runForUser(cached, next);
  }

  let userData, userError;
  try {
    ({ data: userData, error: userError } = await supabase.auth.getUser(token));
  } catch (networkErr) {
    logAuthError(`Supabase unreachable: ${networkErr.message}`);
    return res.status(503).json({ error: "Can't reach the database. Check your internet connection." });
  }

  if (userError || !userData?.user) {
    report(401, req);
    return res.status(401).json({ error: 'Invalid or expired session' });
  }

  // Disabled by the app owner ("Close account" -> Disable): refuse even a
  // session token that was issued before the ban.
  const bannedUntil = userData.user.banned_until;
  if (bannedUntil && new Date(bannedUntil).getTime() > Date.now()) {
    return res.status(403).json({ error: 'This account has been disabled.' });
  }

  let roleRows, roleError;
  try {
    ({ data: roleRows, error: roleError } = await supabase
      .from('user_roles')
      .select('roles(name)')
      .eq('user_id', userData.user.id));
  } catch (networkErr) {
    logAuthError(`Supabase unreachable (role lookup): ${networkErr.message}`);
    return res.status(503).json({ error: "Can't reach the database. Check your internet connection." });
  }

  if (roleError) {
    return res.status(500).json({ error: `Failed to look up role: ${roleError.message}` });
  }

  const roleNames = (roleRows || []).map((r) => r.roles?.name).filter(Boolean);
  // Highest role wins; no role row = the least privilege (fail closed).
  const role = roleNames.includes('owner') ? 'owner' : roleNames.includes('admin') ? 'admin' : 'client';
  let dashboardGoal = null;
  if (role === 'client') {
    try {
      const { data: accessRow } = await supabase
        .from('client_dashboard_access')
        .select('workflow_goal')
        .eq('user_id', userData.user.id)
        .maybeSingle();
      dashboardGoal = accessRow?.workflow_goal || null;
    } catch {
      // Non-fatal — proceed with null dashboardGoal
    }
  }

  const userObj = { id: userData.user.id, email: userData.user.email, role, dashboardGoal };
  setCache(token, userObj);
  req.user = userObj;

  // Phase 2.1: populate req.user.workspaceId from workspace_members. This
  // is deliberately NON-fatal - if the table isn't there (pre-migration)
  // or the user has no membership yet, workspaceId stays null and every
  // downstream caller behaves exactly as it did before Phase 2.
  try {
    const { resolveWorkspaceForUser } = require('./workspaceContext');
    const ws = await resolveWorkspaceForUser(userObj.id);
    req.user.workspaceId = ws.workspaceId;
    req.user.workspaceName = ws.workspaceName;
    req.user.workspaceRole = ws.role;
  } catch {
    // Already logged inside workspaceContext; never block the request on it.
  }

  // Everything this request does (agents, AI calls) is attributed to this person.
  usageContext.runForUser(userObj, next);
}

/**
 * Restricts a route to a specific role (or roles). Use AFTER requireAuth.
 * The owner can do everything an admin can: requireRole('admin') lets the
 * owner through; requireRole('owner') is for owner-only routes.
 */
function requireRole(...allowedRoles) {
  const allowed = new Set(allowedRoles);
  if (allowed.has('admin')) allowed.add('owner');
  return (req, res, next) => {
    if (!req.user) { report(401, req); return res.status(401).json({ error: 'Not authenticated' }); }
    if (!allowed.has(req.user.role)) {
      report(403, req);
      return res.status(403).json({ error: allowedRoles.length === 1 && allowedRoles[0] === 'owner' ? 'Only the owner can do this.' : `This requires one of: ${allowedRoles.join(', ')}` });
    }
    next();
  };
}

/** Admin-level access (admin or owner). */
const isAdminRole = (role) => role === 'admin' || role === 'owner';
const isOwner = (user) => user?.role === 'owner';

module.exports = { requireAuth, requireRole, isAdminRole, isOwner };