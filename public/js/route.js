// The rep's day. One screen, four states:
//
//   route     the list of stops, one of them chosen as "next"
//   en route  live GPS, distance and ETA counting down to that stop
//   encounter the talk track, with a running clock
//   debrief   the questionnaire, then straight back to the route
//
// GPS runs only while this page is open and only while heading to a stop. It
// is not a background tracker.

let BASE = null, OUTCOMES = {}, PLAN = null, ARRIVAL = null;
let TALK_TRACK = [], QUESTIONS = [], ENCOUNTER = null;
// What the rep is shown while they are inside: the sheets for the lines this
// practice prescribes, and who to ask for. Both come down with the
// encounter, so the screen can be drawn from one response rather than three
// in a waiting room on one bar of signal.
let CHEAT_SHEETS = [], WHO_TO_SEE = null, STOP_LABEL = '';
// True when a manager is looking at somebody else's day rather than driving
// their own. The stops are the same; what you may do with them is not.
let VIEWING_OTHER = false;

let watchId = null;        // navigator.geolocation.watchPosition handle
let lastFix = null;        // {lat,lng,accuracy,at}
let lastPingAt = 0;
let headingStopId = null;  // which stop we're tracking toward
let tickTimer = null;      // 1s clock for the encounter timer
let heartbeat = null;      // re-pings with the last fix while parked
let liveEta = null;        // {distance_mi, eta_minutes, meters, within_fence, precise}
let arrivingNow = false;   // guard against double-firing the arrival

const $ = (id) => document.getElementById(id);

// Which line to open with here, and what else they prescribe. The rep walks in
// with one sentence ready rather than a generic pitch.
const LINE_SHORT = new Proxy({}, { get: (_, c) => (typeof c === 'string' ? lineWord(c) : undefined) });
function leadLine(site) {
  if (!site || !site.lead_therapy) return '';
  const mix = site.therapy_mix || {};
  const others = Object.keys(mix)
    .filter((c) => c !== site.lead_therapy.code && Number((mix[c] || {}).providers || 0) > 0)
    .map((c) => LINE_SHORT[c] || c);
  return `<div class="leadline"><b>Lead with ${esc(therapyLabel(site.lead_therapy.code))}</b>${
    others.length ? ` · they also prescribe ${esc(others.join(', '))}` : ''}</div>`;
}

// What the phones already established about this office: who to ask for, when
// they're in, whether they see reps at all. The date matters as much as the
// fact — a rep needs to tell "confirmed last week" from "somebody's guess from
// two years ago" — so the age is always shown, never just the text.
function intelBlock(s) {
  if (!s) return '';
  if (!s.intel_line) {
    return `<div class="intel none"><b>Nothing confirmed by phone yet</b>
      <span>Walk in cold: ask who handles ${T.referrals} and which days they're in,
      then put it in the debrief.</span></div>`;
  }
  const age = s.intel_age_days;
  const when = age == null ? 'date unknown'
    : age === 0 ? 'confirmed today'
    : age === 1 ? 'confirmed yesterday'
    : age < 400 ? `confirmed ${age} days ago`
    : 'confirmed over a year ago';
  const stale = age == null || age > 180;
  return `<div class="intel ${stale ? 'stale' : 'fresh'}">
    <b>${esc(s.intel_line)}</b>
    <span>${esc(when)}${stale ? ' — worth checking again' : ''}</span></div>`;
}

// The one thing that changes what the rep does at the door.
function policyChip(s) {
  if (!s) return '';
  // A booked appointment answers the policy question. "Appointment only" next
  // to "expected at 10:00" reads as a warning about a stop that is in fact the
  // safest one on the route.
  if (s.appointment) return `<span class="chip done">${esc(s.appointment.time)} appointment</span>`;
  if (s.visit_policy === 'appointment') return '<span class="chip warn">appointment only</span>';
  if (s.visit_policy === 'no_reps') return '<span class="chip warn">does not see reps</span>';
  if (s.visit_policy === 'walk_in') return '<span class="chip open">walk-ins fine</span>';
  return '';
}

// Somebody rang ahead and a named person is expecting the rep. That is a
// different kind of stop from the rest of the day and it gets said outright,
// above the pitch, rather than left as a chip among eight other chips.
// The tags on a stop row.
//
// Two at most on a stop still to do, and only ones that change what the rep
// does when they get there. Tier, therapy mix, split share and category are
// all true and none of them belong on a row somebody is scrolling past.
//
// A finished stop is different: it gets one tag and nothing else, because
// the only question left about it is whether it counted. "Logged" answered
// that badly — a four-minute stop in the car park and a half-hour with the
// prescriber both said Logged, and the difference between them is the
// difference between a day's work and a day's driving.
function stopTags(s, { done, skip } = {}) {
  const tags = [];
  if (done) {
    const mins = s.visit_minutes;
    tags.push(s.visit_verified
      ? `<span class="chip done">Verified${mins ? ` · ${mins} min` : ''}</span>`
      : `<span class="chip warn">Logged${mins ? ` · ${mins} min` : ''}${
        mins && mins < 10 ? ' · too short to count' : ''}</span>`);
    return `<span class="tags">${tags.join('')}</span>`;
  }
  if (skip && s.skip_reason) {
    tags.push(`<span class="chip warn">Skipped — ${esc(skipLabel(s.skip_reason))}</span>`);
  }
  // An hour somebody agreed to outranks everything else on the row: it is
  // the one tag that means the rep cannot simply reorder their day.
  if (s.anchor_at && tags.length < 2) {
    tags.push(`<span class="chip booked">Booked ${esc(hhmm(s.anchor_at))}</span>`);
  }
  if (s.carried_over && tags.length < 2) {
    tags.push('<span class="chip warn">Priority · carried over</span>');
  }
  const p = policyChip(s);
  if (p && tags.length < 2) tags.push(p);
  if (s.lead === 'lead' && tags.length < 2) {
    tags.push('<span class="chip lead-lead">Worth a visit</span>');
  }
  return tags.length ? `<span class="tags">${tags.join('')}</span>` : '';
}

// One line saying why this stop is on the day at all, where there is a
// reason worth knowing before knocking. A practice no caller has reached is
// a scouting visit and the rep should know that rather than walk in asking
// for a coordinator by name who may not exist.
function stopWhy(s) {
  if (s.carried_over && s.carried_from) {
    return `<span class="swhy">Missed ${esc(fmtDate(s.carried_from).replace(/^\w+, /, ''))}${
      s.tier ? ` · ${esc(String(s.tier).toUpperCase())} tier` : ''}</span>`;
  }
  if (!s.referral_contact && !s.intel_verified_at) {
    return '<span class="swhy">Not reached by a caller — scouting visit</span>';
  }
  return '';
}

// "14:30" out of whatever the column holds — a time, or a timestamp.
function hhmm(v) {
  const m = String(v).match(/(\d{1,2}):(\d{2})/);
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : String(v);
}

function apptBlock(s) {
  const a = s && s.appointment;
  if (!a) return '';
  const who = a.with
    ? `${esc(a.with)}${a.role ? ` · ${esc(a.role)}` : ''} is expecting you`
    : 'You are expected';
  return `<div class="appt">
    <b>${esc(a.time)} — ${who}</b>
    ${a.note ? `<span>${esc(a.note)}</span>` : ''}</div>`;
}


// ---------------------------------------------------------------- loading ---

// Whose route, and which day. Empty for a rep looking at their own today,
// which is the overwhelming case; set when a manager follows the "view" link
// off the Routes tab. The server only honours user_id for a role that may read
// everyone's plans, so this cannot be used to read someone else's day.
function planQuery() {
  const u = new URLSearchParams(location.search);
  const p = new URLSearchParams();
  if (u.get('user_id')) p.set('user_id', u.get('user_id'));
  if (u.get('date')) p.set('date', u.get('date'));
  const s = p.toString();
  return s ? '?' + s : '';
}

async function load() {
  const r = await api.get('/api/plan' + planQuery());
  PLAN = r.plan;
  // Looking at somebody else's day is a different job from driving your own,
  // and the page should say so rather than letting a manager think the stop
  // buttons are theirs to press.
  VIEWING_OTHER = !!(r.user_id && ME && r.user_id !== ME.user.id);
  if (PLAN) ARRIVAL = PLAN.arrival || ARRIVAL;
  // Only when there is a skipped stop to label. The reasons never change, so
  // once is enough, and a day with nothing skipped pays nothing for them.
  if (!SKIP_REASONS && PLAN && (PLAN.stops || []).some((s) => s.status === 'skipped')) {
    SKIP_REASONS = await api.get('/api/skip-reasons').catch(() => null);
  }
  const cur = await api.get('/api/encounters/current');
  ENCOUNTER = cur.encounter;
  if (ENCOUNTER) {
    TALK_TRACK = cur.talk_track || TALK_TRACK;
    QUESTIONS = cur.questions || QUESTIONS;
    CHEAT_SHEETS = cur.cheat_sheets || [];
    WHO_TO_SEE = cur.who_to_see || null;
    STOP_LABEL = stopLabelFor(ENCOUNTER);
  }
  decideView();
}

function decideView() {
  // While an encounter is open the rep is standing in front of somebody, and
  // the five places the bottom bar goes are all places they do not want to be
  // taken. It also costs 58px of a screen that is a checklist and a button.
  // The bar comes back the moment the visit is written up.
  document.body.classList.toggle('in-encounter', !!ENCOUNTER);

  // an encounter in progress always wins — the rep is standing in an office
  if (ENCOUNTER) { stopTracking(); return renderEncounter(); }
  if (!PLAN) return renderNoPlan();

  const active = PLAN.stops.find((s) => s.stop_id === PLAN.active_stop_id);
  if (active && active.status === 'arrived') { stopTracking(); return renderArrived(active); }
  if (active && active.status === 'en_route') return renderEnRoute(active);
  stopTracking();
  return renderRoute();
}

// --------------------------------------------------------------- tracking ---

