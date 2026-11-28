// Manager views: the day replay, the map, and the drill-downs.
//
//   GET /api/map/config           tile URL and attribution
//   GET /api/map/sites            every active site with coordinates
//   GET /api/timeline             one rep's day, reconstructed from timestamps
//   GET /api/days                 which rep/day combinations have activity
//   GET /api/reps/:id             one rep: their days, time split, their themes
//   GET /api/sites/:id/history    one site: every visit, debrief and referral
//   GET /api/export/:what.csv     visits, sites, referrals, debriefs
//
// The timeline needs no new tracking: plan_stops already records when a rep went
// en route and when they arrived, and visits record when an encounter started
// and ended. Driving time is the gap between leaving one place and arriving at
// the next.

const express = require('express');
const db = require('../db');
const stages = require('../stages');
const auth = require('../auth');
const { guardIds } = require('../params');
const scoring = require('../scoring');
const { scoringConfig } = require('../siteQuery');
const { todayIn, isDateString } = require('../clock');
// pg hands a DATE column back as a JS Date, and String(aDate).slice(0,10) is
// "Wed Nov 04" — see the note in src/rotation.js.
const { asDay } = require('../rotation');

const router = express.Router();
guardIds(router);   // a bad id is a 400, not a 500
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const { requireAuth, requirePermission } = auth;

const today = todayIn;
const isDate = isDateString;

// --------------------------------------------------------------- the map ---

router.get('/map/config', requireAuth, wrap(async (req, res) => {
  const cfg = await db.getSetting('map', {});
  // An environment variable wins, so the key never has to live in the database.
  const tileUrl = process.env.MAP_TILE_URL || cfg.tile_url || null;
  const attribution = process.env.MAP_ATTRIBUTION || cfg.attribution || null;
  res.json({
    // With nothing configured, fall back to OpenStreetMap. Fine for a few
    // users; their tile policy discourages anything heavier, so production
    // should set MAP_TILE_URL to a MapTiler or Stadia URL.
    tile_url: tileUrl || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: attribution || '&copy; OpenStreetMap contributors',
    using_fallback: !tileUrl,
    // Whether the setting screen can do anything about it. An environment
    // variable wins over the saved setting, so a manager editing the field
    // while one is set would be typing into something that has no effect —
    // and the only clue would be that the map never changed.
    from_env: !!process.env.MAP_TILE_URL,
    max_zoom: Number(cfg.max_zoom || 19),
    base: await db.getSetting('base'),
    // The browser's idea of today is UTC, which after 7pm Eastern is already
    // tomorrow — the map would file the current route under "another day".
    // Everything that means "today" in this app comes from the business clock.
    today: todayIn(),
  });
}));

router.get('/map/sites', requireAuth, requirePermission('sites:read'), wrap(async (req, res) => {
  const cfg = await scoringConfig();
  const rows = await db.many(
    `SELECT s.id, s.name, s.addr, s.city, s.zip, s.lat, s.lng, s.geo_source,
            s.tier, s.cadence_days, s.n_providers, s.n_ig, s.n_split, s.dom_category,
            s.therapy_mix, s.lead, s.assigned_to,
            owner.name AS assigned_name,
            z.name AS zone,
            eff.checked_in_at AS last_visit_at, any_v.outcome AS last_outcome,
            COALESCE(ref.cnt, 0) AS referrals_90
     FROM sites s
     LEFT JOIN zones z ON z.id = s.zone_id
     -- The name, not just the id. The map lists who owns each practice when a
     -- cluster is opened, and an owner cannot read the user list to look an id
     -- up — so the name travels with the practice rather than being joined on
     -- the client against a list half the roles are not allowed to fetch.
     LEFT JOIN users owner ON owner.id = s.assigned_to
     LEFT JOIN LATERAL (
       SELECT checked_in_at FROM visits v
       WHERE v.site_id = s.id AND v.status = 'complete' AND v.outcome <> 'closed'
       ORDER BY checked_in_at DESC LIMIT 1) eff ON TRUE
     LEFT JOIN LATERAL (
       SELECT outcome FROM visits v
       WHERE v.site_id = s.id AND v.status = 'complete'
       ORDER BY checked_in_at DESC LIMIT 1) any_v ON TRUE
     LEFT JOIN LATERAL (
       SELECT count(*)::int AS cnt FROM referrals r
       WHERE r.site_id = s.id AND r.received_date > current_date - 90) ref ON TRUE
     WHERE s.active AND s.lat IS NOT NULL AND s.lng IS NOT NULL`
  );
  res.json(rows.map((r) => ({
    id: r.id, name: r.name, addr: r.addr, city: r.city, zip: r.zip,
    lat: r.lat, lng: r.lng, geo_source: r.geo_source, zone: r.zone,
    tier: r.tier, n_providers: r.n_providers, n_ig: r.n_ig, n_split: r.n_split,
    dom_category: r.dom_category, last_visit_at: r.last_visit_at,
    referrals_90: r.referrals_90,
    therapy_mix: r.therapy_mix, lead: r.lead, assigned_to: r.assigned_to,
    assigned_name: r.assigned_name,
    score: scoring.score(r, cfg),
    overdue: scoring.isOverdue(r),
  })));
}));

// ------------------------------------------------------------- the day ----

// Which rep/day pairs have anything to look at. Drives the day picker.
//
// `?include=calls` adds the callers' days. It is opt-in rather than always on
// because the map tab reads this list too, and it reads it to decide which
// route to draw — a caller has no route, and a map that opened on one would be
// a blank map with somebody's name on it. The day replay asks for both; the
// map asks for what it can draw.
router.get('/days', requireAuth, requirePermission('visits:read:all'), wrap(async (req, res) => {
  // Counted in separate subqueries on purpose: joining plan_stops and visits in
  // one aggregate multiplies the rows together and every count comes out wrong.
  const route = await db.many(
    `SELECT d.plan_date, u.id AS user_id, u.name AS rep_name, u.role,
            'route' AS kind, st.stops, st.done,
            COALESCE(vi.seconds_inside, 0)::int AS seconds_inside,
            COALESCE(vi.encounters, 0)::int AS encounters
     FROM day_plans d
     JOIN users u ON u.id = d.user_id
     LEFT JOIN LATERAL (
       SELECT count(*)::int AS stops,
              (count(*) FILTER (WHERE status = 'done'))::int AS done
       FROM plan_stops WHERE plan_id = d.id) st ON TRUE
     LEFT JOIN LATERAL (
       SELECT COALESCE(sum(duration_seconds), 0)::int AS seconds_inside,
              count(*)::int AS encounters
       FROM visits WHERE plan_id = d.id AND status = 'complete') vi ON TRUE
     WHERE d.plan_date > current_date - 90
     ORDER BY d.plan_date DESC, u.name`
  );
  if (String(req.query.include || '') !== 'calls') return res.json(route);

  // A caller's day is not planned ahead the way a route is, so there is no row
  // that says one exists until a call is logged against it. The days are the
  // days they rang somebody.
  const calls = await db.many(
    `SELECT (c.called_at AT TIME ZONE $1)::date AS plan_date,
            u.id AS user_id, u.name AS rep_name, u.role,
            'calls' AS kind,
            count(*)::int AS calls,
            (count(*) FILTER (WHERE c.outcome IN ('reached','gatekeeper')))::int AS reached,
            COALESCE(sum(c.minutes), 0)::int AS minutes
     FROM calls c JOIN users u ON u.id = c.user_id
     WHERE c.called_at > now() - interval '90 days'
     GROUP BY 1, 2, 3, 4
     ORDER BY 1 DESC, u.name`,
    [process.env.BUSINESS_TZ || 'America/New_York']
  );
  return res.json([...route, ...calls]);
}));

// A gap between calls shorter than this is just the next number being dialled
// and does not belong on a timeline. Longer than it and a manager reading the
// day can see where the hour went, which is the whole point of the replay.
const QUIET_GAP_SECONDS = 10 * 60;

/**
 * One caller's day, the same way the rep's is built: out of the timestamps
 * already stored, nothing new tracked.
 *
 * The rep's replay answers "where did they go, how long were they inside, did
 * the arrival check out". The caller's answers the same questions in the
 * medium a caller works in: who they rang, in what order, how long each call
 * took, what came of it, and where the quiet stretches were. The quiet
 * stretches are the caller's version of the drive legs — the time in the day
 * that was not a call.
 */
