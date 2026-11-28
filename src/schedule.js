// Scheduling routes weeks or months ahead.
//
// A day plan already works for any date — the rep's screen just loads whichever
// plan matches today. What was missing is a way to lay out many days at once,
// sensibly, without the manager hand-building each one.
//
// The rules that make a generated schedule worth following:
//
//   One zone per day.      Driving across the metro twice in a morning wastes
//                          the day; a zone is already a tight cluster of ZIPs.
//   Respect the cadence.   A tier A site is worth every 14 days, not twice in
//                          one week. Both the real last visit and anything
//                          scheduled earlier in this same run count.
//   Highest value first.   Within those constraints, the best available sites
//                          go on the earliest dates, so a schedule that gets
//                          abandoned halfway still covered the right ground.
//
// Everything here is a pure function over plain objects: no database, no clock.
// The caller supplies today's date, so tests are not hostage to the calendar.

const scoring = require('./scoring');
const rules = require('./visitrules');

const DAY_MS = 24 * 60 * 60 * 1000;
const DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

// Time inside a practice, for the estimate on the schedule preview. Fifteen
// minutes is a drop-in that gets past the desk: it is a planning figure, not
// a target, and the real number is in the debriefs once there are enough of
// them. Deliberately a constant rather than a setting — one more knob on that
// screen would cost more than the accuracy is worth.
const VISIT_MINUTES = 15;

// Dates are handled as plain YYYY-MM-DD strings in the business timezone.
// Parsing them as UTC noon keeps a day from sliding either side of midnight.
function parseDay(s) {
  const [y, m, d] = String(s).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12));
}
function fmtDay(dt) {
  return dt.toISOString().slice(0, 10);
}
function addDays(s, n) {
  return fmtDay(new Date(parseDay(s).getTime() + n * DAY_MS));
}
function dayOfWeek(s) {
  return DOW[parseDay(s).getUTCDay()];
}
function daysBetween(a, b) {
  return Math.round((parseDay(b) - parseDay(a)) / DAY_MS);
}

// The working dates a schedule covers: every chosen weekday between start and
// start + weeks, minus anything the manager excluded (holidays, leave).
function workingDates({ start, weeks = 4, days = ['mon', 'tue', 'wed', 'thu', 'fri'], skip = [] }) {
  const wanted = new Set(days.map((d) => String(d).slice(0, 3).toLowerCase()));
  const skipSet = new Set(skip);
  const out = [];
  const total = Math.max(1, Math.min(53, Number(weeks) || 4)) * 7;
  for (let i = 0; i < total; i++) {
    const date = addDays(start, i);
    if (!wanted.has(dayOfWeek(date))) continue;
    if (skipSet.has(date)) continue;
    out.push(date);
  }
  return out;
}

// When is this site next worth a visit? Never-visited sites are available now.
// pg hands back a Date for a timestamp column and a string for a date column,
// and a hand-built object may hold either — normalise before doing any maths
function asDay(v) {
  if (!v) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  const s = String(v);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}

function readyOn(site, today, planned) {
  const cadence = Math.max(1, Number(site.cadence_days) || 30);
  const last = asDay(site.last_visit_at);
  let next = last ? addDays(last, cadence) : today;

  // A stop somebody has already planned counts as a visit on the day it is
  // planned for. Without this, three runs over the same zone pick the same
  // six practices, because "who is past their cadence" has the same answer
  // every time until somebody actually drives there.
  const plan = planned && planned.get ? planned.get(site.id) : null;
  const planDay = plan ? asDay(plan.date) : null;
  if (planDay) {
    const after = addDays(planDay, cadence);
    if (after > next) next = after;
  }
  return next < today ? today : next;
}

/**
 * Lay out a schedule.
 *
 * sites    – as listSites() returns them: id, name, zone, score, cadence_days,
 *            last_visit_at, lat, lng, tier, n_ig, visit_policy, provider_days
 * options  – start, weeks, days, skip, stopsPerDay, zones (optional allow-list),
 *            today (YYYY-MM-DD), base ({lat,lng}) for route ordering,
 *            appointments (Map site_id -> [{date,time,...}], from
 *            appointments.between) — booked visits that must be kept
 *
 * Returns { days: [{ date, zone, stops: [site...] }], unused, held, summary }.
 */
// Straight-line miles between two points, for deciding which cluster is next
// along. Deliberately not drive time: this picks the order of the groups, and
// routeplan.js works out the order of the stops inside them.
const MI_PER_DEG = 69.0;
function apart(a, b) {
  if (!a || !b || a.lat == null || b.lat == null) return Infinity;
  const dLat = (b.lat - a.lat) * MI_PER_DEG;
  const dLng = (b.lng - a.lng) * MI_PER_DEG * Math.cos((a.lat * Math.PI) / 180);
  return Math.sqrt(dLat * dLat + dLng * dLng);
}

