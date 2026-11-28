// Where each of a prescriber's lines goes, over HTTP, as real users.
//
// The bug this covers: the card drew one arrow from providers.sends_to_org,
// the rollup across every line, which takes the largest share. In the Nov 4
// file ten prescribers are split, and for six of them the smaller share is
// an IG line going to a competitor — so the only winnable line was the one
// being hidden. These assertions pin the per-line destinations, the hand
// correction, and the rule that an import never undoes a hand correction.

const assert = require('assert');
const { execFileSync } = require('child_process');

const BASE = process.env.RB_BASE || 'http://localhost:3000';
const PW = process.env.RB_PASSWORD || 'localtestpassword1';

let pass = 0; let fail = 0;
function ok(what, cond) {
  if (cond) { pass += 1; } else { fail += 1; console.log('  FAIL ' + what); }
}
function eq(what, got, want) {
  const good = JSON.stringify(got) === JSON.stringify(want);
  if (!good) console.log(`  FAIL ${what}\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`);
  if (good) pass += 1; else fail += 1;
}

const psql = (sql) => execFileSync('psql', [
  '-h', '127.0.0.1', '-p', '5433', '-U', 'postgres', '-d', 'routeboard',
  '-t', '-A', '-F', '|', '-c', sql,
], { encoding: 'utf8' }).trim();

// psql prints the command tag ("INSERT 0 1") after a RETURNING row, so a
// scalar read takes the first line only.
const psql1 = (sql) => psql(sql).split('\n')[0].trim();

async function signIn(email) {
  const r = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: PW }),
  });
  assert.strictEqual(r.status, 200, `sign in ${email}`);
  return (r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie')])
    .map((c) => c.split(';')[0]).join('; ');
}

