// Give the caller a list to work.
//
// A caller's queue is the practices assigned to them, not the whole territory,
// so a suite that signs in as the caller and waits for the dialer has to put
// something on their list first or it waits forever. Several suites need that
// and none of them is about assignment, so it lives here rather than being
// copied into each one.
//
// Backdated a year on purpose. A fresh assignment deliberately overrides the
// call cooldown, the no-answer limit and "nothing left to ask" — that is what
// "ring this one" means — and a suite testing any of those rules would find
// them lifted. An assignment older than the last call is just a list.

const { execFileSync } = require('child_process');

const DB = process.env.TESTDB || 'routeboard';
const PSQL = ['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres', '-d', DB, '-tAc'];

const psql = (sql) => execFileSync('psql', [...PSQL, sql], { encoding: 'utf8' }).trim();

/**
 * Assign the busiest few callable practices to the caller.
 *
 * @param n how many
 * @param email the caller's account
 * @returns how many are now on their list
 */
function assignToCaller(n = 25, email = 'caller@example.test') {
  psql(`UPDATE sites SET
          assigned_to = (SELECT id FROM users WHERE email = '${email}'),
          assigned_by = (SELECT id FROM users WHERE role = 'manager' ORDER BY id LIMIT 1),
          assigned_at = now() - interval '365 days',
          assign_note = NULL, assign_due = NULL
        WHERE id IN (
          SELECT id FROM sites
           WHERE active AND NOT do_not_call AND phone IS NOT NULL
             AND visit_policy <> 'no_reps'
           ORDER BY n_ig DESC, id
           LIMIT ${Math.max(1, Number(n) || 25)})`);
  return Number(psql(
    `SELECT count(*) FROM sites WHERE assigned_to = (SELECT id FROM users WHERE email = '${email}')`
  ));
}

module.exports = { assignToCaller };
