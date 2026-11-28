#!/usr/bin/env bash
# Why a stop was skipped.
#
# A rep taps Skip and the stop goes grey. That was the whole of it: the app
# recorded that somebody did not go in, and nothing about why. Which meant the
# three reasons that need completely different answers all looked identical in
# the data —
#
#   the office was shut          a scheduling problem; go at a different hour
#   there was nowhere to park    a route problem; it needs longer, or a plan
#   they asked the rep to leave  a relationship problem, and nobody finds out
#
# — and the last one is the one you would want to know about within a day.
#
# No rescheduling comes out of this, deliberately. The cadence already brings
# a practice back around, and a skip that silently moved a stop to next week
# would be the app making a decision nobody asked it to make. The pattern gets
# noticed on the Stuck list instead.
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-skip; mkdir -p "$J"

login() { curl -s -c "$J/$1.jar" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$2\",\"password\":\"$3\"}" "$BASE/api/login" >/dev/null; }
get() { curl -s -o "$J/out" -w '%{http_code}' -b "$J/$1.jar" "$BASE$2"; }
post() { curl -s -o "$J/out" -w '%{http_code}' -b "$J/$1.jar" -X POST \
  -H 'Content-Type: application/json' -d "$3" "$BASE$2"; }
patch_() { curl -s -o "$J/out" -w '%{http_code}' -b "$J/$1.jar" -X PATCH \
  -H 'Content-Type: application/json' -d "$3" "$BASE$2"; }
check() { if [ "$2" = "$3" ]; then printf 'ok    %-58s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-58s got %s want %s\n' "$1" "$3" "$2"; cut -c1-180 "$J/out" | head -2; FAIL=$((FAIL+1)); fi; }
assert() { if [ "$2" = "$3" ]; then printf 'ok    %-58s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-58s got "%s" want "%s"\n' "$1" "$3" "$2"; FAIL=$((FAIL+1)); fi; }
ev() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval(process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }

login manager manager@example.test "$PW"
login rep     rep@example.test "$PW"
login caller  caller@example.test "$PW"

