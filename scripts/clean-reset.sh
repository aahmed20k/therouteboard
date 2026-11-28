#!/usr/bin/env bash
# A genuinely clean database, the way the app itself would build one.
#
# The CLI importer writes practices and prescribers but not the therapy rows —
# those are built by the HTTP import, which is the path the app actually uses.
# Importing with the CLI alone leaves every practice with an empty therapy mix,
# and then any screen with a therapy filter on it has nothing to filter by.
set -e
cd "$(dirname "$0")/.."

pkill -f "node src/server.js" 2>/dev/null || true
sleep 2

bash test/reset.sh > /dev/null 2>&1 || true
psql "postgres://postgres@127.0.0.1:5433/routeboard" -c "
  TRUNCATE providers, provider_therapies, sites RESTART IDENTITY CASCADE;
  TRUNCATE clusters RESTART IDENTITY CASCADE;
  TRUNCATE error_log;" > /dev/null

npm start > /tmp/server.log 2>&1 &
until curl -s --max-time 2 http://localhost:3000/healthz | grep -q '"ok":true'; do sleep 1; done

C=$(curl -s -D- -o /dev/null -X POST http://localhost:3000/api/login \
      -H 'content-type: application/json' \
      -d '{"email":"manager@example.test","password":"localtestpassword1"}' \
    | grep -i '^set-cookie' | cut -d' ' -f2 | cut -d';' -f1)
# Which list to load. Defaults to the synthetic list (generate it with
# `node test/fixtures-big.js`); set RB_FIXTURE to load another workbook.
RB_FIXTURE="${RB_FIXTURE:-test/fixtures/big.xlsx}"
echo "importing $RB_FIXTURE"
curl -s -H "cookie: $C" -F "file=@$RB_FIXTURE" \
  http://localhost:3000/api/import/commit \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);
      console.log('imported:', j.sitesCreated, 'sites,', j.providersCreated,
        'prescribers,', j.therapyRows, 'therapy rows');});"

node -r dotenv/config -e "
  require('./src/clustering').rebuild({}).then(r => {
    console.log('clusters:', r.clusters, '| placed:', r.placed);
    return require('./src/db').pool.end();
  });"

psql "postgres://postgres@127.0.0.1:5433/routeboard" -tAc "
  SELECT (SELECT count(*) FROM sites) || ' sites, '
      || (SELECT count(*) FROM providers) || ' prescribers, '
      || (SELECT count(*) FROM provider_therapies) || ' therapy rows, '
      || (SELECT count(*) FROM clusters WHERE active) || ' clusters, '
      || (SELECT count(*) FROM error_log) || ' logged errors';"
