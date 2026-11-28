// Grouping practices that are worth driving between.
//
// What is being tested is not the arithmetic of a great-circle distance. It is
// the three things a cluster has to be in order to be assignable: it has to
// hold practices that are genuinely near each other, it has to be small enough
// to be a piece of somebody's day, and it has to be the SAME cluster tomorrow.
// That last one is the quiet one — a cluster that reshuffles on the next
// import hands a rep a different day than the one they were given.

const c = require('../src/clusters');

let pass = 0, fail = 0;
const eq = (label, got, want) => {
  if (got === want) { console.log(`ok    ${label.padEnd(58)} ${got}`); pass += 1; }
  else { console.log(`FAIL  ${label.padEnd(58)} got ${got} want ${want}`); fail += 1; }
};
const yes = (label, got) => eq(label, !!got, true);

// A practice at an offset in miles from a Monroe anchor, so the fixtures
// below read as distances rather than as decimal degrees.
const BASE = { lat: 39.3200, lng: -84.4000 };
const MI_LAT = 1 / 69.0;
const MI_LNG = 1 / 53.3; // at this latitude
let nextId = 1;
const at = (northMi, eastMi, city = 'Monroe') => ({
  id: nextId++,
  lat: BASE.lat + northMi * MI_LAT,
  lng: BASE.lng + eastMi * MI_LNG,
  city,
});
const reset = () => { nextId = 1; };

const sizesOf = (r) => r.clusters.map((x) => x.site_ids.length).sort((a, b) => a - b).join(',');
const clusterOf = (r, id) => r.clusters.findIndex((x) => x.site_ids.includes(id));
const together = (r, a, b) => clusterOf(r, a) >= 0 && clusterOf(r, a) === clusterOf(r, b);
// A short stand-in for the whole result, so a determinism failure prints a
// difference you can read instead of two screens of coordinates.
const crypto = require('crypto');
const digest = (r) => crypto.createHash('sha1')
  .update(JSON.stringify(r.clusters)).digest('hex').slice(0, 12);

console.log('=== practices near each other end up together ===');
{
  reset();
  // Four in one office park, four in another eight miles away.
  const park = [at(0, 0), at(0.2, 0.1), at(0.1, 0.3), at(0.3, 0.2)];
  const far = [at(8, 0), at(8.2, 0.1), at(8.1, 0.3), at(8.3, 0.2)];
  const r = c.build([...park, ...far]);
  eq('two office parks make two clusters', r.clusters.length, 2);
  eq('four and four', sizesOf(r), '4,4');
  yes('the first park is one cluster', together(r, park[0].id, park[3].id));
  yes('the second is another', together(r, far[0].id, far[3].id));
  eq('and they are not the same one', clusterOf(r, park[0].id) === clusterOf(r, far[0].id), false);
}

console.log();
console.log('=== a dense corridor is split, not handed over whole ===');
{
  reset();
  // Twenty practices strung along two miles of one road. Geographically this
  // is one blob; operationally it is two days, and a cluster you cannot do in
  // a day is not a cluster.
  const strip = [];
  for (let i = 0; i < 20; i++) strip.push(at(0, i * 0.1));
  const r = c.build(strip, { max_sites: 12 });
  yes('more than one cluster comes back', r.clusters.length > 1);
  const biggest = Math.max(...r.clusters.map((x) => x.site_ids.length));
  yes('none of them is over the cap', biggest <= 12);
  eq('every practice is still placed somewhere',
    r.clusters.reduce((a, x) => a + x.site_ids.length, 0), 20);
  eq('and none is in two clusters at once',
    new Set(r.clusters.flatMap((x) => x.site_ids)).size, 20);
}

console.log();
console.log('=== a lone practice joins the group it would be driven with ===');
{
  reset();
  const park = [at(0, 0), at(0.2, 0.1), at(0.1, 0.3), at(0.3, 0.2)];
  const nearby = at(3, 0);     // three miles out: on the way
  const r = c.build([...park, nearby]);
  eq('it does not get a cluster of its own', r.clusters.length, 1);
  yes('it joins the park', together(r, park[0].id, nearby.id));
}
{
  reset();
  const park = [at(0, 0), at(0.2, 0.1), at(0.1, 0.3), at(0.3, 0.2)];
  const remote = at(30, 0, 'Versailles');  // thirty miles out: genuinely alone
  const r = c.build([...park, remote]);
  eq('a genuinely remote practice stands alone', r.clusters.length, 2);
  eq('as a cluster of one',
    r.clusters.find((x) => x.site_ids.includes(remote.id)).site_ids.length, 1);
}

console.log();
console.log('=== the same practices give the same clusters, every time ===');
{
  reset();
  const sites = [];
  for (let i = 0; i < 40; i++) {
    sites.push(at((i % 7) * 1.4, Math.floor(i / 7) * 2.2, `Town ${i % 5}`));
  }
  const a = c.build(sites);
  const shuffled = sites.slice().sort((x, y) => (x.id * 7919) % 101 - (y.id * 7919) % 101);
  const b = c.build(shuffled);
  eq('order of the input does not matter', digest(b), digest(a));
  const again = c.build(sites.slice().reverse());
  eq('nor does reversing it', digest(again), digest(a));
  // Guard against the digest passing because both sides came back empty.
  yes('and there were clusters to compare', a.clusters.length > 3);
}

