// The debrief, asked once instead of three times.
//
// The old form asked the same thing in three places — a stance ("never got
// in front of anyone"), who you spoke with ("office closed / no access"),
// and how it went ("could not get in front of anyone"). A rep in a car park
// answered one question three ways and the app kept three fields that could
// contradict each other.
//
// 2.0 asks who you got in front of, and derives the rest. The two things
// worth proving are that the new answers reach their own columns, and that
// the derived values still drive everything written against the old form —
// the revisit date, the intake notice, the outcome the points rules read.
//
// And one that matters more than either: a visit logged before any of this
// existed is left exactly as it was. Rule 1 says migrations only add, and
// the mapping of the old three answers onto the new one was considered and
// rejected, because a guess fed into the decision-maker points rule awards
// points backwards.
//
//   node test/debrief-v2.js

const { execFileSync } = require('child_process');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const DB = process.env.TESTDB || 'routeboard';
const psql = (sql) => execFileSync('psql',
  ['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres', '-d', DB, '-tAc', sql],
  { encoding: 'utf8' }).trim();
const psql1 = (sql) => psql(sql).split('\n')[0].trim();

let pass = 0, fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(54)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(54)} ${extra}`); fail++; };
const yes = (m, cond, extra = '') => (cond ? ok(m, extra) : bad(m, extra));
const eqq = (m, got, want) =>
  (String(got) === String(want) ? ok(m, got) : bad(m, `got "${got}" want "${want}"`));

async function session(email) {
  const r = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: PW }),
  });
  if (!r.ok) throw new Error(`login ${email}: ${r.status}`);
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  return async (method, url, body) => {
    const res = await fetch(BASE + url, {
      method,
      headers: { cookie, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let json = null;
    try { json = await res.json(); } catch (e) { json = null; }
    return { status: res.status, body: json };
  };
}

// A visit in progress at a practice, ready to be ended with a debrief.
async function startVisit(api, siteId) {
  const r = await api('POST', '/api/encounters', { site_id: siteId });
  if (!r.body || !r.body.encounter) throw new Error(`start: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.encounter.id;
}

