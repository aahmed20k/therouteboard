// Adding a practice by hand, and handing one practice to somebody.
//
// Two gaps that came from the same assumption: that the workbook is the book.
//
// The list was imported from a claims workbook, so it holds the practices that
// already bill through the lines we care about — not the one somebody heard
// about at a lunch. Until now the only ways to get a practice in were to
// re-import the whole workbook or to log a referral against it, which is
// backwards: the referral is the thing you are hoping for, not the way you
// record a door worth knocking on.
//
// And assignment worked a cluster at a time, which is right for planning a
// week and wrong for the ordinary case of hearing something about one practice
// and wanting somebody to call in on it.
//
// What is worth testing here is mostly the refusals. Adding a practice is easy;
// not adding a *second copy* of a practice already in the book is the hard part,
// and the book already has duplicates from the workbook without the app making
// more.
//
//   node test/add-and-assign.js
//
// Needs the server on :3000 and a seeded database.

const { execFileSync } = require('child_process');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const DB = process.env.TESTDB || 'routeboard';
const psql = (sql) => execFileSync('psql',
  ['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres', '-d', DB, '-tAc', sql],
  { encoding: 'utf8' }).trim();
const psql1 = (sql) => psql(sql).split('\n')[0].trim();

let pass = 0; let fail = 0;
const ok = (m, x = '') => { console.log(`ok    ${m.padEnd(58)} ${x}`); pass += 1; };
const bad = (m, x = '') => { console.log(`FAIL  ${m.padEnd(58)} ${x}`); fail += 1; };
const yes = (m, c, x = '') => (c ? ok(m, x) : bad(m, x));
const is = (m, got, want) => yes(m, String(got) === String(want),
  String(got) === String(want) ? '' : `got ${got} want ${want}`);

