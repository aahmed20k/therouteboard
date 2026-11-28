// Scheduling routes ahead — weeks or months of day plans in one go.
//
//   POST /api/schedule/preview     what would be created, nothing written
//   POST /api/schedule/commit      write it
//   GET  /api/schedule             the calendar, grouped into weeks
//   GET  /api/export/schedule.csv  the same thing as a spreadsheet
//   DELETE /api/schedule/:id       drop one planned day
//
//   GET  /api/cycles               the repeating rotations
//   POST /api/cycles/suggest       propose one, from the clusters
//   POST /api/cycles               save it
//   PUT  /api/cycles/:id/slots     change who has which day
//   POST /api/cycles/:id/generate  turn the next few weeks of it into day plans
//   DELETE /api/cycles/:id         stop using it
//
// Preview before commit, the same as the spreadsheet importer: a manager should
// see the whole month before it lands on anyone's phone.
//
// A day that has already started is never overwritten. The test for "started"
// is any stop past pending, which covers a rep who is mid-route right now.

const express = require('express');
const { words: W } = require('../terms');
const zone = require('../zone');
const db = require('../db');
const auth = require('../auth');
const { guardIds } = require('../params');
const { listSites } = require('../siteQuery');
const schedule = require('../schedule');
const { routable } = require('../callqueue');
const appts = require('../appointments');
const { todayIn, isDateString } = require('../clock');
const { plannedStops, planIdsFor } = require('../planned');
const cycles = require('../cycles');
const rotation = require('../rotation');
const { toCsv } = require('./manager');
const notify = require('../notify');
const carryover = require('../carryover');
const scoring = require('../scoring');

const router = express.Router();
guardIds(router);
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const { requireAuth, requirePermission } = auth;

const MAX_WEEKS = 26;   // half a year; beyond that the data is guesswork

function readOptions(body) {
  const b = body || {};
  const start = String(b.start || '').slice(0, 10);
  if (!isDateString(start)) {
    throw Object.assign(new Error('Give a start date as YYYY-MM-DD.'), { status: 400 });
  }
  const weeks = Math.max(1, Math.min(MAX_WEEKS, Number(b.weeks) || 4));
  const days = Array.isArray(b.days) && b.days.length
    ? b.days.map((d) => String(d).slice(0, 3).toLowerCase())
    : ['mon', 'tue', 'wed', 'thu', 'fri'];
  const skip = (Array.isArray(b.skip) ? b.skip : []).filter(isDateString);
  const stopsPerDay = Math.max(1, Math.min(20, Number(b.stops_per_day) || 8));
  const zones = Array.isArray(b.zones) && b.zones.length ? b.zones.map(String) : null;
  return { start, weeks, days, skip, stopsPerDay, zones };
}

async function generate(opts, { excludePlans = [] } = {}) {
  // a practice that told us it does not see reps never goes on a route
  const sites = (await listSites()).filter(routable);
  const base = await db.getSetting('base');
  // Appointments the callers booked inside this horizon. These are kept
  // whatever the scoring says, and they decide which day their practice
  // lands on. See src/appointments.js.
  const last = opts.weeks * 7 + 7;
  const until = new Date(Date.parse(`${opts.start}T12:00:00Z`) + last * 86400000)
    .toISOString().slice(0, 10);
  const appointments = await appts.between(opts.start, until);
  // Stops already on somebody's route — any rep, any day from today on —
  // count as visits on their planned date. Without this, two runs over the
  // same zone hand the same practices to two reps. The days this run is
  // replacing are left out: their stops are about to be deleted, so those
  // practices are free again.
  const today = todayIn();
  const planned = await plannedStops({ today, excludePlans });
  // The groups a day is packed out of. An empty list here is not an error —
  // a database that has never had a cluster rebuild falls back to the old
  // one-zone-a-day rule rather than refusing to plan. See packByCluster.
  const clusters = await db.many(
    'SELECT id, label, lat, lng FROM clusters WHERE active AND lat IS NOT NULL',
  );
  return schedule.buildSchedule(sites, {
    ...opts, today, base, appointments, planned, clusters,
  });
}

async function targetRep(req) {
  const id = Number(req.body?.user_id || req.query?.user_id);
  if (!Number.isInteger(id) || id <= 0) {
    throw Object.assign(new Error('Pick which rep this is for.'), { status: 400 });
  }
  const user = await db.one('SELECT id, name, role, active FROM users WHERE id = $1', [id]);
  if (!user || !user.active) {
    throw Object.assign(new Error('That person is not an active user.'), { status: 400 });
  }
  // reps run routes; so does a working manager. Owners and intake staff do not.
  const runsRoutes = auth.can(user.role, 'plan:read:own') || auth.can(user.role, 'plan:write');
  if (!runsRoutes) {
    throw Object.assign(
      new Error(`${user.name} is ${user.role === 'owner' ? 'an owner' : 'in ' + user.role} and does not run routes.`),
      { status: 400 }
    );
  }
  return user;
}

// Which of these dates already have a plan, and has that day started?
async function existingPlans(userId, dates) {
  if (!dates.length) return new Map();
  const rows = await db.many(
    `SELECT p.id, p.plan_date::text AS plan_date,
            count(ps.id)::int AS stops,
            (count(ps.id) FILTER (WHERE ps.status <> 'pending'))::int AS started
       FROM day_plans p
       LEFT JOIN plan_stops ps ON ps.plan_id = p.id
      WHERE p.user_id = $1 AND p.plan_date = ANY($2::date[])
      GROUP BY p.id, p.plan_date`,
    [userId, dates]
  );
  return new Map(rows.map((r) => [r.plan_date, r]));
}

function decorate(days, existing, replace) {
  return days.map((d) => {
    const prior = existing.get(d.date);
    let action = 'create';
    if (prior) {
      if (prior.started > 0) action = 'skipped-started';
      else if (!replace) action = 'skipped-exists';
      else action = 'replace';
    }
    if (!d.stops.length && action === 'create') action = 'nothing-available';
    return { ...d, action, existing_stops: prior ? prior.stops : 0 };
  });
}

