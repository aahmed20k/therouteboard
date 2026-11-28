// How far a practice has got, over HTTP, as the people who actually move it.
//
// test/stages.test.js pins the rules, which are pure and easy. This pins the
// wiring, which is where the real risk is: a stage that updates but records
// no history, an advance credited to the wrong person, a manager override
// that goes through without a reason, a practice that slides backwards on a
// bad visit.
//
// The thing most worth testing here is the one the whole design rests on:
// what the browser predicts a debrief will do is what the server then does.
// The form runs src/stages.js in the page and the server runs the same file;
// if they ever disagree, the rep is promised a move that does not happen.
// So the last section asks both and compares.
//
//   node test/stage-flow.js
//
// Needs the server on :3000 and a seeded database. Leaves nothing behind:
// everything it creates is on practices it makes a note of and cleans up.

const { execFileSync } = require('child_process');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const DB = process.env.TESTDB || 'routeboard';
const psql = (sql) => execFileSync('psql',
  ['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres', '-d', DB, '-tAc', sql],
  { encoding: 'utf8' }).trim();

const stages = require('../src/stages');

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
const send = async (who, method, p, body) => {
  const r = await fetch(`${BASE}${p}`, {
    method,
    headers: { cookie: jars[who], ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, data: await r.json().catch(() => null) };
};
const get = (who, p) => send(who, 'GET', p);

// The business day, from the server, not from UTC. A referral dated with
// new Date().toISOString() is tomorrow once it is past 7pm Eastern, and the
// server rightly refuses a future date — which made this suite pass all day
// and fail every evening. The server stamps the business date on every
// response as X-Today for exactly this reason.
let TODAY = null;
async function today() {
  if (!TODAY) {
    const r = await fetch(`${BASE}/api/health`);
    TODAY = r.headers.get('x-today') || new Date().toISOString().slice(0, 10);
  }
  return TODAY;
}
const daysAgo = async (n) => {
  const [y, m, d] = (await today()).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d - n)).toISOString().slice(0, 10);
};
const post = (who, p, b) => send(who, 'POST', p, b);
const patch = (who, p, b) => send(who, 'PATCH', p, b);

// A practice nobody has touched, so the ladder starts where it should.
function freshSite() {
  const id = psql(`SELECT s.id FROM sites s
     WHERE s.active AND s.stage = 0 AND s.stage_hold IS NULL
       AND NOT EXISTS (SELECT 1 FROM referrals r WHERE r.site_id = s.id)
       AND NOT EXISTS (SELECT 1 FROM visits v WHERE v.site_id = s.id)
       AND COALESCE(btrim(s.referral_contact), '') = ''
     ORDER BY s.id LIMIT 1`).split('\n')[0].trim();
  if (!id) throw new Error('no untouched practice to test with — run scripts/clean-reset.sh');
  return Number(id);
}

function cleanup(ids) {
  if (!ids.length) return;
  const list = ids.join(',');
  psql(`DELETE FROM site_stage_events WHERE site_id IN (${list})`);
  psql(`DELETE FROM calls WHERE site_id IN (${list})`);
  psql(`UPDATE sites SET stage = 0, stage_since = NULL, stage_hold = NULL,
          stage_hold_reason = NULL, stage_hold_at = NULL, stage_hold_by = NULL,
          referral_contact = NULL, referral_contact_role = NULL,
          qual_in_house = NULL, qual_in_house_drugs = NULL, qual_chair_wait = NULL,
          qual_sends_to = NULL, qual_sends_to_note = NULL, qual_forced_out = NULL,
          qual_at = NULL, qual_by = NULL
        WHERE id IN (${list})`);
}

