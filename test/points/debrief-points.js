// What a 2.0 debrief is worth.
//
// The old form had a free-text "who did you speak with" that the rep typed a
// role into, and that typed role is what the decision-maker rule reads. 2.0
// replaced it with four buttons and stopped sending contact_role at all, so
// the rule read null and the largest per-visit award silently stopped
// firing. Nothing failed: the visit saved, the debrief saved, and the
// ledger was ten points lighter than the screen had promised.
//
// So this file checks the money, not the form: that a visit logged on the
// new buttons lands the same ledger rows an old-form visit with the same
// facts would have, and that the preview the rep is shown before they press
// Save is the same arithmetic the ledger does afterwards — not a second
// copy of the rules on the phone that drifts the first time somebody edits
// a rule in the editor.
//
//   node test/debrief-points.js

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

// A visit that will verify: inside the fence, over ten minutes, written up.
async function visitAt(api, repId, siteId, body) {
  const r = await api('POST', '/api/encounters', { site_id: siteId });
  const id = r.body && r.body.encounter && r.body.encounter.id;
  if (!id) throw new Error(`start: ${r.status} ${JSON.stringify(r.body)}`);
  psql(`update visits set started_at = now() - interval '24 minutes',
          meters_from_site = 40 where id = ${id}`);
  const end = await api('POST', `/api/encounters/${id}/end`, body);
  return { id, end };
}

const ledger = (visitId) => psql(
  `select rule_key || '=' || points from pts_ledger
    where source_type = 'visit' and source_id = ${visitId} and reverses_id is null
    order by rule_key`
).split('\n').filter(Boolean).join(' ');

