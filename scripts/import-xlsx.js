#!/usr/bin/env node
// Import a provider list straight from the command line. Same code path the
// admin upload uses, so a CLI import and a browser import cannot drift apart.
//   node scripts/import-xlsx.js path/to/list.xlsx [--dry]
require('dotenv').config();
const path = require('path');
const db = require('../src/db');
const { parseWorkbook } = require('../src/importer');

(async () => {
  const file = process.argv[2];
  const dry = process.argv.includes('--dry');
  if (!file) {
    console.error('usage: node scripts/import-xlsx.js <file.xlsx> [--dry]');
    process.exit(1);
  }

  // The account's product lines and competitors, so the file is read the way
  // the app would read it.
  await require('../src/account').load().catch(() => {});
  const parsed = await parseWorkbook(file, path.basename(file));
  console.log(`file          ${parsed.filename} (sheet "${parsed.sheetName}")`);
  console.log(`rows          ${parsed.rowCount}  (skipped ${parsed.skipped})`);
  console.log(`sites         ${parsed.sites.length}`);
  console.log(`providers     ${parsed.sites.reduce((a, s) => a + s.nProviders, 0)}`);
  console.log(`IG-relevant   ${parsed.sites.reduce((a, s) => a + s.nIg, 0)}`);
  console.log(`zones         ${[...new Set(parsed.sites.map((s) => s.zone))].length}`);
  console.log('columns matched:');
  for (const [k, v] of Object.entries(parsed.mapping)) console.log(`  ${k.padEnd(13)} <- ${v}`);

  if (parsed.warnings.length) {
    const kinds = {};
    parsed.warnings.forEach((w) => { kinds[w.kind] = (kinds[w.kind] || 0) + 1; });
    console.log('warnings:', Object.entries(kinds).map(([k, n]) => `${k}=${n}`).join('  '));
    for (const w of parsed.warnings.slice(0, 15)) console.log(`  [${w.kind}] ${w.detail}`);
    if (parsed.warnings.length > 15) console.log(`  ...and ${parsed.warnings.length - 15} more`);
  }

  if (dry) { console.log('\ndry run — nothing written'); await db.pool.end(); return; }

  const stats = await db.tx(async (client) => {
    const s = { sitesCreated: 0, sitesUpdated: 0, providersCreated: 0, providersUpdated: 0 };
    const zoneIds = new Map();
    for (const name of new Set(parsed.sites.map((x) => x.zone))) {
      const r = await client.query(
        `INSERT INTO zones (name) VALUES ($1)
         ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name RETURNING id`, [name]
      );
      zoneIds.set(name, r.rows[0].id);
    }
    for (const site of parsed.sites) {
      const prior = await client.query(
        'SELECT id, geo_source, name_verified FROM sites WHERE addr_key = $1', [site.addrKey]
      );
      let siteId;
      if (prior.rows.length) {
        const p = prior.rows[0];
        siteId = p.id;
        const keepGeo = p.geo_source === 'manual';
        await client.query(
          `UPDATE sites SET
             name = CASE WHEN $2 THEN name ELSE $3 END,
             name_source = $4, addr = $5, city = $6, state = $7, zip = $8,
             phone = COALESCE($9, phone),
             lat = CASE WHEN $10 THEN lat ELSE $11 END,
             lng = CASE WHEN $10 THEN lng ELSE $12 END,
             geo_source = CASE WHEN $10 THEN geo_source ELSE $13 END,
             zone_id = $14, n_providers = $15, n_ig = $16, n_split = $17,
             dom_category = $18, top_orgs = $19, specialties = $20, updated_at = now()
           WHERE id = $1`,
          [siteId, p.name_verified, site.name, site.nameSource, site.addr, site.city,
           site.state, site.zip, site.phone, keepGeo, site.lat, site.lng, site.geoSource,
           zoneIds.get(site.zone) || null, site.nProviders, site.nIg, site.nSplit,
           site.domCategory, JSON.stringify(site.topOrgs), JSON.stringify(site.specialties)]
        );
        s.sitesUpdated++;
      } else {
        const ins = await client.query(
          `INSERT INTO sites (addr_key, name, name_source, name_verified, addr, city, state, zip,
             phone, lat, lng, geo_source, zone_id, tier, cadence_days,
             n_providers, n_ig, n_split, dom_category, top_orgs, specialties)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
           RETURNING id`,
          [site.addrKey, site.name, site.nameSource, site.nameSource === 'account',
           site.addr, site.city, site.state, site.zip, site.phone, site.lat, site.lng,
           site.geoSource, zoneIds.get(site.zone) || null, site.tier, site.cadenceDays,
           site.nProviders, site.nIg, site.nSplit, site.domCategory,
           JSON.stringify(site.topOrgs), JSON.stringify(site.specialties)]
        );
        siteId = ins.rows[0].id;
        s.sitesCreated++;
      }
      for (const p of site.providers) {
        const r = await client.query(
          `INSERT INTO providers (npi, site_id, name, credential, specialty, subspecialty,
                                  is_ig_relevant, sends_to_org, send_share, org_category)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           ON CONFLICT (npi) DO UPDATE SET
             site_id = EXCLUDED.site_id, name = EXCLUDED.name,
             credential = EXCLUDED.credential, specialty = EXCLUDED.specialty,
             subspecialty = EXCLUDED.subspecialty, is_ig_relevant = EXCLUDED.is_ig_relevant,
             sends_to_org = EXCLUDED.sends_to_org, send_share = EXCLUDED.send_share,
             org_category = EXCLUDED.org_category, active = TRUE, updated_at = now()
           RETURNING (xmax = 0) AS inserted`,
          [p.npi, siteId, p.name, p.credential, p.specialty, p.subspecialty,
           p.isIg, p.sendsTo, p.sendShare, p.orgCategory]
        );
        if (r.rows[0].inserted) s.providersCreated++; else s.providersUpdated++;
      }
    }
    await client.query(
      `INSERT INTO import_batches (filename, row_count, sites_created, sites_updated,
          providers_created, providers_updated, skipped, warnings)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [parsed.filename, parsed.rowCount, s.sitesCreated, s.sitesUpdated,
       s.providersCreated, s.providersUpdated, parsed.skipped, JSON.stringify(parsed.warnings)]
    );
    return s;
  });

  console.log('\nwritten:');
  console.log(`  sites      +${stats.sitesCreated} new, ${stats.sitesUpdated} updated`);
  console.log(`  providers  +${stats.providersCreated} new, ${stats.providersUpdated} updated`);
  await db.pool.end();
})().catch((e) => { console.error(e.message); process.exit(1); });
