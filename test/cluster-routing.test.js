// Packing a day out of clusters instead of out of a county.
//
// The old rule was one zone per day, and a zone is a county — forty minutes
// across. Taking the eight best-scoring practices in a county can still have a
// rep criss-crossing it all afternoon, because score has nothing to do with
// where anything is.
//
// So the measure here is not "did it produce eight stops". It is whether the
// day it produces is shorter to drive than the day the old rule produced, on
// the same practices. A clustering change that does not cut miles has not done
// anything, however tidy the groups look on a map.

const { packByCluster, pickedZone, apart, buildSchedule } = require('../src/schedule');

let pass = 0, fail = 0;
const eq = (label, got, want) => {
  if (String(got) === String(want)) { console.log(`ok    ${label.padEnd(56)} ${got}`); pass += 1; }
  else { console.log(`FAIL  ${label.padEnd(56)} got ${got} want ${want}`); fail += 1; }
};
const yes = (label, cond, x = '') => {
  if (cond) { console.log(`ok    ${label.padEnd(56)} ${x}`); pass += 1; }
  else { console.log(`FAIL  ${label.padEnd(56)} ${x}`); fail += 1; }
};

// A territory shaped like the real one: three tight pockets of practices,
// well apart from each other, all inside one county.
const BASE = { lat: 39.32, lng: -84.40 };
const MI_LAT = 1 / 69.0;
const MI_LNG = 1 / 53.3;
let nextId = 1;
const at = (northMi, eastMi, cluster, score) => ({
  id: nextId++,
  name: `P${nextId}`,
  zone: 'Butler',
  cluster_id: cluster,
  score,
  lat: BASE.lat + northMi * MI_LAT,
  lng: BASE.lng + eastMi * MI_LNG,
  cadence_days: 30,
  visit_policy: 'walk_in',
  provider_days: [],
});

// Three pockets: one at the pharmacy, one twelve miles north, one twelve east.
// Scores are deliberately interleaved so that picking by score alone takes one
// practice from each pocket and drives between them all day.
const POCKETS = [
  { id: 101, lat: BASE.lat, lng: BASE.lng, label: 'Home' },
  { id: 102, lat: BASE.lat + 12 * MI_LAT, lng: BASE.lng, label: 'North' },
  { id: 103, lat: BASE.lat, lng: BASE.lng + 12 * MI_LNG, label: 'East' },
];
const SITES = [
  at(0.0, 0.0, 101, 900), at(0.3, 0.2, 101, 600), at(0.1, 0.4, 101, 300),
  at(12.0, 0.0, 102, 850), at(12.3, 0.2, 102, 550), at(12.1, 0.4, 102, 250),
  at(0.0, 12.0, 103, 800), at(0.3, 12.2, 103, 500), at(0.1, 12.4, 103, 200),
];

/** The drive a day costs, out of the pharmacy and back, in the order given. */
function tourMiles(stops) {
  let total = 0;
  let from = BASE;
  for (const s of stops) { total += apart(from, s); from = s; }
  return total + apart(from, BASE);
}

console.log('=== the day is packed out of whole clusters ===');
{
  const index = new Map(POCKETS.map((p) => [p.id, p]));
  const ready = SITES.slice().sort((a, b) => b.score - a.score);
  const picked = packByCluster(ready, [], 3, index);
  eq('three stops come back', picked.length, 3);
  eq('and all three are in one cluster',
    new Set(picked.map((s) => s.cluster_id)).size, 1);
  eq('the cluster it starts in is the most valuable one', picked[0].cluster_id, 101);
}

console.log();
console.log('=== a day bigger than one cluster takes the nearest next ===');
{
  const index = new Map(POCKETS.map((p) => [p.id, p]));
  const ready = SITES.slice().sort((a, b) => b.score - a.score);
  // Six stops: one whole pocket, then the one next to it — never the far one
  // first, whatever it scores.
  const picked = packByCluster(ready, [], 6, index);
  eq('six stops come back', picked.length, 6);
  const order = [...new Set(picked.map((s) => s.cluster_id))];
  eq('from exactly two clusters', order.length, 2);
  yes('and it finished the first before starting the second',
    picked.slice(0, 3).every((s) => s.cluster_id === order[0]),
    order.join(' then '));
}