function startTracking(stopId) {
  // A manager reading a rep's day must not have their own phone start
  // reporting its position against that rep's route.
  if (VIEWING_OTHER) return;
  headingStopId = stopId;
  if (watchId !== null) return;
  if (!navigator.geolocation) {
    setTrackNote('This device cannot share its location. Tap "I\'m here" when you pull in.', true);
    return;
  }
  watchId = navigator.geolocation.watchPosition(onFix, onFixError, {
    enableHighAccuracy: true, maximumAge: 5000, timeout: 20000,
  });
  // A parked car stops producing new fixes, and arrival used to depend on one
  // arriving. Re-send the last known position on a timer so a rep sitting
  // outside the office still gets evaluated.
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = setInterval(() => {
    if (lastFix && headingStopId) sendPosition({ force: false });
  }, 15000);
}

function stopTracking() {
  if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
  if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
  headingStopId = null;
  liveEta = null;
}

// Everything the rep needs to know about location, in one line.
//
// There are two reasons arrival might not detect itself — this phone is not
// sharing its position, or this practice has only an approximate address —
// and they used to be two separate warnings, in two different colours, with
// the same one fix under each. A rep reading both learns nothing they did not
// learn from the first.
//
// So: one line, the worse problem wins, and it always ends with the thing to
// do about it.
function locationNote(stop, err) {
  const fix = ' Tap "I\'m here" when you pull in.';
  if (err && err.code === 1) {
    return ['Location sharing is off for this phone, so arrival will not log itself.' + fix, true];
  }
  if (err) return ['No GPS signal right now.' + fix, true];
  if (stop && !stop.precise_location) {
    return [`This ${T.office} only has an approximate address, so arrival will not log itself.`
      + fix + ' The app will remember where the door actually is for next time.', true];
  }
  // The screen-lock caveat belongs on this line and no other. The cases above
  // have already told the rep to tap the button, so repeating it there would
  // be two warnings about the same thing; this is the one case where they are
  // relying on arrival looking after itself, and it is the case where a locked
  // phone quietly stops it. iOS and Android both suspend watchPosition when
  // the screen goes off or the browser is backgrounded, which shows up later
  // as gaps in the trail and an arrival that never logged.
  return [`Arrival logs itself once you are within ${ARRIVAL ? ARRIVAL.radius_meters : 150} m `
    + 'of the door — or tap "I\'m here". Keep this screen open while you drive; '
    + 'phones stop sharing location when the screen locks.', false];
}

function onFixError(err) {
  const stop = PLAN && PLAN.stops.find((s) => s.stop_id === headingStopId);
  setTrackNote(...locationNote(stop, err));
}

async function onFix(pos) {
  lastFix = {
    lat: pos.coords.latitude, lng: pos.coords.longitude,
    accuracy: pos.coords.accuracy, at: Date.now(),
  };
  if (!headingStopId) return;

  const stop = PLAN && PLAN.stops.find((s) => s.stop_id === headingStopId);
  if (!stop) return;

  // Draw immediately from the browser's own maths so the numbers move smoothly,
  // then let the server's reply correct them. The server is the authority on
  // whether the geofence has been crossed.
  let probablyThere = false;
  if (stop.lat != null && stop.lng != null) {
    const mi = roadMilesLocal(lastFix, stop);
    const metres = (mi / 1.25) * 1609.34;
    paintEta({ distance_mi: mi, eta_minutes: etaLocal(mi), meters: metres });
    // If it looks like we've arrived, don't sit on it for the rest of the
    // throttle window — ask the server now. It still decides.
    const radius = (ARRIVAL && ARRIVAL.radius_meters) || 150;
    probablyThere = stop.precise_location && metres <= radius * 1.5;
  }

  await sendPosition({ force: probablyThere });
}

// One place that talks to /api/position, so the heartbeat and a fresh fix
// behave identically.
async function sendPosition({ force }) {
  if (!lastFix || !headingStopId) return;
  const stop = PLAN && PLAN.stops.find((s) => s.stop_id === headingStopId);
  if (!stop) return;

  const gap = (ARRIVAL && ARRIVAL.ping_seconds ? ARRIVAL.ping_seconds : 30) * 1000;
  if (!force && Date.now() - lastPingAt < gap) return;
  lastPingAt = Date.now();

  try {
    const r = await api.post('/api/position', {
      lat: lastFix.lat, lng: lastFix.lng, accuracy_m: lastFix.accuracy,
      heading_to: stop.id,
    });
    liveEta = r;
    paintEta({
      distance_mi: r.distance_mi, eta_minutes: r.eta_minutes,
      meters: r.meters_from_site, precise: r.precise_location,
    });
    if (r.within_fence && !arrivingNow) {
      arrivingNow = true;
      await doArrive(stop, 'geofence');
    }
  } catch (e) {
    setTrackNote('Could not reach the server — the numbers below may be stale.', true);
  }
}

// Local copies of the server's distance maths, so the display updates between
// pings instead of freezing for 30 seconds.
function roadMilesLocal(a, b) {
  const R = 3958.8, tr = Math.PI / 180;
  const dLat = (b.lat - a.lat) * tr, dLng = (b.lng - a.lng) * tr;
  const s = Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * tr) * Math.cos(b.lat * tr) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s)) * 1.25;
}
const etaLocal = (mi) => Math.max(1, Math.round(mi / 29 * 60));

function paintEta(v) {
  const d = $('etaDist'), t = $('etaTime'), b = $('etaBar');
  if (!d) return;
  if (v.distance_mi == null) { setText(d, 'No distance yet'); setText(t, '··'); return; }
  setText(d, v.distance_mi < 0.2
    ? `${Math.round(v.meters || v.distance_mi * 1609)} m away`
    : `${v.distance_mi.toFixed(1)} mi away`);
  // The unit lives beside the number in its own element, so the number can be
  // the one big thing on the screen and "min" stays the size of a word.
  setText(t, String(v.eta_minutes));
  if (b) {
    const start = Number(b.dataset.start || v.distance_mi) || v.distance_mi;
    if (!b.dataset.start) b.dataset.start = String(start);
    const pct = Math.max(0, Math.min(100, (1 - v.distance_mi / start) * 100));
    b.style.width = pct.toFixed(0) + '%';
  }
}

// One line, two weights: a quiet footnote when arrival will look after
// itself, and the app's amber note when it will not and the rep has to do
// something about it.
function setTrackNote(msg, warn) {
  const n = $('trackNote');
  if (!n) return;
  setText(n, msg || '');
  n.className = warn ? 'note' : 'footnote';
}

// ------------------------------------------------------------ route view ---

function renderNoPlan() {
  setText($('planSub'), 'Nothing planned yet.');
  $('btnRebuild').hidden = true;
  // Offering "Build today's route" here would build it for whoever is looking,
  // which is the one person it is not for. A manager builds a rep's route from
  // the Routes tab, where they choose who it is for.
  if (VIEWING_OTHER) {
    setHTML($('body'), `<div class="empty">
      <p>No route built for this rep on this day.</p>
      <p class="sub">Build one for them from Manage → Routes, where you pick
      who it is for.</p></div>`);
    return;
  }
  setHTML($('body'), `<div class="empty">
    <p>No route built for today. Pick a zone and Route Board will order the
    highest-priority sites in it, starting and ending at ${esc(BASE.short || BASE.name)}.</p>
    <button class="btn blue" id="btnBuild">Build today's route</button></div>`);
  $('btnBuild').onclick = openPlanner;
}