async function callerDay(person, date) {
  const tz = process.env.BUSINESS_TZ || 'America/New_York';

  const calls = await db.many(
    `SELECT c.id, c.called_at, c.outcome, c.spoke_with, c.contact_role,
            c.note, c.next_action, c.callback_on, c.callback_at, c.appointment_at,
            c.minutes, c.lead, c.confirmation, c.confirms_call_id,
            s.id AS site_id, s.name AS site_name, s.city, s.zip,
            z.name AS zone
     FROM calls c
     JOIN sites s ON s.id = c.site_id
     LEFT JOIN zones z ON z.id = s.zone_id
     WHERE c.user_id = $1 AND (c.called_at AT TIME ZONE $3)::date = $2::date
     ORDER BY c.called_at`,
    [person.id, date, tz]
  );

  // What was on their list that day and never got rung. The counterpart of
  // the rep's "three planned stops never started", and the one number on this
  // screen that is about what did not happen.
  const unrung = await db.many(
    `SELECT s.id, s.name, s.city
     FROM sites s
     WHERE s.assigned_to = $1 AND s.active
       AND NOT EXISTS (
         SELECT 1 FROM calls c
          WHERE c.site_id = s.id AND c.user_id = $1
            AND (c.called_at AT TIME ZONE $3)::date = $2::date)
     ORDER BY s.n_ig DESC, s.n_providers DESC, s.id
     LIMIT 50`,
    [person.id, date, tz]
  );
  const listSize = Number((await db.one(
    'SELECT count(*)::int AS n FROM sites WHERE assigned_to = $1 AND active', [person.id]
  ) || {}).n || 0);

  const events = [];
  let prevEnd = null;
  let timedSeconds = 0, timedCalls = 0;

  for (const c of calls) {
    const at = new Date(c.called_at);
    if (prevEnd) {
      const gap = Math.round((at - prevEnd) / 1000);
      if (gap >= QUIET_GAP_SECONDS) {
        events.push({ type: 'gap', at: prevEnd.toISOString(), until: c.called_at, seconds: gap });
      }
    }
    const secs = c.minutes == null ? null : Number(c.minutes) * 60;
    if (secs != null) { timedSeconds += secs; timedCalls += 1; }
    events.push({
      type: 'call',
      at: c.called_at,
      call_id: c.id,
      site_id: c.site_id,
      site_name: c.site_name,
      city: c.city,
      zone: c.zone,
      outcome: c.outcome,
      spoke_with: c.spoke_with,
      contact_role: c.contact_role,
      note: c.note,
      next_action: c.next_action,
      callback_on: c.callback_on,
      callback_at: c.callback_at,
      appointment_at: c.appointment_at,
      seconds: secs,
      lead: c.lead,
      confirmation: c.confirmation,
      confirms_call_id: c.confirms_call_id,
    });
    // The call ended when it ended where that is known, and at its own moment
    // where it is not — so an untimed call never invents a gap.
    prevEnd = secs == null ? at : new Date(at.getTime() + secs * 1000);
  }

  const n = (fn) => calls.filter(fn).length;
  const firstAt = calls.length ? calls[0].called_at : null;
  const lastAt = calls.length ? (prevEnd && prevEnd.toISOString()) : null;

  return {
    kind: 'calls',
    rep: person,            // same key as the rep's day, so one picker fits both
    person,
    date,
    events,
    unrung,
    summary: {
      calls: calls.length,
      reached: n((c) => c.outcome === 'reached'),
      spoke_to_somebody: n((c) => ['reached', 'gatekeeper'].includes(c.outcome)),
      voicemail: n((c) => c.outcome === 'voicemail'),
      no_answer: n((c) => c.outcome === 'no_answer'),
      booked: n((c) => c.appointment_at),
      callbacks_set: n((c) => c.callback_on),
      leads: n((c) => c.lead && c.lead !== 'none'),
      confirmations: n((c) => c.confirmation),
      refused: n((c) => c.outcome === 'refused'),
      on_phone_seconds: Math.round(timedSeconds),
      // How much of that figure is real. A day logged before the app started
      // timing calls has none of it, and the screen says so rather than
      // showing a zero that reads like nobody picked up the phone.
      timed_calls: timedCalls,
      untimed_calls: calls.length - timedCalls,
      list_size: listSize,
      unrung_count: Math.max(0, listSize - new Set(calls.map((c) => c.site_id)).size),
      practices: new Set(calls.map((c) => c.site_id)).size,
      first_event_at: firstAt,
      last_event_at: lastAt,
      day_span_seconds: firstAt && lastAt
        ? Math.max(0, Math.round((new Date(lastAt) - new Date(firstAt)) / 1000)) : null,
      quiet_seconds: events.filter((e) => e.type === 'gap')
        .reduce((a, e) => a + e.seconds, 0),
    },
  };
}

/**
 * One rep's day as an ordered list of events, built from timestamps already
 * stored. No new tracking needed for this.
 */
