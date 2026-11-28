// Territory zones.
//
// A zone is a day's worth of driving. Pure geographic clustering does not work
// here: dense urban ZIPs put dozens of sites on one centroid, so k-means hands
// back one enormous zone and several tiny ones. So the map is cut into
// macro-regions first, then each region is swept north-to-south and whole ZIPs
// are packed into zones until each holds roughly a day's stops. ZIPs are never
// split across zones, so a zone is always a contiguous patch of map.
//
// The macro-region is the county.
//
// It used to be a k-means cluster of ZIP centroids, which produced zones that
// were geographically sensible and conversationally useless: the boundary was
// wherever the maths put it, it moved every time the list was re-imported, and
// nobody in the office could say where one zone stopped and the next started.
// A county is a line everybody already knows, it is on the referral form, it
// is how the practices describe themselves, and it does not move when the
// spreadsheet changes. A county too big for one day is split by town where the
// towns differ, and by bearing from the middle of the county where they do not
// — which in Hamilton County is almost everywhere, because nearly every ZIP
// there has "Cincinnati" on it.
//
// A ZIP the table does not cover — a list from outside the tri-state — falls
// back to the k-means regions, so nothing breaks; it just loses the county
// names.

const TARGET_SITES_PER_ZONE = 20;

// Two tables, for Ohio, Kentucky and Indiana: ZIP -> "ST|County", and town ->
// county for the towns a straddling ZIP needs correcting against. Built from
// two public datasets cross-checked against each other; see
// docs/design/CHANGES.md. There is no county column in the source spreadsheet,
// and this has to work with no network, so a bundled table it is.
let TABLE = { zip: {}, town: {} };
try {
  /* eslint-disable-next-line global-require */
  TABLE = require('../data/zip-county.json');
} catch { TABLE = { zip: {}, town: {} }; }
const BY_ZIP = TABLE.zip || {};
const BY_TOWN = TABLE.town || {};

/**
 * Which county a practice is in.
 *
 * The ZIP decides it, except where the address names a town that sits in a
 * different county. A ZIP can straddle a county line — 45431 covers part of
 * Riverside in Montgomery and part of Beavercreek in Greene — and when it
 * does, the town on the envelope is the better evidence: a practice whose
 * address says Beavercreek is in Greene County whatever the ZIP table says
 * about the ZIP as a whole. Only towns with more than one ZIP and a clear
 * majority county are in that second table, so a town name can correct a
 * straddling ZIP but cannot invent a county of its own.
 *
 * @param zip  "45431"
 * @param town the city on the practice's address, if there is one
 * @returns "Greene", or null when the table does not cover the ZIP
 */
function countyOf(zip, town) {
  const v = BY_ZIP[String(zip || '').trim()];
  if (!v) return null;
  const i = v.indexOf('|');
  const state = i < 0 ? '' : v.slice(0, i);
  const fromZip = i < 0 ? v : v.slice(i + 1);
  const t = String(town || '').trim();
  if (t && state) {
    const fromTown = BY_TOWN[`${state}|${t}`];
    if (fromTown) return fromTown;
  }
  return fromZip;
}

