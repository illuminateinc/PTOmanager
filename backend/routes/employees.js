const { Router } = require('express');
const { query } = require('../db/pool');
const { requireRole } = require('../middleware/rbac');
const { canActOn } = require('../middleware/currentUser');
const { otherEligibleDate, vacationStartDate, parseISO, POLICY } = require('../lib/policy');

const router = Router();

const CURRENT_YEAR = () => new Date().getFullYear();

// Build the SELECT that returns the nested balance shape the frontend expects
const EMPLOYEE_SELECT = `
  SELECT
    u.id,
    u.name,
    u.email,
    u.role,
    u.department,
    TO_CHAR(u.hire_date, 'YYYY-MM-DD')   AS "startDate",
    u.accrual_rate::float                 AS "accrualRate",
    u.manager_id                          AS "managerId",
    u.cognito_sub                         AS "cognitoSub",
    u.active                              AS active,
    TO_CHAR(u.end_date, 'YYYY-MM-DD')     AS "endDate",
    json_build_object(
      'total', COALESCE((SELECT total_days::float FROM pto_balances WHERE user_id = u.id AND bucket = 'vacation'     AND year = $1), 0)
    ) AS vacation,
    json_build_object(
      'total', COALESCE((SELECT total_days::float FROM pto_balances WHERE user_id = u.id AND bucket = 'sick'         AND year = $1), 0)
    ) AS sick,
    json_build_object(
      'total', COALESCE((SELECT total_days::float FROM pto_balances WHERE user_id = u.id AND bucket = 'personal'     AND year = $1), 0)
    ) AS personal,
    json_build_object(
      'total', COALESCE((SELECT total_days::float FROM pto_balances WHERE user_id = u.id AND bucket = 'floatHoliday' AND year = $1), 0)
    ) AS "floatHoliday",
    -- Vacation days rolled over from last year (usable until March 31 of this year)
    json_build_object(
      'total', COALESCE((SELECT total_days::float FROM pto_balances WHERE user_id = u.id AND bucket = 'vacationCarryover' AND year = $1), 0),
      'deadline', TO_CHAR(make_date($1::int, ${POLICY.carryover.deadlineMonth}, ${POLICY.carryover.deadlineDay}), 'YYYY-MM-DD')
    ) AS carryover
  FROM users u
`;

// Adds the computed eligibility dates so the UI never has to do date math
function withDates(row) {
  if (row && row.startDate) {
    row.otherEligibleDate = otherEligibleDate(row.startDate);
    row.vacationStartDate = vacationStartDate(row.startDate);
  }
  return row;
}

// GET /api/employees
//   admin   : all active people (add ?includeFormer=true to include people who left)
//   manager : themselves + people whose manager_id is them (active only)
//   employee: themselves
router.get('/', async (req, res, next) => {
  try {
    const year = CURRENT_YEAR();
    const params = [year];
    const where = [];

    if (req.user.role === 'admin') {
      if (req.query.includeFormer !== 'true') where.push('u.active = TRUE');
    } else {
      if (!req.me) return res.json([]);
      params.push(req.me.id);
      where.push(req.user.role === 'manager'
        ? `(u.id = $2 OR u.manager_id = $2)`
        : `u.id = $2`);
      where.push('u.active = TRUE');
    }

    const sql = EMPLOYEE_SELECT + (where.length ? ` WHERE ${where.join(' AND ')}` : '') + ` ORDER BY u.name`;
    const result = await query(sql, params);
    res.json(result.rows.map(withDates));
  } catch (err) { next(err); }
});

// GET /api/employees/:id
router.get('/:id', async (req, res, next) => {
  try {
    const year = CURRENT_YEAR();
    const result = await query(EMPLOYEE_SELECT + ` WHERE u.id = $2`, [year, req.params.id]);
    if (!result.rows.length) return res.status(404).json({ error: 'Not found' });
    const row = result.rows[0];
    if (!canActOn(req, { id: row.id, manager_id: row.managerId })) return res.status(403).json({ error: 'Insufficient permissions' });
    res.json(withDates(row));
  } catch (err) { next(err); }
});