router.get('/timeline', requireAuth, requirePermission('visits:read:all'), wrap(async (req, res) => {
  const date = isDate(req.query.date) ? req.query.date : today();
  const userId = Number(req.query.user_id);
  if (!userId) return res.status(400).json({ error: 'Which rep?' });

  const rep = await db.one('SELECT id, name, role FROM users WHERE id = $1', [userId]);
  if (!rep) return res.status(404).json({ error: 'No such user.' });

  // A caller's day has no stops and no map, so it is a different shape. Same
  // endpoint, because it answers the same question and is reached from the
  // same day picker; `kind` says which shape came back.
  if (rep.role === 'caller') return res.json(await callerDay(rep, date));

  const base = await db.getSetting('base');
  const plan = await db.one(
    `SELECT p.id, p.plan_date, z.name AS zone,
            p.start_lat, p.start_lng, p.start_at, p.start_source,
            p.ended_at, p.ended_lat, p.ended_lng
     FROM day_plans p LEFT JOIN zones z ON z.id = p.zone_id
     WHERE p.user_id = $1 AND p.plan_date = $2`,
    [userId, date]
  );

  const stops = plan ? await db.many(
    `SELECT ps.id AS stop_id, ps.seq, ps.status, ps.skip_reason, ps.skip_note,
            ps.en_route_at, ps.arrived_at,
            ps.arrival_meters, ps.arrival_source,
            s.id AS site_id, s.name, s.addr, s.city, s.zip, s.lat, s.lng,
            s.tier, s.n_ig, s.n_providers, s.dom_category, s.geo_source,
            v.id AS visit_id, v.started_at, v.ended_at, v.duration_seconds,
            v.outcome, v.contact_name, v.contact_role, v.note, v.next_action,
            v.debrief, v.covered, v.meters_from_site
     FROM plan_stops ps
     JOIN sites s ON s.id = ps.site_id
     LEFT JOIN LATERAL (
       SELECT * FROM visits
       WHERE stop_id = ps.id AND status = 'complete'
       ORDER BY checked_in_at DESC LIMIT 1) v ON TRUE
     WHERE ps.plan_id = $1 ORDER BY ps.seq`,
    [plan.id]
  ) : [];

  // Visits that day which weren't part of the plan — a rep dropping in
  // somewhere opportunistically still shows up.
  const offPlan = await db.many(
    `SELECT v.id AS visit_id, v.checked_in_at, v.started_at, v.ended_at,
            v.duration_seconds, v.outcome, v.contact_name, v.note, v.debrief,
            v.meters_from_site,
            s.id AS site_id, s.name, s.addr, s.city, s.lat, s.lng
     FROM visits v JOIN sites s ON s.id = v.site_id
     WHERE v.user_id = $1 AND v.status = 'complete'
       AND v.checked_in_at::date = $2::date
       AND (v.stop_id IS NULL OR v.plan_id IS DISTINCT FROM $3)
     ORDER BY v.checked_in_at`,
    [userId, date, plan ? plan.id : null]
  );

  const trailCfg = await db.getSetting('trail', { retention_days: 30 });
  const trail = await db.many(
    `SELECT lat, lng, at, accuracy_m FROM route_pings
     WHERE user_id = $1 AND at::date = $2::date ORDER BY at`,
    [userId, date]
  );

  // Build the event list. Driving legs are the gaps between places.
  const events = [];
  let cursor = null;         // where/when the rep last was
  let drivingSeconds = 0, insideSeconds = 0, drivenMiles = 0;

  const visited = stops
    .filter((s) => s.arrived_at || s.en_route_at)
    .sort((a, b) => new Date(a.en_route_at || a.arrived_at) - new Date(b.en_route_at || b.arrived_at));

  if (visited.length) {
    events.push({ type: 'depart', at: visited[0].en_route_at || visited[0].arrived_at,
                  label: `Left ${base.short || base.name}`,
                  lat: base.lat, lng: base.lng });
    cursor = { lat: base.lat, lng: base.lng, at: visited[0].en_route_at || visited[0].arrived_at };
  }

  for (const s of visited) {
    if (s.en_route_at && s.arrived_at) {
      const secs = Math.max(0, (new Date(s.arrived_at) - new Date(s.en_route_at)) / 1000);
      drivingSeconds += secs;
      const mi = (cursor && s.lat != null)
        ? scoring.roadMiles(cursor, { lat: s.lat, lng: s.lng }) : null;
      if (mi) drivenMiles += mi;
      events.push({
        type: 'drive', at: s.en_route_at, until: s.arrived_at,
        seconds: Math.round(secs), miles: mi,
        label: `Drove to ${s.name}`,
        to_site_id: s.site_id,
      });
    }
    if (s.arrived_at) {
      events.push({
        type: 'arrive', at: s.arrived_at, site_id: s.site_id, site_name: s.name,
        lat: s.lat, lng: s.lng, seq: s.seq,
        arrival_source: s.arrival_source, arrival_meters: s.arrival_meters,
        verified: s.arrival_source === 'geofence',
      });
      cursor = { lat: s.lat, lng: s.lng, at: s.arrived_at };
    }
    if (s.visit_id && s.started_at) {
      insideSeconds += Number(s.duration_seconds || 0);
      events.push({
        type: 'encounter', at: s.started_at, until: s.ended_at,
        seconds: Number(s.duration_seconds || 0),
        site_id: s.site_id, site_name: s.name, lat: s.lat, lng: s.lng,
        visit_id: s.visit_id, outcome: s.outcome,
        contact_name: s.contact_name, contact_role: s.contact_role,
        next_action: s.next_action, debrief: s.debrief, covered: s.covered,
      });
      if (s.ended_at) cursor = { lat: s.lat, lng: s.lng, at: s.ended_at };
    }
    if (s.status === 'skipped') {
      // The reason rides along: a grey stop on a replay with no explanation
      // is the thing this gap exists to stop.
      events.push({ type: 'skip', at: s.en_route_at, site_id: s.site_id, site_name: s.name,
                    skip_reason: s.skip_reason, skip_note: s.skip_note,
                    lat: s.lat, lng: s.lng });
    }
  }

  for (const v of offPlan) {
    insideSeconds += Number(v.duration_seconds || 0);
    events.push({
      type: 'encounter', at: v.started_at || v.checked_in_at, until: v.ended_at,
      seconds: Number(v.duration_seconds || 0),
      site_id: v.site_id, site_name: v.name, lat: v.lat, lng: v.lng,
      visit_id: v.visit_id, outcome: v.outcome, contact_name: v.contact_name,
      debrief: v.debrief, off_plan: true,
    });
  }

  events.sort((a, b) => new Date(a.at || 0) - new Date(b.at || 0));

  const firstAt = events.length ? events[0].at : null;
  const lastEv = events.length ? events[events.length - 1] : null;
  const lastAt = lastEv ? (lastEv.until || lastEv.at) : null;

  res.json({
    kind: 'route',
    rep, date, plan,
    base,
    // Where the rep actually set off from, when the phone said. The map draws
    // it beside the pharmacy, because "the first leg looks wrong" and "they
    // started from home" are the same fact and only one of them was visible.
    start: plan && plan.start_lat != null && plan.start_lng != null
      ? {
        lat: Number(plan.start_lat), lng: Number(plan.start_lng),
        at: plan.start_at, source: plan.start_source || 'phone',
      }
      : null,
    // And where they finished, when they said so.
    //
    // The route does not come back to the pharmacy any more — a rep ending in
    // Dayton drives home from Dayton — so nothing in the data marked the end
    // of a day. Without it a day that was finished and a day that was walked
    // away from look identical here: the same stops, the same gaps, and no
    // way to tell "that was the plan, I'm done" from "the phone died at two".
    //
    // Null is not a failure. Plenty of days will never be closed, and the
    // screen says only that nobody closed it.
    ended: plan && plan.ended_at
      ? {
        at: plan.ended_at,
        lat: plan.ended_lat != null ? Number(plan.ended_lat) : null,
        lng: plan.ended_lng != null ? Number(plan.ended_lng) : null,
      }
      : null,
    events,
    stops,
    trail,
    trail_retention_days: Number(trailCfg.retention_days || 30),
    summary: {
      stops_planned: stops.length,
      stops_done: stops.filter((s) => s.status === 'done').length,
      stops_skipped: stops.filter((s) => s.status === 'skipped').length,
      encounters: events.filter((e) => e.type === 'encounter').length,
      off_plan_encounters: offPlan.length,
      inside_seconds: Math.round(insideSeconds),
      driving_seconds: Math.round(drivingSeconds),
      driven_miles: drivenMiles ? Math.round(drivenMiles * 10) / 10 : null,
      first_event_at: firstAt,
      last_event_at: lastAt,
      day_span_seconds: firstAt && lastAt
        ? Math.max(0, Math.round((new Date(lastAt) - new Date(firstAt)) / 1000)) : null,
      verified_arrivals: stops.filter((s) => s.arrival_source === 'geofence').length,
      unverified_arrivals: stops.filter((s) => s.arrival_source === 'manual').length,
    },
  });
}));

// ------------------------------------------------------------ one day ------
//
// Everything that happened on a date, across everybody, in one answer.
//
// The pieces were all reachable before — the visit log, a person's replay, the
// referral list — but only one person or one kind of work at a time, so
// "what happened on Tuesday" meant opening four screens and holding three of
// them in your head. This is the screen a manager opens the morning after.
//
// No patient details, here or anywhere: a referral is counted and named by
// practice and therapy line, never by person.
router.get('/review/day', requireAuth, requirePermission('visits:read:all'),
  wrap(async (req, res) => {
    const date = isDate(req.query.date) ? req.query.date : today();
    const tz = process.env.BUSINESS_TZ || 'America/New_York';

    // Who was out, and how far through they got.
    const routes = await db.many(
      // Two tables hang off one plan, and joining both at once multiplies
      // them: five stops and three visits is fifteen rows, so the day read
      // "15 stops" and counted every visit's minutes three times. The stops
      // are counted distinctly and the time comes from its own subquery, so
      // neither can inflate the other.
      `SELECT p.id AS plan_id, u.id AS user_id, u.name, u.role, z.name AS zone,
              count(DISTINCT ps.id)::int                               AS stops,
              (count(DISTINCT ps.id) FILTER (WHERE ps.status = 'done'))::int    AS done,
              (count(DISTINCT ps.id) FILTER (WHERE ps.status = 'skipped'))::int AS skipped,
              (count(DISTINCT ps.id) FILTER (WHERE ps.status = 'pending'))::int AS pending,
              COALESCE((SELECT sum(v.duration_seconds)::int FROM visits v
                         WHERE v.plan_id = p.id AND v.status = 'complete'), 0)
                                                                       AS seconds_inside
         FROM day_plans p
         JOIN users u ON u.id = p.user_id
         LEFT JOIN zones z ON z.id = p.zone_id
         LEFT JOIN plan_stops ps ON ps.plan_id = p.id
        WHERE p.plan_date = $1
        GROUP BY p.id, u.id, u.name, u.role, z.name
        ORDER BY u.name`,
      [date],
    );

    // Who was on the phone, and what it produced.
    const calls = await db.many(
      `SELECT u.id AS user_id, u.name,
              count(*)::int                                                  AS calls,
              (count(*) FILTER (WHERE c.outcome = 'reached'))::int           AS reached,
              (count(*) FILTER (WHERE c.outcome = 'gatekeeper'))::int        AS blocked,
              (count(*) FILTER (WHERE c.appointment_at IS NOT NULL))::int    AS booked,
              (count(*) FILTER (WHERE c.lead = 'lead'))::int                 AS worth_a_visit,
              (count(*) FILTER (WHERE c.outcome IN ('wrong_number','wrong_address')))::int
                                                                             AS bad_record,
              count(DISTINCT c.site_id)::int                                 AS practices
         FROM calls c JOIN users u ON u.id = c.user_id
        WHERE (c.called_at AT TIME ZONE $2)::date = $1
        GROUP BY u.id, u.name
        ORDER BY calls DESC, u.name`,
      [date, tz],
    );

    // What came of the day. Referrals are counted whole and never split by the
    // person credited with them — see the rule at the top of src/attribution.js.
    const visits = await db.many(
      `SELECT v.id, v.outcome, v.note, v.next_action, v.next_visit_due,
              v.duration_seconds, v.checked_in_at,
              s.id AS site_id, s.name AS site_name, s.city,
              u.name AS who
         FROM visits v
         JOIN sites s ON s.id = v.site_id
         JOIN users u ON u.id = v.user_id
        WHERE (v.checked_in_at AT TIME ZONE $2)::date = $1
          AND v.status = 'complete'
        ORDER BY v.checked_in_at`,
      [date, tz],
    );
    const referrals = await db.many(
      `SELECT r.id, r.therapy, r.status, s.name AS site_name
         FROM referrals r LEFT JOIN sites s ON s.id = r.site_id
        WHERE r.received_date = $1
        ORDER BY s.name`,
      [date],
    );
    const booked = await db.many(
      `SELECT c.site_id, s.name AS site_name,
              to_char(c.appointment_at AT TIME ZONE $2, 'YYYY-MM-DD HH24:MI') AS at
         FROM calls c JOIN sites s ON s.id = c.site_id
        WHERE (c.called_at AT TIME ZONE $2)::date = $1
          AND c.appointment_at IS NOT NULL
        ORDER BY c.appointment_at`,
      [date, tz],
    );

    res.json({
      date,
      routes,
      calls,
      visits,
      referrals,
      booked,
      totals: {
        people_out: routes.length,
        stops: routes.reduce((t, r) => t + r.stops, 0),
        done: routes.reduce((t, r) => t + r.done, 0),
        skipped: routes.reduce((t, r) => t + r.skipped, 0),
        calls: calls.reduce((t, c) => t + c.calls, 0),
        reached: calls.reduce((t, c) => t + c.reached, 0),
        visits: visits.length,
        referrals: referrals.length,
        booked: booked.length,
      },
    });
  }));

