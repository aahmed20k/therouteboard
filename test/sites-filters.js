// Two new ways to narrow the book, and the handle that tells clusters apart.
//
// The cluster dropdown was doing three jobs badly. It was the only way to
// narrow by geography, so it was being used as a town filter it was never
// shaped for — a cluster is the handful of practices you would park once for,
// a town is everywhere in the town, and those are different questions. And it
// listed forty-five entries that read as a column of town names with numbers
// after them, where the number was the only thing telling two apart.
//
// So: towns are their own filter, clusters carry a short code, and there is a
// way to ask which half of the book has been walked into at all.
//
//   node test/sites-filters.js
//
// Needs the server on :3000 and a seeded database.

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';

let pass = 0; let fail = 0;
const ok = (m, x = '') => { console.log(`ok    ${m.padEnd(54)} ${x}`); pass += 1; };
const bad = (m, x = '') => { console.log(`FAIL  ${m.padEnd(54)} ${x}`); fail += 1; };
const yes = (m, c, x = '') => (c ? ok(m, x) : bad(m, x));
const is = (m, got, want) => yes(m, String(got) === String(want),
  String(got) === String(want) ? '' : `got ${got} want ${want}`);

let cookie = '';
const get = async (p) => (await fetch(`${BASE}${p}`, { headers: { cookie } })).json();

async function run() {
  const r = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'manager@example.test', password: PW }),
  });
  if (!r.ok) throw new Error(`sign-in failed ${r.status}`);
  cookie = (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');

  const all = await get('/api/sites?limit=1');
  const total = all.count;

  // ---- towns, as their own filter ---------------------------------------
  const cities = (all.facets || {}).cities || [];
  yes('the book says which towns are in it', cities.length > 0, `${cities.length} towns`);
  yes('  with a count on each', cities.every((c) => Number(c.n) > 0));
  yes('  biggest first, because that is what gets picked',
    cities.every((c, i) => i === 0 || cities[i - 1].n >= c.n),
    cities.slice(0, 3).map((c) => `${c.name} ${c.n}`).join(', '));

  if (cities.length) {
    const top = cities[0];
    const only = await get(`/api/sites?city=${encodeURIComponent(top.name)}&limit=all`);
    is(`filtering to ${top.name} gives its count`, only.count, top.n);
    yes('  and every row is in that town',
      (only.sites || []).every((s) => s.city === top.name));
    yes('  which is fewer than the whole book', only.count < total,
      `${only.count} of ${total}`);

    // The facet must not shrink to the filter. An option that disappears
    // because it was used is a dropdown you cannot get out of.
    yes('  and the town list still holds every town',
      ((only.facets || {}).cities || []).length === cities.length);
  }

  // ---- been through the door, or not ------------------------------------
  //
  // Not "due", not "assigned" — visited, ever. The two halves have to add up
  // to the book, or one of them is quietly dropping practices.
  const seen = await get('/api/sites?visited=yes&limit=1');
  const unseen = await get('/api/sites?visited=no&limit=1');
  is('visited and never-visited add up to the whole book',
    seen.count + unseen.count, total);
  const someSeen = await get('/api/sites?visited=yes&limit=all');
  yes('  and every "visited" row has a visit on it',
    (someSeen.sites || []).every((s) => !!s.last_visit_at),
    `${seen.count} visited`);
  const someNot = await get('/api/sites?visited=no&limit=all');
  yes('  and every "never" row has none',
    (someNot.sites || []).every((s) => !s.last_visit_at));

  // ---- the two together --------------------------------------------------
  if (cities.length) {
    const both = await get(
      `/api/sites?city=${encodeURIComponent(cities[0].name)}&visited=no&limit=all`);
    yes('town and visited narrow together', both.count <= cities[0].n,
      `${both.count} never-visited in ${cities[0].name} of ${cities[0].n}`);
    yes('  and the rows obey both', (both.sites || [])
      .every((s) => s.city === cities[0].name && !s.last_visit_at));
  }

  // ---- the handle on a cluster ------------------------------------------
  const cl = await get('/api/clusters');
  const list = cl.clusters || [];
  yes('clusters come back', list.length > 0, `${list.length}`);
  const coded = list.filter((c) => c.code);
  yes('  carrying a short code', coded.length === list.length,
    `${coded.length} of ${list.length}`);
  yes('  shorter than the label it sits beside',
    coded.every((c) => String(c.code).length < String(c.label).length),
    (coded[0] || {}).code);
  // The code and the label have to agree about which town and which number,
  // or the dropdown says one thing and the map says another.
  yes('  and agreeing with the label about the number',
    coded.every((c) => {
      const m = String(c.label).match(/\s(\d+)$/);
      return m ? String(c.code).endsWith(m[1]) : !/\d$/.test(String(c.code));
    }), (coded[0] || {}).label);
}

run()
  .catch((e) => bad('threw', e.message))
  .then(() => {
    console.log(`\npassed ${pass}   failed ${fail}`);
    process.exitCode = fail ? 1 : 0;
  });