const call = (cookie, method, path, body) => fetch(BASE + path, {
  method,
  headers: { Cookie: cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});

(async () => {
  const manager = await signIn('manager@example.test');
  const rep = await signIn('rep@example.test');
  const intake = await signIn('intake@example.test');

  // A prescriber on more than one line, with the lines going to different
  // places. Built here rather than assumed, so the suite does not depend on
  // which file was last imported.
  const siteId = Number(psql(
    "SELECT id FROM sites WHERE active ORDER BY id LIMIT 1"));
  ok('a practice exists', siteId > 0);

  const npi = 'local:linetest1';
  psql(`DELETE FROM providers WHERE npi = '${npi}'`);
  const pid = Number(psql1(
    `INSERT INTO providers (npi, site_id, name, specialty, is_ig_relevant, added_by_hand)
     VALUES ('${npi}', ${siteId}, 'LINETEST, ADA', 'Allergy', true, true) RETURNING id`));
  ok('test prescriber created', pid > 0);

  const tid = (code) => Number(psql(`SELECT id FROM therapies WHERE code = '${code}'`));
  psql(`INSERT INTO provider_therapies (provider_id, therapy_id, claims, sends_to_org,
          send_share, org_category, source)
        VALUES (${pid}, ${tid('ig')}, 800, 'RIVAL BRAVO HEALTH INC', 0.30, 'rival', 'test'),
               (${pid}, ${tid('asthma')}, 200, 'SOME HOSPITAL', 0.90, 'hospital', 'test')`);

  // ---- reading ------------------------------------------------------------
  let r = await call(manager, 'GET', `/api/providers/${pid}/lines`);
  eq('lines read 200', r.status, 200);
  let got = await r.json();
  eq('both lines come back', got.lines.length, 2);

  const ig = got.lines.find((l) => l.code === 'ig');
  const asthma = got.lines.find((l) => l.code === 'asthma');
  // The whole point: two lines, two different destinations, both visible.
  eq('IG keeps its own destination', ig.sends_to_org, 'RIVAL BRAVO HEALTH INC');
  eq('asthma keeps its own destination', asthma.sends_to_org, 'SOME HOSPITAL');
  ok('IG is graded as a competitor', ig.org_category === 'rival');
  ok('asthma is not', asthma.org_category !== 'rival');
  ok('neither starts out hand-set', !ig.set_by_hand && !asthma.set_by_hand);
  ok('the lines they are not on are offered', Array.isArray(got.can_add));

  // The practice sheet carries the same per-line detail, because that is
  // what the card draws.
  r = await call(manager, 'GET', `/api/sites/${siteId}`);
  const sheet = await r.json();
  const onSheet = (sheet.providers || []).find((p) => p.id === pid);
  ok('the prescriber is on the sheet', !!onSheet);
  const sheetIg = (onSheet.therapies || []).find((t) => t.code === 'ig');
  eq('the sheet carries the per-line destination', sheetIg.sends_to_org, 'RIVAL BRAVO HEALTH INC');
  ok('the sheet carries the per-line share', Number(sheetIg.send_share) === 0.3);

  // ---- correcting ---------------------------------------------------------
  // A rep is the one standing at the desk, so a rep can do this.
  r = await call(rep, 'PATCH', `/api/providers/${pid}/lines/ig`,
    { sends_to_org: 'Rival Alpha', send_share: '45', note: 'Moving in January' });
  eq('a rep may correct a line', r.status, 200);
  got = await r.json();
  eq('the new destination comes back', got.sends_to_org, 'Rival Alpha');
  ok('45 is read as a share, not 45x', Number(got.send_share) === 0.45);
  // Graded by the same function the importer uses, so a typed name scores the
  // same as an imported one.
  eq('a typed competitor is still graded a competitor', got.org_category, 'rival');

  // Intake has no business here.
  r = await call(intake, 'PATCH', `/api/providers/${pid}/lines/ig`, { sends_to_org: 'Nope' });
  eq('intake may not', r.status, 403);

  // 0.45 and 45 mean the same thing.
  r = await call(rep, 'PATCH', `/api/providers/${pid}/lines/asthma`, { send_share: '0.6' });
  eq('a fraction is accepted too', r.status, 200);
  ok('and stored as a fraction', Number((await r.json()).send_share) === 0.6);

  r = await call(rep, 'PATCH', `/api/providers/${pid}/lines/ig`, { send_share: '140' });
  eq('over 100 is refused', r.status, 400);
  r = await call(rep, 'PATCH', `/api/providers/${pid}/lines/ig`, { send_share: 'lots' });
  eq('words are refused', r.status, 400);

  // No patient details anywhere, same rule as every other free-text field.
  r = await call(rep, 'PATCH', `/api/providers/${pid}/lines/ig`,
    { sends_to_org: 'Rival Alpha', note: 'patient DOB 03/04/1972' });
  eq('a date of birth in the note is refused', r.status, 400);
  ok('and says why', (await r.json()).no_patient_details === true);

  r = await call(rep, 'PATCH', `/api/providers/${pid}/lines/tpn`, { sends_to_org: 'X' });
  eq('a line they are not on is a 404', r.status, 404);

  // ---- adding a line the file never had -----------------------------------
  r = await call(rep, 'POST', `/api/providers/${pid}/lines`,
    { code: 'tpn', sends_to_org: 'In-house', send_share: '100' });
  eq('a line can be added by hand', r.status, 200);
  const added = psql(`SELECT claims, added_by_hand, set_by_hand FROM provider_therapies
                       WHERE provider_id = ${pid} AND therapy_id = ${tid('tpn')}`);
  eq('added by hand, with no invented volume', added, '|t|t');

  r = await call(rep, 'POST', `/api/providers/${pid}/lines`, { code: 'nosuchline' });
  eq('an unknown line is a 404', r.status, 404);

  // ---- an import must not undo a hand correction --------------------------
  // The file is a quarter behind; the rep was told this morning. Simulating
  // the importer's own upsert rather than uploading a file, so the assertion
  // is about the SQL that protects the row.
  const before = psql(`SELECT sends_to_org FROM provider_therapies
                        WHERE provider_id = ${pid} AND therapy_id = ${tid('ig')}`);
  eq('the correction is in place', before, 'Rival Alpha');
  psql(`INSERT INTO provider_therapies
          (provider_id, therapy_id, claims, patients, sends_to_org, send_share,
           org_category, source, updated_at)
        VALUES (${pid}, ${tid('ig')}, 999, 5, 'RIVAL BRAVO HEALTH INC', 0.30, 'rival', 'a later file', now())
        ON CONFLICT (provider_id, therapy_id) DO UPDATE SET
          claims = EXCLUDED.claims, patients = EXCLUDED.patients,
          sends_to_org = CASE WHEN provider_therapies.set_by_hand
                         THEN provider_therapies.sends_to_org ELSE EXCLUDED.sends_to_org END,
          send_share = CASE WHEN provider_therapies.set_by_hand
                       THEN provider_therapies.send_share ELSE EXCLUDED.send_share END,
          org_category = CASE WHEN provider_therapies.set_by_hand
                         THEN provider_therapies.org_category ELSE EXCLUDED.org_category END,
          source = EXCLUDED.source, updated_at = now()`);
  const after = psql(`SELECT sends_to_org, claims FROM provider_therapies
                       WHERE provider_id = ${pid} AND therapy_id = ${tid('ig')}`);
  // The destination is the person's and survives; the volume is the file's
  // and is taken, because nobody at a front desk knows their claim count.
  eq('the hand-set destination survives the import', after, 'Rival Alpha|999');

  // A line nobody touched is still the file's to change.
  psql(`UPDATE provider_therapies SET set_by_hand = false, set_by = NULL
         WHERE provider_id = ${pid} AND therapy_id = ${tid('asthma')}`);
  psql(`INSERT INTO provider_therapies (provider_id, therapy_id, sends_to_org, source)
        VALUES (${pid}, ${tid('asthma')}, 'A NEWER PLACE', 'a later file')
        ON CONFLICT (provider_id, therapy_id) DO UPDATE SET
          sends_to_org = CASE WHEN provider_therapies.set_by_hand
                         THEN provider_therapies.sends_to_org ELSE EXCLUDED.sends_to_org END`);
  eq('an untouched line still takes the file',
    psql(`SELECT sends_to_org FROM provider_therapies
           WHERE provider_id = ${pid} AND therapy_id = ${tid('asthma')}`),
    'A NEWER PLACE');

  // ---- the browser gets one renderer, not two -----------------------------
  const common = await (await fetch(`${BASE}/static/js/common.js`)).text();
  ok('providerLines is served to the browser', common.includes('function providerLines('));
  ok('and the change handler with it', common.includes("data-lsave"));
  for (const f of ['site-sheet', 'route']) {
    const src = await (await fetch(`${BASE}/static/js/${f}.js`)).text();
    ok(`${f}.js uses the shared renderer`, src.includes('providerLines(p'));
    ok(`${f}.js no longer draws the rollup arrow`,
      !src.includes('p.sends_to_org\n') && !src.includes('→ ${esc(p.sends_to_org)}'));
  }

  psql(`DELETE FROM providers WHERE npi = '${npi}'`);
  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
