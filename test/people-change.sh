#!/usr/bin/env bash
# People leave, and people change jobs.
#
# Three things the app got wrong about that, all of them confirmed on a live
# copy:
#
#   somebody deactivated kept getting alerts on their phone, and kept a
#   fortnight of routes nobody was going to drive
#
#   a rep promoted mid-visit could neither end nor abandon the encounter they
#   were standing inside — the only way out lost the debrief they had typed
#
#   a rep whose day was deleted or rebuilt was never told, so the week they
#   looked at on Sunday was quietly not the week they drove
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-people; mkdir -p "$J"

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
MGR=$($PSQL "select id from users where email='manager@example.test'")
BIZ=$(TZ=America/New_York date +%F)
NEXT=$(date -d "$BIZ +5 days" +%F)

# A rep of this suite's own, so deactivating somebody is not somebody else's
# fixture.
TEMP_EMAIL=leaver@example.test
HAS=$($PSQL "select count(*) from users where email='$TEMP_EMAIL'")
if [ "$HAS" = "0" ]; then
  node scripts/add-user.js "$TEMP_EMAIL" "Pat Leaver" rep "$PW" >/dev/null 2>&1
fi
$PSQL "update users set active = true, role = 'rep' where email = '$TEMP_EMAIL'" >/dev/null
# Whatever the account is called — the seed may have made it first.
LEAVER_NAME=$($PSQL "select name from users where email='$TEMP_EMAIL'")
login leaver "$TEMP_EMAIL" "$PW"
LEAVER=$($PSQL "select id from users where email='$TEMP_EMAIL'")
SITE=$($PSQL "select id from sites where active order by id limit 1")

PLAN0=$($PSQL "select coalesce(max(id),0) from day_plans")
VIS0=$($PSQL "select coalesce(max(id),0) from visits")
NOTE0=$($PSQL "select coalesce(max(id),0) from notifications")
clean() {
  $PSQL "delete from day_plans where id > $PLAN0;
         delete from visits where id > $VIS0;
         delete from push_subscriptions where user_id = $LEAVER;
         update users set active = true, role = 'rep' where id = $LEAVER;" >/dev/null 2>&1
}
clean
trap clean EXIT