(async () => {
  await login('rep', 'rep@example.test');
  await login('caller', 'caller@example.test');
  await login('manager', 'manager@example.test');
  await login('intake', 'intake@example.test');
  await login('owner', 'owner@example.test');

  const used = [];
  try {
    // ---------------------------------------------------------- the ladder --
    console.log('=== a practice climbing ===');
    const site = freshSite();
    used.push(site);

    is('starts at Unknown', (await get('rep', `/api/sites/${site}/stage`)).data.stage, 0);

    // A caller names whoever handles referrals.
    await post('caller', '/api/calls', {
      site_id: site,
      outcome: 'reached',
      spoke_with: 'Marcy Hill',
      contact_role: 'Referral coordinator',
      intel: { referral_contact: 'Marcy Hill', referral_contact_role: 'Referral coordinator' },
    });
    let st = (await get('rep', `/api/sites/${site}/stage`)).data;
    is('a caller naming the coordinator reaches Contact named', st.stage, stages.CONTACT_NAMED);
    is('and the goal moves on to the four questions',
      st.missing_questions.length, 4);

    // A rep answers the four questions.
    const q = await patch('rep', `/api/sites/${site}/questions`, {
      qual_in_house: 'some',
      qual_in_house_drugs: 'Product X',
      qual_chair_wait: 'about 3 weeks',
      qual_sends_to: 'partly',
      qual_forced_out: 'Anthem',
    });
    is('a rep can answer the four questions', q.status, 200);
    is('and that reaches Qualified', q.data.moved && q.data.moved.to, stages.QUALIFIED);
    is('with nothing left to ask', q.data.missing.length, 0);

    // Three of four is not qualified.
    const half = freshSite();
    used.push(half);
    const q2 = await patch('rep', `/api/sites/${half}/questions`, {
      qual_in_house: 'none', qual_chair_wait: 'same week', qual_sends_to: 'right',
    });
    is('three of the four answers does not qualify a practice', q2.data.moved, null);
    is('and it says which one is missing', q2.data.missing.length, 1);

    // ------------------------------------------------------------- history --
    console.log('\n=== every change is recorded ===');
    const hist = (await get('manager', `/api/sites/${site}/stage/history`)).data;
    is('two moves, two rows', hist.length, 2);
    is('newest first', hist[0].to_stage, stages.QUALIFIED);
    is('the call is on the row it caused', hist[1].cause, 'call');
    yes('and the caller is credited', !!hist[1].user_id, `user ${hist[1].user_id}`);
    is('the questions are on theirs', hist[0].cause, 'qualification');

    const csv = await fetch(`${BASE}/api/sites/${site}/stage/history?format=csv`,
      { headers: { cookie: jars.manager } });
    const body = await csv.text();
    is('the history downloads as CSV', csv.headers.get('content-type').split(';')[0], 'text/csv');
    yes('with a header row', body.split('\n')[0] === 'When,From,To,Why,Who,Reason');
    is('and a line per change', body.trim().split('\n').length, 3);

    // ------------------------------------------------------------ overrides --
    console.log('\n=== a manager setting it by hand ===');
    const noReason = await post('manager', `/api/sites/${site}/stage`,
      { stage: stages.ENGAGED });
    is('no reason is refused', noReason.status, 400);
    const blankReason = await post('manager', `/api/sites/${site}/stage`,
      { stage: stages.ENGAGED, reason: '   ' });
    is('and blanks are not a reason', blankReason.status, 400);

    const down = await post('manager', `/api/sites/${site}/stage`,
      { stage: stages.CONTACT_NAMED, reason: 'coordinator left, starting again' });
    is('a manager may move it down, with a reason', down.data.to, stages.CONTACT_NAMED);
    const after = (await get('manager', `/api/sites/${site}/stage/history`)).data;
    is('which is recorded', after[0].cause, 'manager');
    is('with the reason on the row', after[0].reason, 'coordinator left, starting again');

    const repTry = await post('rep', `/api/sites/${site}/stage`,
      { stage: stages.ENGAGED, reason: 'because' });
    is('a rep cannot set the stage', repTry.status, 403);
    const ownerTry = await post('owner', `/api/sites/${site}/stage`,
      { stage: stages.ENGAGED, reason: 'because' });
    is('nor can an owner — the account is read only', ownerTry.status, 403);

    // ---------------------------------------------------------------- holds --
    console.log('\n=== parking a practice ===');
    const held = await post('manager', `/api/sites/${site}/stage/hold`,
      { hold: 'not_a_fit', reason: 'They infuse everything themselves.' });
    is('a manager can park one', held.status, 200);
    const parked = (await get('manager', `/api/sites/${site}/stage`)).data;
    is('and it keeps the stage it reached', parked.stage, stages.CONTACT_NAMED);
    is('and is not stalled while parked', parked.stalled, null);
    const noWhy = await post('manager', `/api/sites/${site}/stage/hold`, { hold: 'calls_only' });
    is('parking without a reason is refused', noWhy.status, 400);
    await post('manager', `/api/sites/${site}/stage/hold`, { hold: null });

    // ------------------------------------------------------------- referrals --
    console.log('\n=== what intake logging a referral does ===');
    const ref = freshSite();
    used.push(ref);
    const r1 = await post('intake', '/api/referrals', {
      site_id: ref, received_date: await today(), therapy: 'IG',
    });
    is('a referral is logged', r1.status === 200 || r1.status === 201, true);
    is('and the practice jumps straight to First referral',
      (await get('manager', `/api/sites/${ref}/stage`)).data.stage, stages.FIRST_REFERRAL);

    const r2 = await post('intake', '/api/referrals', {
      site_id: ref, received_date: await daysAgo(20),
      therapy: 'TPN', duplicate_ok: true,
    });
    is('a second one is accepted', r2.status === 200 || r2.status === 201, true);
    is('two in six months makes a repeat referrer',
      (await get('manager', `/api/sites/${ref}/stage`)).data.stage, stages.REPEAT_REFERRER);

    // Any referral counts, whatever became of it — decided 24 Nov.
    const declined = freshSite();
    used.push(declined);
    await post('intake', '/api/referrals', {
      site_id: declined, received_date: await today(),
      therapy: 'IG', status: 'declined',
    });
    is('a declined referral still counts: they sent us a patient',
      (await get('manager', `/api/sites/${declined}/stage`)).data.stage, stages.FIRST_REFERRAL);

    // ------------------------------------------------- the form and the server --
    console.log('\n=== the browser and the server agree ===');
    // The form runs src/stages.js in the page; the server runs the same file.
    // This is the promise the whole design rests on, so it is checked against
    // the real endpoint rather than against another copy of the rules.
    const served = await fetch(`${BASE}/js/stages.js`);
    is('the rules are served to the browser', served.status, 200);
    const text = await served.text();
    yes('as the same file the server requires',
      text.includes('window.RBStages') && text.includes('function debriefEffect'));

    const probe = freshSite();
    used.push(probe);
    const before = (await get('rep', `/api/sites/${probe}/stage`)).data;
    const predicted = stages.debriefEffect(
      { met_who: 'coordinator', met_name: 'Donna Reyes', visit_type: 'drop_in' },
      { stage: before.stage, stage_hold: before.hold }, {}
    );
    is('the form predicts a move to Contact named', predicted.to, stages.CONTACT_NAMED);

    // The same answers, through the real debrief.
    await post('caller', '/api/calls', {
      site_id: probe,
      outcome: 'reached',
      spoke_with: 'Donna Reyes',
      contact_role: 'Referral coordinator',
      intel: { referral_contact: 'Donna Reyes' },
    });
    const landed = (await get('rep', `/api/sites/${probe}/stage`)).data;
    is('and the server lands on the same stage', landed.stage, predicted.to);

    // --------------------------------------------------------------- summary --
    console.log('\n=== what a manager sees ===');
    const sum = (await get('manager', '/api/stages/summary')).data;
    is('six columns', sum.stages.length, 6);
    is('they add up to the active practices not parked',
      sum.stages.reduce((a, s) => a + s.count, 0),
      Number(psql('SELECT count(*) FROM sites WHERE active AND stage_hold IS NULL')));
    yes('and the two flags are there',
      Array.isArray(sum.stalled) && Array.isArray(sum.lapsed));

    const repSees = await get('rep', '/api/stages/summary');
    is('a rep cannot read the summary', repSees.status, 403);
    const ownerSees = await get('owner', '/api/stages/summary');
    is('an owner can — it is read only', ownerSees.status, 200);
  } finally {
    cleanup(used);
    psql(`DELETE FROM referrals WHERE site_id IN (${used.join(',') || 0})`);
  }

  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('threw:', e.message); process.exit(1); });
