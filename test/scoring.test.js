// Scoring, distance and route ordering. Pure functions, no server, no database.
//
// This is the business logic the whole app hangs off, so it gets tested
// directly rather than only through the API.
// The clinician-flavoured lines these cases are written against.
require('./helpers/test-lines').use();
const s = require('../src/scoring');

let pass = 0, fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(56)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(56)} ${extra}`); fail++; };
const eq = (m, got, want) => (String(got) === String(want) ? ok(m, got) : bad(m, `got ${got} want ${want}`));
const gt = (m, a, b) => (Number(a) > Number(b) ? ok(m, `${a} > ${b}`) : bad(m, `${a} not > ${b}`));
const near = (m, got, want, tol) =>
  (Math.abs(got - want) <= tol ? ok(m, String(Math.round(got * 100) / 100))
                               : bad(m, `got ${got} want ~${want}`));

const DAY = 86400000;
const ago = (d) => new Date(Date.now() - d * DAY).toISOString();

// a plain site: tier C, nothing special
const base = {
  tier: 'C', cadence_days: 90, n_providers: 1, n_ig: 0, n_split: 0,
  dom_category: 'unknown', last_visit_at: ago(10), referrals_90: 0, last_outcome: null,
};
const site = (over = {}) => ({ ...base, ...over });

console.log('--- tier drives the base value ---');
const a = s.score(site({ tier: 'A', n_ig: 1, last_visit_at: ago(100) }));
const b = s.score(site({ tier: 'B', n_ig: 1, last_visit_at: ago(100) }));
const c = s.score(site({ tier: 'C', n_ig: 1, last_visit_at: ago(100) }));
gt('tier A outranks tier B at equal staleness', a, b);
gt('tier B outranks tier C at equal staleness', b, c);

console.log('\n--- staleness ---');
const fresh = s.score(site({ tier: 'A', n_ig: 1, cadence_days: 14, last_visit_at: ago(0) }));
const due = s.score(site({ tier: 'A', n_ig: 1, cadence_days: 14, last_visit_at: ago(14) }));
const late = s.score(site({ tier: 'A', n_ig: 1, cadence_days: 14, last_visit_at: ago(28) }));
const atCap = s.score(site({ tier: 'A', n_ig: 1, cadence_days: 14, last_visit_at: ago(42) }));
const ancient = s.score(site({ tier: 'A', n_ig: 1, cadence_days: 14, last_visit_at: ago(365) }));
eq('a site visited today scores zero', fresh, 0);
gt('a site at its cadence outranks a fresh one', due, fresh);
gt('a site twice past cadence outranks one just due', late, due);
gt('three times past cadence outranks twice', atCap, late);
// the cap matters: without it a site forgotten for a year would bury everything
eq('staleness stops climbing past 3x cadence', ancient, atCap);

console.log('\n--- never visited ---');
const never = s.score(site({ tier: 'B', n_ig: 2, last_visit_at: null }));
const visitedOnce = s.score(site({ tier: 'B', n_ig: 2, last_visit_at: ago(90) }));
gt('a never-visited site is worked before an equally stale one', never, visitedOnce);
eq('never visited reads as overdue', s.isOverdue(site({ last_visit_at: null })), true);
eq('within cadence is not overdue', s.isOverdue(site({ last_visit_at: ago(10), cadence_days: 90 })), false);
eq('past cadence is overdue', s.isOverdue(site({ last_visit_at: ago(100), cadence_days: 90 })), true);

console.log('\n--- size: more IG prescribers, more to win ---');
const small = s.score(site({ tier: 'A', n_ig: 1, last_visit_at: ago(100) }));
const big = s.score(site({ tier: 'A', n_ig: 15, last_visit_at: ago(100) }));
const huge = s.score(site({ tier: 'A', n_ig: 200, last_visit_at: ago(100) }));
const capped = s.score(site({ tier: 'A', n_ig: 20, last_visit_at: ago(100) }));
gt('15 IG prescribers outrank 1', big, small);
eq('the size factor is capped at 20 prescribers', huge, capped);

console.log('\n--- winnable: prescribers already splitting ---');
const locked = s.score(site({ tier: 'A', n_ig: 10, n_split: 0, last_visit_at: ago(100) }));
const half = s.score(site({ tier: 'A', n_ig: 10, n_split: 5, last_visit_at: ago(100) }));
const allSplit = s.score(site({ tier: 'A', n_ig: 10, n_split: 10, last_visit_at: ago(100) }));
gt('half splitting outranks none splitting', half, locked);
gt('all splitting outranks half', allSplit, half);

console.log('\n--- who they currently send to ---');
const vsRival = s.score(site({ tier: 'A', n_ig: 5, dom_category: 'rival', last_visit_at: ago(100) }));
const vsHosp = s.score(site({ tier: 'A', n_ig: 5, dom_category: 'hospital', last_visit_at: ago(100) }));
const vsOffice = s.score(site({ tier: 'A', n_ig: 5, dom_category: 'practice', last_visit_at: ago(100) }));
gt('a national rival outranks a hospital site', vsRival, vsHosp);
gt('a hospital site outranks in-office buy-and-bill', vsHosp, vsOffice);

console.log('\n--- fit: no IG prescribers is deprioritized, not hidden ---');
const noIg = s.score(site({ tier: 'A', n_ig: 0, n_providers: 30, last_visit_at: ago(100) }));
const oneIg = s.score(site({ tier: 'A', n_ig: 1, n_providers: 1, last_visit_at: ago(100) }));
gt('one IG prescriber beats thirty irrelevant ones', oneIg, noIg);
gt('a zero-IG site still scores above nothing', noIg, 0);

console.log('\n--- outcome modifiers ---');
const plain = s.score(site({ tier: 'A', n_ig: 5, last_visit_at: ago(100) }));
const declined = s.score(site({ tier: 'A', n_ig: 5, last_visit_at: ago(100), last_outcome: 'declined' }));
const closed = s.score(site({ tier: 'A', n_ig: 5, last_visit_at: ago(100), last_outcome: 'closed' }));
const sending = s.score(site({ tier: 'A', n_ig: 5, last_visit_at: ago(100), referrals_90: 2 }));
gt('a site that declined drops down the list', plain, declined);
gt('an office found closed comes back sooner', closed, plain);
gt('a site already sending referrals is worth keeping warm', sending, plain);

console.log('\n--- weights can be overridden from settings ---');
const custom = s.score(site({ tier: 'C', n_ig: 1, last_visit_at: ago(100) }),
  { tier_value: { A: 100, B: 40, C: 999 } });
const stock = s.score(site({ tier: 'C', n_ig: 1, last_visit_at: ago(100) }));
gt('a changed tier value changes the score', custom, stock);

console.log('\n--- why now, in words ---');
eq('never visited reads plainly', s.whyNow(site({ last_visit_at: null })).text, 'Never visited');
const w = s.whyNow(site({ last_visit_at: ago(100), cadence_days: 90 }));
eq('overdue says how many days past', w.text, '10 days past its 90-day cadence');
eq('overdue is flagged', w.overdue, true);
const w2 = s.whyNow(site({ last_visit_at: ago(10), cadence_days: 90 }));
eq('not due says when it is due', w2.text, 'Last visit 10d ago · due in 80d');
eq('not due is not flagged', w2.overdue, false);
eq('singular day is not pluralised',
  s.whyNow(site({ last_visit_at: ago(91), cadence_days: 90 })).text,
  '1 day past its 90-day cadence');

console.log('\n--- the opportunity line ---');
// the wording widened when therapy lines arrived: a site can now be empty of
// everything we provide, not just of IG
eq('a site prescribing nothing we provide says so',
  s.opportunityLine(site({ n_ig: 0 })),
  'Nothing we provide is prescribed here, on the lists we hold');
eq('all locked up says so',
  s.opportunityLine(site({ n_ig: 4, n_split: 0, top_orgs: [{ org: 'RIVAL ALPHA', n: 4 }] })),
  '4 contacts on immunology, all sending 100% elsewhere — mostly to Rival Alpha');
eq('splitters are counted',
  s.opportunityLine(site({ n_ig: 11, n_split: 8, top_orgs: [{ org: 'EXAMPLE HEALTH SYSTEM DAYTON', n: 3 }] })),
  '8 of 11 contacts on immunology already split their business — mostly to Example Health System Dayton');
eq('one prescriber is singular',
  s.opportunityLine(site({ n_ig: 1, n_split: 1, top_orgs: [] })),
  '1 of 1 contact on immunology already split their business');

console.log('\n--- pitch guidance per opponent ---');
for (const cat of ['rival', 'hospital', 'practice', 'unknown']) {
  const p = s.pitch(site({ n_ig: 3, dom_category: cat }));
  p && p.length > 40 ? ok(`there is guidance for ${cat}`, p.slice(0, 40) + '…')
                     : bad(`no guidance for ${cat}`, p);
}
const noIgPitch = s.pitch(site({ n_ig: 0 }));
/call before a drive/.test(noIgPitch) ? ok('a zero-IG site says call first')
                                      : bad('wrong guidance for a zero-IG site', noIgPitch);

console.log('\n--- distance and drive time ---');
// Cincinnati (39.10, -84.51) to Dayton (39.76, -84.19): about 50 miles by road
const cin = { lat: 39.1031, lng: -84.5120 };
const day = { lat: 39.7589, lng: -84.1916 };
near('straight-line Cincinnati to Dayton is about 48 mi', s.miles(cin, day), 48, 3);
near('road distance adds a factor', s.roadMiles(cin, day), 60, 4);
gt('road distance exceeds straight line', s.roadMiles(cin, day), s.miles(cin, day));
eq('the same point is zero miles', Math.round(s.miles(cin, cin)), 0);
gt('drive time for 50 miles is over an hour', s.driveMinutes(cin, day), 60);
eq('a very short hop still takes the minimum 3 min',
  s.driveMinutes(cin, { lat: 39.1032, lng: -84.5121 }), 3);

// A mile is not a mile. A short hop across town is lights, one-ways and
// finding somewhere to park; a long one is the interstate. Costing both at the
// same speed told the rep a run to Darke County took two and a half hours when
// it takes a bit over one, and that is what decides how many stops fit in a
// day and whether an appointment looks reachable.
console.log('\n--- a mile is not a mile ---');
{
  const ff = { lat: 39.3459, lng: -84.5603 };   // Fairfield
  const dt = { lat: 39.1031, lng: -84.5120 };   // downtown Cincinnati
  const clifton = { lat: 39.1270, lng: -84.5131 };
  const norwood = { lat: 39.1642, lng: -84.4522 };
  const blueash = { lat: 39.2447, lng: -84.3455 };
  const dayton = { lat: 39.7589, lng: -84.1916 };

  // Drives this territory actually does, against what a person would say they
  // take. Wide tolerances: this is an estimate and it is allowed to be one.
  near('Fairfield to downtown, about half an hour',
    s.driveMinutesExact(ff, dt), 28, 7);
  near('Fairfield to Dayton, about forty minutes',
    s.driveMinutesExact(ff, dayton), 40, 9);
  near('Norwood to Blue Ash, a quarter of an hour',
    s.driveMinutesExact(norwood, blueash), 14, 5);
  near('downtown to Clifton, under ten minutes',
    s.driveMinutesExact(dt, clifton), 7, 4);

  // The shape of it: speed climbs with the length of the trip.
  const slow = s.mphFor(2);
  const mid = s.mphFor(10);
  const fast = s.mphFor(40);
  gt('a ten-mile trip averages more than a two-mile one', mid, slow);
  gt('and a forty-mile one more than that', fast, mid);
  gt('a town hop is slower than twenty miles an hour', 20, slow);
  gt('a long run is faster than forty-five', fast, 45);
  gt('but nothing beats the interstate', 62, fast);

  // Per mile, that makes the short hop the dear one — which is the whole
  // point, and the opposite of what a flat speed said.
  const perMile = (a, b) => s.driveMinutesExact(a, b) / s.roadMiles(a, b);
  gt('a minute of driving buys less ground in town',
    perMile(dt, clifton), perMile(ff, dayton));

  // The detour factor moves the same way: a grid of streets is further round
  // than the crow flies, an interstate much less so.
  const detour = (a, b) => s.roadMiles(a, b) / s.miles(a, b);
  gt('short trips are further round', detour(dt, clifton), detour(ff, dayton));
  gt('but never more than half again', 1.5, detour(dt, clifton));
  gt('and never shorter than the straight line', detour(ff, dayton), 1);

  // The solver minimises this, so it must be smooth. A rounded or floored cost
  // makes thousands of different orders tie at the same number.
  const a = s.driveMinutesExact(dt, { lat: 39.1035, lng: -84.5125 });
  const b = s.driveMinutesExact(dt, { lat: 39.1040, lng: -84.5130 });
  gt('a longer hop costs strictly more, however short both are', b, a);
  gt('and neither is floored at three minutes', 3, b);
  eq('standing still costs nothing', s.driveMinutesExact(dt, dt), 0);
}

console.log('\n--- route ordering ---');
const hub = { lat: 39.0, lng: -84.0 };
const stops = [
  { id: 'far', lat: 39.5, lng: -84.0 },
  { id: 'near', lat: 39.05, lng: -84.0 },
  { id: 'mid', lat: 39.2, lng: -84.0 },
];
const ordered = s.orderRoute(hub, stops);
eq('nearest stop comes first', ordered[0].id, 'near');
eq('then the middle one', ordered[1].id, 'mid');
eq('then the farthest', ordered[2].id, 'far');
eq('no stop is lost', ordered.length, 3);

const withMissing = s.orderRoute(hub, [
  { id: 'placed', lat: 39.05, lng: -84.0 },
  { id: 'nocoords', lat: null, lng: null },
]);
eq('a site with no coordinates is kept, not dropped', withMissing.length, 2);
eq('and it is pushed to the end', withMissing[1].id, 'nocoords');

// A day ends at its last stop. The drive home from there is the rep's own and
// is not a leg of the route, so the total is the legs and nothing else. Pass
// { back: true } for a day that really does return to where it started.
const legs = s.routeLegs(hub, ordered);
eq('one leg per stop', legs.legs.length, 3);
eq('no drive home by default', legs.back, null);
eq('the total is exactly the legs',
  Math.round(legs.totalMiles * 100),
  Math.round(legs.legs.reduce((x, l) => x + l.miles, 0) * 100));
gt('total minutes is positive', legs.totalMinutes, 0);

const roundTrip = s.routeLegs(hub, ordered, { back: true });
gt('asked for a round trip, the drive home is added',
  roundTrip.totalMiles, legs.totalMiles);
gt('and it is reported on its own', roundTrip.back.miles, 0);

const emptyLegs = s.routeLegs(hub, []);
eq('an empty route has no legs', emptyLegs.legs.length, 0);
eq('and no miles', Math.round(emptyLegs.totalMiles), 0);
eq('an empty round trip is zero miles home from home',
  Math.round(s.routeLegs(hub, [], { back: true }).totalMiles), 0);

console.log('\n--- daysSince handles junk ---');
eq('null is null', s.daysSince(null), null);
eq('undefined is null', s.daysSince(undefined), null);
eq('garbage is null', s.daysSince('not a date'), null);
eq('ten days ago is 10', s.daysSince(ago(10)), 10);

console.log('\n────────────────────────────────');
console.log(`passed ${pass}   failed ${fail}`);
process.exit(fail ? 1 : 0);
