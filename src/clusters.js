// Grouping practices that are worth driving between.
//
// A zone (zones.js) is a day's worth of territory, cut along county and ZIP
// lines so that people can say where it is out loud. This is the finer grain
// underneath it: the handful of practices close enough together that you would
// park once and walk, or drive three minutes and park again. The route planner
// orders the stops inside a day; this decides which stops belong in the same
// part of a day in the first place.
//
// Why not just k-means, which zones.js tried and abandoned: back then the only
// coordinates were ZIP centroids, so a dense ZIP put thirty practices on one
// point and k-means had nothing to separate them with. Every practice now has
// its own geocode, so real proximity is finally available.
//
// Three knobs, because one is not enough for this territory. Measured over the
// 240-practice list, a plain radius gives you either a 37-practice "cluster"
// along the hospital corridor or two dozen clusters of one:
//
//   radius_mi     how close counts as together.        2.5
//   max_sites     the point at which a dense corridor  12
//                 stops being a cluster and becomes a
//                 week of work, and gets split.
//   merge_mi      how far a lone practice will reach   5
//                 to join the group it would really
//                 be driven with.
//
// At those values: 43 clusters, median 5 practices, the widest 4.2 miles
// across, and 93% of the list in a cluster of 3 to 12. Lower the radius and
// the singletons come back; raise it and the clusters stop being one stop.
//
// Deterministic. The same practices in any order give the same clusters, down
// to the order of the members, because every choice breaks its ties on site id
// and the output is sorted. That matters more than it sounds: these clusters
// are assigned to people and repeat on a cycle, so a cluster that quietly
// reshuffled on the next import would hand a rep a different day than the one
// they were given.
//
// Pure: no database, no clock, no settings lookup. Distances are straight-line
// miles, which is the right measure for "would you drive these together" and
// the wrong one for how long the drive takes — routeplan.js owns that.

const DEFAULTS = {
  radius_mi: 2.5,
  max_sites: 12,
  merge_mi: 5,
};

const R_EARTH_MI = 3958.8;
const rad = (d) => (d * Math.PI) / 180;

/** Straight-line miles between two {lat, lng} points. */
function miles(a, b) {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2
    + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R_EARTH_MI * Math.asin(Math.sqrt(s));
}

/** The mean position of a group. Fine at this scale; no projection needed. */
function centroid(points) {
  const n = points.length || 1;
  return {
    lat: points.reduce((a, p) => a + p.lat, 0) / n,
    lng: points.reduce((a, p) => a + p.lng, 0) / n,
  };
}

/** How far the furthest member sits from the middle — the circle to draw. */
function spread(points) {
  if (points.length < 2) return 0;
  const c = centroid(points);
  return Math.max(...points.map((p) => miles(c, p)));
}

// Seeded on the practice with the most neighbours rather than an arbitrary
// first point, so a cluster forms around the dense middle of a medical park
// instead of around whichever practice happened to be at the top of the file.
// Ties break on the lower site id, which is what makes this deterministic.
function greedy(points, radius) {
  const left = new Map(points.map((p) => [p.id, p]));
  const out = [];
  while (left.size) {
    let seed = null;
    let most = -1;
    for (const p of left.values()) {
      let n = 0;
      for (const q of left.values()) if (miles(p, q) <= radius) n++;
      if (n > most || (n === most && seed && p.id < seed.id)) { most = n; seed = p; }
    }
    const members = [];
    for (const p of [...left.values()]) {
      if (miles(seed, p) <= radius) { members.push(p); left.delete(p.id); }
    }
    out.push(members);
  }
  return out;
}

// Cut an oversized group along its longest axis, repeatedly, until the parts
// fit. Seeded from the two furthest-apart members so the cut falls across the
// group rather than shaving one practice off an end.
function split(group, cap) {
  if (group.length <= cap) return [group];
  let a = group[0];
  let b = group[group.length - 1];
  let far = -1;
  for (const p of group) {
    for (const q of group) {
      const d = miles(p, q);
      if (d > far || (d === far && p.id < a.id)) { far = d; a = p; b = q; }
    }
  }
  let ca = a;
  let cb = b;
  let A = [];
  let B = [];
  for (let pass = 0; pass < 12; pass++) {
    A = []; B = [];
    for (const p of group) (miles(p, ca) <= miles(p, cb) ? A : B).push(p);
    if (!A.length || !B.length) {
      // Everything landed on one side — degenerate, so cut by id and move on.
      const half = Math.ceil(group.length / 2);
      A = group.slice(0, half); B = group.slice(half);
      break;
    }
    const na = centroid(A);
    const nb = centroid(B);
    if (miles(na, ca) < 0.01 && miles(nb, cb) < 0.01) break;
    ca = na; cb = nb;
  }
  return [...split(A, cap), ...split(B, cap)];
}
// A short handle for a town: Ci for Cincinnati, Be for Beavercreek, BA for
// Blue Ash.
//
// "Cincinnati 13" is right on a map, where there is room and the town is the
// useful half. In a dropdown of forty-five it reads as a column of town names
// with numbers after them, and the number is the only thing telling two
// entries apart. A code is short enough to say out loud and to write on a
// list.
//
// Initials for a name of several words, the first two letters otherwise, and
// the second letter lowercase so a code reads as a word rather than shouting.
// Not unique, deliberately: two towns can shorten the same way, and a scheme
// that refused to collide would have to be longer than the thing it replaced.
function townCode(town) {
  const words = String(town || '').trim().split(/[\s-]+/).filter(Boolean);
  if (!words.length) return '?';
  if (words.length > 1) return words.slice(0, 3).map((w) => w[0].toUpperCase()).join('');
  return words[0][0].toUpperCase() + (words[0][1] || '').toLowerCase();
}