REP=$($PSQL "select id from users where email='rep@example.test'")
ZONE=$($PSQL "select z.name from zones z join sites s on s.zone_id=z.id
              where s.active group by z.name order by count(*) desc limit 1")
DAY=2027-02-15

PLAN0=$($PSQL "select coalesce(max(id), 0) from day_plans")
wipe() { $PSQL "delete from day_plans where id > $PLAN0;" >/dev/null 2>&1; }
wipe
trap wipe EXIT

# A fresh route, and the first stop on it.
fresh() {
  $PSQL "delete from day_plans where id > $PLAN0" >/dev/null
  post manager /api/plan "{\"user_id\":$REP,\"zone\":\"$ZONE\",\"stops\":4,\"date\":\"$DAY\"}" >/dev/null
  $PSQL "select ps.id from plan_stops ps join day_plans p on p.id = ps.plan_id
          where p.id > $PLAN0 order by ps.seq limit 1"
}
state() { $PSQL "select status || '|' || coalesce(skip_reason,'-') || '|' || coalesce(skip_note,'-')
                 from plan_stops where id = $1"; }

echo "=== a skip has to say why ==="
STOP=$(fresh)
code=$(patch_ rep "/api/plan/stops/$STOP" '{"status":"skipped"}')
check "skipping with no reason at all" 400 "$code"
assert "  and it says a reason is needed" "true" "$(ev "/why|reason/i.test(o.error)")"
assert "  and the stop did not move" "pending|-|-" "$(state "$STOP")"

code=$(patch_ rep "/api/plan/stops/$STOP" '{"status":"skipped","skip_reason":"raining"}')
check "a reason nobody recognises" 400 "$code"
assert "  and it lists the real ones" "true" "$(ev "/closed/.test(o.error)")"
assert "  and the stop still did not move" "pending|-|-" "$(state "$STOP")"

echo
echo "=== every reason a rep can give ==="
for r in closed ran_out_of_time no_parking unsafe told_to_leave; do
  STOP=$(fresh)
  code=$(patch_ rep "/api/plan/stops/$STOP" "{\"status\":\"skipped\",\"skip_reason\":\"$r\"}")
  check "skipped: $r" 200 "$code"
  assert "  and the reason is kept" "skipped|$r|-" "$(state "$STOP")"
done

echo
echo "=== \"something else\" has to say what ==="
# A reason of "other" with nothing after it is the same as no reason at all.
STOP=$(fresh)
code=$(patch_ rep "/api/plan/stops/$STOP" '{"status":"skipped","skip_reason":"other"}')
check "other with no note" 400 "$code"
assert "  and it asks for one" "true" "$(ev "/note|what happened|few words/i.test(o.error)")"
code=$(patch_ rep "/api/plan/stops/$STOP" '{"status":"skipped","skip_reason":"other","skip_note":"   "}')
check "a note of only spaces is no note" 400 "$code"
assert "  and the stop is untouched" "pending|-|-" "$(state "$STOP")"
code=$(patch_ rep "/api/plan/stops/$STOP" \
  '{"status":"skipped","skip_reason":"other","skip_note":"Road closed for a water main"}')
check "other with a note" 200 "$code"
assert "  and both are kept" "skipped|other|Road closed for a water main" "$(state "$STOP")"

echo
echo "=== un-skipping clears it ==="
# A stop that is pending again must not carry last week's excuse: the reason
# belongs to the skip, not to the stop.
code=$(patch_ rep "/api/plan/stops/$STOP" '{"status":"pending"}')
check "the rep puts it back" 200 "$code"
assert "  and the reason is gone" "pending|-|-" "$(state "$STOP")"

STOP=$(fresh)
patch_ rep "/api/plan/stops/$STOP" '{"status":"skipped","skip_reason":"closed"}' >/dev/null
code=$(patch_ rep "/api/plan/stops/$STOP" '{"status":"done"}')
check "and so does going after all" 200 "$code"
assert "  no reason left on a finished stop" "done|-|-" "$(state "$STOP")"

echo
echo "=== nothing is rescheduled ==="
# Deliberate: the cadence already brings a practice back, and a skip that
# quietly moved a stop to next week would be the app deciding something
# nobody asked it to.
STOP=$(fresh)
SITE=$($PSQL "select site_id from plan_stops where id = $STOP")
BEFORE_DUE=$($PSQL "select coalesce(next_visit_due::text,'-') from sites where id = $SITE")
BEFORE_PLANS=$($PSQL "select count(*) from day_plans")
BEFORE_STOPS=$($PSQL "select count(*) from plan_stops")
patch_ rep "/api/plan/stops/$STOP" '{"status":"skipped","skip_reason":"no_parking"}' >/dev/null
assert "the practice is not given a new due date" "$BEFORE_DUE" \
  "$($PSQL "select coalesce(next_visit_due::text,'-') from sites where id = $SITE")"
assert "no new day was created" "$BEFORE_PLANS" "$($PSQL "select count(*) from day_plans")"
assert "and no stop was added anywhere" "$BEFORE_STOPS" "$($PSQL "select count(*) from plan_stops")"
assert "the practice is not marked as refusing reps" "unknown" \
  "$($PSQL "select visit_policy from sites where id = $SITE")"

echo
echo "=== the reason reaches the screens that need it ==="
code=$(get rep "/api/plan?date=$DAY")
check "the rep's own route loads" 200 "$code"
assert "and the stop carries its reason" "no_parking" \
  "$(ev "(o.plan.stops.find(s=>s.stop_id===$STOP)||{}).skip_reason")"
code=$(get manager "/api/plan?date=$DAY&user_id=$REP")
check "a manager reading the same day" 200 "$code"
assert "sees why it was skipped" "no_parking" \
  "$(ev "(o.plan.stops.find(s=>s.stop_id===$STOP)||{}).skip_reason")"
# The words, not the code, so a screen never has to invent its own labels.
code=$(get rep /api/skip-reasons)
check "the reasons are served to the screens" 200 "$code"
assert "all six of them" "6" "$(ev "Object.keys(o).length")"
assert "each with words a person would use" "true" "$(ev "/closed/i.test(o.closed)")"

echo
echo "=== who may skip a stop ==="
STOP=$(fresh)
code=$(patch_ manager "/api/plan/stops/$STOP" '{"status":"skipped","skip_reason":"closed"}')
check "a manager can skip a rep's stop" 200 "$code"
code=$(patch_ caller "/api/plan/stops/$STOP" '{"status":"pending"}')
check "a caller cannot touch it" 403 "$code"
assert "  and it stayed skipped" "skipped|closed|-" "$(state "$STOP")"
code=$(curl -s -o "$J/out" -w '%{http_code}' -X PATCH -H 'Content-Type: application/json' \
  -d '{"status":"pending"}' "$BASE/api/plan/stops/$STOP")
check "nor a stranger" 401 "$code"

echo
echo "=== what has not changed ==="
# Everything that worked before this gap still has to.
STOP=$(fresh)
code=$(patch_ rep "/api/plan/stops/$STOP" '{"status":"done"}')
check "marking a stop done still works" 200 "$code"
code=$(patch_ rep "/api/plan/stops/$STOP" '{"status":"nonsense"}')
check "and a nonsense status is still refused" 400 "$code"
code=$(patch_ rep "/api/plan/stops/999999" '{"status":"done"}')
check "a stop that is not there is still a 404" 404 "$code"

echo
printf '%s\n' "──────────────────────────────"
printf 'passed %d   failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
