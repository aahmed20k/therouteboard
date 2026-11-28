#!/usr/bin/env bash
# Does the person work was handed to actually find out?
#
# Before this, a manager built a rep's route or gave a caller a list of
# practices and nothing said so. The rep found out by opening the app and
# noticing — which on a day they did not open it early meant not finding out
# at all, which defeats the point of a manager assigning anything.
#
# Three things under test: the notice reaches the right person, it does NOT
# reach the person who caused it, and nobody can read anyone else's.
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-notify; mkdir -p "$J"

login() { curl -s -c "$J/$1.jar" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$2\",\"password\":\"$3\"}" "$BASE/api/login" >/dev/null; }
get() { curl -s -o "$J/out" -w '%{http_code}' -b "$J/$1.jar" "$BASE$2"; }
post() { curl -s -o "$J/out" -w '%{http_code}' -b "$J/$1.jar" -X POST \
  -H 'Content-Type: application/json' -d "$3" "$BASE$2"; }
check() { if [ "$2" = "$3" ]; then printf 'ok    %-56s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-56s got %s want %s\n' "$1" "$3" "$2"; cut -c1-200 "$J/out" | head -2; FAIL=$((FAIL+1)); fi; }
assert() { if [ "$2" = "$3" ]; then printf 'ok    %-56s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-56s got "%s" want "%s"\n' "$1" "$3" "$2"; FAIL=$((FAIL+1)); fi; }
v() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval('o'+process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }
ev() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval(process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }

TODAY=$(date +%Y-%m-%d)
TOMORROW=$(date -d "+1 day" +%Y-%m-%d)
cleanup() {
  $PSQL "delete from notifications;
         delete from day_plans where plan_date in ('$TODAY', '$TOMORROW');
         update sites set assigned_to=null, assigned_by=null, assigned_at=null,
           assign_note=null, assign_due=null where assigned_to is not null;" >/dev/null 2>&1
}
cleanup
trap cleanup EXIT

login manager manager@example.test "$PW"
login rep     rep@example.test "$PW"
login caller  caller@example.test "$PW"

REP=$($PSQL "select id from users where email='rep@example.test'")
CALLER=$($PSQL "select id from users where email='caller@example.test'")
ZONE=$($PSQL "select z.name from zones z join sites s on s.zone_id=z.id
              where s.active group by z.name order by count(*) desc limit 1")

echo "=== a route built for a rep reaches that rep ==="
code=$(get rep /api/notifications); check "a rep can read their own" 200 "$code"
assert "and starts with none" "0" "$(v '.unread')"

code=$(post manager /api/plan "{\"user_id\":$REP,\"zone\":\"$ZONE\",\"stops\":5,\"date\":\"$TODAY\"}")
check "the manager builds them a route" 201 "$code"

code=$(get rep /api/notifications); check "the rep checks" 200 "$code"
assert "and has one waiting" "1" "$(v '.unread')"
assert "that says what it is" "true" "$(ev "/route/i.test(o.items[0].title)")"
assert "which day" "true" "$(ev "o.items[0].title.includes('$TODAY')")"
assert "how many stops" "true" "$(ev "/5 stops/.test(o.items[0].body)")"
assert "and who did it" "Dana Manager" "$(v '.items[0].actor_name')"
assert "with somewhere to go" "/route?date=$TODAY" "$(v '.items[0].link')"

echo
echo "=== the person who did it is not told about their own doing ==="
# A manager who just built a route does not need telling they built it, and a
# rep who builds their own route needs it even less. This is the rule that
# keeps the bell meaning something.
code=$(get manager /api/notifications); check "the manager checks" 200 "$code"
assert "and has nothing" "0" "$(v '.unread')"

# A different day, because a rep may not rebuild a day their manager set up —
# that is a deliberate 409 and a separate rule from this one.
code=$(post rep /api/plan "{\"zone\":\"$ZONE\",\"stops\":3,\"date\":\"$TOMORROW\"}")
check "a rep builds their own route for another day" 201 "$code"
code=$(get rep /api/notifications)
assert "and is not told about it" "1" "$(v '.unread')"

echo
echo "=== practices handed to a caller reach that caller ==="
SITES=$($PSQL "select string_agg(id::text, ',') from (select id from sites
               where active and phone is not null order by id limit 3) x")
code=$(post manager /api/calls/assign \
  "{\"site_ids\":[$SITES],\"user_id\":$CALLER,\"note\":\"Before Thursday please\",\"due\":\"$TODAY\"}")
check "the manager assigns three" 200 "$code"
assert "all three landed" "3" "$(v '.assigned')"

code=$(get caller /api/notifications); check "the caller checks" 200 "$code"
assert "and has one" "1" "$(v '.unread')"
assert "naming the number" "true" "$(ev "/3 practices/.test(o.items[0].title)")"
assert "carrying the note" "true" "$(ev "/Before Thursday/.test(o.items[0].body)")"
assert "and the due date" "true" "$(ev "o.items[0].body.includes('$TODAY')")"
assert "pointing at the queue" "/calls" "$(v '.items[0].link')"

echo
echo "=== taking work back is not an announcement ==="
# Nothing has been added to their day, so there is nothing to tell them.
code=$(post manager /api/calls/assign "{\"site_ids\":[$SITES],\"user_id\":null}")
check "the manager takes them back" 200 "$code"
code=$(get caller /api/notifications)
assert "the caller is not told again" "1" "$(v '.unread')"

echo
echo "=== a stop added mid-route is the one that matters most ==="
PLAN=$($PSQL "select id from day_plans where user_id = $REP and plan_date = '$TODAY'")
SPARE=$($PSQL "select s.id from sites s where s.active
               and not exists (select 1 from plan_stops ps
                               where ps.plan_id = $PLAN and ps.site_id = s.id)
               order by s.id limit 1")
code=$(post manager "/api/plan/$PLAN/stops" "{\"site_id\":$SPARE}")
check "the manager adds a stop" 200 "$code"
code=$(get rep /api/notifications)
assert "the rep is told" "2" "$(v '.unread')"
assert "that something was added" "true" "$(ev "/added to your route/i.test(o.items[0].title)")"

echo
echo "=== reading them is reading your own ==="
code=$(post rep /api/notifications/read '{}'); check "a rep marks theirs read" 200 "$code"
assert "and the count clears" "0" "$(v '.unread')"
code=$(get caller /api/notifications)
assert "the caller's is untouched" "1" "$(v '.unread')"

# An id from somebody else's list must do nothing rather than quietly work.
CID=$($PSQL "select id from notifications where user_id = $CALLER limit 1")
code=$(post rep /api/notifications/read "{\"ids\":[$CID]}")
check "a rep tries to read the caller's" 200 "$code"
assert "and marks nothing" "0" "$(v '.marked')"
code=$(get caller /api/notifications)
assert "the caller's is still unread" "1" "$(v '.unread')"

code=$(curl -s -o "$J/out" -w '%{http_code}' "$BASE/api/notifications")
check "a stranger gets nowhere" 401 "$code"

echo
printf '%s\n' "──────────────────────────────"
printf 'passed %d   failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