// --------------------------------------------------------- rep drill-down ---

router.get('/reps/:id', requireAuth, requirePermission('visits:read:all'), wrap(async (req, res) => {
  const id = Number(req.params.id);
  const days = Math.max(1, Math.min(365, Number(req.query.days) || 90));
  const rep = await db.one(
    'SELECT id, name, email, role, active, last_login_at FROM users WHERE id = $1', [id]
  );
  if (!rep) return res.status(404).json({ error: 'No such user.' });

  const totals = await db.one(
    `SELECT count(*)::int AS encounters,
            COALESCE(sum(duration_seconds),0)::int AS inside_seconds,
            COALESCE(round(avg(duration_seconds)),0)::int AS avg_seconds,
            count(DISTINCT site_id)::int AS unique_sites,
            (count(*) FILTER (WHERE meters_from_site IS NOT NULL))::int AS with_gps,
            (count(*) FILTER (WHERE meters_from_site <= 250))::int AS at_address,
            (count(*) FILTER (WHERE outcome = 'prescriber'))::int AS saw_prescriber,
            (count(*) FILTER (WHERE outcome = 'coordinator'))::int AS saw_coordinator,
            (count(*) FILTER (WHERE outcome = 'closed'))::int AS found_closed
     FROM visits
     WHERE user_id = $1 AND status = 'complete'
       AND checked_in_at > now() - ($2 || ' days')::interval`,
    [id, String(days)]
  );

  const byDay = await db.many(
    `SELECT checked_in_at::date AS day, count(*)::int AS encounters,
            COALESCE(sum(duration_seconds),0)::int AS inside_seconds
     FROM visits
     WHERE user_id = $1 AND status = 'complete'
       AND checked_in_at > now() - ($2 || ' days')::interval
     GROUP BY 1 ORDER BY 1 DESC`,
    [id, String(days)]
  );

  const sites = await db.many(
    `SELECT s.id, s.name, s.city, s.tier, count(v.id)::int AS visits,
            COALESCE(sum(v.duration_seconds),0)::int AS inside_seconds,
            max(v.checked_in_at) AS last_visit
     FROM visits v JOIN sites s ON s.id = v.site_id
     WHERE v.user_id = $1 AND v.status = 'complete'
       AND v.checked_in_at > now() - ($2 || ' days')::interval
     GROUP BY s.id, s.name, s.city, s.tier
     ORDER BY inside_seconds DESC LIMIT 40`,
    [id, String(days)]
  );

  const themes = await db.many(
    `SELECT checked_in_at, debrief->>'unprepared_for' AS gap,
            debrief->>'questions_asked' AS questions,
            debrief->>'how_it_went' AS how_it_went,
            s.name AS site_name
     FROM visits v JOIN sites s ON s.id = v.site_id
     WHERE v.user_id = $1 AND v.status = 'complete' AND v.debrief <> '{}'::jsonb
       AND v.checked_in_at > now() - ($2 || ' days')::interval
     ORDER BY checked_in_at DESC LIMIT 60`,
    [id, String(days)]
  );

  res.json({ rep, days, totals, by_day: byDay, sites, themes });
}));

// ------------------------------------------------------ caller drill-down ---
//
// The rep summary's counterpart. Same window, same shape, the caller's
// version of each question: how much work, how much of it reached a human,
// what came out of it, where the time went, and what they wrote down.
router.get('/callers/:id', requireAuth, requirePermission('visits:read:all'), wrap(async (req, res) => {
  const id = Number(req.params.id);
  const days = Math.max(1, Math.min(365, Number(req.query.days) || 90));
  const person = await db.one(
    'SELECT id, name, email, role, active, last_login_at FROM users WHERE id = $1', [id]
  );
  if (!person) return res.status(404).json({ error: 'No such user.' });

  const window = String(days);
  const totals = await db.one(
    `SELECT count(*)::int AS calls,
            count(DISTINCT site_id)::int AS unique_sites,
            (count(*) FILTER (WHERE outcome = 'reached'))::int AS reached,
            (count(*) FILTER (WHERE outcome IN ('reached','gatekeeper')))::int AS answered,
            (count(*) FILTER (WHERE outcome = 'gatekeeper'))::int AS gatekeeper,
            (count(*) FILTER (WHERE outcome = 'voicemail'))::int AS voicemail,
            (count(*) FILTER (WHERE outcome = 'no_answer'))::int AS no_answer,
            (count(*) FILTER (WHERE outcome = 'refused'))::int AS refused,
            (count(*) FILTER (WHERE appointment_at IS NOT NULL))::int AS booked,
            (count(*) FILTER (WHERE lead IS NOT NULL AND lead <> 'none'))::int AS leads,
            (count(*) FILTER (WHERE callback_on IS NOT NULL))::int AS callbacks,
            COALESCE(sum(minutes),0)::int AS minutes,
            (count(*) FILTER (WHERE minutes IS NOT NULL))::int AS timed,
            COALESCE(round(avg(minutes) FILTER (WHERE minutes IS NOT NULL)),0)::int AS avg_minutes
     FROM calls
     WHERE user_id = $1 AND called_at > now() - ($2 || ' days')::interval`,
    [id, window]
  );

  const byDay = await db.many(
    `SELECT (called_at AT TIME ZONE $3)::date AS day, count(*)::int AS calls,
            (count(*) FILTER (WHERE outcome IN ('reached','gatekeeper')))::int AS answered,
            COALESCE(sum(minutes),0)::int AS minutes
     FROM calls
     WHERE user_id = $1 AND called_at > now() - ($2 || ' days')::interval
     GROUP BY 1 ORDER BY 1 DESC`,
    [id, window, process.env.BUSINESS_TZ || 'America/New_York']
  );

  // Where the dialling went. Ordered by how many times they rang it, because
  // a practice rung five times with nothing to show for it is the thing worth
  // noticing on this screen.
  const sites = await db.many(
    `SELECT s.id, s.name, s.city, s.tier, count(c.id)::int AS calls,
            COALESCE(sum(c.minutes),0)::int AS minutes,
            (count(*) FILTER (WHERE c.outcome IN ('reached','gatekeeper')))::int AS answered,
            max(c.called_at) AS last_call
     FROM calls c JOIN sites s ON s.id = c.site_id
     WHERE c.user_id = $1 AND c.called_at > now() - ($2 || ' days')::interval
     GROUP BY s.id, s.name, s.city, s.tier
     ORDER BY calls DESC, minutes DESC LIMIT 40`,
    [id, window]
  );

  // What they wrote down. The rep's debrief has a "what I felt unprepared
  // for" field and a caller's note has no such structure, so this is simply
  // the notes themselves — which is where a practice's real objection ends up.
  const notes = await db.many(
    `SELECT c.called_at, c.outcome, c.note, c.next_action, c.spoke_with,
            s.name AS site_name
     FROM calls c JOIN sites s ON s.id = c.site_id
     WHERE c.user_id = $1 AND c.called_at > now() - ($2 || ' days')::interval
       AND (c.note IS NOT NULL OR c.next_action IS NOT NULL)
     ORDER BY c.called_at DESC LIMIT 60`,
    [id, window]
  );

  res.json({ rep: person, person, days, totals, by_day: byDay, sites, notes });
}));

