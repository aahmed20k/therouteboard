// Taking one entry out of the history, and putting it back.
//
// Four things can be archived: a visit, a call, a referral, and a route (a day
// plan together with all of its stops). Each one leaves its table and is kept
// as JSON in archived_items, which means every query that reads those tables
// is correct without being changed — the row is genuinely gone, not flagged.
// The archived_items table in migrations/001_baseline.sql is why that matters.
//
// Two stages, because deleting history is not a thing to do by accident:
//
//   archive   the row leaves the live tables and stops counting anywhere.
//             Reversible, exactly, including its id.
//   delete    the archived copy is dropped. Nothing to undo.
//
// What this file will not do: archive a visit that a referral has been
// attributed to. That attribution is the only evidence the app has that the
// driving is working, and quietly breaking it to tidy a list is a bad trade.
// It says so instead, and names the referral.

const db = require('./db');
const { words: W } = require('./terms');

const KINDS = ['visit', 'call', 'referral', 'route'];

// The tables each kind owns, in the order rows have to be put back: a stop
// cannot exist before its plan does.
const TABLES = {
  visit: ['visits'],
  call: ['calls'],
  referral: ['referrals'],
  route: ['day_plans', 'plan_stops'],
};

const asDay = (v) => {
  if (!v) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  const s = String(v);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
};

/**
 * Recent entries, newest first, as a list somebody can pick from.
 *
 * Deliberately one query per kind rather than a union: the four are different
 * shapes, and the labels are what make the list readable.
 */
async function recent({ kind = null, limit = 40 } = {}) {
  const n = Math.max(1, Math.min(200, Number(limit) || 40));
  const want = kind && KINDS.includes(kind) ? [kind] : KINDS;
  const out = [];

  if (want.includes('visit')) {
    const rows = await db.many(
      `SELECT v.id, v.checked_in_at AS at, v.outcome, s.name AS site, u.name AS who
       FROM visits v JOIN sites s ON s.id = v.site_id
       LEFT JOIN users u ON u.id = v.user_id
       ORDER BY v.checked_in_at DESC NULLS LAST LIMIT $1`, [n]
    );
    for (const r of rows) {
      out.push({
        kind: 'visit',
        id: r.id,
        label: `Visit — ${r.site}`,
        detail: [r.who, r.outcome ? String(r.outcome).replace(/_/g, ' ') : null]
          .filter(Boolean).join(' · '),
        at: r.at,
      });
    }
  }

  if (want.includes('call')) {
    const rows = await db.many(
      `SELECT c.id, c.called_at AS at, c.outcome, s.name AS site, u.name AS who
       FROM calls c JOIN sites s ON s.id = c.site_id
       LEFT JOIN users u ON u.id = c.user_id
       ORDER BY c.called_at DESC NULLS LAST LIMIT $1`, [n]
    );
    for (const r of rows) {
      out.push({
        kind: 'call',
        id: r.id,
        label: `Call — ${r.site}`,
        detail: [r.who, r.outcome ? String(r.outcome).replace(/_/g, ' ') : null]
          .filter(Boolean).join(' · '),
        at: r.at,
      });
    }
  }

  if (want.includes('referral')) {
    const rows = await db.many(
      `SELECT r.id, r.received_date AS at, r.therapy, r.status, s.name AS site
       FROM referrals r JOIN sites s ON s.id = r.site_id
       ORDER BY r.received_date DESC NULLS LAST, r.id DESC LIMIT $1`, [n]
    );
    for (const r of rows) {
      out.push({
        kind: 'referral',
        id: r.id,
        label: `${W().Referral} — ${r.site}`,
        detail: [r.therapy, r.status].filter(Boolean).join(' · '),
        at: r.at,
      });
    }
  }

  if (want.includes('route')) {
    const rows = await db.many(
      `SELECT p.id, p.plan_date AS at, u.name AS who, z.name AS zone,
              count(ps.id)::int AS stops
       FROM day_plans p LEFT JOIN users u ON u.id = p.user_id
       LEFT JOIN zones z ON z.id = p.zone_id
       LEFT JOIN plan_stops ps ON ps.plan_id = p.id
       GROUP BY p.id, u.name, z.name
       ORDER BY p.plan_date DESC LIMIT $1`, [n]
    );
    for (const r of rows) {
      out.push({
        kind: 'route',
        id: r.id,
        label: `Route — ${r.who || 'somebody'}`,
        detail: [r.zone, `${r.stops} stop${r.stops === 1 ? '' : 's'}`].filter(Boolean).join(' · '),
        at: r.at,
      });
    }
  }

  return out
    .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
    .slice(0, n);
}

