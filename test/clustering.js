// Clusters, once they are in the database.
//
// src/clusters.js groups practices and is tested on its own. This is about the
// half that cannot be tested with pure functions: whether a cluster is still
// the same cluster after the list changes underneath it.
//
// That is the whole risk. A cluster gets assigned to a rep and comes round
// again on a two- or three-week cycle, so if a rebuild quietly handed out
// fresh ids — after an import, a practice going inactive, a re-geocode — every
// assignment and every cycle would be pointing at clusters that no longer
// exist, and a rep would open Monday to a different day than the one on their
// schedule. Nothing on screen would look broken.
//
// Needs the server on :3000 and Postgres on :5433.
//
//   node test/clustering.js

require('dotenv').config();
const db = require('../src/db');
const clustering = require('../src/clustering');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';

let PASS = 0, FAIL = 0;
const ok = (l, x = '') => (PASS++, console.log(`ok    ${l.padEnd(58)} ${x}`));
const bad = (l, x = '') => (FAIL++, console.log(`FAIL  ${l.padEnd(58)} ${x}`));
const is = (l, want, got) =>
  (String(want) === String(got) ? ok(l, got) : bad(l, `got "${got}" want "${want}"`));
const yes = (l, cond, x = '') => (cond ? ok(l, x) : bad(l, x));

let COOKIE = '';
async function req(method, url, body) {
  const opts = { method, headers: { cookie: COOKIE } };
  if (body !== undefined) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(BASE + url, opts);
  const set = res.headers.get('set-cookie');
  if (set) COOKIE = set.split(';')[0];
  const text = await res.text();
  let data = null;
  if (text) { try { data = JSON.parse(text); } catch { data = { error: text }; } }
  return { status: res.status, data };
}
const get = (u) => req('GET', u);
const post = (u, b) => req('POST', u, b);
async function signIn(email) {
  COOKIE = '';
  const r = await post('/api/login', { email, password: PW });
  if (r.status !== 200) throw new Error(`could not sign in as ${email}`);
}

// Which cluster every practice is in, as one short comparable value. Digested
// rather than printed: the raw version is 240 pairs across the terminal, and a
// failure you cannot read is a failure you ignore.
const crypto = require('crypto');
const membership = async () => {
  const rows = await db.many('SELECT id, cluster_id FROM sites WHERE active ORDER BY id');
  const raw = rows.map((r) => `${r.id}:${r.cluster_id}`).join(',');
  return `${rows.length} practices / ${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 10)}`;
};

