// The ledger, and everything that reads or writes it.
//
// Nothing in core requires this file. It requires core (db, clock), which is
// the direction the dependency is allowed to run.

const db = require('../db');
const { businessTz } = require('../clock');
const { dayOf } = require('./rules');
const defaults = require('./rules.default.json');

// ---------------------------------------------------------------- rules ---

let cache = null;
let cachedAt = 0;
const CACHE_MS = 10_000;

/** Every rule, by key. Cached briefly: these are read on every event. */
async function rules({ fresh = false } = {}) {
  if (!fresh && cache && Date.now() - cachedAt < CACHE_MS) return cache;
  const rows = await db.many('SELECT * FROM pts_rules');
  const byKey = {};
  for (const r of rows) byKey[r.rule_key] = r;
  cache = byKey;
  cachedAt = Date.now();
  return byKey;
}

const forget = () => { cache = null; cachedAt = 0; };

/**
 * Put the seed values in, once.
 *
 * ON CONFLICT DO NOTHING is the whole safety story: a rule somebody has
 * edited is never reset by a restart, and a rule added to the JSON in a
 * later version appears without touching the others.
 */
async function seed() {
  await db.tx(async (client) => {
    for (const r of defaults.rules) {
      await client.query(
        `INSERT INTO pts_rules (rule_key, points, active, daily_cap, label, note)
         VALUES ($1,$2,true,$3,$4,$5) ON CONFLICT (rule_key) DO NOTHING`,
        [r.rule_key, r.points, r.daily_cap ?? null, r.label || null, r.note || null],
      );
    }
    for (const l of defaults.levels) {
      await client.query(
        `INSERT INTO pts_levels (name, min_points, perk_label)
         VALUES ($1,$2,$3) ON CONFLICT (min_points) DO NOTHING`,
        [l.name, l.min_points, l.perk_label || null],
      );
    }
  });
  forget();
}

async function setRule(key, { points, active, daily_cap: cap }, by) {
  const row = await db.one(
    `UPDATE pts_rules
        SET points = COALESCE($2, points),
            active = COALESCE($3, active),
            daily_cap = CASE WHEN $4::text = 'keep' THEN daily_cap
                             ELSE NULLIF($4, '')::int END,
            updated_at = now(), updated_by = $5
      WHERE rule_key = $1 RETURNING *`,
    [key, points ?? null, active ?? null,
      cap === undefined ? 'keep' : (cap === null ? '' : String(cap)), by || null],
  );
  forget();
  return row;
}

// --------------------------------------------------------------- awarding ---

/**
 * Write an award, unless it is already written or the cap says no.
 *
 * Returns the row, or null with a reason. Never throws for an ordinary
 * refusal, because "this was already awarded" is the normal case during a
 * replay and is not an error.
 *
 * The uniqueness is enforced by the index, not by looking first. Checking and
 * then inserting leaves a window two concurrent events can both pass through,
 * and the two places this is called from — an HTTP request and a recompute —
 * can genuinely run at the same time.
 */
async function award({ userId, ruleKey, sourceType, sourceId, occurredOn, note }) {
  if (!userId || !ruleKey || !sourceType || sourceId == null) {
    return { ok: false, why: 'incomplete award' };
  }
  const all = await rules();
  const rule = all[ruleKey];
  if (!rule) return { ok: false, why: `no such rule: ${ruleKey}` };
  if (!rule.active) return { ok: false, why: 'rule is switched off' };

  const day = occurredOn || dayOf(Date.now(), businessTz());

  // The cap counts what this person has already been paid for this rule on
  // this business day. Reversals count against it, so a credit taken back
  // frees the slot it used.
  if (rule.daily_cap != null) {
    const hit = await db.one(
      `SELECT count(*)::int AS n FROM pts_ledger
        WHERE user_id = $1 AND rule_key = $2 AND occurred_on = $3
          AND reverses_id IS NULL
          AND id NOT IN (SELECT reverses_id FROM pts_ledger
                          WHERE reverses_id IS NOT NULL AND user_id = $1)`,
      [userId, ruleKey, day],
    );
    if (hit && hit.n >= rule.daily_cap) {
      return { ok: false, why: `daily cap of ${rule.daily_cap} reached`, capped: true };
    }
  }

  const { rows } = await db.query(
    `INSERT INTO pts_ledger
       (user_id, rule_key, points, source_type, source_id, occurred_on, note)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (user_id, rule_key, source_type, source_id) DO NOTHING
     RETURNING *`,
    [userId, ruleKey, rule.points, sourceType, Number(sourceId), day, note || null],
  );
  if (!rows.length) return { ok: false, why: 'already awarded', duplicate: true };
  return { ok: true, row: rows[0] };
}

