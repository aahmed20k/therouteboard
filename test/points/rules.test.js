// What each thing is worth — the pure half, one rule at a time.
//
// The case worth reading first is "no GPS fix at all". Number(null) is 0 in
// JavaScript, so the first version of forVisit() read a missing location as
// nought metres from the door and verified it: the easiest possible way to
// earn these points would have been to turn location services off. It is
// pinned here because it is the kind of bug that comes back the next time
// somebody touches that line.

const r = require('../../src/points/rules');

let pass = 0; let fail = 0;
const eq = (label, got, want) => {
  if (got === want) { console.log(`ok    ${label.padEnd(58)} ${got}`); pass += 1; } else {
    console.log(`FAIL  ${label.padEnd(58)} got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
    fail += 1;
  }
};
const yes = (label, got) => eq(label, !!got, true);
const no = (label, got) => eq(label, !!got, false);

const FENCE = 250;
const good = (over = {}) => ({
  duration_seconds: 900, meters_from_site: 40, debrief: { practice_stance: 'warm' },
  fence_meters: FENCE, ...over,
});
const keys = (v) => v.awards.map((a) => a.rule_key).join(',');

// ------------------------------------------------------------ a visit ---

eq('a good visit earns the visit', keys(r.forVisit(good())), 'visit_verified');
eq('tier A earns the extra', keys(r.forVisit(good({ tier: 'A' }))),
  'visit_verified,visit_a_tier');
eq('tier B does not', keys(r.forVisit(good({ tier: 'B' }))), 'visit_verified');
eq('lower-case a still counts', keys(r.forVisit(good({ tier: 'a' }))),
  'visit_verified,visit_a_tier');

// The bug. Four shapes of "we do not know where they were", all of which
// Number() turns into something that passes a <= comparison.
for (const [what, value] of [['null', null], ['undefined', undefined],
  ['an empty string', ''], ['a blank string', '  ']]) {
  const v = r.forVisit(good({ meters_from_site: value }));
  no(`no GPS fix (${what}) is not verified`, v.verified);
  eq(`  and says why (${what})`, v.why[0], 'no GPS fix on arrival');
}
yes('a genuine nought metres IS verified', r.forVisit(good({ meters_from_site: 0 })).verified);

no('outside the fence', r.forVisit(good({ meters_from_site: 251 })).verified);
yes('exactly on the fence', r.forVisit(good({ meters_from_site: 250 })).verified);
eq('and says which', r.forVisit(good({ meters_from_site: 4000 })).why[0],
  'arrival outside the geofence');

no('nine minutes inside', r.forVisit(good({ duration_seconds: 540 })).verified);
yes('exactly ten minutes', r.forVisit(good({ duration_seconds: 600 })).verified);
no('no debrief', r.forVisit(good({ debrief: {} })).verified);
no('debrief missing entirely', r.forVisit(good({ debrief: null })).verified);
eq('three failures are all reported',
  r.forVisit({ duration_seconds: 1, meters_from_site: null, debrief: {},
    fence_meters: FENCE }).why.length, 3);
eq('an unverified visit earns nothing at all',
  r.forVisit(good({ debrief: {} })).awards.length, 0);

// ------------------------------------------------- the decision-maker ---

for (const role of ['referral coordinator', 'Referral Co-ordinator', 'office manager',
  'Practice Manager', 'MD', 'physician', 'owner', 'clinic director']) {
  yes(`"${role}" is somebody who decides`, r.isDecisionMaker(role));
}
for (const role of ['receptionist', 'front desk', 'nobody', '', null]) {
  no(`"${role}" is not`, r.isDecisionMaker(role));
}
eq('the role is carried through as the note',
  (r.metDecisionMaker({ contact_role: 'referral coordinator' }).awards[0] || {}).note,
  'referral coordinator');
eq('a receptionist earns nothing',
  r.metDecisionMaker({ contact_role: 'receptionist' }).awards.length, 0);

// --------------------------------------------------------- a contact ---

eq('name, role and phone is a contact',
  keys(r.forContact({ filled: ['role', 'phone'] })), 'contact_profile');
eq('name, role and email too',
  keys(r.forContact({ filled: ['role', 'email'] })), 'contact_profile');
eq('a role and nothing else is not',
  r.forContact({ filled: ['role'] }).awards.length, 0);
eq('a phone with no role is not',
  r.forContact({ filled: ['phone'] }).awards.length, 0);
eq('a bare name is not', r.forContact({ filled: [] }).awards.length, 0);

// ----------------------------------------------------------- the route ---
//
// Completed stops only. The spec these came from counted a reasoned skip as
// adherence, and the API refuses a skip that gives no reason — so under that
// rule every finished day scored full marks and the rule measured nothing.

eq('eight of eight driven', keys(r.forPlan({ stops: 8, done: 8 })), 'route_adherence');
eq('  with the count in the note', r.forPlan({ stops: 8, done: 8 }).awards[0].note,
  '8 of 8 stops');
eq('seven of eight is 87.5% and misses', r.forPlan({ stops: 8, done: 7 }).awards.length, 0);
eq('nine of ten makes it', keys(r.forPlan({ stops: 10, done: 9 })), 'route_adherence');
eq('five done and three skipped earns nothing',
  r.forPlan({ stops: 8, done: 5, skipped: 3 }).awards.length, 0);
eq('a day of pure skips earns nothing',
  r.forPlan({ stops: 8, done: 0, skipped: 8 }).awards.length, 0);
eq('an empty plan is not a perfect one', r.forPlan({ stops: 0, done: 0 }).awards.length, 0);
eq('  and reports no rate', r.forPlan({ stops: 0, done: 0 }).rate, null);

// ------------------------------------------------------- a referral ---

eq('an ordinary credited referral', keys(r.forReferral({})), 'referral_received');
eq('the first this practice ever sent',
  keys(r.forReferral({ first_ever: true })), 'referral_received,first_referral_site');
eq('a practice quiet for 90 days',
  keys(r.forReferral({ dormant_days: 90 })), 'referral_received,site_reactivated');
eq('89 days is not dormant yet',
  keys(r.forReferral({ dormant_days: 89 })), 'referral_received');
eq('first ever does not also count as reactivated',
  keys(r.forReferral({ first_ever: true, dormant_days: 400 })),
  'referral_received,first_referral_site');

// ------------------------------------------------- dates and distance ---
//
// The attribution window edge. Sixty days after a visit is inside; sixty-one
// is not. Calendar days, not elapsed hours — a visit at 11pm and a referral
// at 1am are one day apart, which is what anybody counting would say.

eq('day 60', r.daysBetween('2026-09-01', '2026-10-31'), 60);
eq('day 61', r.daysBetween('2026-09-01', '2026-11-01'), 61);
eq('the same day', r.daysBetween('2026-09-01', '2026-09-01'), 0);
eq('11pm to 1am is one day', r.daysBetween('2026-09-01', '2026-09-02'), 1);
eq('a missing date is not a number', r.daysBetween(null, '2026-09-01'), null);
eq('nonsense is not a number', r.daysBetween('soon', '2026-09-01'), null);

// Business dates. The one that matters is an evening on the US east coast,
// which UTC has already called tomorrow.
eq('7pm Eastern is still today',
  r.dayOf('2026-11-19T00:30:00Z', 'America/New_York'), '2026-11-18');
eq('  and UTC thinks otherwise', r.dayOf('2026-11-19T00:30:00Z', 'UTC'), '2026-11-19');
eq('midday is uncontroversial',
  r.dayOf('2026-11-19T17:00:00Z', 'America/New_York'), '2026-11-19');
eq('an unknown zone falls back rather than throwing',
  r.dayOf('2026-11-19T17:00:00Z', 'Mars/Olympus'), '2026-11-19');
eq('rubbish in, null out', r.dayOf('not a date', 'UTC'), null);

console.log(`\npassed ${pass}   failed ${fail}`);
process.exitCode = fail ? 1 : 0;
