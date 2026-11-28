// Correcting what the spreadsheet got wrong.
//
// The practice list is a claims workbook, so it is wrong in ordinary ways: a
// billing company's name instead of the one on the door, a missing suite
// number, a prescriber who left in 2024. Until now the only hand edits that
// survived were tier, cadence, the visit window and a typed coordinate.
//
// The feature is editing. The thing that can break it is the importer, and
// that is most of what this suite is about: a correction that quietly reverts
// on the next upload is worse than no editing at all, because somebody fixes a
// name, sees it fixed, and finds it wrong again a month later with nothing to
// explain why. So every block here ends by re-importing the same workbook and
// asking whether the correction is still there.
//
// Needs the server on :3000, Postgres on :5433 and the demo accounts.
//
//   node test/corrections.js

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const db = require('../src/db');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
// The synthetic list by default. Set RB_FIXTURE to use any other workbook.
const FIXTURE = process.env.RB_FIXTURE || 'test/fixtures/big.xlsx';

let PASS = 0, FAIL = 0;
const ok = (l, x = '') => (PASS++, console.log(`ok    ${l.padEnd(58)} ${x}`));
const bad = (l, x = '') => (FAIL++, console.log(`FAIL  ${l.padEnd(58)} ${x}`));
const is = (l, want, got) =>
  (String(want) === String(got) ? ok(l, got) : bad(l, `got "${got}" want "${want}"`));
const yes = (l, cond, x = '') => (cond ? ok(l, x) : bad(l, x));

// --- a session, by hand ------------------------------------------------------
let COOKIE = '';

