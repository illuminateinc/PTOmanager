'use strict';
// Single source of truth for PTO rules on the server. The browser shows the
// same rules, but nothing the browser sends (especially `days`) is trusted.

const BUCKETS = ['vacation', 'sick', 'personal', 'floatHoliday'];

const POLICY = {
  otherEligibleDays: 90,          // sick / personal / floating holiday usable after hire + 90 days
  vacationAccrualStartMonths: 6,  // vacation accrual starts hire + 6 months
  defaultAllotment: { sick: 5, personal: 2, floatHoliday: 1 }, // reset to these each Jan 1
  // Vacation rollover: up to 5 unused days move to the next year and must be used
  // by March 31 of that year, or they are lost. Stored in pto_balances as bucket
  // 'vacationCarryover' under the year they are carried INTO.
  // firstFromYear: the first year-end this runs for (end of 2026 -> into 2027).
  carryover: { maxDays: 5, deadlineMonth: 3, deadlineDay: 31, firstFromYear: 2026 },
};

const CARRYOVER_BUCKET = 'vacationCarryover';
// Last day carried-over days can be used, e.g. 2027 -> '2027-03-31'
const carryoverDeadline = year =>
  `${year}-${String(POLICY.carryover.deadlineMonth).padStart(2, '0')}-${String(POLICY.carryover.deadlineDay).padStart(2, '0')}`;

class PolicyError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;

function parseISO(s) {
  if (typeof s !== 'string' || !ISO.test(s)) return null;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? dt : null;
}
const toISO = dt => dt.toISOString().slice(0, 10);
const isWeekday = dt => { const d = dt.getUTCDay(); return d !== 0 && d !== 6; };

function businessDays(from, to) {
  let n = 0;
  for (let c = new Date(from); c <= to; c = new Date(c.getTime() + 86400000)) if (isWeekday(c)) n++;
  return n;
}

function addDaysISO(iso, days) {
  const dt = parseISO(iso);
  return toISO(new Date(dt.getTime() + days * 86400000));
}

function addMonthsISO(iso, months) {
  const dt = parseISO(iso);
  const t = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + months, dt.getUTCDate()));
  // Jan 31 + 1 month would roll into March; clamp to the last day of the target month
  const target = (dt.getUTCMonth() + months) % 12;
  if (t.getUTCMonth() !== ((target % 12) + 12) % 12) t.setUTCDate(0);
  return toISO(t);
}

const otherEligibleDate  = hireISO => addDaysISO(hireISO, POLICY.otherEligibleDays);
const vacationStartDate  = hireISO => addMonthsISO(hireISO, POLICY.vacationAccrualStartMonths);

const prettyDate = iso => parseISO(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

/**
 * Work out the number of days for a request. Business days only (Mon-Fri),
 * half days are 0.5 each.
 *   single day : part = 'full' | 'am' | 'pm'  (am = morning off, pm = afternoon off)
 *   multi day  : halfFirst / halfLast booleans, each removes 0.5
 */
function computeDays({ from, to, part, halfFirst, halfLast }) {
  const f = parseISO(from), t = parseISO(to);
  if (!f || !t) throw new PolicyError('Dates must be valid (YYYY-MM-DD).');
  if (t < f) throw new PolicyError('End date is before the start date.');
  if (f.getUTCFullYear() !== t.getUTCFullYear()) {
    throw new PolicyError('A request cannot span two calendar years. Please submit one request for each year.');
  }

  if (from === to) {
    if (!isWeekday(f)) throw new PolicyError('That date is a weekend. PTO covers business days (Mon-Fri) only.');
    const p = part || 'full';
    if (!['full', 'am', 'pm'].includes(p)) throw new PolicyError('Day length must be full, am or pm.');
    if (p === 'full') return { days: 1, halfNote: null };
    return { days: 0.5, halfNote: p === 'am' ? 'Half day (morning off)' : 'Half day (afternoon off)' };
  }

  const base = businessDays(f, t);
  if (base === 0) throw new PolicyError('That range has no business days (Mon-Fri).');
  const notes = [];
  let days = base;
  if (halfFirst) {
    if (!isWeekday(f)) throw new PolicyError('The first day is a weekend, so it cannot be a half day.');
    days -= 0.5; notes.push('First day half');
  }
  if (halfLast) {
    if (!isWeekday(t)) throw new PolicyError('The last day is a weekend, so it cannot be a half day.');
    days -= 0.5; notes.push('Last day half');
  }
  if (days < 0.5) throw new PolicyError('That combination leaves less than half a day.');
  return { days, halfNote: notes.length ? notes.join(', ') : null };
}

const BUCKET_LABEL = { vacation: 'Vacation', sick: 'Sick', personal: 'Personal', floatHoliday: 'Floating holiday' };

module.exports = {
  BUCKETS, BUCKET_LABEL, POLICY, PolicyError, CARRYOVER_BUCKET, carryoverDeadline,
  parseISO, toISO, isWeekday, businessDays, computeDays,
  addDaysISO, addMonthsISO, otherEligibleDate, vacationStartDate, prettyDate,
};
