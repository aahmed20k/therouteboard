// What is already on somebody's route.
//
// The bug this exists to stop: three separate schedule runs picked the same
// six practices. Sam's Tuesday, Sam's Thursday and Rita's Tuesday were all
// built from the same question — "who is past their cadence" — and the answer
// only counted visits that had already happened. Nothing anybody had planned
// counted for anything, so the highest-scoring practices in a zone came out
// top every single time, and the same offices got three reps in a week while
// the rest of the territory got none.
//
// The fix is one sentence: a stop somebody has already planned counts as a
// visit on the day it is planned for. The practice is then unavailable until
// that date plus its cadence, exactly as if the visit had happened — which,
// from the point of view of "who needs seeing", is the honest assumption.
//
// Only pending stops count. A stop that was skipped did not happen and the
// practice still needs seeing; a stop that is done is already a real visit in
// the visits table and gets counted there.

const db = require('./db');

/**
 * Every practice already spoken for, from today onwards.
 *
 * @param {object} opts
 *   today        business day, from clock.todayIn()
 *   excludePlans plan ids being rebuilt in this run — their stops are about to
 *                be deleted, so the practices on them are free again. Without
 *                this, replacing a day could never re-pick the practices that
 *                day already had.
 * @returns Map site_id -> { date, plan_id, user_id, rep }
 */
async function plannedStops({ today, excludePlans = [] } = {}) {
  const rows = await db.many(
    `SELECT ps.site_id, p.id AS plan_id, p.user_id,
            p.plan_date::text AS date, u.name AS rep
       FROM plan_stops ps
       JOIN day_plans p ON p.id = ps.plan_id
       JOIN users u ON u.id = p.user_id
      WHERE ps.status = 'pending'
        AND p.plan_date >= $1::date
        -- A day belonging to somebody who has left is not going to be driven,
        -- so it must not hold practices back from the people who are still
        -- here. Those days show on the Stuck list instead, where a manager
        -- can reassign or drop them.
        AND u.active
        AND NOT (p.id = ANY($2::int[]))
      ORDER BY p.plan_date`,
    [today, excludePlans.length ? excludePlans : [0]]
  );
  // Earliest wins: if a practice is somehow on two routes already, the first
  // one is the one that will actually happen.
  const out = new Map();
  for (const r of rows) if (!out.has(r.site_id)) out.set(r.site_id, r);
  return out;
}

/** The plan ids for one person on a set of dates — the days a run replaces. */
async function planIdsFor(userId, dates) {
  if (!dates || !dates.length) return [];
  const rows = await db.many(
    'SELECT id FROM day_plans WHERE user_id = $1 AND plan_date = ANY($2::date[])',
    [userId, dates]
  );
  return rows.map((r) => r.id);
}


// ---------------------------------------------------------- day finished ---
//
// A route is closed when none of its stops are still waiting: every one has
// been visited or skipped. Core announces that as a domain fact — whoever
// cares about how the day went can then ask its own questions about it,
// without needing to know how a plan is put together.
//
// Deliberately not a clock. There is no scheduler in this app and adding one
// to announce "yesterday is over" would be a lot of machinery for an event
// that is only interesting when somebody actually worked the day. A route
// left half-done simply never closes, which reads correctly everywhere: an
// unfinished day is not a day that went badly, it is a day with stops still
// on it.
async function closeIfDone(client, planId) {
  if (!planId) return null;
  const { rows } = await client.query(
    `SELECT p.user_id, p.plan_date,
            count(*)::int                                       AS stops,
            (count(*) FILTER (WHERE ps.status = 'pending'))::int AS pending,
            (count(*) FILTER (WHERE ps.status = 'done'))::int    AS done,
            (count(*) FILTER (WHERE ps.status = 'skipped'))::int AS skipped
       FROM day_plans p JOIN plan_stops ps ON ps.plan_id = p.id
      WHERE p.id = $1
      GROUP BY p.user_id, p.plan_date`,
    [planId]
  );
  const r = rows[0];
  if (!r || r.pending > 0) return null;
  return {
    plan_id: planId,
    user_id: r.user_id,
    plan_date: r.plan_date,
    stops: r.stops,
    done: r.done,
    skipped: r.skipped,
  };
}

module.exports = { plannedStops, planIdsFor, closeIfDone };
