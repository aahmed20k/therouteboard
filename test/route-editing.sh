#!/usr/bin/env bash
# Changing a route that has already been built.
#
# A built route used to be all-or-nothing: accept it or rebuild the whole day.
# In practice a manager wants to change one thing — drop the practice that rang
# to say they are shut, add the one that asked for somebody this week, move a
# stop because the rep is passing it anyway. Rebuilding the day for that throws
# away every other decision already made about it.
#
# What has to hold, and what this file checks:
#
#   Only a manager edits.    A rep who is not going somewhere skips it and says
#                            why, which is how the app learns an office keeps
#                            being shut. Deleting the stop is the same action
#                            with the reason thrown away.
#   History does not move.   A stop already started, done or skipped stays
#                            where it is and in the order it happened.
#   The rep is told.         Their day is changing underneath them.
#   Shortest means shortest. Re-ordering never makes the drive longer, and
#                            pressing the button twice does nothing the second
#                            time.
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-edit; mkdir -p "$J"

login() { curl -s -c "$J/$1.jar" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$2\",\"password\":\"$3\"}" "$BASE/api/login" >/dev/null; }
as() { local r=$1 m=$2 p=$3 b=${4:-}
  if [ -n "$b" ]; then
    curl -s -o "$J/out" -w '%{http_code}' -b "$J/$r.jar" -X "$m" \
      -H 'Content-Type: application/json' -d "$b" "$BASE$p"
  else
    curl -s -o "$J/out" -w '%{http_code}' -b "$J/$r.jar" -X "$m" "$BASE$p"
  fi; }
check() { if [ "$2" = "$3" ]; then printf 'ok    %-58s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-58s got %s want %s\n' "$1" "$3" "$2"; cut -c1-200 "$J/out" | head -2; echo; FAIL=$((FAIL+1)); fi; }
assert() { if [ "$2" = "$3" ]; then printf 'ok    %-58s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-58s got "%s" want "%s"\n' "$1" "$3" "$2"; FAIL=$((FAIL+1)); fi; }
yes() { if [ "$2" = "true" ]; then printf 'ok    %-58s %s\n' "$1" "${3:-}"; PASS=$((PASS+1));
  else printf 'FAIL  %-58s %s\n' "$1" "${3:-}"; FAIL=$((FAIL+1)); fi; }
