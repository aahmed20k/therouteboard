// A call back whose hour has come.
//
// A caller promises an hour — "I'll ring you Tuesday at two" — and then
// works down a queue. The promise is kept by the queue putting the practice
// back at the top, which it does, but only on the screen and only if the
// caller happens to be looking at it. Meanwhile somebody at the practice is
// expecting the phone to ring.
//
// So the phone says so. One notice per caller per sweep, naming the practice
// when there is only one, because "Call Sample Physicians Group back" is something
// a person acts on and "2 call backs due" is something they file.
//
// Quarter-hourly. A call back booked for two o'clock is kept at ten past;
// a reminder that arrives at three is a reminder about a broken promise.

const db = require('./db');
const { businessTz } = require('./clock');

const CHECK_MS = 15 * 60 * 1000;

// Only ones whose hour has come inside the last stretch. A call back missed
// three days ago is a conversation, not a notification — and nagging about
// it every quarter of an hour until somebody rings is how people turn
// notifications off.
const WINDOW_HOURS = 4;

// Office hours, in business time. A call back booked for half eight in the
// evening is a mistake somebody made in a date box, and a phone buzzing at
// half eight in the evening about it is this app's fault, not theirs.
const FIRST = 8;
const LAST = 18;

let timer = null;

function businessHour(tz) {
  return Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: tz || businessTz(), hour: '2-digit', hour12: false,
  }).format(new Date()));
}

/**
 * Tell each caller what is due.
 *
 * @param force  skip the office-hours check — for the tests
 */
async function sweep({ notify, force = false, now = null } = {}) {
  const hour = businessHour();
  if (!force && (hour < FIRST || hour >= LAST)) {
    return { sent: 0, skipped: 'outside office hours' };
  }

  // Due, not yet rung back, and not already told about.
  //
  // "Not yet rung back" is the same test the caller's strip uses: a later
  // call to that practice. "Not already told about" is the sweep's own
  // marker, so a call back that stays unanswered for an hour produces one
  // notice rather than four.
  const rows = await db.many(
    `SELECT c.id, c.user_id, s.name,
            COALESCE(c.callback_at,
              (c.callback_on + time '09:00') AT TIME ZONE $1) AS due
       FROM calls c
       JOIN sites s ON s.id = c.site_id
      WHERE (c.callback_at IS NOT NULL OR c.callback_on IS NOT NULL)
        AND s.active AND NOT s.do_not_call
        AND COALESCE(c.callback_at,
              (c.callback_on + time '09:00') AT TIME ZONE $1)
            BETWEEN COALESCE($2::timestamptz, now()) - ($3::int * interval '1 hour')
                AND COALESCE($2::timestamptz, now())
        AND NOT EXISTS (
          SELECT 1 FROM calls c2
           WHERE c2.site_id = c.site_id AND c2.id <> c.id
             AND c2.called_at > c.called_at)
        -- Told about recently enough. Not per call back — notifications
        -- carry no reference to one — but per caller: one notice an hour,
        -- naming however many are due. A caller who has three is better
        -- served by "3 call backs due" than by three buzzes.
        AND NOT EXISTS (
          SELECT 1 FROM notifications n
           WHERE n.user_id = c.user_id AND n.kind = 'callback'
             AND n.created_at > COALESCE($2::timestamptz, now()) - interval '1 hour')
      ORDER BY due`,
    [businessTz(), now, WINDOW_HOURS]
  );
  if (!rows.length || !notify) return { sent: 0, due: rows.length };

  const byUser = new Map();
  for (const r of rows) {
    if (!byUser.has(r.user_id)) byUser.set(r.user_id, []);
    byUser.get(r.user_id).push(r);
  }
  for (const [userId, list] of byUser) {
    await notify.callbackDue({
      userId,
      count: list.length,
      name: list.length === 1 ? list[0].name : null,
    });
  }
  return { sent: byUser.size, due: rows.length };
}

function start(notify) {
  if (timer) return;
  timer = setInterval(
    () => sweep({ notify }).catch((e) => console.error('callback sweep:', e.message)),
    CHECK_MS
  );
  timer.unref?.();
}

function stop() { if (timer) { clearInterval(timer); timer = null; } }

module.exports = { sweep, start, stop, businessHour, CHECK_MS, WINDOW_HOURS, FIRST, LAST };
