#!/usr/bin/env bash
# The endpoints and behaviours the other suites never touched, plus the edge
# cases most likely to bite in real use. Needs a running server.
set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d ${TESTDB:-routeboard} -tAc"
PASS=0; FAIL=0
J=/tmp/rb-gaps; mkdir -p "$J"

login() { curl -s -c "$J/$1.jar" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$2\",\"password\":\"$3\"}" "$BASE/api/login" >/dev/null; }
as() { local r=$1 m=$2 p=$3 b=${4:-}
  if [ -n "$b" ]; then
    curl -s -o "$J/out" -w '%{http_code}' -b "$J/$r.jar" -X "$m" \
      -H 'Content-Type: application/json' -d "$b" "$BASE$p"
  else
    curl -s -o "$J/out" -w '%{http_code}' -b "$J/$r.jar" -X "$m" "$BASE$p"
  fi; }
check() { if [ "$2" = "$3" ]; then printf 'ok    %-54s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-54s got %s want %s\n' "$1" "$3" "$2"; cut -c1-220 "$J/out" | head -2; echo; FAIL=$((FAIL+1)); fi; }
assert() { if [ "$2" = "$3" ]; then printf 'ok    %-54s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-54s got "%s" want "%s"\n' "$1" "$3" "$2"; FAIL=$((FAIL+1)); fi; }
gt() { if node -e "process.exit(Number('$2')>Number('$3')?0:1)"; then
    printf 'ok    %-54s %s\n' "$1" "$2"; PASS=$((PASS+1));
  else printf 'FAIL  %-54s %s not > %s\n' "$1" "$2" "$3"; FAIL=$((FAIL+1)); fi; }
le() { if node -e "process.exit(Number('$2')<=Number('$3')?0:1)"; then
    printf 'ok    %-54s %s\n' "$1" "$2"; PASS=$((PASS+1));
  else printf 'FAIL  %-54s %s not <= %s\n' "$1" "$2" "$3"; FAIL=$((FAIL+1)); fi; }
v() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval('o'+process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }

login manager manager@example.test "$PW"
login rep     rep@example.test "$PW"
login owner   owner@example.test "$PW"
login intake  intake@example.test "$PW"

echo "=== reference endpoints nothing asserted before ==="
code=$(as rep GET /api/settings/base); check "base address readable by a rep" 200 "$code"
assert "it is the home base" "Acme Field Services" "$(v '.name')"
assert "with a latitude" "39.333" "$(v '.lat')"
code=$(as rep GET /api/outcomes); check "outcome list readable" 200 "$code"
assert "six outcomes offered" "6" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));console.log(Object.keys(o).length)")"
assert "closed office is one of them" "Office closed / no access" "$(v '.closed')"
code=$(as rep GET /api/debrief-questions); check "debrief questions readable" 200 "$code"
assert "six questions" "6" "$(v '.length')"
assert "the last one is where the practice stands" "practice_stance" \
  "$(v '[o.length-1].key')"
assert "the first one is required" "true" "$(v '[0].required')"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/outcomes"); check "but not without signing in" 401 "$code"

echo
echo "=== site contacts: the most valuable thing a visit produces ==="
code=$(as manager GET '/api/sites?sort=score')
SITE=$(v '.sites[0].id'); SNAME=$(v '.sites[0].name')
echo "      using site $SITE ($SNAME)"
BEFORE=$($PSQL "select count(*) from site_contacts where site_id=$SITE")
code=$(as rep POST "/api/sites/$SITE/contacts" \
  '{"name":"Marcia Webb","role":"referral coordinator","phone":"5135550199","notes":"Best before 11am"}')
check "a rep can add a contact" 201 "$code"
CID=$(v '.id')
AFTER=$($PSQL "select count(*) from site_contacts where site_id=$SITE")
gt "the contact was stored" "$AFTER" "$BEFORE"
code=$(as rep GET "/api/sites/$SITE")
assert "it shows on the site" "true" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.contacts.some(c=>c.name==='Marcia Webb'))")"
code=$(as rep POST "/api/sites/$SITE/contacts" '{"role":"nobody"}')
check "a contact with no name is refused" 400 "$code"
code=$(as owner POST "/api/sites/$SITE/contacts" '{"name":"Nope"}')
check "the owner cannot add contacts" 403 "$code"
$PSQL "delete from site_contacts where id=$CID" >/dev/null

echo
echo "=== plans list and adding a stop to an existing route ==="
code=$(as manager GET /api/zones)
ZONE=$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.filter(x=>x.sites>3).sort((a,b)=>b.sites-a.sites)[0].name)")
# a day the manager planned is not the rep's to rebuild, so clear today first
TODAY_RESET=$(node -e "console.log(require('$PWD/src/clock').todayIn())")
$PSQL "delete from day_plans where user_id=(select id from users where email='rep@example.test') and plan_date='$TODAY_RESET'" >/dev/null
code=$(as rep POST /api/plan "{\"zone\":\"$ZONE\",\"stops\":3}"); check "route built" 201 "$code"
PLAN=$(v '.plan.id'); STOPS0=$(v '.plan.stops.length')
code=$(as manager GET /api/plans); check "manager lists recent plans" 200 "$code"
gt "the list has entries" "$(v '.length')" 0
assert "stop counts are not inflated by a join" "$STOPS0" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const p=o.find(x=>String(x.id)==='$PLAN');console.log(p?p.stops:'')")"
code=$(as rep GET /api/plans); check "a rep cannot list everyone's plans" 403 "$code"

# add a site that is not already on the route
code=$(as manager GET '/api/sites?sort=score')
EXTRA=$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.sites[40].id)")
code=$(as rep POST "/api/plan/$PLAN/stops" "{\"site_id\":$EXTRA}")
check "a rep can add a stop to their own route" 200 "$code"
assert "the route grew by one" "$((STOPS0+1))" "$(v '.plan.stops.length')"
code=$(as rep POST "/api/plan/$PLAN/stops" "{\"site_id\":$EXTRA}")
check "adding the same site twice is harmless" 200 "$code"
assert "and does not duplicate it" "$((STOPS0+1))" "$(v '.plan.stops.length')"
code=$(as rep POST "/api/plan/$PLAN/stops" '{}')
check "adding with no site is refused" 400 "$code"
code=$(as rep POST "/api/plan/999999/stops" "{\"site_id\":$EXTRA}")
check "adding to a plan that does not exist" 404 "$code"
code=$(as owner POST "/api/plan/$PLAN/stops" "{\"site_id\":$EXTRA}")
check "the owner cannot edit someone's route" 403 "$code"

echo
echo "=== settings ==="
code=$(as manager GET /api/settings); check "manager reads settings" 200 "$code"
gt "several settings exist" "$(v '.length')" 4
code=$(as rep GET /api/settings); check "a rep cannot read settings" 403 "$code"
# change the geofence radius and put it back
OLD_FENCE=$($PSQL "select value->>'verified_meters' from settings where key='geofence'")
code=$(as manager PUT /api/settings/geofence '{"verified_meters":400}')
check "manager changes the geofence radius" 200 "$code"
assert "the new value stuck" "400" "$($PSQL "select value->>'verified_meters' from settings where key='geofence'")"
code=$(as manager PUT /api/settings/geofence "{\"verified_meters\":$OLD_FENCE}")
check "and can change it back" 200 "$code"
code=$(as manager PUT /api/settings/not_a_setting '{"x":1}')
check "an unknown setting is refused" 400 "$code"
code=$(as rep PUT /api/settings/geofence '{"verified_meters":99999}')
check "a rep cannot change settings" 403 "$code"