console.log();
console.log('=== a cluster is named after somewhere you can point at ===');
{
  reset();
  const r = c.build([
    at(0, 0, 'Mason'), at(0.2, 0.1, 'Mason'), at(0.1, 0.3, 'Mason'),
    at(20, 0, 'Dayton'), at(20.2, 0.1, 'Dayton'), at(20.1, 0.3, 'Dayton'),
  ]);
  const names = r.clusters.map((x) => x.label).sort();
  eq('each is named for its town', names.join(','), 'Dayton,Mason');
}
{
  reset();
  // Two separate clusters in the same town get numbers, not the same name.
  const r = c.build([
    at(0, 0, 'Dayton'), at(0.2, 0.1, 'Dayton'), at(0.1, 0.3, 'Dayton'),
    at(20, 0, 'Dayton'), at(20.2, 0.1, 'Dayton'), at(20.1, 0.3, 'Dayton'),
  ]);
  const names = r.clusters.map((x) => x.label).sort();
  eq('two clusters in one town are numbered', names.join(','), 'Dayton 1,Dayton 2');
  eq('and no two clusters share a name',
    new Set(r.clusters.map((x) => x.label)).size, r.clusters.length);
}

console.log();
console.log('=== a practice nobody has placed is not guessed at ===');
{
  reset();
  const good = [at(0, 0), at(0.2, 0.1), at(0.1, 0.3)];
  const r = c.build([
    ...good,
    { id: 900, lat: null, lng: null, city: 'Nowhere' },
    { id: 901, lat: 0, lng: 0, city: 'Null Island' },
    { id: 902, lat: 'abc', lng: 'def', city: '' },
  ]);
  eq('the unplaceable come back as unplaced', r.unplaced.join(','), '900,901,902');
  eq('and are in no cluster',
    r.clusters.reduce((a, x) => a + x.site_ids.length, 0), 3);
}

console.log();
console.log('=== the circle drawn on the map holds the practices ===');
{
  reset();
  const sites = [at(0, 0), at(0.6, 0.4), at(-0.5, 0.3), at(0.2, -0.7)];
  const r = c.build(sites);
  const cl = r.clusters[0];
  for (const s of sites) {
    const d = c.miles({ lat: cl.lat, lng: cl.lng }, s);
    // the stored radius is rounded to 1/100 mile, so allow that much
    yes(`site ${s.id} is inside the circle`, d <= cl.radius_mi + 0.011);
  }
}

console.log();
console.log('=== how much of a cluster has been covered ===');
{
  eq('nothing visited is red', c.coverage([1, 2, 3], new Set()).state, 'red');
  eq('some visited is yellow', c.coverage([1, 2, 3], new Set([2])).state, 'yellow');
  eq('all visited is green', c.coverage([1, 2, 3], new Set([1, 2, 3])).state, 'green');
  eq('the count comes with it', c.coverage([1, 2, 3], new Set([1, 3])).done, 2);
  eq('out of the total', c.coverage([1, 2, 3], new Set([1, 3])).total, 3);
  // A visit to something outside the cluster must not colour it in.
  eq('a visit elsewhere does not count', c.coverage([1, 2], new Set([9])).state, 'red');
  eq('an empty cluster has no state', c.coverage([], new Set([1])).state, 'none');
  eq('and neither has a missing one', c.coverage(null, new Set([1])).state, 'none');
}

console.log();
console.log('=== nothing in, nothing out ===');
{
  const r = c.build([]);
  eq('no practices, no clusters', r.clusters.length, 0);
  eq('and nothing unplaced', r.unplaced.length, 0);
  const r2 = c.build(null);
  eq('nor from nothing at all', r2.clusters.length, 0);
}

// ---- the short handle a cluster carries ---------------------------------
//
// "Cincinnati 13" is the right thing on a map, where there is room and the
// town is the useful half. In a dropdown of forty-five it reads as a column
// of town names with numbers after them, and the number is the only thing
// telling two entries apart — reported as "random numbers next to cities
// with no way of knowing what the cluster represents".
{
  eq('one word takes its first two letters', c.townCode('Cincinnati'), 'Ci');
  eq('  second letter lowercase, so it reads as a word',
    c.townCode('Beavercreek'), 'Be');
  eq('several words take their initials', c.townCode('Blue Ash'), 'BA');
  eq('  including hyphenated ones', c.townCode('Wilkes-Barre'), 'WB');
  eq('  and stops at three', c.townCode('One Two Three Four'), 'OTT');
  eq('nothing at all still returns something', c.townCode(''), '?');
  eq('  and so does nonsense', c.townCode(null), '?');

  // A single cluster in its town carries no number, the same as its label,
  // because "Arcanum 1" where there is only one Arcanum is noise.
  const made = c.build([
    { id: 1, city: 'Arcanum', lat: 39.99, lng: -84.55 },
    { id: 2, city: 'Arcanum', lat: 39.991, lng: -84.551 },
  ], { radius_mi: 2.5, max_sites: 12, merge_mi: 5 });
  if (made.clusters.length === 1) {
    eq('one cluster in a town has a bare code', made.clusters[0].code, 'Ar');
    eq('  matching its label', made.clusters[0].label, 'Arcanum');
  } else {
    eq('one cluster in a town has a bare code', made.clusters.length, 1);
    eq('  matching its label', 'skipped', 'skipped');
  }
}

console.log();
console.log(`passed ${pass}   failed ${fail}`);
process.exit(fail ? 1 : 0);