(async () => {
  const repEmail = psql1("select email from users where role='rep' and active order by id limit 1");
  const repId = psql1("select id from users where role='rep' and active order by id limit 1");
  const sites = psql(`select id from sites where active and lat is not null
                       order by id limit 6`).split('\n').map(Number);

  // Tier A on the first, so there is a second award to tell apart from the
  // first, and tier B on the second so its absence is a fact and not a gap.
  psql(`update sites set tier = 'A' where id = ${sites[0]}`);
  psql(`update sites set tier = 'B' where id in (${sites[1]}, ${sites[2]}, ${sites[3]}, ${sites[4]})`);
  psql(`delete from pts_ledger where user_id = ${repId};
        delete from visits where user_id = ${repId};`);

  const rep = await session(repEmail);

  // ---- the award the new form was dropping -------------------------------
  {
    const { id, end } = await visitAt(rep, repId, sites[0], {
      met_who: 'prescriber', met_name: 'Dr Patel', went: 'good', next_step: 'revisit',
    });
    eqq('a 2.0 visit saves', end.status, 200);
    eqq('and earns what the practice and the person are worth',
      ledger(id), 'decision_maker_met=10 visit_a_tier=5 visit_verified=5');
    eqq('with the role the buttons mean written down',
      psql1(`select contact_role from visits where id = ${id}`), 'physician');
  }

  // ---- a coordinator is a decision-maker; the front desk is not ----------
  {
    const { id } = await visitAt(rep, repId, sites[1], {
      met_who: 'coordinator', met_name: 'Dana', went: 'ok', next_step: 'revisit',
    });
    eqq('the referral coordinator counts, on a B-tier practice',
      ledger(id), 'decision_maker_met=10 visit_verified=5');
  }
  {
    const { id } = await visitAt(rep, repId, sites[2], {
      met_who: 'front_desk', went: 'poor', next_step: 'revisit',
    });
    eqq('the front desk does not', ledger(id), 'visit_verified=5');
  }

  // A locked door. "Couldn't get in" ends the visit in one tap, with no
  // debrief, and it earns nothing — not because of the answer but because
  // the visit never verified: nobody stands at a closed door for ten
  // minutes. Worth pinning, because the one-tap button writes a complete
  // visit like any other and a rule that paid for it would pay for giving up.
  {
    const r = await rep('POST', '/api/encounters', { site_id: sites[0] });
    const id = r.body.encounter.id;
    psql(`update visits set started_at = now() - interval '2 minutes',
            meters_from_site = 30 where id = ${id}`);
    await rep('POST', `/api/encounters/${id}/end`, {
      met_who: 'nobody', went: 'poor', next_step: 'revisit',
    });
    eqq('a locked door earns nothing', ledger(id), '');
  }

  // The office manager is the one the two eras disagree about. The old
  // free-text role went through a pattern that matches "office manager", so
  // typing it earned the award; the 2.0 spec says the prescriber and the
  // referral coordinator are the two that count. The button wins.
  {
    const { id } = await visitAt(rep, repId, sites[3], {
      met_who: 'office_manager', met_name: 'Carol', went: 'ok', next_step: 'revisit',
    });
    eqq('nor does the office manager, on the 2.0 form', ledger(id), 'visit_verified=5');
    eqq('though who was met is still written down',
      psql1(`select contact_role from visits where id = ${id}`), 'office manager');
  }

  // And a visit from before the buttons existed still reads the way it did.
  // The pattern is not gone, it is second in line.
  {
    const old = psql1(
      `insert into visits (site_id, user_id, status, outcome, checked_in_at,
                           duration_seconds, meters_from_site, contact_role, debrief)
       values (${sites[4]}, ${repId}, 'complete', 'staff', now() - interval '40 days',
               1500, 40, 'office manager', '{"how_it_went":"Well"}'::jsonb)
       returning id`);
    const rules = require('../../src/points/rules');
    const verdict = rules.metDecisionMaker({ contact_role: 'office manager' });
    yes('an old typed "office manager" still counts, as it always did',
      verdict.awards.length === 1, `visit ${old}`);
    const tapped = rules.metDecisionMaker({
      met_who: 'office_manager', contact_role: 'office manager',
    });
    yes('and the same words from a button do not', tapped.awards.length === 0);
  }

  // ---- the same practice twice inside a month ----------------------------
  //
  // Getting past the desk is paid once per practice per 30 days. The second
  // conversation is worth having; it is not worth paying for again.
  {
    const { id } = await visitAt(rep, repId, sites[0], {
      met_who: 'coordinator', met_name: 'Dana', went: 'good', next_step: 'revisit',
    });
    eqq('the second visit this month gets the visit, not the desk again',
      ledger(id), 'visit_a_tier=5 visit_verified=5');
  }

  // ---- the preview the rep is shown --------------------------------------
  //
  // One source of truth. The phone asks the server what this visit is about
  // to earn, and the server answers by running the rules the ledger runs,
  // with the fence from settings, the rule values from the editor, the caps
  // already used today and the 30-day window all taken into account.
  {
    const r = await rep('POST', '/api/encounters', { site_id: sites[3] });
    const id = r.body.encounter.id;
    psql(`update visits set started_at = now() - interval '24 minutes',
            meters_from_site = 40 where id = ${id}`);
    psql(`update sites set tier = 'A' where id = ${sites[3]}`);

    const p = await rep('GET', `/api/points/preview/visit/${id}?met_who=prescriber`);
    eqq('the preview answers', p.status, 200);
    yes('it says the visit will verify', p.body.verified === true);
    eqq('and totals what the ledger will write', p.body.total, 20);
    eqq('itemised, in the words of the rules',
      (p.body.bits || []).map((b) => `${b.label}+${b.points}`).join(' '),
      'Verified visit+5 Tier A practice+5 Decision-maker met+10');

    const d = await rep('GET', `/api/points/preview/visit/${id}?met_who=front_desk`);
    eqq('the front desk previews lower', d.body.total, 10);

    // What the rep is promised is what the rep is paid.
    const end = await rep('POST', `/api/encounters/${id}/end`, {
      met_who: 'prescriber', met_name: 'Dr Rao', went: 'good', next_step: 'revisit',
    });
    eqq('the visit saves', end.status, 200);
    eqq('and the ledger agrees with the preview',
      psql1(`select coalesce(sum(points),0) from pts_ledger
               where source_type='visit' and source_id=${id} and reverses_id is null`),
      '20');
  }

  // ---- an unverified visit is previewed as worth nothing -----------------
  {
    const r = await rep('POST', '/api/encounters', { site_id: sites[4] });
    const id = r.body.encounter.id;
    psql(`update visits set started_at = now() - interval '4 minutes',
            meters_from_site = 40 where id = ${id}`);
    const p = await rep('GET', `/api/points/preview/visit/${id}?met_who=prescriber`);
    yes('four minutes inside is not a visit', p.body.verified === false);
    eqq('and is previewed as nothing', p.body.total, 0);
    yes('with the reason given', /ten minutes/.test((p.body.why || []).join(' ')),
      (p.body.why || []).join(' '));
    await rep('POST', `/api/encounters/${id}/abandon`, { reason: 'test' });
  }

  // ---- the preview follows the rules editor, not a copy on the phone -----
  //
  // The whole reason the preview is a server call: a manager who changes
  // what a verified visit is worth changes what the button says, with no
  // deploy and nothing left disagreeing.
  {
    const before = psql1("select points from pts_rules where rule_key='visit_verified'");
    psql("update pts_rules set points = 7 where rule_key='visit_verified'");
    const r = await rep('POST', '/api/encounters', { site_id: sites[5] });
    const id = r.body.encounter.id;
    psql(`update visits set started_at = now() - interval '24 minutes',
            meters_from_site = 40 where id = ${id}`);
    psql(`update sites set tier = 'B' where id = ${sites[5]}`);
    const p = await rep('GET', `/api/points/preview/visit/${id}?met_who=front_desk`);
    eqq('an edited rule changes the preview', p.body.total, 7);
    psql(`update pts_rules set points = ${before} where rule_key='visit_verified'`);
    await rep('POST', `/api/encounters/${id}/abandon`, { reason: 'test' });
  }

  // ---- the word on the route and the points in the ledger ---------------
  //
  // The route screen puts "Verified · 22 min" on a finished stop. That word
  // is core's, worked out from the geofence setting and ten minutes; the
  // points are this feature's, worked out from the same two facts and the
  // debrief. They are meant to be the same verdict, and they live in
  // different files, so this is the thing that notices if they stop being.
  //
  // A rep whose row says Verified and whose total did not move has no way to
  // tell which of the two is lying.
  {
    const today = psql1("select (now() at time zone 'America/New_York')::date::text");
    const zone = psql1('select id from zones order by id limit 1');
    psql(`delete from plan_stops where plan_id in
            (select id from day_plans where user_id = ${repId} and plan_date = '${today}');
          delete from day_plans where user_id = ${repId} and plan_date = '${today}';`);
    const plan = psql1(`insert into day_plans (user_id, plan_date, zone_id, created_by)
                        values (${repId}, '${today}', ${zone}, 1) returning id`);

    // Three stops: one that plainly counts, one too short, one too far away.
    const cases = [
      ['a full visit inside the fence', sites[0], 1500, 40, true],
      ['four minutes inside', sites[1], 240, 40, false],
      ['half an hour, two miles away', sites[2], 1800, 3000, false],
    ];
    let seq = 0;
    for (const [label, siteId, secs, metres, expected] of cases) {
      seq += 1;
      const stop = psql1(`insert into plan_stops (plan_id, site_id, seq, status)
                          values (${plan}, ${siteId}, ${seq}, 'done') returning id`);
      const vid = psql1(
        `insert into visits (site_id, user_id, plan_id, stop_id, status, outcome,
                             checked_in_at, started_at, ended_at, duration_seconds,
                             meters_from_site, contact_role, debrief)
         values (${siteId}, ${repId}, ${plan}, ${stop}, 'complete', 'coordinator',
                 now() - interval '2 hours', now() - interval '2 hours', now(),
                 ${secs}, ${metres}, 'referral coordinator',
                 '{"how_it_went":"Well"}'::jsonb) returning id`);

      const row = await rep('GET', `/api/plan?date=${today}`);
      const onScreen = (row.body.plan.stops.find((s) => String(s.stop_id) === String(stop)) || {})
        .visit_verified;
      eqq(`the route row calls it right — ${label}`, !!onScreen, expected);

      // And the ledger, asked the same question through this feature's own
      // rules by way of the preview, which is the ledger's own arithmetic.
      const p = await rep('GET', `/api/points/preview/visit/${vid}?met_who=coordinator`);
      eqq(`and the scoring agrees — ${label}`, !!p.body.verified, expected);
    }
  }

  // Everything this file created, removed. The visits most of all: a
  // practice visited today scores lower than one nobody has been to, and
  // several suites pick their practices by score.
  psql(`delete from pts_ledger where user_id = ${repId};
        delete from visits where user_id = ${repId};
        delete from plan_stops where plan_id in
          (select id from day_plans where user_id = ${repId});
        delete from day_plans where user_id = ${repId};`);

  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