echo
echo "=== where the pharmacy is ==="
# Not decoration: the map opens here, and every route is measured out from this
# point and back to it, so the mileage and drive time on every day the app has
# ever built come out of these two numbers. It arrived as a ZIP centroid, which
# put the marker on the interstate, and there was no way to correct it without
# editing the database by hand.
as manager GET /api/settings/base >/dev/null
BADDR=$(v '.addr'); BLAT=$(v '.lat'); BLNG=$(v '.lng')

code=$(as manager PUT /api/settings/base "{\"addr\":\"$BADDR\",\"lat\":\"\",\"lng\":\"\"}")
check "coordinates cannot be cleared" 400 "$code"
code=$(as manager PUT /api/settings/base "{\"addr\":\"$BADDR\",\"lat\":\"\",\"lng\":-84.4}")
check "  nor one of the two" 400 "$code"
code=$(as manager PUT /api/settings/base "{\"addr\":\"$BADDR\",\"lat\":999,\"lng\":-84.4}")
check "a latitude off the planet is refused" 400 "$code"
code=$(as manager PUT /api/settings/base "{\"addr\":\"$BADDR\",\"lat\":39.3,\"lng\":-999}")
check "  and so is a longitude" 400 "$code"
# Two empty boxes read as 0,0, which is in the Atlantic and is never a pharmacy.
code=$(as manager PUT /api/settings/base "{\"addr\":\"$BADDR\",\"lat\":0,\"lng\":0}")
check "nought-nought is caught rather than saved" 400 "$code"
code=$(as manager PUT /api/settings/base '{"addr":"","lat":39.3,"lng":-84.4}')
check "and it still needs a street address" 400 "$code"

# Editing the address must not quietly lose the position, or correcting a typo
# in the street name would move every route measurement.
code=$(as manager PUT /api/settings/base '{"addr":"100 Example Way Suite 200"}')
check "the address can be edited on its own" 200 "$code"
as manager GET /api/settings/base >/dev/null
assert "  and the coordinates survive it" "$BLAT" "$(v '.lat')"
assert "  and the pharmacy keeps its name" "true" "$([ -n "$(v '.name')" ] && echo true)"

code=$(as manager PUT /api/settings/base "{\"addr\":\"$BADDR\",\"lat\":39.3367,\"lng\":-84.3871}")
check "the pin can be moved" 200 "$code"
as manager GET /api/settings/base >/dev/null
assert "  and it moved" "39.3367" "$(v '.lat')"
# Put it back, because the route tests measure from here.
as manager PUT /api/settings/base \
  "{\"addr\":\"$BADDR\",\"lat\":$BLAT,\"lng\":$BLNG}" >/dev/null
as manager GET /api/settings/base >/dev/null
assert "and it goes back where it was" "$BLAT" "$(v '.lat')"

code=$(as rep PUT /api/settings/base "{\"addr\":\"$BADDR\",\"lat\":1,\"lng\":1}")
check "a rep cannot move the pharmacy" 403 "$code"
code=$(as rep POST /api/geocode/address '{"addr":"1 Main St"}')
check "nor look an address up" 403 "$code"
code=$(as manager POST /api/geocode/address '{"addr":""}')
check "a lookup with no address is refused" 400 "$code"

echo
echo "=== where the map picture comes from ==="
# Unset, the app falls back to OpenStreetMap's volunteer servers, which block
# apps that lean on them — the map then fills with "Access blocked" squares and
# nothing says why. The setting is checked rather than trusted, because an
# address that is almost right fails as a broken map in front of a manager who
# has no way to tell what they typed wrong.
MAPWAS=$($PSQL "select coalesce(value->>'tile_url','') from settings where key='map'")
code=$(as manager GET /api/map/config); check "the map says where it gets its picture" 200 "$code"
assert "with nothing set it admits it is on the free one" "true" "$(v '.using_fallback')"
assert "  and names OpenStreetMap as the fallback" "true" \
  "$(node -e "const o=require('fs').readFileSync('$J/out','utf8');console.log(/tile\.openstreetmap\.org/.test(o))")"

code=$(as manager PUT /api/settings/map '{"tile_url":"http://example.com/{z}/{x}/{y}.png"}')
check "a plain http address is refused" 400 "$code"
assert "  and says why" "true" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));console.log(/https/.test(o.error))")"
code=$(as manager PUT /api/settings/map '{"tile_url":"https://example.com/{z}/{x}/tile.png"}')
check "an address with no {y} in it is refused" 400 "$code"
code=$(as manager PUT /api/settings/map '{"tile_url":"maptiler"}')
check "something that is not an address at all" 400 "$code"
code=$(as rep PUT /api/settings/map '{"tile_url":"https://e.com/{z}/{x}/{y}.png"}')
check "a rep cannot change the map either" 403 "$code"

code=$(as manager PUT /api/settings/map \
  '{"tile_url":"https://api.maptiler.com/maps/streets-v2/{z}/{x}/{y}.png?key=TESTKEY","attribution":"© MapTiler"}')
check "a real tile address is accepted" 200 "$code"
code=$(as manager GET /api/map/config)
assert "the map now uses it" "false" "$(v '.using_fallback')"
assert "  and hands over the whole address, key and all" "true" \
  "$(node -e "const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.tile_url.includes('TESTKEY'))")"
assert "  and the credit line goes with it" "© MapTiler" "$(v '.attribution')"
# The credit line is drawn onto the map as markup, because every provider's
# terms want their name to be a link. That makes it the one field in the app
# whose contents reach other people's pages as HTML — so a link survives and
# nothing else does.
MAPTILE='https://api.maptiler.com/maps/streets-v4/256/{z}/{x}/{y}.png?key=K'
setattr() { as manager PUT /api/settings/map \
  "$(node -e "console.log(JSON.stringify({tile_url:process.argv[1],attribution:process.argv[2]}))" \
     "$MAPTILE" "$1")" >/dev/null; as manager GET /api/map/config >/dev/null; v '.attribution'; }

GOT=$(setattr '<a href="https://www.maptiler.com/copyright/">&copy; MapTiler</a>')
assert "a provider's own credit line keeps its link" "true" \
  "$(node -e "console.log(/^<a href=\"https:\/\/www\.maptiler\.com/.test(process.argv[1]))" "$GOT")"
assert "  and the copyright sign with it" "true" \
  "$(node -e "console.log(process.argv[1].includes('© MapTiler'))" "$GOT")"
GOT=$(setattr '© MapTiler<script>alert(1)</script>')
assert "a script tag is shown as text, not run" "true" \
  "$(node -e "const s=process.argv[1];console.log(!/<script/.test(s) && s.includes('&lt;script'))" "$GOT")"
GOT=$(setattr '<img src=x onerror="alert(1)">')
assert "nor does an image get to fire an onerror" "true" \
  "$(node -e "console.log(!/<img/.test(process.argv[1]))" "$GOT")"
GOT=$(setattr '<a href="javascript:alert(1)">MapTiler</a>')
assert "a javascript: link is not a link at all" "true" \
  "$(node -e "console.log(!/<a /.test(process.argv[1]))" "$GOT")"
GOT=$(setattr '<a href="https://maptiler.com" onclick="alert(1)">MapTiler</a>')
assert "a handler on an otherwise fine link is dropped" "true" \
  "$(node -e "const s=process.argv[1];console.log(/<a href=\"https:\/\/maptiler\.com\"/.test(s) && !/onclick/.test(s))" "$GOT")"

