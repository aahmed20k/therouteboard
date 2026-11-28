#!/usr/bin/env bash
# Taking one entry out of the history.
#
# "Clear test data" wipes whole categories, which is right for a reset and
# wrong for the everyday case: one account somebody tested with, one route
# given to the wrong person.
#
# The thing this suite is really guarding is the choice of mechanism. The
# obvious implementation is a hidden_at column and "AND hidden_at IS NULL" on
# every query that reads visits, calls, referrals and routes. There are a
# hundred and forty-four of those, and the one that gets missed is the one
# that keeps counting a deleted visit in the attribution figures, silently and
# for ever. So an archived row is moved out of its table rather than flagged,
# and these tests check the consequences of that: it stops counting
# everywhere, it comes back as itself, and the things that must not be
# archived are refused.
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-hist; mkdir -p "$J"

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
v() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval('o'+process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }

login manager manager@example.test "$PW"
login rep     rep@example.test "$PW"
login caller  caller@example.test "$PW"

REP=$($PSQL "select id from users where email='rep@example.test'")
SITE=$($PSQL "select id from sites where active order by id limit 1")
BIZ=$(TZ=America/New_York date +%F)

echo "=== only a manager may touch the history ==="
code=$(as manager GET /api/history); check "a manager can read it" 200 "$code"
code=$(as rep GET /api/history);     check "a rep cannot" 403 "$code"
code=$(as caller GET /api/history);  check "nor a caller" 403 "$code"
code=$(as rep POST /api/history/archive '{"kind":"call","id":1}')
check "a rep cannot archive anything" 403 "$code"
code=$(as rep GET /api/archive); check "nor see the archive" 403 "$code"

