#!/usr/bin/env bash
# Manager views: trail recording and retention, day replay, map data,
# drill-downs, export. Needs a running server. Safe to run repeatedly.
set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d ${TESTDB:-routeboard} -tAc"
# Anything this suite runs in-process (the retention sweep) must talk to the
# same database as $PSQL, not whatever .env happens to point at.
DBURL="postgres://postgres:postgres@127.0.0.1:5433/${TESTDB:-routeboard}"
PASS=0; FAIL=0
J=/tmp/rb-mgr; mkdir -p "$J"

login() { curl -s -c "$J/$1.jar" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$2\",\"password\":\"$PW\"}" "$BASE/api/login" >/dev/null; }
as() { local r=$1 m=$2 p=$3 b=${4:-}
  if [ -n "$b" ]; then
    curl -s -o "$J/out" -w '%{http_code}' -b "$J/$r.jar" -X "$m" \
      -H 'Content-Type: application/json' -d "$b" "$BASE$p"
  else
    curl -s -o "$J/out" -w '%{http_code}' -b "$J/$r.jar" -X "$m" "$BASE$p"
  fi; }
check() { if [ "$2" = "$3" ]; then printf 'ok    %-54s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-54s got %s want %s\n' "$1" "$3" "$2"; sed -n '1,2p' "$J/out"; echo; FAIL=$((FAIL+1)); fi; }
assert() { if [ "$2" = "$3" ]; then printf 'ok    %-54s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-54s got "%s" want "%s"\n' "$1" "$3" "$2"; FAIL=$((FAIL+1)); fi; }
gt() { if node -e "process.exit(Number('$2')>Number('$3')?0:1)"; then
    printf 'ok    %-54s %s\n' "$1" "$2"; PASS=$((PASS+1));
  else printf 'FAIL  %-54s %s not > %s\n' "$1" "$2" "$3"; FAIL=$((FAIL+1)); fi; }
v() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval('o'+process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }

login manager manager@example.test
login rep     rep@example.test
login owner   owner@example.test
login intake  intake@example.test

echo "=== map config and pins ==="
code=$(as manager GET /api/map/config); check "map config loads" 200 "$code"
TILE=$(v '.tile_url')
node -e "process.exit(/^https:\/\//.test('$TILE')?0:1)" \
  && { printf 'ok    %-54s %s\n' "a tile URL is configured" "$(echo "$TILE" | cut -c1-40)"; PASS=$((PASS+1)); } \
  || { printf 'FAIL  %-54s %s\n' "tile URL looks wrong" "$TILE"; FAIL=$((FAIL+1)); }
