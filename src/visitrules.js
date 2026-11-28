// The rules that decide whether a rep may be sent to a practice on a given
// day, and how a day with fixed appointments in it is ordered.
//
// Pure functions over plain objects: no database and no clock, so src/schedule.js
// can keep the same promise. Everything that has to read the calls table lives
// in src/appointments.js, which is the only caller that needs one.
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

const scoring = require('./scoring');
const { words: W } = require('./terms');
const routeplan = require('./routeplan');

const DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function parseDay(s) {
  const [y, m, d] = String(s).slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12));
}
const dayOfWeek = (s) => DOW[parseDay(s).getUTCDay()];

/** The appointment at this site on this date, from an appointments map. */
function find(bySite, siteId, date) {
  const list = bySite && bySite.get ? bySite.get(siteId) : null;
  if (!list) return null;
  return list.filter((a) => a.date === date)
    .sort((a, b) => String(a.time).localeCompare(String(b.time)))[0] || null;
}

// --- may a rep be sent here, on this date? ----------------------------------

const HELD = {
  no_reps: 'Told us they do not see reps',
  needs_appointment: 'Appointment only, and none is booked',
  get prescriber_away() { return `${W().Contact} is not in on the days being routed`; },
};

/**
 * @param site  a row from listSites()
 * @param date  YYYY-MM-DD
 * @param appt  the appointment at this site on this date, or null
 * @returns {{ok: boolean, why: string|null}}
 */
function visitableOn(site, date, appt = null) {
  if (!site) return { ok: false, why: 'no_reps' };
  if (site.visit_policy === 'no_reps') return { ok: false, why: 'no_reps' };

  // Somebody rang up and was told to come. That settles every question below
  // it, including which day the prescriber is usually in.
  if (appt) return { ok: true, why: null };

  if (site.visit_policy === 'appointment') return { ok: false, why: 'needs_appointment' };

  const days = Array.isArray(site.provider_days) ? site.provider_days : [];
  if (days.length && date) {
    const want = new Set(days.map((d) => String(d).slice(0, 3).toLowerCase()));
    if (!want.has(dayOfWeek(date))) return { ok: false, why: 'prescriber_away' };
  }
  return { ok: true, why: null };
}

/** The days of the week this practice can be visited, or null for any. */
function daysFor(site) {
  const days = Array.isArray(site && site.provider_days) ? site.provider_days : [];
  if (!days.length) return null;
  return new Set(days.map((d) => String(d).slice(0, 3).toLowerCase()));
}

// --- ordering a day that has fixed points in it -----------------------------

// The working assumptions behind "can the rep still make it". Deliberately
// constants rather than settings: one more knob on the schedule screen costs
// more than the precision is worth, and both are only used to decide stop
// order, never shown as a promise to anybody.
const DAY_STARTS_AT = 8 * 60 + 30;   // leaves the pharmacy at 8:30
const VISIT_MINUTES = 15;            // the same planning figure schedule.js uses

// Minutes past midnight, or null when there is no readable time.
//
// Null matters as much as the number. An appointment row with no time must
// constrain nothing — read as midnight it makes every possible arrival "late",
// and the day comes back with the appointment on it and every other stop
// silently thrown away.
const hhmm = (t) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(t == null ? '' : t).trim());
  if (!m) return null;
  const mins = Number(m[1]) * 60 + Number(m[2]);
  return mins >= 0 && mins < 24 * 60 ? mins : null;
};

/** Minute-of-day the rep reaches each stop, leaving base at DAY_STARTS_AT. */
function arrivalTimes(base, seq) {
  const out = [];
  let t = DAY_STARTS_AT;
  let cur = base;
  for (const s of seq) {
    if (s.lat != null && s.lng != null && cur) t += scoring.driveMinutes(cur, s);
    out.push(t);
    t += VISIT_MINUTES;
    if (s.lat != null && s.lng != null) cur = s;
  }
  return out;
}

/**
 * Order a day's stops around its appointments.
 *
 * Without an appointment the day is a travelling-salesman problem and the
 * nearest-neighbour ordering in scoring.orderRoute is the right answer. With
 * one, it is not: a ten o'clock appointment is a fixed point, and a route that
 * visits it fourth because fourth is geographically tidy misses it.
 *
 * So the appointments become a backbone in time order and every other stop is
 * dropped into whichever gap costs the least extra driving — but only if the
 * rep can still reach every appointment by its time. That second half is the
 * part that matters. Cheapest insertion on its own will happily put five tidy
 * stops ahead of a ten o'clock appointment in another zone and have the rep
 * arrive at two, which keeps the appointment on the route and misses it in
 * real life, which is worse than never having scheduled it.
 *
 * A stop that cannot be fitted anywhere without making the rep late for an
 * appointment is left off rather than forced in: a shorter day that works
 * beats a full one that misses the only certain stop on it. In practice this
 * rarely fires, because the gap after the last appointment is always safe —
 * it is here so that adding a second anchor later cannot quietly start
 * producing days that miss one.
 */
