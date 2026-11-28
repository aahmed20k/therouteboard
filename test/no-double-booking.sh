#!/usr/bin/env bash
# The same practice must not be given to two routes.
#
# What went wrong: three schedule runs over the same zone picked the same six
# practices. Sam's Tuesday, Sam's Thursday and Rita's Tuesday were built from
# the same question — who is past their cadence — and the answer only counted
# visits that had already happened. Nothing anybody had *planned* counted for
# anything, so the highest-scoring practices came out top every single time.
# Three reps at the same office in a week, and the rest of the territory never
# seen.
#
# The rule, in one sentence: a stop somebody has already planned counts as a
# visit on the day it is planned for, so the practice is unavailable until
# that date plus its cadence. The exception is a day this run is replacing —
# its stops are about to be deleted, so those practices are free again, and
# without that exception rebuilding a day could never re-pick what it had.
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-dbl; mkdir -p "$J"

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
ev() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const expr=process.argv[1].startsWith('.') ? 'o'+process.argv[1] : process.argv[1];
const r=(()=>{try{return eval(expr)}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }

login manager manager@example.test "$PW"
login rep     rep@example.test "$PW"

REP=$($PSQL "select id from users where email='rep@example.test'")
MGR=$($PSQL "select id from users where email='manager@example.test'")
BIZ_TODAY=$(TZ=America/New_York date +%F)
TUE=$(date -d "$BIZ_TODAY +7 days" +%F)
THU=$(date -d "$BIZ_TODAY +9 days" +%F)
ZONE=$($PSQL "select z.name from zones z join sites s on s.zone_id=z.id
              where s.active group by z.name order by count(*) desc limit 1")

PLAN0=$($PSQL "select coalesce(max(id),0) from day_plans")
wipe() { $PSQL "delete from day_plans where id > $PLAN0" >/dev/null 2>&1; }
wipe
trap wipe EXIT

# The stops on one day, as a sorted list of site ids.
stops_on() { $PSQL "select string_agg(ps.site_id::text, ',' order by ps.site_id)
                    from plan_stops ps join day_plans p on p.id = ps.plan_id
                    where p.user_id = $1 and p.plan_date = '$2'"; }
overlap() { node -e "
const a=new Set(process.argv[1].split(',').filter(Boolean));
const b=process.argv[2].split(',').filter(Boolean);
console.log(b.filter(x=>a.has(x)).length)" "$1" "$2"; }

echo "=== two days for the same rep ==="
code=$(as manager POST /api/plan "{\"user_id\":$REP,\"zone\":\"$ZONE\",\"stops\":6,\"date\":\"$TUE\"}")
check "Tuesday builds" 201 "$code"
TUE_SITES=$(stops_on "$REP" "$TUE")
assert "  and has stops on it" "true" "$(node -e "process.stdout.write(String('$TUE_SITES'.length>0))")"

code=$(as manager POST /api/plan "{\"user_id\":$REP,\"zone\":\"$ZONE\",\"stops\":6,\"date\":\"$THU\"}")
check "Thursday builds" 201 "$code"
THU_SITES=$(stops_on "$REP" "$THU")
assert "Thursday repeats nothing from Tuesday" "0" "$(overlap "$TUE_SITES" "$THU_SITES")"
assert "  and it is not empty" "true" "$(node -e "process.stdout.write(String('$THU_SITES'.length>0))")"
assert "the build says what was already spoken for" "true" "$(ev "o.already_planned.length > 0")"
# Somewhere in the list, not necessarily first: other routes exist in a real
# database and this suite does not own them.
assert "  naming the day it is on" "true" \
  "$(ev "o.already_planned.some(x => x.date === '$TUE')")"
assert "  and who has it" "true" "$(ev "!!o.already_planned[0].rep")"

echo
echo "=== two reps on the same day ==="
# A second rep. Manager's own account runs routes, which is the quickest
# honest stand-in for one.
code=$(as manager POST /api/plan "{\"user_id\":$MGR,\"zone\":\"$ZONE\",\"stops\":6,\"date\":\"$TUE\"}")
check "the other rep's Tuesday builds" 201 "$code"
OTHER=$(stops_on "$MGR" "$TUE")
assert "it repeats nothing from the first rep's Tuesday" "0" "$(overlap "$TUE_SITES" "$OTHER")"
assert "and nothing from their Thursday either" "0" "$(overlap "$THU_SITES" "$OTHER")"

echo
echo "=== rebuilding a day frees its own practices ==="
# Without this exception, replacing a day could never re-pick what that day
# already had, and every rebuild would walk the route further down the list.
BEFORE=$(stops_on "$REP" "$TUE")
code=$(as manager POST /api/plan "{\"user_id\":$REP,\"zone\":\"$ZONE\",\"stops\":6,\"date\":\"$TUE\"}")
check "Tuesday rebuilds" 201 "$code"
AFTER=$(stops_on "$REP" "$TUE")
assert "  and gets the same practices back" "$BEFORE" "$AFTER"

echo
echo "=== a skipped stop does not hold a practice hostage ==="
# A stop that was skipped did not happen, so the practice still needs seeing.
wipe
code=$(as manager POST /api/plan "{\"user_id\":$REP,\"zone\":\"$ZONE\",\"stops\":4,\"date\":\"$TUE\"}")
SITE=$($PSQL "select ps.site_id from plan_stops ps join day_plans p on p.id=ps.plan_id
              where p.user_id=$REP and p.plan_date='$TUE' order by ps.seq limit 1")
$PSQL "update plan_stops set status='skipped', skip_reason='closed'
        where site_id=$SITE and plan_id in (select id from day_plans
          where user_id=$REP and plan_date='$TUE')" >/dev/null
code=$(as manager POST /api/plan "{\"user_id\":$MGR,\"zone\":\"$ZONE\",\"stops\":8,\"date\":\"$THU\"}")
check "another route builds" 201 "$code"
assert "the skipped practice is available again" "1" \
  "$($PSQL "select count(*) from plan_stops ps join day_plans p on p.id=ps.plan_id
             where p.user_id=$MGR and p.plan_date='$THU' and ps.site_id=$SITE")"

echo
echo "=== the month-long planner does the same ==="
wipe
NEXT_MON=$(date -d "$BIZ_TODAY +$(( (8 - $(date -d "$BIZ_TODAY" +%u)) % 7 + 1 )) days" +%F)
code=$(as manager POST /api/schedule/commit \
  "{\"user_id\":$REP,\"start\":\"$NEXT_MON\",\"weeks\":1,\"days\":[\"tue\"],\"stops_per_day\":6,\"zones\":[\"$ZONE\"]}")
check "a week is scheduled for one rep" 201 "$code"
code=$(as manager POST /api/schedule/preview \
  "{\"user_id\":$MGR,\"start\":\"$NEXT_MON\",\"weeks\":1,\"days\":[\"tue\"],\"stops_per_day\":6,\"zones\":[\"$ZONE\"]}")
check "and previewed for another" 200 "$code"
assert "  the preview says what is already spoken for" "true" \
  "$(ev "o.already_planned_total > 0")"
assert "  with the rep and the date on each" "true" \
  "$(ev "o.already_planned.every(x => !!x.rep && !!x.date)")"
PLANNED=$($PSQL "select string_agg(distinct ps.site_id::text, ',' order by ps.site_id::text)
                 from plan_stops ps join day_plans p on p.id = ps.plan_id
                 where p.user_id = $REP")
PREVIEWED=$(ev "o.weeks.flatMap(w=>w.days||w).flatMap(d=>d.stops||[]).map(s=>s.id).sort().join(',')")
assert "  and the preview picks none of them" "0" "$(overlap "$PLANNED" "$PREVIEWED")"

echo
printf '%s\n' "──────────────────────────────"
printf 'passed %d   failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
