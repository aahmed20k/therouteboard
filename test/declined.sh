#!/usr/bin/env bash
# "Do not contact us" has to reach the routes.
#
# What went wrong: a caller logged a refusal, the app recorded it faithfully,
# and three reps kept driving there because their routes had been built the
# week before. Nothing came off any route and nobody was told. The worst
# version of that is a rep walking into an office that has already asked twice
# to be left alone.
#
# Two boundaries matter more than the feature itself:
#
#   a started day is never touched   pulling a stop out from under somebody
#                                    mid-morning is the app contradicting the
#                                    screen in their hand
#   it is reversible                 a caller mishears, and undoing it has to
#                                    put the practice back into scheduling
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-dec; mkdir -p "$J"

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
BIZ_TODAY=$(TZ=America/New_York date +%F)
NEXT_WEEK=$(date -d "$BIZ_TODAY +7 days" +%F)
LATER=$(date -d "$BIZ_TODAY +9 days" +%F)

read -r A B <<<"$($PSQL "select string_agg(id::text,' ' order by id)
  from (select id from sites where active and phone is not null order by id limit 2) t")"

PLAN0=$($PSQL "select coalesce(max(id),0) from day_plans")
NOTE0=$($PSQL "select coalesce(max(id),0) from notifications")

clean() {
  $PSQL "delete from day_plans where id > $PLAN0;
         delete from calls where site_id in ($A,$B);
         update sites set do_not_call=false, visit_policy='unknown', lead='none',
           lead_at=null, lead_by=null, lead_note=null, intel_verified_at=null,
           discovery_flagged_at=null, discovery_cleared_at=null
          where id in ($A,$B);" >/dev/null 2>&1
}
clean
trap clean EXIT