// Who has what, in one line each.
//
// This is the thing the old layout could not show at all: routes were
// assigned on one tab and calls on another, so "is anybody short of work this
// week, and is anybody sitting on work they have not done" was a question you
// answered by opening two screens and holding the first one in your head.
//
// Deliberately forward-looking for reps and backward-looking for callers,
// because that is how the two jobs fail. A rep's problem is an empty diary; a
// caller's is a list that keeps growing.
router.get('/assign/outstanding', requireAuth, requirePermission('plan:write'),
  wrap(async (req, res) => {
    const today = todayIn();
    const reps = await db.many(
      `SELECT u.id, u.name, u.role,
              count(DISTINCT p.id) FILTER (WHERE p.plan_date >= $1::date)::int AS days_ahead,
              count(ps.id) FILTER (WHERE p.plan_date >= $1::date)::int          AS stops_ahead,
              count(ps.id) FILTER (WHERE p.plan_date = $1::date)::int           AS stops_today,
              count(ps.id) FILTER (WHERE p.plan_date = $1::date
                AND ps.status = 'done')::int                                    AS done_today,
              min(p.plan_date) FILTER (WHERE p.plan_date > $1::date)            AS next_day,
              max(p.plan_date)                                                  AS last_day,
              -- Today and tomorrow by name. "4 stops booked" does not answer
              -- "who is already booked": the manager wants to know whether
              -- somebody is already covering Dayton before handing Dayton to
              -- somebody else. Two days is the horizon assignments are made
              -- over; anything beyond that is the diary further down.
              count(ps.id) FILTER (WHERE p.plan_date = $1::date + 1)::int       AS stops_tomorrow,
              max(z.name) FILTER (WHERE p.plan_date = $1::date)                 AS zone_today,
              max(z.name) FILTER (WHERE p.plan_date = $1::date + 1)             AS zone_tomorrow
         FROM users u
         LEFT JOIN day_plans p ON p.user_id = u.id
         LEFT JOIN plan_stops ps ON ps.plan_id = p.id
         LEFT JOIN zones z ON z.id = p.zone_id
        WHERE u.active AND u.role IN ('rep', 'manager')
        GROUP BY u.id, u.name ORDER BY u.name`,
      [today]
    );
    const callers = await db.many(
      // list_size is how many practices are theirs; outstanding is how many of
      // those have not been rung since they were handed over. A caller keeps
      // their list, so the two are different numbers and only the second one
      // is a backlog.
      `SELECT u.id, u.name,
              count(s.id)::int                                            AS list_size,
              count(s.id) FILTER (
                WHERE NOT EXISTS (SELECT 1 FROM calls c2
                                   WHERE c2.site_id = s.id
                                     AND c2.called_at >= s.assigned_at))::int AS outstanding,
              count(s.id) FILTER (WHERE s.assign_due < $1::date)::int      AS overdue,
              min(s.assign_due)                                            AS soonest_due,
              (SELECT count(*)::int FROM calls c
                WHERE c.user_id = u.id
                  AND (c.called_at AT TIME ZONE $2)::date = $1::date)      AS calls_today
         FROM users u
         LEFT JOIN sites s ON s.assigned_to = u.id AND s.active
        WHERE u.active AND u.role = 'caller'
        GROUP BY u.id, u.name ORDER BY u.name`,
      [today, zone.get()]
    );
    res.json({ today, reps, callers });
  }));

// Visits a caller booked that no route covers.
//
// Each row carries the one-tap answer where there is one: a single rep with a
// plan that day in that zone means the stop can go straight on, and the
// screen offers it rather than making somebody rebuild a day.
router.get('/appointments/unrouted', requireAuth, requirePermission('plan:write'),
  wrap(async (req, res) => {
    const days = Math.max(1, Math.min(60, Number(req.query.days) || 14));
    const loose = await appts.unrouted(todayIn(), days);
    const out = [];
    for (const a of loose) {
      // eslint-disable-next-line no-await-in-loop
      const who = await appts.repsFor(a.date, a.zone_id);
      out.push({
        ...a,
        // every plan that day, so a manager with two reps out can still pick
        options: who.map((w) => ({ plan_id: w.plan_id, rep: w.rep, user_id: w.user_id })),
        add_to: who.length === 1 ? { plan_id: who[0].plan_id, rep: who[0].rep } : null,
      });
    }
    res.json({ today: todayIn(), days, items: out });
  }));

router.post('/schedule/preview', requireAuth, requirePermission('plan:write'),
  wrap(async (req, res) => {
    const rep = await targetRep(req);
    const opts = readOptions(req.body);
    const replace = req.body?.replace === true;
    // When this run is going to replace somebody's days, the practices on
    // those days are free again — so they must not be treated as spoken for.
    const dates = schedule.workingDates
      ? schedule.workingDates(opts) : [];
    const freed = replace ? await planIdsFor(rep.id, dates) : [];
    const built = await generate(opts, { excludePlans: freed });
    const existing = await existingPlans(rep.id, built.days.map((d) => d.date));
    const days = decorate(built.days, existing, replace);
    res.json({
      rep: { id: rep.id, name: rep.name },
      options: opts,
      replace,
      summary: {
        ...built.summary,
        will_create: days.filter((d) => d.action === 'create').length,
        will_replace: days.filter((d) => d.action === 'replace').length,
        skipped: days.filter((d) => String(d.action).startsWith('skipped')).length,
      },
      weeks: schedule.byWeek(days),
      unused: built.unused.slice(0, 40),
      unused_total: built.unused.length,
      // Practices a rule kept off the schedule, with the rule named. A silent
      // exclusion is worse than a bad stop: this is the half of the feature
      // that stops "it just never scheduled them" being a thing anyone has to
      // discover for themselves.
      held: built.held.slice(0, 40),
      held_total: built.held.length,
      // Practices another route already has, with the rep and the date. The
      // difference between "the territory is exhausted" and "Rita has these
      // on Thursday" is the whole reason a thin week is or is not a problem.
      already_planned: built.already_planned.slice(0, 40),
      already_planned_total: built.already_planned.length,
    });
  }));