/** The zone to label a day with: whichever one most of its stops are in. */
function pickedZone(stops) {
  if (!stops.length) return null;
  const tally = new Map();
  for (const s of stops) tally.set(s.zone, (tally.get(s.zone) || 0) + 1);
  return [...tally.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))[0][0];
}

/**
 * Fill a day from whole clusters, nearest cluster next.
 *
 * @param ready    sites that could be visited on this date, best score first
 * @param booked   appointments already on the day; they settle where it starts
 * @param room     how many more stops fit
 * @param index    Map of cluster id -> { lat, lng, label }, or null when
 *                 nothing has been clustered yet
 */
function packByCluster(ready, booked, room, index) {
  if (room <= 0 || !ready.length) return [];

  // No clusters built: behave exactly as this did before, one zone per day.
  if (!index || !index.size) {
    const byZone = new Map();
    for (const s of ready) {
      if (!byZone.has(s.zone)) byZone.set(s.zone, []);
      byZone.get(s.zone).push(s);
    }
    let bestZone = null;
    let bestValue = -1;
    if (booked.length) {
      const tally = new Map();
      for (const b of booked) tally.set(b.zone, (tally.get(b.zone) || 0) + 1);
      bestZone = [...tally.entries()].sort((a, b) => b[1] - a[1])[0][0];
    } else {
      for (const [zone, list] of byZone) {
        const value = list.slice(0, room).reduce((t, s) => t + s.score, 0);
        if (value > bestValue) { bestValue = value; bestZone = zone; }
      }
    }
    return (byZone.get(bestZone) || []).slice(0, room);
  }

  const groups = new Map();
  for (const s of ready) {
    // A practice with no cluster is its own group, so it can still be picked
    // up — it just never pulls the day towards itself.
    const key = s.cluster_id == null ? `solo:${s.id}` : s.cluster_id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }

  const where = (key) => (index.get(key)
    || (groups.get(key) && groups.get(key)[0]) || null);

  const out = [];
  const used = new Set();
  // Where the rep is standing as the day is built up. It moves to each cluster
  // as that cluster is packed, so "nearest next" means nearest to the last
  // place they will be, not nearest to the pharmacy.
  let from = null;

  if (booked.length) {
    // An appointment decides where the day starts: the rep has to be in that
    // corner of the map at a fixed time, so everything else is chosen around
    // it. Note this anchors on the booking's POSITION, not on its cluster
    // having anything else due in it — a booking in a cluster with no other
    // work still holds the day over there, which is the whole point. Getting
    // this wrong sent the rep to the best-scoring cluster at the far end of
    // the county and then back across it for a ten o'clock.
    const tally = new Map();
    for (const b of booked) {
      const key = b.cluster_id == null ? `solo:${b.id}` : b.cluster_id;
      tally.set(key, (tally.get(key) || 0) + 1);
    }
    const anchor = [...tally.entries()].sort((a, b) => b[1] - a[1])[0][0];
    from = index.get(anchor) || booked[0] || null;
  } else {
    // Nothing booked: open in the cluster whose due practices are worth most,
    // so a schedule abandoned halfway still covered the right ground.
    let best = -1;
    let startKey = null;
    for (const [key, list] of groups) {
      const value = list.slice(0, room).reduce((t, s) => t + s.score, 0);
      if (value > best) { best = value; startKey = key; }
    }
    if (startKey != null) {
      used.add(startKey);
      for (const s of groups.get(startKey)) {
        if (out.length >= room) break;
        out.push(s);
      }
      from = where(startKey);
    }
  }

  // Then outwards, nearest cluster first, finishing each before moving on.
  while (out.length < room && used.size < groups.size) {
    let next = null;
    let nearest = Infinity;
    for (const key of groups.keys()) {
      if (used.has(key)) continue;
      const d = from ? apart(from, where(key)) : 0;
      if (d < nearest) { nearest = d; next = key; }
    }
    if (next == null) break;
    used.add(next);
    for (const s of groups.get(next)) {
      if (out.length >= room) break;
      out.push(s);
    }
    from = where(next) || from;
  }
  return out;
}