/**
 * Take an award back.
 *
 * Writes the opposite row rather than deleting anything. Both stay, so the
 * question "why did my February total change" has an answer on the screen.
 * Already-reversed entries are skipped, so this is safe to call twice.
 */
async function reverse({ userId, sourceType, sourceId, ruleKeys = null, note }) {
  const live = await db.many(
    `SELECT l.* FROM pts_ledger l
      WHERE l.source_type = $1 AND l.source_id = $2
        AND ($3::int IS NULL OR l.user_id = $3)
        AND ($4::text[] IS NULL OR l.rule_key = ANY($4))
        AND l.reverses_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM pts_ledger r WHERE r.reverses_id = l.id)`,
    [sourceType, Number(sourceId), userId ?? null, ruleKeys],
  );
  const undone = [];
  for (const row of live) {
    const { rows } = await db.query(
      `INSERT INTO pts_ledger
         (user_id, rule_key, points, source_type, source_id, occurred_on,
          note, reverses_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (user_id, rule_key, source_type, source_id) DO NOTHING
       RETURNING *`,
      // The reversal shares the original's source, so the unique index would
      // refuse it — which is why the source_type carries a suffix. It still
      // points at the same thing and still cannot be written twice.
      [row.user_id, row.rule_key, -row.points, `${row.source_type}:reversed`,
        Number(sourceId), row.occurred_on, note || 'reversed', row.id],
    );
    if (rows.length) undone.push(rows[0]);
  }
  return undone;
}

/** A manager's correction. Always has a person behind it and a reason. */
async function adjust({ userId, points, note, by }) {
  const n = Number(points);
  if (!Number.isInteger(n) || n === 0) {
    return { ok: false, why: 'Give a whole number of points, positive or negative.' };
  }
  if (!String(note || '').trim()) {
    return { ok: false, why: 'Say why.' };
  }
  const day = dayOf(Date.now(), businessTz());
  const row = await db.one(
    `INSERT INTO pts_ledger
       (user_id, rule_key, points, source_type, source_id, occurred_on, note, created_by)
     VALUES ($1,'manual',$2,'manual',
             (SELECT COALESCE(MAX(source_id),0)+1 FROM pts_ledger WHERE source_type='manual'),
             $3,$4,$5)
     RETURNING *`,
    [userId, n, day, String(note).trim().slice(0, 500), by],
  );
  return { ok: true, row };
}

// --------------------------------------------------------------- reading ---

const RANGES = {
  week: "date_trunc('week', CURRENT_DATE)::date",
  month: "date_trunc('month', CURRENT_DATE)::date",
  quarter: "date_trunc('quarter', CURRENT_DATE)::date",
};

/** Totals per person over week, month and quarter, plus the all-time figure. */
async function standings() {
  return db.many(
    `SELECT u.id AS user_id, u.name, u.role,
            COALESCE(SUM(l.points) FILTER (WHERE l.occurred_on >= ${RANGES.week}), 0)::int    AS week,
            COALESCE(SUM(l.points) FILTER (WHERE l.occurred_on >= ${RANGES.month}), 0)::int   AS month,
            COALESCE(SUM(l.points) FILTER (WHERE l.occurred_on >= ${RANGES.quarter}), 0)::int AS quarter,
            COALESCE(SUM(l.points), 0)::int AS total,
            COALESCE(COUNT(*) FILTER (WHERE l.rule_key = 'referral_received'
                                        AND l.points > 0), 0)::int AS referrals
       FROM users u LEFT JOIN pts_ledger l ON l.user_id = u.id
      WHERE u.active AND u.role IN ('rep','caller','manager')
      GROUP BY u.id, u.name, u.role
      ORDER BY month DESC, u.name`,
  );
}

