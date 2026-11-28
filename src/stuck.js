// The Stuck list.
//
// Every other screen in this app shows work: routes to drive, practices to
// ring, referrals to log. This one shows work that stopped. It is the health
// check the whole referral loop is measured by, and the rule it applies is
// the one from the spec, in three parts:
//
//   no next step at all
//   a next step more than two days overdue
//   a visit still running more than twelve hours later
//
// An empty list means the loop is closed. That is the target, and it is why
// this is deliberately a short list of things somebody has to decide, not a
// second to-do list — every row here is already somebody's job that quietly
// fell off the end of a screen.
//
// Nothing here invents a new column. Each row reads state the rest of the app
// already writes:
//
//   a referral's chase-by date            (the referral statuses)
//   a referral sitting in received        (logged and never moved)
//   a practice flagged for a visit        (three unanswered calls)
//   a practice that promised a referral   (the debrief stance)
//   a visit left in progress              (somebody tapped Begin and drove off)
//   an assignment past its due date       (handed to a caller and forgotten)
//   a revisit date that has passed        (the date a rep set at the door)
//
// No patient details, here or anywhere: a referral row names the practice and
// the therapy line, never a person.

const db = require('./db');
const { words: W } = require('./terms');
const tzone = require('./zone');
// The business day, not Postgres's current_date. The database session runs in
// UTC, so current_date is already tomorrow for the last few hours of every
// working day — which is exactly when somebody is looking at this screen
// wondering why a chase due today is listed as a day overdue.
const { todayIn } = require('./clock');
const appointments = require('./appointments');

// pg hands a DATE column back as a JS Date, and String(aDate) is
// "Wed Nov 04 2026 …", so slicing ten characters off it gives "Wed Nov 04" —
// which parses as nothing and quietly makes every comparison against it
// false. Format it properly instead.
function asDay(v) {
  if (!v) return null;
  if (v instanceof Date) {
    return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  }
  const s = String(v);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}

/** Noon UTC on a date, for comparisons that must not care about the hour. */
function noon(v) {
  const d = asDay(v);
  return d ? Date.parse(`${d}T12:00:00Z`) : null;
}

const DEFAULTS = {
  // The spec's two days. A next step due yesterday is not stuck; it is today's
  // work, and a list that says otherwise is one people learn to ignore.
  overdue_days: 2,
  // A referral logged and never moved. Longer than the two days above because
  // "received" is a real resting state for a day or two while intake works
  // through a morning's fax tray.
  untouched_days: 4,
  // A practice that said it has a patient for us. Referrals take a while to
  // come through, so this is weeks rather than days — but a promise
  // from six weeks ago with nothing behind it is the single most worthwhile
  // row on this screen.
  promised_days: 30,
  // From the spec. Twelve hours covers any real visit and catches the ones
  // where somebody tapped Begin and drove away.
  running_hours: 12,
  // A caller promised to ring back on a date and did not. Two days, the same
  // grace every other next step gets.
  callback_days: 2,
  // A practice worth visiting that nobody has routed. Two weeks is long
  // enough that a thin week is not an alarm and short enough that "worth a
  // visit" still means something when somebody finally goes.
  lead_route_days: 14,
  // A practice skipped again and again is a pattern rather than a bad
  // morning: two in a month is the point where somebody should look at why.
  skips: 2,
  skip_window_days: 30,
  // A booked visit nobody has routed. Three days, because past that the
  // practice is expecting somebody and nobody is coming.
  appointment_days: 3,
};

