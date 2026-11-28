// Reading the appointments a caller booked.
//
// This is the database half; the rules that decide what an appointment does to
// a route are in src/visitrules.js, which stays pure so the scheduler can keep
// its own no-database promise.
//
// This is the seam that was missing. A caller spends a morning on the phone and
// the best thing they produce is a booked appointment: a named person at a
// named practice expecting a rep at a time. Until now that landed on the
// Appointments tab and stopped there — the schedule builder never looked at it,
// so the only way it reached a rep's day was a manager reading one screen and
// hand-editing another, and anything they missed simply did not happen.
//
// Three rules, in order of how much they outrank each other:
//
// A booked appointment beats everything. It goes on the route for its date
// whatever the score says, it is never dropped to make room, and it overrides
// the general "prescriber is usually in on Tuesdays" note — because somebody
// rang up and was told to come on Wednesday at two, and that beats a note.
//
// Appointment-only means exactly that. A practice that said "appointment only"
// is not a walk-in stop. Before this it was scheduled like any other and the
// rep found out on arrival, having already driven there. Now it is only
// routed on a date where there is an appointment to keep.
//
// The prescriber's days decide the day. If a caller established that the
// prescriber is only in on Tuesdays and Thursdays, a Monday visit reaches the
// front desk. The practice is scheduled on its days or not at all — and when
// that means not at all, the manager is told, because a silent exclusion is
// worse than a bad stop.

const db = require('./db');
const rules = require('./visitrules');

/**
 * Appointments between two dates, keyed by site.
 *
 * The local date is worked out in the database rather than here, so an
 * appointment at 8am does not slide into the previous day on a server running
 * in UTC — which is every server this will ever run on.
 *
 * @returns {Promise<Map<number, Array<{date,time,at,with,role,note,call_id}>>>}
 */
async function between(from, to, tz) {
  const zone = tz || process.env.BUSINESS_TZ || 'America/New_York';
  let rows = [];
  try {
    rows = await db.many(
      `SELECT c.id AS call_id, c.site_id, c.appointment_at,
              to_char(c.appointment_at AT TIME ZONE $3, 'YYYY-MM-DD') AS local_date,
              to_char(c.appointment_at AT TIME ZONE $3, 'HH24:MI')    AS local_time,
              c.spoke_with, c.contact_role, c.next_action
         FROM calls c
         JOIN sites s ON s.id = c.site_id
        WHERE c.appointment_at IS NOT NULL
          AND s.active
          AND (c.appointment_at AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date
        ORDER BY c.appointment_at`,
      [from, to, zone]
    );
  } catch (e) {
    // An appointment that cannot be read must not stop a schedule being built.
    // The route is worse without it, but a manager with no schedule at all is
    // worse again.
    console.error(`appointments could not be read: ${e.message}`);
    return new Map();
  }

  const by = new Map();
  for (const r of rows) {
    if (!by.has(r.site_id)) by.set(r.site_id, []);
    by.get(r.site_id).push({
      call_id: r.call_id,
      date: r.local_date,
      time: r.local_time,
      at: r.appointment_at,
      with: r.spoke_with || null,
      role: r.contact_role || null,
      note: r.next_action || null,
    });
  }
  return by;
}

/**
 * Appointments for one date, keyed by site.
 *
 * One per practice, and where there is more than one it is the most
 * recently booked — not the earliest hour.
 *
 * The earliest hour was the rule, and it is wrong in the ordinary case: a
 * caller books half ten, the office rings back and moves it to two, the
 * caller logs the new time, and the rep is told half ten and turns up at
 * the wrong hour. The second booking is a decision, not an extra
 * appointment. Two genuinely separate appointments at one practice on one
 * day is rare enough that no rule serves it well, and this one at least
 * shows the thing somebody chose most recently.
 */
async function onDate(date, tz) {
  const all = await between(date, date, tz);
  const out = new Map();
  for (const [siteId, list] of all) {
    const hit = list.filter((a) => a.date === date)
      .sort((a, b) => Number(b.call_id) - Number(a.call_id))[0];
    if (hit) out.set(siteId, hit);
  }
  return out;
}

/**
 * Tomorrow's bookings, with whether anybody has confirmed them.
 *
 * The caller's list for the end of the afternoon. A booking made a fortnight
 * ago is the thing most likely to have quietly evaporated — the coordinator
 * who agreed is off, the clinic moved — and a rep finding that out at the
 * door has lost a morning.
 */
