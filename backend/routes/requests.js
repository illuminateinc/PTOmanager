const { Router } = require('express');
const { query } = require('../db/pool');
const { requireRole } = require('../middleware/rbac');
const { canActOn } = require('../middleware/currentUser');
const P = require('../lib/policy');
const pdfStore = require('../lib/pdfStore');

const router = Router();

const REQUEST_SELECT = `
  SELECT
    r.id,
    r.user_id            AS "employeeId",
    u.name               AS "employeeName",
    u.active             AS "employeeActive",
    r.bucket,
    TO_CHAR(r.from_date, 'YYYY-MM-DD') AS "from",
    TO_CHAR(r.to_date,   'YYYY-MM-DD') AS "to",
    r.days::float        AS days,
    r.half_day_note      AS "halfDayNote",
    r.status,
    COALESCE(r.note, '') AS note,
    r.source,
    (r.pdf_key IS NOT NULL) AS "hasPdf",
    r.approved_by        AS "approvedBy",
    r.created_at         AS "createdAt"
  FROM pto_requests r
  JOIN users u ON r.user_id = u.id
`;

const num = n => (Number.isInteger(n) ? String(n) : n.toFixed(1));

// Days already used or waiting for approval for one person / bucket / year
async function heldDays(userId, bucket, year, excludeRequestId = null) {
  const r = await query(
    `SELECT COALESCE(SUM(days), 0)::float AS held
       FROM pto_requests
      WHERE user_id = $1 AND bucket = $2
        AND status IN ('approved', 'pending')
        AND EXTRACT(YEAR FROM from_date) = $3
        AND ($4::int IS NULL OR id <> $4)`,
    [userId, bucket, year, excludeRequestId]
  );
  return r.rows[0].held;
}

// Balance for a year. Sick / personal / floating holiday reset to their standard
// amounts every January 1, so a year with no row yet falls back to the default.
async function bucketTotal(userId, bucket, year) {
  const r = await query(
    `SELECT total_days::float AS total FROM pto_balances WHERE user_id=$1 AND bucket=$2 AND year=$3`,
    [userId, bucket, year]
  );
  if (r.rows.length) return r.rows[0].total;
  return P.POLICY.defaultAllotment[bucket] ?? 0;
}

// Rolled-over vacation days that count toward a request starting on `fromISO`.
//   leave on/before March 31 : all of the rolled-over days
//   leave after March 31     : only what was used (approved or pending) by March 31
async function carryoverAvailable(userId, year, fromISO) {
  const carry = await bucketTotal(userId, P.CARRYOVER_BUCKET, year);
  if (!carry) return 0;
  const deadline = P.carryoverDeadline(year);
  if (fromISO <= deadline) return carry;
  const r = await query(
    `SELECT COALESCE(SUM(days), 0)::float AS used
       FROM pto_requests
      WHERE user_id = $1 AND bucket = 'vacation'
        AND status IN ('approved', 'pending')
        AND from_date BETWEEN make_date($2::int, 1, 1) AND $3::date`,
    [userId, year, deadline]
  );
  return Math.min(carry, r.rows[0].used);
}

