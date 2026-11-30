const { Router } = require('express');
const { query } = require('../db/pool');
const { requireRole } = require('../middleware/rbac');
const { canActOn } = require('../middleware/currentUser');

const router = Router();

// GET /api/balances/:userId  (the person, their manager, or an admin)
router.get('/:userId', async (req, res, next) => {
  try {
    const target = await query(`SELECT id, manager_id FROM users WHERE id = $1`, [req.params.userId]);
    if (!target.rows.length) return res.status(404).json({ error: 'Not found' });
    if (!canActOn(req, target.rows[0])) return res.status(403).json({ error: 'Insufficient permissions' });

    const year = req.query.year || new Date().getFullYear();
    const result = await query(
      `SELECT bucket, total_days::float AS "totalDays", year
       FROM pto_balances
       WHERE user_id = $1 AND year = $2`,
      [req.params.userId, year]
    );
    res.json(result.rows);
  } catch (err) { next(err); }
});

// PUT /api/balances/:userId — update a specific bucket total (admin only).
// This used to have no role check, so any signed-in user could change any balance.
router.put('/:userId', requireRole('admin'), async (req, res, next) => {
  try {
    const { bucket, totalDays, year } = req.body;
    const y = year || new Date().getFullYear();
    await query(
      `INSERT INTO pto_balances (user_id, bucket, total_days, year) VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, bucket, year) DO UPDATE SET total_days = $3`,
      [req.params.userId, bucket, totalDays, y]
    );
    res.json({ ok: true });
  } catch (err) { next(err); }
});

module.exports = router;
