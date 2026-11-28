// The route solver. Pure: no database, no clock, no server.
//
// The claim this file has to defend is a strong one — "the shortest order
// there is" — so most of these tests are not "did it return something
// sensible" but "is it the same answer as trying every possible order". Brute
// force is the oracle. It is only usable up to about eight stops, which is
// exactly the size of a real day, so the oracle covers the case that matters
// and the rest is checked by properties that must hold at any size.

const rp = require('../src/routeplan');
const scoring = require('../src/scoring');
const rules = require('../src/visitrules');

let pass = 0, fail = 0;
const ok = (l, extra = '') => (pass++, console.log(`ok    ${l.padEnd(58)} ${extra}`));
const bad = (l, extra = '') => (fail++, console.log(`FAIL  ${l.padEnd(58)} ${extra}`));
const yes = (l, cond, extra = '') => (cond ? ok(l, extra) : bad(l, extra));
const eq = (l, got, want) =>
  (String(got) === String(want) ? ok(l, got) : bad(l, `got ${got} want ${want}`));

const BASE = { lat: 39.3402, lng: -84.3998 };     // the pharmacy
const d = scoring.roadMiles;

// A repeatable scatter of practices around the pharmacy, roughly the spread of
// the real territory: forty miles north to south, fifty east to west.
function scatter(n, seed) {
  let s = seed;
  const r = () => (s = (s * 1103515245 + 12345) % 2147483648) / 2147483648;
  return Array.from({ length: n }, (_, i) => ({
    id: i + 1,
    name: `Practice ${i + 1}`,
    lat: BASE.lat + (r() - 0.5) * 0.6,
    lng: BASE.lng + (r() - 0.5) * 0.8,
  }));
}

// Every possible order, which is the only way to be sure.
function brute(start, stops, finish) {
  let best = Infinity, order = null;
  const walk = (left, sofar) => {
    if (!left.length) {
      const c = rp.tourCost(start, sofar, d, finish);
      if (c < best) { best = c; order = sofar.slice(); }
      return;
    }
    for (let i = 0; i < left.length; i++) {
      walk(left.slice(0, i).concat(left.slice(i + 1)), sofar.concat([left[i]]));
    }
  };
  walk(stops, []);
  return { cost: best, order };
}

const cost = (seq, start = BASE, finish) => rp.tourCost(start, seq, d, finish);

console.log('=== the shortest order, proved against every other order ===');
{
  // Eight stops is a day. 8! is 40,320 orders, so this is exhaustive.
  let matched = 0, tried = 0, nnLoss = 0;
  for (let seed = 1; seed <= 30; seed++) {
    const stops = scatter(8, seed * 7919);
    const truth = brute(BASE, stops);
    const mine = cost(rp.shortest(BASE, stops, d));
    const greedy = cost(rp.greedyFrom(BASE, stops, d, null));
    if (Math.abs(mine - truth.cost) < 1e-9) matched += 1;
    nnLoss += (greedy - truth.cost) / truth.cost;
    tried += 1;
  }
  eq('thirty eight-stop days, all solved exactly', matched, tried);
  yes('and the old nearest-neighbour was measurably worse',
    nnLoss / tried > 0.02, `${(100 * nnLoss / tried).toFixed(1)}% longer on average`);
}

console.log('\n=== a day the rep is already out driving ===');
{
  // Half the day is done. What is left starts from wherever they are and still
  // finishes at the pharmacy — a path, not a loop. Optimising it as a loop
  // back to where they are standing is a different problem with a different
  // answer, and it quietly added miles.
  let matched = 0, tried = 0;
  for (let seed = 1; seed <= 30; seed++) {
    const stops = scatter(7, seed * 104729);
    const standing = { lat: BASE.lat + 0.25, lng: BASE.lng - 0.3 };
    const truth = brute(standing, stops, BASE);
    const mine = cost(rp.shortest(standing, stops, d, { end: BASE }), standing, BASE);
    if (Math.abs(mine - truth.cost) < 1e-9) matched += 1;
    tried += 1;
  }
  eq('thirty part-driven days, all solved exactly', matched, tried);

  // Solving the remainder as a loop back to where the rep is standing is the
  // bug this was: the order it produces is fine for that journey and wrong
  // for the real one, which ends at the pharmacy. Over many layouts it must
  // never beat solving the real journey, and it has to lose sometimes, or the
  // distinction would not be worth drawing.
  let never = 0, lost = 0, mostly = 0;
  for (let seed = 1; seed <= 30; seed++) {
    const stops = scatter(7, seed * 31337);
    const standing = { lat: BASE.lat + 0.26, lng: BASE.lng - 0.31 };
    const asLoop = rp.shortest(standing, stops, d);
    const asPath = rp.shortest(standing, stops, d, { end: BASE });
    const loopCost = cost(asLoop, standing, BASE);
    const pathCost = cost(asPath, standing, BASE);
    if (pathCost <= loopCost + 1e-9) never += 1;
    if (pathCost < loopCost - 1e-9) { lost += 1; mostly += (loopCost - pathCost); }
  }
  eq('solving the real journey is never worse than looping back', never, 30);
  yes('and on most days it is shorter', lost >= 15,
    `shorter on ${lost} of 30, by ${(mostly / Math.max(1, lost)).toFixed(1)} mi on average`);
}