# A route for the rep next week with this practice on it.
plan_with() {
  local day=$1 site=$2 user=${3:-$REP}
  local pid
  # One plan per person per day, so clear anything another suite left on that
  # date before making this one.
  $PSQL "delete from day_plans where user_id = $user and plan_date = '$day'" >/dev/null
  pid=$($PSQL "insert into day_plans (user_id, plan_date, created_by)
               values ($user, '$day', $MGR) returning id" | head -1)
  $PSQL "insert into plan_stops (plan_id, site_id, seq, status)
         values ($pid, $site, 1, 'pending')" >/dev/null
  echo "$pid"
}
stop_state() { $PSQL "select ps.status || '|' || coalesce(ps.skip_reason,'-')
                      from plan_stops ps where ps.plan_id = $1 and ps.site_id = $2"; }

echo "=== asked not to be called ==="
P1=$(plan_with "$NEXT_WEEK" "$A")
P2=$(plan_with "$LATER" "$A")
code=$(as caller POST /api/calls "{\"site_id\":$A,\"outcome\":\"refused\"}")
check "the caller logs it" 201 "$code"
assert "  and is told what came off the routes" "2" "$(ev ".stops_cleared")"
assert "next week's stop is off the route" "skipped|practice_declined" "$(stop_state "$P1" "$A")"
assert "and so is the one after" "skipped|practice_declined" "$(stop_state "$P2" "$A")"
# A refusal is about the phone, but a practice that wants no contact wants no
# visits either, and nothing else would stop a rep driving there.
assert "the practice is marked as not seeing reps" "no_reps" \
  "$($PSQL "select visit_policy from sites where id = $A")"
assert "and not to be called" "t" "$($PSQL "select do_not_call from sites where id = $A")"

echo
echo "=== and everybody who needed telling was told ==="
assert "the rep whose day changed" "1" \
  "$($PSQL "select count(*) from notifications where id > $NOTE0 and user_id = $REP
             and kind = 'declined'")"
assert "the manager" "1" \
  "$($PSQL "select count(*) from notifications where id > $NOTE0 and user_id = $MGR
             and kind = 'declined'")"
assert "  and it names the practice" "t" \
  "$($PSQL "select exists(select 1 from notifications where id > $NOTE0 and kind='declined'
             and title like '%' || (select name from sites where id = $A) || '%')")"
assert "  and the dates" "t" \
  "$($PSQL "select exists(select 1 from notifications where id > $NOTE0 and kind='declined'
             and body like '%$NEXT_WEEK%')")"
assert "the caller is not told about their own call" "0" \
  "$($PSQL "select count(*) from notifications n join users u on u.id=n.user_id
             where n.id > $NOTE0 and n.kind='declined' and u.email='$CALLER_EMAIL'")"

echo
echo "=== a day already under way is left alone ==="
clean
P3=$(plan_with "$BIZ_TODAY" "$B")
# one stop already touched is what "started" means everywhere else in the app
$PSQL "insert into plan_stops (plan_id, site_id, seq, status)
       values ($P3, $A, 2, 'done')" >/dev/null
P4=$(plan_with "$NEXT_WEEK" "$B")
code=$(as caller POST /api/calls "{\"site_id\":$B,\"outcome\":\"refused\"}")
check "the caller logs it" 201 "$code"
assert "the day under way keeps its stop" "pending|-" "$(stop_state "$P3" "$B")"
assert "but next week's comes off" "skipped|practice_declined" "$(stop_state "$P4" "$B")"
assert "  and only one was counted" "1" "$(ev ".stops_cleared")"

echo
echo "=== they do not see reps, typed in rather than said ==="
clean
P5=$(plan_with "$NEXT_WEEK" "$A")
MARK=$($PSQL "select coalesce(max(id),0) from notifications")
code=$(as caller PATCH "/api/sites/$A/intel" '{"visit_policy":"no_reps"}')
check "the caller records it" 200 "$code"
assert "  and the stop comes off" "skipped|practice_declined" "$(stop_state "$P5" "$A")"
assert "  with the rep told" "1" \
  "$($PSQL "select count(*) from notifications where id > $MARK and user_id = $REP
             and kind = 'declined'")"

echo
echo "=== putting it back ==="
# A caller mishears, or a practice changes its mind.
check "a caller cannot reverse it" 403 "$(as caller POST "/api/sites/$A/undecline" '{}')"
check "a rep cannot either" 403 "$(as rep POST "/api/sites/$A/undecline" '{}')"
code=$(as manager POST "/api/sites/$A/undecline" '{}')
check "a manager can" 200 "$code"
assert "  it is callable again" "f" "$($PSQL "select do_not_call from sites where id = $A")"
assert "  and visitable again" "unknown" "$($PSQL "select visit_policy from sites where id = $A")"
# The point of reversing it: the practice can be scheduled again.
#
# Built for this practice's own cluster, not for whatever the builder would
# pick on its own. A route with no cluster given is one cluster's day — the
# highest-scoring one — so whether this practice landed on it depended on how
# its cluster happened to be scoring that afternoon, which has nothing to do
# with what this test is about. It passed for months and then started failing
# as the scores drifted.
CLUSTER=$($PSQL "select coalesce(cluster_id::text,'') from sites where id = $A")
code=$(as manager POST /api/plan \
  "{\"user_id\":$REP,\"stops\":20,\"date\":\"$LATER\",\"cluster\":$CLUSTER}")
check "a route builds" 201 "$code"
assert "  and the practice can be on it again" "true" \
  "$(ev "o.plan.stops.some(s=>s.id===$A) || o.already_planned.some(x=>x.id===$A)")"
code=$(as manager POST "/api/sites/999999/undecline" '{}')
check "a practice that is not there is a 404" 404 "$code"

echo
echo "=== what has not changed ==="
clean
code=$(as caller POST /api/calls "{\"site_id\":$A,\"outcome\":\"reached\"}")
check "an ordinary call still logs" 201 "$code"
assert "  and takes nothing off a route" "0" "$(ev ".stops_cleared")"
assert "  and the practice is still visitable" "unknown" \
  "$($PSQL "select visit_policy from sites where id = $A")"

echo
printf '%s\n' "──────────────────────────────"
printf 'passed %d   failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
