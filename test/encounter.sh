#!/usr/bin/env bash
# The encounter lifecycle, end to end, with simulated movement.
# Needs a running server. Safe to run repeatedly.
set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d ${TESTDB:-routeboard} -tAc"
PASS=0; FAIL=0
J=/tmp/rb-enc; mkdir -p "$J"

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
v() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval('o'+process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }

login manager manager@example.test
login rep rep@example.test
login owner owner@example.test

echo "=== reset the rep's day ==="
code=$(as manager GET /api/zones)
ZONE=$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const z=o.filter(x=>x.sites>2).sort((a,b)=>b.winnable-a.winnable)[0];console.log(z.name)")
echo "      zone: $ZONE"
# a day the manager planned is not the rep's to rebuild, so clear today first
TODAY_RESET=$(node -e "console.log(require('$PWD/src/clock').todayIn())")
$PSQL "delete from day_plans where user_id=(select id from users where email='rep@example.test') and plan_date='$TODAY_RESET'" >/dev/null
code=$(as rep POST /api/plan "{\"zone\":\"$ZONE\",\"stops\":5}"); check "route built" 201 "$code"
STOP=$(v '.plan.stops[0].stop_id'); SITE=$(v '.plan.stops[0].id')
SLAT=$(v '.plan.stops[0].lat'); SLNG=$(v '.plan.stops[0].lng')
SNAME=$(v '.plan.stops[0].name')
echo "      first stop: $SNAME (stop $STOP / site $SITE) at $SLAT,$SLNG"
assert "a stop starts as pending" "pending" "$(v '.plan.stops[0].status')"
assert "nothing is active yet" "" "$(v '.plan.active_stop_id')"
assert "next stop is the first one" "$STOP" "$(v '.plan.next_stop_id')"

echo
echo "=== make the site's location precise so the geofence can fire ==="
# Stands in for the Census geocoder, which is blocked in this sandbox.
#
# The coordinates have to actually DIFFER from the ones already on the
# practice, or there is nothing to correct: a hand edit that matches what is
# already stored is dropped as unchanged, so geo_source is never promoted and
# every geofence assertion below fails for a reason that has nothing to do
# with geofences. This passed for a long time only because earlier runs had
# left the practice on manual coordinates already — a fresh import is the
# first time the step was ever really exercised.
#
# Eleven metres, which is well inside the 150 m fence, so the rep arriving at
# the original point is still an arrival at the corrected one.
SLAT=$(node -e "console.log((Number('$SLAT')+0.0001).toFixed(6))")
code=$(as manager PATCH "/api/sites/$SITE" "{\"lat\":$SLAT,\"lng\":$SLNG}")
check "manager sets exact coordinates" 200 "$code"
assert "geo source is now manual" "manual" "$(v '.geo_source')"

echo
echo "=== heading there ==="
code=$(as rep POST "/api/stops/$STOP/en-route" '{}'); check "rep goes en route" 200 "$code"
code=$(as rep GET /api/plan)
assert "stop is en_route" "en_route" "$(v '.plan.stops[0].status')"
assert "stop is the active one" "$STOP" "$(v '.plan.active_stop_id')"
assert "geofence is trusted here" "true" "$(v '.plan.stops[0].precise_location')"

echo
echo "=== simulated drive: far away, then closer, then at the door ==="
# ~20 km north
FAR_LAT=$(node -e "console.log((Number('$SLAT')+0.18).toFixed(6))")
code=$(as rep POST /api/position "{\"lat\":$FAR_LAT,\"lng\":$SLNG,\"accuracy_m\":12,\"heading_to\":$SITE}")
check "position ping accepted (far)" 200 "$code"
FAR_MI=$(v '.distance_mi'); FAR_ETA=$(v '.eta_minutes')
echo "      ${FAR_MI} mi out, ETA ${FAR_ETA} min"
assert "not inside the fence yet" "false" "$(v '.within_fence')"
node -e "process.exit(Number('$FAR_MI')>10 && Number('$FAR_ETA')>15 ? 0 : 1)" \
  && { printf 'ok    %-54s %s\n' "distance and ETA look sane at range" "${FAR_MI}mi/${FAR_ETA}min"; PASS=$((PASS+1)); } \
  || { printf 'FAIL  %-54s %s\n' "distance/ETA implausible" "${FAR_MI}mi/${FAR_ETA}min"; FAIL=$((FAIL+1)); }

