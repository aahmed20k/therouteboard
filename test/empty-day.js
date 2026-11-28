// Nobody is out tomorrow, and nobody would otherwise have been told.
//
// The 5pm notice only ever wrote to reps who already had a route. When nobody
// had one it looped over an empty list and the evening passed quietly, so an
// unassigned Monday looked exactly like an assigned one — right up until three
// reps opened the app to nothing. Nothing in the app creates a day plan on its
// own, so that is a real way for a week to start, not a hypothetical one.
//
// Most of this test is about when it stays QUIET, which is the harder half. A
// notice that fires on a covered day, or every Saturday evening, teaches
// people to ignore the bell, and then it is worth less than nothing.
//
//   node test/empty-day.js
//
// Needs Postgres on 5433. No server.

require('dotenv').config();
const db = require('./../src/db');
const daybefore = require('./../src/daybefore');

let pass = 0; let fail = 0;
const ok = (m, x = '') => { console.log(`ok    ${m.padEnd(54)} ${x}`); pass += 1; };
const bad = (m, x = '') => { console.log(`FAIL  ${m.padEnd(54)} ${x}`); fail += 1; };
const yes = (m, c, x = '') => (c ? ok(m, x) : bad(m, x));
const is = (m, got, want) => yes(m, got === want, got === want ? '' : `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);

const catcher = () => { const sent = []; return { sent, nobodyOutTomorrow: async (a) => sent.push(a) }; };
const forget = () => db.query("DELETE FROM settings WHERE key = 'day_before_empty'");

async function run() {
  const rep = await db.one("SELECT id FROM users WHERE active AND role = 'rep' ORDER BY id LIMIT 1");
  const site = await db.one('SELECT id FROM sites WHERE active AND lat IS NOT NULL ORDER BY id LIMIT 1');
  if (!rep || !site) { bad('fixtures', 'no active rep or site — seed the database first'); return; }

  const day = daybefore.tomorrow(new Date().toISOString().slice(0, 10));
  const dow = new Date(`${day}T12:00:00Z`).getUTCDay();
  const weekend = dow === 0 || dow === 6;

  // Clear the day of anything left behind, so the first case is honest.
  await db.query(
    `DELETE FROM plan_stops WHERE plan_id IN (SELECT id FROM day_plans WHERE plan_date = $1::date)`,
    [day]
  );
  await db.query('DELETE FROM day_plans WHERE plan_date = $1::date', [day]);

  // ---- an empty working day is the whole point ---------------------------
  await forget();
  {
    const n = catcher();
    const r = await daybefore.emptyDay({ notify: n, force: true });
    if (weekend) {
      is('a weekend is skipped, not announced', r.skipped, 'not a working day');
      is('  and nothing is sent', n.sent.length, 0);
    } else {
      yes('an empty working day tells somebody', n.sent.length === 1, JSON.stringify(r));
      const m = n.sent[0] || {};
      yes('  addressed to people who can fix it', (m.managerIds || []).length > 0,
        `${(m.managerIds || []).length} recipient(s)`);
      is('  naming the day, not "tomorrow"', m.date, day);
      yes('  with the weekday spelled out', /^[A-Z][a-z]+day,/.test(m.label || ''), m.label);
      yes('  and how many reps it leaves idle', (m.reps || 0) > 0, String(m.reps));
    }
  }

  // ---- said once, not every ten minutes ----------------------------------
  {
    const n = catcher();
    const r = await daybefore.emptyDay({ notify: n });
    is('it is not repeated the same day', n.sent.length, 0);
    yes('  because it remembers it already said it',
      r.skipped === 'already told them' || r.skipped === 'not five yet', JSON.stringify(r));
  }

  // ---- a covered day is quiet --------------------------------------------
  await forget();
  {
    const plan = await db.one(
      `INSERT INTO day_plans (user_id, plan_date) VALUES ($1, $2::date) RETURNING id`,
      [rep.id, day]
    );
    await db.query(
      `INSERT INTO plan_stops (plan_id, site_id, seq, status) VALUES ($1, $2, 1, 'pending')`,
      [plan.id, site.id]
    );
    const n = catcher();
    const r = await daybefore.emptyDay({ notify: n, force: true });
    is('a day with a route says nothing', n.sent.length, 0);
    if (!weekend) is('  and knows it was not empty', r.empty, false);

    await db.query('DELETE FROM plan_stops WHERE plan_id = $1', [plan.id]);
    await db.query('DELETE FROM day_plans WHERE id = $1', [plan.id]);
  }

  // ---- a plan with no stops on it is not a route -------------------------
  //
  // An empty plan row is what a half-finished assignment leaves behind. It
  // would satisfy a naive "is there a day_plans row" check while giving the
  // rep nothing to do, which is the exact situation this exists to catch.
  await forget();
  if (!weekend) {
    const plan = await db.one(
      `INSERT INTO day_plans (user_id, plan_date) VALUES ($1, $2::date) RETURNING id`,
      [rep.id, day]
    );
    const n = catcher();
    await daybefore.emptyDay({ notify: n, force: true });
    is('a plan with no stops still counts as empty', n.sent.length, 1);
    await db.query('DELETE FROM day_plans WHERE id = $1', [plan.id]);
  }

  // ---- and it never fires outside its hour unless forced ------------------
  await forget();
  {
    const n = catcher();
    const r = await daybefore.emptyDay({ notify: n });
    if (daybefore.businessHour() !== daybefore.HOUR) {
      is('it waits for five o clock', r.skipped, 'not five yet');
      is('  sending nothing meanwhile', n.sent.length, 0);
    } else {
      ok('it is five o clock, so it ran', JSON.stringify(r));
      ok('', '');
    }
  }

  await forget();
}

run()
  .catch((e) => { bad('threw', e.message); })
  .then(async () => {
    console.log(`\npassed ${pass}   failed ${fail}`);
    process.exitCode = fail ? 1 : 0;
    await db.pool.end();
  });
