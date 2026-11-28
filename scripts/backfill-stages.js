#!/usr/bin/env node
// Work out where every practice already is.
//
// The stage column ships at 0 for everybody. That is honest but useless: a
// practice we have visited four times and that has sent two referrals is not
// "Unknown", and a dashboard that says it is on day one will be dismissed as
// broken before anybody reads it twice.
//
// So this reads what is already in the database — debriefs, the four
// questions, referrals — and sets each practice to the stage that evidence
// already supports. It decides nothing of its own: the stage comes from
// stages.earnedStage(), the same function the live path and the browser use,
// which is the only reason the result can be trusted.
//
// The date matters as much as the stage. stage_since is set to the date of
// the evidence, not the date this ran. Set to the run date, every practice
// would start its stall clock at the same instant and the feature's first
// act would be to flag the entire list two cadences later, on the same
// morning. Set to the evidence, the stall list is right immediately.
//
// Usage:
//   node scripts/backfill-stages.js            print the counts, change nothing
//   node scripts/backfill-stages.js --apply    do it, in one transaction
//
// Safe to run twice: a practice already at or above the stage its evidence
// supports is left alone, so a second run is a no-op. It never lowers a
// stage — a manager override is evidence of its own kind and this must not
// undo one.

require('dotenv').config();
const db = require('../src/db');
const stages = require('../src/stages');

const APPLY = process.argv.includes('--apply');

// One pass over everything. Deliberately the same shape as the FACTS query in
// src/stagestore.js: if the two ever disagree, the backfill writes a stage the
// live path would not have, and nobody finds out until a practice moves for
// no reason.
const EVIDENCE = `
  SELECT s.id, s.name, s.city, s.stage, s.created_at,
         s.qual_in_house, s.qual_chair_wait, s.qual_sends_to, s.qual_forced_out,
         s.qual_at, s.intel_verified_at, s.referral_contact,

         (COALESCE(btrim(s.referral_contact), '') <> ''
          OR EXISTS (SELECT 1 FROM visits v
                      WHERE v.site_id = s.id AND v.status = 'complete'
                        AND v.met_who IN ('prescriber','coordinator','office_manager')
                        AND COALESCE(btrim(v.met_name), '') <> '')
         ) AS has_named_contact,

         EXISTS (SELECT 1 FROM visits v
                  WHERE v.site_id = s.id AND v.status = 'complete'
                    AND v.visit_type IN ('booked_meeting','lunch')) AS has_held_meeting,

         (SELECT count(*) FROM referrals r WHERE r.site_id = s.id) AS referrals_total,
         (SELECT count(*) FROM referrals r
           WHERE r.site_id = s.id
             AND r.received_date >= (CURRENT_DATE - $1::int)) AS referrals_in_window,

         -- When each kind of evidence first appeared, for stage_since.
         (SELECT min(v.checked_in_at) FROM visits v
           WHERE v.site_id = s.id AND v.status = 'complete'
             AND v.met_who IN ('prescriber','coordinator','office_manager')
             AND COALESCE(btrim(v.met_name), '') <> '') AS first_named_at,
         (SELECT min(v.checked_in_at) FROM visits v
           WHERE v.site_id = s.id AND v.status = 'complete'
             AND v.visit_type IN ('booked_meeting','lunch')) AS first_meeting_at,
         (SELECT min(r.received_date) FROM referrals r WHERE r.site_id = s.id)
           AS first_referral_on,
         (SELECT max(r.received_date) FROM referrals r WHERE r.site_id = s.id)
           AS last_referral_on
    FROM sites s
   WHERE s.active
   ORDER BY s.id`;

/**
 * When the practice reached the stage the evidence gives it.
 *
 * Falls back down the chain rather than to now(): a practice qualified by a
 * caller who left no qual_at still has an intel_verified_at, and a date that
 * is roughly right beats a date that is certainly wrong.
 */
function since(row, stage) {
  const d = (v) => (v ? new Date(v) : null);
  switch (stage) {
    case stages.REPEAT_REFERRER:
      return d(row.last_referral_on) || d(row.first_referral_on) || d(row.created_at);
    case stages.FIRST_REFERRAL:
      return d(row.first_referral_on) || d(row.created_at);
    case stages.ENGAGED:
      return d(row.first_meeting_at) || d(row.created_at);
    case stages.QUALIFIED:
      return d(row.qual_at) || d(row.intel_verified_at) || d(row.created_at);
    case stages.CONTACT_NAMED:
      return d(row.first_named_at) || d(row.intel_verified_at) || d(row.created_at);
    default:
      return d(row.created_at);
  }
}