// -------------------------------------------------------- site drill-down ---

router.get('/sites/:id/history', requireAuth, requirePermission('sites:read'),
  wrap(async (req, res) => {
    const id = Number(req.params.id);
    const site = await db.one(
      `SELECT s.*, z.name AS zone FROM sites s LEFT JOIN zones z ON z.id = s.zone_id
       WHERE s.id = $1`, [id]
    );
    if (!site) return res.status(404).json({ error: 'No such site.' });

    const visits = await db.many(
      `SELECT v.id, v.checked_in_at, v.started_at, v.ended_at, v.duration_seconds,
              v.outcome, v.contact_name, v.contact_role, v.note, v.next_action,
              v.next_visit_due, v.meters_from_site, v.debrief, v.covered,
              u.name AS rep
       FROM visits v LEFT JOIN users u ON u.id = v.user_id
       WHERE v.site_id = $1 AND v.status = 'complete'
       ORDER BY v.checked_in_at DESC`,
      [id]
    );

    const referrals = await db.many(
      `SELECT r.id, r.received_date, r.therapy, r.status, r.note,
              p.name AS provider_name, u.name AS logged_by
       FROM referrals r
       LEFT JOIN providers p ON p.id = r.provider_id
       LEFT JOIN users u ON u.id = r.logged_by
       WHERE r.site_id = $1 ORDER BY r.received_date DESC`,
      [id]
    );

    const contacts = await db.many(
      `SELECT c.id, c.name, c.role, c.phone, c.email, c.notes, c.created_at,
              u.name AS added_by
       FROM site_contacts c LEFT JOIN users u ON u.id = c.created_by
       WHERE c.site_id = $1 ORDER BY c.created_at DESC`,
      [id]
    );

    const providers = await db.many(
      `SELECT id, npi, name, credential, specialty, subspecialty,
              is_ig_relevant, sends_to_org, send_share, org_category
       FROM providers p WHERE site_id = $1 AND active
       -- on a line we serve first, whichever line; is_ig_relevant is only the
       -- tiebreaker for a list that carried no therapy column
       ORDER BY EXISTS (SELECT 1 FROM provider_therapies pt
                         WHERE pt.provider_id = p.id) DESC,
                is_ig_relevant DESC, name`,
      [id]
    );

    // Did referrals change after the first visit? Same question the dashboard
    // asks, but for this one site.
    const attribution = await db.one(
      `WITH fv AS (
         SELECT min(checked_in_at)::date AS d FROM visits
         WHERE site_id = $1 AND status = 'complete')
       SELECT fv.d AS first_visit,
              (SELECT count(*)::int FROM referrals r
               WHERE r.site_id = $1 AND r.received_date > fv.d
                 AND r.received_date <= fv.d + 60) AS after_60,
              (SELECT count(*)::int FROM referrals r
               WHERE r.site_id = $1 AND r.received_date <= fv.d
                 AND r.received_date > fv.d - 60) AS before_60
       FROM fv`,
      [id]
    );

    const cfg = await scoringConfig();
    const totals = {
      visits: visits.length,
      inside_seconds: visits.reduce((a, v) => a + Number(v.duration_seconds || 0), 0),
      referrals: referrals.length,
      verified_arrivals: visits.filter((v) => v.meters_from_site != null && Number(v.meters_from_site) <= 250).length,
    };

    res.json({
      site: {
        ...site,
        score: scoring.score({ ...site, last_visit_at: visits[0] ? visits[0].checked_in_at : null }, cfg),
        opportunity: scoring.opportunityLine(site),
        pitch: scoring.pitch(site),
      },
      visits, referrals, contacts, providers, attribution, totals,
    });
  }));

// ---------------------------------------------------------------- export ---

function toCsv(rows, columns) {
  const esc = (v) => {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    // Guard against a leading =, +, - or @ being treated as a formula when the
    // file is opened in Excel.
    const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
    return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
  };
  const head = columns.map((c) => esc(c.label)).join(',');
  const body = rows.map((r) => columns.map((c) => esc(r[c.key])).join(',')).join('\n');
  return `${head}\n${body}\n`;
}

const EXPORTS = {
  visits: {
    permission: 'visits:read:all',
    sql: `SELECT v.checked_in_at, u.name AS rep, s.name AS site, s.city, s.zip,
                 v.outcome, v.contact_name, v.contact_role,
                 round(v.duration_seconds / 60.0, 1) AS minutes_inside,
                 round(v.meters_from_site) AS meters_from_address,
                 v.debrief->>'how_it_went' AS how_it_went,
                 v.debrief->>'went_well' AS went_well,
                 v.debrief->>'went_poorly' AS went_poorly,
                 v.debrief->>'questions_asked' AS questions_asked,
                 v.debrief->>'unprepared_for' AS unprepared_for,
                 v.debrief->>'practice_stance' AS practice_stance,
                 v.next_action, v.next_visit_due, v.note
          FROM visits v
          JOIN sites s ON s.id = v.site_id
          LEFT JOIN users u ON u.id = v.user_id
          WHERE v.status = 'complete'
          ORDER BY v.checked_in_at DESC`,
    columns: [
      ['checked_in_at', 'When'], ['rep', 'Rep'], ['site', 'Site'], ['city', 'City'],
      ['zip', 'ZIP'], ['outcome', 'Outcome'], ['contact_name', 'Spoke with'],
      ['contact_role', 'Their role'], ['minutes_inside', 'Minutes inside'],
      ['meters_from_address', 'Metres from address'], ['how_it_went', 'How it went'],
      ['went_well', 'What went well'], ['went_poorly', 'What went poorly'],
      ['questions_asked', 'Questions asked'], ['unprepared_for', 'Felt unprepared for'],
      ['practice_stance', 'Where they stand'],
      ['next_action', 'Next action'], ['next_visit_due', 'Come back on'], ['note', 'Note'],
    ],
  },
  sites: {
    permission: 'sites:read',
    sql: `SELECT s.name, s.addr, s.city, s.state, s.zip, z.name AS zone, s.tier,
                 s.cadence_days, s.n_providers, s.n_ig, s.n_split, s.dom_category,
                 s.phone, s.best_window, s.geo_source, s.lat, s.lng,
                 s.name_source, s.name_verified,
                 (SELECT max(checked_in_at) FROM visits v
                  WHERE v.site_id = s.id AND v.status = 'complete') AS last_visit
          FROM sites s LEFT JOIN zones z ON z.id = s.zone_id
          WHERE s.active ORDER BY s.n_ig DESC, s.name`,
    columns: [
      ['name', 'Site'], ['addr', 'Address'], ['city', 'City'], ['state', 'State'],
      ['zip', 'ZIP'], ['zone', 'Zone'], ['tier', 'Tier'], ['cadence_days', 'Cadence days'],
      ['n_providers', 'Providers'], ['n_ig', 'IG providers'], ['n_split', 'Splitting'],
      ['dom_category', 'Currently sends to'], ['phone', 'Phone'],
      ['best_window', 'Best window'], ['geo_source', 'Location source'],
      ['lat', 'Latitude'], ['lng', 'Longitude'], ['name_source', 'Name from'],
      ['name_verified', 'Name confirmed'], ['last_visit', 'Last visit'],
    ],
  },
  referrals: {
    permission: 'referrals:read',
    sql: `SELECT r.received_date, s.name AS site, p.name AS prescriber, r.therapy,
                 r.status, u.name AS logged_by, r.note
          FROM referrals r
          LEFT JOIN sites s ON s.id = r.site_id
          LEFT JOIN providers p ON p.id = r.provider_id
          LEFT JOIN users u ON u.id = r.logged_by
          ORDER BY r.received_date DESC`,
    columns: [
      ['received_date', 'Received'], ['site', 'Site'], ['prescriber', 'Prescriber'],
      ['therapy', 'Therapy'], ['status', 'Status'], ['logged_by', 'Logged by'], ['note', 'Note'],
    ],
  },
};

