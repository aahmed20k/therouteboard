// Recompute the opportunity roll-up for every practice.
//
// The score's live half — tier and staleness — changes by the hour and stays
// in src/scoring.js as a pure function. This is the other half: who holds the
// business at each practice, how much of it, and how loosely. It changes only
// when a spreadsheet lands or a manager retunes the therapy weights, and
// computing it needs every prescriber-line row at every site, which is 790
// rows here and one site with 233 prescribers of its own. Doing that on each
// page load would be indefensible; doing it twice a month is free.
//
// Called after an import commits and after the weights are saved.

const db = require('./db');
const scoring = require('./scoring');

/**
 * @param {number[]} [siteIds]  only these practices; omit for all of them
 * @returns {{sites:number, winnable:number, ms:number}}
 */
async function recompute(siteIds) {
  const started = Date.now();
  const weights = await db.getSetting('therapy_weights', {});
  const only = Array.isArray(siteIds) && siteIds.length;

  // One pass over the join, grouped in memory. The alternative is a query per
  // site, which on 240 sites is 240 round trips for no benefit.
  const rows = await db.many(
    `SELECT p.site_id, s.name AS site_name, t.code,
            pt.claims, pt.patients, pt.sends_to_org, pt.send_share
       FROM provider_therapies pt
       JOIN providers p  ON p.id = pt.provider_id AND p.active
       JOIN therapies  t ON t.id = pt.therapy_id
       JOIN sites      s ON s.id = p.site_id
      ${only ? 'WHERE p.site_id = ANY($1::int[])' : ''}`,
    only ? [siteIds] : []
  );

  const bySite = new Map();
  for (const r of rows) {
    if (!bySite.has(r.site_id)) bySite.set(r.site_id, { name: r.site_name, rows: [] });
    bySite.get(r.site_id).rows.push(r);
  }

  // A practice with no prescriber-line rows scores zero opportunity rather
  // than null: null means "never computed, fall back to the old formula",
  // and these have been computed — the answer is that there is nothing here
  // on any line we serve.
  const empty = await db.many(
    `SELECT s.id FROM sites s
      WHERE ${only ? 's.id = ANY($1::int[]) AND' : ''} NOT EXISTS (
        SELECT 1 FROM providers p JOIN provider_therapies pt ON pt.provider_id = p.id
         WHERE p.site_id = s.id AND p.active)`,
    only ? [siteIds] : []
  );

  let winnableTotal = 0;
  await db.tx(async (client) => {
    for (const [siteId, g] of bySite) {
      const out = scoring.siteOpportunity(g.rows, weights, g.name);
      winnableTotal += out.winnable;
      await client.query(
        `UPDATE sites SET opportunity_score = $2, winnable_n = $3, holder_mix = $4,
                          opportunity_scored_at = now()
           WHERE id = $1`,
        [siteId, out.opportunity, out.winnable, JSON.stringify(out.mix)]
      );
      // Store each prescriber's grade so the ranking can be explained rather
      // than only asserted — a rep who asks "why is this one above that one"
      // deserves a row, not a shrug.
      for (const g2 of out.graded) {
        await client.query(
          `UPDATE provider_therapies pt SET holder = $3
             FROM providers p, therapies t
            WHERE pt.provider_id = p.id AND pt.therapy_id = t.id
              AND p.site_id = $1 AND t.code = $2
              AND COALESCE(pt.sends_to_org,'') = COALESCE($4,'')`,
          [siteId, g2.code, g2.holder, g2.sends_to_org]
        );
      }
    }
    for (const e of empty) {
      await client.query(
        `UPDATE sites SET opportunity_score = 0, winnable_n = 0, holder_mix = '{}'::jsonb,
                          opportunity_scored_at = now() WHERE id = $1`, [e.id]
      );
    }
  });

  return { sites: bySite.size + empty.length, winnable: winnableTotal, ms: Date.now() - started };
}

module.exports = { recompute };