function orderAround(base, stops, apptOf, options = {}) {
  // Where the day finishes.
  //
  // Unset means back where it started. routeplan.OPEN means it finishes at its
  // last stop — the rep drives home from there, which is not a leg of the
  // route and not a figure the app should be quoting at anybody. That is what
  // a rep's day passes, and it changes the answer, not just the total: a loop
  // wants the stops arranged around the pharmacy, an open day wants them
  // strung outward so the last one is the far one.
  //
  // It is also still used for its original purpose — reordering what is left
  // of a day the rep is already out driving starts from wherever they are
  // standing, and treating that as a loop back to that spot optimises a
  // journey nobody is making.
  const endAt = options.endAt === undefined ? base : options.endAt;
  const anchors = stops.filter((s) => apptOf(s))
    .sort((a, b) => String(apptOf(a).time).localeCompare(String(apptOf(b).time)));
  const free = stops.filter((s) => !apptOf(s));

  if (!anchors.length) return scoring.orderRoute(base, free, endAt);
  // Nothing to fit around the appointments: the backbone is the route.
  if (!free.length) return anchors;

  // Is this a day the rep could actually drive? Two things have to hold, and
  // the second one is easy to forget because the insertion pass below could
  // never break it: it only ever adds stops between the appointments, never
  // moves them. The solver pass at the end can move anything, so the rule has
  // to be stated rather than assumed.
  //
  //   Nothing is late.      An appointment reached after its time is an
  //                         appointment missed.
  //   Nothing is early by    A nine-thirty and a two o'clock have to be driven
  //   hours.                 in that order. Turning up at the two o'clock
  //                          practice at nine satisfies "not late" and is not
  //                          a visit anybody agreed to.
  //
  // An appointment with no readable time constrains nothing but its position
  // relative to the others.
  const keepsAppointments = (seq) => {
    const at = arrivalTimes(base, seq);
    let last = -1;
    for (let i = 0; i < seq.length; i++) {
      const a = apptOf(seq[i]);
      if (!a) continue;
      const due = hhmm(a.time);
      if (due == null) continue;
      if (at[i] > due) return false;
      if (due < last) return false;
      last = due;
    }
    return true;
  };

  const placed = [...anchors];
  // Best first, so the stop most worth having gets the pick of the gaps.
  const rest = [...free].sort((a, b) => (Number(b.score) || 0) - (Number(a.score) || 0));
  // Minutes, not miles: the insertion cost has to agree with what the solver
  // below is minimising, or the two of them pull in different directions.
  const hop = (a, b) => ((a && b && a.lat != null && b.lat != null)
    ? scoring.driveMinutesExact(a, b) : 0);

  // A practice with no coordinates cannot be placed by distance, so it goes on
  // the end rather than being dropped — it is a real stop and the rep can still
  // drive to it from the address.
  const unplaceable = rest.filter((s) => s.lat == null || s.lng == null);
  for (const s of rest) {
    if (s.lat == null || s.lng == null) continue;
    let bestAt = -1; let bestCost = Infinity;
    // Every gap, counting the pharmacy at both ends of the day.
    for (let i = 0; i <= placed.length; i++) {
      const before = i === 0 ? base : placed[i - 1];
      const after = i === placed.length ? base : placed[i];
      const cost = hop(before, s) + hop(s, after) - hop(before, after);
      if (cost >= bestCost) continue;
      const trial = [...placed];
      trial.splice(i, 0, s);
      if (!keepsAppointments(trial)) continue;
      bestCost = cost; bestAt = i;
    }
    if (bestAt >= 0) placed.splice(bestAt, 0, s);
  }

  // Everything above only ever inserts; it never revisits a decision it made
  // three stops ago. Hand the result to the solver as a starting point and let
  // it shorten what it can, refusing any order that would make the rep late.
  // It cannot come back worse than what it was given.
  const tightened = routeplan.shortest(base, placed, scoring.driveMinutesExact, {
    seed: placed,
    allowed: keepsAppointments,
    exactOk: false,
    end: endAt,
  });
  return tightened.concat(unplaceable);
}

module.exports = {
  visitableOn, daysFor, orderAround, arrivalTimes, find, dayOfWeek,
  HELD, DAY_STARTS_AT, VISIT_MINUTES,
};