router.get('/export/:what', requireAuth, wrap(async (req, res) => {
  const what = String(req.params.what).replace(/\.csv$/, '');
  const spec = EXPORTS[what];
  if (!spec) {
    return res.status(404).json({ error: `Nothing to export called "${what}".` });
  }
  if (!auth.can(req.user.role, spec.permission)) {
    return res.status(403).json({ error: 'Your role cannot export that.' });
  }
  const rows = await db.many(spec.sql);
  const csv = toCsv(rows, spec.columns.map(([key, label]) => ({ key, label })));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition',
    `attachment; filename="routeboard-${what}-${today()}.csv"`);
  res.send(csv);
}));

// ------------------------------------------------- one person, over time ---
//
// How somebody has been doing, as opposed to what they did on a Tuesday.
// This exists because the tab that was here showed a list of their days,
// which is their schedule read backwards — it answers "where were they" and
// not "how are they doing", and the second is the question somebody opens
// this screen to ask.
//
// Two rules shape what is on it.
//
// One: effort and quality, never credit. Every figure here is something the
// person did or how well they did it — how many days they were out, whether
// the GPS put them at the address they said they were at, whether they wrote
// the visit up, whether the call-back they promised actually happened. There
// is no referral count. Referrals come from identified prescribers and
// attaching a person's name to a count of them is the shape the Anti-Kickback
// Statute is about; the rule is written out at the top of src/attribution.js
// and this endpoint is the place somebody would most want to break it.
//
// Two: every figure comes with the same figure for the window before it. A
// count on its own cannot say whether anybody is getting better.
// Stage advances credited to one person over a window, by the stage they
// reached. Advances only: a manager correcting a stage downwards is not
// something anybody did.
async function stageAdvances(userId, days, tz) {
  const rows = await db.many(
    `SELECT e.to_stage, count(*)::int AS n
       FROM site_stage_events e
      WHERE e.user_id = $1
        AND e.cause <> 'backfill'
        AND (e.from_stage IS NULL OR e.to_stage > e.from_stage)
        AND (e.created_at AT TIME ZONE $3)::date
            > ((now() AT TIME ZONE $3)::date - $2::int)
      GROUP BY e.to_stage ORDER BY e.to_stage`,
    [userId, days, tz]
  );
  const total = rows.reduce((a, r) => a + r.n, 0);
  return {
    total,
    by_stage: rows.map((r) => ({
      stage: r.to_stage, label: stages.label(r.to_stage), n: r.n,
    })),
  };
}

router.get('/review/person', requireAuth, requirePermission('visits:read:all'),
  wrap(async (req, res) => {
    const id = Number(req.query.user);
    // A day, a week, a month, a quarter — or everything. "Everything" is a
    // real answer here: somebody assessing a person for a bonus is not
    // asking about the last ninety days, they are asking what this person
    // has done. It is a very large number of days rather than a special
    // case, so every window below, including the one-before-it comparison,
    // keeps working without a second code path.
    const ALL_DAYS = 36500;
    const asked = String(req.query.days || '');
    const days = asked === 'all' ? ALL_DAYS
      : Math.max(1, Math.min(365, Number(asked) || 90));
    const person = await db.one(
      'SELECT id, name, email, role, active FROM users WHERE id = $1', [id]
    );
    if (!person) return res.status(404).json({ error: 'No such user.' });
    const tz = process.env.BUSINESS_TZ || 'America/New_York';

    // `back` is how many days ago the window ends: 0 for the current window,
    // `days` for the one before it. Both windows are the same length, so the
    // two are comparable without any arithmetic on the screen.
    const visitsIn = (back) => db.one(
      `SELECT count(*)::int                                           AS visits,
              count(DISTINCT site_id)::int                            AS practices,
              count(DISTINCT (checked_in_at AT TIME ZONE $4)::date)::int AS days_out,
              (count(*) FILTER (WHERE meters_from_site IS NOT NULL))::int AS with_gps,
              (count(*) FILTER (WHERE meters_from_site <= 250))::int  AS at_address,
              (count(*) FILTER (WHERE debrief <> '{}'::jsonb))::int   AS written_up,
              COALESCE(round(avg(duration_seconds)
                FILTER (WHERE duration_seconds IS NOT NULL)), 0)::int AS avg_seconds
         FROM visits
        WHERE user_id = $1 AND status = 'complete'
          AND checked_in_at >= now() - (($2::int + $3::int) || ' days')::interval
          AND checked_in_at <  now() - ($3::int || ' days')::interval`,
      [id, days, back, tz]
    );

    // Did the plan get driven. A rep who is given eight stops and does five
    // every day is a different conversation from one who is given five.
    // Days still to come are excluded: an unworked future plan is not a miss.
    const stopsIn = (back) => db.one(
      `SELECT count(*)::int                                      AS stops,
              (count(*) FILTER (WHERE ps.status = 'done'))::int    AS done,
              (count(*) FILTER (WHERE ps.status = 'skipped'))::int AS skipped,
              count(DISTINCT p.plan_date)::int                     AS days_planned
         FROM plan_stops ps JOIN day_plans p ON p.id = ps.plan_id
        WHERE p.user_id = $1
          AND p.plan_date <= CURRENT_DATE
          AND p.plan_date >  CURRENT_DATE - ($2::int + $3::int)
          AND p.plan_date <= CURRENT_DATE - $3::int`,
      [id, days, back]
    );

    const callsIn = (back) => db.one(
      `SELECT count(*)::int                                            AS calls,
              count(DISTINCT site_id)::int                             AS practices,
              count(DISTINCT (called_at AT TIME ZONE $4)::date)::int    AS days_on,
              (count(*) FILTER (WHERE outcome = 'reached'))::int        AS reached,
              (count(*) FILTER (WHERE outcome IN ('reached','gatekeeper')))::int AS answered,
              (count(*) FILTER (WHERE appointment_at IS NOT NULL))::int AS booked,
              (count(*) FILTER (WHERE lead = 'lead'))::int              AS worth_a_visit,
              (count(*) FILTER (WHERE outcome = 'reached'
                AND note IS NOT NULL AND btrim(note) <> ''))::int       AS noted,
              COALESCE(sum(minutes), 0)::int                            AS minutes
         FROM calls
        WHERE user_id = $1
          -- Outbound only. A practice ringing us back is a good thing and is
          -- not work this person did: counting it would inflate both the
          -- call count and the reach rate, and the reach rate is the figure
          -- somebody might be paid on.
          AND direction = 'out'
          AND called_at >= now() - (($2::int + $3::int) || ' days')::interval
          AND called_at <  now() - ($3::int || ' days')::interval`,
      [id, days, back, tz]
    );

    // A promise kept. When a caller writes down a date to ring back, did
    // anybody ring that practice on or after it. Only call-backs whose date
    // has already come are counted — one due next week is not a miss.
    const keptIn = (back) => db.one(
      `SELECT count(*)::int AS promised,
              (count(*) FILTER (WHERE EXISTS (
                 SELECT 1 FROM calls c2
                  WHERE c2.site_id = c.site_id AND c2.id <> c.id
                    AND c2.called_at >= c.callback_on::timestamp AT TIME ZONE $4
              )))::int AS kept
         FROM calls c
        WHERE c.user_id = $1 AND c.callback_on IS NOT NULL
          AND c.callback_on <= CURRENT_DATE
          AND c.called_at >= now() - (($2::int + $3::int) || ' days')::interval
          AND c.called_at <  now() - ($3::int || ' days')::interval`,
      [id, days, back, tz]
    );

    // The shape of the window, a week at a time, for the bar underneath.
    const weeks = await db.many(
      `SELECT week, SUM(visits)::int AS visits, SUM(calls)::int AS calls FROM (
         SELECT date_trunc('week', checked_in_at AT TIME ZONE $3)::date AS week,
                count(*)::int AS visits, 0 AS calls
           FROM visits
          WHERE user_id = $1 AND status = 'complete'
            AND checked_in_at >= now() - ($2::int || ' days')::interval
          GROUP BY 1
         UNION ALL
         SELECT date_trunc('week', called_at AT TIME ZONE $3)::date,
                0, count(*)::int
           FROM calls
          WHERE user_id = $1
            AND called_at >= now() - ($2::int || ' days')::interval
          GROUP BY 1
       ) x GROUP BY week ORDER BY week`,
      [id, days, tz]
    );

    const [visits, visitsBefore, stops, stopsBefore,
      calls, callsBefore, kept, keptBefore] = await Promise.all([
      visitsIn(0), visitsIn(days), stopsIn(0), stopsIn(days),
      callsIn(0), callsIn(days), keptIn(0), keptIn(days),
    ]);

    // Which half of the screen to draw. Role first, because that is what the
    // person is; what they actually did second, because a manager who spends
    // a morning on the phone should still be readable.
    const drives = person.role === 'rep' || visits.visits > 0;
    const dials = person.role === 'caller' || calls.calls > 0;

    res.json({
      person, days, all: days === ALL_DAYS,
      shows: { road: drives || !dials, phone: dials },
      road: { now: { ...visits, ...stops }, before: { ...visitsBefore, ...stopsBefore } },
      phone: {
        now: { ...calls, ...kept },
        before: { ...callsBefore, ...keptBefore },
      },
      weeks: weeks.map((w) => ({ week: asDay(w.week), visits: w.visits, calls: w.calls })),
      // Practices this person moved along in the window.
      //
      // All six stages, credited by name. Two of them — first referral and
      // repeat referrer — are referral counts, which src/attribution.js
      // says the core app does not do per person. This is the exception,
      // on the same basis the points add-on rests on, and the comment in
      // attribution.js says so. The limit worth keeping
      // is this: one person's own screen, never a league table.
      //
      // The backfill is excluded. Nobody earned 48 practices on the
      // morning the feature shipped.
      advances: await stageAdvances(id, days, tz),
    });
  }));

