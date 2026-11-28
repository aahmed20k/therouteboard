// Putting the clusters in the database and keeping their ids still.
//
// src/clusters.js does the grouping and knows nothing about storage. This file
// is the other half: it reads the practices, asks for a grouping, and then —
// the part that actually matters — works out which of the groups it just got
// back are the clusters that were already there.
//
// Why that matters. A cluster is assigned to a rep and comes round again on a
// two- or three-week cycle. If a rebuild handed every group a fresh id, then
// the first time a practice was added, deactivated or re-geocoded, every
// assignment and every cycle would be pointing at clusters that no longer
// exist, and a rep would open Monday to find a different day than the one they
// were shown last week. So a grouping is matched onto the existing clusters by
// who is still in it, and a cluster keeps its id as long as half of it is the
// same practices.
//
// A cluster that genuinely has no successor is deactivated rather than
// deleted. Something in the trail points at it.

const db = require('./db');
const clusters = require('./clusters');

// How much of a cluster has to survive for it to still be that cluster.
// Measured against the larger of the two, so a cluster cannot keep its id by
// shedding most of its practices, and a big new group cannot inherit the id of
// a small old one it happens to swallow.
const SAME_CLUSTER = 0.5;

/** The settings the manager has chosen, with the defaults behind them. */
async function settings() {
  const row = await db.one('SELECT * FROM cluster_settings WHERE id = 1');
  return {
    radius_mi: Number(row?.radius_mi ?? clusters.DEFAULTS.radius_mi),
    max_sites: Number(row?.max_sites ?? clusters.DEFAULTS.max_sites),
    merge_mi: Number(row?.merge_mi ?? clusters.DEFAULTS.merge_mi),
    built_at: row?.built_at || null,
  };
}

/**
 * Match freshly built groups onto the clusters already in the table.
 *
 * Greedy on the size of the overlap: the pairing that shares the most
 * practices is settled first, then the next, and an id is only ever used once.
 * Taking the biggest overlaps first is what stops a cluster that split in two
 * from handing its id to the smaller half.
 *
 * @returns Map from index in `built` to an existing cluster id
 */
function matchToExisting(built, existing) {
  const pairs = [];
  for (let i = 0; i < built.length; i++) {
    const fresh = new Set(built[i].site_ids);
    for (const old of existing) {
      let shared = 0;
      for (const id of old.site_ids) if (fresh.has(id)) shared++;
      if (!shared) continue;
      const larger = Math.max(fresh.size, old.site_ids.length);
      if (shared / larger < SAME_CLUSTER) continue;
      pairs.push({ i, id: old.id, shared, larger });
    }
  }
  // Biggest overlap wins; ties go to the pairing that is proportionally the
  // better fit, then to the lower cluster id so a rebuild is repeatable.
  pairs.sort((a, b) => (b.shared - a.shared)
    || ((b.shared / b.larger) - (a.shared / a.larger))
    || (a.id - b.id));

  const takenNew = new Set();
  const takenOld = new Set();
  const out = new Map();
  for (const p of pairs) {
    if (takenNew.has(p.i) || takenOld.has(p.id)) continue;
    takenNew.add(p.i);
    takenOld.add(p.id);
    out.set(p.i, p.id);
  }
  return out;
}

/**
 * Rebuild every cluster from the current practice list.
 *
 * @param opts.by   user id to record against the rebuild
 * @param opts      radius_mi / max_sites / merge_mi override the stored
 *                  settings and are saved when supplied, which is how the
 *                  manager changes them
 */