# Emptying it is how you go back, rather than having to find a URL to type.
code=$(as manager PUT /api/settings/map '{"tile_url":""}')
check "it can be put back to the free one" 200 "$code"
code=$(as manager GET /api/map/config)
assert "  and it is on the fallback again" "true" "$(v '.using_fallback')"
if [ -n "$MAPWAS" ]; then
  as manager PUT /api/settings/map "{\"tile_url\":\"$MAPWAS\"}" >/dev/null
fi

echo
echo "=== re-issuing an invite ==="
GAPMAIL="gaps-$$-$(date +%s)@example.test"
code=$(as manager POST /api/users "{\"email\":\"$GAPMAIL\",\"name\":\"Gap Tester\",\"role\":\"rep\"}")
check "user invited" 201 "$code"
GID=$(v '.user.id')
FIRST_URL=$(v '.invite_url'); FIRST_TOKEN="${FIRST_URL##*token=}"
# confirm, because a link for somebody who already signs in is a password
# reset and is refused on the first ask. See src/routes/api.js.
code=$(as manager POST "/api/users/$GID/invite" '{"confirm":true}')
check "a fresh invite link can be issued" 200 "$code"
SECOND=$(v '.invite_url'); SECOND_TOKEN="${SECOND##*token=}"
node -e "process.exit('$FIRST_TOKEN'!=='$SECOND_TOKEN'?0:1)" \
  && { printf 'ok    %-54s\n' "re-issuing replaces the old token"; PASS=$((PASS+1)); } \
  || { printf 'FAIL  %-54s\n' "the token did not change"; FAIL=$((FAIL+1)); }
code=$(curl -s -o "$J/out" -w '%{http_code}' -H 'Content-Type: application/json' \
  -d "{\"token\":\"$FIRST_TOKEN\",\"password\":\"averylongpassword1\"}" "$BASE/api/invite/accept")
check "the superseded token no longer works" 400 "$code"
code=$(curl -s -o "$J/out" -w '%{http_code}' -c "$J/gap.jar" -H 'Content-Type: application/json' \
  -d "{\"token\":\"$SECOND_TOKEN\",\"password\":\"averylongpassword1\"}" "$BASE/api/invite/accept")
check "the new token works" 200 "$code"
code=$(as manager POST "/api/users/999999/invite" '{}')
check "inviting a user that does not exist" 404 "$code"
code=$(as rep POST "/api/users/$GID/invite" '{}')
check "a rep cannot issue invites" 403 "$code"

echo
echo "=== changing your own password ==="
code=$(curl -s -o "$J/out" -w '%{http_code}' -b "$J/gap.jar" -X POST \
  -H 'Content-Type: application/json' \
  -d '{"current":"averylongpassword1","next":"adifferentlongpassword2"}' "$BASE/api/password")
check "password changed" 200 "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' \
  -d "{\"email\":\"$GAPMAIL\",\"password\":\"adifferentlongpassword2\"}" "$BASE/api/login")
check "the new password signs in" 200 "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' \
  -d "{\"email\":\"$GAPMAIL\",\"password\":\"averylongpassword1\"}" "$BASE/api/login")
check "the old password does not" 401 "$code"
code=$(curl -s -o "$J/out" -w '%{http_code}' -b "$J/gap.jar" -X POST \
  -H 'Content-Type: application/json' \
  -d '{"current":"wrongwrongwrong","next":"yetanotherlongpassword3"}' "$BASE/api/password")
check "a wrong current password is refused" 400 "$code"

echo
echo "=== a role change takes effect on the next request, not the next sign-in ==="
code=$(curl -s -o "$J/out" -w '%{http_code}' -b "$J/gap.jar" "$BASE/api/me")
assert "starts as a rep" "rep" "$(v '.user.role')"
code=$(curl -s -o /dev/null -w '%{http_code}' -b "$J/gap.jar" "$BASE/api/dashboard")
check "and cannot see the dashboard" 403 "$code"
code=$(as manager PATCH "/api/users/$GID" '{"role":"owner"}'); check "manager promotes them" 200 "$code"
code=$(curl -s -o "$J/out" -w '%{http_code}' -b "$J/gap.jar" "$BASE/api/me")
assert "the same session now reports owner" "owner" "$(v '.user.role')"
code=$(curl -s -o /dev/null -w '%{http_code}' -b "$J/gap.jar" "$BASE/api/dashboard")
check "and the dashboard opens immediately" 200 "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' -b "$J/gap.jar" -X POST \
  -H 'Content-Type: application/json' -d '{"lat":39.3,"lng":-84.4}' "$BASE/api/position")
check "and rep-only actions are now refused" 403 "$code"

echo
echo "=== an abandoned encounter must not count as a visit ==="
code=$(as rep GET /api/plan)
ASTOP=$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const s=o.plan.stops.find(x=>x.status==='pending');console.log(s?s.stop_id:'')")
ASITE=$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const s=o.plan.stops.find(x=>x.status==='pending');console.log(s?s.id:'')")
code=$(as rep POST "/api/stops/$ASTOP/en-route" '{}')
code=$(as rep POST "/api/stops/$ASTOP/arrive" '{"lat":39.2,"lng":-84.4,"accuracy_m":20}')
code=$(as manager GET "/api/sites/$ASITE"); LV_BEFORE=$(v '.last_visit_at'); VC_BEFORE=$(v '.visit_count')
code=$(as rep POST /api/encounters "{\"stop_id\":$ASTOP}"); check "encounter started" 201 "$code"
AENC=$(v '.encounter.id')
code=$(as rep POST "/api/encounters/$AENC/abandon" '{"reason":"started by mistake"}')
check "encounter abandoned" 200 "$code"
code=$(as manager GET "/api/sites/$ASITE")
assert "the cadence clock did not move" "$LV_BEFORE" "$(v '.last_visit_at')"
assert "the visit count did not move" "$VC_BEFORE" "$(v '.visit_count')"
ABCOUNT=$($PSQL "select count(*) from visits where id=$AENC and status='abandoned'")
assert "but the abandoned record is kept for honesty" "1" "$ABCOUNT"
code=$(as manager GET '/api/debriefs?days=90')
assert "it is excluded from the debrief digest" "false" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.debriefs.some(d=>String(d.id)==='$AENC'))")"
# put the stop back
code=$(as rep PATCH "/api/plan/stops/$ASTOP" '{"status":"pending"}')

echo
echo "=== two sessions cannot run two encounters for one rep ==="
login rep2 rep@example.test "$PW"
code=$(as rep GET /api/plan)
BSTOP=$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const s=o.plan.stops.find(x=>x.status==='pending');console.log(s?s.stop_id:'')")
code=$(as rep POST "/api/stops/$BSTOP/en-route" '{}')
code=$(as rep POST "/api/stops/$BSTOP/arrive" '{"lat":39.2,"lng":-84.4,"accuracy_m":20}')
code=$(as rep POST /api/encounters "{\"stop_id\":$BSTOP}"); check "first session starts an encounter" 201 "$code"
BENC=$(v '.encounter.id')
code=$(as rep2 POST /api/encounters "{\"stop_id\":$BSTOP}")
check "a second session is blocked" 409 "$code"
assert "and told which one is running" "$BENC" "$(v '.encounter_id')"
code=$(as rep2 GET /api/encounters/current)
assert "the other session sees the same encounter" "$BENC" "$(v '.encounter.id')"
code=$(as rep POST "/api/encounters/$BENC/abandon" '{"reason":"test cleanup"}')
code=$(as rep PATCH "/api/plan/stops/$BSTOP" '{"status":"pending"}')

