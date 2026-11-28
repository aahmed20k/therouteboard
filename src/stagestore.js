// The stage, in the database.
//
// src/stages.js owns the rules and is pure, because the browser has to run
// them too — the debrief tells a rep what their answers will do before they
// press Save, and a second copy of that rule would drift. This file is the
// other half: gathering the evidence, writing the change, and keeping the
// history.
//
// Same split as visitrules.js / appointments.js, and stance.js / the
// encounter route.
//
// Two things to know about how it writes:
//
// Every change goes through apply(), which recomputes from evidence rather
// than being told what to set. A caller that knew the answer could set a
// stage the evidence does not support, and the first time the two disagreed
// nobody would be able to say which was right.
//
// apply() takes a client, not a pool, and every caller hands it the
// transaction the triggering write is already in. A visit that saved and a
// stage that did not is a practice whose history has a hole in it.

const db = require('./db');
const { words: W } = require('./terms');
const stages = require('./stages');

// Who counts as a named contact, as SQL. Kept beside the list in stages.js
// rather than interpolated from it, because an array going into a query is
// the kind of thing that works until somebody adds a role with a quote in it.
const NAMED_SQL = "('prescriber','coordinator','office_manager')";

// Everything the rules need about one practice, in one query.
//
// The counts are done here rather than in the rules so that the backfill and
// the live path cannot ask the database different questions and get different
// stages for the same practice — which is the failure that makes a backfill
// untrustworthy the moment it finishes.
const FACTS = `
  SELECT s.*,
         -- A name from a visit, or the referral contact a caller established.
         -- calls.contact_role is free text ('Front desk', 'Practice manager'),
         -- so it is not safe to match on; sites.referral_contact is the
         -- structured field the caller's own form writes, and it means the
         -- same thing.
         (COALESCE(btrim(s.referral_contact), '') <> ''
          OR EXISTS (SELECT 1 FROM visits v
                      WHERE v.site_id = s.id AND v.status = 'complete'
                        AND v.met_who IN ${NAMED_SQL}
                        AND COALESCE(btrim(v.met_name), '') <> '')
         ) AS has_named_contact,

         -- A meeting that happened, not one in a diary.
         EXISTS (SELECT 1 FROM visits v
                  WHERE v.site_id = s.id AND v.status = 'complete'
                    AND v.visit_type IN ('booked_meeting','lunch')) AS has_held_meeting,

         -- Any referral counts, whatever became of it: they sent us a
         -- patient either way. Decided 24 Nov.
         (SELECT count(*) FROM referrals r WHERE r.site_id = s.id) AS referrals_total,
         (SELECT count(*) FROM referrals r
           WHERE r.site_id = s.id
             AND r.received_date >= (CURRENT_DATE - $2::int)) AS referrals_in_window,
         (SELECT max(r.received_date) FROM referrals r
           WHERE r.site_id = s.id) AS last_referral_at,

         -- For the stall rule. Counted from the stage date, so a practice
         -- that has just moved starts its clock again.
         (SELECT count(*) FROM visits v
           WHERE v.site_id = s.id AND v.status = 'complete'
             AND (s.stage_since IS NULL OR v.checked_in_at >= s.stage_since)
         ) AS visits_since_stage
    FROM sites s
   WHERE s.id = $1`;

/** The evidence for one practice, shaped for src/stages.js. */
async function facts(client, siteId) {
  const q = client ? (sql, args) => client.query(sql, args).then((r) => r.rows[0])
    : (sql, args) => db.one(sql, args);
  const row = await q(FACTS, [siteId, stages.REPEAT_WINDOW_DAYS]);
  if (!row) return null;
  return {
    site: row,
    facts: {
      has_named_contact: !!row.has_named_contact,
      qualified: stages.isQualified(row),
      has_held_meeting: !!row.has_held_meeting,
      referrals_total: Number(row.referrals_total || 0),
      referrals_in_window: Number(row.referrals_in_window || 0),
      last_referral_at: row.last_referral_at || null,
      visits_since_stage: Number(row.visits_since_stage || 0),
      cadence_days: Number(row.cadence_days || 90),
    },
  };
}

/**
 * Recompute one practice's stage and record the change if there is one.
 *
 * Call it inside the transaction that wrote the evidence. Returns null when
 * nothing moved, which is the common case and writes nothing at all.
 *
 * ev: { cause, visit_id, call_id, referral_id, user_id, reason }
 */