router.post('/schedule/commit', requireAuth, requirePermission('plan:write'),
  wrap(async (req, res) => {
    const rep = await targetRep(req);
    const opts = readOptions(req.body);
    const replace = req.body?.replace === true;
    const dates = schedule.workingDates ? schedule.workingDates(opts) : [];
    const freed = replace ? await planIdsFor(rep.id, dates) : [];
    const built = await generate(opts, { excludePlans: freed });
    const existing = await existingPlans(rep.id, built.days.map((d) => d.date));
    const days = decorate(built.days, existing, replace);

    const zoneRows = await db.many('SELECT id, name FROM zones');
    const zoneId = new Map(zoneRows.map((z) => [z.name, z.id]));

    const written = await db.tx(async (client) => {
      let created = 0, replaced = 0, stops = 0;
      const replacedDates = [];
      for (const d of days) {
        if (d.action !== 'create' && d.action !== 'replace') continue;
        let planId;
        if (d.action === 'replace') {
          planId = existing.get(d.date).id;
          await client.query('DELETE FROM plan_stops WHERE plan_id = $1', [planId]);
          await client.query('UPDATE day_plans SET zone_id = $2, created_by = $3 WHERE id = $1',
            [planId, zoneId.get(d.zone) || null, req.user.id]);
          replaced++;
          replacedDates.push(d.date);
        } else {
          const ins = await client.query(
            `INSERT INTO day_plans (user_id, plan_date, zone_id, created_by)
             VALUES ($1,$2,$3,$4) RETURNING id`,
            [rep.id, d.date, zoneId.get(d.zone) || null, req.user.id]
          );
          planId = ins.rows[0].id;
          created++;
        }
        for (let i = 0; i < d.stops.length; i++) {
          await client.query(
            'INSERT INTO plan_stops (plan_id, site_id, seq) VALUES ($1,$2,$3)',
            [planId, d.stops[i].id, i + 1]
          );
          stops++;
        }
      }
      return { created, replaced, stops, replacedDates };
    });

    // A rebuilt day is a different day. The rep is told once per date rather
    // than once per stop, because a notice per stop is how a phone becomes
    // something people put face down.
    for (const date of written.replacedDates || []) {
      // eslint-disable-next-line no-await-in-loop
      await notify.dayChanged({
        userId: rep.id, actorId: req.user.id, date, what: 'rebuilt',
      });
    }

    res.status(201).json({
      ok: true,
      rep: { id: rep.id, name: rep.name },
      ...written,
      skipped: days.filter((d) => String(d.action).startsWith('skipped')).length,
      from: built.summary.first_date,
      to: built.summary.last_date,
      // A thin week is not the same as an exhausted territory, and a commit
      // that comes back with three stops should say which it was.
      already_planned: built.already_planned.slice(0, 20),
      already_planned_total: built.already_planned.length,
    });
  }));

// The calendar as it stands, for reading and for the CSV.
async function scheduleRows(fromDate, toDate, userId) {
  return db.many(
    `SELECT p.id AS plan_id, p.plan_date::text AS date, u.id AS rep_id, u.name AS rep,
            z.name AS zone, ps.seq, s.id AS site_id, s.name AS site, s.addr, s.city,
            s.zip, s.phone, s.tier, s.n_ig, s.best_window, ps.status
       FROM day_plans p
       JOIN users u ON u.id = p.user_id
       LEFT JOIN zones z ON z.id = p.zone_id
       LEFT JOIN plan_stops ps ON ps.plan_id = p.id
       LEFT JOIN sites s ON s.id = ps.site_id
      WHERE p.plan_date >= $1::date AND p.plan_date <= $2::date
        AND ($3::int IS NULL OR u.id = $3::int)
      ORDER BY p.plan_date, u.name, ps.seq`,
    [fromDate, toDate, userId]
  );
}

// Visits a caller booked that no route goes to.
//
// A booking and a route are different records: the caller promises a day, the
// manager builds the day. Booked read only day_plans, so a practice expecting
// somebody on Wednesday with nobody routed there showed as "0 planned days —
// nothing in this window", which is true of routes and the opposite of the
// truth the manager needed.
//
// The calendar has carried this for a while — it marks such a booking "nobody
// is routed there" — so this is the same fact reaching the screen whose job is
// to act on it.
async function unroutedBookings(fromDate, toDate) {
  return db.many(
    `SELECT c.id,
            (c.appointment_at AT TIME ZONE $3)::date::text AS date,
            to_char(c.appointment_at AT TIME ZONE $3, 'HH24:MI') AS at,
            s.id AS site_id, s.name AS site, s.city, s.tier,
            u.name AS booked_by
       FROM calls c
       JOIN sites s ON s.id = c.site_id
       LEFT JOIN users u ON u.id = c.user_id
      WHERE c.appointment_at IS NOT NULL
        AND (c.appointment_at AT TIME ZONE $3)::date BETWEEN $1::date AND $2::date
        AND NOT EXISTS (
          SELECT 1 FROM plan_stops ps
            JOIN day_plans p ON p.id = ps.plan_id
           WHERE ps.site_id = s.id
             AND p.plan_date = (c.appointment_at AT TIME ZONE $3)::date
        )
      ORDER BY c.appointment_at`,
    [fromDate, toDate, zone.get()]
  );
}

function range(req) {
  const from = isDateString(req.query.from) ? req.query.from : todayIn();
  const to = isDateString(req.query.to) ? req.query.to : schedule.addDays(from, 56);
  const userId = /^\d+$/.test(String(req.query.user_id || '')) ? Number(req.query.user_id) : null;
  return { from, to, userId };
}

router.get('/schedule', requireAuth, requirePermission('plan:read:all'),
  wrap(async (req, res) => {
    const { from, to, userId } = range(req);
    const rows = await scheduleRows(from, to, userId);

    const byDay = new Map();
    for (const r of rows) {
      const key = `${r.date}|${r.rep_id}`;
      if (!byDay.has(key)) {
        byDay.set(key, {
          plan_id: r.plan_id, date: r.date, rep_id: r.rep_id, rep: r.rep,
          zone: r.zone, stops: [], done: 0,
        });
      }
      if (r.site_id) {
        byDay.get(key).stops.push({
          seq: r.seq, site_id: r.site_id, name: r.site, city: r.city,
          tier: r.tier, n_ig: r.n_ig, status: r.status, best_window: r.best_window,
        });
        if (r.status === 'done') byDay.get(key).done++;
      }
    }
    const days = [...byDay.values()];
    // Only when the whole board is in view. Filtered to one rep, "nobody is
    // routed there" is not a statement about that rep.
    const unrouted = userId ? [] : await unroutedBookings(from, to);
    res.json({
      from, to,
      today: todayIn(),
      weeks: schedule.byWeek(days),
      unrouted,
      totals: {
        days: days.length,
        stops: days.reduce((t, d) => t + d.stops.length, 0),
        reps: new Set(days.map((d) => d.rep_id)).size,
        unrouted: unrouted.length,
      },
    });
  }));