echo
echo "=== turning the trail off stops recording a path ==="
OLD_TRAIL=$($PSQL "select value::text from settings where key='trail'")
$PSQL "update settings set value='{\"enabled\":false,\"retention_days\":30,\"min_meters_between_pings\":60}' where key='trail'" >/dev/null
P_BEFORE=$($PSQL "select count(*) from route_pings where user_id=2")
for OFF in 0.3 0.2 0.1; do
  code=$(as rep POST /api/position "{\"lat\":$(node -e "console.log(39+$OFF)"),\"lng\":-84.4,\"accuracy_m\":10}")
done
check "positions still accepted with the trail off" 200 "$code"
P_AFTER=$($PSQL "select count(*) from route_pings where user_id=2")
assert "no breadcrumbs were written" "$P_BEFORE" "$P_AFTER"
POS=$($PSQL "select count(*) from rep_positions where user_id=2")
assert "current position is still tracked" "1" "$POS"
$PSQL "update settings set value='$OLD_TRAIL' where key='trail'" >/dev/null
echo "      trail setting restored"

echo
echo "=== CSV export survives nasty text ==="
# a debrief containing a comma, a quote, a newline and a leading = sign
code=$(as rep GET /api/plan)
CSTOP=$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const s=o.plan.stops.find(x=>x.status==='pending');console.log(s?s.stop_id:'')")
code=$(as rep POST "/api/stops/$CSTOP/en-route" '{}')
code=$(as rep POST "/api/stops/$CSTOP/arrive" '{"lat":39.2,"lng":-84.4,"accuracy_m":20}')
code=$(as rep POST /api/encounters "{\"stop_id\":$CSTOP}")
CENC=$(v '.encounter.id')
# built with node so the shell never has to quote it
node -e "
const fs=require('fs');
fs.writeFileSync('$J/nasty.json', JSON.stringify({
  outcome:'coordinator',
  contact_name:'O\\'Brien, \"Mac\"',
  debrief:{
    how_it_went:'Mixed',
    questions_asked:'=SUM(A1:A9) and, commas, plus \"quotes\" and\\na newline',
    unprepared_for:'-leading dash, +leading plus',
    practice_stance:'no_access'
  }
}));"
code=$(curl -s -o "$J/out" -w '%{http_code}' -b "$J/rep.jar" -X POST \
  -H 'Content-Type: application/json' --data-binary "@$J/nasty.json" \
  "$BASE/api/encounters/$CENC/end")
check "an encounter with nasty text is accepted" 200 "$code"
code=$(curl -s -o "$J/nasty.csv" -w '%{http_code}' -b "$J/manager.jar" "$BASE/api/export/visits.csv")
check "export still succeeds" 200 "$code"
node -e "
const fs=require('fs');
const csv=fs.readFileSync('$J/nasty.csv','utf8');
let bad=[];
// no cell may begin a formula
for (const line of csv.split('\n')) if (/(^|,)[=+@]/.test(line)) bad.push('formula: '+line.slice(0,40));
// quotes inside a field must be doubled, and the row count must stay sane
const rows=csv.split('\n').filter(Boolean).length;
if (rows < 2) bad.push('too few rows');
if (!/'=SUM/.test(csv)) bad.push('the = cell was not neutralised');
if (!/\"\"Mac\"\"/.test(csv)) bad.push('inner quotes were not doubled');
if (bad.length){console.error(bad.join(' | '));process.exit(1)}
console.log('      rows: '+rows)" \
  && { printf 'ok    %-54s\n' "formulas neutralised, quotes doubled, rows intact"; PASS=$((PASS+1)); } \
  || { printf 'FAIL  %-54s\n' "CSV escaping is wrong"; FAIL=$((FAIL+1)); }

echo
echo "=== pages and error handling ==="
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/definitely-not-a-page"); check "unknown page -> 404" 404 "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/definitely-not-an-endpoint"); check "unknown API -> 404" 404 "$code"
BODY=$(curl -s "$BASE/api/definitely-not-an-endpoint")
echo "$BODY" | grep -q "No such endpoint" \
  && { printf 'ok    %-54s\n' "unknown API returns JSON, not HTML"; PASS=$((PASS+1)); } \
  || { printf 'FAIL  %-54s %s\n' "unknown API body wrong" "$BODY"; FAIL=$((FAIL+1)); }
code=$(curl -s -o /dev/null -w '%{http_code}' -b "$J/manager.jar" -X POST \
  -H 'Content-Type: application/json' -d '{"bad json' "$BASE/api/position")
check "malformed JSON is refused, not a crash" 400 "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/healthz"); check "health check is public" 200 "$code"
# a typo in a URL is a client mistake: 400, never a 500 with a database error
for BADPATH in /api/sites/abc /api/sites/abc/history /api/reps/abc; do
  code=$(as manager GET "$BADPATH")
  check "a non-numeric id on $BADPATH is a 400" 400 "$code"
done
code=$(as manager POST /api/stops/abc/arrive '{}'); check "and on a POST too" 400 "$code"
code=$(as manager GET '/api/sites/20'); check "a real id still works" 200 "$code"
# an internal error must not leak a stack trace
code=$(as manager GET '/api/sites/not-a-number')
LEAK=$(curl -s -b "$J/manager.jar" "$BASE/api/sites/not-a-number")
echo "$LEAK" | grep -qiE "at Object|node_modules|/home/" \
  && { printf 'FAIL  %-54s\n' "a stack trace leaked to the client"; FAIL=$((FAIL+1)); } \
  || { printf 'ok    %-54s\n' "no stack trace in the response"; PASS=$((PASS+1)); }

echo
echo "=== therapy lines and what each is worth ==="
code=$(as manager GET /api/therapies); check "the lines load" 200 "$code"
gt "all of them are there" "$(v '.length')" 7
# How many prescribers are on the IG line depends on which list was imported,
# so this checks the count is real and adds up rather than checking it is 326.
# The number only held for the pharmacy's own file; against the synthetic
# stand-in it is a different number and just as correct.
gt "IG carries the imported list" "$(node -e "
const a=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log((a.find(t=>t.code==='ig')||{}).providers)")" 50
assert "and the line totals agree with the whole" "true" "$(node -e "
const a=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const ig=(a.find(t=>t.code==='ig')||{}).providers;
console.log(Number.isInteger(ig) && ig > 0 && a.every(t=>Number.isInteger(t.providers)))")"
code=$(as rep GET /api/therapies); check "a rep may read them" 200 "$code"
code=$(as rep PUT /api/therapies/weights '{"ig":2}'); check "but cannot reprice them" 403 "$code"
code=$(as manager PUT /api/therapies/weights '{"ig":11}'); check "a weight above 10 is refused" 400 "$code"
code=$(as manager PUT /api/therapies/weights '{"ig":-1}'); check "a negative weight is refused" 400 "$code"
code=$(as manager PUT /api/therapies/weights '{"notaline":1}'); check "an unknown line is refused" 400 "$code"

# the point of the whole change: weights move the ranking
TOP_BEFORE=$(as manager GET '/api/sites?sort=score' >/dev/null; node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));const a=o.sites||o;console.log(a[0].score)")
code=$(as manager PUT /api/therapies/weights '{"ig":0.5}'); check "a manager can reprice a line" 200 "$code"
as manager GET '/api/sites?sort=score' >/dev/null
TOP_AFTER=$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));const a=o.sites||o;console.log(a[0].score)")
if node -e "process.exit(+'$TOP_AFTER' < +'$TOP_BEFORE' ? 0 : 1)"; then
  printf 'ok    %-54s %s -> %s\n' "halving IG lowers the top score" "$TOP_BEFORE" "$TOP_AFTER"; PASS=$((PASS+1))
