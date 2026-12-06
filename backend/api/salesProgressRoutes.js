const express = require('express');
const rateLimit = require('express-rate-limit');
const salesProgress = require('../core/salesProgress');

/**
 * /api/sales - live progress of a Sales Manager run, for the Sales page.
 * Mounted with requireAuth + requireRole('admin', 'client') in server.js.
 *
 * GET /runs/:id/events -> { id, status: running|done|failed, startedAt, finishedAt,
 *                           progress: {done,total}|null, steps: [...], message }
 * Only the person who started the run can read it; anyone else gets 404.
 */
const router = express.Router();

// The page polls every 2 seconds while a run is running (a 15-minute run is ~450
// polls), so the general API limit (300 per 15 min) would cut it off. Same
// express-rate-limit pattern, sized for polling.
const pollLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 90,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many progress checks - slowing down.' },
});

router.get('/runs/:id/events', pollLimiter, (req, res) => {
  const view = salesProgress.viewFor(req.params.id, req.user?.id);
  if (!view) return res.status(404).json({ error: 'Run not found' });
  res.set('Cache-Control', 'no-store');
  res.json(view);
});

module.exports = router;
