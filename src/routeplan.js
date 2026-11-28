// Putting a day's stops in the order that costs the least driving.
//
// This used to be nearest-neighbour: stand at the pharmacy, drive to the
// closest practice, then the closest one to that, and so on. It is the obvious
// way to do it and it is reliably bad — it takes the cheap hops early and
// leaves one practice stranded on the far side of the county, so the last leg
// of the day pays for all the greed in the first. Measured against the proven
// shortest order over forty eight-stop days across this territory, it came out
// 7% longer on average; on a sixteen-stop day, 14%. That is petrol and the
// better part of an afternoon over a month.
//
// What replaces it:
//
//   Up to 11 stops   the exact answer, by Held–Karp. Not "good": there is no
//                    shorter order, and the function will not return one.
//                    Eleven stops is 2^11 × 11 × 11 — about a quarter of a
//                    million steps, a couple of milliseconds.
//   More than that   nearest-neighbour from every possible first stop, then
//                    2-opt and Or-opt run to exhaustion on the best of them.
//                    That combination lands within a couple of per cent of
//                    optimal and usually on it; the exact method is not an
//                    option up here, because 20 stops is 2^20 × 20 × 20.
//
// Appointments are the complication. A ten o'clock booking is a fixed point in
// time, and the shortest loop through the day is worthless if it reaches that
// practice at half past two. So when the day has appointments in it, every
// candidate order is put through a feasibility test before it is allowed to
// win, and an order that would make the rep late is simply never considered —
// see orderAround in visitrules.js, which supplies that test.
//
// Pure: no database, no clock, no settings. Distances come in as a function so
// this file never has to know what a mile is.

// How many stops we are willing to solve exactly. 11 is where the exact method
// still finishes in single-digit milliseconds; a route of 12 or more falls to
// local search, which on those sizes is almost always the same answer anyway.
const EXACT_MAX = 11;

// A cap so a pathological case cannot spin. Never reached in practice — the
// improvement loop on twenty stops settles in a handful of passes.
const MAX_PASSES = 60;

/**
 * The length of the drive: start → every stop in order → end.
 *
 * end defaults to start, which is the ordinary case — out of the pharmacy in
 * the morning and back to it at night. They differ when a day is already
 * half-driven and the rest of it is being reordered: the rep sets off from
 * wherever they are now and still finishes at the pharmacy. Optimising that as
 * a loop back to where they are standing is a different problem with a
 * different answer, and it was quietly adding miles.
 */
// Where a day finishes.
//
// `end` unset means back where it started — the pharmacy, which is how this
// was written, because a rep used to drive back at the end of the day.
// `end: OPEN` means the day finishes at its last stop and there is no closing
// leg at all: the rep goes home from wherever they end up, and whatever that
// drive costs is not the route's and not the app's business.
//
// The difference is not cosmetic. An open path is a different problem from a
// loop and has a different answer: a loop wants the stops arranged around the
// pharmacy, an open path wants them strung outward. Dropping the return leg
// from a loop's mileage after the fact gives the right number for the wrong
// order, which is the one mistake worth avoiding here.
const OPEN = Symbol('open-ended day');

function finishOf(start, end) {
  if (end === OPEN) return null;
  return end || start;
}

function tourCost(start, seq, dist, end) {
  const finish = finishOf(start, end);
  if (!seq.length) return finish ? dist(start, finish) : 0;
  let total = dist(start, seq[0]);
  for (let i = 1; i < seq.length; i++) total += dist(seq[i - 1], seq[i]);
  return finish ? total + dist(seq[seq.length - 1], finish) : total;
}

/**
 * The shortest possible order, by dynamic programming over subsets.
 *
 * dp[mask][i] is the cheapest way to leave the pharmacy, call at exactly the
 * practices in mask, and be standing at i. Build it up one practice at a time
 * and the last row holds every complete day; add the drive home and take the
 * cheapest. Exhaustive, so what comes back is the shortest order that exists.
 */