// Policy checks shared by new and edited requests. excludeId leaves the request
// being edited out of the totals, so its old dates don't count against its new ones.
//   -> { error } to refuse, or { warning } (vacation may go below zero, flagged)
async function policyCheck(emp, bucket, from, days, excludeId = null) {
  const year = parseInt(from.slice(0, 4));
  const label = P.BUCKET_LABEL[bucket];
  if (bucket !== 'vacation') {
    // Eligible only after hire + 90 days. Compared with the date of the leave, not today.
    if (emp.hire) {
      const ok = P.otherEligibleDate(emp.hire);
      if (from < ok) return { error: `${emp.name} can't use ${label.toLowerCase()} days until ${P.prettyDate(ok)} (90 days after the start date).` };
    }
    // Can't go negative
    const total = await bucketTotal(emp.id, bucket, year);
    const held  = await heldDays(emp.id, bucket, year, excludeId);
    if (held + days > total) {
      const left = Math.max(0, total - held);
      return { error: `Not enough ${label.toLowerCase()} days for ${year}: ${num(left)} left (${num(held)} of ${num(total)} used or pending), and this request is ${num(days)}.` };
    }
    return {};
  }
  // Vacation may go negative (borrowing). Allowed, but flagged for the approver.
  // Rolled-over days count only for leave taken by March 31; after that, only
  // the part already used by March 31 counts (the rest is forfeited).
  const regular = await bucketTotal(emp.id, 'vacation', year);
  const carry   = await carryoverAvailable(emp.id, year, from);
  const total   = regular + carry;
  const held    = await heldDays(emp.id, 'vacation', year, excludeId);
  if (held + days > total) return { warning: `This vacation request takes ${emp.name} ${num(held + days - total)} day(s) below zero for ${year}.` };
  return {};
}

// GET /api/requests
router.get('/', async (req, res, next) => {
  try {
    const params = [];
    const where = [];

    if (req.user.role === 'admin') {
      if (req.query.includeFormer !== 'true') where.push('u.active = TRUE');
    } else {
      if (!req.me) return res.json([]);
      params.push(req.me.id);
      where.push(req.user.role === 'manager' ? `(u.id = $1 OR u.manager_id = $1)` : `u.id = $1`);
      where.push('u.active = TRUE');
    }

    const sql = REQUEST_SELECT + (where.length ? ` WHERE ${where.join(' AND ')}` : '') + ` ORDER BY r.from_date DESC, r.id DESC`;
    const result = await query(sql, params);
    res.json(result.rows);
  } catch (err) { next(err); }
});

