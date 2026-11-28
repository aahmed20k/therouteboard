// Recompute each practice's summary from what is actually in the database.
//
// Why this exists. A site row carries four summary columns — how many
// prescribers it has, how many are IG-relevant, how many already split their
// business, and the therapy mix behind the chips on every screen. The importer
// used to write all four straight from the spreadsheet it was reading, which is
// correct exactly once: the first time that practice is imported.
//
// It falls apart the moment a second code set lands. Vendor exports often come one book
// per line, so an Anti-Infectives export names a practice's ID prescriber and
// nobody else. The importer would then write n_providers = 1 and a therapy mix
// of {abx} over a practice that genuinely has four IG prescribers and one on
// antibiotics — because that is all its file could see. The Sites screen would
// read "1 prescriber, 1 IV antibiotic" for a practice worth five.
//
// The underlying rows were always right: provider_therapies is upserted per
// line and a narrower import never wipes the others. Only the summary was
// wrong. So the summary stops being something a file asserts and becomes
// something the database derives, which is what it should have been.
//
// Runs after every import, over the practices that import touched.

const db = require('./db');
const lines = require('./lines');

/**
 * @param {number[]} [siteIds]  only these practices; omit for all of them
 * @returns {{sites:number, ms:number}}
 */
async function rollup(siteIds) {
  const started = Date.now();
  const only = Array.isArray(siteIds) && siteIds.length;
  if (Array.isArray(siteIds) && !siteIds.length) return { sites: 0, ms: 0 };

  // One statement. The alternative is a query per practice, which on a
  // statewide import is three thousand round trips to compute four numbers.
  // Codes are slugs (letters and digits), so quoting one inline is safe.
  const primary = String(lines.primary() || '').replace(/[^a-z0-9_]/gi, '');
  const r = await db.query(
    `WITH ids AS (
       ${only ? 'SELECT unnest($1::int[]) AS id' : 'SELECT id FROM sites'}
     ),
     prov AS (
       SELECT p.site_id,
              count(*)::int                                             AS n_providers,
              count(*) FILTER (WHERE p.is_ig_relevant)::int              AS n_ig,
              -- "splitting" means they already send some of this elsewhere, so
              -- there is business to take rather than a relationship to build.
              count(*) FILTER (WHERE p.is_ig_relevant
                                 AND p.send_share IS NOT NULL
                                 AND p.send_share < 1)::int              AS split_ig,
              count(*) FILTER (WHERE p.send_share IS NOT NULL
                                 AND p.send_share < 1)::int              AS split_all
         FROM providers p
         JOIN ids ON ids.id = p.site_id
        WHERE p.active
        GROUP BY p.site_id
     ),
     mix AS (
       SELECT p.site_id, t.code,
              count(*)::int           AS providers,
              sum(pt.claims)::int     AS claims,
              sum(pt.patients)::int   AS patients,
              count(*) FILTER (WHERE pt.send_share IS NOT NULL
                                 AND pt.send_share < 1)::int AS split
         FROM provider_therapies pt
         JOIN providers p ON p.id = pt.provider_id AND p.active
         JOIN therapies  t ON t.id = pt.therapy_id
         JOIN ids ON ids.id = p.site_id
        GROUP BY p.site_id, t.code
     ),
     mixjson AS (
       SELECT site_id,
              jsonb_object_agg(code, jsonb_build_object(
                'providers', providers, 'claims', claims,
                'patients', patients,   'split',  split)) AS m
         FROM mix GROUP BY site_id
     )
     UPDATE sites s SET
       n_providers = COALESCE(prov.n_providers, 0),
       n_ig        = COALESCE(prov.n_ig, 0),
       n_split     = CASE WHEN COALESCE(prov.n_ig, 0) > 0
                          THEN COALESCE(prov.split_ig, 0)
                          ELSE COALESCE(prov.split_all, 0) END,
       -- A list with no product line column still knows about the primary
       -- line, or an import like that would have no line at all.
       therapy_mix = COALESCE(mixjson.m,
         CASE WHEN COALESCE(prov.n_ig, 0) > 0 AND ${primary ? 'TRUE' : 'FALSE'}
              THEN jsonb_build_object('${primary || 'none'}'::text, jsonb_build_object(
                     'providers', prov.n_ig,
                     'claims',    NULL,
                     'patients',  NULL,
                     'split',     COALESCE(prov.split_ig, 0)))
              ELSE '{}'::jsonb END),
       updated_at = now()
     FROM ids
     LEFT JOIN prov    ON prov.site_id    = ids.id
     LEFT JOIN mixjson ON mixjson.site_id = ids.id
     WHERE s.id = ids.id`,
    only ? [siteIds] : []
  );

  return { sites: r.rowCount, ms: Date.now() - started };
}

module.exports = { rollup };