async function rebuild(opts = {}) {
  const stored = await settings();
  const cfg = {
    radius_mi: Number(opts.radius_mi ?? stored.radius_mi),
    max_sites: Number(opts.max_sites ?? stored.max_sites),
    merge_mi: Number(opts.merge_mi ?? stored.merge_mi),
  };

  const sites = await db.many(
    `SELECT id, lat, lng, city FROM sites
      WHERE active AND lat IS NOT NULL AND lng IS NOT NULL
      ORDER BY id`,
  );
  const built = clusters.build(sites, cfg).clusters;

  return db.tx(async (c) => {
    const existing = await c.query(
      `SELECT cl.id,
              COALESCE(array_agg(s.id ORDER BY s.id)
                       FILTER (WHERE s.id IS NOT NULL), '{}') AS site_ids
         FROM clusters cl
         LEFT JOIN sites s ON s.cluster_id = cl.id AND s.active
        WHERE cl.active
        GROUP BY cl.id`,
    );
    const matched = matchToExisting(built, existing.rows);

    const keptIds = [];
    for (let i = 0; i < built.length; i++) {
      const b = built[i];
      const id = matched.get(i);
      let clusterId = id;
      if (id) {
        await c.query(
          `UPDATE clusters
              SET label = $2, lat = $3, lng = $4, radius_mi = $5, n_sites = $6,
                  code = $7, active = TRUE, built_at = now()
            WHERE id = $1`,
          [id, b.label, b.lat, b.lng, b.radius_mi, b.site_ids.length, b.code],
        );
      } else {
        const row = await c.query(
          `INSERT INTO clusters (label, lat, lng, radius_mi, n_sites, code)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [b.label, b.lat, b.lng, b.radius_mi, b.site_ids.length, b.code],
        );
        clusterId = row.rows[0].id;
      }
      keptIds.push(clusterId);
      await c.query(
        'UPDATE sites SET cluster_id = $1 WHERE id = ANY($2::int[])',
        [clusterId, b.site_ids],
      );
    }

    // Anything that did not come back this time: the practices are gone or
    // have moved on. Clear the pointers first so no site is left aimed at a
    // cluster nobody is maintaining.
    await c.query(
      `UPDATE sites SET cluster_id = NULL
        WHERE cluster_id IS NOT NULL AND NOT (cluster_id = ANY($1::int[]))`,
      [keptIds],
    );
    // A cluster somebody has already been sent to is not retired by a
    // rebuild.
    //
    // Routes are built from clusters now, so a cluster going inactive under
    // a day that is already on somebody's calendar leaves a rep with a day
    // whose territory no longer exists — and the manager who pressed
    // Rebuild to tune a radius would have no idea they had done it. The
    // rule is the one agreed in V2-NOTES: a rebuild never changes days
    // already scheduled. It affects routes built after it.
    //
    // The cluster stays active with the practices it has left, which may be
    // none; it stops being offered for new days only once the last day
    // referencing it is in the past.
    const pinned = await c.query(
      `SELECT DISTINCT cluster_id FROM day_plans
        WHERE cluster_id IS NOT NULL AND plan_date >= CURRENT_DATE`,
    );
    const spare = pinned.rows.map((r) => r.cluster_id)
      .filter((id) => !keptIds.includes(id));

    await c.query(
      `UPDATE clusters SET active = FALSE, n_sites = 0
        WHERE active AND NOT (id = ANY($1::int[]))`,
      [keptIds.concat(spare)],
    );
    // A practice with no usable coordinates has no cluster, and nothing here
    // should invent one for it.
    await c.query(
      `UPDATE sites SET cluster_id = NULL
        WHERE cluster_id IS NOT NULL
          AND (NOT active OR lat IS NULL OR lng IS NULL)`,
    );

    await c.query(
      `UPDATE cluster_settings
          SET radius_mi = $1, max_sites = $2, merge_mi = $3,
              built_at = now(), built_by = $4
        WHERE id = 1`,
      [cfg.radius_mi, cfg.max_sites, cfg.merge_mi, opts.by || null],
    );

    const placed = built.reduce((a, b) => a + b.site_ids.length, 0);
    const unplaced = await c.query(
      `SELECT count(*)::int AS n FROM sites
        WHERE active AND (lat IS NULL OR lng IS NULL)`,
    );
    return {
      clusters: built.length,
      placed,
      unplaced: unplaced.rows[0].n,
      kept: matched.size,
      created: built.length - matched.size,
      // Named rather than counted, so the manager who pressed the button
      // can see which days they did not disturb.
      pinned_by_scheduled_days: spare,
      settings: cfg,
    };
  });
}

/**
 * Every cluster with its practices, for the Map and the Sites filter.
 *
 * `visited_since` colours the circles: pass a date and each cluster comes back
 * with how many of its practices have been visited since then.
 */
async function all({ visitedSince = null } = {}) {
  const rows = await db.many(
    `SELECT cl.id, cl.label, cl.code, cl.lat, cl.lng, cl.radius_mi, cl.n_sites,
            -- Hand-set order of importance. The circle's ring takes its
            -- colour from this; the fill stays coverage. Two different
            -- questions — does it matter, and have we been — and one circle
            -- to answer both.
            cl.rank, cl.rank_note,
            COALESCE(array_agg(s.id ORDER BY s.id)
                     FILTER (WHERE s.id IS NOT NULL), '{}') AS site_ids
       FROM clusters cl
       LEFT JOIN sites s ON s.cluster_id = cl.id AND s.active
      WHERE cl.active
      GROUP BY cl.id
      ORDER BY cl.label`,
  );
  if (!visitedSince) return rows.map((r) => ({ ...r, done: 0, state: 'red' }));

  const seen = await db.many(
    `SELECT DISTINCT site_id FROM visits
      WHERE checked_in_at >= $1 AND site_id IS NOT NULL`,
    [visitedSince],
  );
  const visited = new Set(seen.map((r) => r.site_id));
  return rows.map((r) => ({ ...r, ...clusters.coverage(r.site_ids, visited) }));
}

/** The practices with coordinates nobody can trust, for the Map's warning. */
async function geoQuality() {
  const row = await db.one(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE geo_source = 'zip_centroid')::int AS centroid,
            count(*) FILTER (WHERE lat IS NULL OR lng IS NULL)::int AS unplaced
       FROM sites WHERE active`,
  );
  return row || { total: 0, centroid: 0, unplaced: 0 };
}

module.exports = { rebuild, all, settings, geoQuality, matchToExisting, SAME_CLUSTER };