(async () => {
  const repEmail = psql1("select email from users where role = 'rep' and active order by id limit 1");
  const repId = psql1("select id from users where role = 'rep' and active order by id limit 1");
  const sites = psql(`select id from sites where active and lat is not null
                       order by id limit 4`).split('\n').map(Number);

  // An old-form visit, written as the old code wrote them: answers in the
  // jsonb blob, none of the 2.0 columns set.
  psql(`delete from visits where user_id = ${repId};`);
  psql(`insert into visits (site_id, user_id, status, outcome, checked_in_at,
                            duration_seconds, meters_from_site, contact_name, debrief)
        values (${sites[0]}, ${repId}, 'complete', 'staff', now() - interval '20 days',
                1500, 40, 'Marcy',
                '{"how_it_went":"Well","practice_stance":"interested"}'::jsonb)`);
  const oldId = psql1(`select id from visits where user_id = ${repId} order by id desc limit 1`);

  const rep = await session(repEmail);

  // ---- the new form -----------------------------------------------------
  {
    const enc = await startVisit(rep, sites[1]);
    const miss = await rep('POST', `/api/encounters/${enc}/end`, {
      met_who: 'coordinator',   // no "went"
      next_step: 'revisit',
    });
    eqq('the form will not save without how it went', miss.status, 400);
    yes('and says so plainly', /how did it go/i.test((miss.body || {}).error || ''),
      (miss.body || {}).error);

    const nonsense = await rep('POST', `/api/encounters/${enc}/end`, {
      met_who: 'the postman', went: 'good',
    });
    eqq('an answer that is not an answer is refused', nonsense.status, 400);

    const done = await rep('POST', `/api/encounters/${enc}/end`, {
      met_who: 'prescriber',
      met_name: 'Dr Patel',
      went: 'good',
      caller_info: 'partly',
      caller_info_note: 'the coordinator has changed',
      unanswered: 'how long a benefits check takes',
      next_step: 'revisit',
    });
    eqq('the new form saves', done.status, 200);

    const v = psql1(`select met_who || '|' || went || '|' || caller_info || '|' || next_step
                       from visits where id = (select max(id) from visits where user_id = ${repId})`);
    eqq('the answers are in their own columns', v, 'prescriber|good|partly|revisit');
    eqq('and the name with them',
      psql1(`select met_name from visits where id = (select max(id) from visits where user_id = ${repId})`),
      'Dr Patel');
    eqq('and what could not be answered',
      psql1(`select unanswered from visits where id = (select max(id) from visits where user_id = ${repId})`),
      'how long a benefits check takes');

    // The derived half. Nothing downstream was rewritten to understand the
    // new form, so the old fields have to come out right or the points
    // rules, the revisit date and the intake notice all quietly stop.
    eqq('the outcome the points rules read is derived',
      psql1(`select outcome from visits where id = (select max(id) from visits where user_id = ${repId})`),
      'prescriber');
    eqq('and the stance that sets the revisit date',
      psql1(`select debrief->>'practice_stance' from visits
              where id = (select max(id) from visits where user_id = ${repId})`),
      'interested');
    yes('so a revisit date was set',
      psql1(`select next_visit_due is not null from visits
              where id = (select max(id) from visits where user_id = ${repId})`) === 't');
  }

  // ---- "they have a patient" still reaches intake ------------------------
  {
    const enc = await startVisit(rep, sites[2]);
    const r = await rep('POST', `/api/encounters/${enc}/end`, {
      met_who: 'coordinator', went: 'good', next_step: 'has_patient',
    });
    eqq('a patient waiting saves', r.status, 200);
    eqq('and reads as that stance downstream',
      psql1(`select debrief->>'practice_stance' from visits
              where id = (select max(id) from visits where user_id = ${repId})`),
      'has_patient');
    eqq('with no revisit date invented',
      psql1(`select next_visit_due is null from visits
              where id = (select max(id) from visits where user_id = ${repId})`), 't');

    // And the part that makes it worth asking: somebody at the practice
    // said out loud they had a patient to send, so intake has to find out.
    // Before this the app noticed the sentence and nothing noticed when
    // nothing ever turned up.
    eqq('the practice is marked as expecting to send one',
      psql1(`select expects_referral_at is not null from sites where id = ${sites[2]}`), 't');
    const waiting = psql1(
      `select count(*) from sites
        where expects_referral_at is not null
          and not exists (select 1 from referrals r
                           where r.site_id = sites.id
                             and r.received_date >= expects_referral_at::date)`);
    yes('and it is on the list intake works from', Number(waiting) >= 1, waiting);
  }

  // ---- nobody, which used to be three answers ----------------------------
  {
    const enc = await startVisit(rep, sites[3]);
    const r = await rep('POST', `/api/encounters/${enc}/end`, {
      met_who: 'nobody', went: 'poor',
    });
    eqq('getting in front of nobody is one answer now', r.status, 200);
    eqq('and reads as a closed door',
      psql1(`select outcome from visits where id = (select max(id) from visits where user_id = ${repId})`),
      'closed');
    eqq('with the stance to match',
      psql1(`select debrief->>'practice_stance' from visits
              where id = (select max(id) from visits where user_id = ${repId})`),
      'no_access');
  }

  // ---- no patient details, in the new boxes either -----------------------
  {
    const enc = await startVisit(rep, sites[0]);
    const r = await rep('POST', `/api/encounters/${enc}/end`, {
      met_who: 'coordinator', went: 'ok',
      unanswered: 'when does Margaret Oliphant, DOB 04/11/1951, start her IVIG',
    });
    eqq('a patient named in the new free text is refused', r.status, 400);
    yes('and the rep is told why', !!(r.body || {}).no_patient_details);
    // and the visit is still open, so nothing was lost
    const still = await rep('GET', '/api/encounters/current');
    yes('with the visit still open to fix', !!(still.body && still.body.encounter));
    await rep('POST', `/api/encounters/${enc}/abandon`, { reason: 'test' });
  }

  // ---- the old visit is exactly as it was --------------------------------
  const oldRow = psql1(`select coalesce(met_who,'-') || '|' || coalesce(went,'-') || '|'
                          || coalesce(next_step,'-') || '|' || (debrief->>'how_it_went')
                          || '|' || outcome
                          from visits where id = ${oldId}`);
  eqq('a visit from before 2.0 is untouched', oldRow, '-|-|-|Well|staff');

  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