# ~1.5 km out
NEAR_LAT=$(node -e "console.log((Number('$SLAT')+0.013).toFixed(6))")
code=$(as rep POST /api/position "{\"lat\":$NEAR_LAT,\"lng\":$SLNG,\"accuracy_m\":10,\"heading_to\":$SITE}")
check "position ping accepted (near)" 200 "$code"
NEAR_MI=$(v '.distance_mi')
echo "      ${NEAR_MI} mi out, ETA $(v '.eta_minutes') min"
assert "still outside the fence" "false" "$(v '.within_fence')"
node -e "process.exit(Number('$NEAR_MI') < Number('$FAR_MI') ? 0 : 1)" \
  && { printf 'ok    %-54s\n' "distance went down as we drove in"; PASS=$((PASS+1)); } \
  || { printf 'FAIL  %-54s\n' "distance did not decrease"; FAIL=$((FAIL+1)); }

# at the door
code=$(as rep POST /api/position "{\"lat\":$SLAT,\"lng\":$SLNG,\"accuracy_m\":8,\"heading_to\":$SITE}")
check "position ping accepted (at the door)" 200 "$code"
assert "fence has been crossed" "true" "$(v '.within_fence')"

echo
echo "=== position validation ==="
code=$(as rep POST /api/position '{"lat":"abc","lng":5}'); check "non-numeric coords rejected" 400 "$code"
code=$(as rep POST /api/position '{"lat":950,"lng":5}'); check "off-planet coords rejected" 400 "$code"
code=$(as owner POST /api/position "{\"lat\":$SLAT,\"lng\":$SLNG}"); check "owner cannot post a position" 403 "$code"

echo
echo "=== arrival ==="
code=$(as rep POST "/api/stops/$STOP/arrive" "{\"lat\":$SLAT,\"lng\":$SLNG,\"accuracy_m\":8}")
check "arrive accepted" 200 "$code"
assert "arrival counted as geofenced" "geofence" "$(v '.arrival_source')"
M=$(v '.meters_from_site')
node -e "process.exit(Number('$M') < 150 ? 0 : 1)" \
  && { printf 'ok    %-54s %sm\n' "recorded distance is inside the radius" "${M%.*}"; PASS=$((PASS+1)); } \
  || { printf 'FAIL  %-54s %s\n' "distance outside radius" "$M"; FAIL=$((FAIL+1)); }
code=$(as rep GET /api/plan); assert "stop is arrived" "arrived" "$(v '.plan.stops[0].status')"

echo
echo "=== a rep standing at a ZIP-centroid site does not move it ==="
code=$(as rep GET /api/plan)
STOP2=$(v '.plan.stops[1].stop_id'); SITE2=$(v '.plan.stops[1].id')
PRECISE2=$(v '.plan.stops[1].precise_location')
S2LAT=$(v '.plan.stops[1].lat'); S2LNG=$(v '.plan.stops[1].lng')
echo "      second stop site $SITE2, precise=$PRECISE2, at $S2LAT,$S2LNG"
# An arrival used to overwrite a practice still sitting on its ZIP centre.
# It no longer does: standing outside a building is evidence about where that
# building is and no evidence about whether it is the right building. The
# arrival is recorded, the distance with it, and the practice stays put.
#
# 220 m: outside the 150 m geofence, so the arrival is recorded as manual.
ARR_LAT=$(node -e "console.log((Number('$S2LAT')+0.002).toFixed(6))")
code=$(as rep POST "/api/stops/$STOP2/en-route" '{}'); check "en route to the second stop" 200 "$code"
code=$(as rep POST "/api/stops/$STOP2/arrive" "{\"lat\":$ARR_LAT,\"lng\":$S2LNG,\"accuracy_m\":15}")
check "manual arrival accepted" 200 "$code"
assert "arrival recorded as manual" "manual" "$(v '.arrival_source')"
# The field is gone from the response altogether, not nulled.
assert "no site location is returned" "" "$(v '.site_location_improved')"
code=$(as manager GET "/api/sites/$SITE2")
GS2=$(v '.geo_source'); NOWLAT=$(v '.lat')
[ "$GS2" != "rep_confirmed" ] \
  && { printf 'ok    %-54s %s\n' "geo source unchanged by the arrival" "$GS2"; PASS=$((PASS+1)); } \
  || { printf 'FAIL  %-54s became rep_confirmed\n' "geo source unchanged by the arrival"; FAIL=$((FAIL+1)); }
node -e "process.exit(Math.abs(Number('$NOWLAT') - Number('$S2LAT')) < 0.00001 ? 0 : 1)" \
  && { printf 'ok    %-54s %s\n' "practice stayed where it was" "$NOWLAT"; PASS=$((PASS+1)); } \
  || { printf 'FAIL  %-54s got "%s" want "%s"\n' "practice stayed where it was" "$NOWLAT" "$S2LAT"; FAIL=$((FAIL+1)); }
# put stop 2 back so only stop 1 is active
code=$(as rep PATCH "/api/plan/stops/$STOP2" '{"status":"pending"}')