function kmeans(points, k, { iterations = 150, seed = 7 } = {}) {
  if (points.length <= k) return points.slice();
  // deterministic LCG so the same list always yields the same zones
  let state = seed;
  const rand = () => ((state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

  const centroids = [];
  const used = new Set();
  while (centroids.length < k) {
    const i = Math.floor(rand() * points.length);
    if (!used.has(i)) { used.add(i); centroids.push([...points[i]]); }
  }

  const nearest = (p) => {
    let best = 0, bestD = Infinity;
    for (let i = 0; i < centroids.length; i++) {
      const d = (p[0] - centroids[i][0]) ** 2 + (p[1] - centroids[i][1]) ** 2;
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  };

  for (let it = 0; it < iterations; it++) {
    const buckets = Array.from({ length: k }, () => []);
    for (const p of points) buckets[nearest(p)].push(p);
    let moved = false;
    for (let i = 0; i < k; i++) {
      if (!buckets[i].length) continue;
      const lat = buckets[i].reduce((a, p) => a + p[0], 0) / buckets[i].length;
      const lng = buckets[i].reduce((a, p) => a + p[1], 0) / buckets[i].length;
      if (lat !== centroids[i][0] || lng !== centroids[i][1]) moved = true;
      centroids[i] = [lat, lng];
    }
    if (!moved) break;
  }
  return centroids;
}

/**
 * @param {Map<string,{lat:number,lng:number,count:number,city:string}>} zipInfo
 * @returns {Map<string,string>} zip -> zone name
 */
function assignZones(zipInfo, { macroRegions = 6, target = TARGET_SITES_PER_ZONE } = {}) {
  const zips = [...zipInfo.keys()].sort();
  if (!zips.length) return new Map();

  const pts = zips.map((z) => [zipInfo.get(z).lat, zipInfo.get(z).lng]);

  // The county is the macro-region where the table knows it. Where it does not
  // — a ZIP outside the states the table covers — the k-means clusters stand
  // in, so a list from anywhere still gets workable zones.
  const macroOf = new Map();
  const countyOfZip = new Map();
  const uncovered = [];
  for (const z of zips) {
    const county = countyOf(z, zipInfo.get(z).city);
    if (county) { countyOfZip.set(z, county); macroOf.set(z, `county:${county}`); }
    else uncovered.push(z);
  }

  let centroids = [];
  if (uncovered.length) {
    const upts = uncovered.map((z) => [zipInfo.get(z).lat, zipInfo.get(z).lng]);
    const k = Math.max(1, Math.min(macroRegions, uncovered.length));
    centroids = kmeans(upts, k);
    uncovered.forEach((z, i) => {
      let best = 0, bestD = Infinity;
      for (let c = 0; c < centroids.length; c++) {
        const d = (upts[i][0] - centroids[c][0]) ** 2 + (upts[i][1] - centroids[c][1]) ** 2;
        if (d < bestD) { bestD = d; best = c; }
      }
      macroOf.set(z, `cluster:${best}`);
    });
  }

  // Regions ordered north-to-south so zone names read predictably. A region's
  // position is the average of its own ZIPs, which works for a county and a
  // cluster alike.
  const midLat = new Map();
  const midLng = new Map();
  for (const r of new Set(macroOf.values())) {
    const own = zips.filter((z) => macroOf.get(z) === r);
    midLat.set(r, own.reduce((a, z) => a + zipInfo.get(z).lat, 0) / own.length);
    midLng.set(r, own.reduce((a, z) => a + zipInfo.get(z).lng, 0) / own.length);
  }
  const regions = [...new Set(macroOf.values())]
    .sort((a, b) => midLat.get(b) - midLat.get(a) || midLng.get(a) - midLng.get(b));

  const groups = [];
  const countyOfGroup = new Map();
  for (const region of regions) {
    const inRegion = zips.filter((z) => macroOf.get(z) === region);
    // sweep: latitude bands north-to-south, west-to-east inside a band
    inRegion.sort((a, b) => {
      const A = zipInfo.get(a), B = zipInfo.get(b);
      const bandA = Math.round(A.lat * 100), bandB = Math.round(B.lat * 100);
      return bandB - bandA || A.lng - B.lng;
    });
    const take = (bucket) => {
      groups.push(bucket);
      const county = countyOfZip.get(bucket[0]);
      if (county) countyOfGroup.set(bucket, county);
    };

    // How many zones this region needs, decided before the packing starts.
    //
    // Filling buckets to the target and starting a new one when the next ZIP
    // would overflow leaves a remainder: a county of twenty-four practices
    // came out as a zone of twenty and a zone of four, and a four-stop zone is
    // not a day's work, it is a zone a manager has to remember to tack onto
    // another one. So the region is divided into roughly equal zones instead —
    // twenty-four becomes one zone of twenty-four, forty-six becomes two of
    // twenty-three. The target is what a day's worth looks like, not a cap.
    const total = inRegion.reduce((a, z) => a + (zipInfo.get(z).count || 0), 0);
    const k = Math.max(1, Math.round(total / target));
    const per = total / k;

    let bucket = [], cum = 0, cut = 1;
    for (const z of inRegion) {
      const n = zipInfo.get(z).count || 0;
      const edge = cut * per;
      // Close the bucket when stopping short of the boundary lands closer to
      // it than going past.
      if (bucket.length && cut < k && Math.abs(cum + n - edge) > Math.abs(cum - edge)) {
        take(bucket); bucket = []; cut += 1;
      }
      bucket.push(z); cum += n;
    }
    if (bucket.length) take(bucket);
  }

  const avgLat = (g) => g.reduce((a, z) => a + zipInfo.get(z).lat, 0) / g.length;
  groups.sort((a, b) => avgLat(b) - avgLat(a));

  // How many zones each county ended up needing. A county that fits in one is
  // named for the county and nothing else: "Butler Co" is the whole answer and
  // a rep knows exactly where that is.
  const zonesInCounty = new Map();
  for (const g of groups) {
    const c = countyOfGroup.get(g);
    if (c) zonesInCounty.set(c, (zonesInCounty.get(c) || 0) + 1);
  }

  // A county too big for one day needs more than one zone — twenty practices
  // is about a day's driving and Hamilton County has ninety-odd. The question
  // is what to call the second and third.
  //
  // Numbering them was the first answer and it is a bad one: "Hamilton Co 2"
  // tells a rep nothing about where they are going, and a manager picking a
  // zone for the day cannot tell it from "Hamilton Co 3". So a split county is
  // named for the town the zone is actually in — "Hamilton Co — Blue Ash" —
  // and only falls back to a compass bearing from the first zone of that
  // county when the ZIPs genuinely carry no town name.
  //
  // "Hamilton Co", not "Hamilton": Hamilton is also a city in Butler County,
  // twenty miles up the road, and a zone a rep can read two ways is worse than
  // no zone at all.
  const avgLng = (g) => g.reduce((a, z) => a + zipInfo.get(z).lng, 0) / g.length;
  const bearing = (g, from) => {
    const dLat = avgLat(g) - avgLat(from);
    const dLng = avgLng(g) - avgLng(from);
    return (Math.abs(dLat) > Math.abs(dLng))
      ? (dLat > 0 ? 'north' : 'south')
      : (dLng > 0 ? 'east' : 'west');
  };

  // The towns inside a group, biggest share first.
  const townsIn = (g) => {
    const counts = new Map();
    for (const z of g) {
      const city = zipInfo.get(z).city || 'Zone';
      counts.set(city, (counts.get(city) || 0) + (zipInfo.get(z).count || 1));
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c);
  };

  // Eight points, so six zones in one county can each have their own. "north"
  // alone would collide the moment a county needs more than four.
  const compass = (g, from) => {
    const dLat = avgLat(g) - avgLat(from);
    const dLng = avgLng(g) - avgLng(from);
    const ns = Math.abs(dLat) < 0.02 ? '' : (dLat > 0 ? 'north' : 'south');
    const ew = Math.abs(dLng) < 0.02 ? '' : (dLng > 0 ? 'east' : 'west');
    return (ns && ew) ? `${ns}${ew}` : (ns || ew || 'central');
  };

  const out = new Map();
  const name = new Map(); // group -> zone name

  // --- counties -------------------------------------------------------------
  //
  // Named one county at a time, because what to call a zone depends on what
  // the county's other zones are called. A town name is only worth using when
  // it tells the zones apart; in Hamilton County almost every ZIP says
  // "Cincinnati", so most of them get a bearing from the middle of the county
  // instead, which is the thing a rep actually wants to know.
  const byCounty = new Map();
  for (const g of groups) {
    const c = countyOfGroup.get(g);
    if (c) byCounty.set(c, [...(byCounty.get(c) || []), g]);
  }
  for (const [county, gs] of byCounty) {
    const base = `${county} Co`;
    if (gs.length === 1) { name.set(gs[0], base); continue; }

    // All the county's ZIPs together, so a bearing is from the middle of the
    // county and not from whichever zone happened to come first.
    const whole = gs.flat();
    // A town is a usable label only if exactly one zone in this county leads
    // with it.
    const lead = new Map();
    for (const g of gs) {
      const t = townsIn(g)[0];
      if (t && t !== 'Zone') lead.set(t, (lead.get(t) || 0) + 1);
    }
    // Work out every label first, because a bearing shared by two zones has to
    // be resolved by looking at both of them.
    const labelled = gs.map((g) => {
      const t = townsIn(g)[0];
      return {
        g,
        label: (t && t !== 'Zone' && lead.get(t) === 1) ? t : compass(g, whole),
        bearingOnly: !(t && t !== 'Zone' && lead.get(t) === 1),
      };
    });
    const share = new Map();
    for (const l of labelled) share.set(l.label, (share.get(l.label) || 0) + 1);

    // Six zones over eight compass points will sometimes put two in the same
    // octant. "south" and "far south" is the honest difference between them —
    // one is nearer the middle of the county than the other — and it reads
    // like something a person would say, which "south 2" does not.
    const far = (g) => {
      const dLat = avgLat(g) - avgLat(whole);
      const dLng = avgLng(g) - avgLng(whole);
      return dLat * dLat + dLng * dLng;
    };
    for (const [label, n] of share) {
      if (n < 2) continue;
      const same = labelled.filter((l) => l.label === label && l.bearingOnly)
        .sort((a, b) => far(a.g) - far(b.g));
      const words = ['', 'far ', 'outer '];
      same.forEach((l, i) => {
        l.label = `${i < words.length ? words[i] : `${i + 1} `}${label}`;
      });
    }
    for (const l of labelled) name.set(l.g, `${base} — ${l.label}`);
  }

  // --- ZIPs with no county -------------------------------------------------
  // The old city-based naming, unchanged, so a list from outside the states
  // the table covers still gets usable zones.
  const used = new Map();
  const firstOf = new Map();
  for (const group of groups) {
    if (name.has(group)) continue;
    const towns = townsIn(group);
    const city = towns[0] || 'Zone';
    const seen = (used.get(city) || 0) + 1;
    used.set(city, seen);
    if (seen === 1) {
      name.set(group, city);
      firstOf.set(city, group);
    } else {
      const second = towns.find((c) => c !== city && c !== 'Zone');
      name.set(group, second
        ? `${city} — ${second}`
        : `${city} ${bearing(group, firstOf.get(city) || group)}`);
    }
  }

  for (const group of groups) {
    for (const z of group) out.set(z, name.get(group));
  }
  return out;
}

module.exports = { assignZones, kmeans, countyOf, TARGET_SITES_PER_ZONE };
