// Routes built from a cluster, and the days a caller can offer because of
// them.
//
// A zone is a fortnight of work cut along county lines — which is why a day
// built from one could hold two practices forty minutes apart and still
// call itself one territory, and why a caller on the phone had no better
// answer to "when could a rep come?" than a date out of the air. A cluster
// is the handful of practices you park once and walk.
//
// So: build a day from a cluster, then ask a practice in that cluster when
// somebody will next be nearby. That is the question the booking screen
// asks for every call it makes.
//
// And the rule from V2-NOTES that has to hold once routes depend on
// clusters: pressing Rebuild never changes a day already scheduled.
//
//   node test/cluster-days.js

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

(async () => {
  const repId = psql1("select id from users where role='rep' and active order by id limit 1");
  const repEmail = psql1("select email from users where role='rep' and active order by id limit 1");
  const mgrEmail = psql1("select email from users where role='manager' and active order by id limit 1");
  const callerEmail = psql1("select email from users where role='caller' and active order by id limit 1");

  // A cluster with enough practices in it to be a day.
  const cl = psql1(`select cluster_id from sites
                     where active and cluster_id is not null
                     group by cluster_id having count(*) >= 3
                     order by count(*) desc limit 1`);
  const label = psql1(`select label from clusters where id = ${cl}`);
  const inCluster = psql(`select id from sites where cluster_id = ${cl} and active
                           order by id`).split('\n').map(Number);
  const outside = psql1(`select id from sites where active and lat is not null
                          and coalesce(cluster_id, -1) <> ${cl} order by id limit 1`);
  const when = psql1("select (current_date + 9)::text");

  psql(`delete from plan_stops where plan_id in (select id from day_plans where user_id = ${repId});
        delete from day_plans where user_id = ${repId};`);

  // A practice already on somebody's future route is deliberately kept off
  // new ones, which is correct and makes this file's preconditions depend
  // on every other suite that built a day. The failure then reads "no
  // active sites can be visited", which describes the symptom and not the
  // cause. So: clear any pending future stop on this cluster's practices
  // before building, and this file controls what it is testing.
  psql(`delete from plan_stops ps
         using day_plans p
         where ps.plan_id = p.id and p.plan_date >= current_date
           and ps.status = 'pending'
           and ps.site_id = any(array[${inCluster.join(',')}])`);

  const mgr = await session(mgrEmail);
  const rep = await session(repEmail);
  const caller = await session(callerEmail);

  // ---- a day built from a cluster ----------------------------------------
  {
    const r = await mgr('POST', '/api/plan', {
      cluster: cl, stops: 8, date: when, user_id: Number(repId),
    });
    yes('a day builds from a cluster', r.status === 200 || r.status === 201,
      `${r.status} ${JSON.stringify(r.body).slice(0, 160)}`);
    const planId = psql1(`select id from day_plans where user_id = ${repId}
                           and plan_date = '${when}'`);
    eqq('and the day records which cluster it is',
      psql1(`select cluster_id from day_plans where id = ${planId}`), cl);
    const offCluster = psql1(
      `select count(*) from plan_stops ps join sites s on s.id = ps.site_id
        where ps.plan_id = ${planId} and coalesce(s.cluster_id, -1) <> ${cl}`);
    eqq('every stop on it is in that cluster', offCluster, '0');

    const plan = await rep('GET', `/api/plan?date=${when}`);
    eqq('and the rep is told which part of town it is',
      plan.body.plan.cluster, label);
  }

  // ---- an unknown cluster, and an ambiguous one --------------------------
  {
    const r = await mgr('POST', '/api/plan', {
      cluster: 'Narnia', stops: 4, date: when, user_id: Number(repId),
    });
    eqq('an invented cluster is refused', r.status, 400);
  }
  {
    // Labels come from the nearest town, so two clusters in one town share
    // a name — and a cluster pinned by a scheduled day can keep a label a
    // rebuild has since handed to another. Resolving that by picking the
    // first would send a rep to the wrong half of a town.
    const dupe = psql1(`select label from clusters where active
                         group by label having count(*) > 1 limit 1`);
    if (dupe) {
      const r = await mgr('POST', '/api/plan', {
        cluster: dupe, stops: 4, date: when, user_id: Number(repId),
      });
      eqq('an ambiguous cluster name is refused, not guessed at', r.status, 400);
      yes('and says to use the number', /by number/.test((r.body || {}).error || ''),
        (r.body || {}).error);
    } else {
      ok('no two clusters share a name right now', 'nothing to disambiguate');
      ok('', '');
    }
  }

  // ---- when somebody will be nearby --------------------------------------
  {
    const onIt = psql1(
      `select ps.site_id from plan_stops ps join day_plans p on p.id = ps.plan_id
        where p.user_id = ${repId} and p.plan_date = '${when}' order by ps.seq limit 1`);
    const r = await caller('GET', `/api/sites/${onIt}/nearby-days`);
    eqq('a caller can ask when a rep will be near a practice', r.status, 200);
    const d = (r.body.days || []).find((x) => x.date === when);
    yes('and is offered the day that is already routed there', !!d,
      JSON.stringify(r.body.days));
    eqq('with the cluster named', d.cluster, label);
    yes('and told this practice is already on that day', d.already_on_it === true);

    // A practice in the same cluster that is not on the day still gets the
    // day offered: somebody is going to be in that part of town.
    const notOnIt = inCluster.find((id) => !psql(
      `select 1 from plan_stops ps join day_plans p on p.id = ps.plan_id
        where p.user_id = ${repId} and p.plan_date = '${when}' and ps.site_id = ${id}`));
    if (notOnIt) {
      const r2 = await caller('GET', `/api/sites/${notOnIt}/nearby-days`);
      const d2 = (r2.body.days || []).find((x) => x.date === when);
      yes('a practice nearby but not on the day is still offered it', !!d2);
      yes('and is not pretended to be on it', d2 && d2.already_on_it === false);
    } else {
      ok('every practice in the cluster is on the day', 'nothing left to check');
      ok('', '');
    }

    // ---- and when somebody is simply passing ------------------------------
    //
    // Cluster membership is a hard partition but the circles overlap, so a
    // rep working the group next door can be driving past the front door.
    // Matching on cluster alone told the caller there was nothing to offer
    // while somebody was parked two streets away.
    //
    // Which is why "another part of town" can no longer mean "another
    // cluster". It has to mean genuinely far, and that is a distance, so the
    // test measures one — the same haversine the endpoint uses.
    const dist = (a, b) => `2*3958.8*asin(sqrt(
        power(sin(radians(${a}.lat::float8 - ${b}.lat::float8)/2),2)
        + cos(radians(${a}.lat::float8))*cos(radians(${b}.lat::float8))
          * power(sin(radians(${a}.lng::float8 - ${b}.lng::float8)/2),2)))`;
    const stopsThatDay = `select 1 from plan_stops ps join day_plans p on p.id = ps.plan_id
          join sites t on t.id = ps.site_id
         where p.user_id = ${repId} and p.plan_date = '${when}'
           and t.lat is not null and ${dist('s', 't')} <= 2`;

    const nearOther = psql1(`select s.id from sites s
       where s.active and s.lat is not null
         and coalesce(s.cluster_id, -1) <> ${cl}
         and exists (${stopsThatDay})
       order by s.id limit 1`);
    if (nearOther) {
      const r4 = await caller('GET', `/api/sites/${nearOther}/nearby-days`);
      const d4 = (r4.body.days || []).find((x) => x.date === when);
      yes('a practice the rep drives past is offered the day, cluster or not', !!d4,
        `site ${nearOther}`);
      yes('  and told how close that route comes',
        !!d4 && typeof d4.near_mi === 'number' && d4.near_mi <= 2,
        d4 ? String(d4.near_mi) : 'no day');
      yes('  with a place named rather than a blank', !!d4 && !!d4.cluster,
        d4 ? String(d4.cluster) : 'no day');
    } else {
      ok('no other cluster overlaps this day', 'nothing to check');
      ok('', '');
      ok('', '');
    }

    // Built rather than hoped for.
    //
    // Whether the day picked above happens to have an overlapping neighbour
    // is a property of the data, and on this list it did not — so the branch
    // this whole change exists for went unrun. A fifth of the practices have
    // a different-cluster practice inside two miles, so the case is real;
    // the test just has to go and find one instead of waiting for it.
    {
      const pair = psql1(`select a.id || ' ' || b.id from sites a join sites b
          on b.id <> a.id and coalesce(b.cluster_id, -1) <> coalesce(a.cluster_id, -2)
       where a.active and b.active
         and a.lat is not null and b.lat is not null
         and a.cluster_id is not null and b.cluster_id is not null
         and 2*3958.8*asin(sqrt(power(sin(radians(a.lat::float8-b.lat::float8)/2),2)
             + cos(radians(a.lat::float8))*cos(radians(b.lat::float8))
             * power(sin(radians(a.lng::float8-b.lng::float8)/2),2))) <= 2
       order by a.id, b.id limit 1`);
      if (!pair) {
        ok('no two clusters come within two miles on this list', 'nothing to check');
        ok('', ''); ok('', '');
      } else {
        const [stop, asks] = pair.split(' ').map(Number);
        const day = psql1("select (current_date + 11)::text");
        const made = await mgr('POST', '/api/plan/by-sites',
          { user_id: Number(repId), date: day, site_ids: [stop], append: true });
        yes('a day is built holding only the far practice', made.status === 201
          || made.status === 200, String(made.status));

        const r5 = await caller('GET', `/api/sites/${asks}/nearby-days`);
        const d5 = (r5.body.days || []).find((x) => x.date === day);
        yes('the practice next door is offered it, in another cluster', !!d5,
          `stop ${stop} asked by ${asks}`);
        yes('  and told how close the rep comes',
          !!d5 && typeof d5.near_mi === 'number' && d5.near_mi <= 2,
          d5 ? `${d5.near_mi} mi` : 'no day');

        psql(`delete from plan_stops where plan_id in
                (select id from day_plans where user_id = ${repId} and plan_date = '${day}');
              delete from day_plans where user_id = ${repId} and plan_date = '${day}';`);
      }
    }

    const farAway = psql1(`select s.id from sites s
       where s.active and s.lat is not null
         and coalesce(s.cluster_id, -1) <> ${cl}
         and not exists (${stopsThatDay})
       order by s.id limit 1`);
    const r3 = await caller('GET', `/api/sites/${farAway || outside}/nearby-days`);
    const d3 = (r3.body.days || []).find((x) => x.date === when);
    yes('a practice genuinely far from the day is still not offered it', !d3,
      JSON.stringify(r3.body.days || []));
  }

  // ---- rebuilding clusters leaves scheduled days alone -------------------
  //
  // The rule from V2-NOTES. A manager tuning the radius must not retire a
  // cluster out from under a day that is already on somebody's calendar.
  {
    const before = psql1(`select active from clusters where id = ${cl}`);
    eqq('the cluster is live before the rebuild', before, 't');
    // Make it impossible for the rebuild to produce this cluster again:
    // every practice in it moves out of the way.
    psql(`update sites set active = false where cluster_id = ${cl}`);
    const r = await mgr('POST', '/api/clusters/rebuild', {});
    eqq('the rebuild runs', r.status, 200);
    eqq('and the cluster under a scheduled day is still live',
      psql1(`select active from clusters where id = ${cl}`), 't');
    yes('with the rebuild saying which days it spared',
      (r.body.pinned_by_scheduled_days || []).map(String).includes(String(cl)),
      JSON.stringify(r.body.pinned_by_scheduled_days));
    eqq('and the day still points at it',
      psql1(`select cluster_id from day_plans where user_id = ${repId}
              and plan_date = '${when}'`), cl);

    // Put the territory back and rebuild again, so this file leaves the
    // database as it found it.
    psql(`update sites set active = true where id = any(array[${inCluster.join(',')}])`);
    await mgr('POST', '/api/clusters/rebuild', {});
  }

  // The day this file built is a pending stop on several practices, which
  // correctly keeps them off anybody else's route. Left behind, it fails
  // whichever suite builds a route next, and the failure reads as a bug in
  // that suite.
  psql(`delete from plan_stops where plan_id in
          (select id from day_plans where user_id = ${repId} and plan_date = '${when}');
        delete from day_plans where user_id = ${repId} and plan_date = '${when}';`);

  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