# v() reads the last response; ev() takes a whole expression, because v()
# prepends "o" and some of these need arithmetic across two fields.
v()  { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval('o'+process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }
ev() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval(process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }

login manager manager@example.test "$PW"
login rep     rep@example.test "$PW"
login caller  caller@example.test "$PW"

REP=$($PSQL "select id from users where email='rep@example.test'")
MGR=$($PSQL "select id from users where email='manager@example.test'")
BIZ_TODAY=$(TZ=America/New_York date +%F)
DAY=$(date -d "$BIZ_TODAY +11 days" +%F)
# The most spread-out zone with enough practices in it. A zone whose
# practices are all in one medical park has the same mileage in every order,
# so it cannot show that re-ordering does anything.
ZONE=$($PSQL "select z.name from zones z join sites s on s.zone_id=z.id
  where s.active and s.lat is not null group by z.name
  having count(*) >= 10
  order by (max(s.lat)-min(s.lat)) + (max(s.lng)-min(s.lng)) desc limit 1")

# A plan is unique per rep and date, so clear anything left behind.
$PSQL "delete from day_plans where user_id=$REP and plan_date='$DAY'" >/dev/null

echo "=== a route to work on ==="
code=$(as manager POST /api/plan "{\"user_id\":$REP,\"date\":\"$DAY\",\"zone\":\"$ZONE\",\"stops\":8}")
check "a route is built" 201 "$code"
PLAN=$(v '.plan.id')
N=$(v '.plan.stops.length')
MILES=$(v '.plan.total_miles')
yes "and it has stops on it" "$([ "${N:-0}" -ge 4 ] && echo true)" "$N stops, $MILES mi"
IDS=$(ev 'o.plan.stops.map(s=>s.stop_id).join(",")')

echo
echo "=== the built route is already the shortest one ==="
# Nothing to gain, because the builder uses the same solver. This is the test
# that would catch the two drifting apart.
code=$(as manager POST "/api/plan/$PLAN/optimize" '{}')
check "re-ordering a fresh route is allowed" 200 "$code"
assert "  and finds nothing to improve" "false" "$(v '.changed')"
assert "  so nothing is claimed to be saved" "0" "$(v '.saved_miles')"

echo
echo "=== scrambling it, then putting it back ==="
# Several fixed shuffles, taking the first that actually lengthens the drive.
# One shuffle can land on another order of the same length — a day often has
# more than one shortest route — and a test that then asserts "longer" fails
# for the wrong reason.
WORSE=0; SCRAMBLED=""
for TRY in 1 2 3 4 5 6; do
  CAND=$(node -e "
const ids='$IDS'.split(',').map(Number);
let s=$TRY*101; const out=[...ids].sort(()=>((s=(s*48271)%2147483647)%100)-50);
console.log(JSON.stringify(out))")
  code=$(as manager PUT "/api/plan/$PLAN/order" "{\"stop_ids\":$CAND}")
  GOT=$(v '.plan.total_miles')
  if [ "${GOT:-0}" -gt "${MILES:-0}" ]; then WORSE=$GOT; SCRAMBLED=$CAND; break; fi
done
check "a new order is accepted" 200 "$code"
assert "  and the route is in the order asked for" \
  "$(node -e "console.log(JSON.parse('$SCRAMBLED').join(','))")" \
  "$(ev 'o.plan.stops.map(s=>s.stop_id).join(",")')"
yes "  and scrambling it made the drive longer" \
  "$([ "${WORSE:-0}" -gt "${MILES:-0}" ] && echo true)" "$MILES mi -> $WORSE mi"

code=$(as manager POST "/api/plan/$PLAN/optimize" '{}')
check "re-ordering it is allowed" 200 "$code"
assert "  and this time it changes something" "true" "$(v '.changed')"
BACK=$(v '.plan.total_miles')
assert "  back to exactly the length it was built at" "$MILES" "$BACK"
SAVED=$(v '.saved_miles')
yes "  and it says how much was saved" "$([ "${SAVED:-0}" -gt 0 ] && echo true)" "$SAVED miles"

code=$(as manager POST "/api/plan/$PLAN/optimize" '{}')
assert "pressing it again does nothing" "false" "$(v '.changed')"
assert "  and the route is untouched" "$MILES" "$(v '.plan.total_miles')"

echo
echo "=== taking a stop off ==="
FIRST=$(node -e "console.log('$IDS'.split(',')[2])")
code=$(as manager DELETE "/api/plan/stops/$FIRST")
check "a pending stop can be removed" 200 "$code"
assert "  and it says which practice went" "true" "$([ -n "$(v '.removed')" ] && echo true)"
assert "  the route is one shorter" "$((N-1))" "$(v '.plan.stops.length')"
# A gap in the numbering is how a rep ends up reading "stop 4 of 8" on a route
# with seven stops.
assert "  and the stops are numbered 1..n with no gaps" \
  "$(seq 1 $((N-1)) | paste -sd,)" "$(ev 'o.plan.stops.map(s=>s.seq).join(",")')"
code=$(as manager DELETE "/api/plan/stops/$FIRST")
check "removing it twice is a plain not-found" 404 "$code"

echo
echo "=== putting one back ==="
SPARE=$($PSQL "select s.id from sites s join zones z on z.id=s.zone_id
  where z.name='$ZONE' and s.active and s.lat is not null
    and s.id not in (select site_id from plan_stops where plan_id=$PLAN)
  order by s.id limit 1")
code=$(as manager POST "/api/plan/$PLAN/stops" "{\"site_id\":$SPARE}")
check "a practice can be added" 200 "$code"
assert "  and the route is back to its old size" "$N" "$(v '.plan.stops.length')"
assert "  it goes on the end, where the manager can see it" "$SPARE" \
  "$(ev 'o.plan.stops[o.plan.stops.length-1].id')"
code=$(as manager POST "/api/plan/$PLAN/stops" "{\"site_id\":$SPARE}")
assert "adding the same practice twice does not double it" "$N" "$(v '.plan.stops.length')"

echo
echo "=== a stop the rep has already been to ==="
STARTED=$(ev 'o.plan.stops.find(s=>s.status==="pending").stop_id')
code=$(as manager PATCH "/api/plan/stops/$STARTED" '{"status":"done"}')
check "a stop is marked done" 200 "$code"
code=$(as manager DELETE "/api/plan/stops/$STARTED")
check "it cannot be removed" 409 "$code"
assert "  and the reason says what to do instead" "true" \
  "$(ev '/skip it/.test(o.error)')"

# It also has to stay at the front: a day is read in the order it happened.
code=$(as manager POST "/api/plan/$PLAN/optimize" '{}')
check "the rest can still be re-ordered around it" 200 "$code"
assert "  and the finished stop is still first" "done" "$(v '.plan.stops[0].status')"
assert "  still numbered 1" "1" "$(v '.plan.stops[0].seq')"

# Moving it by hand must not work either.
ALL=$(ev 'o.plan.stops.map(s=>s.stop_id).join(",")')
MOVED=$(node -e "
const ids='$ALL'.split(',').map(Number);
console.log(JSON.stringify(ids.slice(1).concat([ids[0]])))")
code=$(as manager PUT "/api/plan/$PLAN/order" "{\"stop_ids\":$MOVED}")
check "asking to move it to the end is accepted" 200 "$code"
assert "  but it stays where it happened" "done" "$(v '.plan.stops[0].status')"

echo
echo "=== who is allowed to do any of this ==="
PLANSTOP=$(ev 'o.plan.stops.find(s=>s.status==="pending").stop_id')
code=$(as rep DELETE "/api/plan/stops/$PLANSTOP")
check "a rep cannot take a stop off their own route" 403 "$code"
assert "  and is told to skip it instead" "true" "$(ev '/[Ss]kip/.test(o.error)')"
code=$(as rep PUT "/api/plan/$PLAN/order" "{\"stop_ids\":[$PLANSTOP]}")
check "a rep cannot re-order it" 403 "$code"
code=$(as rep POST "/api/plan/$PLAN/optimize" '{}')
check "a rep cannot re-optimise it" 403 "$code"
code=$(as caller DELETE "/api/plan/stops/$PLANSTOP")
check "nor can a caller" 403 "$code"
code=$(as caller POST "/api/plan/$PLAN/optimize" '{}')
check "nor re-optimise it" 403 "$code"

echo
echo "=== nonsense in, something sensible out ==="
code=$(as manager PUT "/api/plan/$PLAN/order" '{}')
check "an order with no stops in it" 400 "$code"
code=$(as manager PUT "/api/plan/$PLAN/order" '{"stop_ids":"3,4,5"}')
check "stop_ids that is not a list" 400 "$code"
code=$(as manager PUT "/api/plan/$PLAN/order" '{"stop_ids":[99999999]}')
check "stops that belong to no route" 400 "$code"
assert "  and it says so rather than quietly doing nothing" "true" \
  "$(ev '/not? .*on this route|None of those/.test(o.error)')"
code=$(as manager DELETE /api/plan/stops/99999999
)
check "a stop that does not exist" 404 "$code"
code=$(as manager POST /api/plan/99999999/optimize '{}')
check "a route that does not exist" 404 "$code"
code=$(as manager PUT /api/plan/99999999/order '{"stop_ids":[1]}')
check "re-ordering a route that does not exist" 404 "$code"

echo
echo "=== the rep finds out ==="
BEFORE=$($PSQL "select count(*) from notifications where user_id=$REP and kind='route'")
STOP=$(as manager GET "/api/plan?user_id=$REP&date=$DAY" >/dev/null; ev 'o.plan.stops.find(s=>s.status==="pending").stop_id')
as manager DELETE "/api/plan/stops/$STOP" >/dev/null
AFTER=$($PSQL "select count(*) from notifications where user_id=$REP and kind='route'")
yes "removing a stop tells the rep" "$([ "$AFTER" -gt "$BEFORE" ] && echo true)" "$BEFORE -> $AFTER"
# psql prints t and f, not true and false.
assert "  and the notice points at the right day" "t" \
  "$($PSQL "select link like '%$DAY%' from notifications
      where user_id=$REP and kind='route' order by id desc limit 1")"

echo
echo "=== two managers editing at once ==="
# Both ask to remove a different stop at the same moment. Both should happen,
# and the numbering must come out whole — not 1,2,4,5 because each renumbered
# from its own stale copy.
as manager GET "/api/plan?user_id=$REP&date=$DAY" >/dev/null
A=$(ev 'o.plan.stops.filter(s=>s.status==="pending")[0].stop_id')
B=$(ev 'o.plan.stops.filter(s=>s.status==="pending")[1].stop_id')
LEFT=$(ev 'o.plan.stops.length')
( as manager DELETE "/api/plan/stops/$A" >/dev/null ) &
( as manager DELETE "/api/plan/stops/$B" >/dev/null ) &
wait
GOT=$($PSQL "select count(*) from plan_stops where plan_id=$PLAN")
assert "both removals happened" "$((LEFT-2))" "$GOT"
assert "  and the numbering is still 1..n" "$(seq 1 "$GOT" | paste -sd,)" \
  "$($PSQL "select string_agg(seq::text,',' order by seq) from plan_stops where plan_id=$PLAN")"

$PSQL "delete from day_plans where user_id=$REP and plan_date='$DAY'" >/dev/null

echo
echo "──────────────────────────────"
echo "passed $PASS   failed $FAIL"
[ "$FAIL" -eq 0 ]
