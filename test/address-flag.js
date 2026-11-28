// A rep saying the listed address is wrong.
//
// This is the replacement for a rule that let an arrival overwrite a
// practice's coordinates. That rule answered the wrong question: reps kept
// finding practices that were not where the list said, and it responded by
// moving the pin to wherever the rep stood — which makes a wrong address look
// like a confirmed one. The November cleanup turned up practices listed at a
// doctor's house, at a hospital with no such office in it, and at a
// competitor's building. No GPS fix sorts any of those out.
//
// So the two halves tested here:
//
//   nothing a rep's phone reports moves a practice, however good the fix
//   a rep can say so in a sentence, and it lands in front of a manager
//
// And the part that is easy to get wrong: the report is append-only. Closing
// one keeps it, because a practice flagged again a month after somebody
// closed it is the strongest signal in the system.
//
//   node test/address-flag.js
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
const ok = (m, x = '') => { console.log(`ok    ${m.padEnd(56)} ${x}`); pass += 1; };
const bad = (m, x = '') => { console.log(`FAIL  ${m.padEnd(56)} ${x}`); fail += 1; };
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
const get = async (who, p) => {
  const r = await fetch(`${BASE}${p}`, { headers: { cookie: jars[who] } });
  return { status: r.status, data: await r.json().catch(() => null) };
};
const post = async (who, p, body) => {
  const r = await fetch(`${BASE}${p}`, {
    method: 'POST',
    headers: { cookie: jars[who], 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  return { status: r.status, data: await r.json().catch(() => null) };
};

let siteId = null;
let repId = null;

function cleanup() {
  if (siteId) psql(`DELETE FROM site_address_flags WHERE site_id = ${siteId};`);
  psql(`DELETE FROM notifications WHERE kind = 'address_flag';`);
}

async function run() {
  await login('rep', 'rep@example.test');
  await login('mgr', 'manager@example.test');

  repId = psql1("SELECT id FROM users WHERE active AND role = 'rep' ORDER BY id LIMIT 1");
  siteId = psql1('SELECT id FROM sites WHERE active AND lat IS NOT NULL ORDER BY id LIMIT 1');
  if (!siteId) { bad('fixtures', 'no sites with coordinates'); return; }
  cleanup();

  const before = psql1(
    `SELECT lat::text || ',' || lng::text || ',' || coalesce(geo_source,'-')
       FROM sites WHERE id = ${siteId}`);

  // ------------------------------------------------- raising one ----------
  console.log('\n=== a rep reports a wrong address ===');

  const r = await post('rep', `/api/sites/${siteId}/address-flag`, {
    kind: 'someone_else',
    note: 'This is a dentist. No sign of them anywhere in the building.',
    lat: 39.3, lng: -84.4, accuracy_m: 9,
  });
  is('the report is accepted', r.status, 201);
  is('and it keeps what the rep picked', r.data && r.data.kind, 'someone_else');
  yes('and what they wrote', !!(r.data && /dentist/.test(r.data.note || '')));
  is('and who said it', r.data && r.data.raised_by, repId);
  yes('and it is open', !!(r.data && r.data.resolved_at === null));

  // The whole point of removing the old rule.
  is('the practice is not moved by it', psql1(
    `SELECT lat::text || ',' || lng::text || ',' || coalesce(geo_source,'-')
       FROM sites WHERE id = ${siteId}`), before);

  // A bare report is valid: a rep outside a house at 4pm with one bar will
  // not fill in a form.
  const bare = await post('rep', `/api/sites/${siteId}/address-flag`, {});
  is('a report with nothing filled in is still accepted', bare.status, 201);
  is('and defaults to the catch-all', bare.data && bare.data.kind, 'other');

  // Garbage in the kind field is not a 500 and is not stored.
  const junk = await post('rep', `/api/sites/${siteId}/address-flag`, { kind: 'nonsense' });
  is('an unknown kind falls back rather than failing', junk.status, 201);
  is('and is stored as the catch-all', junk.data && junk.data.kind, 'other');

  const gone = await post('rep', '/api/sites/99999999/address-flag', {});
  is('a practice that does not exist is a 404', gone.status, 404);

  // ------------------------------------------------- the manager's queue --
  console.log('\n=== it lands in front of a manager ===');

  const q = await get('mgr', '/api/address-flags');
  is('the queue reads', q.status, 200);
  const mine = (q.data || []).filter((f) => String(f.site_id) === String(siteId));
  is('all three reports are open in it', mine.length, 3);
  const first = mine[0];
  yes('oldest first', first && first.kind === 'someone_else');
  yes('it names the practice', !!(first && first.site_name));
  yes('it names who reported it', !!(first && first.raised_by_name));
  yes('and how far from the listed address the rep was',
    !!(first && typeof first.meters_from_site === 'number'));

  const notes = psql1(
    `SELECT count(*) FROM notifications WHERE kind = 'address_flag'`);
  yes('managers were told', Number(notes) > 0, `${notes} notice(s)`);

  // A rep has no business reading or closing the queue.
  is('a rep cannot read the queue', (await get('rep', '/api/address-flags')).status, 403);
  is('a rep cannot close a report',
    (await post('rep', `/api/address-flags/${first.id}/resolve`, {})).status, 403);

  // ------------------------------------------------- closing one ----------
  console.log('\n=== closing one keeps it ===');

  const done = await post('mgr', `/api/address-flags/${first.id}/resolve`,
    { resolution: 'Suite number was missing. Corrected.' });
  is('the manager closes it', done.status, 200);
  yes('it is marked resolved', !!(done.data && done.data.resolved_at));
  yes('with the reason', !!(done.data && /Suite/.test(done.data.resolution || '')));

  is('the row still exists', psql1(
    `SELECT count(*) FROM site_address_flags WHERE id = ${first.id}`), 1);
  is('and the note it was raised with is intact', psql1(
    `SELECT note FROM site_address_flags WHERE id = ${first.id}`),
  'This is a dentist. No sign of them anywhere in the building.');

  const q2 = await get('mgr', '/api/address-flags');
  is('it is out of the open queue',
    (q2.data || []).filter((f) => String(f.id) === String(first.id)).length, 0);

  is('closing it twice is a 404, not a second close',
    (await post('mgr', `/api/address-flags/${first.id}/resolve`, {})).status, 404);

  // ------------------------------------------------- the practice sheet ---
  console.log('\n=== the practice keeps the whole history ===');

  const hist = await get('mgr', `/api/sites/${siteId}/address-flags`);
  is('the practice lists every report ever made', (hist.data || []).length, 3);
  const closed = (hist.data || []).find((f) => String(f.id) === String(first.id));
  yes('including the closed one', !!closed);
  yes('and who closed it', !!(closed && closed.resolved_by_name));

  // A rep looking at the practice sheet sees them too — they are the ones who
  // need to know somebody has already reported it.
  is('a rep can read a practice\'s reports',
    (await get('rep', `/api/sites/${siteId}/address-flags`)).status, 200);

  cleanup();
  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
}

run().catch((e) => { console.error(e); cleanup(); process.exit(1); });
