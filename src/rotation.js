// A rotation that comes round again.
//
// Setting up "eight weeks of routes" is not what a manager actually wants.
// What they want is "Sam has the north end every other Tuesday": something a
// rep can plan their own life around, and something that covers the territory
// rather than whichever corner of it happened to score well the week the
// button was pressed.
//
// A cycle is N weeks long. Each working day inside it is a slot, and a slot
// holds a person and a set of clusters. Week 1 Tuesday is Sam and the north
// clusters; three weeks later it is Sam and the north clusters again, for
// ever, with nothing to regenerate — which week a date falls in is arithmetic
// from the anchor Monday.
//
// What repeats is the geography. What does NOT repeat is the list of
// practices: those are picked fresh each time from whoever is actually due,
// so a tier A practice on a fortnightly cadence is still seen fortnightly and
// a tier C one is not dragged round every three weeks because its cluster came
// up. Fixing the practices as well as the geography would look tidier on a
// screen and would quietly override every cadence in the app.
//
// The date arithmetic is pure and exported on its own, because "which week of
// the rotation is the 9th of March" is the part that is easy to get subtly
// wrong and impossible to notice: it would simply hand somebody the wrong end
// of the county, on a day that otherwise looked completely normal.

const sched = require('./schedule');

const DAY_MS = 86400000;
const DOW_NAME = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

// pg hands a DATE column back as a JS Date, and String(aDate) is
// "Mon Nov 16 2026 …" — so splitting that on "-" gives nonsense and every
// date below becomes Invalid Date. An anchor read straight out of the cycles
// table arrives in exactly that shape, so normalise before touching it. The
// same guard is in stuck.js and attribution.js, for the same reason.
function asDay(v) {
  if (!v) return null;
  if (v instanceof Date) {
    return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  }
  const s = String(v);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}

/** Noon UTC on a YYYY-MM-DD, so nothing slides either side of midnight. */
function noon(day) {
  const d = asDay(day);
  if (!d) throw Object.assign(new Error(`"${day}" is not a date.`), { status: 400 });
  const [y, m, dd] = d.split('-').map(Number);
  return Date.UTC(y, m - 1, dd, 12);
}

/** ISO weekday: 1 = Monday … 7 = Sunday. */
function isoWeekday(day) {
  const n = new Date(noon(day)).getUTCDay();
  return n === 0 ? 7 : n;
}

/** The Monday of the week a date is in. */
function mondayOf(day) {
  const back = isoWeekday(day) - 1;
  return new Date(noon(day) - back * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Which week of the rotation a date falls in: 0-based, always in range.
 *
 * Reckoned between the two Mondays rather than between the raw dates, so that
 * every day of a given week gives the same answer — otherwise a cycle anchored
 * on a Monday would roll over mid-week and Thursday would belong to the next
 * week of the rotation from its own Tuesday.
 *
 * Dates before the anchor are handled too: a manager who sets a cycle up on
 * the 10th and then looks back at the 3rd should see the rotation running
 * backwards, not a negative week.
 */
function weekOf(date, anchor, weeks) {
  const n = Math.max(1, Number(weeks) || 1);
  const diff = Math.round((noon(mondayOf(date)) - noon(mondayOf(anchor))) / (7 * DAY_MS));
  return ((diff % n) + n) % n;
}

/**
 * The dates a cycle covers between two days, each with its week and weekday.
 *
 * @returns [{ date, week, weekday }]
 */
function datesIn(cycle, from, days = 21) {
  const out = [];
  for (let i = 0; i < days; i++) {
    const date = new Date(noon(from) + i * DAY_MS).toISOString().slice(0, 10);
    out.push({
      date,
      week: weekOf(date, cycle.anchor_date, cycle.weeks),
      weekday: isoWeekday(date),
      dow: DOW_NAME[new Date(noon(date)).getUTCDay()],
    });
  }
  return out;
}

/**
 * Deal clusters round the slots of a rotation, keeping each day tight.
 *
 * Hand-assigning 44 clusters to 15 slots is not a thing anybody will do twice,
 * so this proposes the rotation and the manager edits it. Each slot is grown
 * from a seed cluster by repeatedly taking the nearest cluster not yet spoken
 * for, until the slot holds about a day's worth of practices — so a day is a
 * patch of map rather than a scattering.
 *
 * Seeds are spread deliberately: the first slot seeds on the northernmost
 * cluster, and each later slot seeds on whichever unused cluster is FURTHEST
 * from everything already dealt out. Seeding each slot on the nearest
 * leftover instead produces one slot per neighbourhood and a last slot made of
 * every orphan in the territory.
 *
 * Pure: clusters in, slot assignments out.
 *
 * @param clusters [{ id, label, lat, lng, n_sites }]
 * @param slots    how many working days the rotation has
 * @param perDay   practices a day should hold
 */
function dealClusters(clusters, slots, perDay = 8) {
  const left = (clusters || [])
    .filter((c) => c && c.lat != null && c.lng != null)
    .map((c) => ({ ...c, n_sites: Number(c.n_sites) || 0 }))
    .sort((a, b) => b.lat - a.lat || a.lng - b.lng || a.id - b.id);
  const n = Math.max(1, Number(slots) || 1);
  const want = Math.max(1, Number(perDay) || 8);
  const out = Array.from({ length: n }, () => []);
  if (!left.length) return out;

  const taken = [];
  for (let i = 0; i < n && left.length; i++) {
    // Seed: the first slot starts at the top of the map; later slots start as
    // far as possible from everything already dealt, so the rotation spreads
    // over the territory instead of eating it neighbourhood by neighbourhood.
    let seedAt = 0;
    if (taken.length) {
      let furthest = -1;
      left.forEach((c, idx) => {
        const d = Math.min(...taken.map((t) => sched.apart(t, c)));
        if (d > furthest) { furthest = d; seedAt = idx; }
      });
    }
    const seed = left.splice(seedAt, 1)[0];
    out[i].push(seed);
    taken.push(seed);
    let held = seed.n_sites;

    // Grow outwards from the slot's own last cluster until the day is full.
    while (held < want && left.length) {
      const from = out[i][out[i].length - 1];
      let nearest = Infinity;
      let pick = -1;
      left.forEach((c, idx) => {
        const d = sched.apart(from, c);
        if (d < nearest) { nearest = d; pick = idx; }
      });
      if (pick < 0) break;
      // Stop before overshooting badly: a day of eight should not become a day
      // of nineteen because the next cluster along happens to be a big one.
      if (held + left[pick].n_sites > want * 1.5 && held >= want * 0.6) break;
      const next = left.splice(pick, 1)[0];
      out[i].push(next);
      taken.push(next);
      held += next.n_sites;
    }
  }

  // Anything left over joins the slot whose last cluster it is nearest to, so
  // no cluster is dropped out of the rotation entirely.
  for (const c of left) {
    let best = 0;
    let nearest = Infinity;
    out.forEach((list, i) => {
      if (!list.length) return;
      const d = sched.apart(list[list.length - 1], c);
      if (d < nearest) { nearest = d; best = i; }
    });
    out[best].push(c);
  }
  return out;
}

module.exports = { weekOf, isoWeekday, mondayOf, datesIn, dealClusters, asDay, DOW_NAME };
