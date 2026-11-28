#!/usr/bin/env bash
# The call the afternoon before.
#
# A caller books a visit a fortnight out. A rep drives forty minutes to it.
# The practice has no memory of agreeing to anything, because the coordinator
# who said yes is off that day or the prescriber's clinic moved. That is a
# lost morning, and the fix costs one phone call made the day before.
#
# Three answers and no more — still on, they want a different day, nobody
# picked up — and only one of them is news: a booking that moved leaves a hole
# in somebody's route with an evening left to fill it.
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-daybefore; mkdir -p "$J"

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

CALLER=$($PSQL "select id from users where email='$CALLER_EMAIL'")
MGR=$($PSQL "select id from users where email='manager@example.test'")
REP=$($PSQL "select id from users where email='rep@example.test'")
BIZ=$(TZ=America/New_York date +%F)
TOMORROW=$(date -d "$BIZ +1 day" +%F)

read -r A B <<<"$($PSQL "select string_agg(id::text,' ' order by id)
  from (select id from sites where active and phone is not null order by id limit 2) t")"

CALL0=$($PSQL "select coalesce(max(id),0) from calls")
PLAN0=$($PSQL "select coalesce(max(id),0) from day_plans")
NOTE0=$($PSQL "select coalesce(max(id),0) from notifications")
clean() {
  $PSQL "delete from calls where id > $CALL0;
         delete from day_plans where id > $PLAN0;
         delete from settings where key = 'day_before';" >/dev/null 2>&1
}
clean
trap clean EXIT

# A booking for tomorrow, made the usual way.
book() {
  $PSQL "insert into calls (site_id, user_id, outcome, appointment_at, spoke_with)
         values ($1, $CALLER, 'reached',
           (('$TOMORROW')::date + time '$2') at time zone 'America/New_York', 'Dana')
         returning id" | head -1
}

