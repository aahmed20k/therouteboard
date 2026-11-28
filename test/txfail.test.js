// A database that goes away mid-transaction must not take the process with it.
//
// This is a regression test for a real crash. A pooled client loses the pool's
// own 'error' listener while it is checked out, so when the connection dies
// inside db.tx() the socket error arrives as an unhandled 'error' event and
// Node exits — taking down every other user's session with it. Every write
// that matters runs inside db.tx(), so this fired during exactly the moments
// that cost the most: logging a call, finishing an encounter, committing an
// import.
//
// The test kills the connection from the outside, the way a database restart
// or a Render maintenance window does, and asserts the process is still here
// afterwards. Needs a database; run from the project root.

require('dotenv').config();
const { execFileSync } = require('child_process');
const db = require('../src/db');

let pass = 0, fail = 0;
const ok = (m, extra = '') => (pass++, console.log(`ok    ${m.padEnd(56)} ${extra}`));
const bad = (m, extra = '') => (fail++, console.log(`FAIL  ${m.padEnd(56)} ${extra}`));
const yes = (m, cond, extra = '') => (cond ? ok(m, extra) : bad(m, extra));

const DB = process.env.TESTDB || 'routeboard';
const MARKER = 'tx_regression_marker';

// Kill whichever backend is running our sleep, from a separate connection.
function killSleeper() {
  try {
    execFileSync('psql', ['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres', '-d', DB, '-tAc',
      `select pg_terminate_backend(pid) from pg_stat_activity
       where query like '%${MARKER}%' and pid <> pg_backend_pid()`],
      { encoding: 'utf8' });
  } catch (e) { /* the backend may already be gone */ }
}

(async () => {
  // The plain query path has always handled this. Asserted so that a future
  // change to the pool cannot quietly break it either.
  let plainRejected = false;
  try {
    const p = db.query(`select pg_sleep(2) /* ${MARKER} */`);
    setTimeout(killSleeper, 300);
    await p;
  } catch (e) { plainRejected = true; }
  yes('a killed connection rejects a plain query', plainRejected);
  yes('and the pool heals itself', (await db.one('select 1 as ok')).ok === 1);

  // The one that used to crash.
  let txError = null;
  try {
    await db.tx(async (client) => {
      setTimeout(killSleeper, 300);
      await client.query(`select pg_sleep(2) /* ${MARKER} */`);
    });
  } catch (e) { txError = e; }

  yes('a killed connection rejects inside a transaction', !!txError,
    txError ? txError.message.split('\n')[0] : 'no error raised at all');

  // Reaching this line at all is the point of the test: before the fix the
  // process was already gone by here.
  ok('the process survived it');

  // The original failure must not be replaced by the rollback's own error.
  yes('and the error says what actually happened',
    !!txError && !/rollback/i.test(txError.message),
    txError ? txError.message.split('\n')[0] : '');

  // A poisoned client must not go back into the pool: if it did, the next
  // request to pick it up would fail with "current transaction is aborted".
  const after = await db.one('select 1 as ok');
  yes('the pool still works afterwards', after && after.ok === 1);
  const second = await db.tx(async (c) => (await c.query('select 2 as ok')).rows[0]);
  yes('and a new transaction works afterwards', second && second.ok === 2);

  await db.pool.end();
  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('harness error:', e.message);
  process.exit(1);
});
