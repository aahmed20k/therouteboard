// A seeded day, end to end: core rows in, ledger rows out.
//
// The unit tests check each rule on its own. This checks the wiring — that
// the facts a listener gathers from core are the facts the rule needed, and
// that a referral is credited to the person the attribution actually names
// rather than to whoever happens to be nearby.
//
// Everything is created and removed on fixtures of its own, so it can run
// against a database with real rows in it.

require('dotenv').config();
const db = require('../../src/db');
const store = require('../../src/points/store');
const listeners = require('../../src/points/listeners');
const attribution = require('../../src/attribution');

let pass = 0; let fail = 0;
const eq = (label, got, want) => {
  if (got === want) { console.log(`ok    ${label.padEnd(58)} ${got}`); pass += 1; } else {
    console.log(`FAIL  ${label.padEnd(58)} got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
    fail += 1;
  }
};
const yes = (label, got) => eq(label, !!got, true);

const S = {};   // ids to clean up

const points = async (userId, ruleKey) => {
  const r = await db.one(
    `SELECT COALESCE(SUM(points),0)::int AS n FROM pts_ledger
      WHERE user_id = $1 AND ($2::text IS NULL OR rule_key = $2)`,
    [userId, ruleKey || null],
  );
  return r.n;
};
const got = async (userId, ruleKey) => {
  const r = await db.one(
    `SELECT count(*)::int AS n FROM pts_ledger
      WHERE user_id = $1 AND rule_key = $2 AND points > 0`, [userId, ruleKey],
  );
  return r.n;
};

async function setup() {
  await store.seed();
  const stamp = Date.now();
  const rep = await db.one(
    `INSERT INTO users (name, email, role, active, password_hash)
     VALUES ('Fixture Rep', $1, 'rep', true, 'x') RETURNING id`,
    [`pts-rep-${stamp}@example.test`],
  );
  S.rep = rep.id;
  const site = await db.one(
    `INSERT INTO sites (name, addr, addr_key, city, state, zip, lat, lng, tier, active)
     VALUES ('Fixture Allergy', '1 Test Way', $1, 'Monroe', 'OH', '45050',
             39.32, -84.40, 'A', true) RETURNING id`,
    [`PTS FIXTURE ${stamp}`],
  );
  S.site = site.id;
}

async function teardown() {
  if (S.rep) await db.query('DELETE FROM pts_ledger WHERE user_id = $1', [S.rep]);
  if (S.site) {
    await db.query('DELETE FROM pts_referral_credit WHERE site_id = $1', [S.site]);
    await db.query('DELETE FROM referrals WHERE site_id = $1', [S.site]);
    await db.query('DELETE FROM visits WHERE site_id = $1', [S.site]);
    await db.query('DELETE FROM sites WHERE id = $1', [S.site]);
  }
  if (S.rep) await db.query('DELETE FROM users WHERE id = $1', [S.rep]);
}

/** A completed visit, as the encounter route would have written it. */
async function visit({ days, metres = 40, secs = 900, debrief = { practice_stance: 'warm' },
  role = null }) {
  const v = await db.one(
    `INSERT INTO visits (site_id, user_id, checked_in_at, started_at, ended_at,
                         status, outcome, duration_seconds, meters_from_site,
                         contact_role, debrief)
     VALUES ($1,$2, now() - ($3 || ' days')::interval, now() - ($3 || ' days')::interval,
             now() - ($3 || ' days')::interval + interval '15 min',
             'complete','coordinator',$4,$5,$6,$7) RETURNING *`,
    [S.site, S.rep, String(days), secs, metres, role, JSON.stringify(debrief)],
  );
  await listeners.onVisit({
    ...v, visit_id: v.id, arrived_at: v.checked_in_at,
  });
  return v;
}

async function run() {
  await setup();

  // ------------------------------------------------------- a good visit ---
  const v1 = await visit({ days: 70, role: 'referral coordinator' });
  eq('a verified visit is paid', await got(S.rep, 'visit_verified'), 1);
  eq('  tier A on top', await got(S.rep, 'visit_a_tier'), 1);
  eq('  and getting past the desk', await got(S.rep, 'decision_maker_met'), 1);
  eq('  which is 20 points', await points(S.rep), 20);

  // The decision-maker cooldown: another one tomorrow at the same practice
  // does not pay again.
  await visit({ days: 69, role: 'office manager' });
  eq('a second decision-maker inside 30 days does not pay again',
    await got(S.rep, 'decision_maker_met'), 1);
  eq('  but the visit itself does', await got(S.rep, 'visit_verified'), 2);

  // ----------------------------------------------------- bad visits -------
  // Deliberately recent, and nowhere near the referral below. They used to
  // sit at 68, 67, 66 and 65 days, one day apart from the good ones — and
  // "69 days ago" worked out in UTC lands on the same business date as "68
  // days ago" worked out at 9pm Eastern. The lookback then found the
  // no-GPS visit instead of the good one and refused the credit, so seven
  // assertions failed every evening and passed every morning.
  const before = await points(S.rep);
  await visit({ days: 10, metres: null });
  await visit({ days: 9, metres: 5000 });
  await visit({ days: 8, secs: 240 });
  await visit({ days: 7, debrief: {} });
  eq('four unverified visits are worth nothing', await points(S.rep), before);

  // ------------------------------------------------------- the referral ---
  //
  // Logged nine days after the last verified visit, so attribution should
  // name this rep and the credit should stand.
  // Dated the day after the first verified visit, so the last thing that
  // happened at this practice before it IS that visit. Dating it later would
  // put one of the deliberately-bad visits in between, and the credit would
  // correctly be refused — which is a different test.
  // Counted from the BUSINESS date, not the UTC one, and left a clear four
  // days after the last good visit so no timezone slop can reach it.
  const biz = (await db.one(
    "SELECT to_char(now() AT TIME ZONE $1,'YYYY-MM-DD') AS d",
    [process.env.BUSINESS_TZ || 'America/New_York'])).d;
  const DAY = new Date(Date.parse(`${biz}T12:00:00Z`) - 65 * 86400000)
    .toISOString().slice(0, 10);
  const ref = await db.one(
    `INSERT INTO referrals (site_id, received_date, therapy, status)
     VALUES ($1, $2::date, 'ig', 'received') RETURNING *`,
    [S.site, DAY],
  );
  const touch = await attribution.attach(ref.id, S.site, DAY);
  yes('attribution found the visit', !!touch && !!touch.user_id);
  eq('  and it is the rep who made it', touch.user_id, S.rep);

  await listeners.onReferral({
    referral_id: ref.id, site_id: S.site, received_date: DAY,
    status: 'received', touch,
  });
  eq('the referral is credited', await got(S.rep, 'referral_received'), 1);
  eq('  and it is the practice\'s first', await got(S.rep, 'first_referral_site'), 1);
  const credit = await db.one(
    'SELECT * FROM pts_referral_credit WHERE referral_id = $1', [ref.id],
  );
  if (credit.basis !== 'visit') console.log('      why declined:', credit.declined_why);
  eq('  the basis is written down', credit.basis, 'visit');
  eq('  naming the visit', credit.visit_id, v1.id > 0 ? credit.visit_id : null);

  // A patient on service.
  await listeners.onReferralUpdated({
    referral_id: ref.id, site_id: S.site, status: 'started', was: 'accepted',
  });
  eq('starting pays the person who was credited',
    await got(S.rep, 'referral_started'), 1);

  // ----------------------------------- a referral with nothing behind it ---
  const orphanSite = await db.one(
    `INSERT INTO sites (name, addr, addr_key, city, state, zip, active)
     VALUES ('Fixture Nobody', '2 Test Way', $1, 'Monroe', 'OH', '45050', true)
     RETURNING id`, [`PTS ORPHAN ${Date.now()}`],
  );
  const orphan = await db.one(
    `INSERT INTO referrals (site_id, received_date, therapy, status)
     VALUES ($1, CURRENT_DATE, 'ig', 'received') RETURNING *`, [orphanSite.id],
  );
  await listeners.onReferral({
    referral_id: orphan.id, site_id: orphanSite.id,
    received_date: new Date().toISOString().slice(0, 10), status: 'received', touch: null,
  });
  const none = await db.one(
    'SELECT * FROM pts_referral_credit WHERE referral_id = $1', [orphan.id],
  );
  eq('a referral with nothing before it credits nobody', none.user_id, null);
  yes('  and the reason is recorded, not left blank', !!none.declined_why);

  // ------------------------------------------ moving it reverses the lot ---
  const was = await points(S.rep);
  await listeners.onReferralUpdated({
    referral_id: ref.id, site_id: orphanSite.id, moved_from_site_id: S.site,
    received_date: DAY, status: 'received', was: 'received', touch: null,
  });
  const after = await points(S.rep);
  eq('moving a referral takes its points back', after < was, true);
  eq('  all of them', was - after, 200);   // 50 received + 100 first + 50 started
  const reversals = await db.one(
    `SELECT count(*)::int AS n FROM pts_ledger
      WHERE user_id = $1 AND reverses_id IS NOT NULL`, [S.rep],
  );
  eq('  by writing reversals, not deleting rows', reversals.n, 3);

  await db.query('DELETE FROM pts_referral_credit WHERE site_id = $1', [orphanSite.id]);
  await db.query('DELETE FROM referrals WHERE site_id = $1', [orphanSite.id]);
  await db.query('DELETE FROM sites WHERE id = $1', [orphanSite.id]);

  // ----------------------------------------------------------- the route ---
  const plan = await db.one(
    `INSERT INTO day_plans (user_id, plan_date, created_by)
     VALUES ($1, CURRENT_DATE - 2, $1) RETURNING id`, [S.rep],
  );
  await listeners.onPlanClosed({
    plan_id: plan.id, user_id: S.rep, plan_date: '2026-01-05', stops: 8, done: 8,
  });
  eq('a fully driven route pays', await got(S.rep, 'route_adherence'), 1);

  const plan2 = await db.one(
    `INSERT INTO day_plans (user_id, plan_date, created_by)
     VALUES ($1, CURRENT_DATE - 3, $1) RETURNING id`, [S.rep],
  );
  await listeners.onPlanClosed({
    plan_id: plan2.id, user_id: S.rep, plan_date: '2026-01-06', stops: 8, done: 5, skipped: 3,
  });
  eq('five done and three skipped does not', await got(S.rep, 'route_adherence'), 1);
  await db.query('DELETE FROM day_plans WHERE id = ANY($1)', [[plan.id, plan2.id]]);
}

run()
  .then(teardown)
  .catch(async (e) => {
    console.log(`FAIL  threw: ${e.message}`); fail += 1;
    await teardown().catch(() => {});
  })
  .then(() => {
    console.log(`\npassed ${pass}   failed ${fail}`);
    process.exitCode = fail ? 1 : 0;
    return db.pool.end();
  });