echo "=== the list for tomorrow ==="
BK1=$(book "$A" "09:30")
BK2=$(book "$B" "14:00")
code=$(as caller GET /api/calls/confirm)
check "the caller opens it" 200 "$code"
assert "  it is tomorrow's" "$TOMORROW" "$(ev ".date")"
assert "  with both bookings" "2" "$(ev ".items.length")"
assert "  in time order" "09:30" "$(ev ".items[0].time")"
assert "  and says how many are left to ring" "2" "$(ev ".left")"
assert "  with the practice's number to hand" "true" "$(ev "!!o.items[0].phone")"
assert "  and the three answers" "3" "$(ev "Object.keys(o.outcomes).length")"
# Whether anybody is actually going is the other half of the question.
assert "  it says nobody is routed there" "false" "$(ev "o.items[0].routed")"
# Two statements in one psql call print the first one's tag before the id,
# so the delete goes in its own call.
$PSQL "delete from day_plans where user_id=$REP and plan_date='$TOMORROW'" >/dev/null
PID=$($PSQL "insert into day_plans (user_id, plan_date, created_by)
             values ($REP, '$TOMORROW', $MGR) returning id" | head -1)
$PSQL "insert into plan_stops (plan_id, site_id, seq, status)
       values ($PID, $A, 1, 'pending')" >/dev/null
code=$(as caller GET /api/calls/confirm)
assert "  and who is going once somebody is" "Sam Rep" "$(ev ".items[0].rep")"

echo
echo "=== still on ==="
code=$(as caller POST "/api/calls/confirm/$BK1" '{"confirmation":"confirmed"}')
check "the caller rings and records it" 201 "$code"
code=$(as caller GET /api/calls/confirm)
assert "  the booking shows as confirmed" "confirmed" \
  "$(ev "(o.items.find(i=>String(i.call_id)==='$BK1')||{}).confirmation")"
assert "  and who did it" "Nora Caller" \
  "$(ev "(o.items.find(i=>String(i.call_id)==='$BK1')||{}).confirmed_by")"
assert "  one left to ring" "1" "$(ev ".left")"
# It is a call like any other, so it lands in the log and the counts.
assert "  and it is in the call log" "1" \
  "$($PSQL "select count(*) from calls where confirms_call_id = $BK1
             and confirmation = 'confirmed'")"
# Confirming is the expected answer and nobody needs telling about it.
assert "nobody is notified about a confirmation" "0" \
  "$($PSQL "select count(*) from notifications where id > $NOTE0 and kind = 'appointment'
             and title like '%want to move%'")"

echo
echo "=== they want a different day ==="
MARK=$($PSQL "select coalesce(max(id),0) from notifications")
code=$(as caller POST "/api/calls/confirm/$BK2" '{"confirmation":"moved","note":"Clinic moved to Thursdays"}')
check "the caller records it" 201 "$code"
assert "the manager is told" "1" \
  "$($PSQL "select count(*) from notifications where id > $MARK and user_id = $MGR
             and kind = 'appointment' and title like '%want to move%'")"
assert "  naming the practice and the time" "t" \
  "$($PSQL "select exists(select 1 from notifications where id > $MARK
             and title like '%' || (select name from sites where id = $B) || '%'
             and title like '%14:00%')")"
assert "  and the note is kept on the call" "Clinic moved to Thursdays" \
  "$($PSQL "select note from calls where confirms_call_id = $BK2")"

echo
echo "=== nobody picked up ==="
clean
BK3=$(book "$A" "11:00")
code=$(as caller POST "/api/calls/confirm/$BK3" '{"confirmation":"no_answer"}')
check "it records as no answer" 201 "$code"
assert "  which is not the same as confirmed" "no_answer" \
  "$($PSQL "select confirmation from calls where confirms_call_id = $BK3")"
assert "  and it logs as an unanswered call" "no_answer" \
  "$($PSQL "select outcome from calls where confirms_call_id = $BK3")"
code=$(as caller POST "/api/calls/confirm/$BK3" '{"confirmation":"maybe"}')
check "an answer nobody recognises is refused" 400 "$code"
code=$(as caller POST "/api/calls/confirm/999999" '{"confirmation":"confirmed"}')
check "a booking that is not there is a 404" 404 "$code"

echo
echo "=== who can do what ==="
check "a manager can read the list" 200 "$(as manager GET /api/calls/confirm)"
check "a rep cannot" 403 "$(as rep GET /api/calls/confirm)"
check "and a manager cannot work it" 403 \
  "$(as manager POST "/api/calls/confirm/$BK3" '{"confirmation":"confirmed"}')"

echo
echo "=== the five o'clock nudge ==="
clean
BK4=$(book "$B" "10:00")
MARK=$($PSQL "select coalesce(max(id),0) from notifications")
code=$(as manager POST /api/calls/confirm-sweep '{}')
check "the nudge goes out" 200 "$code"
assert "  to the caller" "1" \
  "$($PSQL "select count(*) from notifications where id > $MARK and user_id = $CALLER
             and kind = 'confirm'")"
assert "  counting what is unconfirmed" "1" "$(ev ".bookings")"
assert "  and it opens the right screen" "t" \
  "$($PSQL "select exists(select 1 from notifications where id > $MARK and kind='confirm'
             and link like '%confirm%')")"
# Once everything is confirmed there is nothing to nudge about.
as caller POST "/api/calls/confirm/$BK4" '{"confirmation":"confirmed"}' >/dev/null
MARK=$($PSQL "select coalesce(max(id),0) from notifications")
code=$(as manager POST /api/calls/confirm-sweep '{}')
assert "nothing to ring means nobody is nudged" "0" "$(ev ".sent")"
assert "  and no notice was written" "0" \
  "$($PSQL "select count(*) from notifications where id > $MARK and kind = 'confirm'")"

echo
printf '%s\n' "──────────────────────────────"
printf 'passed %d   failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