function buildSchedule(sites, options = {}) {
  const {
    start,
    weeks = 4,
    days = ['mon', 'tue', 'wed', 'thu', 'fri'],
    skip = [],
    stopsPerDay = 8,
    zones = null,
    today = start,
    base = null,
    appointments = new Map(),
    // site_id -> { date, rep, plan_id } for stops already on somebody's route
    planned = new Map(),
    // [{ id, label, lat, lng }] — the groups a day is packed out of. Left out,
    // or empty, and this falls back to one zone per day.
    clusters = [],
  } = options;

  if (!start) throw Object.assign(new Error('A start date is required.'), { status: 400 });
  const perDay = Math.max(1, Math.min(20, Number(stopsPerDay) || 8));
  const dates = workingDates({ start, weeks, days, skip });
  const clusterIndex = new Map(
    (clusters || [])
      .filter((c) => c && c.id != null && c.lat != null && c.lng != null)
      .map((c) => [c.id, { lat: Number(c.lat), lng: Number(c.lng), label: c.label }]),
  );

  const allowed = zones && zones.length ? new Set(zones) : null;
  const copy = (s) => ({
    id: s.id,
    name: s.name,
    zone: s.zone || 'Unzoned',
    cluster_id: s.cluster_id == null ? null : Number(s.cluster_id),
    cluster: s.cluster || null,
    tier: s.tier,
    score: Number(s.score) || 0,
    cadence_days: Math.max(1, Number(s.cadence_days) || 30),
    n_ig: Number(s.n_ig) || 0,
    city: s.city,
    addr: s.addr,
    lat: s.lat,
    lng: s.lng,
    visit_policy: s.visit_policy || 'unknown',
    provider_days: Array.isArray(s.provider_days) ? s.provider_days : [],
    availableOn: readyOn(s, today, planned),
    // why it is not available, where that reason is somebody else's route
    planned_for: planned && planned.get && planned.get(s.id)
      ? planned.get(s.id) : null,
  });

  // one working copy per site, so the caller's objects are never mutated
  const pool = sites
    .filter((s) => s.lat != null && s.lng != null)
    .filter((s) => !allowed || allowed.has(s.zone))
    .map(copy);

  // Everything, keyed by id, for appointments. A booked visit is kept even at
  // a practice the zone filter left out or that has no coordinates: somebody
  // agreed to be there, and a filter the manager set for the automatic picking
  // is not a reason to drop a commitment.
  const anySite = new Map(sites.map((s) => [s.id, copy(s)]));
  const inPool = new Map(pool.map((s) => [s.id, s]));
  const apptOn = (siteId, date) => rules.find(appointments, siteId, date);

  const scheduled = [];
  const out = [];

  for (const date of dates) {
    // Appointments first. These are not candidates, they are commitments, and
    // they go on the day before anything is chosen by score.
    //
    // Each one is a per-day copy: the appointment belongs to this date, and
    // writing it onto the shared pool object would leave the practice looking
    // booked on every later date it came up on.
    const booked = [];
    const bookedIds = new Set();
    for (const [siteId, list] of appointments) {
      const a = list.find((x) => x.date === date);
      if (!a) continue;
      const s = inPool.get(siteId) || anySite.get(siteId);
      if (!s || bookedIds.has(siteId)) continue;
      booked.push({ ...s, appointment: a });
      bookedIds.add(siteId);
    }

    const room = Math.max(0, perDay - booked.length);
    const ready = pool
      .filter((s) => !bookedIds.has(s.id))
      // A practice with a booking somewhere in this horizon is visited then,
      // and not picked as a walk-in on some other day first. Two visits two
      // days apart is a wasted stop and looks disorganised to the practice —
      // the booking is the visit, and the cadence starts from it.
      .filter((s) => !appointments.has(s.id))
      .filter((s) => s.availableOn <= date)
      .filter((s) => rules.visitableOn(s, date, apptOn(s.id, date)).ok)
      .sort((a, b) => b.score - a.score);

    if (!ready.length && !booked.length) { out.push({ date, zone: null, stops: [] }); continue; }

    // Fill the day a cluster at a time, nearest cluster next.
    //
    // This used to pick one zone and take the best-scoring sites in it. A zone
    // is a county, which is forty minutes across, so "one zone per day" could
    // still have a rep criss-crossing it all afternoon — the eight highest
    // scores in Hamilton County are not eight practices near each other.
    //
    // A cluster is the set you would park once for. So the day starts at the
    // cluster worth the most, takes everything in it that is due, and when the
    // day is not full yet moves to the cluster closest to the one just packed
    // — and on, until the day is full. The practices next door get done
    // together, which is what makes the mileage come down.
    //
    // Falls back to the old zone behaviour when nothing has been clustered,
    // so a database that has not been through a rebuild still plans days.
    const fill = packByCluster(ready, booked, room, clusterIndex);
    const picked = [...booked, ...fill];
    const bestZone = pickedZone(picked);
    // Order them to cut driving, out from the pharmacy and finishing at the
    // last stop — but around the appointments, which are fixed in time. See
    // appointments.js. Open-ended, the same as the day the rep will drive, so
    // the preview and the route agree on both the order and the mileage.
    const ordered = base
      ? rules.orderAround(base, picked, (s) => s.appointment, { endAt: scoring.OPEN })
      : picked;

    for (const s of picked) {
      // The cadence has to advance on the pool object, not on the per-day copy
      // a booked stop is made from, or a practice with an appointment could be
      // auto-picked again the following week.
      const live = inPool.get(s.id);
      if (live) live.availableOn = addDays(date, live.cadence_days);
      scheduled.push({ date, site: s });
    }
    // What this day actually costs the rep, worked out from the same leg
    // maths the day plan uses — the drive out and between every stop, plus
    // the time inside. A manager setting up eight weeks of routes is
    // committing somebody's time, and "8 stops" does not say how much. No
    // drive back: the day ends at the last practice.
    const legs = base ? scoring.routeLegs(base, ordered) : null;
    out.push({
      date, zone: bestZone, stops: ordered,
      drive_minutes: legs ? Math.round(legs.totalMinutes) : null,
      miles: legs ? Math.round(legs.totalMiles) : null,
      visit_minutes: ordered.length * VISIT_MINUTES,
      day_minutes: legs ? Math.round(legs.totalMinutes) + ordered.length * VISIT_MINUTES : null,
    });
  }

  const usedIds = new Set(scheduled.map((x) => x.site.id));
  const totalStops = out.reduce((t, d) => t + d.stops.length, 0);
  const bookedStops = out.reduce(
    (t, d) => t + d.stops.filter((s) => s.appointment).length, 0
  );

  // Why a practice never came up, when the reason was a rule rather than its
  // score. A practice quietly dropped because the prescriber is only in on a
  // day nobody is routing is exactly the thing that goes unnoticed for a
  // quarter, so it is counted and named rather than left to be discovered.
  const held = [];
  for (const s of pool) {
    if (usedIds.has(s.id)) continue;
    let why = null;
    for (const date of dates) {
      const v = rules.visitableOn(s, date, rules.find(appointments, s.id, date));
      if (v.ok) { why = null; break; }      // some day in the horizon worked
      why = why || v.why;
    }
    if (why) {
      held.push({
        id: s.id, name: s.name, zone: s.zone, score: s.score,
        why, reason: rules.HELD[why] || why,
        days: s.provider_days.length ? s.provider_days : null,
      });
    }
  }
  // Practices left out because somebody is already going there. Named rather
  // than silently dropped: a manager looking at a thin week needs to know the
  // difference between "the territory is exhausted" and "the other rep has
  // these on Thursday".
  const alreadyPlanned = [];
  for (const s of pool) {
    if (usedIds.has(s.id) || !s.planned_for) continue;
    alreadyPlanned.push({
      id: s.id,
      name: s.name,
      zone: s.zone,
      date: asDay(s.planned_for.date),
      rep: s.planned_for.rep || 'somebody',
    });
  }

  const emptyDays = out.filter((d) => !d.stops.length).length;
  const driveMin = out.reduce((t, d) => t + (d.drive_minutes || 0), 0);
  const dayMin = out.reduce((t, d) => t + (d.day_minutes || 0), 0);

  return {
    days: out,
    summary: {
      days: out.length,
      working_days: dates.length,
      stops: totalStops,
      booked_stops: bookedStops,
      held_back: held.length,
      already_planned: alreadyPlanned.length,
      sites_touched: usedIds.size,
      sites_available: pool.length,
      empty_days: emptyDays,
      zones: [...new Set(out.map((d) => d.zone).filter(Boolean))],
      first_date: dates[0] || null,
      last_date: dates[dates.length - 1] || null,
      drive_minutes: driveMin,
      day_minutes: dayMin,
      miles: out.reduce((t, d) => t + (d.miles || 0), 0),
      longest_day_minutes: Math.max(0, ...out.map((d) => d.day_minutes || 0)),
    },
    // sites that never came up: useful for telling the manager the horizon is
    // longer than the list can fill, or that a zone filter was too narrow
    unused: pool.filter((s) => !usedIds.has(s.id)).map((s) => ({
      id: s.id, name: s.name, zone: s.zone, score: s.score,
    })),
    // the subset of those that were held back by a rule, with the rule named
    held: held.sort((a, b) => b.score - a.score),
    // and the ones somebody else is already going to, with who and when
    already_planned: alreadyPlanned.sort((a, b) => String(a.date).localeCompare(String(b.date))),
  };
}

// Group days into calendar weeks (Monday first) for a readable table.
function byWeek(days) {
  const weeks = new Map();
  for (const d of days) {
    const dt = parseDay(d.date);
    const dow = (dt.getUTCDay() + 6) % 7;         // Monday = 0
    const monday = addDays(d.date, -dow);
    if (!weeks.has(monday)) weeks.set(monday, { week_of: monday, days: [] });
    weeks.get(monday).days.push(d);
  }
  return [...weeks.values()].sort((a, b) => (a.week_of < b.week_of ? -1 : 1));
}

module.exports = {
  buildSchedule, workingDates, byWeek, asDay,
  addDays, dayOfWeek, daysBetween, fmtDay, parseDay, readyOn,
  packByCluster, pickedZone, apart,
};
