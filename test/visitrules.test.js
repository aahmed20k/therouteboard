// May a rep be sent here today, and in what order should the day run?
//
// These are the rules that turn what a caller found out on the phone into
// where a rep actually drives. Before them, a caller could establish that a
// practice sees reps by appointment only and that the prescriber is in on
// Tuesdays, and the scheduler would send someone to walk in cold on a
// Wednesday — the note was recorded, displayed, and ignored.
//
// Pure functions over plain objects: no database, no clock, no server.

const rules = require('../src/visitrules');

let pass = 0; let fail = 0;
const is = (name, got, want) => {
  const g = JSON.stringify(got); const w = JSON.stringify(want);
  if (g === w) { console.log(`ok    ${name.padEnd(58)} ${g}`); pass += 1; }
  else { console.log(`FAIL  ${name.padEnd(58)} got ${g} want ${w}`); fail += 1; }
};

// 2026-11-09 is a Monday, 10th Tuesday, 11th Wednesday, 12th Thursday.
const MON = '2026-11-09'; const TUE = '2026-11-10';
const WED = '2026-11-11'; const THU = '2026-11-12';

const site = (over = {}) => ({
  id: 1, name: 'A Practice', visit_policy: 'unknown', provider_days: [], ...over,
});
const appt = (time, over = {}) => ({ date: WED, time, with: 'Donna', ...over });

console.log('=== which weekday ===');
is('a practice with no note can be visited any day',
  rules.visitableOn(site(), MON).ok, true);
is('the weekday is read correctly', rules.dayOfWeek(TUE), 'tue');

const tueOnly = site({ provider_days: ['tue'] });
is('a Tuesday-only prescriber is not visited on Monday',
  rules.visitableOn(tueOnly, MON), { ok: false, why: 'prescriber_away' });
is('and is visited on Tuesday',
  rules.visitableOn(tueOnly, TUE).ok, true);
is('two days means either of them',
  rules.visitableOn(site({ provider_days: ['tue', 'thu'] }), THU).ok, true);
// A caller typing "Tues" or "TUE" must not silently switch the rule off.
is('the day is matched loosely enough to survive a caller typing it',
  rules.visitableOn(site({ provider_days: ['TUES'] }), TUE).ok, true);
is('an empty list is not a constraint',
  rules.visitableOn(site({ provider_days: [] }), MON).ok, true);
// A field that came back as null, or as a string from a bad write, must not
// be read as "no days at all" and quietly remove the practice from every route.
is('a missing list is not a constraint',
  rules.visitableOn(site({ provider_days: null }), MON).ok, true);
is('nor is a malformed one',
  rules.visitableOn(site({ provider_days: 'tue' }), MON).ok, true);

console.log();
console.log('=== what the practice said about reps ===');
is('a practice that does not see reps is never a stop',
  rules.visitableOn(site({ visit_policy: 'no_reps' }), TUE),
  { ok: false, why: 'no_reps' });
// The change that matters: before this, "appointment only" was a chip the rep
// read on arrival, having already driven there.
is('appointment-only with nothing booked is not a walk-in',
  rules.visitableOn(site({ visit_policy: 'appointment' }), TUE),
  { ok: false, why: 'needs_appointment' });
is('appointment-only WITH a booking is a stop',
  rules.visitableOn(site({ visit_policy: 'appointment' }), WED, appt('10:00')).ok, true);
is('walk-ins fine is a stop',
  rules.visitableOn(site({ visit_policy: 'walk_in' }), TUE).ok, true);

console.log();
console.log('=== a booking outranks the general note ===');
// Somebody rang up and was told to come on Wednesday. That beats "usually in
// on Tuesdays", which is a generalisation about the same practice.
is('a booking beats the prescriber-days note',
  rules.visitableOn(site({ provider_days: ['tue'] }), WED, appt('10:00')).ok, true);
is('and beats appointment-only and the note together',
  rules.visitableOn(site({ visit_policy: 'appointment', provider_days: ['tue'] }), WED, appt('09:00')).ok, true);
// But not "does not see reps". If that is on the record and somebody booked a
// visit anyway, the record is wrong and a rep should not be sent on it.
is('but never beats "does not see reps"',
  rules.visitableOn(site({ visit_policy: 'no_reps' }), WED, appt('10:00')),
  { ok: false, why: 'no_reps' });
is('and a missing practice is not visitable',
  rules.visitableOn(null, WED).ok, false);

console.log();
console.log('=== every reason has words a manager can act on ===');
for (const why of ['no_reps', 'needs_appointment', 'prescriber_away']) {
  is(`"${why}" is explained in English`, typeof rules.HELD[why] === 'string' && rules.HELD[why].length > 10, true);
}

