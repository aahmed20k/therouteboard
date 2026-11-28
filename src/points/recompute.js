#!/usr/bin/env node
// Rebuild the automatic ledger entries from what is already in the database.
//
//   node src/points/recompute.js [--from YYYY-MM-DD] [--quiet]
//
// Run it once when the feature is first switched on, so the first week is not
// everybody sitting on zero while three months of real work goes uncounted.
// Run it again any time you like: it is idempotent, by construction rather
// than by checking. The unique index on pts_ledger means the same rule, for
// the same person, off the same source row, is one entry no matter how many
// times this is called.
//
// Two things it will never touch:
//
//   * Manual adjustments. They have no source row to replay from and they
//     were somebody's deliberate decision. A rebuild that quietly dropped a
//     manager's correction would be worse than no rebuild.
//   * Anything already reversed. A credit taken back stays taken back; the
//     reversal row holds the slot in the unique index, so a replay cannot
//     resurrect it.
//
// It deliberately replays through the same listener functions the live app
// uses rather than reimplementing the rules. Two code paths that are supposed
// to agree about money will not stay in agreement.

require('dotenv').config();
const db = require('../db');
const { words: W } = require('../terms');
const { closeIfDone } = require('../planned');
const listeners = require('./listeners');
const store = require('./store');

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : null;
}

const quiet = process.argv.includes('--quiet');
const say = (...a) => { if (!quiet) console.log(...a); };

async function run() {
  const from = arg('--from') || '1900-01-01';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) {
    console.error('--from wants a date as YYYY-MM-DD.');
    process.exit(1);
  }
  await store.seed();
  const before = await db.one('SELECT count(*)::int AS n FROM pts_ledger');
  say(`replaying from ${from}…`);

  // Visits. Ordered oldest first so the per-practice cooldown on
  // decision_maker_met lands on the first visit that earned it, not whichever
  // one the database happened to return first.
  const visits = await db.many(
    `SELECT id, user_id, site_id, stop_id, plan_id, checked_in_at, started_at,
            ended_at, duration_seconds, meters_from_site, outcome, debrief,
            contact_name, contact_role,
            -- The 2.0 answer, which decides the decision-maker award where it
            -- exists. Left out, a replay reads the free-text role instead and
            -- reaches a different answer from the live run — on the same
            -- visit, with nothing on screen to say which one is showing.
            met_who
       FROM visits
      WHERE status = 'complete' AND checked_in_at >= $1::date
      ORDER BY checked_in_at`,
    [from],
  );
  for (const v of visits) {
    await listeners.onVisit({ ...v, visit_id: v.id, arrived_at: v.checked_in_at });
  }
  say(`  visits        ${visits.length}`);

  // Routes that were finished. closeIfDone is core's own definition of
  // finished, so this cannot drift from what the live emit does.
  const plans = await db.many(
    `SELECT id FROM day_plans WHERE plan_date >= $1::date AND plan_date <= CURRENT_DATE
      ORDER BY plan_date`,
    [from],
  );
  let closed = 0;
  for (const p of plans) {
    const done = await closeIfDone(db, p.id);
    if (done) { await listeners.onPlanClosed(done); closed += 1; }
  }
  say(`  routes        ${closed} of ${plans.length} finished`);

  const contacts = await db.many(
    `SELECT id, site_id, created_by, role, phone, email, notes
       FROM site_contacts WHERE created_at >= $1::date ORDER BY created_at`,
    [from],
  );
  for (const c of contacts) {
    await listeners.onContact({
      contact_id: c.id,
      site_id: c.site_id,
      user_id: c.created_by,
      role: c.role,
      filled: ['role', 'phone', 'email', 'notes'].filter((k) => c[k]),
    });
  }
  say(`  contacts      ${contacts.length}`);

  const booked = await db.many(
    `SELECT id, site_id, user_id, appointment_at FROM calls
      WHERE appointment_at IS NOT NULL AND called_at >= $1::date ORDER BY called_at`,
    [from],
  );
  for (const b of booked) {
    await listeners.onAppointment({
      call_id: b.id, site_id: b.site_id, user_id: b.user_id,
      appointment_at: b.appointment_at, kind: null,
    });
  }
  say(`  appointments  ${booked.length}`);

  // Referrals last, because crediting one asks whether the visit behind it
  // was verified, and that answer comes from the same rules the visit pass
  // has just used.
  const refs = await db.many(
    `SELECT id, site_id, received_date::text AS received_date, status
       FROM referrals WHERE received_date >= $1::date ORDER BY received_date, id`,
    [from],
  );
  for (const r of refs) {
    await listeners.onReferral({
      referral_id: r.id, site_id: r.site_id,
      received_date: r.received_date, status: r.status, touch: null,
    });
    if (r.status === 'started') {
      await listeners.onReferralUpdated({
        referral_id: r.id, site_id: r.site_id, status: 'started', was: 'accepted',
      });
    }
  }
  say(`  ${W().referrals}     ${refs.length}`);

  const after = await db.one('SELECT count(*)::int AS n FROM pts_ledger');
  const credited = await db.one(
    `SELECT count(*) FILTER (WHERE user_id IS NOT NULL)::int AS yes,
            count(*) FILTER (WHERE user_id IS NULL)::int     AS no
       FROM pts_referral_credit`,
  );
  say(`\nledger rows   ${before.n} → ${after.n} (+${after.n - before.n})`);
  say(`${W().referrals}     ${credited.yes} credited, ${credited.no} with nobody to credit`);
  return after.n - before.n;
}

if (require.main === module) {
  run()
    .then(() => db.pool.end())
    .catch((e) => {
      console.error(e.message);
      process.exitCode = 1;
      return db.pool.end();
    });
}

module.exports = { run };