// POST /api/requests
// Body: { userId, bucket, from, to, part?, halfFirst?, halfLast?, note?, source?, pdfBase64? }
// `days` from the client is ignored; the server works it out.
// pdfBase64: the signed request form, kept so it can be opened later.
router.post('/', async (req, res, next) => {
  try {
    const { userId, bucket, from, to, part, halfFirst, halfLast, note, source, pdfBase64 } = req.body;
    if (pdfBase64) pdfStore.decode(pdfBase64); // reject a bad file before anything is saved

    const target = await query(
      `SELECT id, name, active, manager_id, TO_CHAR(hire_date,'YYYY-MM-DD') AS hire FROM users WHERE id = $1`,
      [parseInt(userId)]
    );
    if (!target.rows.length) return res.status(404).json({ error: 'Employee not found' });
    const emp = target.rows[0];

    if (!canActOn(req, emp)) {
      return res.status(403).json({ error: req.user.role === 'employee'
        ? 'Can only submit requests for yourself'
        : 'You can only submit requests for yourself and your direct reports' });
    }
    if (!emp.active) return res.status(400).json({ error: `${emp.name} is no longer an active employee.` });
    if (!P.BUCKETS.includes(bucket)) return res.status(400).json({ error: 'Unknown leave type' });

    const { days, halfNote } = P.computeDays({ from, to, part, halfFirst: !!halfFirst, halfLast: !!halfLast });
    const check = await policyCheck(emp, bucket, from, days);
    if (check.error) return res.status(400).json({ error: check.error });
    const warning = check.warning || null;

    const pdfKey = pdfBase64 ? await pdfStore.save(emp.id, pdfBase64) : null;

    const result = await query(
      `INSERT INTO pto_requests (user_id, bucket, from_date, to_date, days, half_day_note, note, source, pdf_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING id`,
      [emp.id, bucket, from, to, days, halfNote, note || '', source === 'pdf' ? 'pdf' : 'manual', pdfKey]
    );
    const full = await query(REQUEST_SELECT + ` WHERE r.id = $1`, [result.rows[0].id]);
    res.status(201).json({ ...full.rows[0], warning });
  } catch (err) {
    if (err instanceof P.PolicyError || err instanceof pdfStore.PdfError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// The request plus its owner, for the PDF routes
async function loadWithOwner(id) {
  const r = await query(
    `SELECT r.id, r.user_id, TO_CHAR(r.from_date,'YYYY-MM-DD') AS day, r.pdf_key, u.name, u.manager_id
       FROM pto_requests r JOIN users u ON u.id = r.user_id WHERE r.id = $1`,
    [parseInt(id)]
  );
  return r.rows[0] || null;
}

// GET /api/requests/:id/pdf  -> { url }  (a link that works for 5 minutes)
// Anyone who can see the request: the employee, their manager, admins.
router.get('/:id/pdf', async (req, res, next) => {
  try {
    const row = await loadWithOwner(req.params.id);
    if (!row || !canActOn(req, { id: row.user_id, manager_id: row.manager_id })) {
      return res.status(404).json({ error: 'Request not found' });
    }
    if (!row.pdf_key) return res.status(404).json({ error: 'No PDF is attached to this request.' });
    const url = await pdfStore.link(row.pdf_key, `${row.name} PTO ${row.day}.pdf`);
    res.json({ url });
  } catch (err) {
    if (err instanceof pdfStore.PdfError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// PUT /api/requests/:id/pdf  Body: { pdfBase64 }
// Attach the signed form to an existing request (manager for their reports, admin for anyone).
// Replacing a PDF that is already there is admin only; the old file is kept in storage.
router.put('/:id/pdf', requireRole('manager', 'admin'), async (req, res, next) => {
  try {
    const row = await loadWithOwner(req.params.id);
    if (!row || !canActOn(req, { id: row.user_id, manager_id: row.manager_id })) {
      return res.status(404).json({ error: 'Request not found' });
    }
    if (row.pdf_key && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'This request already has a PDF. Only an admin can replace it.' });
    }
    const key = await pdfStore.save(row.user_id, req.body?.pdfBase64);
    await query(`UPDATE pto_requests SET pdf_key = $1, updated_at = NOW() WHERE id = $2`, [key, row.id]);
    const full = await query(REQUEST_SELECT + ` WHERE r.id = $1`, [row.id]);
    res.json(full.rows[0]);
  } catch (err) {
    if (err instanceof pdfStore.PdfError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// Load the request plus the owner, and check the signed-in person may decide on it
async function loadForDecision(req, res) {
  const r = await query(
    `SELECT r.id, r.user_id, u.manager_id, u.active
       FROM pto_requests r JOIN users u ON u.id = r.user_id WHERE r.id = $1`,
    [req.params.id]
  );
  if (!r.rows.length) { res.status(404).json({ error: 'Request not found' }); return null; }
  const row = r.rows[0];
  if (!canActOn(req, { id: row.user_id, manager_id: row.manager_id })) {
    res.status(403).json({ error: 'You can only decide requests for your direct reports' });
    return null;
  }
  return row;
}

// PUT /api/requests/:id/approve  (manager/admin)
router.put('/:id/approve', requireRole('manager', 'admin'), async (req, res, next) => {
  try {
    const row = await loadForDecision(req, res);
    if (!row) return;
    if (req.me && row.user_id === req.me.id) {
      return res.status(403).json({ error: "You can't approve your own request. Another admin or your manager needs to approve it." });
    }
    await query(
      `UPDATE pto_requests SET status='approved', approved_by=$1, updated_at=NOW() WHERE id=$2`,
      [req.me?.id || null, req.params.id]
    );
    const full = await query(REQUEST_SELECT + ` WHERE r.id = $1`, [req.params.id]);
    res.json(full.rows[0]);
  } catch (err) { next(err); }
});

// PUT /api/requests/:id/deny  (manager/admin)
router.put('/:id/deny', requireRole('manager', 'admin'), async (req, res, next) => {
  try {
    const row = await loadForDecision(req, res);
    if (!row) return;
    await query(
      `UPDATE pto_requests SET status='denied', approved_by=$1, updated_at=NOW() WHERE id=$2`,
      [req.me?.id || null, req.params.id]
    );
    const full = await query(REQUEST_SELECT + ` WHERE r.id = $1`, [req.params.id]);
    res.json(full.rows[0]);
  } catch (err) { next(err); }
});

// PUT /api/requests/:id  Body: { from, to, part?, halfFirst?, halfLast? }
// Change the dates of a request, e.g. when someone takes back part of their PTO.
// Manager for their direct reports, admin for anyone. The status stays as it was,
// the days are recounted, and freed days go straight back into the balance.
// On your own request you can only shorten it (anything longer needs approval).
// The old dates are kept in the note so there's a record of the change.
router.put('/:id', requireRole('manager', 'admin'), async (req, res, next) => {
  try {
    const r = await query(
      `SELECT r.id, r.user_id, r.bucket, r.status, r.days::float AS days, COALESCE(r.note,'') AS note,
              TO_CHAR(r.from_date,'YYYY-MM-DD') AS "from", TO_CHAR(r.to_date,'YYYY-MM-DD') AS "to",
              u.name, u.active, u.manager_id, TO_CHAR(u.hire_date,'YYYY-MM-DD') AS hire
         FROM pto_requests r JOIN users u ON u.id = r.user_id WHERE r.id = $1`,
      [parseInt(req.params.id)]
    );
    const row = r.rows[0];
    if (!row || !canActOn(req, { id: row.user_id, manager_id: row.manager_id })) {
      return res.status(404).json({ error: 'Request not found' });
    }
    if (row.status === 'denied') return res.status(400).json({ error: 'This request was denied, so there is nothing to change.' });

    const { from, to, part, halfFirst, halfLast } = req.body || {};
    const iso = /^\d{4}-\d{2}-\d{2}$/;
    if (!iso.test(from || '') || !iso.test(to || '')) return res.status(400).json({ error: 'Choose a start and end date.' });
    if (to < from) return res.status(400).json({ error: 'The end date is before the start date.' });

    const { days, halfNote } = P.computeDays({ from, to, part, halfFirst: !!halfFirst, halfLast: !!halfLast });

    const own = req.me && row.user_id === req.me.id;
    if (own && (from < row.from || to > row.to || days > row.days)) {
      return res.status(403).json({ error: "You can only shorten your own request. To add days, ask another admin or your manager to change it." });
    }

    const check = await policyCheck({ id: row.user_id, name: row.name, hire: row.hire }, row.bucket, from, days, row.id);
    if (check.error) return res.status(400).json({ error: check.error });

    const range = (a, b) => (a === b ? P.prettyDate(a) : `${P.prettyDate(a)} – ${P.prettyDate(b)}`);
    const by = req.me?.name ? ` by ${req.me.name}` : '';
    const stamp = `Changed ${P.prettyDate(new Date().toISOString().slice(0, 10))}${by}: was ${range(row.from, row.to)}, ${num(row.days)} day${row.days === 1 ? '' : 's'}.`;
    const note = row.note ? `${row.note} · ${stamp}` : stamp;

    await query(
      `UPDATE pto_requests SET from_date=$1, to_date=$2, days=$3, half_day_note=$4, note=$5, updated_at=NOW() WHERE id=$6`,
      [from, to, days, halfNote, note, row.id]
    );
    const full = await query(REQUEST_SELECT + ` WHERE r.id = $1`, [row.id]);
    res.json({ ...full.rows[0], warning: check.warning || null });
  } catch (err) {
    if (err instanceof P.PolicyError) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// DELETE /api/requests/:id  (admin only). The days go back into the balance.
// A saved PDF stays in storage (the bucket keeps every file).
router.delete('/:id', requireRole('admin'), async (req, res, next) => {
  try {
    const r = await query(`DELETE FROM pto_requests WHERE id=$1 RETURNING id`, [parseInt(req.params.id)]);
    if (!r.rows.length) return res.status(404).json({ error: 'Request not found' });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

module.exports = router;