echo
echo "=== the encounter ==="
# baseline for the mid-encounter check below
code=$(as manager GET "/api/sites/$SITE"); LV_BEFORE=$(v '.last_visit_at')
echo "      last completed visit before we start: ${LV_BEFORE:-never}"
code=$(as rep GET /api/talk-track); check "talk track readable" 200 "$code"
cp "$J/out" "$J/talk-track-backup.json"
echo "      sections: $(v '.length')"
code=$(as rep POST /api/encounters "{\"stop_id\":$STOP}"); check "begin encounter" 201 "$code"
ENC=$(v '.encounter.id')
assert "encounter is in progress" "in_progress" "$(v '.encounter.status')"
echo "      encounter id $ENC"
code=$(as rep GET /api/plan); assert "stop is in_encounter" "in_encounter" "$(v '.plan.stops[0].status')"

code=$(as rep POST /api/encounters "{\"stop_id\":$STOP}")
check "cannot start a second encounter" 409 "$code"

code=$(as rep GET /api/encounters/current); check "current encounter readable" 200 "$code"
assert "it is the one we started" "$ENC" "$(v '.encounter.id')"

echo "      waiting 3s so the clock has something to measure..."
sleep 3

echo
echo "=== an in-progress encounter must not look like a completed visit ==="
# Compare before and after rather than against empty: the site may already have
# visit history from an earlier run, which would make an empty check pass or
# fail for the wrong reason.
code=$(as manager GET "/api/sites/$SITE")
LV_MID=$(v '.last_visit_at')
assert "cadence clock unchanged mid-encounter" "$LV_BEFORE" "$LV_MID"

echo
echo "=== debrief validation ==="
code=$(as rep POST "/api/encounters/$ENC/end" '{"debrief":{"how_it_went":"Well"}}')
check "no outcome is rejected" 400 "$code"
code=$(as rep POST "/api/encounters/$ENC/end" '{"outcome":"coordinator","debrief":{}}')
check "missing required answer rejected" 400 "$code"
echo "      message: $(v '.error')"
code=$(as rep POST "/api/encounters/$ENC/end" '{"outcome":"wizard","debrief":{"how_it_went":"Well"}}')
check "bad outcome rejected" 400 "$code"
code=$(as owner POST "/api/encounters/$ENC/end" '{"outcome":"coordinator","debrief":{"how_it_went":"Well"}}')
check "owner cannot end an encounter" 403 "$code"

echo
echo "=== finish it ==="
code=$(as rep POST "/api/encounters/$ENC/end" '{
  "outcome":"coordinator","contact_name":"Dana Reyes","contact_role":"referral coordinator",
  "save_contact":true,"next_action":"Drop the benefits sheet in 2 weeks",
  "covered":["Open — Ask who handles infusion referrals here","The ask — Ask to be an option on the next appropriate referral"],
  "debrief":{"how_it_went":"Well","went_well":"Dana remembered us",
    "went_poorly":"Prescriber was with patients",
    "questions_asked":"Which plans are you in network with? How fast is benefits investigation?",
    "unprepared_for":"I did not have the in-network plan list",
    "practice_stance":"interested"}}')
check "encounter ends" 200 "$code"
DUR=$(v '.duration_seconds')
echo "      duration recorded: ${DUR}s"
node -e "process.exit(Number('$DUR')>=3 && Number('$DUR')<120 ? 0 : 1)" \
  && { printf 'ok    %-54s %ss\n' "duration measured server-side" "$DUR"; PASS=$((PASS+1)); } \
  || { printf 'FAIL  %-54s %s\n' "duration wrong" "$DUR"; FAIL=$((FAIL+1)); }
# Pressing Finish twice is one tap and a slow connection, not two visits: the
# second lands on what the first produced and fires nothing.
code=$(as rep POST "/api/encounters/$ENC/end" '{"outcome":"staff","debrief":{"how_it_went":"Well"}}')
check "ending it again is harmless" 200 "$code"
assert "  and says it was already done" "true" "$(v '.already_finished')"

echo
echo "=== back on the route, next stop offered ==="
code=$(as rep GET /api/plan); check "plan reloads" 200 "$code"
assert "finished stop is done" "done" "$(v '.plan.stops[0].status')"
assert "nothing is active any more" "" "$(v '.plan.active_stop_id')"
NEXT=$(v '.plan.next_stop_id')
node -e "process.exit('$NEXT' && '$NEXT'!=='$STOP' ? 0 : 1)" \
  && { printf 'ok    %-54s stop %s\n' "a different next stop is offered" "$NEXT"; PASS=$((PASS+1)); } \
  || { printf 'FAIL  %-54s %s\n' "next stop wrong" "$NEXT"; FAIL=$((FAIL+1)); }
code=$(as rep GET /api/encounters/current); assert "no encounter running" "" "$(v '.encounter')"