async function toConfirm(date, tz) {
  const zone = tz || process.env.BUSINESS_TZ || 'America/New_York';
  try {
    return await db.many(
      `SELECT c.id AS call_id, c.site_id, s.name, s.city, s.phone,
              s.referral_contact, s.referral_contact_role,
              to_char(c.appointment_at AT TIME ZONE $2, 'YYYY-MM-DD') AS date,
              to_char(c.appointment_at AT TIME ZONE $2, 'HH24:MI')    AS time,
              c.spoke_with, c.contact_role, c.next_action,
              conf.confirmation, conf.called_at AS confirmed_at,
              cu.name AS confirmed_by,
              -- is anybody actually routed there that day
              EXISTS (SELECT 1 FROM plan_stops ps JOIN day_plans p ON p.id = ps.plan_id
                       WHERE ps.site_id = c.site_id
                         AND p.plan_date = (c.appointment_at AT TIME ZONE $2)::date) AS routed,
              (SELECT u.name FROM plan_stops ps JOIN day_plans p ON p.id = ps.plan_id
                 JOIN users u ON u.id = p.user_id
                WHERE ps.site_id = c.site_id
                  AND p.plan_date = (c.appointment_at AT TIME ZONE $2)::date
                LIMIT 1)                                                            AS rep
         FROM calls c
         JOIN sites s ON s.id = c.site_id
         LEFT JOIN LATERAL (
           SELECT confirmation, called_at, user_id FROM calls x
            WHERE x.confirms_call_id = c.id AND x.confirmation IS NOT NULL
            ORDER BY x.called_at DESC LIMIT 1
         ) conf ON TRUE
         LEFT JOIN users cu ON cu.id = conf.user_id
        WHERE c.appointment_at IS NOT NULL
          AND s.active
          -- same reason as unrouted(): there is nothing to confirm with a
          -- practice that has told us not to come
          AND NOT s.do_not_call AND s.visit_policy <> 'no_reps'
          AND (c.appointment_at AT TIME ZONE $2)::date = $1::date
        ORDER BY c.appointment_at`,
      [date, zone]
    );
  } catch (e) {
    console.error(`confirmation list could not be read: ${e.message}`);
    return [];
  }
}

/**
 * Appointments inside a window that are not on anybody's route.
 *
 * The hole this fills: a caller books a visit for a day whose routes were
 * built last week, and the booking lands nowhere. It is on no route, nobody
 * is told, and the first anybody knows is a practice ringing to ask where the
 * rep was. The schedule builder keeps appointments it can see at build time —
 * this is about the ones booked afterwards.
 *
 * A stop counts as covering the appointment if it is on a plan for that day
 * at that practice, whatever its status: a stop that has already been visited
 * covers it best of all.
 *
 * @param days how far ahead to look
 * @returns [{ site_id, name, date, time, call_id, rep, plan_id, zone }]
 */
async function unrouted(fromDate, days = 14, tz) {
  const zone = tz || process.env.BUSINESS_TZ || 'America/New_York';
  try {
    return await db.many(
      `SELECT c.id AS call_id, c.site_id, s.name, s.zone_id, z.name AS zone,
              to_char(c.appointment_at AT TIME ZONE $3, 'YYYY-MM-DD') AS date,
              to_char(c.appointment_at AT TIME ZONE $3, 'HH24:MI')    AS time,
              c.appointment_at
         FROM calls c
         JOIN sites s ON s.id = c.site_id
         LEFT JOIN zones z ON z.id = s.zone_id
        WHERE c.appointment_at IS NOT NULL
          AND s.active
          -- A practice that has since said "do not contact us", or that it
          -- does not see reps, has no booking anybody should act on. Leaving
          -- it here would have a manager routing a rep to an office that
          -- refused them this morning.
          AND NOT s.do_not_call AND s.visit_policy <> 'no_reps'
          AND (c.appointment_at AT TIME ZONE $3)::date
              BETWEEN $1::date AND ($1::date + $2::int)
          AND NOT EXISTS (
            SELECT 1 FROM plan_stops ps
              JOIN day_plans p ON p.id = ps.plan_id
             WHERE ps.site_id = c.site_id
               AND p.plan_date = (c.appointment_at AT TIME ZONE $3)::date
          )
        ORDER BY c.appointment_at`,
      [fromDate, Math.max(0, Math.min(120, Number(days) || 14)), zone]
    );
  } catch (e) {
    console.error(`unrouted appointments could not be read: ${e.message}`);
    return [];
  }
}

/**
 * Who could take this appointment: reps with a plan that day, in that zone.
 *
 * One rep means a manager can add it with one tap. Two mean somebody has to
 * decide, and the app should not guess which.
 */
async function repsFor(date, zoneId) {
  try {
    return await db.many(
      `SELECT p.id AS plan_id, p.user_id, u.name AS rep, z.name AS zone
         FROM day_plans p
         JOIN users u ON u.id = p.user_id
         LEFT JOIN zones z ON z.id = p.zone_id
        WHERE p.plan_date = $1::date AND u.active
          AND ($2::int IS NULL OR p.zone_id IS NULL OR p.zone_id = $2)
        ORDER BY u.name`,
      [date, zoneId == null ? null : Number(zoneId)]
    );
  } catch (e) {
    console.error(`could not look up reps for ${date}: ${e.message}`);
    return [];
  }
}

// find() is the pure lookup over an appointments map; re-exported here so a
// caller that already has this module does not need both.
module.exports = { between, onDate, unrouted, repsFor, toConfirm, find: rules.find };