router.get('/export/schedule.csv', requireAuth, requirePermission('plan:read:all'),
  wrap(async (req, res) => {
    const { from, to, userId } = range(req);
    const rows = (await scheduleRows(from, to, userId)).filter((r) => r.site_id);
    const csv = toCsv(
      rows.map((r) => ({
        ...r,
        weekday: new Date(r.date + 'T12:00:00Z').toLocaleDateString('en-US', {
          weekday: 'long', timeZone: 'UTC',
        }),
      })),
      [
        { key: 'date', label: 'Date' }, { key: 'weekday', label: 'Day' },
        { key: 'rep', label: 'Rep' }, { key: 'zone', label: 'Zone' },
        { key: 'seq', label: 'Stop #' }, { key: 'site', label: 'Site' },
        { key: 'addr', label: 'Address' }, { key: 'city', label: 'City' },
        { key: 'zip', label: 'ZIP' }, { key: 'phone', label: 'Phone' },
        { key: 'tier', label: 'Tier' }, { key: 'n_ig', label: `${W().Contacts} on ${require('../lines').name(require('../lines').primary())}` },
        { key: 'best_window', label: 'Best window' }, { key: 'status', label: 'Status' },
      ]
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition',
      `attachment; filename="routeboard-schedule-${from}-to-${to}.csv"`);
    res.send(csv);
  }));

// Drop a planned day. Refuses once the day has started, so a rep mid-route
// cannot have the ground taken out from under them.
router.delete('/schedule/:id', requireAuth, requirePermission('plan:write'),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const plan = await db.one(
      `SELECT p.id, p.user_id, p.plan_date::text AS plan_date,
              (SELECT count(*) FROM plan_stops ps
                WHERE ps.plan_id = p.id AND ps.status <> 'pending')::int AS started
         FROM day_plans p WHERE p.id = $1`, [id]
    );
    if (!plan) return res.status(404).json({ error: 'No such planned day.' });

    // A day the rep has already worked is not a plan any more, it is a record
    // of where somebody went. It is still deletable — a day built for the
    // wrong person, or a route that was abandoned, has to be removable or it
    // sits in the diary for ever — but not by accident. The first attempt
    // says what would go and asks again.
    //
    // What goes: the planned day, its stops, and that day's GPS trail. What
    // stays: every visit. A visit keeps its own record of the practice, the
    // debrief and the time inside, and the foreign keys are written to let go
    // of the plan rather than follow it down, so the history of what happened
    // survives the deletion of the plan it happened under.
    if (plan.started > 0 && !req.body?.force) {
      return res.status(409).json({
        error: `${plan.started === 1 ? 'One stop has' : `${plan.started} stops have`} `
          + 'already been worked on that day.',
        needs_confirm: true,
        started: plan.started,
        keeps_visits: true,
      });
    }

    await db.query('DELETE FROM day_plans WHERE id = $1', [id]);
    // Adding stops told them; taking the whole day away did not. A rep who
    // looked at their week on Sunday and drove to an empty Tuesday had no way
    // of knowing it was dropped on Monday.
    await notify.dayChanged({
      userId: plan.user_id,
      actorId: req.user.id,
      date: plan.plan_date,
      what: 'removed',
    });
    res.json({ ok: true, removed: plan.plan_date, was_started: plan.started > 0 });
  }));

// Stops on a route that has finished and never happened.
//
// A day plan is a statement about a day, and when the day ends the statement
// is final. Stops left pending in one are the stops nobody got to — and they
// were, until now, completely silent. Nobody was ever told. The route table
// still showed the day as it was planned, the practices quietly stayed due,
// and the only trace was a stop row with status 'pending' on a date in the
// past.
//
// The practices themselves are fine: an unvisited stop never updates a site's
// last-visit date, so the site stays due, and the route builder only looks at
// stops from today onwards, so it is free to plan the practice again
// tomorrow. They come back on their own. What was missing is anybody knowing
// it happened — and a rep who misses six stops a week is a thing to ask
// about, which is not visible one practice at a time.
//
// Grouped by the day and the person, because that is the unit of the
// question. 'skipped' stops are deliberately not here: a skip is a rep saying
// what went wrong, which is the opposite of silence.
router.get('/plans/missed', requireAuth, requirePermission('plan:read:all'),
  wrap(async (req, res) => {
    const days = Math.max(1, Math.min(90, Number(req.query.days) || 14));
    const seen = req.query.seen === '1';
    const rows = await db.many(
      `SELECT p.id AS plan_id, p.plan_date::text AS date, p.user_id,
              u.name AS person, z.name AS zone, a.acked_at,
              count(*) FILTER (WHERE ps.status = 'pending')::int  AS missed,
              count(*) FILTER (WHERE ps.status = 'done')::int     AS done,
              count(*) FILTER (WHERE ps.status = 'skipped')::int  AS skipped,
              count(*)::int                                       AS planned,
              json_agg(json_build_object('site_id', s.id, 'name', s.name, 'city', s.city)
                       ORDER BY ps.seq)
                FILTER (WHERE ps.status = 'pending')              AS sites
         FROM day_plans p
         JOIN plan_stops ps ON ps.plan_id = p.id
         JOIN sites s ON s.id = ps.site_id
         JOIN users u ON u.id = p.user_id
         LEFT JOIN zones z ON z.id = p.zone_id
         LEFT JOIN plan_acks a ON a.plan_id = p.id
        WHERE p.plan_date < $1::date AND p.plan_date >= $1::date - $2::int
          AND ($3::bool OR a.plan_id IS NULL)
        GROUP BY p.id, p.plan_date, p.user_id, u.name, z.name, a.acked_at
       HAVING count(*) FILTER (WHERE ps.status = 'pending') > 0
        ORDER BY p.plan_date DESC, u.name`,
      [todayIn(), days, seen]
    );
    // How many have been put away lately, so the link that reopens them can
    // say what it will show. Nothing is deleted by acknowledging; a manager
    // who wants last week's short days back can have them.
    const acked = Number((await db.one(
      `SELECT count(*)::int AS n FROM plan_acks a
         JOIN day_plans p ON p.id = a.plan_id
        WHERE p.plan_date >= $1::date - $2::int`,
      [todayIn(), days]
    ) || {}).n || 0);
    res.json({
      days,
      items: rows,
      acked,
      showing_acked: seen,
      total: rows.reduce((a, r) => a + r.missed, 0),
    });
  }));

