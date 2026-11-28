// The ledger: caps, replays, reversals, and the promise that changing what a
// rule is worth does not restate what anybody has already been paid.
//
// Needs the database. Cleans up after itself on a dedicated test user so it
// can run against a database with real rows in it.

require('dotenv').config();
const db = require('../../src/db');
const store = require('../../src/points/store');

const fs = require('fs');
const path = require('path');

let pass = 0; let fail = 0;
const eq = (label, got, want) => {
  if (got === want) { console.log(`ok    ${label.padEnd(58)} ${got}`); pass += 1; } else {
    console.log(`FAIL  ${label.padEnd(58)} got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
    fail += 1;
  }
};
const yes = (label, got) => eq(label, !!got, true);

const DAY = '2026-06-15';
let USER = null;

async function setup() {
  await store.seed();
  const u = await db.one(
    `INSERT INTO users (name, email, role, active, password_hash)
     VALUES ('Points Fixture', $1, 'rep', true, 'x') RETURNING id`,
    [`points-fixture-${Date.now()}@example.test`],
  );
  USER = u.id;
}

async function teardown() {
  if (USER) {
    await db.query('DELETE FROM pts_ledger WHERE user_id = $1', [USER]);
    await db.query('DELETE FROM users WHERE id = $1', [USER]);
  }
  // Put any rule this test changed back where it found it.
  await db.query("UPDATE pts_rules SET points = 5 WHERE rule_key = 'visit_verified'");
  store.forget();
}

const total = async () => {
  const r = await db.one('SELECT COALESCE(SUM(points),0)::int AS n FROM pts_ledger WHERE user_id = $1', [USER]);
  return r.n;
};

async function run() {
  await setup();

  // ---------------------------------------------------------- awarding ---
  const a = await store.award({
    userId: USER, ruleKey: 'visit_verified', sourceType: 'visit', sourceId: 90001,
    occurredOn: DAY,
  });
  yes('an award is written', a.ok);
  eq('  worth what the rule says', a.row.points, 5);
  // Not String(date).slice(0,10) — that is "Mon Jun 15". The trap this
  // repo keeps rediscovering; see the note in src/rotation.js.
  const asDay = (d) => (d instanceof Date
    ? new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
    : String(d).slice(0, 10));
  eq('  on the business date given', asDay(a.row.occurred_on), DAY);

  // ------------------------------------------------------- replay is safe ---
  const again = await store.award({
    userId: USER, ruleKey: 'visit_verified', sourceType: 'visit', sourceId: 90001,
    occurredOn: DAY,
  });
  eq('the same source twice is refused', again.duplicate, true);
  eq('  and the total did not move', await total(), 5);

  // Ten more replays, to make the point that recompute.js can be run as
  // often as you like.
  for (let i = 0; i < 10; i += 1) {
    await store.award({
      userId: USER, ruleKey: 'visit_verified', sourceType: 'visit', sourceId: 90001,
      occurredOn: DAY,
    });
  }
  eq('ten replays change nothing', await total(), 5);

  // ------------------------------------------------------------ the cap ---
  // visit_verified is capped at eight a day. Nine visits, one day.
  for (let i = 2; i <= 9; i += 1) {
    await store.award({
      userId: USER, ruleKey: 'visit_verified', sourceType: 'visit',
      sourceId: 90000 + i, occurredOn: DAY,
    });
  }
  eq('eight is the most in one day', await total(), 40);
  const ninth = await store.award({
    userId: USER, ruleKey: 'visit_verified', sourceType: 'visit',
    sourceId: 90010, occurredOn: DAY,
  });
  eq('  the ninth is refused', ninth.capped, true);
  eq('  and says why', ninth.why, 'daily cap of 8 reached');

  // The cap is per day, not per lifetime.
  const tomorrow = await store.award({
    userId: USER, ruleKey: 'visit_verified', sourceType: 'visit',
    sourceId: 90011, occurredOn: '2026-06-16',
  });
  yes('the next day starts again', tomorrow.ok);
  eq('  total is 45', await total(), 45);

  // ---------------------------------------------------------- reversal ---
  const undone = await store.reverse({
    sourceType: 'visit', sourceId: 90001, note: 'test reversal',
  });
  eq('one row was reversed', undone.length, 1);
  eq('  by a negative row, not a delete', undone[0].points, -5);
  eq('  the total comes down', await total(), 40);
  const stillThere = await db.one(
    `SELECT count(*)::int AS n FROM pts_ledger
      WHERE user_id = $1 AND source_type = 'visit' AND source_id = 90001`, [USER],
  );
  eq('  and the original row is still on the record', stillThere.n, 1);

  const twice = await store.reverse({ sourceType: 'visit', sourceId: 90001 });
  eq('reversing twice does nothing the second time', twice.length, 0);
  eq('  total unchanged', await total(), 40);

  // A reversal frees the slot the original used, so the day can be reworked.
  const refill = await store.award({
    userId: USER, ruleKey: 'visit_verified', sourceType: 'visit',
    sourceId: 90012, occurredOn: DAY,
  });
  yes('a reversal frees a slot under the cap', refill.ok);

  // ------------------------------------------ changing a rule, afterwards ---
  //
  // The one guarantee that makes this usable as the record behind a payment.
  const before = await total();
  await store.setRule('visit_verified', { points: 500 }, null);
  eq('changing the rule does not restate the past', await total(), before);
  const next = await store.award({
    userId: USER, ruleKey: 'visit_verified', sourceType: 'visit',
    sourceId: 90013, occurredOn: '2026-06-17',
  });
  eq('  but the next one is worth the new figure', next.row.points, 500);

  // ------------------------------------------------- switching a rule off ---
  await store.setRule('visit_verified', { points: 5, active: false }, null);
  const off = await store.award({
    userId: USER, ruleKey: 'visit_verified', sourceType: 'visit',
    sourceId: 90014, occurredOn: '2026-06-18',
  });
  eq('a rule that is off awards nothing', off.why, 'rule is switched off');
  await store.setRule('visit_verified', { active: true }, null);

  // ------------------------------------------------- manual adjustments ---
  const bad = await store.adjust({ userId: USER, points: 10, note: '  ', by: USER });
  eq('an adjustment with no reason is refused', bad.why, 'Say why.');
  const zero = await store.adjust({ userId: USER, points: 0, note: 'nothing', by: USER });
  yes('an adjustment of nought is refused', !zero.ok);
  const adj = await store.adjust({ userId: USER, points: -20, note: 'logged twice', by: USER });
  yes('a negative adjustment is allowed', adj.ok);
  eq('  and carries who made it', adj.row.created_by, USER);
  const adj2 = await store.adjust({ userId: USER, points: 30, note: 'goodwill', by: USER });
  yes('two adjustments on one day do not collide', adj2.ok);
  eq('  the second has its own source id', adj2.row.source_id > adj.row.source_id, true);

  // --------------------------------------------- an unknown rule ---------
  const nope = await store.award({
    userId: USER, ruleKey: 'not_a_rule', sourceType: 'visit', sourceId: 1, occurredOn: DAY,
  });
  eq('an unknown rule is refused', nope.why, 'no such rule: not_a_rule');

  // ----------------------------------------------------- reading it back ---
  const t = await store.totalFor(USER);
  eq('totalFor agrees with the sum', t.total, await total());
  const lines = await store.ledgerFor(USER);
  yes('the ledger reads back', lines.length > 0);
  eq('  with dates as plain strings, not JS Dates',
    typeof lines[0].occurred_on, 'string');
  yes('  that look like dates', /^\d{4}-\d{2}-\d{2}$/.test(lines[0].occurred_on));
  yes('  and names who adjusted', lines.some((l) => l.adjusted_by));

  // ---- the ledger only ever grows ---------------------------------------
  //
  // Points are a record of what somebody did. Correcting one by editing the
  // row loses the fact that it happened, and the trail is the only reason
  // any of this can be audited later — so a correction has to be another
  // row. Checked against the source rather than by trying it, because the
  // rule is that nothing is capable of it, not that one path happens not to.
  {
    const dir = path.join(__dirname, '..', '..', 'src', 'points');
    const guilty = fs.readdirSync(dir)
      .filter((f) => f.endsWith('.js'))
      .filter((f) => /(UPDATE\s+pts_ledger|DELETE\s+FROM\s+pts_ledger)/i
        .test(fs.readFileSync(path.join(dir, f), 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/[^\n]*$/gm, '')));
    eq('nothing in the add-on updates or deletes a ledger row',
      guilty.join(', ') || 'none', 'none');
  }
}

run()
  .then(teardown)
  .catch(async (e) => { console.log(`FAIL  threw: ${e.message}`); fail += 1; await teardown(); })
  .then(() => {
    console.log(`\npassed ${pass}   failed ${fail}`);
    process.exitCode = fail ? 1 : 0;
    return db.pool.end();
  });