function exact(base, stops, dist, end) {
  const finish = finishOf(base, end);
  const n = stops.length;
  const full = (1 << n) - 1;
  const d = [];                                  // d[i][j] between stops
  const out = [];                                // base → i
  const home = [];                               // i → wherever the day ends
  for (let i = 0; i < n; i++) {
    d.push(new Array(n).fill(0));
    out.push(dist(base, stops[i]));
    // Nothing to pay for finishing anywhere in particular, on an open day.
    home.push(finish ? dist(stops[i], finish) : 0);
  }
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) d[i][j] = i === j ? 0 : dist(stops[i], stops[j]);
  }

  const size = (full + 1) * n;
  const cost = new Float64Array(size).fill(Infinity);
  const from = new Int8Array(size).fill(-1);
  for (let i = 0; i < n; i++) cost[(1 << i) * n + i] = out[i];

  for (let mask = 1; mask <= full; mask++) {
    for (let i = 0; i < n; i++) {
      if (!(mask & (1 << i))) continue;
      const here = cost[mask * n + i];
      if (here === Infinity) continue;
      for (let j = 0; j < n; j++) {
        if (mask & (1 << j)) continue;
        const next = mask | (1 << j);
        const c = here + d[i][j];
        if (c < cost[next * n + j]) { cost[next * n + j] = c; from[next * n + j] = i; }
      }
    }
  }

  let best = Infinity, last = 0;
  for (let i = 0; i < n; i++) {
    const c = cost[full * n + i] + home[i];
    if (c < best) { best = c; last = i; }
  }

  const order = [];
  let mask = full, i = last;
  while (i >= 0) {
    order.push(stops[i]);
    const prev = from[mask * n + i];
    mask &= ~(1 << i);
    i = prev;
  }
  return order.reverse();
}

/** Nearest-neighbour from a given first stop. */
function greedyFrom(base, stops, dist, firstIndex) {
  const left = stops.slice();
  const out = [];
  let cur = base;
  if (firstIndex != null) {
    out.push(left[firstIndex]);
    cur = left[firstIndex];
    left.splice(firstIndex, 1);
  }
  while (left.length) {
    let bi = 0, bd = Infinity;
    for (let i = 0; i < left.length; i++) {
      const c = dist(cur, left[i]);
      if (c < bd) { bd = c; bi = i; }
    }
    out.push(left[bi]);
    cur = left[bi];
    left.splice(bi, 1);
  }
  return out;
}

/**
 * 2-opt and Or-opt, alternated until neither can find anything.
 *
 * 2-opt reverses a run of stops. It is the move that undoes the one mistake
 * nearest-neighbour always makes: a route that crosses itself can always be
 * shortened by reversing the span between the crossing legs.
 *
 * Or-opt lifts a run of one, two or three stops out and drops it somewhere
 * else, forwards or backwards. That is the move 2-opt cannot make, and it is
 * what rescues the single practice stranded out of the way.
 *
 * `allowed` vetoes an order outright — that is where appointment times are
 * enforced. A move that produces an order the caller will not allow is treated
 * as if it did not shorten anything.
 */
function improve(base, seq, dist, allowed, end) {
  let best = seq.slice();
  let bestCost = tourCost(base, best, dist, end);
  const ok = (cand) => !allowed || allowed(cand);

  for (let pass = 0; pass < MAX_PASSES; pass++) {
    let moved = false;

    // 2-opt: reverse best[i..j]
    for (let i = 0; i < best.length - 1 && !moved; i++) {
      for (let j = i + 1; j < best.length; j++) {
        const cand = best.slice(0, i)
          .concat(best.slice(i, j + 1).reverse(), best.slice(j + 1));
        const c = tourCost(base, cand, dist, end);
        if (c < bestCost - 1e-9 && ok(cand)) {
          best = cand; bestCost = c; moved = true; break;
        }
      }
    }

    // Or-opt: move a run of 1–3 stops elsewhere, either way round
    for (let len = 1; len <= 3 && !moved; len++) {
      for (let i = 0; i + len <= best.length && !moved; i++) {
        const run = best.slice(i, i + len);
        const rest = best.slice(0, i).concat(best.slice(i + len));
        for (let j = 0; j <= rest.length && !moved; j++) {
          if (j === i) continue;                         // back where it was
          for (const piece of [run, run.slice().reverse()]) {
            const cand = rest.slice(0, j).concat(piece, rest.slice(j));
            const c = tourCost(base, cand, dist, end);
            if (c < bestCost - 1e-9 && ok(cand)) {
              best = cand; bestCost = c; moved = true; break;
            }
          }
        }
      }
    }

    if (!moved) break;
  }
  return best;
}

/**
 * Choosing between orders that are exactly the same length.
 *
 * A round trip and the same round trip driven backwards cost identical miles,
 * and a day often has several other ties besides. The solver is free to return
 * any of them, which means it can hand back a day that opens with the practice
 * furthest from the pharmacy and works back — the same drive, and the wrong
 * shape. It reads as a mistake, it puts the longest leg first thing in the
 * morning, and it makes the order unstable: the same day solved twice can come
 * back two different ways.
 *
 * So ties are broken by how far each stop is from the pharmacy, compared in
 * order: the day that starts nearest home wins, and if two start the same
 * distance away the next stop decides. That is the "work outward and come
 * back" shape people expect, it costs nothing in miles, and it is the same
 * answer every time.
 */
function distanceKey(base, seq, dist) {
  return seq.map((s) => dist(base, s));
}

