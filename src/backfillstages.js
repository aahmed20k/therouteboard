// Working out where every practice already is, from what the app already
// knows.
//
// The stage column ships at 0 for everybody. That is honest but useless: a
// practice we have visited four times and that has sent two referrals is not
// "Unknown", and a dashboard that says it is on day one gets dismissed as
// broken before anybody reads it twice.
//
// Two callers, one module:
//
//   scripts/backfill-stages.js   from a terminal
//   POST /api/stages/backfill    the button on Manage > Data
//
// They must not be two implementations. The button is the one a manager will
// actually use, and a button that did something subtly different from the
// script would be the worst possible place for the difference to live.
//
// Nothing here decides what a stage is. That is stages.earnedStage(), the
// same function the live path and the browser use, which is the only reason
// the result can be trusted.

const db = require('./db');
const stages = require('./stages');

// Deliberately the same shape as the FACTS query in src/stagestore.js. If the
// two ever disagree, the backfill writes a stage the live path would not
// have, and nobody finds out until a practice moves for no reason.
const EVIDENCE = `
  SELECT s.id, s.name, s.city, s.tier, s.stage, s.created_at,
         s.qual_in_house, s.qual_chair_wait, s.qual_sends_to, s.qual_forced_out,
         s.qual_at, s.intel_verified_at, s.referral_contact, s.stage_hold,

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
 * When the practice reached the stage its evidence gives it.
 *
 * This is the part that matters most and is easiest to get wrong. Set
 * stage_since to the day the backfill ran and every practice starts its
 * stall clock on the same instant — the feature's first act would be to flag
 * the entire list, on one morning, two cadences later.
 *
 * Falls back down the chain rather than to now(): a practice qualified by a
 * caller who left no qual_at still has an intel_verified_at, and a date that
 * is roughly right beats one that is certainly wrong.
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

const one = async (sql, args) => {
  const r = await db.one(sql, args);
  return r ? r.n : 0;
};

// Parked practices are left out of the six columns, the same way the
// dashboard leaves them out: they keep the stage they earned, but counting
// them in a column would make the row not add up to the list you get when
// you click it.
const tally = (rows, get) => stages.STAGES.map((s) => ({
  n: s.n,
  label: s.label,
  count: rows.filter((r) => !r.row.stage_hold && stages.clampStage(get(r)) === s.n).length,
}));

/**
 * What the backfill would do. Reads only; writes nothing.
 *
 * Returns the counts before and after, the practices that move, and what
 * there was to work from — that last part because "0 Qualified" is alarming
 * until you know the four questions are a new field nobody has answered yet.
 */
async function plan() {
  const rows = await db.many(EVIDENCE, [stages.REPEAT_WINDOW_DAYS]);

  const planned = rows.map((row) => {
    const earned = stages.earnedStage({
      has_named_contact: !!row.has_named_contact,
      qualified: stages.isQualified(row),
      has_held_meeting: !!row.has_held_meeting,
      referrals_total: Number(row.referrals_total || 0),
      referrals_in_window: Number(row.referrals_in_window || 0),
    });
    const from = stages.clampStage(row.stage);
    // Never downwards. A manager override is evidence of a kind this cannot
    // see, and undoing one silently would be the worst thing it could do.
    const to = earned > from ? earned : from;
    return { row, from, to, since: since(row, to) };
  });

  const moving = planned.filter((p) => p.to > p.from);
  return {
    total: planned.length,
    before: tally(planned, (p) => p.from),
    after: tally(planned, (p) => p.to),
    moving: moving.length,
    // Enough to show a sample on screen without sending 200 rows to a page
    // that will only draw a dozen of them.
    examples: moving.slice(0, 15).map((p) => ({
      id: p.row.id,
      name: p.row.name,
      city: p.row.city,
      from: stages.label(p.from),
      to: stages.label(p.to),
      since: p.since,
    })),
    // Why two columns read zero. Without this the first reaction to the
    // preview is that something is broken.
    worked_from: {
      visits: Number(await one('SELECT count(*)::int AS n FROM visits WHERE status = $1', ['complete'])),
      visits_new_form: Number(await one(
        `SELECT count(*)::int AS n FROM visits
          WHERE status = 'complete' AND met_who IS NOT NULL`)),
      visits_with_a_name: Number(await one(
        `SELECT count(*)::int AS n FROM visits
          WHERE status = 'complete' AND COALESCE(btrim(met_name), '') <> ''`)),
      visits_typed: Number(await one(
        'SELECT count(*)::int AS n FROM visits WHERE visit_type IS NOT NULL')),
      practices_with_a_contact: Number(await one(
        `SELECT count(*)::int AS n FROM sites
          WHERE active AND COALESCE(btrim(referral_contact), '') <> ''`)),
      practices_qualified: Number(await one(
        'SELECT count(*)::int AS n FROM sites WHERE active AND qual_in_house IS NOT NULL')),
      referrals: Number(await one('SELECT count(*)::int AS n FROM referrals')),
    },
    _planned: planned,
  };
}

/**
 * Do it, in one transaction.
 *
 * A half-applied backfill is worse than none: the counts would be wrong and
 * nobody would know which half to trust.
 *
 * Safe to run twice. A practice already at or above the stage its evidence
 * supports is left alone, so a second run moves nothing.
 */
async function apply(userId = null) {
  const p = await plan();
  const moving = p._planned.filter((x) => x.to > x.from);

  await db.tx(async (client) => {
    // Every practice needs a stage_since, including the ones not moving. A
    // practice has been Unknown since the day we first heard of it, and
    // leaving it null makes the stall rule say a practice has been stuck for
    // "null days". No history row: nothing changed, and a log of non-events
    // is a log nobody reads.
    await client.query(
      `UPDATE sites SET stage_since = created_at
        WHERE active AND stage_since IS NULL AND created_at IS NOT NULL`
    );
    for (const x of moving) {
      await client.query(
        'UPDATE sites SET stage = $2, stage_since = $3, updated_at = now() WHERE id = $1',
        [x.row.id, x.to, x.since]
      );
      // Credited to nobody on purpose. Nobody moved 48 practices on the
      // morning this shipped, and Review excludes cause='backfill' for
      // exactly that reason.
      await client.query(
        `INSERT INTO site_stage_events (site_id, from_stage, to_stage, cause, created_at)
         VALUES ($1, $2, $3, 'backfill', $4)`,
        [x.row.id, x.from, x.to, x.since]
      );
    }
  });

  // Counted the way the dashboard counts: parked practices keep the stage
  // they earned but are not in any of the six columns. Reporting them here
  // and not there put two sets of figures on the same screen that differed
  // by two with nothing to explain it.
  const after = await db.many(
    `SELECT stage, count(*)::int AS n FROM sites
      WHERE active AND stage_hold IS NULL GROUP BY stage ORDER BY stage`
  );
  const held = await db.one(
    'SELECT count(*)::int AS n FROM sites WHERE active AND stage_hold IS NOT NULL'
  );
  return {
    moved: moving.length,
    by: userId,
    held: held ? held.n : 0,
    counts: stages.STAGES.map((s) => ({
      n: s.n,
      label: s.label,
      count: (after.find((a) => stages.clampStage(a.stage) === s.n) || {}).n || 0,
    })),
  };
}

module.exports = { plan, apply, EVIDENCE, since };