const jars = {};
async function login(who, email) {
  const r = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PW }),
  });
  if (!r.ok) throw new Error(`${who} sign-in failed ${r.status}`);
  jars[who] = (r.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
}
const post = async (who, p, body) => {
  const r = await fetch(`${BASE}${p}`, {
    method: 'POST',
    headers: { cookie: jars[who], 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return { status: r.status, data: await r.json().catch(() => null) };
};
const get = async (who, p) => {
  const r = await fetch(`${BASE}${p}`, { headers: { cookie: jars[who] } });
  return { status: r.status, data: await r.json().catch(() => null) };
};

const MARK = 'ZZ Test Practice';
function cleanup() {
  // By address as well as by name: the match tests deliberately send
  // different names to the same address, so a run that dies partway can leave
  // a practice named after none of them.
  psql(`DELETE FROM plan_stops WHERE site_id IN (SELECT id FROM sites
          WHERE name LIKE '${MARK}%' OR addr LIKE '9918 Testwood%');
        DELETE FROM data_edits WHERE site_id IN (SELECT id FROM sites
          WHERE name LIKE '${MARK}%' OR addr LIKE '9918 Testwood%');
        DELETE FROM sites WHERE name LIKE '${MARK}%' OR addr LIKE '9918 Testwood%';`);
}

async function run() {
  await login('mgr', 'manager@example.test');
  await login('rep', 'rep@example.test');
  await login('intake', 'intake@example.test');
  cleanup();

  // ------------------------------------------------- adding one ------------
  console.log('\n=== a manager adds a practice ===');

  const before = Number(psql1('SELECT count(*) FROM sites'));
  const made = await post('mgr', '/api/sites', {
    name: `${MARK} One`,
    addr: '9918 E Testwood Ridge Pkwy Suite 7',
    city: 'Cincinnati',
    state: 'OH',
    zip: '45236',
    phone: '5135550123',
  });
  is('it is created', made.status, 201);
  is('and it is new, not a match', made.data.created, 'true');
  is('one more practice in the book', psql1('SELECT count(*) FROM sites'), before + 1);
  const id = made.data.id;

  // Everything about a new practice is worked out rather than asked for.
  // Asking somebody to pick a tier for a practice nobody has visited is
  // asking them to guess, and the guess then reads as a fact on every screen.
  is('it gets the bottom tier, having no prescribers', made.data.tier, 'C');
  yes('and a visit cadence to match', Number(made.data.cadence_days) > 0,
    `${made.data.cadence_days} days`);
  yes('it borrows a zone from its ZIP', !!made.data.zone, String(made.data.zone));
  yes('and it has coordinates, so a route can reach it',
    made.data.lat != null && made.data.lng != null,
    `${made.data.geo_source}`);

  // The point of recording them: the next import must not quietly rename a
  // practice somebody added on purpose.
  const owned = psql1(`SELECT array_to_string(edited_fields, ',') FROM sites WHERE id = ${id}`);
  for (const f of ['name', 'addr', 'city', 'zip', 'phone']) {
    yes(`"${f}" is protected from the next import`, owned.includes(f), owned);
  }
  is('and the name counts as confirmed',
    psql1(`SELECT name_verified::text FROM sites WHERE id = ${id}`), 'true');
  is('marked as typed by a person, not imported',
    psql1(`SELECT name_source FROM sites WHERE id = ${id}`), 'manual');

  // ------------------------------------------------- not adding twice ------
  console.log('\n=== the same practice twice ===');

  const again = await post('mgr', '/api/sites', {
    name: `${MARK} Two`,
    addr: '9918 E Testwood Ridge Pkwy Suite 7',
    city: 'Cincinnati',
    zip: '45236',
  });
  is('the same address comes back as a match', again.status, 200);
  is('not created', again.data.created, 'false');
  is('and it points at the one already there', again.data.id, id);
  is('still only one practice', psql1('SELECT count(*) FROM sites'), before + 1);
  is('and the name it already had is untouched',
    psql1(`SELECT name FROM sites WHERE id = ${id}`), `${MARK} One`);

  // The address written the way a person would write it, rather than the way
  // the first one was: the suffix spelt out, the direction spelt out, a
  // different abbreviation for the suite, a comma. This is the check that
  // matters — a list that already has duplicates from the workbook does not
  // need the app adding near-misses.
  //
  // Note what is NOT claimed: adding or dropping a compass direction makes a
  // different street, and the normaliser is right to treat "Testwood Ridge
  // Pkwy" and "E Testwood Ridge Pkwy" as two addresses. Only the spelling of
  // the same address is forgiven.
  const spelt = await post('mgr', '/api/sites', {
    name: `${MARK} Three`,
    addr: '9918 East Testwood Ridge Parkway, Ste 7',
    city: 'Cincinnati',
    zip: '45236',
  });
  is('a differently written address still matches', spelt.data.id, id);
  is('and nothing is added', psql1('SELECT count(*) FROM sites'), before + 1);

  // A practice typed with no ZIP, which is how one read off a fax arrives.
  const noZip = await post('mgr', '/api/sites', {
    name: `${MARK} Four`,
    addr: '9918 E Testwood Ridge Pkwy Suite 7',
    city: 'Cincinnati',
  });
  is('without a ZIP it matches on the town', noZip.data.id, id);

  // A retired practice must be found too, or its corrected address makes a
  // second practice instead of waking the first one up.
  psql(`UPDATE sites SET active = false WHERE id = ${id}`);
  const retired = await post('mgr', '/api/sites', {
    name: `${MARK} Five`,
    addr: '9918 E Testwood Ridge Pkwy Suite 7',
    city: 'Cincinnati',
    zip: '45236',
  });
  is('a retired practice is found rather than duplicated', retired.data.id, id);
  yes('and it says to reactivate it instead',
    /retired/i.test(retired.data.message || ''), retired.data.message);
  psql(`UPDATE sites SET active = true WHERE id = ${id}`);

  console.log('\n=== what it refuses ===');
  is('a practice with no name',
    (await post('mgr', '/api/sites', { addr: '1 Main St' })).status, 400);
  const noAddr = await post('mgr', '/api/sites', { name: `${MARK} Six` });
  is('a practice with no address', noAddr.status, 400);
  yes('and says why an address is the one that matters',
    /tells two practices apart/i.test((noAddr.data || {}).error || ''));
  is('a rep cannot add one',
    (await post('rep', '/api/sites', { name: `${MARK} Seven`, addr: '1 Main St' })).status, 403);
  is('nor can intake',
    (await post('intake', '/api/sites', { name: `${MARK} Eight`, addr: '1 Main St' })).status, 403);
  is('and none of those made anything',
    psql1('SELECT count(*) FROM sites'), before + 1);

  // ------------------------------------------------- one practice, one day -
  console.log('\n=== one practice onto somebody\'s day ===');

  const repId = Number(psql1("SELECT id FROM users WHERE email = 'rep@example.test'"));
  const day = psql1("SELECT ((now() AT TIME ZONE 'America/New_York')::date + 1)::text");
  psql(`DELETE FROM plan_stops WHERE plan_id IN
          (SELECT id FROM day_plans WHERE user_id = ${repId} AND plan_date = '${day}');
        DELETE FROM day_plans WHERE user_id = ${repId} AND plan_date = '${day}';`);

  const one = await post('mgr', '/api/plan/by-sites', {
    user_id: repId, date: day, site_ids: [id], append: true,
  });
  is('handing over a single practice works', one.status, 200);
  is('one stop added', one.data.added, 1);
  is('and it is on their day', psql1(
    `SELECT count(*) FROM plan_stops ps JOIN day_plans p ON p.id = ps.plan_id
      WHERE p.user_id = ${repId} AND p.plan_date = '${day}' AND ps.site_id = ${id}`), 1);

  // Appending, not replacing — the reason this is useful at all is that the
  // day usually already has something on it.
  const other = Number(psql1(
    `SELECT id FROM sites WHERE active AND lat IS NOT NULL AND id <> ${id} ORDER BY id LIMIT 1`));
  const second = await post('mgr', '/api/plan/by-sites', {
    user_id: repId, date: day, site_ids: [other], append: true,
  });
  is('a second one is added alongside', second.data.added, 1);
  is('so the day has both', psql1(
    `SELECT count(*) FROM plan_stops ps JOIN day_plans p ON p.id = ps.plan_id
      WHERE p.user_id = ${repId} AND p.plan_date = '${day}'`), 2);

  // The same practice twice is not two stops.
  const dupStop = await post('mgr', '/api/plan/by-sites', {
    user_id: repId, date: day, site_ids: [id], append: true,
  });
  is('the same practice again adds nothing', dupStop.data.added, 0);
  is('and the day still has two stops', psql1(
    `SELECT count(*) FROM plan_stops ps JOIN day_plans p ON p.id = ps.plan_id
      WHERE p.user_id = ${repId} AND p.plan_date = '${day}'`), 2);

  is('a rep cannot hand practices out',
    (await post('rep', '/api/plan/by-sites',
      { user_id: repId, date: day, site_ids: [id] })).status, 403);

  const gone = psql1("SELECT ((now() AT TIME ZONE 'America/New_York')::date - 1)::text");
  const past = await post('mgr', '/api/plan/by-sites',
    { user_id: repId, date: gone, site_ids: [id] });
  is('a day that has gone is refused', past.status, 400);

  // It is on the day, so the rep can see it.
  const plan = await get('rep', `/api/plan?date=${day}`);
  yes('the rep sees it on their route',
    ((plan.data.plan || {}).stops || []).some((x) => Number(x.id) === Number(id)));

  psql(`DELETE FROM plan_stops WHERE plan_id IN
          (SELECT id FROM day_plans WHERE user_id = ${repId} AND plan_date = '${day}');
        DELETE FROM day_plans WHERE user_id = ${repId} AND plan_date = '${day}';`);
  cleanup();

  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
}

run().catch((e) => { console.error(e); cleanup(); process.exit(1); });