function keyBeats(a, b) {
  for (let i = 0; i < a.length && i < b.length; i++) {
    if (a[i] < b[i] - 1e-9) return true;
    if (a[i] > b[i] + 1e-9) return false;
  }
  return false;
}

/**
 * Walk the same moves the improvement pass uses, but only accept the ones
 * that change nothing about the length and improve the shape.
 */
function settle(base, seq, dist, allowed, end) {
  let best = seq.slice();
  const cost = tourCost(base, best, dist, end);
  let key = distanceKey(base, best, dist);
  const ok = (cand) => !allowed || allowed(cand);
  const tryCand = (cand) => {
    if (Math.abs(tourCost(base, cand, dist, end) - cost) > 1e-9) return false;
    const k = distanceKey(base, cand, dist);
    if (!keyBeats(k, key) || !ok(cand)) return false;
    best = cand; key = k;
    return true;
  };

  for (let pass = 0; pass < MAX_PASSES; pass++) {
    let moved = false;
    const whole = best.slice().reverse();
    if (tryCand(whole)) moved = true;
    for (let i = 0; i < best.length - 1 && !moved; i++) {
      for (let j = i + 1; j < best.length && !moved; j++) {
        moved = tryCand(best.slice(0, i)
          .concat(best.slice(i, j + 1).reverse(), best.slice(j + 1)));
      }
    }
    for (let len = 1; len <= 3 && !moved; len++) {
      for (let i = 0; i + len <= best.length && !moved; i++) {
        const run = best.slice(i, i + len);
        const rest = best.slice(0, i).concat(best.slice(i + len));
        for (let j = 0; j <= rest.length && !moved; j++) {
          if (j === i) continue;
          moved = tryCand(rest.slice(0, j).concat(run, rest.slice(j)));
        }
      }
    }
    if (!moved) break;
  }
  return best;
}

/**
 * The shortest order for a day.
 *
 * base    – {lat,lng} the rep sets off from
 * stops   – the practices, each with lat and lng
 * dist    – (a, b) => cost of driving a to b
 * options – seed:    an order to start from and never do worse than, which is
 *                    how a day with appointments keeps the arrangement that
 *                    was already known to work
 *           allowed: (order) => boolean, vetoing orders outright
 *           exactOk: false to skip the exact method even on a short day,
 *                    which the caller does when `allowed` is in play, since
 *                    the exact method optimises cost alone and would hand
 *                    back the shortest order rather than a workable one
 *           end:     where the day finishes, when that is not where it
 *                    started — reordering what is left of a day the rep is
 *                    already out driving
 */
function shortest(base, stops, dist, options = {}) {
  const {
    seed = null, allowed = null, exactOk = true, end = null,
  } = options;
  if (!base || stops.length < 2) return stops.slice();

  const ok = (cand) => !allowed || allowed(cand);
  const candidates = [];

  if (exactOk && !allowed && stops.length <= EXACT_MAX) {
    // Nothing can beat this on miles, so the only question left is which of
    // the orders that tie on miles to hand back.
    return settle(base, exact(base, stops, dist, end), dist, allowed, end);
  }

  if (seed && seed.length === stops.length) candidates.push(seed);
  // Nearest-neighbour from every possible opening move. One greedy run can be
  // unlucky in its first choice and never recover; the best of n of them
  // rarely is, and n is at most twenty.
  for (let i = 0; i < stops.length; i++) candidates.push(greedyFrom(base, stops, dist, i));

  const viable = candidates
    .filter(ok)
    .map((cand) => ({ cand, cost: tourCost(base, cand, dist, end) }))
    .sort((a, b) => a.cost - b.cost);

  // Every greedy order broke a rule the caller set. Fall back to the seed,
  // which the caller built to be workable, rather than returning something
  // that is short and misses an appointment.
  if (!viable.length) return seed ? seed.slice() : stops.slice();

  // Improve the best few, not only the best one.
  //
  // 2-opt and Or-opt both stop at the first order neither can shorten, and
  // which one that is depends entirely on where they started. The cheapest
  // starting order is not reliably the one that improves furthest — it can sit
  // in a dip the moves cannot climb out of while the second-cheapest runs on
  // past it. Three starts cost three times nothing on a twenty-stop day and
  // close most of that gap.
  const STARTS = 3;
  let best = null, bestCost = Infinity;
  for (const { cand } of viable.slice(0, STARTS)) {
    const done = improve(base, cand, dist, allowed, end);
    const c = tourCost(base, done, dist, end);
    if (c < bestCost) { bestCost = c; best = done; }
  }

  return settle(base, best, dist, allowed, end);
}

module.exports = {
  OPEN,
  shortest, improve, settle, exact, tourCost, greedyFrom, EXACT_MAX,
};
