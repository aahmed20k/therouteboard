#!/usr/bin/env node
// Replace ZIP-centroid coordinates with real street coordinates.
//
// Arrival detection needs this. Run it once after your first import, and again
// after any import that adds sites.
//
//   node scripts/geocode-sites.js            # only sites still on a ZIP centroid
//   node scripts/geocode-sites.js --all      # re-geocode everything except manual
//   node scripts/geocode-sites.js --limit 20 # try a handful first
//   node scripts/geocode-sites.js --dry      # show what would change
//
// Never touches a site whose coordinates were set by hand or confirmed by a rep
// standing at the door: those outrank a geocoder.
require('dotenv').config();
const db = require('../src/db');
const { geocodeSites } = require('../src/geocode');
const { miles } = require('../src/scoring');

(async () => {
  const args = process.argv.slice(2);
  const all = args.includes('--all');
  const dry = args.includes('--dry');
  const li = args.indexOf('--limit');
  const limit = li >= 0 ? Number(args[li + 1]) : null;

  const where = all
    ? `geo_source IN ('zip_centroid','geocoded')`
    : `geo_source = 'zip_centroid'`;
  const sites = await db.many(
    `SELECT id, name, addr, city, state, zip, lat, lng, geo_source
     FROM sites WHERE active AND ${where}
     ORDER BY n_ig DESC, id ${limit ? 'LIMIT ' + Number(limit) : ''}`
  );

  if (!sites.length) {
    console.log('Nothing to geocode — every active site already has precise coordinates.');
    await db.pool.end();
    return;
  }

  console.log(`Geocoding ${sites.length} site${sites.length === 1 ? '' : 's'} via the US Census geocoder.`);
  console.log('Highest-value sites first, so a partial run still helps.\n');

  const res = await geocodeSites(sites, (ev) => {
    const tag = ev.result === 'placed' ? 'ok   ' : ev.result === 'missed' ? 'miss ' : 'ERR  ';
    let extra = '';
    if (ev.result === 'placed' && ev.site.lat != null) {
      const moved = miles({ lat: ev.site.lat, lng: ev.site.lng }, ev.hit);
      extra = `moved ${moved.toFixed(2)} mi`;
    } else if (ev.result === 'error') {
      extra = ev.error;
    }
    console.log(
      `${tag} [${String(ev.i).padStart(3)}/${ev.n}] ${String(ev.site.name).slice(0, 44).padEnd(44)} ${extra}`
    );
  });

  console.log(`\nplaced ${res.placed.length}   not found ${res.missed.length}   errors ${res.errors.length}`);

  if (dry) {
    console.log('\ndry run — nothing written');
    await db.pool.end();
    return;
  }

  let written = 0;
  await db.tx(async (client) => {
    for (const p of res.placed) {
      await client.query(
        `UPDATE sites SET lat = $2, lng = $3, geo_source = 'geocoded', updated_at = now()
         WHERE id = $1 AND geo_source IN ('zip_centroid','geocoded')`,
        [p.id, p.lat, p.lng]
      );
      written++;
    }
  });
  console.log(`\nwrote precise coordinates for ${written} sites.`);

  if (res.missed.length) {
    console.log('\nCould not place these — they keep their ZIP centroid, and the app will');
    console.log('ask the rep to confirm arrival by hand at them:');
    for (const m of res.missed.slice(0, 20)) {
      console.log(`  ${m.name} — ${m.addr}, ${m.city} ${m.zip}`);
    }
    if (res.missed.length > 20) console.log(`  ...and ${res.missed.length - 20} more`);
  }

  const left = await db.one(
    `SELECT count(*)::int n FROM sites WHERE active AND geo_source = 'zip_centroid'`
  );
  console.log(`\n${left.n} active sites still on a ZIP centroid.`);
  await db.pool.end();
})().catch((e) => { console.error(e.message); process.exit(1); });