// The day, as a timeline.
//
// Every stop used to be a full card: a heading, an address, six chips, a line
// of opportunity, a line of intel and three buttons. Eight of those is
// 3,900px, which is four and a half phone screens of scrolling to find out
// where you are going fourth.
//
// So the list is now a list. One line of name, one line of where and how far
// off, at most two chips, and the whole row opens the practice — the detail
// that used to be shouted at every stop is one tap away at the stop you are
// actually thinking about. Done stops are ticked and go quiet; the next one is
// outlined; the rest carry how long it is until you get there.
function renderRoute() {
  const sub = $('planSub');
  // Nobody rebuilds somebody else's day from this screen. The manager has the
  // Routes tab for that, where they picked this rep in the first place.
  //
  // And a rep does not rebuild their own, once there is a day there to
  // rebuild: the route came from the manager, three weeks of planning sit
  // behind it, and replacing it from the passenger seat leaves no record
  // that the day driven was not the day given. The server refuses it too —
  // see POST /api/plan — so this is only about not offering a button that
  // would fail. A rep with no route yet still gets it, because building
  // something from nothing takes nothing away.
  $('btnRebuild').hidden = VIEWING_OTHER
    || (!can('plan:write') && !!(PLAN && PLAN.stops && PLAN.stops.length));
  // Say which of the two things it is about to do. The button is shown both
  // when there is a day to replace and when there is nothing there yet, and
  // "Rebuild" on an empty route is asking somebody to rebuild nothing.
  setText($('btnRebuild'),
    (PLAN && PLAN.stops && PLAN.stops.length) ? "Rebuild today's route" : "Build today's route");
  const stops = PLAN.stops;
  const prescribers = stops.reduce((a, s) => a + therapyProviders(s), 0);
  setText(sub, `${PLAN.zone || 'All zones'} · ${plural(stops.length, 'stop')} · ` +
    (prescribers ? `${countOf(prescribers, 'contact')} on our lines` : `no ${T.contacts} on our lines`));

  const doneCount = stops.filter((s) => s.status === 'done').length;
  const pct = stops.length ? Math.round((doneCount / stops.length) * 100) : 0;

  let h = `${VIEWING_OTHER ? `<div class="note">
    You are looking at <b>${esc(PLAN.rep_name || 'another rep')}</b>'s day, not your own.
    Nothing you do here is logged against it.</div>` : ''}
  <div class="prog">
    <span>${doneCount === stops.length && stops.length ? 'All stops done'
    : `Stop ${Math.min(doneCount + 1, stops.length)} of ${stops.length}`} ·
      ${PLAN.total_miles} mi · about ${aboutDrive(PLAN.total_minutes)} driving${
  // Say where the day is measured from, but only when it is not the
  // pharmacy. Every route used to be costed out of the home base whether or
  // not that is where the rep left from, and a first leg that looked wrong
  // had nothing on the screen to explain it. Silent in the ordinary case:
  // "from the pharmacy" on every route that does start there is noise.
  PLAN.start ? ' · from where you set off' : ''}</span>
    <div class="bar"><i style="width:${pct}%"></i></div>
  </div>`;

  const next = stops.find((s) => s.stop_id === PLAN.next_stop_id);
  if (next) {
    h += `<div class="upnext" data-stop="${next.stop_id}">
      <div class="eyebrow">Up next</div>
      <h3>${esc(tidyName(next.name))}</h3>
      <p class="meta">${esc(next.addr)}, ${esc(next.city || '')} ${esc(next.zip || '')}</p>
      ${apptBlock(next)}
      <div class="opp">◆ ${esc(next.opportunity)}</div>
      ${intelBlock(next)}
      <button class="btn blue" style="margin-top:14px;width:100%" data-go="${next.stop_id}">
        Start driving here</button>
    </div>`;
  } else if (doneCount === stops.length && stops.length) {
    h += `<div class="ok">Every stop is done. Head back to ${esc(BASE.short || BASE.name)}.</div>`;
  }

  h += `<div class="basebar">Start · ${esc(BASE.short || BASE.name)}</div><ul class="spine">`;
  // How far into the day each stop sits, counting only the driving — the one
  // number we actually know. A rep can tell "twenty minutes of driving away"
  // from "an hour and a half away" and plan a coffee around it.
  let cum = 0;
  stops.forEach((s, i) => {
    const done = s.status === 'done';
    const skip = s.status === 'skipped' && !done;
    const isNext = s.stop_id === PLAN.next_stop_id;
    const leg = s.leg || {};
    if (leg.minutes != null && !done) cum += leg.minutes;
    const away = done ? '' : skip ? 'skipped'
      : cum ? `about ${aboutDrive(cum)} of driving away` : '';
    h += `<li class="seg"><span>${leg.minutes != null
      ? leg.minutes + ' min · ' + leg.miles.toFixed(1) + ' mi'
      : 'no location on file'}</span></li>
    <li class="stop ${done ? 'is-done' : ''} ${skip ? 'is-skip' : ''} ${isNext ? 'is-now' : ''}">
      <div class="node">${done ? '✓' : skip ? '–' : (i + 1)}</div>
      <div class="card ${s.lead === 'lead' ? 'is-lead' : s.lead === 'maybe' ? 'is-maybe' : ''}">
        <button class="stoprow" data-open="${s.id}">
          <span class="sname">${esc(tidyName(s.name))}</span>
          ${done ? '' : `<span class="swhere">${esc(s.city || s.addr)}${
  away ? ` · ${esc(away)}` : ''}</span>`}
          ${stopTags(s, { done, skip })}
          ${done ? '' : `<span class="opp">◆ ${esc(s.opportunity)}</span>`}
          ${done ? '' : stopWhy(s)}
          <span class="chev" aria-hidden="true">›</span>
        </button>
        ${done ? '' : apptBlock(s)}
        ${done ? '' : `<div class="card-actions">
          <button class="btn blue sm" data-go="${s.stop_id}">Drive here</button>
          <button class="btn ghost sm" data-skip="${s.stop_id}">${skip ? 'Un-skip' : 'Skip'}</button>
        </div>`}
      </div></li>`;
  });
  // The day ends at the last stop. There used to be a drive-home leg here,
  // back to the pharmacy, which nobody drives: a rep finishing in Dayton goes
  // home from Dayton. In its place, the thing that actually ends a day.
  h += '</ul>';

  const left = stops.filter((s) => s.status === 'pending' || s.status === 'en_route').length;
  if (PLAN.ended_at) {
    h += `<div class="basebar">Day ended · ${esc(fmtTime(PLAN.ended_at))}</div>`;
  } else {
    h += `<div class="endday">
      <button class="btn blue" id="btnEndDay">End today</button>
      <span class="sub">${left
    ? `${plural(left, 'stop')} still open — you can finish anyway.`
    : 'Last stop\u2019s done. Drive safe.'}</span>
    </div>`;
  }

  const approx = stops.filter((s) => !s.precise_location).length;
  if (approx) {
    h += `<p class="footnote">${approx} of these ${plural(stops.length, 'stop')} only have an
    approximate location (the centre of their ZIP code), so arrival can't be detected
    automatically there — tap "I'm here" to log the stop yourself. If the address is
    wrong, say so from the stop and a manager will fix it. Ask your manager to run the
    geocoder to place the rest.</p>`;
  }
  setHTML($('body'), h);
  const end = $('btnEndDay');
  if (end) end.onclick = () => endDay();
}

// Finishing for the day.
//
// Confirmed first, because it is the one button on this screen a tired thumb
// should not be able to hit by accident — and because a rep with stops still
// open ought to see that before they tap it, not after.
//
// Nothing is locked afterwards. A rep who remembers something in the car park
// can still log it; the day being marked done is not a reason to lose a visit.
async function endDay() {
  const left = (PLAN.stops || [])
    .filter((s) => s.status === 'pending' || s.status === 'en_route').length;
  const ask = left
    ? `${plural(left, 'stop')} still open. End the day anyway?`
    : 'End the day?';
  if (!confirm(ask)) return;

  const btn = $('btnEndDay');
  if (btn) btn.disabled = true;
  try {
    const r = await api.post(`/api/plan/${PLAN.id}/end`, {
      lat: lastFix ? lastFix.lat : null,
      lng: lastFix ? lastFix.lng : null,
    });
    // Their own words, from the server, so the message is in one place.
    openSheet(`<div class="thanks">
      <div class="thanks-mark" aria-hidden="true">\u2713</div>
      <p>${esc(r.message)}</p>
      ${r.stops ? `<p class="sub">${r.done} of ${plural(r.stops, 'stop')} done${
  r.skipped ? `, ${r.skipped} skipped` : ''}.</p>` : ''}
      <div class="sheet-actions"><button class="btn blue" id="thxClose">Goodnight</button></div>
    </div>`);
    $('thxClose').onclick = () => { closeSheet(); load(); };
  } catch (e) {
    if (btn) btn.disabled = false;
    toast(e.message);
  }
}

// --------------------------------------------------------- en route view ---

function renderEnRoute(stop) {
  setText($('planSub'), 'On the way');
  $('btnRebuild').hidden = true;
  const total = PLAN.stops.length;
  const pct = total ? Math.round(((stop.seq - 1) / total) * 100) : 0;
  setHTML($('body'), `
    <div class="enroute">
      <div class="prog">
        <span>Stop ${stop.seq} of ${total}</span>
        <div class="bar"><i style="width:${pct}%"></i></div>
      </div>
      <h2 class="sec" style="margin-top:14px">${esc(tidyName(stop.name))}</h2>
      <p class="meta">${esc(stop.addr)}, ${esc(stop.city || '')} ${esc(stop.zip || '')}</p>

      <div class="etabox">
        <div class="etamain"><b id="etaTime">··</b><span class="u">min</span></div>
        <div class="etaside" id="etaDist">Finding your location…</div>
        <div class="bar"><i id="etaBar" style="width:0"></i></div>
      </div>

      <div class="card-actions" style="margin-top:4px">
        <a class="btn blue" style="text-decoration:none;flex:1;text-align:center"
           target="_blank" rel="noopener"
           href="https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(
             stop.addr + ', ' + (stop.city || '') + ' ' + (stop.zip || ''))}">Open in Maps</a>
        <button class="btn ghost" id="btnHere">I'm here</button>
      </div>

      <!-- One line about location, not two.

           This used to be a note about the site having only an approximate
           location, plus a separate note about the GPS permission being off,
           and on the common day they both appeared — two amber paragraphs
           saying slightly different things, with the same single fix under
           both of them. -->
      <p class="footnote" id="trackNote"></p>

      ${intelBlock(stop)}

      <div class="card-actions">
        <button class="btn ghost sm" data-open="${stop.id}">Who's inside</button>
        <button class="btn ghost sm" id="btnWrongAddr">This address is wrong</button>
        <button class="btn ghost sm" id="btnCancelRoute">Back to the route</button>
      </div>
    </div>`);

  setTrackNote(...locationNote(stop, null));
  $('btnHere').onclick = () => doArrive(stop, 'manual');
  $('btnWrongAddr').onclick = () => flagAddress(stop);
  $('btnCancelRoute').onclick = async () => {
    stopTracking();
    try { await api.patch('/api/plan/stops/' + stop.stop_id, { status: 'pending' }); } catch (e) { /* ignore */ }
    await load();
  };
  arrivingNow = false;
  startTracking(stop.stop_id);
}

async function doArrive(stop, how) {
  const btn = $('btnHere');
  if (btn) { btn.disabled = true; setText(btn, 'Arriving…'); }
  try {
    const r = await api.post('/api/stops/' + stop.stop_id + '/arrive', {
      lat: lastFix ? lastFix.lat : null,
      lng: lastFix ? lastFix.lng : null,
      accuracy_m: lastFix ? lastFix.accuracy : null,
    });
    stopTracking();
    if (r.arrival_source === 'geofence') {
      toast(`Arrived — ${Math.round(r.meters_from_site)} m from the address`);
    } else {
      toast('Arrived');
    }
    await load();
  } catch (e) {
    toast(e.message);
    arrivingNow = false;
    if (btn) { btn.disabled = false; setText(btn, "I'm here"); }
  }
}

// ---------------------------------------------------------- arrived view ---

