// Who to call next, and why.
//
// A caller with 240 practices and a phone needs an order, not a list. The order
// that pays is not "highest score first" — it is "whatever a rep is about to
// drive to and we still know nothing about". A confirmed contact name at a site
// scheduled for Thursday is worth more than a confirmed contact name at a site
// nobody is visiting this quarter.
//
// Pure function, no database, so the ranking can be tested on its own.

// What a phone call is supposed to establish. Each of these shows on the queue
// card as a thing to ask, and disappears once it is answered.
const zone = require('./zone');
const { words: W } = require('./terms');

const NEEDS = {
  get name() { return `Confirm the ${W().office} name`; },
  get contact() { return `Who handles ${W().referrals}`; },
  policy:  'Do they see reps',
  window:  'Best day and time',
  get days() { return `Which days the ${W().contact} is in`; },
  phone:   'A working number',
};

const OUTCOMES = {
  reached:      'Reached someone',
  gatekeeper:   'Blocked at reception',
  voicemail:    'Left a voicemail',
  no_answer:    'No answer',
  callback:     'Asked to call back',
  wrong_number: 'Wrong number',
  // The number works and somebody answered, but the practice is not where the
  // list says it is — they have moved, or the claims data carried a billing
  // address. Worth its own outcome because the fix is completely different
  // from a wrong number: a rep is about to drive to that address.
  wrong_address: 'Wrong address',
  refused:      'Asked not to be called',
};

// Outcomes that mean the number itself is the problem, so the cooldown should
// not apply — there is nothing to wait for, the record needs fixing.
const BAD_NUMBER = new Set(['wrong_number']);

// Outcomes that mean the address is the problem. A practice whose address is
// wrong must not go on a route: the rep drives to an empty suite and logs a
// visit that never happened. It stays callable — the phone still works.
const BAD_ADDRESS = new Set(['wrong_address']);

const VISIT_POLICY = {
  walk_in:     'Walk-ins fine',
  appointment: 'Appointment only',
  no_reps:     'Does not see reps',
  unknown:     'Unknown',
};

// cooldown_days is for a call nobody answered: you are trying to catch
// somebody at a different moment of the day, so a few days is right.
//
// reached_cooldown_days is for a practice you actually spoke to and still have
// gaps on. Three days is wrong there — the same receptionist is at the same
// desk, the answer will be the same, and asking the same questions every few
// days is how a caller becomes the person a practice avoids. Three weeks is a
// different week of the month and a fair chance of a different person.
//
// no_answer_limit is where the phone gives up. A practice that has swallowed
// three calls in a row is not a practice that wants calling a fourth time; it
// is one that wants a better number or somebody at the door. Three is a fair
// go and is the number in the spec; a manager can raise it.
const DEFAULTS = {
  cooldown_days: 3, reached_cooldown_days: 21, stale_days: 180, horizon_days: 21,
  no_answer_limit: 3,
};

// Outcomes that mean a human was on the other end.
const SPOKE_TO = new Set(['reached', 'gatekeeper']);

// Outcomes where nobody was on the other end at all. A voicemail is not a
// contact: nothing was established and nobody at the practice necessarily
// knows we rang.
const UNANSWERED = new Set(['voicemail', 'no_answer']);

/**
 * How many calls in a row, counting back from the most recent, nobody
 * answered.
 *
 * In a row is the whole rule. Three voicemails spread over a year with
 * conversations in between is a practice that answers the phone; three in a
 * row is one that does not. Anybody picking up — including a receptionist who
 * blocked us, which is an answer — resets it to nothing.
 *
 * @param outcomes call outcomes at one practice, newest first
 */
function noAnswerStreak(outcomes) {
  let n = 0;
  for (const o of outcomes || []) {
    if (!UNANSWERED.has(o)) break;
    n += 1;
  }
  return n;
}