/**
 * Group practices into clusters.
 *
 * @param sites  [{ id, lat, lng, city }] — anything without usable
 *               coordinates is returned under `unplaced` rather than guessed at
 * @param opts   { radius_mi, max_sites, merge_mi }
 * @returns { clusters: [{ key, label, lat, lng, radius_mi, site_ids }],
 *            unplaced: [site_id] }
 */
function build(sites, opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const usable = [];
  const unplaced = [];
  for (const s of sites || []) {
    const lat = Number(s.lat);
    const lng = Number(s.lng);
    if (Number.isFinite(lat) && Number.isFinite(lng) && (lat || lng)) {
      usable.push({ id: s.id, lat, lng, city: s.city || '' });
    } else unplaced.push(s.id);
  }
  // Sorting up front is what lets every tie below break the same way twice.
  usable.sort((x, y) => x.id - y.id);

  let groups = greedy(usable, cfg.radius_mi).flatMap((g) => split(g, cfg.max_sites));

  // A practice or two on their own are not a cluster, they are a detour. Let
  // them join the nearest real group that has room, if it is near enough to be
  // on the way; the ones left over genuinely do stand alone.
  const small = groups.filter((g) => g.length <= 2);
  const big = groups.filter((g) => g.length > 2);
  const alone = [];
  for (const s of small) {
    let best = null;
    let bestD = Infinity;
    for (const b of big) {
      if (b.length + s.length > cfg.max_sites) continue;
      const d = miles(centroid(s), centroid(b));
      if (d < bestD) { bestD = d; best = b; }
    }
    if (best && bestD <= cfg.merge_mi) best.push(...s);
    else alone.push(s);
  }
  groups = [...big, ...alone];

  // Name each one after the town most of it is in, numbered where several
  // clusters share a town. A name somebody can say beats a number nobody can
  // place — the same reasoning as the county names in zones.js.
  const named = groups.map((g) => {
    const c = centroid(g);
    const counts = new Map();
    for (const p of g) {
      const city = (p.city || '').trim();
      if (city) counts.set(city, (counts.get(city) || 0) + 1);
    }
    let town = '';
    let most = 0;
    for (const [city, n] of [...counts].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (n > most) { most = n; town = city; }
    }
    const ids = g.map((p) => p.id).sort((x, y) => x - y);
    return {
      town: town || 'Unnamed',
      lat: c.lat,
      lng: c.lng,
      radius_mi: Math.round(spread(g) * 100) / 100,
      site_ids: ids,
    };
  });


  // Stable order: north to south, then west to east, so cluster numbering
  // within a town does not depend on which practice seeded which group.
  named.sort((a, b) => (b.lat - a.lat) || (a.lng - b.lng) || (a.site_ids[0] - b.site_ids[0]));

  const seen = new Map();
  const total = new Map();
  for (const c of named) total.set(c.town, (total.get(c.town) || 0) + 1);
  const clusters = named.map((c) => {
    const n = (seen.get(c.town) || 0) + 1;
    seen.set(c.town, n);
    const label = total.get(c.town) > 1 ? `${c.town} ${n}` : c.town;
    return {
      code: townCode(c.town) + (total.get(c.town) > 1 ? n : ''),
      // A key derived from the members, not from position in the list, so that
      // re-clustering can recognise a cluster it has seen before.
      key: `${c.site_ids[0]}`,
      label,
      lat: c.lat,
      lng: c.lng,
      radius_mi: c.radius_mi,
      site_ids: c.site_ids,
    };
  });

  return { clusters, unplaced: unplaced.sort((a, b) => a - b) };
}

/**
 * How well a cluster has been covered, for the colour of its circle on the Map.
 *
 * green  every practice in it has been visited in the window
 * yellow some have
 * red    none have
 *
 * @param siteIds   the cluster's members
 * @param visited   a Set of site ids visited in the window being asked about
 */
function coverage(siteIds, visited) {
  const ids = siteIds || [];
  if (!ids.length) return { state: 'none', done: 0, total: 0 };
  let done = 0;
  for (const id of ids) if (visited && visited.has(id)) done++;
  const state = done === 0 ? 'red' : (done === ids.length ? 'green' : 'yellow');
  return { state, done, total: ids.length };
}

module.exports = {
  townCode, build, coverage, miles, centroid, spread, DEFAULTS };
