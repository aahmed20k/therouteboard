// A stop nobody got to does not just disappear.
//
// The day ends. Two of the five stops were skipped — ran out of time, office
// closed — and one was never reached at all. Before this, those practices
// went back into the general pool and waited their turn on score, which for
// a practice that has just been missed means waiting about as long as one
// nobody has tried. The rep drove past the door and it counted for nothing.
//
// So a missed stop is carried: the next route built for its part of town
// picks it up first, and the stop says which day it was missed on.
//
// Worked out when a route is built, not written down.
//
// The first version of this wrote a `priority` row into lead_actions — the
// flag a manager sets by hand, which the route builder already honours.
// That is the same idea and it looked like the obvious way to satisfy "one
// mechanism, not two" (V2-NOTES B3). It was wrong for a plain reason:
// lead_actions.created_by is NOT NULL because every row in that table is a
// decision somebody took, and there is nobody to name here. Filling it with
// a manager who happened to be logged in would put their name on a judgement
// they never made, in the table built to answer "who decided this".
//
// Derived instead, and better for it. There is nothing to write, nothing to
// close, and nothing to go stale: a practice visited since, already on a
// route ahead, or since decided about simply stops carrying, because the
// question is asked fresh every time. The manager's own priority flag is
// untouched and still does what it did — one flag, two sources, which is
// what B3 was about.
//
// What this deliberately does NOT do:
//
//   It does not reschedule anything. Putting a practice on tomorrow is a
//   decision about somebody's day, and a manager makes those.
//
//   It does not touch a day still being driven — only days before today,
//   because a stop pending at two in the afternoon is one the rep is on
//   their way to.
//
//   It does not argue with a decision. A practice somebody dismissed, or
//   flagged by hand, is left to that decision.

const db = require('./db');
const { todayIn } = require('./clock');

// How far back to look. A stop missed three weeks ago has been overtaken by
// whatever happened since, and carrying it now would be the app insisting on
// a plan nobody remembers making.
const LOOK_BACK_DAYS = 14;

/**
 * Which practices are currently carrying, and from which day.
 *
 * @param opts.siteIds  narrow to these, for the route builder
 * @param opts.today    the business day to reckon from
 * @returns {Promise<Map<number, {missed_on, status, name, cluster_id}>>}
 */
async function pending({ siteIds = null, today = null, client = null } = {}) {
  const q = client ? client.query.bind(client) : db.query.bind(db);
  const day = today || todayIn();
  if (siteIds && !siteIds.length) return new Map();

  const { rows } = await q(
    `SELECT DISTINCT ON (ps.site_id)
            ps.site_id, ps.status, p.plan_date::text AS missed_on,
            p.cluster_id, s.name
       FROM plan_stops ps
       JOIN day_plans p ON p.id = ps.plan_id
       JOIN sites s ON s.id = ps.site_id
      WHERE ps.status IN ('pending', 'skipped')
        AND p.plan_date < $1::date
        AND p.plan_date >= $1::date - $2::int
        AND s.active AND NOT s.do_not_call
        AND ($3::int[] IS NULL OR ps.site_id = ANY($3::int[]))
        -- Somebody got there another way, which is the outcome carrying it
        -- exists to produce.
        AND NOT EXISTS (
          SELECT 1 FROM visits v
           WHERE v.site_id = ps.site_id AND v.status = 'complete'
             AND v.checked_in_at::date >= p.plan_date)
        -- Already on a route ahead: it is coming round anyway.
        AND NOT EXISTS (
          SELECT 1 FROM plan_stops f
            JOIN day_plans fp ON fp.id = f.plan_id
           WHERE f.site_id = ps.site_id AND f.status = 'pending'
             AND fp.plan_date >= $1::date)
        -- Somebody has since decided about it by hand. Their decision
        -- stands, whichever way it went: a dismissal that came back the
        -- next morning would make the button meaningless, and an open
        -- priority flag is already doing this job.
        AND NOT EXISTS (
          SELECT 1 FROM lead_actions la
           WHERE la.site_id = ps.site_id
             AND (la.closed_at IS NULL OR la.created_at::date >= p.plan_date))
      -- The most recent miss is the one worth naming: a practice missed
      -- twice reads as missed on the later day.
      ORDER BY ps.site_id, p.plan_date DESC, ps.seq`,
    [day, LOOK_BACK_DAYS, siteIds],
  );

  const out = new Map();
  for (const r of rows) {
    out.set(r.site_id, {
      missed_on: r.missed_on,
      status: r.status,
      name: r.name,
      cluster_id: r.cluster_id,
    });
  }
  return out;
}

/** The same thing as a list, newest miss first, for a manager's screen. */
async function list({ today = null } = {}) {
  const m = await pending({ today });
  return [...m.entries()]
    .map(([site_id, v]) => ({ site_id, ...v }))
    .sort((a, b) => String(b.missed_on).localeCompare(String(a.missed_on))
      || a.name.localeCompare(b.name));
}

module.exports = { pending, list, LOOK_BACK_DAYS };