(async () => {
  await signIn('manager@example.test');

  console.log('=== building them ===');
  let first;
  {
    first = (await post('/api/clusters/rebuild', {})).data;
    yes('a rebuild comes back with clusters', first.clusters > 0, `${first.clusters}`);
    is('every practice with coordinates is in one',
      first.placed + first.unplaced,
      (await db.one('SELECT count(*)::int n FROM sites WHERE active')).n);
    yes('none is over the cap',
      (await db.one(`SELECT coalesce(max(n_sites), 0)::int n FROM clusters WHERE active`)).n
        <= first.settings.max_sites,
      `cap ${first.settings.max_sites}`);
    const orphan = await db.one(
      `SELECT count(*)::int n FROM sites s
        WHERE s.cluster_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM clusters c WHERE c.id = s.cluster_id AND c.active)`,
    );
    is('no practice points at a cluster that is not there', 0, orphan.n);
    const unplaced = await db.one(
      `SELECT count(*)::int n FROM sites
        WHERE active AND cluster_id IS NOT NULL AND (lat IS NULL OR lng IS NULL)`,
    );
    is('a practice nobody has placed gets no cluster', 0, unplaced.n);
  }

  console.log();
  console.log('=== and building them again changes nothing ===');
  {
    const before = await membership();
    const again = (await post('/api/clusters/rebuild', {})).data;
    is('the same number comes back', first.clusters, again.clusters);
    is('every one of them was recognised', again.clusters, again.kept);
    is('and none was created fresh', 0, again.created);
    is('nobody moved', before, await membership());
  }

  console.log();
  console.log('=== a practice leaving does not reshuffle the rest ===');
  {
    const before = new Map((await db.many(
      'SELECT id, cluster_id FROM sites WHERE active ORDER BY id',
    )).map((r) => [r.id, r.cluster_id]));
    const victim = await db.one(
      'SELECT id, cluster_id FROM sites WHERE active AND cluster_id IS NOT NULL ORDER BY id LIMIT 1',
    );
    await db.query('UPDATE sites SET active = FALSE WHERE id = $1', [victim.id]);
    try {
      await post('/api/clusters/rebuild', {});
      const after = await db.many(
        'SELECT id, cluster_id FROM sites WHERE active ORDER BY id',
      );
      let moved = 0;
      for (const r of after) if (before.get(r.id) !== r.cluster_id) moved++;
      is('every other practice kept its cluster', 0, moved);
    } finally {
      await db.query('UPDATE sites SET active = TRUE WHERE id = $1', [victim.id]);
      await post('/api/clusters/rebuild', {});
    }
  }

  console.log();
  console.log('=== recognising a cluster that has half changed ===');
  {
    // Four of six practices still in it is the same cluster; one of six is not.
    const m = clustering.matchToExisting(
      [{ site_ids: [1, 2, 3, 4, 90, 91] }],
      [{ id: 7, site_ids: [1, 2, 3, 4, 5, 6] }],
    );
    is('four of six keeps the id', 7, m.get(0));

    const m2 = clustering.matchToExisting(
      [{ site_ids: [1, 90, 91, 92, 93, 94] }],
      [{ id: 7, site_ids: [1, 2, 3, 4, 5, 6] }],
    );
    is('one of six does not', 'undefined', String(m2.get(0)));

    // A cluster that split in two must give its id to the bigger half, not to
    // whichever half the loop reached first.
    const m3 = clustering.matchToExisting(
      [{ site_ids: [1, 2] }, { site_ids: [3, 4, 5, 6] }],
      [{ id: 7, site_ids: [1, 2, 3, 4, 5, 6] }],
    );
    is('a split cluster keeps its id on the larger half', 7, m3.get(1));
    is('and the smaller half gets a new one', 'undefined', String(m3.get(0)));

    // One id can never be handed to two clusters.
    const m4 = clustering.matchToExisting(
      [{ site_ids: [1, 2, 3] }, { site_ids: [1, 2, 3] }],
      [{ id: 7, site_ids: [1, 2, 3] }],
    );
    is('an id is used once, not twice', 1, [...m4.values()].length);
  }

  console.log();
  console.log('=== what the Map is given ===');
  {
    const r = (await get('/api/clusters?since=2026-01-01')).data;
    yes('the clusters come back', Array.isArray(r.clusters) && r.clusters.length > 0,
      `${r.clusters.length}`);
    yes('each one has a middle to draw a circle around',
      r.clusters.every((c) => Number.isFinite(Number(c.lat)) && Number.isFinite(Number(c.lng))));
    yes('and a radius', r.clusters.every((c) => Number(c.radius_mi) >= 0));
    yes('each has a name somebody could say out loud',
      r.clusters.every((c) => c.label && !/^\d+$/.test(c.label)));
    yes('no two share a name',
      new Set(r.clusters.map((c) => c.label)).size === r.clusters.length);
    yes('each is coloured by how much of it has been covered',
      r.clusters.every((c) => ['red', 'yellow', 'green', 'none'].includes(c.state)));
    yes('and says how many of its practices that is',
      r.clusters.every((c) => c.done <= c.total));
    // The thing a manager has to be told rather than left to infer.
    yes('it reports how many coordinates are only ZIP centroids',
      Number.isInteger(r.geo.centroid), `${r.geo.centroid} of ${r.geo.total}`);
    is('and which settings it was built at', 'number', typeof r.settings.radius_mi);
  }

  console.log();
  console.log('=== who may rebuild them ===');
  {
    await signIn('caller@example.test');
    const r = await post('/api/clusters/rebuild', {});
    is('a caller cannot', 403, r.status);
    const look = await get('/api/clusters');
    is('but can see them, because they are on the practice list', 200, look.status);

    await signIn('manager@example.test');
    const bad1 = await post('/api/clusters/rebuild', { radius_mi: -3 });
    is('a negative radius is refused', 400, bad1.status);
    const bad2 = await post('/api/clusters/rebuild', { max_sites: 1 });
    is('and a cap of one, which is not a cluster', 400, bad2.status);
    const bad3 = await post('/api/clusters/rebuild', { radius_mi: 'wide' });
    is('and a radius that is not a number', 400, bad3.status);
    // After three refusals the clusters must be exactly as they were.
    const still = (await get('/api/clusters')).data;
    is('a refused rebuild changed nothing', first.clusters, still.clusters.length);
  }

  console.log();
  console.log(`passed ${PASS}   failed ${FAIL}`);
  await db.pool.end();
  process.exit(FAIL ? 1 : 0);
})().catch(async (e) => {
  console.error('FAIL  suite crashed:', e.message);
  try { await db.pool.end(); } catch { /* already gone */ }
  process.exit(1);
});