async function config() {
  return { ...DEFAULTS, ...(await db.getSetting('stuck', {})) };
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/**
 * Everything that has stopped moving.
 *
 * One flat list, newest problem last, so a manager reads the top of it and
 * stops. Each row carries what it is, why it is here, how long for, who
 * should pick it up, and where to go.
 */
async function list(opts = {}) {
  const cfg = { ...(await config()), ...opts };
  const over = Number(cfg.overdue_days);
  const today = cfg.today || todayIn();
  const items = [];

  // --- referrals ------------------------------------------------------------
  //
  // A chase-by date is a promise intake made to itself. Nothing in the app
  // looked at one again after it was set.
  const refs = await db.many(
    `SELECT r.id, r.status, r.therapy, r.chase_by, r.status_reason, r.received_date,
            r.status_changed_at, s.name AS site_name,
            ($1::date - r.chase_by)                                AS chase_days,
            EXTRACT(DAY FROM now() - COALESCE(r.status_changed_at,
                    r.created_at))::int                            AS still_days
       FROM referrals r LEFT JOIN sites s ON s.id = r.site_id
      WHERE r.status IN ('received', 'missing_info')`,
    [today]
  );
  for (const r of refs) {
    const where = r.site_name || `${W().a_office} we do not have`;
    const line = r.therapy ? ` · ${r.therapy}` : '';
    if (r.chase_by && Number(r.chase_days) > over) {
      items.push({
        kind: 'referral',
        ref_id: r.id,
        name: where,
        days: Number(r.chase_days),
        owner: 'intake',
        why: `Chased for ${r.status_reason || 'missing information'} and due back `
          + `${plural(Number(r.chase_days), 'day', 'days')} ago${line}`,
        link: `/review?view=referrals&referral=${r.id}`,
      });
    } else if (!r.chase_by && Number(r.still_days) >= Number(cfg.untouched_days)) {
      items.push({
        kind: 'referral',
        ref_id: r.id,
        name: where,
        days: Number(r.still_days),
        owner: 'intake',
        why: `Logged ${plural(Number(r.still_days), 'day', 'days')} ago and has not moved `
          + `since — no next step on it${line}`,
        link: `/review?view=referrals&referral=${r.id}`,
      });
    }
  }

  // --- practices ------------------------------------------------------------
  const sites = await db.many(
    `SELECT s.id, s.name, s.city,
            s.discovery_flagged_at, s.discovery_flag_tries,
            s.lead, s.lead_at, s.expects_referral_at,
            EXTRACT(DAY FROM now() - s.expects_referral_at)::int   AS expects_days,
            s.assigned_to, s.assign_due, au.name AS assigned_to_name,
            EXTRACT(DAY FROM now() - s.discovery_flagged_at)::int AS flagged_days,
            EXTRACT(DAY FROM now() - s.lead_at)::int              AS lead_days,
            ($1::date - s.assign_due)                              AS assign_days,
            -- somebody is already going there
            EXISTS (SELECT 1 FROM plan_stops ps JOIN day_plans p ON p.id = ps.plan_id
                     WHERE ps.site_id = s.id AND ps.status IN ('pending', 'en_route', 'arrived',
                                                               'in_encounter')
                       AND p.plan_date >= $1::date)                AS planned,
            -- or somebody has decided something else about it: flagged
            -- priority for the next route, handed to a person, sent to
            -- intake, or judged not worth it. A follow-up that goes on
            -- saying "still not on anybody's route" after a manager dealt
            -- with it some other way is how a list stops being read.
            (SELECT max(la.created_at) FROM lead_actions la
              WHERE la.site_id = s.id AND la.closed_at IS NULL)    AS lead_action_at,
            -- or already has been, since the thing that got it stuck
            (SELECT max(v.checked_in_at) FROM visits v
              WHERE v.site_id = s.id AND v.status = 'complete')    AS last_visit_at,
            (SELECT max(r.received_date) FROM referrals r
              WHERE r.site_id = s.id)                              AS last_referral_on,
            -- the date a rep set at the door, from their last visit
            (SELECT v.next_visit_due FROM visits v
              WHERE v.site_id = s.id AND v.status = 'complete'
                AND v.next_visit_due IS NOT NULL
              ORDER BY v.checked_in_at DESC LIMIT 1)               AS due_on,
            -- how often this practice has been skipped lately, and when last
            (SELECT count(*)::int FROM plan_stops ps2
               JOIN day_plans p2 ON p2.id = ps2.plan_id
              WHERE ps2.site_id = s.id AND ps2.status = 'skipped'
                AND ps2.skip_reason IS DISTINCT FROM 'practice_declined'
                AND p2.plan_date >= $1::date - $2::int)            AS skips,
            (SELECT $1::date - max(p2.plan_date) FROM plan_stops ps2
               JOIN day_plans p2 ON p2.id = ps2.plan_id
              WHERE ps2.site_id = s.id AND ps2.status = 'skipped'
                AND p2.plan_date >= $1::date - $2::int)            AS last_skip_days
       FROM sites s
       LEFT JOIN users au ON au.id = s.assigned_to
      WHERE s.active`,
    [today, Number(cfg.skip_window_days)]
  );

  for (const s of sites) {
    const where = s.city ? `${s.name} · ${s.city}` : s.name;

    // Taken off the call list after three unanswered calls, and nobody has
    // been sent. This is the case the flag exists to surface, and leaving it
    // standing is the loop open at its most expensive point: the practice is
    // now reachable by nothing at all.
    if (s.discovery_flagged_at && !s.planned) {
      const since = Number(s.flagged_days || 0);
      const visitedSince = s.last_visit_at
        && new Date(s.last_visit_at) > new Date(s.discovery_flagged_at);
      if (!visitedSince && since > over) {
        items.push({
          kind: 'site',
          ref_id: s.id,
          name: where,
          days: since,
          owner: 'manager',
          why: `${s.discovery_flag_tries || 3} calls in a row went unanswered `
            + `${plural(since, 'day', 'days')} ago and nobody has been sent to the door since`,
          link: `/sites?q=${encodeURIComponent(s.name)}`,
        });
        continue;
      }
    }

    // Somebody told a rep, at the door, that they had a patient for us — and
    // nothing arrived.
    //
    // This reads expects_referral_at, not lead. They are two different facts
    // that used to share a column: lead is a caller's judgement that a
    // practice looks worth visiting, and this is a practice saying it has
    // somebody to send. Telling a manager "they said they had a patient for
    // us" about the first one is putting words in a practice's mouth.
    if (s.expects_referral_at) {
      const since = Number(s.expects_days || 0);
      const arrived = noon(s.last_referral_on);
      const came = arrived != null && arrived >= Date.parse(s.expects_referral_at);
      if (!came && since >= Number(cfg.promised_days)) {
        items.push({
          kind: 'site',
          ref_id: s.id,
          name: where,
          days: since,
          owner: 'manager',
          why: `Said they had a patient for us ${plural(since, 'day', 'days')} ago `
            + `and no ${W().referral} has come in since`,
          link: `/sites?q=${encodeURIComponent(s.name)}`,
        });
        continue;
      }
    }

    // Handed to a caller and not done.
    //
    // The one row on this list with an obvious thing to do about it. Every
    // other kind is a judgement — chase the referral, book the visit, work
    // out why nobody has been back — but a practice sitting three days past
    // its due date on somebody's call list is either still their job or it is
    // not, and that is a decision a manager can make from the row. So this
    // kind carries what the action needs: who has it, and which practice to
    // take off them.
    if (s.assigned_to && s.assign_due != null && Number(s.assign_days) > over) {
      items.push({
        kind: 'site',
        ref_id: s.id,
        site_id: s.id,
        name: where,
        days: Number(s.assign_days),
        owner: s.assigned_to_name || 'the caller it went to',
        owner_id: Number(s.assigned_to),
        can_unassign: true,
        why: `Handed over to call and due ${plural(Number(s.assign_days), 'day', 'days')} ago`,
        link: '/assign?view=calling',
      });
      continue;
    }

    // The date a rep wrote at the door, passed, with nobody back since.
    const dueAt = noon(s.due_on);
    if (dueAt != null) {
      const dueDays = Math.round((Date.now() - dueAt) / 86400000);
      const backSince = s.last_visit_at && Date.parse(s.last_visit_at) > dueAt;
      if (!backSince && dueDays > over) {
        items.push({
          kind: 'site',
          ref_id: s.id,
          name: where,
          days: dueDays,
          owner: 'manager',
          why: `A rep said to come back on ${asDay(s.due_on)}, `
            + `${plural(dueDays, 'day', 'days')} ago, and nobody has been`,
          link: `/sites?q=${encodeURIComponent(s.name)}`,
        });
        continue;
      }
    }

    // A practice worth a visit that nobody has routed. The caller's half of
    // the job produced something and the field half never picked it up, which
    // is the most expensive kind of nothing-happened in this app.
    if (s.lead === 'lead' && s.lead_at && !s.planned) {
      const since = Number(s.lead_days || 0);
      const seenSince = s.last_visit_at
        && Date.parse(s.last_visit_at) >= Date.parse(s.lead_at);
      // Acted on since it was raised. Deciding counts as handling it: the
      // question this row asks is "has anybody done anything about this",
      // and "flagged it for the next Springfield route" is an answer.
      const actedSince = s.lead_action_at
        && Date.parse(s.lead_action_at) >= Date.parse(s.lead_at);
      if (!seenSince && !actedSince && since >= Number(cfg.lead_route_days)) {
        items.push({
          kind: 'site',
          ref_id: s.id,
          name: where,
          days: since,
          owner: 'manager',
          why: `Marked worth a visit ${plural(since, 'day', 'days')} ago and still `
            + 'not on anybody\'s route',
          link: '/assign?view=routes',
        });
        continue;
      }
    }

    // Skipped again and again. One skipped stop is a bad morning; the same
    // practice skipped twice in a month is a question nobody has asked.
    if (Number(s.skips || 0) >= Number(cfg.skips)) {
      items.push({
        kind: 'site',
        ref_id: s.id,
        name: where,
        days: Number(s.last_skip_days || 0),
        owner: 'manager',
        why: `Skipped ${plural(Number(s.skips), 'time', 'times')} in the last `
          + `${cfg.skip_window_days} days — something about this stop is not working`,
        link: `/sites?q=${encodeURIComponent(s.name)}`,
      });
      continue;
    }
  }

  // --- call-backs that were promised and not made --------------------------
  //
  // A caller told a practice they would ring on a date. Nothing in the app
  // looked at that date again — the queue floats a due call-back to the top,
  // but only until the next call pushes it down, and nothing ever said "this
  // one was promised and never made".
  const callbacks = await db.many(
    `SELECT c.site_id, s.name, s.city, c.callback_on::text AS due,
            ($2::date - c.callback_on) AS late, u.name AS caller
       FROM calls c
       JOIN sites s ON s.id = c.site_id
       LEFT JOIN users u ON u.id = c.user_id
      WHERE c.callback_on IS NOT NULL
        AND c.callback_on < $2::date - $1::int
        AND s.active AND NOT s.do_not_call
        -- nothing since, by anybody: a later call is the call-back, whoever
        -- made it and whatever they logged
        AND NOT EXISTS (
          SELECT 1 FROM calls later
           WHERE later.site_id = c.site_id AND later.called_at > c.called_at
        )
      ORDER BY c.callback_on`,
    [Number(cfg.callback_days), today]
  );
  for (const c of callbacks) {
    items.push({
      kind: 'site',
      ref_id: c.site_id,
      name: c.city ? `${c.name} · ${c.city}` : c.name,
      days: Number(c.late),
      owner: c.caller || 'the caller',
      why: `A call back was promised for ${c.due}, ${plural(Number(c.late), 'day', 'days')} `
        + 'ago, and nobody has rung since',
      link: '/calls',
    });
  }

  // --- booked visits nobody is going to ------------------------------------
  //
  // The practice is expecting somebody. Inside three days that stops being an
  // oversight and becomes a missed appointment.
  const loose = await appointments.unrouted(today, Number(cfg.appointment_days));
  for (const a of loose) {
    const days = Math.max(0, Math.round(
      (Date.parse(`${a.date}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86400000
    ));
    items.push({
      kind: 'appointment',
      ref_id: a.call_id,
      // Which practice, as well as which call. Callers of this list need to be
      // able to tell that this row and their own row about the same practice
      // are the same thing — see the fold-in in src/followups.js.
      site_id: a.site_id,
      name: a.name,
      // sorted by urgency like everything else here, so the one that is today
      // comes above the one that is on Friday
      days: Number(cfg.appointment_days) - days,
      owner: 'manager',
      why: `Booked for ${a.date} at ${a.time} and on nobody's route`,
      link: `/assign?view=routes&date=${a.date}`,
    });
  }

  // --- work assigned to somebody who has left -------------------------------
  //
  // Deactivating a user stops their alerts and their sign-in, and used to
  // leave their diary exactly as it was: a fortnight of routes belonging to
  // somebody who is not coming in. Nothing listed it, so the days arrived,
  // nobody drove them, and the practices on them simply were not visited.
  const orphaned = await db.many(
    `SELECT p.id, p.plan_date::text AS date, u.name AS who,
            count(ps.id)::int AS stops,
            ($1::date - p.plan_date) AS days
       FROM day_plans p
       JOIN users u ON u.id = p.user_id
       LEFT JOIN plan_stops ps ON ps.plan_id = p.id
      WHERE NOT u.active
        AND p.plan_date >= $1::date
        AND NOT EXISTS (
          SELECT 1 FROM plan_stops x WHERE x.plan_id = p.id AND x.status <> 'pending'
        )
      GROUP BY p.id, p.plan_date, u.name
      HAVING count(ps.id) > 0
      ORDER BY p.plan_date`,
    [today]
  );
  for (const p of orphaned) {
    items.push({
      kind: 'plan',
      ref_id: p.id,
      name: `${p.date} · ${plural(p.stops, 'stop', 'stops')}`,
      days: 0,
      owner: 'manager',
      why: `${p.who} is no longer active and still has this day — `
        + 'nobody is going to drive it',
      link: '/assign?view=routes',
    });
  }

  // --- encounters left running ---------------------------------------------
  const running = await db.many(
    `SELECT v.id, v.started_at, s.name AS site_name, u.name AS rep,
            EXTRACT(EPOCH FROM now() - v.started_at) / 3600 AS hours
       FROM visits v
       JOIN sites s ON s.id = v.site_id
       LEFT JOIN users u ON u.id = v.user_id
      WHERE v.status = 'in_progress'
        AND v.started_at < now() - ($1 || ' hours')::interval`,
    [String(Number(cfg.running_hours))]
  );
  for (const v of running) {
    const hours = Math.floor(Number(v.hours));
    items.push({
      kind: 'visit',
      ref_id: v.id,
      name: v.site_name,
      days: Math.floor(hours / 24),
      owner: v.rep || 'the rep who started it',
      why: `An encounter has been running for ${plural(hours, 'hour', 'hours')} — `
        + 'started and never written up',
      link: '/map',
    });
  }

  // Longest stuck first: the top of this list should be the oldest thing
  // nobody has dealt with, because that is the one that will still be here
  // next month if it is not read today.
  items.sort((a, b) => (b.days || 0) - (a.days || 0)
    || String(a.kind).localeCompare(String(b.kind))
    || a.ref_id - b.ref_id);

  const byKind = items.reduce((acc, i) => {
    acc[i.kind] = (acc[i.kind] || 0) + 1;
    return acc;
  }, {});

  return { total: items.length, by_kind: byKind, config: cfg, items };
}

/**
 * Tell a manager when the list grows — once, and only when it got worse.
 *
 * A notice every morning saying the same number is one nobody opens by the
 * second week. The last count is kept in settings so a growth is reported
 * once and the new figure becomes the mark to beat.
 */
async function check({ actorId = null, notify } = {}) {
  const { total } = await list();
  const seen = await db.getSetting('stuck_watch', {});
  const was = Number(seen.count);
  const first = !Number.isFinite(was);
  const grew = !first && total > was;

  await db.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ('stuck_watch', $1, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify({ count: total, at: new Date().toISOString() })]
  );

  if (!grew || !notify) return { total, was: first ? null : was, told: false };

  const managers = await db.many("SELECT id FROM users WHERE active AND role = 'manager'");
  // The number and nothing else. Naming the practices here would turn a daily
  // nudge into a second copy of the screen, and the screen is one tap away.
  await notify.stuckGrew({
    managerIds: managers.map((m) => m.id),
    actorId,
    total,
    added: total - was,
  });
  return { total, was, told: true };
}

// Once a day. The spec says a manager hears about the Stuck list growing
// once a day, and a timer is the only thing that can notice it: nobody opens
// the screen on the days it matters most.
//
// A bare 24-hour interval could not do that. It had no run at boot — rightly,
// because a restart would fire one every deploy — so Render restarting the
// process on every push reset the timer, and on any day with a deploy the
// notice was simply skipped. It also fired at whatever time of day the last
// deploy happened to be.
//
// So: a short interval that asks the clock, the same shape as
// src/daybefore.js. Eight in the morning, business time, once per business
// day, recorded in settings so a restart cannot repeat it or lose it.
const CHECK_MS = 30 * 60 * 1000;
const HOUR = 8;
let timer = null;

function businessHour(tz) {
  const zone = tz || tzone.get();
  return Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: zone, hour: '2-digit', hour12: false,
  }).format(new Date()));
}

function businessDay(tz) {
  const zone = tz || tzone.get();
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

/**
 * The daily run, with its own guard.
 *
 * `force` is for the tests and for a manager pressing the button: it skips
 * the clock and the once-a-day record, because somebody asking is not the
 * timer firing.
 */
async function daily({ notify, force = false } = {}) {
  if (!force && businessHour() !== HOUR) return { skipped: 'not eight yet' };
  const today = businessDay();
  const seen = await db.getSetting('stuck_last_check', {});
  if (!force && seen.date === today) return { skipped: 'already looked today' };
  await db.query(
    `INSERT INTO settings (key, value, updated_at) VALUES ('stuck_last_check', $1, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [JSON.stringify({ date: today, at: new Date().toISOString() })]
  );
  return check({ actorId: null, notify });
}

function start(notify) {
  if (timer) return;
  const run = () => daily({ notify })
    .catch((e) => console.error('stuck check failed:', e.message));
  run();
  timer = setInterval(run, CHECK_MS);
  timer.unref?.();
}

function stop() { if (timer) { clearInterval(timer); timer = null; } }

module.exports = {
  DEFAULTS, config, list, check, daily, start, stop, HOUR, businessHour, businessDay,
};