/** One person's running total, and where that puts them. */
async function totalFor(userId) {
  const t = await db.one(
    `SELECT COALESCE(SUM(points), 0)::int AS total,
            COALESCE(SUM(points) FILTER (WHERE occurred_on >= ${RANGES.week}), 0)::int AS week,
            COALESCE(SUM(points) FILTER (WHERE occurred_on >= ${RANGES.week} - 7
                                           AND occurred_on <  ${RANGES.week}), 0)::int AS last_week,
            COALESCE(SUM(points) FILTER (WHERE occurred_on >= ${RANGES.month}), 0)::int AS month
       FROM pts_ledger WHERE user_id = $1`,
    [userId],
  );
  const levels = await db.many('SELECT * FROM pts_levels ORDER BY min_points');
  let at = null; let next = null;
  for (const l of levels) {
    if (t.total >= l.min_points) at = l;
    else if (!next) next = l;
  }
  return { ...t, level: at, next_level: next };
}

/** Every line behind a person's total. */
async function ledgerFor(userId, { limit = 200, from = null, days = null } = {}) {
  return db.many(
    // occurred_on::text, not occurred_on. pg hands a DATE column back as a
    // JS Date at local midnight, which JSON turns into a UTC timestamp —
    // "2026-06-15T04:00:00.000Z" — and anywhere west of Greenwich that
    // renders as the day before. Same trap as fix-list item 8. The ledger
    // is a record of which day somebody earned something; it does not get
    // to be a day out.
    // The practice each line came from, where the line came from a visit or
    // a referral. "Verified visit +5" four times over is a column of
    // numbers; "Sample Neurology · verified visit +5" is a week somebody
    // can recognise.
    `SELECT l.id, l.user_id, l.rule_key, l.points, l.source_type, l.source_id,
            l.occurred_on::text AS occurred_on, l.note, l.created_by,
            l.reverses_id, l.created_at,
            r.label,
            COALESCE(vs.name, rs.name) AS site_name,
            CASE WHEN l.created_by IS NOT NULL THEN cu.name END AS adjusted_by
       FROM pts_ledger l
       LEFT JOIN pts_rules r ON r.rule_key = l.rule_key
       LEFT JOIN users cu ON cu.id = l.created_by
       LEFT JOIN visits lv ON l.source_type = 'visit' AND lv.id = l.source_id
       LEFT JOIN sites vs ON vs.id = lv.site_id
       LEFT JOIN referrals lr ON l.source_type = 'referral' AND lr.id = l.source_id
       LEFT JOIN sites rs ON rs.id = lr.site_id
      WHERE l.user_id = $1
        AND ($2::date IS NULL OR l.occurred_on >= $2)
        AND ($4::int IS NULL OR l.occurred_on >= CURRENT_DATE - $4::int)
      ORDER BY l.occurred_on DESC, l.id DESC
      LIMIT $3`,
    [userId, from, Math.min(1000, Math.max(1, limit)), days],
  );
}

/**
 * The bonus gate: verified visits against stops planned, this month.
 *
 * Read from core on demand rather than stored, so it cannot drift from the
 * thing it describes.
 */
async function gateFor(userId, fence) {
  const r = await db.one(
    `SELECT
       (SELECT count(*)::int FROM plan_stops ps JOIN day_plans p ON p.id = ps.plan_id
         WHERE p.user_id = $1 AND p.plan_date >= date_trunc('month', CURRENT_DATE)
           AND p.plan_date <= CURRENT_DATE) AS planned,
       (SELECT count(*)::int FROM visits v
         WHERE v.user_id = $1 AND v.status = 'complete'
           AND v.meters_from_site <= $2
           AND v.duration_seconds >= 600
           AND v.debrief <> '{}'::jsonb
           AND v.checked_in_at >= date_trunc('month', CURRENT_DATE)) AS verified`,
    [userId, fence],
  );
  const planned = r ? r.planned : 0;
  const verified = r ? r.verified : 0;
  return {
    planned,
    verified,
    rate: planned ? verified / planned : null,
  };
}

module.exports = {
  rules, forget, seed, setRule,
  award, reverse, adjust,
  standings, totalFor, ledgerFor, gateFor,
};