function renderArrived(stop) {
  setText($('planSub'), 'Arrived');
  $('btnRebuild').hidden = true;
  const verified = stop.arrival_source === 'geofence';
  setHTML($('body'), `
    <div class="enroute">
      <div class="eyebrow">You're at stop ${stop.seq} of ${PLAN.stops.length}</div>
      <h2 class="sec" style="margin-top:4px">${esc(tidyName(stop.name))}</h2>
      <p class="meta">${esc(stop.addr)}, ${esc(stop.city || '')} ${esc(stop.zip || '')}${stop.phone ? ' · ' + fmtPhone(stop.phone) : ''}</p>
      <div class="geo ${verified ? 'ok' : 'none'}" style="margin:10px 0 16px">
        ${verified
          ? `● Arrival confirmed by location — ${Math.round(stop.arrival_meters)} m from the address`
          : '◦ Arrival recorded without a location check'}
      </div>

      ${intelBlock(stop)}
      ${stageStrip(stop)}

      <div class="oppbox">${leadLine(stop)}<b>${esc(stop.opportunity)}</b>
        ${(stop.top_orgs || []).length ? `<ul>${stop.top_orgs.map((o) =>
          `<li>${esc(o.org)} — ${o.n} ${T.contact}${o.n === 1 ? '' : 's'}</li>`).join('')}</ul>` : ''}
        <div style="margin-top:8px;font-size:13px;color:var(--muted)">${esc(stop.pitch)}</div>
      </div>

      <button class="btn blue" style="width:100%;padding:15px;font-size:16px" id="btnBegin">
        Walk in &amp; start the conversation</button>
      <p class="footnote" style="text-align:center">Starts a clock and brings up what to cover.</p>

      <div class="card-actions" style="margin-top:14px">
        <button class="btn ghost sm" data-open="${stop.id}">Who's inside</button>
        <button class="btn ghost sm" id="btnClosed">Office closed / can't get in</button>
        <button class="btn ghost sm" id="btnWrongAddr">This address is wrong</button>
      </div>
    </div>`);

  $('btnBegin').onclick = () => beginEncounter(stop);
  $('btnClosed').onclick = () => quickLogClosed(stop);
  $('btnWrongAddr').onclick = () => flagAddress(stop);
}

// Saying the listed address is wrong.
//
// This replaced a rule that quietly moved a practice's pin to wherever the
// rep's phone said they were standing. That was the wrong instrument: it made
// a wrong address look like a confirmed one, and the November cleanup turned
// up practices listed at a doctor's house, at a hospital with no such office,
// and at Rival Alpha's building. None of those is a coordinate problem.
//
// So this sends a sentence to a manager instead. Four taps-worth of options
// cover nearly everything a rep finds; the note is for the rest. The rep's
// position goes with it as evidence — the manager sees how far they were from
// the listed address, which is usually the whole story — and nothing about
// the practice changes until a person decides what the address really is.
//
// The stop is left exactly as it was. A wrong address does not mean the visit
// did not happen: a rep who finds the right suite two doors down still walks
// in, and one who finds a house still needs to log the drive.
async function flagAddress(stop) {
  openSheet(`<div class="eyebrow">Wrong address</div><h3>${esc(tidyName(stop.name))}</h3>
    <p class="sub">${esc(stop.addr || '')}${stop.city ? ', ' + esc(stop.city) : ''}</p>
    <p class="sub">Goes to a manager to sort out. Nothing on the ${T.office} changes
    yet, and this stop stays as it is.</p>
    <label class="f"><span class="eyebrow">What's wrong</span><select id="faKind">
      <option value="not_here">They're not at this address</option>
      <option value="wrong_suite">Right building, wrong suite or floor</option>
      <option value="closed">Closed down or moved out</option>
      <option value="someone_else">A different business is here</option>
      <option value="other">Something else</option>
    </select></label>
    <label class="f"><span class="eyebrow">What's actually there</span>
      <textarea id="faNote" placeholder="e.g. this is a house — no office anywhere on the street"></textarea></label>
    <div class="sheet-actions"><button class="btn ghost" id="faCancel">Cancel</button>
      <button class="btn blue" id="faSave">Send it</button></div>`);
  $('faCancel').onclick = closeSheet;
  $('faSave').onclick = async (e) => {
    e.target.disabled = true;
    try {
      await api.post(`/api/sites/${stop.id}/address-flag`, {
        kind: $('faKind').value,
        note: $('faNote').value.trim(),
        stop_id: stop.stop_id || null,
        lat: lastFix ? lastFix.lat : null,
        lng: lastFix ? lastFix.lng : null,
        accuracy_m: lastFix ? lastFix.accuracy : null,
      });
      closeSheet();
      toast('Sent — a manager will sort the address out');
    } catch (err) { toast(err.message); e.target.disabled = false; }
  };
}

// A closed office does not need a talk track and a debrief.
async function quickLogClosed(stop) {
  openSheet(`<div class="eyebrow">No conversation</div><h3>${esc(tidyName(stop.name))}</h3>
    <p class="sub">Logged so the stop isn't left hanging. It stays due, so it comes
    back around rather than looking visited.</p>
    <label class="f"><span class="eyebrow">What happened</span><select id="qOut">
      <option value="closed">Office closed / no access</option>
      <option value="materials">Left materials only, nobody available</option>
    </select></label>
    <label class="f"><span class="eyebrow">Note</span>
      <textarea id="qNote" placeholder="e.g. closed Fridays after 12"></textarea></label>
    <div class="sheet-actions"><button class="btn ghost" id="qCancel">Cancel</button>
      <button class="btn blue" id="qSave">Log it</button></div>`);
  $('qCancel').onclick = closeSheet;
  $('qSave').onclick = async (e) => {
    e.target.disabled = true;
    try {
      await api.post('/api/visits', {
        site_id: stop.id, outcome: $('qOut').value, note: $('qNote').value.trim(),
        lat: lastFix ? lastFix.lat : null, lng: lastFix ? lastFix.lng : null,
      });
      closeSheet(); await load(); toast('Logged — this stop stays due');
    } catch (err) { toast(err.message); e.target.disabled = false; }
  };
}

// -------------------------------------------------------- encounter view ---

async function beginEncounter(stop) {
  const btn = $('btnBegin');
  if (btn) { btn.disabled = true; setText(btn, 'Starting…'); }
  try {
    const r = await api.post('/api/encounters', { stop_id: stop.stop_id });
    ENCOUNTER = r.encounter;
    TALK_TRACK = r.talk_track || [];
    QUESTIONS = r.questions || [];
    CHEAT_SHEETS = r.cheat_sheets || [];
    WHO_TO_SEE = r.who_to_see || null;
    STOP_LABEL = stopLabelFor(r.encounter || ENCOUNTER);
    await load();
  } catch (e) {
    toast(e.message);
    if (btn) { btn.disabled = false; setText(btn, 'Walk in & start the conversation'); }
  }
}

// "Stop 3 of 5", from the day this visit belongs to. The encounter knows its
// stop; the plan knows how many there are.
function stopLabelFor(enc) {
  if (!enc || !PLAN || !Array.isArray(PLAN.stops)) return '';
  const i = PLAN.stops.findIndex((s) => String(s.stop_id) === String(enc.stop_id));
  return i < 0 ? '' : `Stop ${i + 1} of ${PLAN.stops.length}`;
}

// The cheat sheet card: five answers, no checklist.
//
// What replaced the talk track. The track was one list for every practice,
// mostly about IG, and the rep's job became getting through it — the "4 of
// 20 covered" count made that explicit. A sheet is the other shape: the
// things an office asks, for a line this practice actually prescribes, with
// nothing to tick.
//
// A sheet the server has marked unready arrives as a name and nothing else.
// The old track shipped with "[REFERRAL FAX]" in it and a rep read that out
// to a coordinator; a named gap is recoverable, a confident blank is not.
function cheatCard(s) {
  const row = (label, v) => (v
    ? `<p class="cs-row"><b>${esc(label)}</b> ${esc(v)}</p>` : '');
  if (!s.ready) {
    return `<div class="card cs cs-empty">
      <div class="eyebrow">Cheat sheet · ${esc(s.label)}</div>
      <p class="sub">Not written yet${s.blanks && s.blanks.length
        ? ` — missing ${esc(s.blanks.join(', ').toLowerCase())}` : ''}.</p>
    </div>`;
  }
  return `<div class="card cs">
    <div class="eyebrow">Cheat sheet · ${esc(s.label)}</div>
    ${row('Products that fit here:', s.lines_fit)}
    ${row('How to send us one:', s.how_to_refer)}
    ${row('What we need:', s.what_we_need)}
    ${row('How long it takes:', s.benefits_check)}
    ${row('Sign-off needed:', s.signed_order)}
    ${s.form_url ? `<p class="cs-row"><a href="${esc(s.form_url)}" target="_blank"
      rel="noopener">Open the form to leave behind</a></p>` : ''}
    ${row('', s.notes)}
  </div>`;
}