console.log('\n=== bigger days, where exact is not an option ===');
{
  for (const n of [12, 14, 16, 20]) {
    const stops = scatter(n, n * 65537);
    const t0 = Date.now();
    const mine = cost(rp.shortest(BASE, stops, d));
    const ms = Date.now() - t0;
    const greedy = cost(rp.greedyFrom(BASE, stops, d, null));
    yes(`${n} stops: shorter than nearest-neighbour`, mine < greedy,
      `${mine.toFixed(1)} vs ${greedy.toFixed(1)} mi`);
    yes(`${n} stops: fast enough to sit in a request`, ms < 400, `${ms}ms`);
  }
}

console.log('\n=== it never makes a route worse ===');
{
  // The property that has to hold at every size, including the ones brute
  // force cannot reach: whatever order goes in, what comes out is no longer.
  let worse = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const n = 5 + (seed % 14);
    const stops = scatter(n, seed * 2654435761);
    const before = cost(stops);
    const after = cost(rp.shortest(BASE, stops, d, { seed: stops }));
    if (after > before + 1e-9) worse += 1;
  }
  eq('forty routes of five to eighteen stops, none came back longer', worse, 0);

  // Running it twice must not keep rewriting the route. Days often have two
  // shortest orders of exactly the same length, and swapping between them
  // buys nothing and buzzes the rep's phone.
  let unstable = 0;
  for (let seed = 1; seed <= 20; seed++) {
    const stops = scatter(9, seed * 7121);
    const once = rp.shortest(BASE, stops, d);
    const twice = rp.shortest(BASE, once, d);
    if (Math.abs(cost(once) - cost(twice)) > 1e-9) unstable += 1;
  }
  eq('and solving an already-solved day changes nothing', unstable, 0);
}

console.log('\n=== appointments are fixed points, not suggestions ===');
{
  // A ten o'clock booking on the far side of the county. The shortest loop
  // through the day would reach it in the afternoon; that route is worthless.
  const hhmm = (m) => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
  const stops = scatter(7, 90210).map((s, i) => ({ ...s, score: 10 - i }));
  const far = { id: 99, name: 'Booked practice', score: 1, lat: BASE.lat + 0.28, lng: BASE.lng - 0.36 };
  const day = stops.concat([far]);

  // Rather than guess a time that makes the point, take the time the shortest
  // possible order would have the rep arrive and book it for half an hour
  // before that. Now the shortest order definitely misses it, and the only
  // way to keep the appointment is to drive further — which is the entire
  // reason this code exists.
  const unconstrained = rp.shortest(BASE, day, d);
  const wouldArrive = rules.arrivalTimes(BASE, unconstrained)[
    unconstrained.findIndex((s) => s.id === 99)];
  // Not earlier than the rep could possibly get there — driving straight out
  // of the pharmacy to its door. A time before that is one nobody could keep,
  // and the right behaviour then is to leave stops off, which is a different
  // test from this one.
  const earliest = rules.arrivalTimes(BASE, [far])[0];
  const due = Math.max(earliest, wouldArrive - 30);
  const appt = { date: '2026-11-10', time: hhmm(due) };
  const apptOf = (s) => (s.id === 99 ? appt : null);

  const ordered = rules.orderAround(BASE, day, apptOf);
  eq('every stop is still on the route', ordered.length, day.length);
  const at = rules.arrivalTimes(BASE, ordered);
  const i = ordered.findIndex((s) => s.id === 99);
  yes('the shortest possible order would have missed the booking',
    wouldArrive > due, `would arrive ${hhmm(wouldArrive)} for a ${appt.time}`);
  yes('so the route is reordered until it does not', at[i] <= due,
    `arrives ${hhmm(at[i])}`);
  yes('and every other stop is still on it', ordered.length === day.length);
  yes('keeping the appointment costs miles, as it should',
    cost(ordered) >= cost(unconstrained) - 1e-9,
    `${cost(ordered).toFixed(1)} vs ${cost(unconstrained).toFixed(1)} mi`);
}