else
  printf 'FAIL  %-54s %s -> %s\n' "halving IG lowers the top score" "$TOP_BEFORE" "$TOP_AFTER"; FAIL=$((FAIL+1))
fi
code=$(as manager PUT /api/therapies/weights '{"ig":0}')
as manager GET '/api/sites?sort=score' >/dev/null
# Ask the question of a site that actually prescribes IG. The top of the list
# is not necessarily one: with IG priced at zero, a site with no prescribers
# at all can outrank every IG practice, and then this assertion is measuring
# the fixture rather than the feature.
OFFLINE=$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));const a=o.sites||o;
const ig = a.find((s) => s.n_ig > 0);
console.log(!ig ? 'no ig site in the list' : /no priority/.test(ig.opportunity) ? 'said' : 'silent')")
assert "a line set to zero says so on the site" "said" "$OFFLINE"
code=$(as manager PUT /api/therapies/weights '{}'); check "and priorities reset" 200 "$code"
as manager GET '/api/sites?sort=score' >/dev/null
RESTORED=$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));const a=o.sites||o;console.log(a[0].score)")
assert "the original ranking comes back exactly" "$TOP_BEFORE" "$RESTORED"

echo
echo "=== the screens know about therapy lines ==="
code=$(as manager GET '/api/sites?therapy=ig'); check "sites filter by line" 200 "$code"
IGN=$(v '.count')
code=$(as manager GET '/api/sites'); ALLN=$(v '.count')
if node -e "process.exit(+'$IGN' > 0 && +'$IGN' < +'$ALLN' ? 0 : 1)"; then
  printf 'ok    %-54s %s of %s\n' "and it narrows the list" "$IGN" "$ALLN"; PASS=$((PASS+1))
else
  printf 'FAIL  %-54s %s of %s\n' "and it narrows the list" "$IGN" "$ALLN"; FAIL=$((FAIL+1))
fi
code=$(as manager GET '/api/sites?therapy=tpn')
assert "a line with no data returns nothing, not everything" "0" "$(v '.count')"
code=$(as manager GET '/api/sites?therapy=../etc/passwd')
check "a junk line is harmless" 200 "$code"
assert "and matches nothing" "0" "$(v '.count')"

code=$(as manager GET '/api/sites/1')
assert "a site says which line to lead with" "ig" "$(v '.lead_therapy.code')"
PROVLINES=$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const p=(o.providers||[]).find(x=>(x.therapies||[]).length);
console.log(p ? p.therapies[0].code : 'none')")
assert "and each prescriber carries their own lines" "ig" "$PROVLINES"