function renderEncounter() {
  setText($('planSub'), 'In the office');
  $('btnRebuild').hidden = true;
  const e = ENCOUNTER;
  const started = new Date(e.started_at).getTime();
  const mins = Math.floor(Math.max(0, Date.now() - started) / 60000);
  const w = WHO_TO_SEE || {};
  const c = w.contact;

  // Verified is two facts the rep cannot argue with: the phone put them at
  // the address, and they have been inside long enough. The header says
  // which of the two is still outstanding rather than waiting until the
  // debrief to tell them the visit did not count.
  const atAddress = e.meters_from_site != null && Number(e.meters_from_site) <= 250;
  const stop = PLAN && Array.isArray(PLAN.stops)
    ? PLAN.stops.find((s) => String(s.stop_id) === String(e.stop_id)) : null;
  const stopLine = [
    STOP_LABEL,
    stop && stop.anchor_at ? `booked ${hhmm(stop.anchor_at)}` : '',
  ].filter(Boolean).join(' · ');

  setHTML($('body'), `
    <div class="encounter">
      <div class="enc-head">
        <div>
          ${stopLine ? `<div class="eyebrow">${esc(stopLine)}</div>` : ''}
          <h2 class="sec" style="margin:2px 0">${esc(tidyName(e.site_name))}</h2>
          <p class="meta">${esc(e.addr || '')}, ${esc(e.city || '')}</p>
          <span class="chip ${atAddress ? 'done' : 'warn'}">${atAddress
    ? `Verified at the ${T.office} · ${hhmm(e.checked_in_at || e.started_at)}`
    : 'Arrival not confirmed by location'}</span>
        </div>
      </div>

      <!-- The clock, and the one rule about it. A rep who leaves at nine
           minutes has done the visit and earned nothing, and the only fair
           time to tell them that is while they are still inside. -->
      <div class="enctimer">
        <div><span class="eyebrow">Visit time</span><b id="clock">0:00</b></div>
        <p>${mins >= 10 ? 'Long enough to count as a verified visit.'
    : 'Counts as a verified visit after 10 min'}</p>
      </div>

      ${c || w.last_time ? `<div class="card cs">
        <div class="eyebrow">Who to see</div>
        <!-- The contact row wins where there is one: it is a person with a
             role and a phone number, where referral_contact is a name a
             caller wrote down. Showing both put "Dana Reyes, referral
             coordinator · Dana" on the screen, which reads as two people. -->
        ${c ? `<p class="cs-row"><b>${esc(c.name)}</b>${
  c.role ? `, ${esc(c.role)}` : ''}</p>`
    : e.referral_contact ? `<p class="cs-row">Ask for <b>${esc(e.referral_contact)}</b></p>` : ''}
        ${w.last_time ? `<p class="sub">Last time: ${esc(w.last_time)}</p>` : ''}
      </div>` : ''}

      ${(CHEAT_SHEETS || []).map(cheatCard).join('')}
      ${(CHEAT_SHEETS || []).length ? '' : `<div class="card cs cs-empty">
        <p class="sub">No ${T.product} on file for this ${T.office}, so there is no
        cheat sheet to show. Worth finding out what they prescribe.</p></div>`}

      <div class="card-actions">
        <button class="btn ghost sm" id="btnAbandon">Didn't happen — cancel this</button>
      </div>

      <!-- The two ways a visit ends, pinned to the bottom. A rep who could
           not get past the door should not have to answer a debrief about a
           conversation that did not happen. -->
      <div class="encfoot">
        <button class="btn blue" id="btnEnd">End visit</button>
        <button class="btn ghost" id="btnNoAccess">Couldn't get in (closed / no access)</button>
      </div>
    </div>`);

  $('btnEnd').onclick = openDebrief;
  $('btnAbandon').onclick = abandonEncounter;
  $('btnNoAccess').onclick = endNoAccess;

  startClock(started);
}

// Couldn't get in.
//
// One tap, no debrief. The rep is standing at a locked door or a desk that
// said no; asking them who they got in front of is asking a question whose
// answer is on the button they just pressed. It is logged as a visit that
// happened and reached nobody, which is what it was, and it earns nothing,
// which it should.
async function endNoAccess() {
  const e = ENCOUNTER;
  if (!e) return;
  const btn = $('btnNoAccess');
  if (btn) { btn.disabled = true; setText(btn, 'Saving…'); }
  try {
    await api.post(`/api/encounters/${e.id}/end`, {
      met_who: 'nobody',
      went: 'poor',
      next_step: 'revisit',
    });
    clearCovered(e.id);
    ENCOUNTER = null;
    await load();
  } catch (err) {
    toast(err.message);
    if (btn) { btn.disabled = false; setText(btn, "Couldn't get in (closed / no access)"); }
  }
}

// What the rep ticked off, which from 2.0 is nothing: the talk-track
// checklist is gone and the cheat sheet has nothing to tick. Kept, and kept
// empty, because the debrief still sends it and `visits.covered` still holds
// what reps ticked on the old form — Rule 1 says a removed feature is hidden,
// not deleted, and that column is somebody's record of twenty conversations.
function collectCovered() {
  return [...document.querySelectorAll('.tt-item')]
    .filter((l) => l.querySelector('input').checked)
    .map((l) => l.dataset.key);
}

// localStorage is per-device and can throw in private mode, so never rely on
// it. Only the clearing survives the checklist: a rep part-way through the
// old form when this shipped should not carry its ticks around for ever.
function clearCovered(id) {
  try { localStorage.removeItem('rb:covered:' + id); } catch { /* fine */ }
}

