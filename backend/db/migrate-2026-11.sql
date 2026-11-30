-- Illuminate PTO: Nov 2026 update.  Safe to run more than once.
-- Run with:  node db/invoke-migration.js --file migrate-2026-11
-- (Runs as one transaction: if any statement fails, nothing is applied.)

-- 1. Schema ---------------------------------------------------------------
ALTER TABLE users        ADD COLUMN IF NOT EXISTS active        BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE users        ADD COLUMN IF NOT EXISTS end_date      DATE;
ALTER TABLE pto_requests ADD COLUMN IF NOT EXISTS half_day_note TEXT;
-- days must hold halves (0.5). schema.sql already uses DECIMAL(5,1); this makes sure the live table does too.
ALTER TABLE pto_requests ALTER COLUMN days TYPE DECIMAL(5,1);
ALTER TABLE bonus_days   ALTER COLUMN days TYPE DECIMAL(5,1);

-- 2. Janiel Rosario and Nathanael Otanez left: deactivate, keep all history ----
UPDATE users SET active = FALSE, end_date = DATE '2026-09-09' WHERE email = 'notanez@illuminate.net';
UPDATE users SET active = FALSE, end_date = DATE '2026-09-04' WHERE email = 'jrosario@illuminate.net';

-- 3. Carly now manages the PM team (matched by email, never by department) -----
UPDATE users
   SET manager_id = (SELECT id FROM users WHERE email = 'ccommiso@illuminate.net')
 WHERE email IN (
   'whwang@illuminate.net',        -- William Hwang
   'fshaikh@illuminate.net',       -- Farheen Shaikh
   'mbocanegra@illuminate.net',    -- Maria Bocanegra
   'dgoldsmith@illuminate.net',    -- Daniel Goldsmith
   'slooney@illuminate.net'        -- Sarah Looney
 );

-- 4. Jesse Tucker, started 2026-10-06 ---------------------------------------
-- PLACEHOLDERS to confirm: email, department 'Unassigned', rate 3.33. Manager: Carly.
SELECT setval('users_id_seq', (SELECT MAX(id) FROM users));

INSERT INTO users (name, email, role, department, hire_date, accrual_rate, manager_id, active)
SELECT 'Jesse Tucker', 'jtucker@illuminate.net', 'employee', 'Unassigned', DATE '2026-10-06', 3.33,
       (SELECT id FROM users WHERE email = 'ccommiso@illuminate.net'), TRUE
 WHERE NOT EXISTS (SELECT 1 FROM users WHERE email = 'jtucker@illuminate.net');

-- Vacation 0 for 2026 (accrual starts 2027-04-06). Sick 5 / personal 2 / float 1 are
-- on the books but the API blocks leave before 2027-01-04 (hire + 90 days).
INSERT INTO pto_balances (user_id, bucket, total_days, year)
SELECT u.id, b.bucket, b.days, 2026
  FROM users u
  CROSS JOIN (VALUES ('vacation', 0.0), ('sick', 5.0), ('personal', 2.0), ('floatHoliday', 1.0)) AS b(bucket, days)
 WHERE u.email = 'jtucker@illuminate.net'
ON CONFLICT (user_id, bucket, year) DO NOTHING;

-- 5. Juan Carlos Pinedo: fix record from seed.sql (hire date was NOW(), rate 3.33, vacation 10).
-- Confirmed: hire 2006-12-15, rate 5.00, 15 vacation days.
UPDATE users SET hire_date = '2006-12-15', accrual_rate = 5.00 WHERE email = 'jcpinedo@illuminate.net';
UPDATE pto_balances SET total_days = 15 WHERE bucket = 'vacation' AND year = 2026
  AND user_id = (SELECT id FROM users WHERE email = 'jcpinedo@illuminate.net');
