// Settling an address the NPI registry disagrees with.
//
// The check itself is tested without a network in test/npi.test.js. This is
// the other half: what a manager sees, what pressing the buttons does, and
// the two things that must not happen.
//
//   Taking the registry's address goes through the ordinary practice edit,
//   so it is recorded as a hand correction the next import cannot undo, and
//   the old coordinates — which point at the old address — do not survive it.
//
//   Nothing rebuilds the clusters. An accepted address moves a practice on
//   the map and the clusters are built from where practices are, but a check
//   that quietly reshuffled everybody's territory because a registry
//   disagreed about a suite number would be the worst kind of helpful.
//
//   And the question cannot be closed while the address is still wrong: a
//   client that resolved first and then failed to save the edit would leave
//   a settled question and a wrong address, which is worse than the
//   difference it started with.
//
//   node test/npi-screen.js

const { chromium } = require('playwright');
const { execFileSync } = require('child_process');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const DB = process.env.TESTDB || 'routeboard';
const psql = (sql) => execFileSync('psql',
  ['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres', '-d', DB, '-tAc', sql],
  { encoding: 'utf8' }).trim();
const psql1 = (sql) => psql(sql).split('\n')[0].trim();
const q = (s) => String(s).replace(/'/g, "''");

let pass = 0, fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(56)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(56)} ${extra}`); fail++; };
const yes = (m, cond, extra = '') => (cond ? ok(m, extra) : bad(m, extra));
const eqq = (m, got, want) =>
  (String(got) === String(want) ? ok(m, got) : bad(m, `got "${got}" want "${want}"`));

let site = null, before = null;
function cleanup() {
  try { psql("delete from npi_checks where npi like 'TEST-%'"); } catch { /* best effort */ }
  if (site && before) {
    // Put the practice back exactly as it was, coordinates and all: a
    // practice left at a different address changes which cluster it is in,
    // which changes every route built after this suite runs.
    try {
      psql(`update sites set addr = '${q(before.addr)}', city = '${q(before.city)}',
                   state = '${q(before.state)}', zip = '${q(before.zip)}',
                   lat = ${before.lat === '' ? 'NULL' : before.lat},
                   lng = ${before.lng === '' ? 'NULL' : before.lng},
                   geo_source = ${before.geo_source ? `'${q(before.geo_source)}'` : 'NULL'},
                   edited_fields = '${q(before.edited_fields)}'::text[],
                   cluster_id = ${before.cluster_id === '' ? 'NULL' : before.cluster_id}
             where id = ${site}`);
      psql(`delete from data_edits where site_id = ${site} and field = 'addr'`);
    } catch { /* best effort */ }
  }
}

async function signIn(email) {
  const r = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PW }),
  });
  if (!r.ok) throw new Error(`login ${r.status}`);
  return r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
}

(async () => {
  const mgr = psql("select email from users where role = 'manager' order by id limit 1");
  site = psql1(`select id from sites where active and addr is not null
                 order by id desc limit 1`);
  const row = psql(`select addr, city, state, zip, coalesce(lat::text,''),
                           coalesce(lng::text,''), coalesce(geo_source,''),
                           coalesce(edited_fields::text,'{}'),
                           coalesce(cluster_id::text,'')
                      from sites where id = ${site}`).split('|');
  before = {
    addr: row[0], city: row[1], state: row[2], zip: row[3],
    lat: row[4], lng: row[5], geo_source: row[6],
    edited_fields: row[7], cluster_id: row[8],
  };
  const clustersBefore = psql1('select count(*) from clusters');
  const assignedBefore = psql1('select count(*) from sites where cluster_id is not null');

  // A difference the registry "found". Seeded rather than fetched: the
  // registry is a live public service and a test suite is not a reason to
  // lean on it.
  psql(`insert into npi_checks (npi, site_id, reg_name, reg_addr, reg_city, reg_state,
                                reg_zip, verdict)
        values ('TEST-1', ${site}, 'REGISTRY NAME', '9999 Registry Way',
                '${q(before.city)}', '${q(before.state)}', '${q(before.zip)}', 'differs'),
               ('TEST-2', ${site}, 'REGISTRY NAME', '9999 Registry Way',
                '${q(before.city)}', '${q(before.state)}', '${q(before.zip)}', 'differs')`);

  const cookie = await signIn(mgr);
  const get = async (p) => {
    const r = await fetch(`${BASE}${p}`, { headers: { cookie } });
    return { status: r.status, body: await r.json() };
  };
  const post = async (p, b, method = 'POST') => {
    const r = await fetch(`${BASE}${p}`, {
      method, headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(b),
    });
    return { status: r.status, body: await r.json() };
  };

  // ---- the difference is one question, not two --------------------------
  let d = await get('/api/npi/diffs');
  const mine = d.body.diffs.find((x) => Number(x.site_id) === Number(site));
  yes('the practice has a difference to settle', !!mine);
  eqq('two prescribers filing the same address is one row', mine.prescribers, 2);
  eqq('and it carries both lookups', (mine.npis || []).length, 2);

  const status = await get('/api/npi/status');
  eqq('the status counts it', status.body.open_diffs >= 1, true);

  // ---- the question cannot be closed while the address is still wrong ---
  const early = await post('/api/npi/resolve',
    { site_id: Number(site), npis: mine.npis, take: 'registry' });
  eqq('taking the registry address before changing it is refused', early.status, 409);
  eqq('and the question is still open',
    psql1(`select count(*) from npi_checks where site_id = ${site} and resolved is null`), '2');

  // ---- the real path: edit, then settle ---------------------------------
  const edit = await post(`/api/sites/${site}`,
    { addr: mine.reg_addr, city: mine.reg_city, state: mine.reg_state, zip: mine.reg_zip },
    'PATCH');
  eqq('the practice edit goes through', edit.status, 200);
  eqq('the address is the registry\'s now',
    psql1(`select addr from sites where id = ${site}`), '9999 Registry Way');

  // The edit path is what marks the field hand-owned. Without that the next
  // import quietly puts the old address back and nobody finds out.
  yes('the address is marked as a correction',
    psql1(`select edited_fields::text from sites where id = ${site}`).includes('addr'),
    psql1(`select edited_fields::text from sites where id = ${site}`));

  // Old coordinates point at the old address. A stale pin is worse than no
  // pin: it sends a rep to the right-looking wrong place. The edit re-places
  // the practice, and if the geocoder cannot be reached it drops to the ZIP
  // centre rather than leaving the old street position standing.
  yes('the practice was re-placed, not left on the old street',
    ['geocoded', 'zip_centroid', 'unplaced'].includes(edit.body.placed),
    String(edit.body.placed));
  const geo = psql1(`select coalesce(geo_source,'none') from sites where id = ${site}`);
  yes('and its position is a derived one, not a typed one',
    ['zip_centroid', 'geocoded', 'none'].includes(geo), geo);

  const settle = await post('/api/npi/resolve',
    { site_id: Number(site), npis: mine.npis, take: 'registry' });
  eqq('now it settles', settle.status, 200);
  eqq('both lookups are marked', settle.body.lookups, 2);

  d = await get('/api/npi/diffs');
  yes('and it is off the list',
    !d.body.diffs.some((x) => Number(x.site_id) === Number(site)));

  // ---- nothing reshuffled the territory ---------------------------------
  eqq('the clusters were not rebuilt', psql1('select count(*) from clusters'), clustersBefore);
  eqq('and no practice changed group',
    psql1('select count(*) from sites where cluster_id is not null'), assignedBefore);

  // ---- "keep ours" closes the question and changes nothing --------------
  psql(`update npi_checks set resolved = null, resolved_at = null, resolved_by = null
         where npi = 'TEST-1'`);
  const addrNow = psql1(`select addr from sites where id = ${site}`);
  const keep = await post('/api/npi/resolve',
    { site_id: Number(site), npis: ['TEST-1'], take: 'ours' });
  eqq('keeping ours is allowed with no edit at all', keep.status, 200);
  eqq('and the address did not move',
    psql1(`select addr from sites where id = ${site}`), addrNow);

  // ---- on the screen -----------------------------------------------------
  psql(`update npi_checks set resolved = null, resolved_at = null, resolved_by = null
         where npi like 'TEST-%'`);
  const browser = await chromium.launch();
  const page = await (await browser.newContext({ viewport: { width: 1400, height: 1000 } }))
    .newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error' && !/tile|favicon|net::/i.test(m.text())) errors.push(m.text());
  });
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  await page.fill('#email', mgr);
  await page.fill('#pw', PW);
  await page.click('#go');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
  // The registry check is a healthcare-mode feature; switch it on for this.
  await page.request.put(`${BASE}/api/account/healthcare`, { data: { on: true } });
  await page.goto(`${BASE}/manage?view=data`, { waitUntil: 'networkidle' });
  // The Data pane is six sections behind one row of labels, and only the
  // chosen one is in the page. This card lives under Settings.
  await page.waitForSelector('[data-data="settings"]', { timeout: 20000 });
  await page.click('[data-data="settings"]');
  await page.waitForSelector('#npiState', { state: 'visible', timeout: 20000 });
  await page.waitForTimeout(1500);

  const text = (await page.locator('#npiDiffs').textContent()).replace(/\s+/g, ' ');
  yes('the difference is on the screen', /Registry Way/.test(text), text.slice(0, 90));
  yes('both sides are shown', /Ours/.test(text) && /The registry/.test(text));
  yes('and it says the clusters are not rebuilt', /Clusters are not rebuilt/i.test(
    (await page.locator('#npiDiffs').textContent()).replace(/\s+/g, ' ')
  ));
  yes('nothing threw', !errors.length, errors.slice(0, 2).join(' | ').slice(0, 120));

  await browser.close();
  cleanup();
  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { cleanup(); console.error(e); process.exit(1); });