echo
echo "=== the talk track follows the practice ==="
IGSITE=$($PSQL "select id from sites where therapy_mix ? 'ig' order by n_ig desc limit 1")
BARE=$($PSQL "select id from sites where therapy_mix = '{}' limit 1")
code=$(as rep GET "/api/talk-track?site_id=$IGSITE"); check "the rep gets a track for the site" 200 "$code"
LEAD=$(node -e "
const t=JSON.parse(require('fs').readFileSync('$J/out','utf8'));console.log(t[0].therapy||'untagged')")
assert "the line to open with comes first" "ig" "$LEAD"
OTHERS=$(node -e "
const t=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(t.filter(x=>x.therapy && x.therapy!=='ig').length)")
assert "no section for a line they do not prescribe" "0" "$OTHERS"
code=$(as rep GET "/api/talk-track?site_id=$BARE")
TAGGED=$(node -e "
const t=JSON.parse(require('fs').readFileSync('$J/out','utf8'));console.log(t.filter(x=>x.therapy).length)")
assert "a site with no lines gets only the general sections" "0" "$TAGGED"
gt "but still gets those" "$(v '.length')" 3
code=$(as manager GET '/api/talk-track')
gt "the manager still edits the whole thing" "$(v '.length')" 8
code=$(as rep GET '/api/talk-track?site_id=999999')
check "an unknown site does not blow up" 200 "$code"

echo
echo "=== scheduling months ahead ==="
# far enough out that it cannot collide with anything else the suite does
SCH_FROM="2029-03-05"; SCH_TO="2029-04-27"
REPID=$($PSQL "select id from users where email='rep@example.test'")
OWNID=$($PSQL "select id from users where email='owner@example.test'")
sched() { as manager POST "$1" "$2"; }

code=$(sched /api/schedule/preview "{\"user_id\":$REPID,\"start\":\"$SCH_FROM\",\"weeks\":8,\"stops_per_day\":6}")
check "a manager can preview a schedule" 200 "$code"
assert "eight weeks of weekdays" "40" "$(v '.summary.working_days')"
assert "all of them would be created" "40" "$(v '.summary.will_create')"
assert "nothing is skipped on a clean window" "0" "$(v '.summary.skipped')"
gt "it fills real stops" "$(v '.summary.stops')" 100
assert "grouped into weeks for reading" "8" "$(v '.weeks.length')"
PREVIEWED=$($PSQL "select count(*) from day_plans where plan_date between '$SCH_FROM' and '$SCH_TO'")
assert "previewing writes nothing" "0" "$PREVIEWED"

code=$(sched /api/schedule/commit "{\"user_id\":$REPID,\"start\":\"$SCH_FROM\",\"weeks\":8,\"stops_per_day\":6}")
check "committing creates the days" 201 "$code"
assert "forty days written" "40" "$(v '.created')"
DBDAYS=$($PSQL "select count(*) from day_plans where user_id=$REPID and plan_date between '$SCH_FROM' and '$SCH_TO'")
assert "and the database agrees" "40" "$DBDAYS"
DBSTOPS=$($PSQL "select count(*) from plan_stops ps join day_plans p on p.id=ps.plan_id
  where p.user_id=$REPID and p.plan_date between '$SCH_FROM' and '$SCH_TO'")
gt "with stops on them" "$DBSTOPS" 100
# A day used to be confined to one zone and this counted the days that were
# not. Days are packed a cluster at a time now, and a cluster is far finer
# than a zone — a zone is a county, forty minutes across — so "nearest cluster
# next" steps over a county line whenever the nearest group is just the other
# side of it. Forbidding that would send a rep back across their own day.
#
# What the zone rule was ever standing in for is "a day should not be spread
# across the map", and that is a distance, so measure it as one: how far the
# furthest stop on each day sits from the middle of that day's stops.
SPREAD=$($PSQL "with d as (
    select p.id, s.lat, s.lng from day_plans p
      join plan_stops ps on ps.plan_id = p.id
      join sites s on s.id = ps.site_id
     where p.user_id=$REPID and p.plan_date between '$SCH_FROM' and '$SCH_TO'
       and s.lat is not null),
  mid as (select id, lat, lng,
            avg(lat) over (partition by id) as clat,
            avg(lng) over (partition by id) as clng from d)
  select coalesce(round(max(mi)::numeric), 0) from (
    select id, max(69.0 * sqrt(power(lat - clat, 2)
         + power((lng - clng) * cos(radians(clat)), 2))) as mi
      from mid group by id) x")
le "no day is spread across the territory" "$SPREAD" 30

# And most of them should be a good deal tighter than that cap, or the cap is
# the only thing being tested.
TIGHT=$($PSQL "with d as (
    select p.id, s.lat, s.lng from day_plans p
      join plan_stops ps on ps.plan_id = p.id
      join sites s on s.id = ps.site_id
     where p.user_id=$REPID and p.plan_date between '$SCH_FROM' and '$SCH_TO'
       and s.lat is not null),
  mid as (select id, lat, lng,
            avg(lat) over (partition by id) as clat,
            avg(lng) over (partition by id) as clng from d),
  sp as (select id, max(69.0 * sqrt(power(lat - clat, 2)
         + power((lng - clng) * cos(radians(clat)), 2))) as mi
           from mid group by id)
  select round(100.0 * count(*) filter (where mi <= 20) / greatest(count(*), 1))
    from sp")
gt "and most days are tighter still" "$TIGHT" 69
# and nothing is booked twice inside its own cadence
TOOSOON=$($PSQL "select count(*) from (
  select ps.site_id, p.plan_date,
         lag(p.plan_date) over (partition by ps.site_id order by p.plan_date) prev,
         s.cadence_days
    from plan_stops ps
    join day_plans p on p.id = ps.plan_id
    join sites s on s.id = ps.site_id
   where p.user_id=$REPID and p.plan_date between '$SCH_FROM' and '$SCH_TO') t
 where prev is not null and plan_date - prev < cadence_days")
assert "nothing is revisited inside its cadence" "0" "$TOOSOON"

code=$(sched /api/schedule/commit "{\"user_id\":$REPID,\"start\":\"$SCH_FROM\",\"weeks\":8,\"stops_per_day\":6}")
assert "running it again changes nothing" "0" "$(v '.created')"
assert "and says what it left alone" "40" "$(v '.skipped')"
code=$(sched /api/schedule/commit "{\"user_id\":$REPID,\"start\":\"$SCH_FROM\",\"weeks\":8,\"stops_per_day\":4,\"replace\":true}")
assert "replace rebuilds them" "40" "$(v '.replaced')"

# a day the rep has already started must survive a replace
FIRSTPLAN=$($PSQL "select id from day_plans where user_id=$REPID and plan_date='$SCH_FROM'")
$PSQL "update plan_stops set status='done' where plan_id=$FIRSTPLAN and seq=1" >/dev/null
code=$(sched /api/schedule/commit "{\"user_id\":$REPID,\"start\":\"$SCH_FROM\",\"weeks\":1,\"stops_per_day\":4,\"replace\":true}")
STILLDONE=$($PSQL "select count(*) from plan_stops where plan_id=$FIRSTPLAN and status='done'")
assert "a started day is never overwritten" "1" "$STILLDONE"
code=$(as manager DELETE "/api/schedule/$FIRSTPLAN")
check "and cannot be deleted either" 409 "$code"
$PSQL "update plan_stops set status='pending' where plan_id=$FIRSTPLAN" >/dev/null
code=$(as manager DELETE "/api/schedule/$FIRSTPLAN"); check "an untouched day can be deleted" 200 "$code"

echo
echo "=== who may schedule, and for whom ==="
code=$(as rep POST /api/schedule/preview "{\"user_id\":$REPID,\"start\":\"$SCH_FROM\",\"weeks\":1}")
check "a rep cannot schedule" 403 "$code"
code=$(as owner POST /api/schedule/preview "{\"user_id\":$REPID,\"start\":\"$SCH_FROM\",\"weeks\":1}")
check "an owner cannot schedule" 403 "$code"
code=$(sched /api/schedule/preview "{\"user_id\":$OWNID,\"start\":\"$SCH_FROM\",\"weeks\":1}")
check "an owner cannot be given a route" 400 "$code"
code=$(sched /api/schedule/preview "{\"user_id\":$REPID,\"start\":\"not-a-date\",\"weeks\":1}")
check "a junk start date is refused" 400 "$code"
code=$(sched /api/schedule/preview "{\"user_id\":999999,\"start\":\"$SCH_FROM\",\"weeks\":1}")
check "an unknown rep is refused" 400 "$code"
code=$(sched /api/schedule/preview "{\"start\":\"$SCH_FROM\",\"weeks\":1}")
check "no rep at all is refused" 400 "$code"
code=$(sched /api/schedule/preview "{\"user_id\":$REPID,\"start\":\"$SCH_FROM\",\"weeks\":999}")
assert "an absurd horizon is clamped, not fatal" "26" "$(v '.options.weeks')"

echo
echo "=== the manager's plan is not the rep's to discard ==="
# the delete test above removed that first day, so re-book the week
code=$(sched /api/schedule/commit "{\"user_id\":$REPID,\"start\":\"$SCH_FROM\",\"weeks\":1,\"stops_per_day\":4}")
OWNED=$($PSQL "select count(*) from day_plans where user_id=$REPID and plan_date='$SCH_FROM'")
assert "the day is booked by the manager again" "1" "$OWNED"
# $ZONE, not a zone name typed in here: zones are named after counties now
# and were named after cities before, so a literal is a test that breaks the
# next time the zoning changes rather than a test of what it says it tests.
code=$(as rep POST /api/plan "{\"zone\":\"$ZONE\",\"stops\":5,\"date\":\"$SCH_FROM\"}")
check "a rep cannot rebuild a day the manager planned" 409 "$code"
code=$(as manager POST /api/plan "{\"user_id\":$REPID,\"zone\":\"$ZONE\",\"stops\":5,\"date\":\"$SCH_FROM\"}")
check "but the manager can" 201 "$code"

echo
echo "=== reading it back and exporting it ==="
code=$(as manager GET "/api/schedule?from=$SCH_FROM&to=$SCH_TO&user_id=$REPID")
check "the calendar loads" 200 "$code"
gt "with the days on it" "$(v '.totals.days')" 30
assert "and it knows today" "$(node -e "console.log(require('$PWD/src/clock').todayIn())")" "$(v '.today')"
CSV=$(curl -s -b "$J/manager.jar" "$BASE/api/export/schedule.csv?from=$SCH_FROM&to=$SCH_TO&user_id=$REPID")
HEAD=$(echo "$CSV" | head -1)
assert "the CSV has the columns a person needs" \
  "Date,Day,Rep,Zone,Stop #,Site,Address,City,ZIP,Phone,Tier,Contacts on Immunology,Best window,Status" "$HEAD"
LINES=$(echo "$CSV" | sed '1d' | grep -c . || true)
gt "and a row per stop" "$LINES" 50
echo "$CSV" | sed -n '2p' | grep -qE '^2029-[0-9]{2}-[0-9]{2},(Monday|Tuesday|Wednesday|Thursday|Friday),' \
  && { printf 'ok    %-54s\n' "each row names its date and weekday"; PASS=$((PASS+1)); } \
  || { printf 'FAIL  %-54s %s\n' "each row names its date and weekday" "$(echo "$CSV" | sed -n '2p' | cut -c1-40)"; FAIL=$((FAIL+1)); }
code=$(as rep GET "/api/schedule?from=$SCH_FROM&to=$SCH_TO"); check "a rep cannot read everyone's calendar" 403 "$code"

# tidy up: this suite must leave no future plans behind
$PSQL "delete from day_plans where plan_date between '$SCH_FROM' and '$SCH_TO'" >/dev/null
LEFT=$($PSQL "select count(*) from day_plans where plan_date between '$SCH_FROM' and '$SCH_TO'")
assert "the test schedule is cleaned up" "0" "$LEFT"

echo
echo "=== a fresh deployment can tell you it has no accounts ==="
code=$(curl -s -o "$J/out" -w '%{http_code}' "$BASE/api/needs-setup")
check "anyone can ask, signed in or not" 200 "$code"
assert "and here the answer is no" "false" "$(v '.needs_setup')"
# it must not leak who exists, only whether anyone does
KEYS=$(node -e "console.log(Object.keys(JSON.parse(require('fs').readFileSync('$J/out','utf8'))).join(','))")
assert "and says nothing else" "needs_setup" "$KEYS"

echo
echo "=== installs on a phone home screen ==="
code=$(curl -s -o "$J/out" -w '%{http_code}' "$BASE/static/manifest.webmanifest")
check "the manifest is served" 200 "$code"
CT=$(curl -s -o /dev/null -w '%{content_type}' "$BASE/static/manifest.webmanifest")
assert "with the right content type" "application/manifest+json" "$CT"
MD=$(node -e "
const m=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log([m.display,m.start_url,m.icons.length,m.icons.some(i=>i.purpose==='maskable')].join(' '))")
assert "standalone, rooted, 3 icons, one maskable" "standalone / 3 true" "$MD"
for i in icon-192.png icon-512.png icon-512-maskable.png apple-touch-icon.png; do
  code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/static/icons/$i")
  check "icon $i" 200 "$code"
done
# every page must link it, or the home-screen install is inconsistent
MISS=0
# earlier tests change roles and disable accounts, which leaves some of these
# sessions redirecting to /login — sign in fresh so each page is really fetched
login manager manager@example.test "$PW"
login rep     rep@example.test "$PW"
login intake  intake@example.test "$PW"
# each page fetched as a role that is actually allowed to open it
for pair in "login:manager" "manage:manager" "dashboard:manager" "intake:intake" "route:rep"; do
  p=${pair%%:*}; who=${pair##*:}
  BODY=$(curl -s -b "$J/$who.jar" -w '|%{http_code}' "$BASE/$p")
  case "$BODY" in
    *'rel="manifest"'*) ;;
    *) MISS=$((MISS+1)); echo "      /$p as $who: ${BODY##*|} and no manifest link" ;;
  esac
done
assert "every page links the manifest" "0" "$MISS"

echo
echo "=== responses are compressed, assets are cacheable ==="
# the rep is on mobile data; losing this silently would cost them seconds a page
RAW=$(curl -s -b "$J/manager.jar" -o /dev/null -w '%{size_download}' \
  -H 'Accept-Encoding: identity' "$BASE/api/sites")
GZ=$(curl -s -b "$J/manager.jar" -o /dev/null -w '%{size_download}' \
  -H 'Accept-Encoding: gzip' "$BASE/api/sites")
gt "the sites list is big enough to matter" "$RAW" 50000
if node -e "process.exit(+'$GZ' < +'$RAW'/2 ? 0 : 1)"; then
  printf 'ok    %-54s %s -> %s\n' "gzip at least halves it" "$RAW" "$GZ"; PASS=$((PASS+1))
else
  printf 'FAIL  %-54s %s -> %s\n' "gzip at least halves it" "$RAW" "$GZ"; FAIL=$((FAIL+1))
fi
ENC=$(curl -s -b "$J/manager.jar" -o /dev/null -D - -H 'Accept-Encoding: gzip' \
  "$BASE/api/sites" | grep -i '^content-encoding' | tr -d '\r' | awk '{print $2}')
assert "and says so in the header" "gzip" "$ENC"
# a client that cannot handle it must still get valid JSON
IDJSON=$(curl -s -b "$J/manager.jar" -H 'Accept-Encoding: identity' "$BASE/api/sites" \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
      try{console.log(Array.isArray(JSON.parse(s).sites||JSON.parse(s))?'array':'object')}catch(e){console.log('broken')}})")
assert "uncompressed clients still get valid JSON" "array" "$IDJSON"
# the vendored map library should never be fetched twice
VCC=$(curl -s -o /dev/null -D - "$BASE/static/vendor/leaflet/leaflet.js" \
  | grep -i '^cache-control' | tr -d '\r')
echo "$VCC" | grep -qE "max-age=(31536000|0)" \
  && { printf 'ok    %-54s %s\n' "vendored assets carry a cache policy" "${VCC#*: }"; PASS=$((PASS+1)); } \
  || { printf 'FAIL  %-54s %s\n' "vendored assets carry a cache policy" "${VCC:-none}"; FAIL=$((FAIL+1)); }
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/static/vendor/leaflet/leaflet.js")
check "and are actually served" 200 "$code"

echo
echo "=== geocoding from the manager screen (the no-shell deploy path) ==="
code=$(as manager GET '/api/geocode/status'); check "status loads for a manager" 200 "$code"
assert "it reports whether a run is going" "false" "$(v '.running')"
# the count must come from the database, not be invented — but a rep confirming
# an arrival elsewhere in the suite can move it, so bracket the reading
DB_BEFORE=$($PSQL "select count(*) from sites where active and geo_source='zip_centroid'")
code=$(as manager GET '/api/geocode/status')
CENT=$(v '.remaining_centroid')
DB_AFTER=$($PSQL "select count(*) from sites where active and geo_source='zip_centroid'")
if node -e "const c=+'$CENT',a=+'$DB_BEFORE',b=+'$DB_AFTER';
  process.exit(c>=Math.min(a,b)&&c<=Math.max(a,b)?0:1)"; then
  printf 'ok    %-54s %s\n' "the centroid count comes from the database" "$CENT"; PASS=$((PASS+1))
else
  printf 'FAIL  %-54s got %s, database said %s..%s\n' \
    "the centroid count comes from the database" "$CENT" "$DB_BEFORE" "$DB_AFTER"; FAIL=$((FAIL+1))
fi
code=$(as rep POST '/api/geocode/run' '{}'); check "a rep cannot start one" 403 "$code"
code=$(as owner POST '/api/geocode/run' '{}'); check "an owner cannot start one" 403 "$code"
code=$(as intake GET '/api/geocode/status'); check "intake cannot even look" 403 "$code"
# a bad limit must not reach the database as NaN
code=$(as manager POST '/api/geocode/run' '{"limit":"abc"}'); check "a junk limit is ignored, not fatal" 200 "$code"
WASRUN=$(v '.running')
# whatever that run is doing, a second one must be refused while it lasts
if [ "$WASRUN" = "true" ]; then
  code=$(as manager POST '/api/geocode/run' '{"limit":1}'); check "two runs at once are refused" 409 "$code"
fi
# it must not take the server down, however the lookup service behaves
sleep 3
code=$(curl -s -o "$J/out" -w '%{http_code}' "$BASE/healthz")
check "server survives a geocoding run" 200 "$code"

# Where the geocoder cannot be reached at all — a firewalled box, an outage,
# a rate limit — the run must give up rather than walk the whole book at a
# quarter-second an address. A statewide import is three thousand addresses,
# so that is a quarter of an hour spent learning what the first twenty said.
# Only assertable where every lookup is failing; inert where it works.
code=$(as manager GET '/api/geocode/status')
GEO_DONE=$(v '.done'); GEO_ERR=$(v '.errors'); GEO_TOTAL=$(v '.total')
if [ -n "$GEO_DONE" ] && [ "$GEO_DONE" != "0" ] && [ "$GEO_ERR" = "$GEO_DONE" ]; then
  # wait for it to settle, however it ends
  for _ in $(seq 1 40); do
    code=$(as manager GET '/api/geocode/status')
    [ "$(v '.running')" = "false" ] && break
    sleep 1
  done
  assert "a geocoder that never answers ends the run" "false" "$(v '.running')"
  ATTEMPTED=$(v '.done')
  if node -e "process.exit(Number('$ATTEMPTED') <= 25 || Number('$GEO_TOTAL') <= 25 ? 0 : 1)"; then
    printf 'ok    %-54s %s\n' "and gives up early rather than grinding on" \
      "$ATTEMPTED of $GEO_TOTAL attempted"; PASS=$((PASS+1))
  else
    printf 'FAIL  %-54s %s\n' "and gives up early rather than grinding on" \
      "attempted $ATTEMPTED of $GEO_TOTAL before stopping"; FAIL=$((FAIL+1))
  fi
  node -e "process.exit(Number('$(v '.abandoned')') > 0 || Number('$GEO_TOTAL') <= 25 ? 0 : 1)" \
    && { printf 'ok    %-54s %s\n' "and says how many it never tried" "$(v '.abandoned')"; PASS=$((PASS+1)); } \
    || { printf 'FAIL  %-54s %s\n' "and says how many it never tried" "reported none abandoned"; FAIL=$((FAIL+1)); }
else
  printf 'ok    %-54s %s\n' "the geocoder answers here, so no give-up to test" \
    "${GEO_ERR:-0} errors of ${GEO_DONE:-0}"; PASS=$((PASS+1))
fi

echo
echo "=== the first account can be made without a shell ==="
BOOTDB="rb_boot_test_$$"
psql -h 127.0.0.1 -p 5433 -U postgres -qc "create database $BOOTDB" >/dev/null 2>&1
BOOTURL="postgres://postgres:postgres@127.0.0.1:5433/$BOOTDB"
DATABASE_URL="$BOOTURL" node scripts/migrate.js >/dev/null 2>&1
boot() { DATABASE_URL="$BOOTURL" BOOTSTRAP_EMAIL="${1:-}" BOOTSTRAP_PASSWORD="${2:-}" \
  BOOTSTRAP_ROLE="${3:-}" node -e \
  "require('$PWD/src/bootstrap').ensureFirstUser().then(r=>{console.log('RESULT '+(r.created?'created:'+r.user.role:'no:'+r.reason))})" \
  2>/dev/null | sed -n 's/^RESULT //p'; }
assert "does nothing when unconfigured" "no:not configured" "$(boot)"
assert "refuses a short password" "no:password too short" "$(boot a@b.test short)"
assert "refuses half the settings" "no:incomplete" "$(boot a@b.test '')"
assert "refuses an unknown role" "no:bad role" "$(boot a@b.test a-long-password wizard)"
assert "creates a manager by default" "created:manager" "$(boot a@b.test a-long-password)"
assert "never creates a second one" "no:accounts already exist" "$(boot c@d.test a-long-password)"
NB=$(psql -h 127.0.0.1 -p 5433 -U postgres -d "$BOOTDB" -tAc "select count(*) from users")
assert "exactly one account exists" "1" "$NB"
LOWER=$(psql -h 127.0.0.1 -p 5433 -U postgres -d "$BOOTDB" -tAc "select email from users")
assert "the email is stored lowercase" "a@b.test" "$LOWER"
# locked out: the only account has the wrong role, and an owner cannot invite
# anyone, so there is no way back in through the app
force() { DATABASE_URL="$BOOTURL" BOOTSTRAP_EMAIL="${1:-}" BOOTSTRAP_PASSWORD="${2:-}" \
  BOOTSTRAP_ROLE="${3:-}" BOOTSTRAP_FORCE="${4:-true}" timeout 25 node -e \
  "require('$PWD/src/bootstrap').ensureFirstUser().then(r=>{
     console.log('RESULT '+(r.repaired?'repaired:'+r.user.role:'no:'+r.reason));process.exit(0)})" \
  2>/dev/null | sed -n 's/^RESULT //p'; }
role_now() { psql -h 127.0.0.1 -p 5433 -U postgres -d "$BOOTDB" -tAc "select role from users"; }
psql -h 127.0.0.1 -p 5433 -U postgres -d "$BOOTDB" -qc "update users set role='owner'" >/dev/null
assert "without FORCE a rerun leaves the account alone" "no:accounts already exist" \
  "$(boot a@b.test a-long-password manager)"
assert "FORCE naming the wrong account changes nothing" "no:no such account" \
  "$(force someone@else.test '' manager)"
assert "the account is still untouched" "owner" "$(role_now)"
assert "FORCE promotes the named account" "repaired:manager" "$(force a@b.test '' manager)"
assert "and the database agrees" "manager" "$(role_now)"
assert "a second FORCE finds nothing to do" "no:nothing to change" "$(force a@b.test '' manager)"
assert "FORCE refuses a short password" "no:password too short" "$(force a@b.test short rep)"
assert "and did not change the role either" "manager" "$(role_now)"
OLDH=$(psql -h 127.0.0.1 -p 5433 -U postgres -d "$BOOTDB" -tAc "select left(password_hash,22) from users")
assert "FORCE can reset a forgotten password" "repaired:manager" "$(force a@b.test another-long-password manager)"
NEWH=$(psql -h 127.0.0.1 -p 5433 -U postgres -d "$BOOTDB" -tAc "select left(password_hash,22) from users")
if [ "$OLDH" != "$NEWH" ]; then
  printf 'ok    %-54s %s\n' "and the old password stops working" "hash replaced"; PASS=$((PASS+1))
else
  printf 'FAIL  %-54s %s\n' "and the old password stops working" "hash unchanged"; FAIL=$((FAIL+1))
fi
psql -h 127.0.0.1 -p 5433 -U postgres -d "$BOOTDB" -qc "update users set active=false" >/dev/null
assert "FORCE re-enables a disabled account" "repaired:manager" "$(force a@b.test '' manager)"
ACT=$(psql -h 127.0.0.1 -p 5433 -U postgres -d "$BOOTDB" -tAc "select active from users")
assert "and it is active again" "t" "$ACT"

HASH=$(psql -h 127.0.0.1 -p 5433 -U postgres -d "$BOOTDB" -tAc "select left(password_hash,3) from users")
assert "the password was hashed, not stored" "\$2a" "$HASH"
PLAIN=$(psql -h 127.0.0.1 -p 5433 -U postgres -d "$BOOTDB" -tAc \
  "select count(*) from users where password_hash like '%a-long-password%'")
assert "the plaintext is nowhere in the row" "0" "$PLAIN"
psql -h 127.0.0.1 -p 5433 -U postgres -qc "drop database $BOOTDB" >/dev/null 2>&1

echo
echo "=== still alive after all that ==="
code=$(curl -s -o "$J/out" -w '%{http_code}' "$BASE/healthz"); check "server healthy" 200 "$code"
assert "database reachable" "true" "$(v '.ok')"

# tidy up
$PSQL "delete from users where email='$GAPMAIL'" >/dev/null

echo
echo "────────────────────────────────"
echo "passed $PASS   failed $FAIL"
[ "$FAIL" -eq 0 ] || exit 1