echo
echo "=== the completed visit now counts ==="
code=$(as manager GET "/api/sites/$SITE")
LV2=$(v '.last_visit_at')
node -e "process.exit('$LV2' && '$LV2' !== '$LV_BEFORE' ? 0 : 1)" \
  && { printf 'ok    %-54s\n' "cadence clock moved on completion"; PASS=$((PASS+1)); } \
  || { printf 'FAIL  %-54s was %s now %s\n' "cadence clock did not move" "${LV_BEFORE:-never}" "$LV2"; FAIL=$((FAIL+1)); }
assert "duration stored on the visit" "$DUR" "$(v '.recent_visits[0].duration_seconds')"
assert "debrief stored on the visit" "Well" "$(v '.recent_visits[0].debrief.how_it_went')"
assert "contact saved to the site" "Dana Reyes" "$(v '.contacts[0].name')"

echo
echo "=== abandoning an encounter ==="
code=$(as rep POST "/api/stops/$NEXT/en-route" '{}')
code=$(as rep POST "/api/stops/$NEXT/arrive" '{"lat":39.2,"lng":-84.4,"accuracy_m":20}')
code=$(as rep POST /api/encounters "{\"stop_id\":$NEXT}"); check "second encounter begins" 201 "$code"
ENC2=$(v '.encounter.id')
code=$(as rep POST "/api/encounters/$ENC2/abandon" '{"reason":"started it by mistake"}')
check "encounter abandoned" 200 "$code"
code=$(as rep GET /api/plan)
assert "stop went back to arrived" "arrived" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const s=o.plan.stops.find(x=>String(x.stop_id)==='$NEXT');console.log(s?s.status:'')")"
code=$(as rep GET /api/encounters/current); assert "nothing running after abandon" "" "$(v '.encounter')"

echo
echo "=== closed office stays due ==="
code=$(as manager GET "/api/sites/$SITE2"); CLOSED_BEFORE=$(v '.last_visit_at')
code=$(as rep POST /api/visits "{\"site_id\":$SITE2,\"outcome\":\"closed\",\"note\":\"shut on Fridays\"}")
check "closed office logged" 201 "$code"
code=$(as manager GET "/api/sites/$SITE2")
assert "closed visit left the clock alone" "$CLOSED_BEFORE" "$(v '.last_visit_at')"

echo
echo "=== manager visibility ==="
code=$(as manager GET /api/positions); check "manager sees live positions" 200 "$code"
echo "      reps tracking: $(v '.length')"
# the map needs coordinates for the rep and for whatever they are driving to
SHAPE=$(node -e "
const a=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=a.find(x=>x.lat!=null)||a[0]||{};
const need=['lat','lng','rep_name','age_seconds','heading_to_lat','heading_to_lng'];
console.log(need.filter(k=>!(k in r)).join(',')||'all present')")
assert "a position carries everything the map draws" "all present" "$SHAPE"
code=$(as rep GET /api/positions); check "rep cannot see everyone" 403 "$code"
code=$(as manager GET '/api/debriefs?days=90'); check "debrief digest loads" 200 "$code"
echo "      encounters: $(v '.totals.encounters')  avg mins: $(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(Math.round((o.totals.avg_seconds||0)/60))")"
echo "      gaps flagged: $(v '.gaps.length')   questions captured: $(v '.questions.length')"
G=$(v '.gaps[0].text')
node -e "process.exit(/in-network/.test('$G') ? 0 : 1)" \
  && { printf 'ok    %-54s\n' "the gap the rep flagged surfaces for the manager"; PASS=$((PASS+1)); } \
  || { printf 'FAIL  %-54s %s\n' "gap missing" "$G"; FAIL=$((FAIL+1)); }
code=$(as owner GET '/api/debriefs?days=90'); check "owner can read debriefs" 200 "$code"
code=$(as rep GET '/api/debriefs?days=90'); check "rep cannot read everyone's debriefs" 403 "$code"

echo
echo "=== talk track editing ==="
code=$(as manager PUT /api/talk-track '[{"title":"Test","items":[{"text":"One","note":null}]}]')
check "manager edits the talk track" 200 "$code"
code=$(as manager PUT /api/talk-track '"nonsense"'); check "non-list talk track rejected" 400 "$code"
code=$(as manager PUT /api/talk-track '[{"nope":1}]'); check "malformed section rejected" 400 "$code"
code=$(as rep PUT /api/talk-track '[{"title":"X","items":[]}]'); check "rep cannot edit the talk track" 403 "$code"
# put the real talk track back: a test must not leave the app altered
code=$(curl -s -o "$J/out" -w '%{http_code}' -b "$J/manager.jar" -X PUT \
  -H 'Content-Type: application/json' --data-binary "@$J/talk-track-backup.json" "$BASE/api/talk-track")
check "talk track restored after the test" 200 "$code"
echo "      sections restored: $(v '.length')"

echo
echo "────────────────────────────────"
echo "passed $PASS   failed $FAIL"
[ "$FAIL" -eq 0 ] || exit 1
