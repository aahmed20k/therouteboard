#!/usr/bin/env bash
# A visit booked after the routes were built.
#
# The schedule builder keeps every appointment it can see when it runs. One
# booked afterwards landed nowhere at all: on no route, in nobody's day, on no
# list — and the first anybody heard was the practice ringing to ask where the
# rep had been. A caller doing their job well produced a commitment the app
# then dropped.
#
# Three things close it: the managers are told as soon as it is booked, the
# Assign screen offers to put it on a route that day, and anything still
# unrouted within three days is on the Stuck list.
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-appt2; mkdir -p "$J"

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

CALLER_EMAIL=caller@example.test
HAS=$($PSQL "select count(*) from users where email = '$CALLER_EMAIL'")
if [ "$HAS" = "0" ]; then
  node scripts/add-user.js "$CALLER_EMAIL" "Nora Caller" caller "$PW" >/dev/null 2>&1
fi
login caller  "$CALLER_EMAIL" "$PW"
login manager manager@example.test "$PW"
login rep     rep@example.test "$PW"

REP=$($PSQL "select id from users where email='rep@example.test'")
MGR=$($PSQL "select id from users where email='manager@example.test'")
BIZ=$(TZ=America/New_York date +%F)
TOMORROW=$(date -d "$BIZ +1 day" +%F)
SOON=$(date -d "$BIZ +6 days" +%F)

read -r A B <<<"$($PSQL "select string_agg(id::text,' ' order by id)
  from (select id from sites where active and phone is not null order by id limit 2) t")"

PLAN0=$($PSQL "select coalesce(max(id),0) from day_plans")
NOTE0=$($PSQL "select coalesce(max(id),0) from notifications")
clean() {
  $PSQL "delete from day_plans where id > $PLAN0;
         delete from calls where site_id in ($A,$B);" >/dev/null 2>&1
}
clean
trap clean EXIT

book() { as caller POST /api/calls \
  "{\"site_id\":$1,\"outcome\":\"reached\",\"appointment_at\":\"${2}T15:00:00.000Z\"}"; }

echo "=== booked for a day that is already planned ==="
# A route exists for tomorrow and this practice is not on it.
# Two statements in one psql call print the first one's tag before the id,
# so the delete goes in its own call.
$PSQL "delete from day_plans where user_id=$REP and plan_date='$TOMORROW'" >/dev/null
PID=$($PSQL "insert into day_plans (user_id, plan_date, created_by)
             values ($REP, '$TOMORROW', $MGR) returning id" | head -1)
$PSQL "insert into plan_stops (plan_id, site_id, seq, status)
       values ($PID, $B, 1, 'pending')" >/dev/null

code=$(book "$A" "$TOMORROW")
check "the caller books it" 201 "$code"
assert "the manager is told" "1" \
  "$($PSQL "select count(*) from notifications where id > $NOTE0 and user_id = $MGR
             and kind = 'appointment'")"
assert "  and the notice says it is on no route" "t" \
  "$($PSQL "select exists(select 1 from notifications where id > $NOTE0
             and kind='appointment' and title ilike '%not on any route%')")"
assert "  and names the practice and the day" "t" \
  "$($PSQL "select exists(select 1 from notifications where id > $NOTE0
             and kind='appointment'
             and title like '%' || (select name from sites where id=$A) || '%'
             and title like '%$TOMORROW%')")"
# Exactly one rep is out that day, so the answer is obvious and should be one tap.
assert "  and names the rep who is out that day" "t" \
  "$($PSQL "select exists(select 1 from notifications where id > $NOTE0
             and kind='appointment' and body like '%Sam Rep%')")"
assert "the caller is not told about their own booking" "0" \
  "$($PSQL "select count(*) from notifications n join users u on u.id=n.user_id
             where n.id > $NOTE0 and n.kind='appointment' and u.email='$CALLER_EMAIL'")"

echo
echo "=== the manager's screen offers to fix it ==="
code=$(as manager GET "/api/appointments/unrouted?days=14")
check "the list loads" 200 "$code"
assert "  with the booking on it" "true" "$(ev "o.items.some(i=>i.site_id===$A)")"
assert "  and a one-tap route to put it on" "true" \
  "$(ev "!!(o.items.find(i=>i.site_id===$A)||{}).add_to")"
assert "  naming the rep" "Sam Rep" "$(ev "(o.items.find(i=>i.site_id===$A)||{}).add_to.rep")"
PLAN=$(ev "(o.items.find(i=>i.site_id===$A)||{}).add_to.plan_id")
check "a rep cannot see the list" 403 "$(as rep GET /api/appointments/unrouted)"
check "nor a caller" 403 "$(as caller GET /api/appointments/unrouted)"

code=$(as manager POST "/api/plan/$PLAN/stops" "{\"site_id\":$A}")
check "the manager adds it to that route" 200 "$code"
code=$(as manager GET "/api/appointments/unrouted?days=14")
assert "and it drops off the list" "false" "$(ev "o.items.some(i=>i.site_id===$A)")"

echo
echo "=== one that is still nobody's, close enough to matter ==="
clean
code=$(book "$B" "$TOMORROW")
check "booked for tomorrow with no route at all" 201 "$code"
code=$(as manager GET /api/stuck)
assert "it is on the Stuck list" "true" \
  "$(ev "o.items.some(i=>i.kind==='appointment' && String(i.ref_id).length>0
         && /$TOMORROW/.test(i.why||''))")"
assert "  and says somebody has to route it" "manager" \
  "$(ev "(o.items.find(i=>i.kind==='appointment')||{}).owner")"
assert "  and opens the day it is for" "true" \
  "$(ev "/$TOMORROW/.test((o.items.find(i=>i.kind==='appointment')||{}).link||'')")"

echo
echo "=== and one far enough out that the planner will catch it ==="
clean
code=$(book "$B" "$SOON")
check "booked for next week" 201 "$code"
code=$(as manager GET /api/stuck)
assert "it is not stuck yet" "false" \
  "$(ev "o.items.some(i=>i.kind==='appointment' && /$SOON/.test(i.why||''))")"
# But the manager was still told, because that week may already be planned.
code=$(as manager GET "/api/appointments/unrouted?days=14")
assert "though it is on the manager's list" "true" "$(ev "o.items.some(i=>i.site_id===$B)")"

echo
printf '%s\n' "──────────────────────────────"
printf 'passed %d   failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