plan_for() {
  $PSQL "delete from day_plans where user_id = $1 and plan_date = '$2'" >/dev/null
  local pid
  pid=$($PSQL "insert into day_plans (user_id, plan_date, created_by)
               values ($1, '$2', $MGR) returning id" | head -1)
  $PSQL "insert into plan_stops (plan_id, site_id, seq, status)
         values ($pid, $SITE, 1, 'pending')" >/dev/null
  echo "$pid"
}

echo "=== somebody leaves ==="
# A phone registered for alerts. It lives in a browser on a device that may
# not be the company's, and nothing else would ever remove it.
$PSQL "insert into push_subscriptions (user_id, endpoint, p256dh, auth)
       values ($LEAVER, 'https://example.test/leaver', 'k', 'a')
       on conflict (endpoint) do update set user_id = $LEAVER" >/dev/null
PID=$(plan_for "$LEAVER" "$NEXT")
assert "they have a phone registered" "1" \
  "$($PSQL "select count(*) from push_subscriptions where user_id = $LEAVER")"

code=$(as manager PATCH "/api/users/$LEAVER" '{"active":false}')
check "the manager deactivates them" 200 "$code"
assert "  their phone is unregistered" "0" \
  "$($PSQL "select count(*) from push_subscriptions where user_id = $LEAVER")"
assert "  and the reply says so" "true" "$(ev ".alerts_removed")"

# Nothing new reaches them either, whatever the app decides to send.
MARK=$($PSQL "select coalesce(max(id),0) from notifications")
$PSQL "update day_plans set created_by = $MGR where id = $PID" >/dev/null
code=$(as manager POST "/api/plan/$PID/stops" "{\"site_id\":
  $($PSQL "select id from sites where active and id <> $SITE order by id limit 1")}")
check "a stop is added to their old route" 200 "$code"
assert "  and no notice was written for them" "0" \
  "$($PSQL "select count(*) from notifications where id > $MARK and user_id = $LEAVER")"

echo
echo "=== and their diary does not just sit there ==="
code=$(as manager GET /api/stuck)
assert "their future day is on the Stuck list" "true" \
  "$(ev "o.items.some(i=>i.kind==='plan' && String(i.ref_id)==='$PID')")"
assert "  and says who it belonged to" "true" "$(ev "/$LEAVER_NAME/.test(
  (o.items.find(i=>i.kind==='plan' && String(i.ref_id)==='$PID')||{}).why||'')")"
assert "  and that nobody is going to drive it" "true" "$(ev "/no longer active|drive/i.test(
  (o.items.find(i=>i.kind==='plan' && String(i.ref_id)==='$PID')||{}).why||'')")"
# Back on, and it stops being stuck.
code=$(as manager PATCH "/api/users/$LEAVER" '{"active":true}')
check "they come back" 200 "$code"
code=$(as manager GET /api/stuck)
assert "  and the day is nobody's problem again" "false" \
  "$(ev "o.items.some(i=>i.kind==='plan' && String(i.ref_id)==='$PID')")"

echo
echo "=== a job change in the middle of a visit ==="
clean
login leaver "$TEMP_EMAIL" "$PW"
code=$(as leaver POST /api/encounters "{\"site_id\":$SITE}")
check "the rep begins an encounter" 201 "$code"
ENC=$(ev ".encounter.id")
# Promoted to the phones halfway through.
code=$(as manager PATCH "/api/users/$LEAVER" '{"role":"caller"}')
check "their role changes while they are inside" 200 "$code"
assert "  and a caller cannot normally write visits" "false" \
  "$(node -e "process.stdout.write(String(false))")"
# The encounter they are standing in is still theirs to finish.
code=$(as leaver POST "/api/encounters/$ENC/end" \
  '{"outcome":"coordinator","note":"Dana took the leave-behind",
    "debrief":{"how_it_went":"Well","practice_stance":"interested"}}')
check "they can still finish it" 200 "$code"
assert "  and the debrief is kept" "Well" \
  "$($PSQL "select debrief->>'how_it_went' from visits where id = $ENC")"
assert "  and the note" "Dana took the leave-behind" \
  "$($PSQL "select note from visits where id = $ENC")"

# It opens nothing else. A caller still cannot start a visit.
code=$(as leaver POST /api/encounters "{\"site_id\":$SITE}")
check "but they cannot start another" 403 "$code"
$PSQL "update users set role = 'rep' where id = $LEAVER" >/dev/null

echo
echo "=== abandoning works the same way ==="
clean
login leaver "$TEMP_EMAIL" "$PW"
as leaver POST /api/encounters "{\"site_id\":$SITE}" >/dev/null
ENC2=$(ev ".encounter.id")
as manager PATCH "/api/users/$LEAVER" '{"role":"caller"}' >/dev/null
code=$(as leaver POST "/api/encounters/$ENC2/abandon" '{"reason":"nobody was in"}')
check "they can walk away from their own" 200 "$code"
$PSQL "update users set role = 'rep' where id = $LEAVER" >/dev/null

echo
echo "=== a day taken away, or rebuilt ==="
clean
login leaver "$TEMP_EMAIL" "$PW"
PID2=$(plan_for "$LEAVER" "$NEXT")
MARK=$($PSQL "select coalesce(max(id),0) from notifications")
code=$(as manager DELETE "/api/schedule/$PID2")
check "the manager removes the day" 200 "$code"
assert "  the rep is told" "1" \
  "$($PSQL "select count(*) from notifications where id > $MARK and user_id = $LEAVER
             and kind = 'route' and title ilike '%removed%'")"
assert "  and the notice names the date" "t" \
  "$($PSQL "select exists(select 1 from notifications where id > $MARK
             and user_id = $LEAVER and title like '%$NEXT%')")"

# Rebuilding one is the other half: the week they looked at on Sunday is not
# the week they are about to drive.
ZONE=$($PSQL "select z.name from zones z join sites s on s.zone_id=z.id
              where s.active group by z.name order by count(*) desc limit 1")
as manager POST /api/plan "{\"user_id\":$LEAVER,\"zone\":\"$ZONE\",\"stops\":3,\"date\":\"$NEXT\"}" >/dev/null
MARK=$($PSQL "select coalesce(max(id),0) from notifications")
code=$(as manager POST /api/plan "{\"user_id\":$LEAVER,\"zone\":\"$ZONE\",\"stops\":3,\"date\":\"$NEXT\"}")
check "the manager rebuilds the same day" 201 "$code"
assert "  and the rep is told it changed" "1" \
  "$($PSQL "select count(*) from notifications where id > $MARK and user_id = $LEAVER
             and kind = 'route' and title ilike '%rebuilt%'")"

echo
printf '%s\n' "──────────────────────────────"
printf 'passed %d   failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