// Why this entry should not be taken out without being asked twice, or null
// when there is nothing to say.
//
// Two different things used to be refused in the same breath. One is a rule
// about what is possible — a visit being written right now cannot be moved
// out from under the rep writing it. The others are warnings: the entry is
// evidence of something, and whoever is archiving it may not have noticed.
// A warning that cannot be overridden is a rule, and it was being enforced as
// one — "the rep has already worked part of that day" made a route from a
// cancelled trip impossible to get rid of, for ever.
//
// So a warning says `hard: false` and asks again. Archiving keeps a full copy
// either way; this is a prompt, not a lock.
async function blockedBecause(kind, id) {
  if (kind === 'visit') {
    const ref = await db.one(
      `SELECT r.id, s.name AS site FROM referrals r JOIN sites s ON s.id = r.site_id
       WHERE r.attributed_visit_id = $1 LIMIT 1`, [id]
    );
    if (ref) {
      return { hard: false,
        why: `${W().A_referral} from ${ref.site} is recorded as having followed this visit. `
          + 'Archiving it takes away the evidence that the visiting is working.' };
    }
    const live = await db.one(
      "SELECT id FROM visits WHERE id = $1 AND status = 'in_progress'", [id]
    );
    // The one real rule here: the rep is writing this up as we speak.
    if (live) {
      return { hard: true,
        why: 'That visit is happening right now. Wait until the rep has finished it.' };
    }
  }
  if (kind === 'call') {
    const ref = await db.one(
      `SELECT r.id, s.name AS site FROM referrals r JOIN sites s ON s.id = r.site_id
       WHERE r.attributed_call_id = $1 LIMIT 1`, [id]
    );
    if (ref) {
      return { hard: false,
        why: `${W().A_referral} from ${ref.site} is recorded as having followed this call. `
          + 'Archiving it takes away the evidence that the calling is working.' };
    }
  }
  if (kind === 'route') {
    const started = await db.one(
      `SELECT count(*)::int n FROM plan_stops ps
        WHERE ps.plan_id = $1 AND ps.status <> 'pending'`, [id]
    );
    if (started && started.n) {
      return { hard: false,
        why: `The rep has already worked ${started.n === 1 ? 'a stop' : `${started.n} stops`} `
          + 'on that day. The visits themselves are kept — this takes away the route '
          + 'they were driving.' };
    }
  }
  return null;
}

/** Everything that belongs to one entry, as rows keyed by table. */
async function collect(client, kind, id) {
  if (kind === 'route') {
    const plan = (await client.query('SELECT * FROM day_plans WHERE id = $1', [id])).rows;
    if (!plan.length) return null;
    const stops = (await client.query(
      'SELECT * FROM plan_stops WHERE plan_id = $1 ORDER BY seq', [id])).rows;
    return { day_plans: plan, plan_stops: stops };
  }
  const table = TABLES[kind][0];
  const rows = (await client.query(`SELECT * FROM ${table} WHERE id = $1`, [id])).rows;
  if (!rows.length) return null;
  return { [table]: rows };
}

/**
 * Move one entry into the archive. Returns the archived row, or an error
 * message the screen can show.
 */