async function req(method, url, body, raw) {
  const opts = { method, headers: { cookie: COOKIE } };
  if (raw) opts.body = raw;
  else if (body !== undefined) {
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
const patch = (u, b) => req('PATCH', u, b);
const post = (u, b) => req('POST', u, b);
const del = (u) => req('DELETE', u);

async function signIn(email) {
  COOKIE = '';
  const r = await post('/api/login', { email, password: PW });
  if (r.status !== 200) throw new Error(`could not sign in as ${email}: ${JSON.stringify(r.data)}`);
}

/** Re-upload the same workbook — the thing a correction has to survive. */
async function reimport() {
  if (!fs.existsSync(FIXTURE)) return null;
  const fd = new FormData();
  fd.append('file', new Blob([fs.readFileSync(FIXTURE)]), path.basename(FIXTURE));
  const r = await req('POST', '/api/import/commit', undefined, fd);
  return r.data;
}

(async () => {
  await signIn('manager@example.test');

  // A practice with prescribers on it, picked from the data rather than
  // hard-coded: the suite has to work on whatever list is loaded.
  const target = await db.one(
    `SELECT s.id FROM sites s
      WHERE s.active AND s.n_providers > 2 AND s.addr IS NOT NULL
      ORDER BY s.n_providers DESC, s.id LIMIT 1`
  );
  const SITE = target.id;
  const before = (await get('/api/sites/' + SITE)).data;

  // ------------------------------------------------- the practice itself ---
  console.log('=== correcting a practice ===');
  {
    const name = `Sample Allergy ${Date.now() % 100000}`;
    // A different suite number each run, over a base with any previous run's
    // stripped off. Re-running this against a database it has already touched
    // must still be a real change, or the assertion tests nothing.
    const base = before.addr.replace(/(\s+Suite\s+\d+)+$/i, '');
    const addr = `${base} Suite ${100 + (Date.now() % 800)}`;
    const r = await patch('/api/sites/' + SITE, { name, addr });
    is('the name and the street change', 200, r.status);
    is('the name is what was typed', name, r.data.name);
    is('the street is what was typed', addr, r.data.addr);
    yes('and only those two count as corrections',
      JSON.stringify((r.data.corrected || []).sort()) === JSON.stringify(['addr', 'name']),
      (r.data.corrected || []).join(','));

    const row = await db.one('SELECT edited_fields FROM sites WHERE id = $1', [SITE]);
    yes('the row now says who owns those fields',
      row.edited_fields.includes('name') && row.edited_fields.includes('addr'),
      row.edited_fields.join(','));

    // The form posts every box it has. Posting the same values again must not
    // log three more edits or claim fields nobody touched — that is what stops
    // the importer updating a practice no one ever corrected.
    const again = await patch('/api/sites/' + SITE, { name, addr, city: before.city });
    is('saving the same values changes nothing', true, again.data.unchanged);
    const owned = await db.one('SELECT edited_fields FROM sites WHERE id = $1', [SITE]);
    yes('and does not claim the city as corrected',
      !owned.edited_fields.includes('city'), owned.edited_fields.join(','));
  }

  console.log('\n=== what a correction refuses ===');
  {
    is('a four-digit ZIP', 400, (await patch('/api/sites/' + SITE, { zip: '4506' })).status);
    is('a three-letter state', 400, (await patch('/api/sites/' + SITE, { state: 'ohi' })).status);
    is('a blank name', 400, (await patch('/api/sites/' + SITE, { name: '   ' })).status);
    const phi = await patch('/api/sites/' + SITE, { notes: 'spoke to the son, DOB 04/11/1958' });
    is('a date of birth in the notes', 400, phi.status);
    yes('and says why', !!phi.data.no_patient_details, phi.data.error);
  }

  console.log('\n=== who may correct what ===');
  {
    await signIn('rep@example.test');
    is('a rep may not rename a practice', 403, (await patch('/api/sites/' + SITE, { name: 'No' })).status);
    await signIn('caller@example.test');
    is('a caller may not move a practice', 403,
      (await patch('/api/sites/' + SITE, { addr: '1 Nowhere' })).status);
    await signIn('manager@example.test');
  }

  // ------------------------------- finding a practice whose address moved --
  //
  // addr_key is the practice's identity in the SOURCE FILE, and it
  // deliberately never moves: the importer matches rows to practices by it,
  // so changing it when somebody corrects an address would mean the next
  // import could not find the practice and would create a second one.
  //
  // The cost of that is a corrected practice holding a key that is no longer
  // its address — so intake typing the RIGHT address has to still find it, or
  // logging a referral creates the duplicate instead. That is what this
  // checks, and it is worth a block of its own because both failure modes end
  // the same way: a practice silently twinned, with the referrals split
  // across the two.
  console.log('\n=== finding a practice whose address moved ===');
  {
    const street = `${7000 + (Date.now() % 900)} Tylersville Rd`;
    const was = await db.one(
      'SELECT addr, addr_key, zip FROM sites WHERE id = $1', [SITE]);
    is('the address is accepted', 200,
      (await patch(`/api/sites/${SITE}`, { addr: street })).status);

    const now = await db.one('SELECT addr, addr_key FROM sites WHERE id = $1', [SITE]);
    is('the street changed', street, now.addr);
    is('and the file key did not', was.addr_key, now.addr_key);

    // Intake types the corrected address into a referral. It has to land on
    // this practice, not make a new one.
    const before = (await db.one('SELECT count(*)::int AS n FROM sites')).n;
    // The BUSINESS date, not the UTC one. new Date().toISOString() is
    // tomorrow from 7pm Eastern onwards, and the API correctly refuses a
    // referral dated in the future — so this test failed every evening and
    // passed every morning, which is the worst way for a test to be wrong.
    // Same rule the app holds itself to; see "One definition of today" in
    // the README.
    const today = (await db.one(
      "SELECT to_char(now() AT TIME ZONE 'America/New_York','YYYY-MM-DD') AS d")).d;
    const r = await post('/api/referrals', {
      received_date: today,
      duplicate_ok: true,
      new_site: { name: 'Typed The Corrected Way', addr: street, city: 'Monroe',
        zip: was.zip },
    });
    is('the referral is logged', 201, r.status);
    is('against the practice whose address it is', SITE, r.data.site_id);
    is('and no second practice was made', before,
      (await db.one('SELECT count(*)::int AS n FROM sites')).n);
    if (r.data && r.data.id) await db.query('DELETE FROM referrals WHERE id = $1', [r.data.id]);
  }

  // ----------------------------------------------------- the prescribers ---
  console.log('\n=== correcting a prescriber ===');
  let movedId = null;
  {
    const site = (await get('/api/sites/' + SITE)).data;
    const p = site.providers.find((x) => x.active !== false);
    const name = `Okafor, Chidi ${Date.now() % 1000}`;
    const r = await patch('/api/providers/' + p.id, { name, credential: 'DO' });
    is('the name changes', 200, r.status);
    is('to what was typed', name, r.data.name);
    yes('and the row says it was corrected by hand',
      r.data.edited_fields.includes('name'), r.data.edited_fields.join(','));

    // Taking somebody off has to move the practice's counts, because the
    // prescriber count feeds the tier and the opportunity score.
    const wasN = (await get('/api/sites/' + SITE)).data.n_providers;
    await patch('/api/providers/' + p.id, { active: false });
    const nowN = (await get('/api/sites/' + SITE)).data.n_providers;
    is('taking them off drops the prescriber count', wasN - 1, nowN);

    const still = (await get('/api/sites/' + SITE)).data.providers.find((x) => x.id === p.id);
    yes('they stay listed, so a wrong click can be undone', !!still && still.active === false);

    await patch('/api/providers/' + p.id, { active: true });
    is('putting them back restores the count', wasN,
      (await get('/api/sites/' + SITE)).data.n_providers);
    movedId = p.id;
  }

  console.log('\n=== moving one filed at the wrong practice ===');
  let destId = null;
  {
    const dest = await db.one(
      'SELECT id, name FROM sites WHERE active AND id <> $1 ORDER BY id LIMIT 1', [SITE]);
    destId = dest.id;
    const fromN = (await get('/api/sites/' + SITE)).data.n_providers;
    const toN = (await get('/api/sites/' + destId)).data.n_providers;

    is('moving them to nowhere is refused', 400,
      (await post(`/api/providers/${movedId}/move`, {})).status);
    const r = await post(`/api/providers/${movedId}/move`, { site_id: destId });
    is('the move lands', 200, r.status);
    is('it names where they went', dest.name, r.data.to);
    is('the practice they left is one lighter', fromN - 1,
      (await get('/api/sites/' + SITE)).data.n_providers);
    is('the one they joined is one heavier', toN + 1,
      (await get('/api/sites/' + destId)).data.n_providers);
    is('moving them where they already are is refused', 400,
      (await post(`/api/providers/${movedId}/move`, { site_id: destId })).status);
  }

  console.log('\n=== adding one the file never had ===');
  let addedId = null;
  {
    const r = await post(`/api/sites/${SITE}/providers`,
      { name: 'Reyes, Ana', credential: 'NP', specialty: 'Allergy & Immunology' });
    is('it is created', 201, r.status);
    addedId = r.data.id;
    yes('with a key the importer can never match', String(r.data.npi).startsWith('local:'), r.data.npi);
    yes('marked as the pharmacy\'s own row', r.data.added_by_hand === true);
    yes('and counted as an IG prescriber from their specialty', r.data.is_ig_relevant === true);

    is('an NPI that is not ten digits is refused', 400,
      (await post(`/api/sites/${SITE}/providers`, { name: 'Short, Npi', npi: '12345' })).status);

    // Adding somebody who already exists under their real NPI is the mistake
    // this is most likely to produce, and silently making a second copy of a
    // prescriber would double their claims across two practices.
    const real = await db.one(
      `SELECT npi FROM providers WHERE npi !~ '^local:' AND site_id <> $1 LIMIT 1`, [SITE]);
    const clash = await post(`/api/sites/${SITE}/providers`, { name: 'Copy, A', npi: real.npi });
    is('an NPI already on the list is refused', 409, clash.status);
    yes('and points at the row it is already on', !!clash.data.provider_id, clash.data.error);
  }

  // ---------------------------------------------------------- the contacts -
  console.log('\n=== contacts can be corrected, not only added ===');
  {
    const made = await post(`/api/sites/${SITE}/contacts`,
      { name: 'Marla Dent', role: 'referral coordinator' });
    is('one is added', 201, made.status);
    const cid = made.data.id;

    const r = await patch(`/api/sites/${SITE}/contacts/${cid}`,
      { role: 'office manager', phone: '937-555-0142' });
    is('the role is corrected', 'office manager', r.data.role);
    is('and the phone lands', '937-555-0142', r.data.phone);

    // A rep at the desk is who learns the coordinator left.
    await signIn('rep@example.test');
    is('a rep may correct one too', 200,
      (await patch(`/api/sites/${SITE}/contacts/${cid}`, { role: 'front desk' })).status);
    await signIn('manager@example.test');

    is('and it can be removed', 200, (await del(`/api/sites/${SITE}/contacts/${cid}`)).status);
    is('removing it twice is a 404', 404, (await del(`/api/sites/${SITE}/contacts/${cid}`)).status);
  }

  // ------------------------------------------------------------ the log ----
  console.log('\n=== every change says who made it ===');
  {
    const log = (await get(`/api/sites/${SITE}/edits`)).data;
    yes('the practice has an edit history', log.length > 0, `${log.length} entries`);
    const nameRow = log.find((e) => e.subject === 'site' && e.field === 'name');
    yes('the rename is in it', !!nameRow);
    yes('with the value it had before', !!nameRow && !!nameRow.old_value, nameRow && nameRow.old_value);
    yes('and who typed it', !!nameRow && !!nameRow.edited_by, nameRow && nameRow.edited_by);
    yes('a prescriber correction is logged against the practice',
      log.some((e) => e.subject === 'provider'));
    yes('and names the prescriber',
      log.some((e) => e.subject === 'provider' && e.provider));
    yes('a contact change is in there too', log.some((e) => e.subject === 'contact'));
  }

  // --------------------------------------------- and none of it reverts ----
  console.log('\n=== a re-import leaves every correction alone ===');
  {
    const was = (await get('/api/sites/' + SITE)).data;
    const stats = await reimport();
    if (!stats) {
      ok('no workbook to re-import here', 'skipped');
    } else {
      yes('the workbook landed', stats.ok === true, `${stats.sitesUpdated} practices updated`);
      const now = (await get('/api/sites/' + SITE)).data;
      is('the corrected name survived', was.name, now.name);
      is('the corrected street survived', was.addr, now.addr);

      const moved = await db.one('SELECT site_id FROM providers WHERE id = $1', [movedId]);
      is('the moved prescriber stayed where they were put', destId, moved.site_id);

      const added = await db.one('SELECT id, active FROM providers WHERE id = $1', [addedId]);
      yes('the hand-added prescriber is still there', !!added && added.active === true);

      // The field nobody touched still follows the file: a practice that was
      // corrected in one place must not freeze whole.
      yes('and the untouched fields still track the file',
        now.n_providers > 0 && now.zip === was.zip, `${now.n_providers} prescribers`);
    }
  }

  console.log('\n=== somebody taken off stays off ===');
  {
    const p = await db.one(
      `SELECT id FROM providers WHERE site_id = $1 AND active AND npi !~ '^local:' LIMIT 1`, [SITE]);
    await patch('/api/providers/' + p.id, { active: false });
    const stats = await reimport();
    if (!stats) {
      ok('no workbook to re-import here', 'skipped');
    } else {
      const after = await db.one(
        'SELECT active, deactivated_by_hand FROM providers WHERE id = $1', [p.id]);
      yes('the file does not put them back', after.active === false && after.deactivated_by_hand);
    }
    // Putting them back by hand hands them to the file again.
    await patch('/api/providers/' + p.id, { active: true });
    const back = await db.one('SELECT deactivated_by_hand FROM providers WHERE id = $1', [p.id]);
    yes('and putting them back returns them to the file', back.deactivated_by_hand === false);
  }


  // Put the list back. Anything left deactivated by hand, or added by it,
  // turns up as a missing or extra prescriber in a suite three files away,
  // which is a baffling failure a long way from its cause.
  //
  // Which practices are affected has to be read *first*: both statements below
  // change who is on a practice, and after them there is nothing left to ask.
  // And both change the practice's summary counts, so the rollup has to run —
  // without it `sites.n_providers` is left one too high, and the next run of
  // this suite reads a prescriber count that does not match the prescribers.
  // That is exactly how this was found.
  const touched = await db.many(
    `SELECT DISTINCT site_id FROM providers
      WHERE npi ~ '^local:' OR deactivated_by_hand`);
  await db.query(
    `UPDATE providers SET active = TRUE, deactivated_by_hand = FALSE
      WHERE deactivated_by_hand AND npi !~ '^local:'`);
  await db.query(`DELETE FROM providers WHERE npi ~ '^local:'`);
  if (touched.length) {
    await require('../src/rollup').rollup(touched.map((r) => r.site_id));
  }
  console.log(`\npassed ${PASS}   failed ${FAIL}`);
  await db.pool.end();
  process.exit(FAIL ? 1 : 0);
})().catch(async (e) => {
  console.error(e);
  try { await db.pool.end(); } catch { /* already closed */ }
  process.exit(1);
});
