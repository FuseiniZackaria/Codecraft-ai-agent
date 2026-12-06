const express = require('express');
const memory = require('../memory');
const security = require('../core/security');
const { normEmail, isEmail } = require('../core/security/sanitize');

/**
 * /api/security - owner only (mounted with requireRole('owner') in server.js).
 *   GET  /events?type=probe  latest 100 security events
 *   GET  /locks              locked accounts
 *   POST /unlock { email }   clear an account lock
 */
const router = express.Router();

router.get('/events', async (req, res) => {
  try {
    const type = req.query.type ? String(req.query.type).slice(0, 40) : null;
    res.json(await memory.listSecurityEvents({ type, limit: 100 }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/locks', (req, res) => res.json(security.locks.list()));

router.post('/unlock', async (req, res) => {
  const email = normEmail(req.body?.email);
  if (!isEmail(email)) return res.status(400).json({ error: 'A valid email is required.' });
  try {
    const done = await security.locks.unlock(email, 'endpoint', { by: req.user?.email || null });
    res.json({ email, unlocked: done });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