async function archive(kind, id, byUserId, { force = false } = {}) {
  // Four different answers, because they mean four different things to
  // whoever is looking at the screen: you asked for something that is not a
  // thing, you asked for something that is not there, you asked for something
  // the app will not do, and — the one that was missing — you asked for
  // something worth checking you meant.
  if (!KINDS.includes(kind)) {
    return { code: 400, error: 'That is not something that can be archived.' };
  }
  const blocked = await blockedBecause(kind, id);
  if (blocked && (blocked.hard || !force)) {
    return {
      code: 409,
      error: blocked.why,
      needs_confirm: !blocked.hard,
    };
  }

  const described = (await recent({ kind, limit: 200 })).find((x) => x.id === Number(id));

  return db.tx(async (client) => {
    // One at a time, so two people clearing up at once cannot half-archive the
    // same route.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`archive:${kind}:${id}`]);
    const payload = await collect(client, kind, id);
    if (!payload) return { code: 404, error: 'That entry is already gone.' };

    const row = (await client.query(
      `INSERT INTO archived_items (kind, ref_id, label, detail, happened_at, payload, archived_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [kind, id,
        described ? described.label : `${kind} ${id}`,
        described ? described.detail : null,
        described ? described.at : null,
        JSON.stringify(payload), byUserId || null]
    )).rows[0];

    // Children first is not needed — plan_stops cascade from day_plans — but
    // being explicit means a future table with no cascade cannot leave orphans.
    if (kind === 'route') {
      await client.query('DELETE FROM plan_stops WHERE plan_id = $1', [id]);
      await client.query('DELETE FROM day_plans WHERE id = $1', [id]);
    } else {
      await client.query(`DELETE FROM ${TABLES[kind][0]} WHERE id = $1`, [id]);
    }
    return { item: row };
  });
}

// Put a saved row back under its own id. Columns are taken from the JSON, so a
// column added since it was archived simply takes its default.
async function insertRow(client, table, row) {
  const cols = Object.keys(row);
  if (!cols.length) return;
  const names = cols.map((c) => `"${c}"`).join(', ');
  const marks = cols.map((_, i) => `$${i + 1}`).join(', ');
  await client.query(
    `INSERT INTO ${table} (${names}) VALUES (${marks}) ON CONFLICT (id) DO NOTHING`,
    cols.map((c) => row[c])
  );
  // The table's own counter has to be moved past a restored id, or the next
  // insert collides with the row that was just put back.
  await client.query(
    `SELECT setval(pg_get_serial_sequence($1, 'id'),
       GREATEST((SELECT COALESCE(max(id), 1) FROM ${table}), 1))`, [table]
  );
}

/** Put one archived entry back. */
async function restore(archiveId) {
  return db.tx(async (client) => {
    const item = (await client.query(
      'SELECT * FROM archived_items WHERE id = $1 FOR UPDATE', [archiveId])).rows[0];
    if (!item) return { code: 404, error: 'That entry is not in the archive.' };

    const payload = item.payload || {};
    for (const table of TABLES[item.kind] || []) {
      for (const row of payload[table] || []) {
        try {
          await insertRow(client, table, row);
        } catch (e) {
          // The usual cause is something the row pointed at having been
          // removed in the meantime — the practice, the rep, the plan.
          return {
            code: 409,
            error: 'That entry cannot be put back: something it referred to '
              + 'has since been removed. It is still in the archive.',
          };
        }
      }
    }
    await client.query('DELETE FROM archived_items WHERE id = $1', [archiveId]);
    return { restored: { kind: item.kind, id: item.ref_id, label: item.label } };
  });
}

/** Drop an archived entry for good. */
async function destroy(archiveId) {
  const row = await db.one('DELETE FROM archived_items WHERE id = $1 RETURNING kind, label',
    [archiveId]);
  return row ? { deleted: row } : { error: 'That entry is not in the archive.' };
}

/** Drop everything in the archive. */
async function empty() {
  const r = await db.query('DELETE FROM archived_items');
  return { deleted: r.rowCount };
}

/** What is in the archive, newest first. */
async function list({ limit = 100 } = {}) {
  const rows = await db.many(
    `SELECT a.id, a.kind, a.ref_id, a.label, a.detail, a.happened_at, a.archived_at,
            u.name AS archived_by_name
     FROM archived_items a LEFT JOIN users u ON u.id = a.archived_by
     ORDER BY a.archived_at DESC LIMIT $1`,
    [Math.max(1, Math.min(500, Number(limit) || 100))]
  );
  return rows.map((r) => ({ ...r, happened_on: asDay(r.happened_at) }));
}

async function count() {
  const r = await db.one('SELECT count(*)::int AS n FROM archived_items');
  return (r && r.n) || 0;
}

module.exports = { KINDS, recent, archive, restore, destroy, empty, list, count, blockedBecause };