async function apply(client, siteId, ev = {}) {
  const got = await facts(client, siteId);
  if (!got) return null;
  const from = stages.clampStage(got.site.stage);
  const to = stages.nextStage(from, got.facts);
  if (to == null) return null;

  await client.query(
    `UPDATE sites SET stage = $2, stage_since = now(), updated_at = now() WHERE id = $1`,
    [siteId, to]
  );
  const r = await client.query(
    `INSERT INTO site_stage_events
       (site_id, from_stage, to_stage, cause, visit_id, call_id, referral_id, user_id, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [siteId, from, to, ev.cause || 'debrief', ev.visit_id || null, ev.call_id || null,
      ev.referral_id || null, ev.user_id || null, ev.reason || null]
  );
  return { from, to, event: r.rows[0] };
}

/**
 * A manager setting it by hand. The one path allowed to go down, and the one
 * that insists on a reason — enforced in stages.setByHand and again by a
 * CHECK on the table, because a history row with no reason is useless.
 */
async function setByHand(siteId, to, reason, userId) {
  return db.tx(async (client) => {
    const row = await client.query('SELECT stage FROM sites WHERE id = $1', [siteId])
      .then((r) => r.rows[0]);
    if (!row) return { ok: false, error: `No such ${W().office}.` };

    const decided = stages.setByHand(row.stage, to, reason);
    if (!decided.ok) return decided;

    await client.query(
      `UPDATE sites SET stage = $2, stage_since = now(), updated_at = now() WHERE id = $1`,
      [siteId, decided.to]
    );
    const ev = await client.query(
      `INSERT INTO site_stage_events
         (site_id, from_stage, to_stage, cause, user_id, reason)
       VALUES ($1,$2,$3,'manager',$4,$5) RETURNING *`,
      [siteId, decided.from, decided.to, userId || null, decided.reason]
    );
    return { ok: true, from: decided.from, to: decided.to, event: ev.rows[0] };
  });
}

/** Park or unpark a practice. The stage it earned is left exactly as it is. */
async function setHold(siteId, hold, reason, userId) {
  const h = hold || null;
  if (h && !['calls_only', 'not_a_fit'].includes(h)) {
    return { ok: false, error: 'Hold must be calls only or not a fit.' };
  }
  const why = String(reason == null ? '' : reason).trim();
  if (h && !why) return { ok: false, error: `A reason is required to park ${W().a_office}.` };

  await db.query(
    `UPDATE sites SET stage_hold = $2, stage_hold_reason = $3,
            stage_hold_at = CASE WHEN $2::text IS NULL THEN NULL ELSE now() END,
            stage_hold_by = CASE WHEN $2::text IS NULL THEN NULL ELSE $4::int END,
            updated_at = now()
       WHERE id = $1`,
    [siteId, h, h ? why : null, userId || null]
  );
  return { ok: true, hold: h };
}

// ------------------------------------------------------------------ reads ---

/** One practice's history, newest first. Drives the sheet and the CSV. */
async function history(siteId) {
  return db.many(
    `SELECT e.*, u.name AS who, v.checked_in_at AS visit_at, r.received_date AS referral_on
       FROM site_stage_events e
       LEFT JOIN users u     ON u.id = e.user_id
       LEFT JOIN visits v    ON v.id = e.visit_id
       LEFT JOIN referrals r ON r.id = e.referral_id
      WHERE e.site_id = $1
      ORDER BY e.created_at DESC, e.id DESC`,
    [siteId]
  );
}

/** How many practices sit at each stage. The dashboard's row of counts. */
async function counts() {
  const rows = await db.many(
    `SELECT stage, count(*)::int AS n FROM sites
      WHERE active AND stage_hold IS NULL GROUP BY stage`
  );
  // 'count', not 'n': a STAGES entry already uses n for the stage number,
  // and spreading a count over it loses the thing the link needs.
  const out = stages.STAGES.map((s) => ({ ...s, count: 0 }));
  for (const r of rows) out[stages.clampStage(r.stage)].count = r.n;
  const held = await db.many(
    `SELECT stage_hold, count(*)::int AS n FROM sites
      WHERE active AND stage_hold IS NOT NULL GROUP BY stage_hold`
  );
  return { stages: out, held: held.map((h) => ({ hold: h.stage_hold, n: h.n })) };
}

/** What moved up, over a window. Advances only — a correction is not news. */
async function movedUp(days = 7) {
  return db.many(
    `SELECT e.*, s.name AS site_name, s.city, u.name AS who
       FROM site_stage_events e
       JOIN sites s ON s.id = e.site_id
       LEFT JOIN users u ON u.id = e.user_id
      WHERE e.created_at >= now() - ($1::int * interval '1 day')
        AND (e.from_stage IS NULL OR e.to_stage > e.from_stage)
      ORDER BY e.created_at DESC`,
    [days]
  );
}

/**
 * Stalled and lapsed, worked out in SQL over the whole list and then checked
 * by the pure rules.
 *
 * The SQL narrows; stages.js decides. Doing the whole thing in SQL would put
 * the thresholds in two places, and doing it all in JavaScript would pull
 * every practice into memory to find the eight that matter.
 */
async function flagged(today = new Date()) {
  const rows = await db.many(
    `SELECT s.id, s.name, s.city, s.tier, s.stage, s.stage_since, s.stage_hold,
            s.cadence_days, s.assigned_to, u.name AS assigned_name,
            (SELECT count(*) FROM visits v
              WHERE v.site_id = s.id AND v.status = 'complete'
                AND (s.stage_since IS NULL OR v.checked_in_at >= s.stage_since)
            )::int AS visits_since_stage,
            (SELECT max(r.received_date) FROM referrals r WHERE r.site_id = s.id)
              AS last_referral_at
       FROM sites s
       LEFT JOIN users u ON u.id = s.assigned_to
      WHERE s.active AND s.stage_hold IS NULL`
  );
  const stalled = [];
  const lapsed = [];
  for (const s of rows) {
    const f = {
      visits_since_stage: s.visits_since_stage,
      cadence_days: s.cadence_days,
      last_referral_at: s.last_referral_at,
    };
    const st = stages.stalled(s, f, today);
    if (st) stalled.push({ ...s, stall: st });
    const lp = stages.lapsed(s, f, today);
    if (lp) lapsed.push({ ...s, lapse: lp });
  }
  // Worst first: longest at the same stage, longest since a referral.
  stalled.sort((a, b) => (b.stall.days || 0) - (a.stall.days || 0));
  lapsed.sort((a, b) => (b.lapse.days || 0) - (a.lapse.days || 0));
  return { stalled, lapsed };
}

/**
 * Advances credited to each person over a window.
 *
 * All six stages are credited by name, including the two that come from
 * referrals. See the note in src/attribution.js: this is a count on one
 * person's own detail screen, not a league table.
 */
async function advancesByUser({ from, to } = {}) {
  // One row per person, grouped once over the events themselves.
  //
  // An earlier version grouped by (user, stage) in a subquery and then
  // counted *those rows* outside it, so somebody who moved two practices to
  // the same stage was reported as having moved one. The per-stage
  // breakdown this endpoint used to return went with it: nothing read it,
  // and Review builds its own from stageAdvances() in src/routes/manager.js.
  return db.many(
    `SELECT e.user_id, u.name AS who, u.role,
            count(*)::int AS advances,
            (count(*) FILTER (WHERE e.to_stage >= $3))::int AS referral_stage_advances,
            max(e.created_at) AS last_at
       FROM site_stage_events e
       JOIN users u ON u.id = e.user_id
      WHERE e.user_id IS NOT NULL
        AND e.cause <> 'backfill'
        AND (e.from_stage IS NULL OR e.to_stage > e.from_stage)
        AND e.created_at >= $1::timestamptz
        AND e.created_at < ($2::timestamptz + interval '1 day')
      GROUP BY e.user_id, u.name, u.role
      ORDER BY advances DESC, u.name`,
    [from, to, stages.FIRST_REFERRAL]
  );
}

/** The soonest thing booked at a practice that has not happened yet. */
async function nextBooked(siteId) {
  return db.one(
    `SELECT booked_kind AS kind, next_step_on AS on
       FROM visits
      WHERE site_id = $1 AND booked_kind IS NOT NULL AND next_step_on IS NOT NULL
        AND next_step_on >= CURRENT_DATE
      ORDER BY next_step_on
      LIMIT 1`,
    [siteId]
  );
}

module.exports = {
  facts, apply, setByHand, setHold,
  history, counts, movedUp, flagged, advancesByUser, nextBooked,
};