function startClock(startedMs) {
  stopClock();
  const paint = () => {
    const el = $('clock');
    if (!el) return stopClock();
    const s = Math.max(0, Math.round((Date.now() - startedMs) / 1000));
    const m = Math.floor(s / 60);
    // Past an hour, "72:14" reads as seventy-two of something and takes a
    // moment to resolve. A rep glancing at this wants to know how long they
    // have been in the building, not to do arithmetic.
    setText(el, m >= 60
      ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} m`
      : `${m}:${String(s % 60).padStart(2, '0')}`);
  };
  paint();
  tickTimer = setInterval(paint, 1000);
}
function stopClock() { if (tickTimer) { clearInterval(tickTimer); tickTimer = null; } }

async function abandonEncounter() {
  if (!ENCOUNTER) return;
  openSheet(`<h3>Cancel this encounter?</h3>
    <p class="sub">Use this if you started it by mistake or never got in front of anyone.
    The stop goes back to "arrived" so you can try again or log it as closed.</p>
    <label class="f"><span class="eyebrow">Why (optional)</span>
      <input id="abReason" placeholder="e.g. started it in the parking lot by mistake"></label>
    <div class="sheet-actions">
      <button class="btn ghost" id="abNo">Keep going</button>
      <button class="btn danger" id="abYes">Cancel it</button></div>`);
  $('abNo').onclick = closeSheet;
  $('abYes').onclick = async (ev) => {
    ev.target.disabled = true;
    try {
      await api.post('/api/encounters/' + ENCOUNTER.id + '/abandon',
        { reason: $('abReason').value.trim() });
      clearCovered(ENCOUNTER.id);
      ENCOUNTER = null; stopClock(); closeSheet(); await load();
      toast('Encounter canceled');
    } catch (err) { toast(err.message); ev.target.disabled = false; }
  };
}

// ----------------------------------------------------------- debrief view ---

// A question answered by tapping, not by opening a dropdown and scrolling.
//
// The value still lives in an element with an id of q_<key>, so the code that
// reads the form and the server that validates it are both untouched — the
// hidden input is the field, the buttons are how you fill it in.
function choiceField(q, cls) {
  const opts = q.options.map((o) => (typeof o === 'string'
    ? { value: o, label: o }
    : { value: o.value, label: o.label, hint: o.hint }));
  return `<div class="f" data-choice="${esc(q.key)}">
    <span class="eyebrow">${esc(q.label)}${q.required ? '' : ' (optional)'}</span>
    ${q.hint ? `<span class="hint">${esc(q.hint)}</span>` : ''}
    <input type="hidden" id="q_${esc(q.key)}" value="">
    <div class="outs ${cls || ''}" role="group" aria-label="${esc(q.label)}">
      ${opts.map((o) => `<button type="button" class="out" data-pick="${esc(o.value)}">
        <span>${esc(o.label)}</span>
        ${o.hint ? `<small>${esc(o.hint)}</small>` : ''}</button>`).join('')}
    </div></div>`;
}

// The 2.0 debrief. One question where there were three.
//
// The old form asked for a stance, who you spoke with, and how it went, and
// all three could answer "never got in front of anyone" separately. A rep in
// a car park filled in four boxes of prose and two dropdowns. This asks who
// you got in front of, how it went, whether the caller's information held
// up, what you could not answer, and what happens next — and derives the
// rest server-side, so nothing downstream had to be rewritten.
//
// Tap targets, not dropdowns, for everything with a fixed set of answers:
// this is filled in standing up, on a phone, usually in a hurry.

// Where the practice stands, on the card the exec reads before walking in.
//
// One line and a bar, above the lead. The goal sentence is the same one the
// practice page shows under "Next:" — src/stages.js writes it once, so a rep
// who read it this morning sees the same words at the door.
function stageStrip(stop) {
  if (stop.stage == null) return '';
  const S = window.RBStages;
  if (!S) return '';
  const n = S.clampStage(stop.stage);
  const bars = S.STAGES
    .map((_, i) => `<i class="${i <= n ? 'on' : ''}"></i>`).join('');
  const nextWord = n < S.MAX_STAGE ? S.label(n + 1) : null;
  return `<div class="stagestrip">
    <div class="stagehead">
      <h4>Stage ${n + 1} · ${esc(S.label(n))}</h4>
      ${nextWord ? `<span class="meta">${esc(nextWord)} next</span>` : ''}
    </div>
    <div class="stagebar ${stop.stage_hold ? 'held' : ''}">${bars}</div>
    ${stop.stage_goal ? `<p class="goal">Goal: ${esc(stop.stage_goal)}</p>` : ''}
  </div>`;
}

// The answers are fixed — stages, follow-ups and points act on them — but
// how each is worded on the phone is the account's (Manage → Data → Debrief).
const dopt = (group, value, fallback) =>
  withTerms((((DEBRIEF.options || {})[group] || {})[value]) || fallback);
const optsOf = (group, pairs) => pairs.map(([value, fallback]) =>
  ({ value, label: dopt(group, value, fallback) }));
const MET_WHO_OPTS = optsOf('met_who', [
  ['coordinator', 'Decision-maker'], ['prescriber', `${T.Contact} on our list`],
  ['office_manager', 'Office manager / staff'], ['front_desk', 'Front desk only'],
]);
const WENT_OPTS = optsOf('went', [['good', 'Good'], ['ok', 'OK'], ['poor', 'Poor']]);
const CALLER_OPTS = optsOf('caller_info', [['right', 'Yes'], ['partly', 'Partly'], ['wrong', 'No']]);
// Drop-in is not the default. It is the commonest answer, and defaulting to
// it would mean a rep who held a lunch and tapped straight past this leaves
// a practice stuck at Qualified with nothing to show a meeting happened.
const VISIT_TYPE_OPTS = optsOf('visit_type', [
  ['drop_in', 'Drop-in'], ['booked_meeting', 'Booked meeting'], ['lunch', 'Lunch'],
]);
const NO_MOVE_OPTS = optsOf('no_move', [
  ['next_step_booked', 'Next step booked'], ['right_person_out', 'Right person out'],
  ['not_interested', 'Not interested'], ['infuses_everything', 'Does it all in-house'],
  ['uses_another_provider', 'Uses a competitor'], ['other', 'Other'],
]);
const dq = (key, fallback) => dw('questions', key, fallback);

// Questions the account added. Stored with the visit; nothing acts on them.
function extraQuestions() {
  const list = Array.isArray(DEBRIEF.extra) ? DEBRIEF.extra : [];
  return list.map((q) => (q.type === 'choice'
    ? `<label class="f"><span class="eyebrow">${esc(withTerms(q.label))}</span>
        <select data-extra="${esc(q.key)}"><option value=""></option>${
  q.options.map((o) => `<option>${esc(o)}</option>`).join('')}</select></label>`
    : `<label class="f"><span class="eyebrow">${esc(withTerms(q.label))}</span>
        <input data-extra="${esc(q.key)}" maxlength="1000"></label>`)).join('');
}
function extraAnswers() {
  const out = {};
  document.querySelectorAll('#dForm [data-extra]').forEach((el) => {
    if (el.value && el.value.trim()) out[el.getAttribute('data-extra')] = el.value.trim();
  });
  return out;
}

// What this visit is about to earn is not this screen's business. It was,
// briefly: a copy of the rules here worked out "+20 pts" for the Save
// button, and it was wrong three ways — it hard-coded the geofence, which is
// a setting; it hard-coded the values, which are editable; and it knew
// nothing about the daily cap or the once-per-practice window, so it promised
// points that were never going to be paid. The screen offers a slot instead
// and whatever is keeping score fills it in, or nothing does and the button
// reads "Save · next stop", which is what it says on a deployment with no
// scoring at all.
const debriefCtx = { visit_id: null, met_who: '', verified: false };

async function openDebrief() {
  const e = ENCOUNTER;
  const covered = collectCovered();
  const site = await api.get('/api/sites/' + e.site_id);
  const names = (site.contacts || []).concat(site.providers || [])
    .map((p) => `<option value="${esc(p.name)}"></option>`).join('');
  const elapsed = Math.max(0, Math.round((Date.now() - new Date(e.started_at).getTime()) / 1000));
  const mins = Math.max(1, Math.round(elapsed / 60));
  // Ten minutes on site is what makes a visit count. The header says which
  // it is before the rep fills anything in, because it changes the points
  // and they should not find out afterwards.
  const verified = mins >= 10 && e.meters_from_site != null
    && Number(e.meters_from_site) <= 250;

  // Only asked where a caller actually wrote something down. Asking "was the
  // caller's info right?" about a practice no caller has touched is a
  // question with no answer, and it is the one that resolves their accuracy
  // score either way.
  const qualified = !!(site.referral_contact || site.intel_verified_at);

  // The date the practice comes back round, shown on the option rather than
  // left as a promise the rep cannot see.
  const back = site.next_visit_due || null;

  const tap = (name, opts, cls) => `<div class="f" data-choice="${name}">
      <input type="hidden" id="q_${name}" value="">
      <div class="outs ${cls || ''}" role="group">
        ${opts.map((o) => `<button type="button" class="out" data-pick="${esc(o.value)}">
          <span>${esc(o.label)}</span></button>`).join('')}
      </div></div>`;

  // Everything below lives in #dForm rather than loose in the sheet. #sheet
  // itself outlives the sheet's contents, so a listener hung on it survives
  // into the next stop and answers for the wrong practice; #dForm is built
  // fresh each time this opens and takes its listener with it when it goes.
  openSheet(`<div id="dForm">
    <div class="eyebrow">Visit done · ${verified ? 'verified' : 'unverified'} · ${
  plural(mins, 'minute')}</div>
    <h3>${esc(tidyName(e.site_name))}</h3>

    <div class="f"><span class="eyebrow req">${esc(dq('met_who', 'Who did you get in front of?'))}</span></div>
    ${tap('met_who', MET_WHO_OPTS, 'pair')}
    <label class="f"><span class="eyebrow">Their name</span>
      <input id="dMetName" list="whoList" placeholder="Name"></label>
    <datalist id="whoList">${names}</datalist>

    <div class="f"><span class="eyebrow req">${esc(dq('went', 'How did it go?'))}</span></div>
    ${tap('went', WENT_OPTS, 'triple')}

    ${qualified ? `<div class="f"><span class="eyebrow">${esc(dq('caller_info', "Was the caller's info right?"))}</span></div>
      ${tap('caller_info', CALLER_OPTS, 'triple')}
      <label class="f" id="dDiffWrap" hidden>
        <span class="eyebrow">What was different?</span>
        <input id="dDiff" placeholder="e.g. Dr Patel moved to Wednesdays"></label>` : ''}

    <label class="f"><span class="eyebrow">${esc(dq('unanswered', "Questions you couldn't answer"))}</span>
      <textarea id="dUnanswered"
        placeholder="Word for word where you can — this is how the cheat sheets get written"></textarea></label>

    <label class="f"><span class="eyebrow">${esc(dq('next_step', 'Next step'))}</span>
      <select id="dNextStep">
        <option value="revisit">${esc(dopt('next_step', 'revisit', 'Follow-up visit next rotation'))}${
  back ? ` (${fmtDate(back).replace(/^\w+, /, '')})` : ''}</option>
        <option value="has_patient">${esc(dopt('next_step', 'has_patient', `They have ${T.a_referral} for us — send to intake`))}</option>
        <option value="send_info">${esc(dopt('next_step', 'send_info', 'Send info, no visit'))}</option>
        <option value="not_a_fit">${esc(dopt('next_step', 'not_a_fit', 'Not a fit, stop visiting'))}</option>
      </select></label>

    <!-- The stage answers. After the existing questions, so the form a rep
         already knows is unchanged down to here. -->
    <div class="f"><span class="eyebrow req">${esc(dq('visit_type', 'What kind of visit?'))}</span></div>
    ${tap('visit_type', VISIT_TYPE_OPTS, 'triple')}

    <label class="f"><span class="eyebrow">${esc(dq('booked', 'What did you book?'))}</span>
      <select id="dBooked">
        <option value="">${esc(dopt('booked', '', 'Nothing booked'))}</option>
        <option value="revisit">${esc(dopt('booked', 'revisit', 'Follow-up visit'))}</option>
        <option value="lunch">${esc(dopt('booked', 'lunch', 'Lunch-and-learn'))}</option>
        <option value="in_service">${esc(dopt('booked', 'in_service', 'Training session'))}</option>
        <option value="meeting">${esc(dopt('booked', 'meeting', `Meeting with the ${T.contact}`))}</option>
      </select></label>
    <label class="f fdate" id="dBookedOnWrap" hidden>
      <span class="eyebrow req">Which day</span>
      <input id="dBookedOn" type="date" min="${esc(todayBiz())}"></label>

    <!-- What this visit does to the practice, worked out in the browser by
         the same module the server uses, and the reason the "why didn't it
         move" question below is honest rather than asked of everybody. -->
    <div class="note" id="dStage" hidden></div>
    <div class="f" id="dNoMoveWrap" hidden>
      <span class="eyebrow req">${esc(dq('no_move', "Why didn't it move?"))}</span></div>
    ${tap('no_move_reason', NO_MOVE_OPTS, 'wrapchips')}

    ${extraQuestions()}

    <div class="qnudge" id="dQNudge"></div>

    <div id="dErr"></div>
    <div class="sheetfoot">
      <button class="btn blue" id="dDone">Save · next stop</button>
      <p class="footnote" id="dPts" hidden></p>
      <button class="link" id="dBack">Back to the conversation</button>
    </div></div>`);

  // Anything keeping score gets told which visit this is, what has been
  // tapped so far, and the two elements it may write into: the button's
  // label and the line under it. With nothing registered the button keeps
  // the label it was rendered with and the line stays hidden.
  debriefCtx.visit_id = e.id;
  debriefCtx.verified = verified;
  const refreshPoints = () => {
    debriefCtx.met_who = ($('q_met_who') || {}).value || '';
    RB.ext.run('debrief.points', {
      ...debriefCtx, button: $('dDone'), line: $('dPts'),
    });
  };
  refreshPoints();

  // What this visit will do to the practice, from the same module the server
  // uses. Recomputed on every tap, so the sentence under the form is always
  // about the answers as they stand — and so "why didn't it move?" only
  // appears when it genuinely did not.
  const refreshStage = () => {
    const S = window.RBStages;
    const box = $('dStage');
    const wrap = $('dNoMoveWrap');
    const chips = document.querySelector('[data-choice="no_move_reason"]');
    if (!S || !box) return;
    const draft = {
      met_who: ($('q_met_who') || {}).value || '',
      met_name: ($('dMetName') || {}).value || '',
      visit_type: ($('q_visit_type') || {}).value || '',
      booked_kind: ($('dBooked') || {}).value || '',
      next_step_on: ($('dBookedOn') || {}).value || '',
    };
    // Nothing to say until the rep has answered the two questions the
    // outcome turns on. A verdict on an empty form is noise.
    if (!draft.met_who || !draft.visit_type) {
      box.hidden = true;
      if (wrap) wrap.hidden = true;
      if (chips) chips.hidden = true;
      return;
    }
    const eff = S.debriefEffect(draft, site, {});
    box.hidden = false;
    // .ok is green and .note amber — the two states this app already uses
    // for "that worked" and "read this".
    box.className = eff.moved ? 'ok' : 'note';
    setHTML(box, eff.moved
      ? `<b>${esc(eff.line)}</b>`
      : `<b>${esc(eff.line.split('. ')[0])}.</b> ${esc(eff.line.split('. ').slice(1).join('. '))}`);
    if (wrap) wrap.hidden = !eff.requireReason;
    if (chips) chips.hidden = !eff.requireReason;
  };

  $('dForm').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-pick]');
    if (!b) return;
    const box = b.closest('[data-choice]');
    if (!box) return;
    box.querySelector('input[type=hidden]').value = b.dataset.pick;
    for (const x of box.querySelectorAll('.out')) x.classList.toggle('on', x === b);
    // "What was different" only matters once the answer is that something was.
    const ci = ($('q_caller_info') || {}).value;
    const wrap = $('dDiffWrap');
    if (wrap) wrap.hidden = !(ci === 'partly' || ci === 'wrong');
    refreshPoints();
    refreshStage();
  });
  // A booked next step with no date is a promise nothing can check, so the
  // date appears the moment something is booked and is required with it.
  $('dBooked').addEventListener('change', () => {
    const on = !!$('dBooked').value;
    $('dBookedOnWrap').hidden = !on;
    if (on && !$('dBookedOn').value) $('dBookedOn').value = nextWorkingDay();
    refreshStage();
  });
  $('dBookedOn').addEventListener('change', refreshStage);
  $('dMetName').addEventListener('input', refreshStage);

  // The four questions, from the debrief, for the rep who just asked them.
  // Opening the practice sheet to answer them would mean leaving a visit
  // half-written up in a car park, which is how they stay unanswered.
  const nudge = $('dQNudge');
  if (nudge && window.RBStages) {
    const missing = window.RBStages.missingQuestions(site);
    const asked = site.qual_at
      ? `answered ${fmtDate(site.qual_at).replace(/^\w+, /, '')}` : 'none answered';
    setHTML(nudge, `<div class="qrow">
      <span><b>Four questions</b> · ${esc(asked)}${
  missing.length ? ` · ${missing.length} still open` : ''}</span>
      <button type="button" class="link" id="dQOpen">${
  missing.length ? 'Answer' : 'Update'}</button></div>`);
    $('dQOpen').onclick = () => {
      // site-sheet.js owns this form. It is loaded on the route page for
      // this one reason, and it calls back rather than reopening the
      // practice sheet over a debrief in progress.
      if (typeof openQuestions !== 'function') return toast(`Open the ${T.office} to answer these.`);
      return openQuestions(site, { onDone: () => openDebrief() });
    };
  }

  refreshStage();

  $('dBack').onclick = closeSheet;
  $('dDone').onclick = async (ev) => {
    ev.target.disabled = true;
    setHTML($('dErr'), '');
    // Asked for, rather than defaulted. A default on "who did you get in
    // front of" is a figure the whole points system reads, filled in by
    // nobody.
    const metWho = ($('q_met_who') || {}).value || '';
    const went = ($('q_went') || {}).value || '';
    const visitType = ($('q_visit_type') || {}).value || '';
    if (!metWho || !went || !visitType) {
      setHTML($('dErr'), `<div class="err">${
        !metWho ? 'Who did you get in front of?'
          : !went ? 'How did it go?' : 'What kind of visit was it?'}</div>`);
      ev.target.disabled = false;
      return;
    }
    const booked = ($('dBooked') || {}).value || '';
    const bookedOn = ($('dBookedOn') || {}).value || '';
    if (booked && !bookedOn) {
      setHTML($('dErr'), '<div class="err">When is that booked for?</div>');
      ev.target.disabled = false;
      return;
    }
    // Asked only where the stage genuinely did not move, which the same
    // module the server uses has already worked out and shown above.
    const noMove = ($('q_no_move_reason') || {}).value || '';
    if (!$('dNoMoveWrap').hidden && !noMove) {
      setHTML($('dErr'), '<div class="err">Why didn\'t it move?</div>');
      ev.target.disabled = false;
      return;
    }
    try {
      const r = await api.post('/api/encounters/' + e.id + '/end', {
        met_who: metWho,
        met_name: ($('dMetName') || {}).value ? $('dMetName').value.trim() : null,
        went,
        caller_info: ($('q_caller_info') || {}).value || null,
        caller_info_note: ($('dDiff') && !$('dDiffWrap').hidden)
          ? $('dDiff').value.trim() : null,
        unanswered: $('dUnanswered').value.trim() || null,
        next_step: $('dNextStep').value,
        visit_type: visitType,
        booked_kind: booked || null,
        next_step_on: bookedOn || null,
        no_move_reason: noMove || null,
        extra: extraAnswers(),
        save_contact: true,
        covered,
      });
      clearCovered(e.id);
      ENCOUNTER = null; stopClock(); closeSheet();
      await load();
      // The stage comes first when it moved: it is the thing the rep was
      // told would happen, and saying so is how they know it did.
      const after = r.stage ? ` · now ${r.stage.label}`
        : r.lead === 'lead' ? ` · intake will watch for the ${T.referral}`
          : r.next_visit_due ? ` · back on ${fmtDate(r.next_visit_due)}`
            : '';
      toast(`Logged — ${r.minutes} min at ${e.site_name}${after}`);
    } catch (err) {
      setHTML($('dErr'), '<div class="err">' + esc(err.message) + '</div>');
      ev.target.disabled = false;
    }
  };
}

// --------------------------------------------------------------- planner ---

async function openPlanner() {
  const zones = await api.get('/api/zones');
  const opts = zones.filter((z) => z.sites > 0)
    .map((z) => `<option value="${esc(z.name)}">${esc(z.name)} — ${z.sites} sites, ${z.winnable} winnable</option>`)
    .join('');
  openSheet(`<div class="eyebrow">Plan the day</div><h3>Build today's route</h3>
    <p class="sub">Highest-priority sites in the zone, ordered to cut driving.
    Starts and ends at ${esc(BASE.short || BASE.name)}.</p>
    <label class="f"><span class="eyebrow">Zone</span><select id="pZone">${opts}</select></label>
    <label class="f"><span class="eyebrow">Stops</span><select id="pN">
      <option>6</option><option selected>8</option><option>10</option><option>12</option></select></label>
    <div class="sheet-actions"><button class="btn ghost" id="pCancel">Cancel</button>
      <button class="btn blue" id="pGo">Build route</button></div>`);
  $('pCancel').onclick = closeSheet;
  $('pGo').onclick = async (e) => {
    e.target.disabled = true;
    try {
      await api.post('/api/plan', {
        zone: $('pZone').value, stops: Number($('pN').value),
      });
      closeSheet(); await load(); toast('Route built');
    } catch (err) { toast(err.message); e.target.disabled = false; }
  };
}

// ----------------------------------------------------------- site detail ---

// One practice, as a rep standing outside it needs it.
//
// The order is the mockup's and it is not arbitrary: who to ask for, what
// happens next, then what has already happened. Before this the panel led
// with tier and prescriber counts — true, and not what anybody opens a
// practice to find out thirty seconds before walking in.
//
// Everything that was here is still here. The dossier — the opportunity
// line, the prescriber list, the photos — sits below the three blocks
// rather than above them.

// One merged, dated history out of three separate lists. A referral, a
// visit and a call are three tables and one story, and reading them as
// three lists means working out by eye which call produced which visit.
function siteHistory(s) {
  const rows = [];
  for (const r of s.recent_referrals || []) {
    rows.push({
      when: r.received_date,
      cls: 'hi-ref',
      what: `<b>${T.Referral} received</b>${r.therapy ? ` · ${esc(r.therapy)}` : ''}${
        r.attributed_kind === 'visit' && r.attributed_visit_id
          ? ' · credited to the visit before it' : ''}${
        r.credited_to ? ` · ${esc(r.credited_to)}` : ''}`,
    });
  }
  for (const v of s.recent_visits || []) {
    // A 2.0 visit says what happened; an older one has only its outcome
    // code, and saying "old form" is more honest than dressing it up.
    const mins = v.duration_seconds ? Math.round(v.duration_seconds / 60) : null;
    const bits = [
      v.met_name ? `met ${esc(v.met_name)}` : (v.contact_name ? `met ${esc(v.contact_name)}` : ''),
      mins ? `${mins} min` : '',
      v.went ? esc(WENT_WORD[v.went] || v.went) : '',
      v.met_who ? '' : 'old form',
    ].filter(Boolean);
    rows.push({
      when: v.checked_in_at,
      cls: '',
      what: `Visit${bits.length ? ` · ${bits.join(' · ')}` : ''}`,
    });
  }
  for (const c of s.recent_calls || []) {
    rows.push({
      when: c.called_at,
      cls: '',
      what: `Call · ${esc(c.outcome_label || c.outcome || '')}${
        c.appointment_at ? ` · booked ${esc(fmtDate(c.appointment_at))}` : ''}`,
    });
  }
  rows.sort((a, b) => String(b.when).localeCompare(String(a.when)));
  return rows.slice(0, 12);
}

const WENT_WORD = { good: 'good', ok: 'mixed', poor: 'poor' };

// A date n days after another, as YYYY-MM-DD. Built from the date's own
// parts rather than by adding milliseconds, so the two hours a year the
// clocks change do not move the answer a day.
function addDays(dateish, n) {
  const d = new Date(dateish);
  if (Number.isNaN(d.getTime())) return null;
  const t = new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${
    String(t.getDate()).padStart(2, '0')}`;
}

async function openSite(siteId) {
  onLinesChanged(() => openSite(siteId));
  const s = await api.get('/api/sites/' + siteId);
  const d = daysSince(s.last_visit_at);
  const routing = (s.contacts || []).find((c) => c.routes_referrals)
    || (s.contacts || [])[0] || null;
  const hist = siteHistory(s);
  const lines = Object.entries(s.therapy_mix || {})
    .filter(([, m]) => m && Number(m.providers) > 0)
    .map(([code]) => therapyLabel(code));
  // The soonest a caller is due to ring, which is what "call before" means:
  // the practice comes back round on its cadence and somebody rings first.
  const nextCall = (s.recent_calls || []).map((c) => c.callback_on).filter(Boolean).sort()[0];

  // When this practice is next due. A date a rep set at the end of their
  // last visit beats the cadence, because a coordinator saying "come back
  // after the new year" is better information than a number in a column.
  // Falling back to last visit plus cadence, which is what the routing
  // score already works on, so the two cannot say different things.
  const lastVisit = (s.recent_visits || [])[0];
  const dueOn = (lastVisit && lastVisit.next_visit_due)
    || (s.last_visit_at && s.cadence_days
      ? addDays(s.last_visit_at, Number(s.cadence_days))
      : null);

  const row = (label, value, extra) => (value
    ? `<div class="prow"><span class="pk">${esc(label)}</span>
        <span class="pv">${value}${extra || ''}</span></div>` : '');

  openSheet(`<div class="psite-head">
      <h3>${esc(tidyName(s.name))}</h3>
      ${s.tier ? `<span class="chip ${esc(String(s.tier).toLowerCase())}">${
  esc(String(s.tier).toUpperCase())} tier</span>` : ''}
    </div>
    <p class="sub">${esc(s.addr)}, ${esc(s.city || '')}${
  s.zip ? ' ' + esc(s.zip) : ''} · ${esc(s.zone || 'unzoned')}</p>
    ${lines.length ? `<p class="sub">Lines: ${esc(lines.join(', '))}</p>` : ''}
    ${s.name_verified ? '' : `<div class="note">This name came from a billing organization, not a
      ${T.office} name. Worth confirming what's actually on the door.</div>`}

    <div class="card pblock">
      <div class="eyebrow">Who to see</div>
      ${row(`${T.Referral} contact`, routing
    ? `${esc(routing.name)}${routing.role ? `, ${esc(routing.role)}` : ''}`
    : (s.referral_contact ? esc(s.referral_contact) : ''))}
      ${row('Direct line', routing && routing.phone
    ? `<a href="tel:${esc(routing.phone)}">${esc(fmtPhone(routing.phone))}</a>`
    : (s.phone ? `<a href="tel:${esc(s.phone)}">${esc(fmtPhone(s.phone))}</a>` : ''))}
      ${row('Best time', s.best_window ? esc(s.best_window) : '')}
      ${routing || s.phone || s.best_window ? '' : '<p class="sub">Nobody has found out yet.</p>'}
      ${s.intel_verified_at ? `<p class="footnote">Checked ${
  esc(fmtDate(s.intel_verified_at))}</p>` : ''}
    </div>

    <div class="card pblock">
      <div class="eyebrow">Next</div>
      ${row('Next visit', dueOn ? esc(fmtDate(dueOn))
    : (d == null ? 'never been' : 'on the usual cadence'))}
      ${row('Call before', nextCall ? esc(fmtDate(nextCall)) : '')}
      ${row('Last visit', d == null ? 'never' : `${d} days ago`)}
    </div>

    <div class="card pblock">
      <div class="eyebrow">History</div>
      ${hist.length ? `<ul class="phist">${hist.map((h) => `<li class="${h.cls}">
        <span class="pwhen">${esc(fmtDate(h.when).replace(/^\w+, /, ''))}</span>
        <span class="pwhat">${h.what}</span></li>`).join('')}</ul>`
    : '<p class="sub">Nothing recorded here yet.</p>'}
    </div>

    <div class="oppbox">${leadLine(s)}<b>${esc(s.opportunity)}</b>
      ${(s.top_orgs || []).length ? `<ul>${s.top_orgs.map((o) =>
    `<li>${esc(o.org)} — ${o.n} ${T.contact}${o.n === 1 ? '' : 's'}</li>`).join('')}</ul>` : ''}
      <div style="margin-top:8px;font-size:13px;color:var(--muted)">${esc(s.pitch)}</div>
    </div>
    ${splitNote(s)}
    ${intelBlock(s)}
    ${s.intel_note ? `<div class="intel compact"><b>${esc(s.intel_note)}</b>
      <span>from a phone call</span></div>` : ''}
    <!-- The rep reading this is standing outside the building, which makes
         them the only person who can usefully take either of these. -->
    <div class="eyebrow" style="margin-top:14px">Photos</div>
    <div id="sitePhotos" data-site="${s.id}"><p class="sub" style="margin:6px 0">Loading…</p></div>
    <div class="eyebrow" style="margin-top:16px">Providers (${s.n_providers}) — on our lines first</div>
    <!-- Each line's own destination, not one rollup for the prescriber. The
         rep is the person who gets told "we moved our IG in January", so the
         Change buttons are here too — see providerLines in common.js. -->
    <ul class="roster tall">${(s.providers || []).map((p) => {
    const editable = can('lines:write');
    return `<li class="${p.is_ig_relevant ? 'rel' : ''}"><b>${esc(p.name)}</b>${p.credential ? ', ' + esc(p.credential) : ''}
        <small>${esc(p.subspecialty || p.specialty || '')} · NPI ${esc(p.npi)}</small>
        ${providerLines(p, { editable })}
        ${editable ? `<div class="prow"><button class="link sm" data-ladd="${p.id}">Add a line</button></div>` : ''}</li>`;
  }).join('')}</ul>
    <div class="sheet-actions" style="margin-top:18px">
      <button class="btn ghost" id="dClose">Close</button></div>`);
  $('dClose').onclick = closeSheet;
  loadPhotos(s.id).catch(() => {});
}

// Why a stop is being skipped.
//
// Asked rather than optional, because an optional field on a phone in a car
// park is a field nobody fills in — and the one answer worth hearing fastest,
// that a practice asked the rep to leave, is also the one nobody volunteers.
//
// Six buttons rather than a dropdown: a dropdown on a phone is two taps and a
// scroll, and this is the screen somebody uses while standing outside in the
// rain wanting to move on.
let SKIP_REASONS = null;
// practice_declined is not in the list a rep can pick from — the app sets it
// when a practice says it does not want visits — so the words for it live
// here rather than coming back from /api/skip-reasons.
const SET_BY_APP = { practice_declined: `The ${T.office} asked us not to come` };
const skipLabel = (k) => (SKIP_REASONS && SKIP_REASONS[k]) || SET_BY_APP[k]
  || String(k || '').replace(/_/g, ' ');

async function askWhySkipped(stopId, stop) {
  if (!SKIP_REASONS) {
    try { SKIP_REASONS = await api.get('/api/skip-reasons'); } catch (e) { SKIP_REASONS = null; }
  }
  if (!SKIP_REASONS) { toast('Could not load the reasons — try again in a moment.'); return; }

  openSheet(`<div class="eyebrow">${esc(tidyName((stop && stop.name) || "This stop"))}</div>
    <h3>Why are you skipping it?</h3>
    <div class="outs" id="skWhy">${Object.entries(SKIP_REASONS).map(([k, label]) => `
      <button class="out" data-why="${esc(k)}"><span>${esc(label)}</span></button>`).join('')}</div>
    <div id="skExtra"></div>
    <div class="sheet-actions">
      <button class="btn ghost" data-close>Cancel</button>
      <button class="btn blue" id="skGo" disabled>Skip it</button></div>
    <p class="footnote" id="skMsg">Nothing is rescheduled — this ${T.office} comes back
      around on its own. Your manager sees the reason.</p>`);

  let why = null;
  document.getElementById('skWhy').addEventListener('click', (e) => {
    const b = e.target.closest('[data-why]');
    if (!b) return;
    why = b.dataset.why;
    for (const x of document.querySelectorAll('#skWhy .out')) x.classList.toggle('on', x === b);
    setHTML(document.getElementById('skExtra'), why === 'other'
      ? `<label class="f"><span class="eyebrow">What happened</span>
           <input id="skNote" placeholder="A few words — nothing about a patient"></label>`
      : '');
    document.getElementById('skGo').disabled = false;
  });

  document.getElementById('skGo').onclick = async (e) => {
    if (!why) return;
    e.target.disabled = true;
    const noteEl = document.getElementById('skNote');
    try {
      await api.patch('/api/plan/stops/' + stopId, {
        status: 'skipped',
        skip_reason: why,
        ...(noteEl ? { skip_note: noteEl.value.trim() } : {}),
      });
      closeSheet();
      await load();
    } catch (err) {
      setText(document.getElementById('skMsg'), err.message);
      e.target.disabled = false;
    }
  };
}

// ----------------------------------------------------------------- wiring ---

document.addEventListener('click', async (e) => {
  const t = e.target.closest('[data-go],[data-skip],[data-open]');
  if (!t) return;
  if (t.dataset.open) return openSite(Number(t.dataset.open));
  if (t.dataset.go) {
    try {
      await api.post('/api/stops/' + t.dataset.go + '/en-route', {});
      await load();
    } catch (err) { toast(err.message); }
    return;
  }
  if (t.dataset.skip) {
    const stop = PLAN.stops.find((s) => String(s.stop_id) === t.dataset.skip);
    // Putting one back needs no explanation; not going in does.
    if (stop && stop.status === 'skipped') {
      try {
        await api.patch('/api/plan/stops/' + t.dataset.skip, { status: 'pending' });
        await load();
      } catch (err) { toast(err.message); }
      return;
    }
    await askWhySkipped(t.dataset.skip, stop);
  }
});

// stop the GPS watch when the page is hidden; resume when it comes back
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    if (watchId !== null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
  } else if (headingStopId) {
    startTracking(headingStopId);
  }
});

(async function init() {
  const b = await boot();
  if (!b) return;
  BASE = b.base;
  // What this rep owes somebody else, above the route itself. Does not
  // block the route from drawing if it fails: see mountFollowups.
  mountFollowups('myFollowups');
  // An empty place for an optional feature. Renders nothing unless one
  // has registered into it; see RB.ext in common.js.
  RB.ext.into('ext-route-header', 'route.header', { page: 'route' });
  OUTCOMES = await api.get('/api/outcomes');
  ARRIVAL = { radius_meters: 150, ping_seconds: 30 };
  $('btnRebuild').onclick = openPlanner;
  await load();
  // Stops a manager adds mid-morning turn up on their own.
  live(() => (ENCOUNTER ? Promise.resolve() : load()));
})().catch((e) => {
  setHTML($('body'), '<div class="err">' + esc(e.message) + '</div>');
  setText($('planSub'), '');
});
