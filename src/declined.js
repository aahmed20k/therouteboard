// A practice that says no, and the routes that already had it on them.
//
// The gap this closes: a caller logs "asked not to be called" or "they do not
// see reps", the app records it faithfully, and three reps keep driving there
// because their routes were built last week. Nothing came off any route and
// nobody was told. The worst version of this is a rep walking into an office
// that has already asked twice to be left alone.
//
// Two boundaries, and they matter more than the feature:
//
// A day that has started is never touched. Once a rep has set off, their
// route is theirs: pulling a stop out from under somebody mid-morning is the
// app contradicting a screen they are looking at. The same test the scheduler
// uses — any stop past pending — decides whether a day has started.
//
// It is reversible. A caller mishears, or a practice changes its mind, and
// undoing it has to put the practice back into scheduling rather than leave
// it in a state only the database knows how to escape.

const db = require('./db');

const REASON = 'practice_declined';

/**
 * Take a practice off every route that has not started yet.
 *
 * @param client an open transaction — this runs with the call that caused it,
 *               so a logged refusal and the stops it clears cannot disagree
 * @returns [{ plan_id, user_id, rep, date, stop_id }]
 */
async function clearFutureStops(client, siteId, today) {
  const { rows } = await client.query(
    `UPDATE plan_stops ps
        SET status = 'skipped', skip_reason = $3, skip_note = NULL
       FROM day_plans p, users u
      WHERE ps.plan_id = p.id
        AND u.id = p.user_id
        AND ps.site_id = $1
        AND ps.status = 'pending'
        AND p.plan_date >= $2::date
        -- never a day somebody has already set off on
        AND NOT EXISTS (
          SELECT 1 FROM plan_stops other
           WHERE other.plan_id = p.id AND other.status <> 'pending'
        )
      RETURNING ps.id AS stop_id, p.id AS plan_id, p.user_id,
                u.name AS rep, p.plan_date::text AS date`,
    [siteId, today, REASON]
  );
  return rows;
}

/**
 * Visits this practice had agreed to, from today on.
 *
 * They are not deleted — the call that booked one is a log of what happened,
 * and rewriting history is not the app's business. They simply stop counting:
 * every screen that acts on a booking skips a practice that has said no. But
 * somebody agreed to that time, so the notice has to mention it rather than
 * let it disappear.
 */
async function bookingsAhead(client, siteId, today, tz) {
  const zone = tz || process.env.BUSINESS_TZ || 'America/New_York';
  const { rows } = await client.query(
    `SELECT to_char(c.appointment_at AT TIME ZONE $3, 'YYYY-MM-DD') AS date,
            to_char(c.appointment_at AT TIME ZONE $3, 'HH24:MI')    AS time
       FROM calls c
      WHERE c.site_id = $1 AND c.appointment_at IS NOT NULL
        AND (c.appointment_at AT TIME ZONE $3)::date >= $2::date
      ORDER BY c.appointment_at`,
    [siteId, today, zone]
  );
  return rows;
}

/** Everyone who needs telling: the reps whose days changed, and the managers. */
async function audience(client, repIds) {
  const { rows } = await client.query(
    "SELECT id FROM users WHERE active AND role = 'manager'"
  );
  const ids = new Set(rows.map((r) => r.id));
  for (const id of repIds) if (id) ids.add(Number(id));
  return [...ids];
}

/**
 * Put it back.
 *
 * Clearing the flags is the easy half; the point is that the practice becomes
 * schedulable again, which it does the moment visit_policy stops saying
 * no_reps. The stops that were already skipped stay skipped — those days have
 * mostly passed, and un-skipping a route from last Tuesday would be inventing
 * a visit that never happened.
 */
async function reverse(client, siteId) {
  const { rows } = await client.query(
    `UPDATE sites
        SET do_not_call = FALSE,
            visit_policy = CASE WHEN visit_policy = 'no_reps' THEN 'unknown'
                                ELSE visit_policy END,
            lead = CASE WHEN lead = 'dead' THEN 'none' ELSE lead END,
            updated_at = now()
      WHERE id = $1
      RETURNING id, name, visit_policy, do_not_call`,
    [siteId]
  );
  return rows[0] || null;
}

module.exports = { REASON, clearFutureStops, bookingsAhead, audience, reverse };