// POST /api/employees  (admin only)
router.post('/', requireRole('admin'), async (req, res, next) => {
  try {
    const { name, email, role, department, startDate, accrualRate, managerId, vacation, sick, personal, floatHoliday } = req.body;
    const year = CURRENT_YEAR();

    const inserted = await query(
      `INSERT INTO users (name, email, role, department, hire_date, accrual_rate, manager_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [name, email, role?.toLowerCase() || 'employee', department, startDate || null, accrualRate || 3.33, managerId || null]
    );
    const userId = inserted.rows[0].id;

    const balances = [
      ['vacation',     vacation?.total     ?? 0],
      ['sick',         sick?.total         ?? 5],
      ['personal',     personal?.total     ?? 2],
      ['floatHoliday', floatHoliday?.total ?? 1],
    ];
    for (const [bucket, total] of balances) {
      await query(
        `INSERT INTO pto_balances (user_id, bucket, total_days, year) VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, bucket, year) DO UPDATE SET total_days = $3`,
        [userId, bucket, total, year]
      );
    }

    const result = await query(EMPLOYEE_SELECT + ` WHERE u.id = $2`, [year, userId]);
    res.status(201).json(withDates(result.rows[0]));
  } catch (err) { next(err); }
});

// PUT /api/employees/:id  (admin only)
router.put('/:id', requireRole('admin'), async (req, res, next) => {
  try {
    const { name, email, role, department, startDate, accrualRate, managerId } = req.body;
    await query(
      `UPDATE users SET name=$1, email=$2, role=$3, department=$4, hire_date=$5, accrual_rate=$6, manager_id=$7
       WHERE id=$8`,
      [name, email, role?.toLowerCase(), department, startDate || null, accrualRate, managerId || null, req.params.id]
    );
    const year = CURRENT_YEAR();
    const result = await query(EMPLOYEE_SELECT + ` WHERE u.id = $2`, [year, req.params.id]);
    res.json(withDates(result.rows[0]));
  } catch (err) { next(err); }
});

// PATCH /api/employees/:id/status  (admin only) — terminate someone (moves them to the
// Terminated list) or reactivate them. Never deletes: all of their requests and
// balances stay for reporting.  Body: { active: boolean, endDate?: 'YYYY-MM-DD' }
router.patch('/:id/status', requireRole('admin'), async (req, res, next) => {
  try {
    const { active, endDate } = req.body;
    if (typeof active !== 'boolean') return res.status(400).json({ error: 'active (true/false) is required' });
    if (req.me && String(req.me.id) === String(req.params.id) && active === false) {
      return res.status(400).json({ error: "You can't terminate your own account." });
    }
    if (!active && endDate && !parseISO(endDate)) {
      return res.status(400).json({ error: 'Termination date must be a valid date (YYYY-MM-DD).' });
    }
    await query(
      `UPDATE users SET active = $1, end_date = $2 WHERE id = $3`,
      [active, active ? null : (endDate || new Date().toISOString().slice(0, 10)), req.params.id]
    );
    const result = await query(EMPLOYEE_SELECT + ` WHERE u.id = $2`, [CURRENT_YEAR(), req.params.id]);
    if (!result.rows.length) return res.status(404).json({ error: 'Not found' });
    res.json(withDates(result.rows[0]));
  } catch (err) { next(err); }
});

// PATCH /api/employees/:id/cognito — link a Cognito sub to a users row (admin only).
// Previously any signed-in user could re-point any row at their own login.
router.patch('/:id/cognito', requireRole('admin'), async (req, res, next) => {
  try {
    const { cognitoSub } = req.body;
    if (!cognitoSub) return res.status(400).json({ error: 'cognitoSub is required' });
    await query(`UPDATE users SET cognito_sub = $1 WHERE id = $2`, [cognitoSub, req.params.id]);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

module.exports = router;
