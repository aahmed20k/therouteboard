// Rotations, in the database.
//
// src/rotation.js owns the arithmetic — which week of a rotation a date falls
// in, and how to deal clusters round the working days so that each day is a
// patch of map rather than a scattering. It is pure and tested on its own,
// because that arithmetic is the part that fails invisibly: nothing crashes,
// a rep is simply handed the wrong end of the county on a day that otherwise
// reads completely normally.
//
// This file is the other half: storing a rotation, its slots, and which
// clusters each slot covers.
//
// Deleting is deactivation, never a DELETE. Day plans point at a cycle, and a
// route somebody already drove should still be able to say where it came from.

const db = require('./db');
const rotation = require('./rotation');

// ---------------------------------------------------------------- storage ---

/** Every cycle, with its slots and the clusters on each. */
async function list({ kind = null, activeOnly = true } = {}) {
  const cycles = await db.many(
    `SELECT c.*, u.name AS created_by_name
       FROM cycles c LEFT JOIN users u ON u.id = c.created_by
      WHERE ($1::text IS NULL OR c.kind = $1)
        AND ($2::boolean IS FALSE OR c.active)
      ORDER BY c.active DESC, c.name`,
    [kind, activeOnly],
  );
  if (!cycles.length) return [];
  const slots = await db.many(
    `SELECT s.id, s.cycle_id, s.week, s.weekday, s.user_id, u.name AS user_name,
            COALESCE(array_agg(sc.cluster_id ORDER BY sc.cluster_id)
                     FILTER (WHERE sc.cluster_id IS NOT NULL), '{}') AS cluster_ids
       FROM cycle_slots s
       LEFT JOIN users u ON u.id = s.user_id
       LEFT JOIN cycle_slot_clusters sc ON sc.slot_id = s.id
      WHERE s.cycle_id = ANY($1::int[])
      GROUP BY s.id, u.name
      ORDER BY s.week, s.weekday`,
    [cycles.map((c) => c.id)],
  );
  const byCycle = new Map(cycles.map((c) => [c.id, { ...c, slots: [] }]));
  for (const s of slots) byCycle.get(s.cycle_id).slots.push(s);
  return [...byCycle.values()];
}

async function get(id) {
  const all = await list({ activeOnly: false });
  return all.find((c) => c.id === Number(id)) || null;
}

/** Create a rotation and its slots in one go. */
async function create({ name, kind = 'routes', weeks = 3, anchor, perDay = 8, slots = [], by }) {
  return db.tx(async (c) => {
    const row = await c.query(
      `INSERT INTO cycles (name, kind, weeks, anchor_date, per_day, created_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [name, kind, weeks, anchor, perDay, by || null],
    );
    const cycle = row.rows[0];
    for (const s of slots) {
      const ins = await c.query(
        `INSERT INTO cycle_slots (cycle_id, week, weekday, user_id)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (cycle_id, week, weekday, user_id) DO NOTHING
         RETURNING id`,
        [cycle.id, s.week, s.weekday, s.user_id || null],
      );
      if (!ins.rows.length) continue;
      for (const cl of s.cluster_ids || []) {
        await c.query(
          `INSERT INTO cycle_slot_clusters (slot_id, cluster_id) VALUES ($1, $2)
           ON CONFLICT DO NOTHING`,
          [ins.rows[0].id, cl],
        );
      }
    }
    return cycle;
  });
}

/** Replace a rotation's slots, leaving the cycle itself alone. */
async function setSlots(cycleId, slots) {
  return db.tx(async (c) => {
    await c.query('DELETE FROM cycle_slots WHERE cycle_id = $1', [cycleId]);
    for (const s of slots) {
      const ins = await c.query(
        `INSERT INTO cycle_slots (cycle_id, week, weekday, user_id)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [cycleId, s.week, s.weekday, s.user_id || null],
      );
      for (const cl of s.cluster_ids || []) {
        await c.query(
          `INSERT INTO cycle_slot_clusters (slot_id, cluster_id) VALUES ($1, $2)
           ON CONFLICT DO NOTHING`,
          [ins.rows[0].id, cl],
        );
      }
    }
    return { slots: slots.length };
  });
}

async function remove(cycleId) {
  // Deactivated rather than deleted: day plans point at it, and a route a rep
  // already drove should still be able to say where it came from.
  await db.query('UPDATE cycles SET active = FALSE, updated_at = now() WHERE id = $1',
    [cycleId]);
  return { id: Number(cycleId), active: false };
}

// The arithmetic is re-exported so callers need only one require.
module.exports = {
  list, get, create, setSlots, remove,
  weekOf: rotation.weekOf,
  isoWeekday: rotation.isoWeekday,
  mondayOf: rotation.mondayOf,
  datesIn: rotation.datesIn,
  dealClusters: rotation.dealClusters,
};