// Every encounter, one row each.
//
// The summary above answers "how much"; this answers "doing what". They are
// different questions and a bonus conversation needs both: 65 calls at 43%
// is a figure, and the sixty-five lines underneath it are the evidence —
// which practices, which outcomes, how long on the phone, what was found
// out. Without them a manager is asked to judge somebody on a percentage.
//
// Newest first, because the recent end is the one being asked about.
router.get('/review/log', requireAuth, requirePermission('visits:read:all'),
  wrap(async (req, res) => {
    const id = Number(req.query.user);
    const ALL_DAYS = 36500;
    const asked = String(req.query.days || '');
    const days = asked === 'all' ? ALL_DAYS
      : Math.max(1, Math.min(365, Number(asked) || 90));
    const limit = Math.max(1, Math.min(2000, Number(req.query.limit) || 500));
    const person = await db.one('SELECT id, name, role FROM users WHERE id = $1', [id]);
    if (!person) return res.status(404).json({ error: 'No such user.' });
    const tz = process.env.BUSINESS_TZ || 'America/New_York';

    // A day, when one is asked for, rather than a window ending now. Picking
    // Tuesday should show Tuesday, not the twenty-four hours up to this
    // moment, which is a different set of visits and would not match the
    // day the rep remembers working.
    const onDay = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.day || ''))
      ? String(req.query.day) : null;
    //
    // $1 is always the person and $3 the time zone; $2 is either the day or
    // the length of the window, which is why the clause is built rather than
    // written twice. The placeholder is spelled {COL} and not $COL: an
    // earlier version substituted `$day` into a clause that also contained
    // `$days`, turning it into `$2s`, and Postgres quite rightly refused it.
    const win = onDay
      ? { clause: '({COL} AT TIME ZONE $3)::date = $2::date', params: [onDay] }
      : { clause: '{COL} >= now() - ($2::int || \' days\')::interval', params: [days] };
    const where = (col) => win.clause.split('{COL}').join(col);
    // Only pass the time zone to a query that actually mentions it. The
    // visits query always does, for the plan-date join; the calls query only
    // does when a single day was asked for, and handing Postgres a parameter
    // the statement never uses is an error, not a courtesy.
    const argsFor = (sql) => (sql.includes('$3') ? [id, ...win.params, tz] : [id, ...win.params]);

    const visitSql = `SELECT v.id, v.checked_in_at AS at, v.started_at, v.ended_at,
              v.duration_seconds, v.outcome, v.contact_name, v.contact_role,
              v.note, v.next_action, v.covered, v.meters_from_site,
              v.debrief, s.id AS site_id, s.name AS site_name, s.city,
              -- The 2.0 debrief, null on anything logged before it existed.
              -- The log says "old form" for those rather than showing a row
              -- of blanks: the old answers are still in v.debrief and were
              -- deliberately not mapped onto the new fields, because a wrong
              -- mapping feeds the decision-maker points rule backwards.
              v.met_who, v.met_name, v.went, v.caller_info, v.next_step,
              v.unanswered,
              ps.skip_reason, ps.skip_note
         FROM visits v
         JOIN sites s ON s.id = v.site_id
         LEFT JOIN plan_stops ps ON ps.site_id = v.site_id
              AND ps.plan_id IN (SELECT id FROM day_plans p
                                  WHERE p.user_id = v.user_id
                                    AND p.plan_date = (v.checked_in_at AT TIME ZONE $3)::date)
        WHERE v.user_id = $1 AND v.status = 'complete'
          AND ${where('v.checked_in_at')}
        ORDER BY v.checked_in_at DESC
        LIMIT ${limit}`;
    const visits = await db.many(visitSql, argsFor(visitSql));

    const callSql = `SELECT c.id, c.called_at AS at, c.outcome, c.minutes, c.spoke_with,
              c.contact_role, c.note, c.next_action, c.callback_on,
              c.appointment_at, c.lead, c.direction,
              s.id AS site_id, s.name AS site_name, s.city
         FROM calls c
         JOIN sites s ON s.id = c.site_id
        WHERE c.user_id = $1
          AND ${where('c.called_at')}
        ORDER BY c.called_at DESC
        LIMIT ${limit}`;
    const calls = await db.many(callSql, argsFor(callSql));

    res.json({
      person,
      days: onDay ? null : days,
      day: onDay,
      all: !onDay && days === ALL_DAYS,
      visits,
      calls,
      // So the screen can say "showing 500 of 812" rather than quietly
      // cutting the evidence off at five hundred.
      truncated: visits.length >= limit || calls.length >= limit,
      limit,
    });
  }));

// The same log as a spreadsheet.
//
// A bonus conversation happens away from the screen, and the evidence has to
// be able to go with it. One row per encounter, visits and calls together in
// time order, because that is the day as it was actually worked.
router.get('/review/log.csv', requireAuth, requirePermission('visits:read:all'),
  wrap(async (req, res) => {
    const id = Number(req.query.user);
    const ALL_DAYS = 36500;
    const asked = String(req.query.days || '');
    const days = asked === 'all' ? ALL_DAYS
      : Math.max(1, Math.min(365, Number(asked) || 90));
    const person = await db.one('SELECT id, name FROM users WHERE id = $1', [id]);
    if (!person) return res.status(404).json({ error: 'No such user.' });
    const tz = process.env.BUSINESS_TZ || 'America/New_York';

    const visits = await db.many(
      `SELECT to_char(v.checked_in_at AT TIME ZONE $3, 'YYYY-MM-DD HH24:MI') AS at,
              'visit' AS what, s.name AS practice, s.city,
              v.outcome, round(v.duration_seconds / 60.0)::int AS minutes,
              v.contact_name AS spoke_with, v.contact_role AS their_role,
              CASE WHEN v.meters_from_site IS NULL THEN 'no GPS'
                   WHEN v.meters_from_site <= 250 THEN 'at the address'
                   ELSE 'away from the address' END AS verified,
              v.note, v.next_action
         FROM visits v JOIN sites s ON s.id = v.site_id
        WHERE v.user_id = $1 AND v.status = 'complete'
          AND v.checked_in_at >= now() - ($2::int || ' days')::interval`,
      [id, days, tz]
    );
    const calls = await db.many(
      `SELECT to_char(c.called_at AT TIME ZONE $3, 'YYYY-MM-DD HH24:MI') AS at,
              CASE WHEN c.direction = 'in' THEN 'call in' ELSE 'call' END AS what,
              s.name AS practice, s.city,
              c.outcome, c.minutes,
              c.spoke_with, c.contact_role AS their_role,
              CASE WHEN c.callback_on IS NOT NULL
                   THEN 'ring back ' || c.callback_on::text ELSE '' END AS verified,
              c.note, c.next_action
         FROM calls c JOIN sites s ON s.id = c.site_id
        WHERE c.user_id = $1
          AND c.called_at >= now() - ($2::int || ' days')::interval`,
      [id, days, tz]
    );

    const rows = [...visits, ...calls]
      .sort((a, b) => String(b.at).localeCompare(String(a.at)));
    const csv = toCsv(rows, [
      { key: 'at', label: 'When' }, { key: 'what', label: 'What' },
      { key: 'practice', label: 'Practice' }, { key: 'city', label: 'City' },
      { key: 'outcome', label: 'Outcome' }, { key: 'minutes', label: 'Minutes' },
      { key: 'spoke_with', label: 'Spoke with' }, { key: 'their_role', label: 'Their role' },
      { key: 'verified', label: 'Note' },
      { key: 'note', label: 'What was said' }, { key: 'next_action', label: 'Next' },
    ]);
    const slug = String(person.name || 'person').toLowerCase().replace(/[^a-z0-9]+/g, '-');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition',
      `attachment; filename="routeboard-${slug}-${asked === 'all' ? 'everything' : `${days}d`}.csv"`);
    res.send(csv);
  }));