const bar = (n, max, width = 28) =>
  '█'.repeat(max ? Math.round((n / max) * width) : 0).padEnd(width, '·');

function table(title, counts) {
  const max = Math.max(1, ...counts.map((c) => c.n));
  console.log(`\n${title}`);
  for (const c of counts) {
    console.log(`  ${String(c.n).padStart(5)}  ${bar(c.n, max)}  ${c.label}`);
  }
  console.log(`  ${String(counts.reduce((a, c) => a + c.n, 0)).padStart(5)}  ${' '.repeat(28)}  total`);
}

const tally = (rows, get) => {
  const out = stages.STAGES.map((s) => ({ label: s.label, n: 0 }));
  for (const r of rows) out[stages.clampStage(get(r))].n += 1;
  return out;
};

(async () => {
  const rows = await db.many(EVIDENCE, [stages.REPEAT_WINDOW_DAYS]);
  console.log(`${rows.length} active practices.`);

  const planned = rows.map((r) => {
    const earned = stages.earnedStage({
      has_named_contact: !!r.has_named_contact,
      qualified: stages.isQualified(r),
      has_held_meeting: !!r.has_held_meeting,
      referrals_total: Number(r.referrals_total || 0),
      referrals_in_window: Number(r.referrals_in_window || 0),
    });
    const from = stages.clampStage(r.stage);
    // Never downwards. A manager override is evidence of a kind this script
    // cannot see, and undoing one silently would be the worst thing it could
    // do.
    const to = earned > from ? earned : from;
    return { row: r, from, to, since: since(r, to) };
  });

  table('Before', tally(planned, (p) => p.from));
  table('After', tally(planned, (p) => p.to));

  const moving = planned.filter((p) => p.to > p.from);
  console.log(`\n${moving.length} practices move, ${planned.length - moving.length} stay put.`);
  for (const p of moving.slice(0, 12)) {
    console.log(`  ${stages.label(p.from).padEnd(15)} -> ${stages.label(p.to).padEnd(16)}`
      + `${String(p.row.name).slice(0, 38).padEnd(40)}`
      + `since ${p.since ? p.since.toISOString().slice(0, 10) : '—'}`);
  }
  if (moving.length > 12) console.log(`  … and ${moving.length - 12} more`);

  if (!APPLY) {
    console.log('\nNothing written. Re-run with --apply to commit.');
    return;
  }
  // No early return when nothing is moving: a second run still has the
  // stage_since fill below to do, and that is the part that stops the stall
  // rule reporting "null days".

  // One transaction. A half-applied backfill is worse than none: the counts
  // would be wrong and nobody would know which half to trust.
  await db.tx(async (client) => {
    // Every practice needs a stage_since, including the ones that are not
    // moving. A practice has been Unknown since the day we first heard of
    // it, and leaving the column null makes the stall rule say a practice
    // has been stuck for "null days". No history row: nothing changed, and
    // a log of non-events is a log nobody reads.
    const filled = await client.query(
      `UPDATE sites SET stage_since = created_at
         WHERE active AND stage_since IS NULL AND created_at IS NOT NULL`
    );
    if (filled.rowCount) {
      console.log(`\nFilled in stage_since for ${filled.rowCount} practices `
        + 'that are not moving, from the date we first had them.');
    }
    for (const p of moving) {
      await client.query(
        'UPDATE sites SET stage = $2, stage_since = $3, updated_at = now() WHERE id = $1',
        [p.row.id, p.to, p.since]
      );
      await client.query(
        `INSERT INTO site_stage_events (site_id, from_stage, to_stage, cause, created_at)
         VALUES ($1, $2, $3, 'backfill', $4)`,
        [p.row.id, p.from, p.to, p.since]
      );
    }
  });
  console.log(moving.length
    ? `\nApplied. ${moving.length} practices moved, one history row each.`
    : '\nNo stage changed.');

  const after = await db.many(
    'SELECT stage, count(*)::int AS n FROM sites WHERE active GROUP BY stage ORDER BY stage'
  );
  console.log('Re-read from the database: '
    + after.map((a) => `${stages.label(a.stage)} ${a.n}`).join(' · '));
})().then(() => process.exit(0)).catch((e) => {
  console.error('Backfill failed, nothing written:', e.message);
  process.exit(1);
});