console.log();
console.log('=== ordering a day around a fixed appointment ===');
// A line of practices heading east from the pharmacy, a mile apart. The
// appointment is the far one, so geography alone would visit it last.
const base = { lat: 39.34, lng: -84.40 };
const at = (n, over = {}) => ({
  id: n, name: `Stop ${n}`, score: 100 - n,
  lat: 39.34, lng: -84.40 + n * 0.02, ...over,
});
const none = () => null;

const plain = rules.orderAround(base, [at(3), at(1), at(2)], none);
is('with no appointment it is the nearest-neighbour route',
  plain.map((s) => s.id), [1, 2, 3]);

// The furthest stop, with an early appointment. Nearest-neighbour would walk
// the line and reach it last, well after nine — this is the case the whole
// function exists for.
const far = at(6, { appointment: appt('09:15') });
const day = [at(1), at(2), at(3), at(4), far];

const naive = rules.orderAround(base, day, () => null);          // geography only
const naiveTimes = rules.arrivalTimes(base, naive);
is('ordered by geography alone, the rep would arrive late',
  naiveTimes[naive.findIndex((s) => s.id === 6)] > 9 * 60 + 15, true);

const ordered = rules.orderAround(base, day, (s) => s.appointment);
const seat = ordered.findIndex((s) => s.id === 6);
const times = rules.arrivalTimes(base, ordered);
is('ordered around the appointment, the rep is on time',
  times[seat] <= 9 * 60 + 15, true);
is('and the appointment is no longer the last stop', seat < ordered.length - 1, true);
is('nothing was lost doing it', ordered.length, day.length);

console.log();
console.log('=== nothing is quietly lost ===');
// Appending after the final appointment never makes anybody late, so in
// practice every stop finds a home. What must never happen is a stop
// disappearing without the day getting shorter for a reason.
const early = { ...at(2), appointment: appt('09:00') };
const sprawl = [early];
for (let i = 1; i <= 8; i += 1) sprawl.push({ ...at(i), id: 100 + i, lat: 39.34 + i * 0.15 });
const tight = rules.orderAround(base, sprawl, (s) => s.appointment);
const tightTimes = rules.arrivalTimes(base, tight);
const anchorAt = tight.findIndex((s) => s.appointment);
is('the appointment is still on the day', anchorAt >= 0, true);
is('and still reachable by nine', tightTimes[anchorAt] <= 9 * 60, true);
is('and every other stop is still there', tight.length, sprawl.length);
is('with no duplicates', new Set(tight.map((s) => s.id)).size, sprawl.length);

// A practice with no coordinates cannot be placed by distance. It is still a
// real stop with a real address, so it goes on the end, not in the bin.
const noGeo = rules.orderAround(base,
  [{ ...at(3), appointment: appt('10:00') }, { id: 99, name: 'No pin', lat: null, lng: null }],
  (s) => s.appointment);
is('a practice with no map pin is kept', noGeo.map((s) => s.id), [3, 99]);

console.log();
console.log('=== two appointments run in time order ===');
const a9 = { ...at(5), id: 50, appointment: appt('09:30') };
const a2 = { ...at(1), id: 51, appointment: appt('14:00') };
// Deliberately handed over in the wrong order, and with the later one nearer.
const two = rules.orderAround(base, [a2, a9, at(3)], (s) => s.appointment);
const i9 = two.findIndex((s) => s.id === 50);
const i2 = two.findIndex((s) => s.id === 51);
is('the morning one comes first even though it is further', i9 < i2, true);

// A booking with no readable time orders but does not constrain, rather than
// throwing or being treated as midnight and dropping the whole day.
const noTime = { ...at(4), id: 60, appointment: { date: WED, time: null } };
const loose = rules.orderAround(base, [noTime, at(1), at(2)], (s) => s.appointment);
is('an appointment with no time still lands on the route',
  loose.some((s) => s.id === 60), true);
is('and does not throw the rest of the day away', loose.length, 3);

console.log();
console.log('=== the day starts when a working day starts ===');
is('the first stop is not reached before the rep sets off',
  rules.arrivalTimes(base, [at(1)])[0] >= rules.DAY_STARTS_AT, true);
is('a stop with no coordinates does not break the clock',
  Number.isFinite(rules.arrivalTimes(base, [{ id: 9, lat: null, lng: null }])[0]), true);

console.log('──────────────────────────────');
console.log(`passed ${pass}   failed ${fail}`);
process.exit(fail ? 1 : 0);