// ----------------------------------------------------------- the overall ---
//
// Where the whole thing stands, and whether it is going anywhere.
//
// The brief for this screen was "don't give me junk". So the test applied to
// every number below is: would a different answer change what we do next? A
// count of calls would not — it goes up when nothing is working. The share of
// the territory nobody has ever reached would, and so would whether the
// practices we visit refer more than the ones we do not.
//
// Each figure comes with the one before it, because a number on its own
// cannot say whether anything is improving — which is the actual question.
router.get('/review/overall', requireAuth, requirePermission('visits:read:all'),
  wrap(async (req, res) => {
    const days = Math.max(7, Math.min(365, Number(req.query.days) || 90));

    // How much of the territory has been touched at all. The denominator is
    // practices worth working — a list padded with places that told us not to
    // call makes every percentage look worse than it is.
    const reach = await db.one(
      `SELECT count(*)::int                                            AS practices,
              (count(*) FILTER (WHERE NOT do_not_call
                                  AND visit_policy <> 'no_reps'))::int AS workable,
              (count(*) FILTER (WHERE intel_verified_at IS NOT NULL))::int AS spoken_to,
              (count(*) FILTER (WHERE lead = 'lead'))::int             AS worth_a_visit,
              (count(*) FILTER (WHERE lead = 'dead'
                                   OR do_not_call
                                   OR visit_policy = 'no_reps'))::int  AS said_no,
              (count(*) FILTER (WHERE EXISTS (
                 SELECT 1 FROM visits v WHERE v.site_id = sites.id
                   AND v.status = 'complete')))::int                   AS ever_visited,
              (count(*) FILTER (WHERE EXISTS (
                 SELECT 1 FROM calls c WHERE c.site_id = sites.id)))::int AS ever_called,
              -- Never reached by ANY means. Counting only "never called" and
              -- labelling it "never contacted" put 239 directly above "45
              -- visited at least once", which reads as a contradiction and is
              -- the sort of thing that makes somebody stop trusting a screen.
              (count(*) FILTER (WHERE NOT do_not_call AND visit_policy <> 'no_reps'
                 AND NOT EXISTS (SELECT 1 FROM calls c WHERE c.site_id = sites.id)
                 AND NOT EXISTS (SELECT 1 FROM visits v WHERE v.site_id = sites.id
                                   AND v.status = 'complete')))::int AS never_touched,
              (count(*) FILTER (WHERE EXISTS (
                 SELECT 1 FROM referrals r WHERE r.site_id = sites.id)))::int
                                                                       AS ever_referred
         FROM sites WHERE active`,
    );

    // The same window, and the one before it, so every figure has something to
    // be compared with. Two periods in one pass rather than two round trips.
    const effort = await db.one(
      `SELECT
         (SELECT count(*) FROM visits
           WHERE status = 'complete'
             AND checked_in_at > now() - ($1::int || ' days')::interval)::int        AS visits_now,
         (SELECT count(*) FROM visits
           WHERE status = 'complete'
             AND checked_in_at > now() - (($1::int * 2) || ' days')::interval
             AND checked_in_at <= now() - ($1::int || ' days')::interval)::int       AS visits_before,
         (SELECT count(*) FROM calls
           WHERE called_at > now() - ($1::int || ' days')::interval)::int            AS calls_now,
         (SELECT count(*) FROM calls
           WHERE called_at > now() - (($1::int * 2) || ' days')::interval
             AND called_at <= now() - ($1::int || ' days')::interval)::int           AS calls_before,
         (SELECT count(*) FROM referrals
           WHERE received_date > current_date - $1::int)::int                   AS referrals_now,
         (SELECT count(*) FROM referrals
           WHERE received_date > current_date - ($1::int * 2)
             AND received_date <= current_date - $1::int)::int                  AS referrals_before`,
      [days],
    );

    // The question the whole field program exists to answer: do practices we
    // have actually been to refer more than practices we have not?
    //
    // Stated as a comparison rather than a single rate, because a rate on its
    // own invites the reading that visiting caused it. Practices worth
    // visiting were picked because they were promising, so some of the gap was
    // always going to be there — which is exactly why both sides are shown.
    const effect = await db.one(
      `WITH seen AS (
         SELECT DISTINCT site_id FROM visits WHERE status = 'complete'
       )
       SELECT
         (SELECT count(*) FROM sites s WHERE s.active AND s.id IN (SELECT site_id FROM seen))::int
                                                                        AS visited,
         (SELECT count(*) FROM sites s WHERE s.active AND s.id IN (SELECT site_id FROM seen)
            AND EXISTS (SELECT 1 FROM referrals r WHERE r.site_id = s.id))::int
                                                                        AS visited_referred,
         (SELECT count(*) FROM sites s WHERE s.active AND s.id NOT IN (SELECT site_id FROM seen))::int
                                                                        AS unvisited,
         (SELECT count(*) FROM sites s WHERE s.active AND s.id NOT IN (SELECT site_id FROM seen)
            AND EXISTS (SELECT 1 FROM referrals r WHERE r.site_id = s.id))::int
                                                                        AS unvisited_referred`,
    );

    // Where the referrals that do arrive are getting stuck.
    const pipeline = await db.many(
      `SELECT status, count(*)::int AS n FROM referrals
        WHERE received_date > current_date - $1::int
        GROUP BY status ORDER BY n DESC`,
      [days],
    );

    // What the phones keep running into. Only the outcomes that imply an
    // action: a wall of "no answer" is noise, a wall of "wrong address" is a
    // morning's work for somebody.
    const friction = await db.one(
      `SELECT
         (SELECT count(*) FROM sites WHERE active AND addr_suspect_at IS NOT NULL)::int
           AS addresses_wrong,
         (SELECT count(*) FROM sites s WHERE s.active
            AND EXISTS (SELECT 1 FROM calls c WHERE c.site_id = s.id
                          AND c.outcome = 'wrong_number')
            AND NOT EXISTS (SELECT 1 FROM calls c2 WHERE c2.site_id = s.id
                          AND c2.outcome <> 'wrong_number'
                          AND c2.called_at > (SELECT max(c3.called_at) FROM calls c3
                                               WHERE c3.site_id = s.id
                                                 AND c3.outcome = 'wrong_number')))::int
           AS numbers_wrong,
         (SELECT count(*) FROM sites WHERE active AND (lat IS NULL OR lng IS NULL))::int
           AS unplaced,
         (SELECT count(*) FROM sites WHERE active AND geo_source = 'zip_centroid')::int
           AS only_zip_centroid`,
    );

    const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null);
    res.json({
      days,
      reach: {
        ...reach,
        spoken_to_pct: pct(reach.spoken_to, reach.workable),
        visited_pct: pct(reach.ever_visited, reach.workable),
      },
      effort,
      effect: {
        ...effect,
        visited_pct: pct(effect.visited_referred, effect.visited),
        unvisited_pct: pct(effect.unvisited_referred, effect.unvisited),
        // Enough on both sides for the comparison to mean anything — and that
        // means enough REFERRALS, not just enough practices. Gating on
        // practice counts alone, 45 visited practices with no referrals
        // against 195 unvisited with one would be presented as a finding, and
        // the finding would read "visiting hurts". It is one referral.
        meaningful: effect.visited >= 10 && effect.unvisited >= 10
          && (effect.visited_referred + effect.unvisited_referred) >= 10,
      },
      pipeline,
      friction,
    });
  }));

module.exports = router;
module.exports.toCsv = toCsv;
