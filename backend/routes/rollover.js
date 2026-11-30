'use strict';
// Year-end vacation rollover (admin only).
//
// Policy: at the end of a year, up to 5 unused vacation days roll over to the next
// year. Rolled-over days must be used by March 31 of the new year or they are lost.
//
// For each ACTIVE employee and the year that just ended (fromYear):
//   regular      = vacation allotment for fromYear (includes bonus days)
//   carryIn      = days rolled into fromYear from the year before
//   usedByDeadline = approved vacation taken Jan 1 - Mar 31 of fromYear
//   carryKept    = min(carryIn, usedByDeadline)      (the rest was forfeited Mar 31)
//   used         = all approved vacation taken in fromYear
//   remaining    = regular + carryKept - used
//   carryOut     = remaining clamped to 0..5          -> stored for fromYear + 1
//
// Negative balances roll over as 0 (nothing is taken from next year).
// Running it again recalculates and overwrites, so it is safe to re-run after
// late approvals.

const { Router } = require('express');
const { query } = require('../db/pool');
const { requireRole } = require('../middleware/rbac');
const P = require('../lib/policy');

const router = Router();

const CALC = `
  WITH base AS (
    SELECT
      u.id, u.name, u.email, u.department,
      COALESCE((SELECT total_days FROM pto_balances b WHERE b.user_id = u.id AND b.bucket = 'vacation'          AND b.year = $1), 0) AS regular,
      COALESCE((SELECT total_days FROM pto_balances b WHERE b.user_id = u.id AND b.bucket = 'vacationCarryover' AND b.year = $1), 0) AS carry_in,
      COALESCE((SELECT SUM(days) FROM pto_requests r WHERE r.user_id = u.id AND r.bucket = 'vacation' AND r.status = 'approved'
                  AND r.from_date BETWEEN make_date($1::int, 1, 1) AND make_date($1::int, 12, 31)), 0) AS used,
      COALESCE((SELECT SUM(days) FROM pto_requests r WHERE r.user_id = u.id AND r.bucket = 'vacation' AND r.status = 'approved'
                  AND r.from_date BETWEEN make_date($1::int, 1, 1) AND make_date($1::int, $3::int, $4::int)), 0) AS used_by_deadline,
      (SELECT COUNT(*) FROM pto_requests r WHERE r.user_id = u.id AND r.bucket = 'vacation' AND r.status = 'pending'
                  AND r.from_date BETWEEN make_date($1::int, 1, 1) AND make_date($1::int, 12, 31))::int AS pending
    FROM users u
    WHERE u.active = TRUE
  ),
  calc AS (
    SELECT *, LEAST(carry_in, used_by_deadline) AS carry_kept,
              regular + LEAST(carry_in, used_by_deadline) - used AS remaining
      FROM base
  )
  SELECT id, name, email, department,
         regular::float AS regular, carry_in::float AS "carryIn", carry_kept::float AS "carryKept",
         used::float AS used, remaining::float AS remaining,
         LEAST(GREATEST(remaining, 0), $2)::float AS "carryOut",
         pending
    FROM calc
`;

function checkYear(req, res) {
  const fromYear = parseInt(req.query.fromYear ?? req.body?.fromYear, 10);
  const thisYear = new Date().getFullYear();
  const first = P.POLICY.carryover.firstFromYear;
  if (!Number.isInteger(fromYear)) {
    res.status(400).json({ error: 'fromYear is required (for example 2026).' });
    return null;
  }
  if (fromYear < first) {
    res.status(400).json({ error: `Rollover starts with the end of ${first}.` });
    return null;
  }
  if (fromYear >= thisYear) {
    res.status(400).json({ error: `${fromYear} hasn't ended yet. The ${fromYear} → ${fromYear + 1} rollover can be run from January 1, ${fromYear + 1}.` });
    return null;
  }
  return fromYear;
}

const params = fromYear => [fromYear, P.POLICY.carryover.maxDays, P.POLICY.carryover.deadlineMonth, P.POLICY.carryover.deadlineDay];

// GET /api/rollover/preview?fromYear=2026 — what would roll over, without saving
router.get('/preview', requireRole('admin'), async (req, res, next) => {
  try {
    const fromYear = checkYear(req, res);
    if (fromYear === null) return;
    const r = await query(CALC + ' ORDER BY name', params(fromYear));
    res.json({ fromYear, toYear: fromYear + 1, deadline: P.carryoverDeadline(fromYear + 1), maxDays: P.POLICY.carryover.maxDays, rows: r.rows });
  } catch (err) { next(err); }
});

// POST /api/rollover  { fromYear: 2026 } — save the rolled-over days into fromYear + 1
router.post('/', requireRole('admin'), async (req, res, next) => {
  try {
    const fromYear = checkYear(req, res);
    if (fromYear === null) return;
    // One statement, so it either all saves or none of it does.
    const r = await query(
      `WITH preview AS (${CALC})
       INSERT INTO pto_balances (user_id, bucket, total_days, year)
       SELECT id, '${P.CARRYOVER_BUCKET}', "carryOut", $1::int + 1 FROM preview
       ON CONFLICT (user_id, bucket, year) DO UPDATE SET total_days = EXCLUDED.total_days
       RETURNING user_id`,
      params(fromYear)
    );
    res.json({ ok: true, fromYear, toYear: fromYear + 1, employees: r.rowCount });
  } catch (err) { next(err); }
});

module.exports = router;