echo
echo "=== a call, out and back ==="
CALL=$($PSQL "insert into calls (site_id, user_id, outcome, note, called_at)
  values ($SITE, $REP, 'reached', 'archive test', now()) returning id" | head -1)
BEFORE=$($PSQL "select count(*) from calls")
code=$(as manager POST /api/history/archive "{\"kind\":\"call\",\"id\":$CALL}")
check "a call can be archived" 200 "$code"
assert "  and it has left the table" "$((BEFORE-1))" "$($PSQL "select count(*) from calls")"
assert "  so nothing can still be counting it" "0" \
  "$($PSQL "select count(*) from calls where id=$CALL")"
code=$(as manager GET /api/archive)
assert "  it is in the archive" "1" "$(v '.items.filter(x=>x.kind==="call"&&x.ref_id==='"$CALL"').length')"
assert "  with who archived it" "true" \
  "$([ -n "$(v '.items.find(x=>x.ref_id==='"$CALL"').archived_by_name')" ] && echo true)"
AID=$(v '.items.find(x=>x.ref_id==='"$CALL"').id')
code=$(as manager POST "/api/archive/$AID/restore" '{}')
check "and it can be put back" 200 "$code"
assert "  under its own number, not a new one" "1" \
  "$($PSQL "select count(*) from calls where id=$CALL")"
assert "  and the archive is empty again" "0" \
  "$($PSQL "select count(*) from archived_items where ref_id=$CALL")"
# The number the next call gets must not collide with the one just restored.
NEXT=$($PSQL "insert into calls (site_id, user_id, outcome, called_at)
  values ($SITE, $REP, 'reached', now()) returning id" | head -1)
yes "a new call afterwards gets a fresh number" \
  "$([ "$NEXT" -ne "$CALL" ] && echo true)" "$CALL then $NEXT"
$PSQL "delete from calls where id in ($CALL,$NEXT)" >/dev/null

echo
echo "=== a route goes as one piece ==="
$PSQL "delete from day_plans where user_id=$REP and plan_date='$BIZ'" >/dev/null
PLAN=$($PSQL "insert into day_plans (user_id, plan_date, created_by)
  values ($REP, '$BIZ', $REP) returning id" | head -1)
$PSQL "insert into plan_stops (plan_id, site_id, seq) values ($PLAN, $SITE, 1)" >/dev/null
$PSQL "insert into plan_stops (plan_id, site_id, seq)
  select $PLAN, id, 2 from sites where active and id <> $SITE order by id limit 1" >/dev/null
STOPS=$($PSQL "select count(*) from plan_stops where plan_id=$PLAN")
code=$(as manager POST /api/history/archive "{\"kind\":\"route\",\"id\":$PLAN}")
check "a route can be archived" 200 "$code"
assert "  the day is gone" "0" "$($PSQL "select count(*) from day_plans where id=$PLAN")"
assert "  and its stops with it" "0" "$($PSQL "select count(*) from plan_stops where plan_id=$PLAN")"
code=$(as manager GET /api/archive)
AID=$(v '.items.find(x=>x.kind==="route"&&x.ref_id==='"$PLAN"').id')
code=$(as manager POST "/api/archive/$AID/restore" '{}')
check "and comes back whole" 200 "$code"
assert "  the day is back" "1" "$($PSQL "select count(*) from day_plans where id=$PLAN")"
assert "  with every stop" "$STOPS" "$($PSQL "select count(*) from plan_stops where plan_id=$PLAN")"
assert "  in the order they were in" "1,2" \
  "$($PSQL "select string_agg(seq::text,',' order by seq) from plan_stops where plan_id=$PLAN")"

echo
echo "=== what must not be taken out ==="
# A day the rep has already started is a record of what they did.
$PSQL "update plan_stops set status='done' where plan_id=$PLAN and seq=1" >/dev/null
code=$(as manager POST /api/history/archive "{\"kind\":\"route\",\"id\":$PLAN}")
check "a day the rep has started is refused" 409 "$code"
assert "  and says why" "true" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(/already worked/.test(o.error))")"
$PSQL "update plan_stops set status='pending' where plan_id=$PLAN" >/dev/null
$PSQL "delete from day_plans where id=$PLAN" >/dev/null

# A visit a referral is credited to is the only evidence the driving works.
VISIT=$($PSQL "insert into visits (site_id, user_id, outcome, checked_in_at, status)
  values ($SITE, $REP, 'coordinator', now(), 'complete') returning id" | head -1)
REF=$($PSQL "insert into referrals (site_id, received_date, therapy, status, logged_by,
  attributed_kind, attributed_visit_id)
  values ($SITE, current_date, 'ig', 'received', $REP, 'visit', $VISIT) returning id" | head -1)
code=$(as manager POST /api/history/archive "{\"kind\":\"visit\",\"id\":$VISIT}")
check "a visit a referral followed is refused" 409 "$code"
assert "  and names the practice" "true" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(/referral from/.test(o.error))")"
# Once the referral is gone, the visit is ordinary history again.
$PSQL "delete from referrals where id=$REF" >/dev/null
code=$(as manager POST /api/history/archive "{\"kind\":\"visit\",\"id\":$VISIT}")
check "once nothing points at it, it can go" 200 "$code"
code=$(as manager GET /api/archive)
AID=$(v '.items.find(x=>x.kind==="visit"&&x.ref_id==='"$VISIT"').id')

echo
echo "=== deleting for good is a second decision ==="
code=$(as manager DELETE /api/archive '{}')
check "emptying it needs the word" 400 "$code"
code=$(as manager DELETE /api/archive '{"confirm":"delete please"}')
check "  and the right word" 400 "$code"
code=$(as manager DELETE "/api/archive/$AID")
check "one entry can be deleted outright" 200 "$code"
assert "  and is then really gone" "0" \
  "$($PSQL "select count(*) from archived_items where id=$AID")"
assert "  as is the row it held" "0" "$($PSQL "select count(*) from visits where id=$VISIT")"
code=$(as manager POST "/api/archive/$AID/restore" '{}')
check "restoring it afterwards finds nothing" 404 "$code"

echo
echo "=== nonsense in ==="
code=$(as manager POST /api/history/archive '{"kind":"banana","id":1}')
check "a kind that is not a kind" 400 "$code"
code=$(as manager POST /api/history/archive '{"kind":"call"}')
check "no id at all" 400 "$code"
code=$(as manager POST /api/history/archive '{"kind":"call","id":99999999}')
check "an entry that does not exist" 404 "$code"
code=$(as manager DELETE /api/archive/99999999)
check "deleting one that does not exist" 404 "$code"

echo
echo "=== the list it is picked from ==="
code=$(as manager GET '/api/history?limit=10')
check "the recent list reads" 200 "$code"
yes "  and is capped at what was asked for" \
  "$([ "$(v '.items.length')" -le 10 ] && echo true)" "$(v '.items.length')"
yes "  every entry says what it is and when" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.items.every(x=>x.kind&&x.id&&x.label))")"
code=$(as manager GET '/api/history?kind=route&limit=5')
yes "  and it can be narrowed to one kind" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.items.every(x=>x.kind==='route'))")"

# tidy
$PSQL "delete from archived_items" >/dev/null

echo
echo "──────────────────────────────"
echo "passed $PASS   failed $FAIL"
[ "$FAIL" -eq 0 ]