console.log();
console.log('=== which is a shorter drive than picking by score ===');
{
  const index = new Map(POCKETS.map((p) => [p.id, p]));
  const ready = SITES.slice().sort((a, b) => b.score - a.score);
  const clustered = packByCluster(ready, [], 6, index);
  // What the old rule did: the six best scores in the zone, in any order.
  const byScore = ready.slice(0, 6);
  const a = tourMiles(clustered);
  const b = tourMiles(byScore);
  yes('the clustered day is shorter', a < b,
    `${a.toFixed(1)} mi vs ${b.toFixed(1)} mi`);
  yes('and by a margin worth having', b - a > 10,
    `${(b - a).toFixed(1)} mi saved`);
}

console.log();
console.log('=== an appointment decides where the day starts ===');
{
  // The geometry has to separate "nearest to the booking" from "highest
  // scoring", or the test passes whichever rule the code is using. So the
  // booking goes in a fourth pocket two miles from North and fourteen from
  // Home — and Home is the pocket with the best scores in it.
  const farNorth = { id: 104, lat: BASE.lat + 14 * MI_LAT, lng: BASE.lng, label: 'Far north' };
  const index = new Map([...POCKETS, farNorth].map((p) => [p.id, p]));
  const ready = SITES.slice().sort((a, b) => b.score - a.score);
  const appt = {
    ...at(14, 0, 104, 10), appointment: { date: '2026-11-16', time: '10:00' },
  };
  const picked = packByCluster(ready, [appt], 2, index);
  eq('the day fills from the cluster nearest the booking', picked[0].cluster_id, 102);
  yes('not from the one with the best scores in it',
    picked.every((s) => s.cluster_id !== 101),
    picked.map((s) => s.cluster_id).join(','));

  // And with no booking, that same cluster is NOT where it starts — which is
  // what proves the booking was doing the work above.
  const free = packByCluster(ready, [], 2, index);
  eq('with nothing booked it opens at the best scores instead',
    free[0].cluster_id, 101);
}

console.log();
console.log('=== with nothing clustered it still plans a day ===');
{
  // A database that has never had a cluster rebuild must not stop planning.
  const ready = SITES.map((s) => ({ ...s, cluster_id: null }))
    .sort((a, b) => b.score - a.score);
  const picked = packByCluster(ready, [], 4, new Map());
  eq('the old one-zone-a-day rule still fills it', picked.length, 4);
  const picked2 = packByCluster(ready, [], 4, null);
  eq('and so does no cluster index at all', picked2.length, 4);
}

console.log();
console.log('=== a practice in no cluster is still reachable ===');
{
  const index = new Map(POCKETS.map((p) => [p.id, p]));
  const lonely = { ...at(1, 1, null, 999), cluster_id: null };
  const ready = [lonely, ...SITES].sort((a, b) => b.score - a.score);
  const picked = packByCluster(ready, [], 9, index);
  yes('it gets picked up', picked.some((s) => s.id === lonely.id));
  eq('nothing is picked twice',
    new Set(picked.map((s) => s.id)).size, picked.length);
}

console.log();
console.log('=== the whole generator, with clusters ===');
{
  const out = buildSchedule(SITES, {
    start: '2026-11-16',
    weeks: 1,
    days: ['mon', 'tue', 'wed'],
    stopsPerDay: 3,
    today: '2026-11-16',
    base: BASE,
    clusters: POCKETS,
  });
  eq('three days come back', out.days.length, 3);
  for (const d of out.days) {
    if (!d.stops.length) continue;
    eq(`${d.date} is one cluster`,
      new Set(d.stops.map((s) => s.cluster_id)).size, 1);
  }
  eq('nothing is scheduled twice',
    new Set(out.days.flatMap((d) => d.stops.map((s) => s.id))).size,
    out.days.reduce((t, d) => t + d.stops.length, 0));
  yes('each day is still labelled with a zone a person can say',
    out.days.every((d) => !d.stops.length || d.zone === 'Butler'),
    out.days.map((d) => d.zone).join(','));
}

console.log();
console.log('=== naming the day ===');
{
  eq('a day is labelled with the zone most of it is in',
    pickedZone([{ zone: 'Butler' }, { zone: 'Butler' }, { zone: 'Warren' }]), 'Butler');
  eq('an empty day has no zone', pickedZone([]), 'null');
}

console.log();
console.log(`passed ${pass}   failed ${fail}`);
process.exit(fail ? 1 : 0);