/** Has the phone had its fair go at this practice? */
function overNoAnswerLimit(outcomes, limit = DEFAULTS.no_answer_limit) {
  const n = Math.max(1, Number(limit) || DEFAULTS.no_answer_limit);
  return noAnswerStreak(outcomes) >= n;
}

const DAY_LABEL = {
  mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun',
};

/** YYYY-MM-DD → whole days from `from` to `to`. Negative means in the past. */
function dayDiff(from, to) {
  if (!from || !to) return null;
  const a = Date.parse(`${String(from).slice(0, 10)}T12:00:00Z`);
  const b = Date.parse(`${String(to).slice(0, 10)}T12:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.round((b - a) / 86400000);
}

/**
 * A timestamp (or date) as a YYYY-MM-DD string.
 *
 * A timestamp is converted in the business timezone, not UTC. Everything this
 * module compares against is the business day — `today` comes from
 * todayIn(BUSINESS_TZ) — and mixing the two makes every age off by one for
 * the hours between evening here and midnight in London. A value that is
 * already a plain date has no timezone to convert and is passed through.
 */
// Built per zone and kept, so a manager changing the time zone takes effect
// without a restart. zone.get() names a zone; it never reads the clock.
const fmtCache = new Map();
function fmtFor(kind) {
  const tz = zone.get();
  const key = `${kind}|${tz}`;
  if (!fmtCache.has(key)) {
    fmtCache.set(key, kind === 'day'
      ? new Intl.DateTimeFormat('en-CA', {
        timeZone: zone.get(), year: 'numeric', month: '2-digit', day: '2-digit',
      })
      : new Intl.DateTimeFormat('en-US', {
        timeZone: zone.get(), hour: 'numeric', minute: '2-digit',
      }));
  }
  return fmtCache.get(key);
}
const DAY_FMT = { format: (d) => fmtFor('day').format(d) };

function asDay(v) {
  if (!v) return null;
  if (v instanceof Date) return DAY_FMT.format(v);
  const s = String(v);
  // "2026-11-03" — a date, not a moment
  if (/^\d{4}-\d{2}-\d{2}$/.test(s.trim())) return s.trim();
  const t = new Date(s);
  return Number.isNaN(t.getTime()) ? s.slice(0, 10) : DAY_FMT.format(t);
}

const hasText = (v) => typeof v === 'string' && v.trim().length > 0;

/**
 * An instant as the clock time a person in the office would read: "1:30pm".
 *
 * Same reason asDay converts in the business timezone rather than UTC — a
 * call back set for half past one must not read as half past six to a server
 * in London.
 */
const CLOCK_FMT = { format: (d) => fmtFor('clock').format(d) };

function clockLabel(v) {
  if (v == null) return null;
  const t = v instanceof Date ? v.getTime()
    : typeof v === 'number' ? v : Date.parse(String(v));
  if (!Number.isFinite(t)) return null;
  // "1:30 PM" → "1:30pm": the same time, two characters narrower, on a screen
  // where the practice name is already fighting for the line.
  return CLOCK_FMT.format(new Date(t)).replace(/\s*([AP])M$/i, (_, p) => p.toLowerCase() + 'm');
}

/** What this site still needs a human on the phone to answer. */
function intelNeeds(site) {
  const need = [];
  if (!hasText(site.phone)) need.push('phone');
  if (!site.name_verified) need.push('name');
  if (!hasText(site.referral_contact)) need.push('contact');
  if (!site.visit_policy || site.visit_policy === 'unknown') need.push('policy');
  if (!hasText(site.best_window)) need.push('window');
  if (!Array.isArray(site.provider_days) || !site.provider_days.length) need.push('days');
  return need;
}

/**
 * Rank sites for calling.
 *
 * @param sites decorated site rows (score, tier, intel columns)
 * @param facts per-site call history: { [site_id]: { last_call_at, last_outcome,
 *              callback_on, calls, route_date } }
 * @param opts  { today, cooldown_days, stale_days, horizon_days }
 */
function buildQueue(sites, facts = {}, opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  // The one moment this function is allowed to know about, and it is handed
  // in rather than read, so the ranking stays a pure function of its inputs.
  // Accepts a number or anything Date.parse understands.
  const nowMs = cfg.now == null ? NaN
    : typeof cfg.now === 'number' ? cfg.now
      : Date.parse(String(cfg.now));
  // The earliest hour anything is being held until, for a screen that would
  // otherwise just look empty.
  let holdingUntil = null;
  const waiting = [];
  const today = cfg.today;
  const items = [];
  // Practices to build an item for whatever the gates below say. A practice
  // that rings us back is in front of the caller already — it may have been
  // called this morning, or be held until after lunch, or have nothing left
  // to ask — and the screen still needs the same item every other call gets,
  // rather than a second, thinner one built somewhere else. Empty unless a
  // caller is on the phone, so nothing about the ordinary queue changes.
  const always = Array.isArray(opts.always) && opts.always.length
    ? new Set(opts.always.map(Number)) : null;
  const skipped = {
    do_not_call: 0, no_reps: 0, cooling: 0, no_phone: 0, nothing_to_ask: 0, needs_visit: 0,
    waiting_callback: 0,
  };

  for (const s of sites || []) {
    if (s.active === false) continue;
    const f = facts[s.id] || {};
    const forced = always ? always.has(Number(s.id)) : false;
    const lastDay = asDay(f.last_call_at);
    const sinceCall = lastDay ? dayDiff(lastDay, today) : null;
    // A call back is due on its day, or — when the caller set an hour as well
    // — from that hour. The hour is the whole point of "closed for lunch":
    // the honest date is today, and a call back due today jumps the cooldown
    // and goes to the top, so recording it without a time put the practice
    // straight back in front of the caller to be rung into the same lunch
    // break. Before the hour the practice is held out of the queue entirely;
    // after it, it behaves exactly as a dated call back always has.
    //
    // Rows written before call backs had times have no callback_at and are
    // unaffected.
    const cbAt = f.callback_at ? Date.parse(f.callback_at) : NaN;
    // No `now` passed means the caller of this function has not been updated
    // to supply one, so a timed call back falls back to behaving exactly as a
    // dated one. The alternative — comparing against undefined — is false
    // forever, which would hold the practice out of the queue permanently and
    // look like the app losing it.
    const hasTime = Number.isFinite(cbAt) && Number.isFinite(nowMs);
    const dayDue = f.callback_on
      ? dayDiff(asDay(f.callback_on), today) >= 0
      : false;
    const callbackDue = hasTime ? nowMs >= cbAt : dayDue;
    // Due later today, so not now. Only worth holding when there is an hour
    // to hold until: without one there is nothing to wait for and the
    // ordinary rules decide.
    const waitingOn = hasTime && !callbackDue && dayDue;

    if (s.do_not_call && !forced) { skipped.do_not_call += 1; continue; }

    // The office told us they do not see reps. That is an answer, not a gap;
    // calling again to hear it twice wastes the call and annoys them.
    if (s.visit_policy === 'no_reps' && !forced) { skipped.no_reps += 1; continue; }

    const need = intelNeeds(s);

    // A number we know is wrong cannot be dialed. It needs looking up, which
    // is a different job, so it is reported rather than queued.
    if ((need.includes('phone') || BAD_NUMBER.has(f.last_outcome)) && !forced) {
      skipped.no_phone += 1; continue;
    }

    // A manager handing this practice to a caller outranks every judgement the
    // queue makes for itself, the cooldown included — so work this out before
    // the cooldown rather than after it. Assigning a practice that was called
    // last week and watching it not appear is indistinguishable from the app
    // losing the assignment.
    //
    // But only while the assignment is the newer fact. A caller's queue is
    // now the list they were given, so every practice in it is assigned — and
    // an override that applied to all of them would mean the cooldown never
    // applied to anybody, and a caller would be told to ring the same office
    // every morning until somebody picked up. "Ring this one" is an
    // instruction about a practice that has not been rung since it was given.
    const mine = opts.caller_id != null && Number(s.assigned_to) === Number(opts.caller_id);
    const assignedAt = s.assigned_at ? new Date(s.assigned_at).getTime() : null;
    const lastCallAt = f.last_call_at ? new Date(f.last_call_at).getTime() : null;
    const assigned = mine
      && (assignedAt == null || lastCallAt == null || assignedAt > lastCallAt);

    // Did the assignment actually change the answer? That is the difference
    // between "your manager gave you this list" and "your manager wants this
    // one rung" — and it is the difference between ranking the practice by
    // what it needs and putting it at the top of the list.
    //
    // A caller's queue is the list they were handed, so if being assigned also
    // meant top of the list, the whole queue would be one undifferentiated
    // bucket and the call-back that was due yesterday would sit wherever its
    // score happened to put it. So the assignment only takes the top when it
    // overrode a rule that would otherwise have dropped the practice.
    let rescued = false;

    // Nobody answered three times running, so somebody has to go there. Until
    // that happens, or a manager says keep dialing, the phone is finished
    // with this practice.
    //
    // A pending call-back date does not lift it. On an unanswered call the
    // date is the caller's own guess at a better hour, not the practice
    // agreeing to anything — so it is not a reason to override the one rule
    // that stopped the dialing. A manager assignment is, the same way it
    // beats the cooldown: somebody typed this practice's name on purpose.
    if (s.discovery_flagged_at) {
      if (!assigned && !forced) { skipped.needs_visit += 1; continue; }
      rescued = true;
    }

    // Somebody said "we're at lunch, try after one". The practice is held
    // until then and comes back on its own, which is the difference between
    // this and the old answer of putting tomorrow's date on it and losing the
    // afternoon. Counted separately so the caller's screen can say the list
    // is not empty, there are three practices waiting for an hour to come
    // round — an empty queue at noon that fills itself at half past one is
    // alarming without that line.
    //
    // A manager asking for this practice still wins, the same as everywhere
    // else here, but it does not count as being singled out: the hour is the
    // practice's own instruction and overriding it is not a promotion.
    if (waitingOn) {
      if (!assigned && !forced) {
        skipped.waiting_callback += 1;
        if (holdingUntil == null || cbAt < holdingUntil) holdingUntil = cbAt;
        // Which ones, not just how many: a caller works their own list, and a
        // screen saying "3 waiting" about three practices on somebody else's
        // is worse than saying nothing.
        waiting.push({ site_id: s.id, name: s.name, at: new Date(cbAt).toISOString() });
        continue;
      }
    }

    // Don't redial the same office two days running — unless they asked us to,
    // or a manager asked for it. Longer when somebody actually picked up last
    // time: see reached_cooldown_days above.
    const cooldown = SPOKE_TO.has(f.last_outcome)
      ? cfg.reached_cooldown_days
      : cfg.cooldown_days;
    if (!callbackDue && sinceCall != null && sinceCall < cooldown) {
      if (!assigned && !forced) { skipped.cooling += 1; continue; }
      rescued = true;
    }

    const verifiedDay = asDay(s.intel_verified_at);
    const sinceIntel = verifiedDay ? dayDiff(verifiedDay, today) : null;
    const stale = sinceIntel != null && sinceIntel >= cfg.stale_days;
    const never = sinceIntel == null;

    const routeIn = f.route_date ? dayDiff(today, asDay(f.route_date)) : null;
    const onRouteSoon = routeIn != null && routeIn >= 0 && routeIn <= cfg.horizon_days;

    // Assigned work is also exempt from "nothing left to ask": a manager can
    // ask for a call to a practice whose file is already complete.
    if (!need.length && !stale && !callbackDue) {
      if (!assigned && !forced) { skipped.nothing_to_ask += 1; continue; }
      rescued = true;
    }

    // A note or a due date is a manager typing about this practice in
    // particular, which takes the top of the list whether or not it overrode
    // anything.
    const singledOut = assigned
      && (hasText(s.assign_note) || !!s.assign_due || rescued);

    // Buckets, in the order they get dialed.
    let bucket = 4;
    let reason = '';
    // And the same thing in two or three words, for the column on the
    // caller's list headed "why it's on the list". The sentence below is
    // what a caller reads once they are on the practice; the tag is what
    // they scan down. They are deliberately the same judgement rather than
    // two, so the list cannot sort by one and explain by the other.
    let tag = '';
    if (singledOut) {
      bucket = 0;
      tag = 'Asked for';
      const dueIn = s.assign_due ? dayDiff(today, asDay(s.assign_due)) : null;
      reason = s.assign_note
        ? String(s.assign_note)
        : dueIn == null ? 'Your manager asked you to call this one'
          : dueIn < 0 ? `Your manager asked for this by ${asDay(s.assign_due)} — overdue`
            : dueIn === 0 ? 'Your manager asked for this one today'
              : `Your manager asked for this by ${asDay(s.assign_due)}`;
    } else if (callbackDue) {
      bucket = 1;
      tag = 'Call back due';
      // An hour that has come round reads as a time, not a date. "They asked
      // for a call back on 2026-11-09" in front of somebody working that day
      // says nothing; "asked for a call back after 1:30pm" is the instruction.
      reason = hasTime && dayDue
        ? `They asked for a call back after ${clockLabel(cbAt)}`
        : `They asked for a call back on ${asDay(f.callback_on)}`;
    } else if (onRouteSoon && (need.length || stale)) {
      bucket = 2;
      tag = routeIn === 0 ? 'On a route today' : 'On a route soon';
      reason = routeIn === 0
        ? 'On a route today and we still have gaps'
        : `On a route in ${routeIn} day${routeIn === 1 ? '' : 's'} and we still have gaps`;
    } else if (never) {
      bucket = 3;
      tag = 'Never confirmed';
      reason = 'Never confirmed by phone';
    } else if (stale) {
      bucket = 4;
      tag = `Info ${sinceIntel} days old`;
      reason = `Last confirmed ${sinceIntel} days ago`;
    } else {
      bucket = 5;
      tag = need.length === 1 ? NEEDS[need[0]] : `${need.length} things unknown`;
      reason = need.length === 1 ? NEEDS[need[0]] : `${need.length} things still unknown`;
    }

    // Two facts that outrank the bucket's own label without changing the
    // order. A practice a rep could not get into is a different call from
    // one nobody has ever rung, and a practice with a time already in the
    // diary is a confirmation rather than a cold ask — but neither changes
    // when it gets dialed, so neither touches the bucket.
    //
    // The sentence moves with the tag. Having the chip say "Carried over"
    // over a line about gaps on a route is two facts where the caller
    // wanted one, and it is exactly the drift this file exists to avoid.
    if (f.carried_over) {
      tag = 'Carried over';
      reason = routeIn != null && routeIn >= 0
        ? `A rep could not get in last time — back on a route in ${routeIn} day${
          routeIn === 1 ? '' : 's'}`
        : 'A rep could not get in last time';
    }
    if (f.appointment_at) {
      tag = 'Booked';
      reason = 'A visit is already booked here — worth confirming it';
    }

    items.push({
      site_id: s.id,
      name: s.name,
      name_verified: !!s.name_verified,
      addr: s.addr,
      city: s.city,
      zip: s.zip,
      phone: s.phone,
      zone: s.zone || null,
      tier: s.tier,
      score: s.score,
      n_providers: s.n_providers,
      lead_therapy: s.lead_therapy || null,
      visit_policy: s.visit_policy || 'unknown',
      best_window: s.best_window || null,
      referral_contact: s.referral_contact || null,
      referral_contact_role: s.referral_contact_role || null,
      // The one person every referral at this practice goes through, where
      // somebody has found out who that is. Separate from referral_contact,
      // which is whoever was last written down: at a hospital those are
      // rarely the same person, and the difference is the whole job.
      router_name: s.router_name || null,
      router_role: s.router_role || null,
      provider_days: Array.isArray(s.provider_days) ? s.provider_days : [],
      intel_note: s.intel_note || null,
      intel_verified_at: s.intel_verified_at || null,
      intel_age_days: sinceIntel,
      bucket,
      reason,
      tag,
      need,
      asks: need.map((k) => NEEDS[k]).filter(Boolean),
      calls: Number(f.calls || 0),
      last_call_at: f.last_call_at || null,
      last_outcome: f.last_outcome || null,
      days_since_call: sinceCall,
      callback_on: f.callback_on ? asDay(f.callback_on) : null,
      callback_at: hasTime ? new Date(cbAt).toISOString() : null,
      callback_time: hasTime ? clockLabel(cbAt) : null,
      route_date: f.route_date ? asDay(f.route_date) : null,
      route_in_days: routeIn,
      assigned: !!assigned,
      singled_out: !!singledOut,
      assign_due: s.assign_due ? asDay(s.assign_due) : null,
      assign_note: s.assign_note || null,
      lead: s.lead || 'none',
    });
  }

  items.sort((a, b) => a.bucket - b.bucket
    || (a.route_in_days == null ? 1 : 0) - (b.route_in_days == null ? 1 : 0)
    || (a.route_in_days ?? 0) - (b.route_in_days ?? 0)
    || b.score - a.score
    || a.site_id - b.site_id);

  return {
    items,
    skipped,
    // When the first held practice comes back, so a queue that is empty at
    // noon can say why rather than looking finished.
    holding_until: holdingUntil == null ? null : new Date(holdingUntil).toISOString(),
    holding_until_time: clockLabel(holdingUntil),
    waiting: waiting.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)),
  };
}

/** One line a rep can read at the door. Null when nothing has been confirmed. */
function intelLine(site) {
  if (!site) return null;
  const bits = [];
  // The person every referral goes through outranks whoever was written down
  // last. At a hospital those are rarely the same person, and a rep asking
  // for the wrong one at the desk is the stop wasted.
  if (hasText(site.router_name)) {
    bits.push(`Everything goes through ${site.router_name.trim()}${
      hasText(site.router_role) ? `, ${site.router_role.trim()}` : ''}`);
  } else if (hasText(site.referral_contact)) {
    bits.push(`Ask for ${site.referral_contact.trim()}${
      hasText(site.referral_contact_role) ? `, ${site.referral_contact_role.trim()}` : ''}`);
  }
  if (site.visit_policy === 'appointment') bits.push('Appointment only');
  if (site.visit_policy === 'no_reps') bits.push('Does not see reps');
  if (hasText(site.best_window)) bits.push(site.best_window.trim());
  const days = Array.isArray(site.provider_days) ? site.provider_days : [];
  if (days.length) {
    bits.push(`${W().Contact} in ${days.map((d) => DAY_LABEL[d] || d).join(', ')}`);
  }
  if (!bits.length) return null;
  return bits.join(' · ');
}

module.exports = {
  NEEDS, OUTCOMES, VISIT_POLICY, DEFAULTS, DAY_LABEL, UNANSWERED,
  buildQueue, intelNeeds, intelLine, dayDiff, asDay, clockLabel,
  noAnswerStreak, overNoAnswerLimit,
};

// A practice that told us on the phone it does not see reps should not turn up
// on a route again. It stays in the sites list, visible and explained, but the
// route builders skip it: driving there is a wasted stop with a known answer.
//
// The same goes for one that told us we have the wrong address. The difference
// is that this one is temporary and fixable: the flag comes off the moment
// somebody corrects the address, and until then sending a rep means an empty
// suite and an afternoon gone. It stays in the call queue throughout — the
// phone number is fine, it is the map pin that is wrong.
const routable = (s) => !s
  || (s.visit_policy !== 'no_reps' && !s.addr_suspect_at);

module.exports.routable = routable;