// Seen it. The day keeps every stop it had and the practices stay in the
// pool exactly as they were — this records that a person read the notice, so
// a list of short days can shrink instead of only ever growing.
router.post('/plans/:id/ack', requireAuth, requirePermission('plan:write'),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Which day?' });
    const plan = await db.one('SELECT id FROM day_plans WHERE id = $1', [id]);
    if (!plan) return res.status(404).json({ error: 'No such day.' });
    await db.query(
      `INSERT INTO plan_acks (plan_id, acked_by, note) VALUES ($1, $2, $3)
       ON CONFLICT (plan_id) DO UPDATE SET acked_by = $2, acked_at = now(), note = $3`,
      [id, req.user.id, (req.body && String(req.body.note || '').slice(0, 300)) || null]
    );
    return res.json({ ok: true });
  }));

// Put one back on the list, for the manager who cleared it too quickly.
router.delete('/plans/:id/ack', requireAuth, requirePermission('plan:write'),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Which day?' });
    await db.query('DELETE FROM plan_acks WHERE plan_id = $1', [id]);
    return res.json({ ok: true });
  }));

// Every short day in the window at once, for the manager who has been away
// and is looking at a fortnight of them.
router.post('/plans/missed/ack-all', requireAuth, requirePermission('plan:write'),
  wrap(async (req, res) => {
    const days = Math.max(1, Math.min(90, Number(req.body && req.body.days) || 14));
    const r = await db.query(
      `INSERT INTO plan_acks (plan_id, acked_by)
       SELECT p.id, $3 FROM day_plans p
         JOIN plan_stops ps ON ps.plan_id = p.id
        WHERE p.plan_date < $1::date AND p.plan_date >= $1::date - $2::int
        GROUP BY p.id
       HAVING count(*) FILTER (WHERE ps.status = 'pending') > 0
       ON CONFLICT (plan_id) DO NOTHING`,
      [todayIn(), days, req.user.id]
    );
    return res.json({ ok: true, acked: r.rowCount });
  }));

// ------------------------------------------------------------------ leads ----
//
// What to do with a practice a caller marked worth a visit, when putting it
// on a route is not the answer. A lead an hour outside the zone being routed
// today does not fit anybody's day, and before this the only button said
// "Add to a route".

const LEAD_ACTIONS = ['priority', 'dismissed', 'assigned', 'intake'];