echo "      using fallback tiles: $(v '.using_fallback')"
code=$(as manager GET /api/map/sites); check "map sites load" 200 "$code"
NSITES=$(v '.length'); echo "      sites with coordinates: $NSITES"
gt "every mapped site has coordinates" "$NSITES" 100
HASNULL=$(node -e "
const a=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(a.filter(s=>s.lat==null||s.lng==null).length)")
assert "no mapped site is missing a coordinate" "0" "$HASNULL"
HASSCORE=$(node -e "
const a=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(a.filter(s=>typeof s.score!=='number').length)")
assert "every mapped site carries a priority score" "0" "$HASSCORE"
code=$(as intake GET /api/map/sites); check "intake can read the map (sites:read)" 200 "$code"

echo
echo "=== a simulated day that produces a trail ==="
code=$(as manager GET /api/zones)
ZONE=$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.filter(x=>x.sites>2).sort((a,b)=>b.winnable-a.winnable)[0].name)")
# a day the manager planned is not the rep's to rebuild, so clear today first
TODAY_RESET=$(node -e "console.log(require('$PWD/src/clock').todayIn())")
$PSQL "delete from day_plans where user_id=(select id from users where email='rep@example.test') and plan_date='$TODAY_RESET'" >/dev/null
code=$(as rep POST /api/plan "{\"zone\":\"$ZONE\",\"stops\":4}"); check "route built" 201 "$code"
STOP=$(v '.plan.stops[0].stop_id'); SITE=$(v '.plan.stops[0].id')
SLAT=$(v '.plan.stops[0].lat'); SLNG=$(v '.plan.stops[0].lng')
SNAME=$(v '.plan.stops[0].name')
echo "      first stop: $SNAME at $SLAT,$SLNG"
# Make it precisely located so the geofence can fire.
#
# The coordinates have to actually DIFFER from the ones already stored, or
# there is nothing to correct: an edit that matches what is there is dropped as
# unchanged, geo_source is never promoted off zip_centroid, and the arrival
# below is recorded as manual rather than geofenced — a failure that reads as a
# broken geofence and is nothing of the kind. Same trap as encounter.sh.
#
# Eleven metres, well inside the 150 m fence, so arriving at the original point
# is still an arrival at the corrected one.
SLAT=$(node -e "console.log((Number('$SLAT')+0.0001).toFixed(6))")
code=$(as manager PATCH "/api/sites/$SITE" "{\"lat\":$SLAT,\"lng\":$SLNG}")

PINGS_BEFORE=$($PSQL "select count(*) from route_pings where user_id=2")
code=$(as rep POST "/api/stops/$STOP/en-route" '{}'); check "rep goes en route" 200 "$code"

# drive in: each ping is >60 m from the last, so each should be kept
for OFF in 0.20 0.15 0.10 0.05 0.02 0.005 0.0; do
  LAT=$(node -e "console.log((Number('$SLAT')+Number('$OFF')).toFixed(6))")
  code=$(as rep POST /api/position "{\"lat\":$LAT,\"lng\":$SLNG,\"accuracy_m\":10,\"heading_to\":$SITE}")
done
check "position pings accepted along the drive" 200 "$code"
PINGS_AFTER=$($PSQL "select count(*) from route_pings where user_id=2")
echo "      pings before $PINGS_BEFORE, after $PINGS_AFTER"
gt "a trail was recorded while the route was open" "$PINGS_AFTER" "$PINGS_BEFORE"

echo
echo "=== a stationary phone does not fill the trail with duplicates ==="
P1=$($PSQL "select count(*) from route_pings where user_id=2")
for i in 1 2 3 4 5; do
  code=$(as rep POST /api/position "{\"lat\":$SLAT,\"lng\":$SLNG,\"accuracy_m\":10,\"heading_to\":$SITE}")
done
P2=$($PSQL "select count(*) from route_pings where user_id=2")
assert "five pings from the same spot added nothing" "$P1" "$P2"

echo
echo "=== a rep with no route for today writes no trail ==="
# owner has no plan and cannot post positions; use a rep-role user with no plan
NOPLAN_MAIL="trailless-$$@example.test"
code=$(as manager POST /api/users "{\"email\":\"$NOPLAN_MAIL\",\"name\":\"No Plan Rep\",\"role\":\"rep\"}")
check "second rep invited" 201 "$code"
NOPLAN_ID=$(v '.user.id'); INV=$(v '.invite_url'); TOKEN="${INV##*token=}"
code=$(curl -s -o "$J/out" -w '%{http_code}' -c "$J/noplan.jar" -H 'Content-Type: application/json' \
  -d "{\"token\":\"$TOKEN\",\"password\":\"anotherlongpassword\"}" "$BASE/api/invite/accept")
check "second rep sets a password" 200 "$code"
code=$(curl -s -o "$J/out" -w '%{http_code}' -b "$J/noplan.jar" -X POST -H 'Content-Type: application/json' \
  -d "{\"lat\":$SLAT,\"lng\":$SLNG,\"accuracy_m\":10}" "$BASE/api/position")
check "position accepted from a rep with no route" 200 "$code"
NP=$($PSQL "select count(*) from route_pings where user_id=$NOPLAN_ID")
assert "no trail written without an open route" "0" "$NP"
POS=$($PSQL "select count(*) from rep_positions where user_id=$NOPLAN_ID")
assert "but their current position is still known" "1" "$POS"

echo
echo "=== retention deletes old breadcrumbs ==="
$PSQL "insert into route_pings (user_id, lat, lng, at) values (2, 39.1, -84.5, now() - interval '45 days')" >/dev/null
OLD=$($PSQL "select count(*) from route_pings where at < now() - interval '30 days'")
gt "an old ping exists to be swept" "$OLD" 0
DATABASE_URL="$DBURL" node -e "
const r=require('$PWD/src/retention');
r.sweep().then(x=>{console.log('      swept '+x.removed+' ping(s), retention '+x.retention_days+' days');process.exit(0)})
 .catch(e=>{console.error(e.message);process.exit(1)})"
OLD_AFTER=$($PSQL "select count(*) from route_pings where at < now() - interval '30 days'")
assert "nothing older than the window survives" "0" "$OLD_AFTER"
RECENT=$($PSQL "select count(*) from route_pings where at >= now() - interval '30 days'")
gt "recent breadcrumbs were left alone" "$RECENT" 0

echo
echo "=== finish the day so the replay has something in it ==="
code=$(as rep POST "/api/stops/$STOP/arrive" "{\"lat\":$SLAT,\"lng\":$SLNG,\"accuracy_m\":8}")
check "arrived" 200 "$code"
assert "arrival was geofenced" "geofence" "$(v '.arrival_source')"
code=$(as rep POST /api/encounters "{\"stop_id\":$STOP}"); check "encounter begins" 201 "$code"
ENC=$(v '.encounter.id')
sleep 2
code=$(as rep POST "/api/encounters/$ENC/end" '{
  "outcome":"coordinator","contact_name":"Dana Reyes","contact_role":"referral coordinator",
  "next_action":"Bring the in-network plan list",
  "covered":["Open — Ask who handles infusion referrals here"],
  "debrief":{"how_it_went":"Well","went_well":"Dana was helpful",
    "questions_asked":"Which plans are you in network with?",
    "unprepared_for":"The in-network plan list",
    "practice_stance":"has_patient"}}')
check "encounter ends" 200 "$code"

echo
echo "=== the day picker ==="
code=$(as manager GET /api/days); check "days list loads" 200 "$code"
echo "      rep-days: $(v '.length')"
# counts must match the database, not be inflated by a join
TODAY_BIZ=$(node -e "console.log(require('$PWD/src/clock').todayIn())")
DBSTOPS=$($PSQL "select count(*) from plan_stops ps join day_plans d on d.id=ps.plan_id
  where d.user_id=2 and d.plan_date='$TODAY_BIZ'")
APISTOPS=$(node -e "
const a=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const d=a.find(x=>x.user_id===2&&String(x.plan_date).slice(0,10)==='$TODAY_BIZ');
console.log(d?d.stops:'')")
assert "stop count matches the database" "$DBSTOPS" "$APISTOPS"

echo
echo "=== the day replay ==="
# the business day, the same way the app computes it — not the UTC day
TODAY=$(node -e "console.log(require('$PWD/src/clock').todayIn())")
code=$(as manager GET "/api/timeline?user_id=2&date=$TODAY"); check "timeline loads" 200 "$code"
echo "      events: $(v '.events.length')  trail points: $(v '.trail.length')"
gt "the replay has events" "$(v '.events.length')" 2
# whatever the rep account is called in this database
REPNAME=$($PSQL "select name from users where id=2")
assert "the rep is named" "$REPNAME" "$(v '.rep.name')"
gt "time inside was measured" "$(v '.summary.inside_seconds')" 1
assert "the geofenced arrival is counted" "1" "$(v '.summary.verified_arrivals')"
TYPES=$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log([...new Set(o.events.map(e=>e.type))].sort().join(','))")
echo "      event types: $TYPES"
node -e "process.exit(/arrive/.test('$TYPES') && /encounter/.test('$TYPES') && /depart/.test('$TYPES') ? 0 : 1)" \
  && { printf 'ok    %-54s\n' "replay contains depart, arrive and encounter"; PASS=$((PASS+1)); } \
  || { printf 'FAIL  %-54s %s\n' "replay missing event types" "$TYPES"; FAIL=$((FAIL+1)); }
# match the encounter this test created, not whichever one came first today
DBRIEF=$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const hits=o.events.filter(x=>x.type==='encounter'&&String(x.site_id)==='$SITE'&&x.debrief&&x.debrief.unprepared_for);
const e=hits[hits.length-1];
console.log(e?e.debrief.unprepared_for:'')")
assert "the debrief rides along with the encounter" "The in-network plan list" "$DBRIEF"
gt "driven miles were estimated" "$(v '.summary.driven_miles')" 0

echo
echo "=== timeline validation and permissions ==="
code=$(as manager GET "/api/timeline?date=$TODAY"); check "timeline needs a rep" 400 "$code"
code=$(as manager GET "/api/timeline?user_id=99999&date=$TODAY"); check "unknown rep -> 404" 404 "$code"
code=$(as manager GET "/api/timeline?user_id=2&date=not-a-date"); check "bad date falls back to today" 200 "$code"
assert "it used today" "$TODAY" "$(v '.date')"
code=$(as rep GET "/api/timeline?user_id=2&date=$TODAY"); check "rep cannot replay anyone's day" 403 "$code"
code=$(as owner GET "/api/timeline?user_id=2&date=$TODAY"); check "owner can replay a day" 200 "$code"
code=$(as intake GET /api/days); check "intake cannot list days" 403 "$code"

echo
echo "=== rep drill-down ==="
code=$(as manager GET '/api/reps/2?days=90'); check "rep summary loads" 200 "$code"
gt "encounters counted" "$(v '.totals.encounters')" 0
gt "unique sites counted" "$(v '.totals.unique_sites')" 0
echo "      $(v '.totals.encounters') encounters across $(v '.totals.unique_sites') sites, $(v '.by_day.length') active days"
code=$(as manager GET '/api/reps/99999'); check "unknown rep -> 404" 404 "$code"
code=$(as rep GET '/api/reps/2'); check "rep cannot read a rep summary" 403 "$code"

echo
echo "=== site history ==="
code=$(as manager GET "/api/sites/$SITE/history"); check "site history loads" 200 "$code"
gt "it has visits" "$(v '.totals.visits')" 0
echo "      $(v '.totals.visits') visits, $(v '.providers.length') providers, $(v '.contacts.length') contacts"
assert "attribution block present" "true" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.attribution!==null&&o.attribution!==undefined)")"
code=$(as manager GET '/api/sites/99999/history'); check "unknown site -> 404" 404 "$code"
code=$(as rep GET "/api/sites/$SITE/history"); check "rep can read a site's history" 200 "$code"

echo
echo "=== CSV export ==="
for W in visits sites referrals; do
  code=$(curl -s -o "$J/$W.csv" -w '%{http_code}' -b "$J/manager.jar" "$BASE/api/export/$W.csv")
  check "export $W" 200 "$code"
  LINES=$(wc -l < "$J/$W.csv")
  echo "      $LINES lines"
done
CT=$(curl -s -D- -o /dev/null -b "$J/manager.jar" "$BASE/api/export/visits.csv" | grep -ci "text/csv")
assert "served as text/csv" "1" "$CT"
CD=$(curl -s -D- -o /dev/null -b "$J/manager.jar" "$BASE/api/export/visits.csv" | grep -ci "attachment; filename")
assert "sent as a download" "1" "$CD"
# a value starting with = must not be left as a live formula for Excel
node -e "
const fs=require('fs');
const csv=fs.readFileSync('$J/visits.csv','utf8');
const bad=csv.split('\n').some(l=>/(^|,)=/.test(l));
process.exit(bad?1:0)" \
  && { printf 'ok    %-54s\n' "no raw formula injection in the CSV"; PASS=$((PASS+1)); } \
  || { printf 'FAIL  %-54s\n' "a CSV cell starts with = unescaped"; FAIL=$((FAIL+1)); }
code=$(curl -s -o /dev/null -w '%{http_code}' -b "$J/rep.jar" "$BASE/api/export/visits.csv")
check "rep cannot export everyone's visits" 403 "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' -b "$J/intake.jar" "$BASE/api/export/referrals.csv")
check "intake can export referrals" 200 "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' -b "$J/manager.jar" "$BASE/api/export/secrets.csv")
check "unknown export -> 404" 404 "$code"

echo
echo "=== vendored map assets, no CDN ==="
for F in leaflet.js leaflet.css images/marker-icon.png; do
  code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/static/vendor/leaflet/$F")
  check "serves $F from this origin" 200 "$code"
done
CSP=$(curl -s -D- -o /dev/null "$BASE/login" | grep -i "content-security-policy")
echo "$CSP" | grep -q "script-src 'self'" \
  && { printf 'ok    %-54s\n' "script-src is still strict"; PASS=$((PASS+1)); } \
  || { printf 'FAIL  %-54s\n' "script-src was loosened"; FAIL=$((FAIL+1)); }
echo "$CSP" | grep -q "img-src 'self' data: https:" \
  && { printf 'ok    %-54s\n' "img-src allows tiles"; PASS=$((PASS+1)); } \
  || { printf 'FAIL  %-54s\n' "img-src will block map tiles"; FAIL=$((FAIL+1)); }

# tidy up the extra user this test created
$PSQL "delete from users where email='$NOPLAN_MAIL'" >/dev/null

echo
echo "────────────────────────────────"
echo "passed $PASS   failed $FAIL"
[ "$FAIL" -eq 0 ] || exit 1
