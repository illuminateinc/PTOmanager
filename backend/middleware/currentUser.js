'use strict';
const { query } = require('../db/pool');

// Looks up the signed-in person's row in `users` and blocks former employees,
// even if their Cognito token is still valid. Runs after authenticate.
async function loadCurrentUser(req, res, next) {
  try {
    const key = req.user.cognitoSub || req.user.email;
    const r = await query(
      `SELECT id, name, email, role, manager_id, active
         FROM users WHERE cognito_sub = $1 OR email = $1 LIMIT 1`,
      [key]
    );
    req.me = r.rows[0] || null;
    if (req.me && req.me.active === false) {
      return res.status(403).json({ error: 'This account is no longer active.' });
    }
    next();
  } catch (err) { next(err); }
}

// Can the signed-in user act on (view / approve for) this target user row?
//   admin   : everyone
//   manager : themselves and people whose manager_id is them  (never by department)
//   other   : themselves
function canActOn(req, target) {
  if (req.user.role === 'admin') return true;
  if (!req.me || !target) return false;
  if (target.id === req.me.id) return true;
  return req.user.role === 'manager' && target.manager_id === req.me.id;
}

module.exports = { loadCurrentUser, canActOn };
