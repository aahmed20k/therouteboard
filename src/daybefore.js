// Five o'clock, the day before.
//
// A caller books a visit a fortnight out. A rep drives forty minutes to it.
// The practice has no memory of agreeing to anything, because the coordinator
// who said yes is off that day or the prescriber's clinic moved. That is a
// lost morning, and the fix costs one phone call made the afternoon before.
//
// This is the nudge, not the list — the list is GET /api/calls/confirm, which
// a caller can open whenever they like. All this does is make sure somebody
// looks at it while there is still an afternoon left to ring in.
//
// Once a day, and only when there is something to ring about. A reminder that
// arrives on days with no bookings is a reminder people stop reading.

const db = require('./db');
const appts = require('./appointments');
const { todayIn } = require('./clock');

const HOUR = 17;                 // business time
// The morning-after check. Late enough that a rep who wrote their debriefs
// over supper is not reported for work they had already done.
const MORNING = 9;
const CHECK_MS = 30 * 60 * 1000; // twice an hour, so the window is never missed
let timer = null;

function businessHour(tz) {
  const zone = tz || process.env.BUSINESS_TZ || 'America/New_York';
  return Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: zone, hour: '2-digit', hour12: false,
  }).format(new Date()));
}

function tomorrow(today) {
  return new Date(Date.parse(`${today}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);
}

/**
 * Tell the callers what wants ringing, once.
 *
 * @param force skip the clock check — for the endpoint and the tests
 */
async function sweep({ notify, force = false } = {}) {
  const today = todayIn();
  if (!force && businessHour() !== HOUR) return { sent: 0, skipped: 'not five yet' };

  const seen = await db.getSetting('day_before', {});
  if (!force && seen.date === today) return { sent: 0, skipped: 'already told them' };

  const list = await appts.toConfirm(tomorrow(today));
  const unconfirmed = list.filter((x) => !x.confirmation);
  await db.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ('day_before', $1, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify({ date: today, at: new Date().toISOString(), n: unconfirmed.length })]
  );
  if (!unconfirmed.length || !notify) {
    return { sent: 0, bookings: unconfirmed.length };
  }

  const callers = await db.many("SELECT id FROM users WHERE active AND role = 'caller'");
  await notify.confirmTomorrow({
    userIds: callers.map((c) => c.id),
    date: tomorrow(today),
    count: unconfirmed.length,
  });
  return { sent: callers.length, bookings: unconfirmed.length };
}

/**
 * And the other half of five o'clock: what tomorrow looks like, to whoever is
 * driving it.
 *
 * The sweep above is for the callers — ring tomorrow's bookings before they
 * evaporate. This is for the reps, and it is the one notification they
 * actually want: a booked visit at half nine forty minutes away is a
 * different alarm clock from five walk-ins round the corner, and finding
 * that out at eight the next morning is finding it out too late.
 *
 * Kept apart from the caller sweep so one failing cannot swallow the other,
 * and given its own settings key so a day that half worked can be retried
 * without double-sending the half that did.
 *
 * Only to people with a route. A nightly "you have nothing tomorrow" is a
 * notification people switch off, taking the rest with it.
 */
async function routes({ notify, force = false } = {}) {
  const today = todayIn();
  if (!force && businessHour() !== HOUR) return { sent: 0, skipped: 'not five yet' };

  const seen = await db.getSetting('day_before_routes', {});
  if (!force && seen.date === today) return { sent: 0, skipped: 'already told them' };

  const day = tomorrow(today);
  const rows = await db.many(
    `SELECT p.user_id, cl.label AS cluster,
            count(ps.id)::int AS stops,
            (count(ps.id) FILTER (WHERE ps.anchor_at IS NOT NULL))::int AS booked,
            to_char(min(ps.anchor_at), 'HH24:MI') AS first_at
       FROM day_plans p
       JOIN users u ON u.id = p.user_id AND u.active
       LEFT JOIN clusters cl ON cl.id = p.cluster_id
       JOIN plan_stops ps ON ps.plan_id = p.id
      WHERE p.plan_date = $1::date
      GROUP BY p.user_id, cl.label
      HAVING count(ps.id) > 0`,
    [day]
  );

  await db.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ('day_before_routes', $1, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify({ date: today, at: new Date().toISOString(), n: rows.length })]
  );
  if (!rows.length || !notify) return { sent: 0, routes: rows.length };

  for (const r of rows) {
    await notify.tomorrowsRoute({
      userId: r.user_id,
      date: day,
      stops: r.stops,
      booked: r.booked,
      firstAt: r.first_at,
      cluster: r.cluster,
    });
  }
  return { sent: rows.length, routes: rows.length };
}

/**
 * Nobody is out tomorrow, and the 5pm notice would not have mentioned it.
 *
 * routes() above only writes to reps who already have a day, so when nobody
 * has one it loops over an empty list and the evening passes quietly. An
 * unassigned Monday looked exactly like an assigned one right up until three
 * reps opened the app to nothing — and nothing in the app creates a day plan
 * on its own, so that is a real way for a week to start.
 *
 * Only for days somebody would have worked. A quiet Sunday is not a problem
 * and a notice every Saturday evening teaches people to ignore the bell.
 * Holidays are not stored anywhere, so Thanksgiving will send one; a notice
 * that is occasionally unnecessary is the right side of the trade against one
 * that is occasionally missing.
 *
 * Sent to managers and the owner, because they are who can act on it, and it
 * names the day rather than saying "tomorrow" — it gets read the next morning
 * as often as the night before.
 */
async function emptyDay({ notify, force = false } = {}) {
  const today = todayIn();
  if (!force && businessHour() !== HOUR) return { sent: 0, skipped: 'not five yet' };

  const seen = await db.getSetting('day_before_empty', {});
  if (!force && seen.date === today) return { sent: 0, skipped: 'already told them' };

  const day = tomorrow(today);
  // Saturday 6, Sunday 0, read in business time rather than the server's.
  const dow = new Date(`${day}T12:00:00Z`).getUTCDay();
  if (dow === 0 || dow === 6) return { sent: 0, skipped: 'not a working day' };

  const planned = await db.one(
    `SELECT count(*)::int AS n
       FROM day_plans p
       JOIN users u ON u.id = p.user_id AND u.active
       JOIN plan_stops ps ON ps.plan_id = p.id
      WHERE p.plan_date = $1::date`,
    [day]
  );
  const reps = await db.one(
    "SELECT count(*)::int AS n FROM users WHERE active AND role = 'rep'"
  );

  await db.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ('day_before_empty', $1, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify({ date: today, at: new Date().toISOString(), empty: !planned.n })]
  );

  // Nothing to say when the day is covered, and nothing to say when there is
  // nobody to cover it with either.
  if (planned.n || !reps.n || !notify) {
    return { sent: 0, empty: !planned.n, reps: reps.n };
  }

  const people = await db.many(
    "SELECT id FROM users WHERE active AND role IN ('manager', 'owner')"
  );
  if (!people.length) return { sent: 0, empty: true, reps: reps.n };

  const label = new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', {
    weekday: 'long', month: 'short', day: 'numeric', timeZone: 'UTC',
  });
  await notify.nobodyOutTomorrow({
    managerIds: people.map((p) => p.id), date: day, label, reps: reps.n,
  });
  return { sent: people.length, empty: true, reps: reps.n };
}

/**
 * Yesterday, looked at once.
 *
 * A day that ended with stops still pending is the one thing in a week
 * somebody has to go and ask about, and it is invisible — it looks like
 * nothing, it carries over on its own, and the practice waits another cycle.
 *
 * Checked the next morning rather than at midnight: a rep finishing a day at
 * seven and writing their debriefs at eight is normal, and a notice sent at
 * midnight would be reporting work that was done an hour later.
 *
 * One notice a day per rep, with its own settings key, so a manager gets
 * "Sam left 3 stops unanswered" and not three notices.
 */
async function undone({ notify, force = false } = {}) {
  const today = todayIn();
  if (!force && businessHour() !== MORNING) return { sent: 0, skipped: 'not yet' };

  const seen = await db.getSetting('undone_checked', {});
  if (!force && seen.date === today) return { sent: 0, skipped: 'already told them' };

  const rows = await db.many(
    `SELECT p.user_id, u.name AS rep_name, p.plan_date::text AS date,
            count(*)::int AS undone,
            array_agg(s.name ORDER BY ps.seq) AS names
       FROM plan_stops ps
       JOIN day_plans p ON p.id = ps.plan_id
       JOIN users u ON u.id = p.user_id AND u.active
       JOIN sites s ON s.id = ps.site_id
      WHERE ps.status = 'pending'
        AND p.plan_date < $1::date
        AND p.plan_date >= $1::date - 3
      GROUP BY p.user_id, u.name, p.plan_date
      ORDER BY p.plan_date DESC`,
    [today]
  );

  await db.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ('undone_checked', $1, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify({ date: today, at: new Date().toISOString(), n: rows.length })]
  );
  if (!rows.length || !notify) return { sent: 0, days: rows.length };

  const managers = await db.many(
    "SELECT id FROM users WHERE active AND role = 'manager'"
  );
  const managerIds = managers.map((m) => m.id);
  if (!managerIds.length) return { sent: 0, days: rows.length };

  for (const r of rows) {
    await notify.dayLeftUndone({
      managerIds,
      actorId: r.user_id,
      repName: r.rep_name,
      date: r.date,
      undone: r.undone,
      names: r.names,
    });
  }
  return { sent: rows.length, days: rows.length };
}

function start(notify) {
  if (timer) return;
  timer = setInterval(() => {
    sweep({ notify }).catch((e) => console.error('day-before sweep:', e.message));
    routes({ notify }).catch((e) => console.error('day-before routes:', e.message));
    emptyDay({ notify }).catch((e) => console.error('empty-day check:', e.message));
    undone({ notify }).catch((e) => console.error('undone check:', e.message));
  }, CHECK_MS);
  timer.unref?.();
}

function stop() { if (timer) { clearInterval(timer); timer = null; } }

module.exports = {
  HOUR, MORNING, sweep, routes, emptyDay, undone, start, stop, tomorrow, businessHour,
};