router.post('/leads/:id/action', requireAuth, requirePermission('plan:write'),
  wrap(async (req, res) => {
    const siteId = Number(req.params.id);
    const b = req.body || {};
    const action = String(b.action || '');
    if (!Number.isInteger(siteId) || siteId <= 0) {
      return res.status(400).json({ error: `Which ${W().office}?` });
    }
    if (!LEAD_ACTIONS.includes(action)) {
      return res.status(400).json({ error: 'No such action.' });
    }
    const reason = String(b.reason || '').slice(0, 300).trim() || null;
    // A dismissal is the one that ends with nobody ever going, so it is the
    // one that has to say why.
    if (action === 'dismissed' && !reason) {
      return res.status(400).json({ error: 'Say why, however briefly.' });
    }
    const site = await db.one('SELECT id FROM sites WHERE id = $1 AND active', [siteId]);
    if (!site) return res.status(404).json({ error: `No such ${W().office}.` });

    let assignedTo = null;
    if (action === 'assigned') {
      assignedTo = Number(b.assigned_to);
      const who = await db.one('SELECT id FROM users WHERE id = $1 AND active', [assignedTo]);
      if (!who) return res.status(400).json({ error: 'No such person.' });
    }
    if (action === 'intake') {
      // Intake is a job, not a person, so the manager picks neither. If one
      // person holds it, it goes to them and lands on their screen like any
      // other task; if several do, or none, it stays unowned and shows as
      // intake's on the manager's list rather than being given to whoever
      // happened to be created first.
      const they = await db.many(
        "SELECT id FROM users WHERE role = 'intake' AND active ORDER BY id"
      );
      assignedTo = they.length === 1 ? they[0].id : null;
    }

    await db.tx(async (client) => {
      // One open decision at a time. Marking a lead priority after
      // dismissing it should replace the dismissal, not sit beside it and
      // leave two screens disagreeing about what was decided.
      await client.query(
        'UPDATE lead_actions SET closed_at = now(), closed_by = $2 '
        + 'WHERE site_id = $1 AND closed_at IS NULL',
        [siteId, req.user.id]
      );
      await client.query(
        `INSERT INTO lead_actions (site_id, action, assigned_to, due_on, reason, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [siteId, action, assignedTo, b.due_on || null, reason, req.user.id]
      );
      // Dismissing takes it off the caller's list too. Leaving the flag set
      // would put it straight back on the screen it was just taken off.
      if (action === 'dismissed') {
        await client.query(
          "UPDATE sites SET lead = 'none', updated_at = now() WHERE id = $1",
          [siteId]
        );
      }
    });
    return res.json({ ok: true, action });
  }));

// Done. The person it was handed to says so, and it leaves their list.
//
// Theirs to close, not only the manager's: the whole point of handing it
// over was that somebody else is doing it, and making them ask for it to be
// ticked off puts the work back on the person who delegated.
router.post('/leads/task/:id/done', requireAuth, wrap(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Which task?' });
  const t = await db.one(
    'SELECT id, assigned_to FROM lead_actions WHERE id = $1 AND closed_at IS NULL',
    [id]
  );
  if (!t) return res.status(404).json({ error: 'No such task.' });
  const mine = Number(t.assigned_to) === Number(req.user.id);
  if (!mine && !auth.can(req.user.role, 'plan:write')) {
    return res.status(403).json({ error: 'That one is not yours.' });
  }
  await db.query(
    'UPDATE lead_actions SET closed_at = now(), closed_by = $2 WHERE id = $1',
    [id, req.user.id]
  );
  return res.json({ ok: true });
}));

// Undo. Reopening is deliberately the same shape as taking the action.
router.delete('/leads/:id/action', requireAuth, requirePermission('plan:write'),
  wrap(async (req, res) => {
    const siteId = Number(req.params.id);
    if (!Number.isInteger(siteId) || siteId <= 0) {
      return res.status(400).json({ error: `Which ${W().office}?` });
    }
    await db.query(
      'UPDATE lead_actions SET closed_at = now(), closed_by = $2 '
      + 'WHERE site_id = $1 AND closed_at IS NULL',
      [siteId, req.user.id]
    );
    return res.json({ ok: true });
  }));

// ------------------------------------------------------------- rotations ----
//
// A cycle is a few weeks of working days that repeats. See src/rotation.js for
// the arithmetic and src/cycles.js for the storage; what lives here is turning
// one into actual day plans, which is deliberately a thing a manager presses
// rather than something that happens quietly in the background.

const WEEKDAY_NAMES = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday',
  'Friday', 'Saturday', 'Sunday'];

router.get('/cycles', requireAuth, requirePermission('plan:read:all'),
  wrap(async (req, res) => {
    const kind = ['routes', 'calls'].includes(req.query.kind) ? req.query.kind : null;
    const all = await cycles.list({ kind });
    // The clusters themselves, so a screen can name a slot's patch of map
    // without a second round trip.
    const cl = await db.many(
      'SELECT id, label, n_sites FROM clusters WHERE active ORDER BY label',
    );
    res.json({ cycles: all, clusters: cl, today: todayIn() });
  }));

/**
 * Propose a rotation without saving it.
 *
 * Hand-assigning forty-odd clusters to fifteen working days is not a thing
 * anybody does twice, so the app deals them out and the manager edits what
 * comes back.
 */
router.post('/cycles/suggest', requireAuth, requirePermission('plan:write'),
  wrap(async (req, res) => {
    const b = req.body || {};
    const weeks = Math.min(8, Math.max(1, Number(b.weeks) || 3));
    const perDay = Math.min(60, Math.max(1, Number(b.per_day) || 8));
    const days = Array.isArray(b.days) && b.days.length
      ? b.days.map(Number).filter((n) => n >= 1 && n <= 7)
      : [1, 2, 3, 4, 5];
    const people = Array.isArray(b.user_ids) ? b.user_ids.map(Number).filter(Boolean) : [];

    const clusters = await db.many(
      `SELECT id, label, lat, lng, n_sites FROM clusters
        WHERE active AND lat IS NOT NULL ORDER BY id`,
    );
    // One slot per working day per person: two reps on a three-week cycle of
    // five days is thirty slots, and each gets its own patch of map.
    const slotCount = weeks * days.length * Math.max(1, people.length);
    const dealt = rotation.dealClusters(clusters, slotCount, perDay);

    const slots = [];
    let n = 0;
    for (let w = 0; w < weeks; w++) {
      for (const weekday of days) {
        for (const user of (people.length ? people : [null])) {
          const got = dealt[n] || [];
          n += 1;
          slots.push({
            week: w,
            weekday,
            weekday_name: WEEKDAY_NAMES[weekday],
            user_id: user,
            cluster_ids: got.map((c) => c.id),
            clusters: got.map((c) => ({ id: c.id, label: c.label, n_sites: c.n_sites })),
            practices: got.reduce((t, c) => t + (Number(c.n_sites) || 0), 0),
          });
        }
      }
    }
    res.json({
      weeks, per_day: perDay, days, slots,
      // What the rotation does and does not cover, said plainly: a manager
      // should not have to count up the slots to find out that a fortnightly
      // cycle cannot reach the whole territory at six stops a day.
      covered: slots.reduce((t, s) => t + s.practices, 0),
      territory: clusters.reduce((t, c) => t + (Number(c.n_sites) || 0), 0),
    });
  }));

router.post('/cycles', requireAuth, requirePermission('plan:write'),
  wrap(async (req, res) => {
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 80);
    if (!name) return res.status(400).json({ error: 'Give the rotation a name.' });
    if (!isDateString(b.anchor)) {
      return res.status(400).json({ error: 'That start date is not a date.' });
    }
    const kind = b.kind === 'calls' ? 'calls' : 'routes';
    const weeks = Math.min(8, Math.max(1, Number(b.weeks) || 3));
    const perDay = Math.min(60, Math.max(1, Number(b.per_day) || 8));
    const slots = Array.isArray(b.slots) ? b.slots : [];
    const row = await cycles.create({
      name, kind, weeks, perDay, by: req.user.id,
      // Reckoned from the Monday of whatever date was given, so the rotation
      // lines up with weeks rather than starting mid-week and rolling over on
      // a Wednesday for ever after.
      anchor: rotation.mondayOf(b.anchor),
      slots: slots.map((s) => ({
        week: Math.max(0, Number(s.week) || 0),
        weekday: Math.min(7, Math.max(1, Number(s.weekday) || 1)),
        user_id: s.user_id == null ? null : Number(s.user_id),
        cluster_ids: Array.isArray(s.cluster_ids) ? s.cluster_ids.map(Number) : [],
      })),
    });
    res.status(201).json(await cycles.get(row.id));
  }));

router.put('/cycles/:id/slots', requireAuth, requirePermission('plan:write'),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const found = await cycles.get(id);
    if (!found) return res.status(404).json({ error: 'No such rotation.' });
    const slots = Array.isArray(req.body?.slots) ? req.body.slots : [];
    await cycles.setSlots(id, slots.map((s) => ({
      week: Math.max(0, Number(s.week) || 0),
      weekday: Math.min(7, Math.max(1, Number(s.weekday) || 1)),
      user_id: s.user_id == null ? null : Number(s.user_id),
      cluster_ids: Array.isArray(s.cluster_ids) ? s.cluster_ids.map(Number) : [],
    })));
    res.json(await cycles.get(id));
  }));

router.delete('/cycles/:id', requireAuth, requirePermission('plan:write'),
  wrap(async (req, res) => {
    const found = await cycles.get(Number(req.params.id));
    if (!found) return res.status(404).json({ error: 'No such rotation.' });
    res.json(await cycles.remove(Number(req.params.id)));
  }));

/**
 * Turn the next stretch of a rotation into real day plans.
 *
 * Preview by default. A rotation that silently wrote routes weeks ahead is how
 * somebody ends up driving a day nobody ever looked at, so writing takes
 * `commit: true` and the preview comes back first either way.
 *
 * Which practices land on a day is decided here, now — not when the rotation
 * was set up. The slot fixes the patch of map; who is due in it is read fresh
 * off the cadences every time, which is what keeps a tier A practice on a
 * fortnightly rhythm inside a three-week rotation.
 */
// The rotation as a calendar, not as a pattern.
//
// The rotation screen showed the template: which weekday in which week of the
// cycle belongs to whom, and how many clusters are on it. True, and not the
// thing a manager wants to look at. "Every third Tuesday Sam has the north
// end" does not answer "is the first week of December any good" — for that
// you need the days themselves, with the stops that landed on them and what
// they cost.
//
// So this returns the planned days in a date range, a cell per day, with the
// four numbers that decide whether a day is worth driving: how many stops,
// how far, how many are appointments somebody agreed to, and how many are
// practices carried over from a day that missed them.
//
// Miles are worked out here rather than stored. A day's mileage changes every
// time a stop is added, moved or skipped, and a stored figure would be wrong
// within a day of being written — which is worse than no figure, because
// nobody would know it was wrong.
router.get('/schedule/grid', requireAuth, requirePermission('plan:read:all'),
  wrap(async (req, res) => {
    const from = isDateString(req.query.from) ? req.query.from : todayIn();
    const weeks = Math.min(12, Math.max(1, Number(req.query.weeks) || 4));
    // Start on the Monday of the week `from` falls in, so the grid is weeks
    // rather than a ribbon of days starting on a Wednesday.
    const start = await db.one(
      "SELECT date_trunc('week', $1::date)::date::text AS d", [from]
    );
    const monday = start.d;
    const until = await db.one(
      'SELECT ($1::date + $2::int)::date::text AS d', [monday, weeks * 7 - 1]
    );

    const base = await db.getSetting('base');
    const routing = await db.getSetting('routing', { long_day_miles: 120 });
    const longDay = Number(routing.long_day_miles) || 120;

    const rows = await db.many(
      `SELECT p.id, p.plan_date::text AS date, p.user_id, u.name AS user_name,
              p.cycle_id, cl.label AS cluster,
              count(ps.id)::int AS stops,
              (count(ps.id) FILTER (WHERE ps.status = 'done'))::int AS done,
              (count(ps.id) FILTER (WHERE ps.status = 'skipped'))::int AS skipped,
              (count(ps.id) FILTER (WHERE ps.anchor_at IS NOT NULL))::int AS booked,
              (count(ps.id) FILTER (WHERE ps.carried_over))::int AS carried
         FROM day_plans p
         JOIN users u ON u.id = p.user_id
         LEFT JOIN clusters cl ON cl.id = p.cluster_id
         LEFT JOIN plan_stops ps ON ps.plan_id = p.id
        WHERE p.plan_date BETWEEN $1::date AND $2::date
        GROUP BY p.id, p.plan_date, p.user_id, u.name, p.cycle_id, cl.label
        ORDER BY p.plan_date, u.name`,
      [monday, until.d]
    );

    // The stops of every day in one query rather than one query per day: a
    // four-week grid for three reps is sixty days, and sixty round trips to
    // measure sixty routes is how a screen takes a quarter of a minute.
    const stopRows = rows.length ? await db.many(
      `SELECT ps.plan_id, s.id, s.lat, s.lng, s.cluster_id, cl.label AS cluster
         FROM plan_stops ps
         JOIN sites s ON s.id = ps.site_id
         LEFT JOIN clusters cl ON cl.id = s.cluster_id
        WHERE ps.plan_id = ANY($1::int[])
        ORDER BY ps.plan_id, ps.seq`,
      [rows.map((r) => r.id)]
    ) : [];
    const byPlan = new Map();
    for (const s of stopRows) {
      if (!byPlan.has(s.plan_id)) byPlan.set(s.plan_id, []);
      byPlan.get(s.plan_id).push(s);
    }

    const days = rows.map((r) => {
      const stops = byPlan.get(r.id) || [];
      const placed = stops.filter((s) => s.lat != null && s.lng != null);
      const legs = base && placed.length ? scoring.routeLegs(base, placed) : null;
      const miles = legs ? Math.round(legs.totalMiles) : null;
      // A day with no cluster recorded against it — one built by hand, or by
      // a rotation slot covering two clusters — is still a day in a place.
      // Name it after wherever most of its stops are rather than leaving the
      // cell blank, and the grid reads the same for every way of building a
      // day.
      let cluster = r.cluster;
      if (!cluster && stops.length) {
        const tally = new Map();
        for (const s of stops) {
          if (s.cluster) tally.set(s.cluster, (tally.get(s.cluster) || 0) + 1);
        }
        const top = [...tally.entries()].sort((a, b) => b[1] - a[1]
          || String(a[0]).localeCompare(String(b[0])))[0];
        if (top) cluster = tally.size > 1 ? `${top[0]} +${tally.size - 1}` : top[0];
      }
      return {
        plan_id: r.id,
        date: r.date,
        user_id: r.user_id,
        user_name: r.user_name,
        from_rotation: r.cycle_id != null,
        cluster: cluster || null,
        stops: r.stops,
        done: r.done,
        skipped: r.skipped,
        booked: r.booked,
        carried: r.carried,
        miles,
        long_day: miles != null && miles > longDay,
      };
    });

    // What is waiting, under the grid. Both are the same kind of problem —
    // work that exists and has no day to sit on — and both have been
    // invisible until somebody went looking for them.
    const carrying = await carryover.list({ today: todayIn() });
    // Booked visits with no route under them, over the same window. These
    // are the ones a caller agreed to and nobody has planned a day around;
    // the grid is the only screen where that is obvious, because it is the
    // only screen showing the days they should be on.
    const loose = await appts.unrouted(monday, weeks * 7 - 1);

    res.json({
      from: monday,
      to: until.d,
      weeks,
      long_day_miles: longDay,
      days,
      carrying,
      unplanned: loose,
    });
  }));

router.post('/cycles/:id/generate', requireAuth, requirePermission('plan:write'),
  wrap(async (req, res) => {
    const cycle = await cycles.get(Number(req.params.id));
    if (!cycle) return res.status(404).json({ error: 'No such rotation.' });
    if (cycle.kind !== 'routes') {
      return res.status(400).json({ error: 'Only a route rotation builds day plans.' });
    }
    const b = req.body || {};
    const from = isDateString(b.from) ? b.from : todayIn();
    const days = Math.min(90, Math.max(1, Number(b.days) || cycle.weeks * 7));
    const commit = b.commit === true;

    const base = await db.getSetting('base');
    const today = todayIn();
    const allSites = (await listSites()).filter(routable);
    const clusters = await db.many(
      'SELECT id, label, lat, lng FROM clusters WHERE active AND lat IS NOT NULL',
    );
    const clusterName = new Map(clusters.map((c) => [c.id, c.label]));

    const until = new Date(Date.parse(`${from}T12:00:00Z`) + (days + 7) * 86400000)
      .toISOString().slice(0, 10);
    const appointments = await appts.between(from, until);

    // Practices already spoken for, so two rotations — or a rotation and a
    // hand-built day — cannot send two reps to the same door.
    const planned = await plannedStops({ today, excludePlans: [] });
    const spoken = new Set([...planned.keys()]);

    const out = [];
    for (const d of rotation.datesIn(cycle, from, days)) {
      if (d.date < today) continue;
      const slots = cycle.slots.filter((s) => s.week === d.week && s.weekday === d.weekday);
      for (const slot of slots) {
        if (!slot.user_id) continue;
        const want = new Set(slot.cluster_ids || []);
        const pool = allSites.filter((s) => want.has(s.cluster_id) && !spoken.has(s.id));
        const built = schedule.buildSchedule(pool, {
          start: d.date,
          weeks: 1,
          days: [rotation.DOW_NAME ? rotation.DOW_NAME[d.weekday % 7] : d.dow],
          stopsPerDay: cycle.per_day,
          today,
          base,
          appointments,
          planned,
          clusters,
        });
        const day = (built.days || []).find((x) => x.date === d.date)
          || { date: d.date, stops: [] };
        for (const s of day.stops) spoken.add(s.id);
        out.push({
          date: d.date,
          week: d.week,
          weekday: d.weekday,
          weekday_name: WEEKDAY_NAMES[d.weekday],
          user_id: slot.user_id,
          user_name: slot.user_name,
          clusters: (slot.cluster_ids || []).map((id) => clusterName.get(id) || `#${id}`),
          // Which cluster this day IS, where there is one answer to that.
          //
          // A slot usually names one patch of map, and recording it is what
          // lets a caller be told "a rep is in Mason on the 8th" — and lets
          // the day's header say where the day is, rather than leaving it to
          // be guessed from the stops. A slot naming two clusters has no
          // single answer, so it records none rather than picking the first
          // and being wrong half the time.
          cluster_id: (slot.cluster_ids || []).length === 1 ? slot.cluster_ids[0] : null,
          stops: day.stops.map((s) => ({
            id: s.id, name: s.name, city: s.city, cluster_id: s.cluster_id,
            appointment: s.appointment || null,
          })),
          miles: day.miles ?? null,
          day_minutes: day.day_minutes ?? null,
        });
      }
    }

    let written = 0;
    if (commit) {
      written = await db.tx(async (c) => {
        let n = 0;
        for (const day of out) {
          if (!day.stops.length) continue;
          // A day somebody has already started is never rewritten. The rest of
          // the app has the same rule; a rotation must not be the exception
          // that pulls the route out from under a rep mid-morning.
          const existing = await c.query(
            `SELECT p.id, count(ps.id) FILTER (WHERE ps.status <> 'pending')::int AS started
               FROM day_plans p LEFT JOIN plan_stops ps ON ps.plan_id = p.id
              WHERE p.user_id = $1 AND p.plan_date = $2
              GROUP BY p.id`,
            [day.user_id, day.date],
          );
          let planId;
          if (existing.rows.length) {
            if (existing.rows[0].started > 0) { day.skipped = 'already under way'; continue; }
            planId = existing.rows[0].id;
            await c.query('DELETE FROM plan_stops WHERE plan_id = $1', [planId]);
            await c.query(
              `UPDATE day_plans SET created_by = $2, cycle_id = $3, cycle_week = $4,
                      cluster_id = $5
                WHERE id = $1`,
              [planId, req.user.id, cycle.id, day.week, day.cluster_id],
            );
          } else {
            const ins = await c.query(
              `INSERT INTO day_plans (user_id, plan_date, created_by, cycle_id, cycle_week,
                                      cluster_id)
               VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
              [day.user_id, day.date, req.user.id, cycle.id, day.week, day.cluster_id],
            );
            planId = ins.rows[0].id;
          }
          for (let i = 0; i < day.stops.length; i++) {
            await c.query(
              'INSERT INTO plan_stops (plan_id, site_id, seq) VALUES ($1,$2,$3)',
              [planId, day.stops[i].id, i + 1],
            );
          }
          day.written = true;
          n += 1;
        }
        return n;
      });
    }

    res.json({
      cycle: { id: cycle.id, name: cycle.name, weeks: cycle.weeks, per_day: cycle.per_day },
      from,
      days,
      committed: commit,
      written,
      summary: {
        days_with_work: out.filter((d) => d.stops.length).length,
        stops: out.reduce((t, d) => t + d.stops.length, 0),
        miles: out.reduce((t, d) => t + (d.miles || 0), 0),
        empty: out.filter((d) => !d.stops.length).length,
      },
      plan: out,
    });
  }));

module.exports = router;