console.log('\n=== a booking nobody could keep ===');
{
  // Somebody agreed to be at a practice an hour away at 8:45, fifteen minutes
  // after the rep leaves the pharmacy. The honest answer is a short day that
  // works, not a full one that misses the only certain stop on it.
  const stops = scatter(5, 777).map((s, i) => ({ ...s, score: 5 - i }));
  const far = { id: 99, name: 'Impossible', score: 1, lat: BASE.lat + 0.3, lng: BASE.lng - 0.38 };
  const day = stops.concat([far]);
  const ordered = rules.orderAround(BASE, day, (s) =>
    (s.id === 99 ? { date: '2026-11-10', time: '08:45' } : null));
  eq('the booking is still on the route', ordered.filter((s) => s.id === 99).length, 1);
  yes('and nothing is put in front of it', ordered[0].id === 99);
  yes('the rest of the day is dropped rather than made late',
    ordered.length < day.length, `${ordered.length} of ${day.length} stops kept`);
}

console.log('\n=== two bookings, hours apart ===');
{
  const stops = scatter(6, 5150).map((s, i) => ({ ...s, score: 6 - i }));
  const nine = { id: 101, name: 'Nine', score: 1, lat: BASE.lat + 0.08, lng: BASE.lng + 0.05 };
  const two = { id: 102, name: 'Two', score: 1, lat: BASE.lat - 0.2, lng: BASE.lng - 0.25 };
  const day = stops.concat([nine, two]);
  const times = new Map([[101, { date: '2026-11-10', time: '09:30' }],
    [102, { date: '2026-11-10', time: '14:00' }]]);
  const ordered = rules.orderAround(BASE, day, (s) => times.get(s.id) || null);
  const at = rules.arrivalTimes(BASE, ordered);
  const iNine = ordered.findIndex((s) => s.id === 101);
  const iTwo = ordered.findIndex((s) => s.id === 102);
  yes('the earlier one comes first', iNine < iTwo, `${iNine} then ${iTwo}`);
  yes('both are reached in time', at[iNine] <= 9 * 60 + 30 && at[iTwo] <= 14 * 60,
    `${at[iNine]} and ${at[iTwo]} minutes past midnight`);
}

console.log('\n=== the awkward shapes ===');
{
  eq('no stops at all', rp.shortest(BASE, [], d).length, 0);
  eq('one stop', rp.shortest(BASE, scatter(1, 5), d).length, 1);
  eq('two stops', rp.shortest(BASE, scatter(2, 5), d).length, 2);
  yes('no base to work from, so the order is left alone',
    rp.shortest(null, scatter(4, 5), d).length === 4);

  // A practice with no coordinates is a real stop with an address on it. It
  // cannot be placed by distance, so it goes on the end rather than vanishing.
  const mixed = scatter(4, 11).concat([{ id: 77, name: 'No coordinates', lat: null, lng: null }]);
  const out = scoring.orderRoute(BASE, mixed);
  eq('a practice with no coordinates is still on the route', out.length, 5);
  eq('  and it is last', out[out.length - 1].id, 77);

  // Two practices in the same medical park.
  const twins = [
    { id: 1, lat: BASE.lat + 0.2, lng: BASE.lng + 0.2 },
    { id: 2, lat: BASE.lat + 0.2, lng: BASE.lng + 0.2 },
    { id: 3, lat: BASE.lat - 0.2, lng: BASE.lng - 0.2 },
  ];
  const t = rp.shortest(BASE, twins, d);
  yes('two practices at the same address are visited together',
    Math.abs(t.findIndex((s) => s.id === 1) - t.findIndex((s) => s.id === 2)) === 1);
}

console.log('\n────────────────────────────────');
console.log(`passed ${pass}   failed ${fail}`);
process.exit(fail ? 1 : 0);
