#!/usr/bin/env bash
# Looking after a referral once it is logged.
#
# Six things that were wrong with the most important row in the app:
#
#   a practice that referred from behind a closed door stayed closed
#   a practice that starts referring was still visited every ninety days
#   two people on two screens could overwrite each other silently
#   the same fax logged twice was two referrals
#   one logged under the wrong practice could not be corrected
#   a year typed wrong was accepted and wrong everywhere afterwards
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-refcare; mkdir -p "$J"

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

login intake  intake@example.test "$PW"
login manager manager@example.test "$PW"
login rep     rep@example.test "$PW"

MGR=$($PSQL "select id from users where email='manager@example.test'")
BIZ=$(TZ=America/New_York date +%F)
YESTERDAY=$(date -d "$BIZ -1 day" +%F)
TOMORROW=$(date -d "$BIZ +1 day" +%F)
LONG_AGO=$(date -d "$BIZ -400 days" +%F)

read -r A B <<<"$($PSQL "select string_agg(id::text,' ' order by id)
  from (select id from sites where active order by id limit 2) t")"

REF0=$($PSQL "select coalesce(max(id),0) from referrals")
NOTE0=$($PSQL "select coalesce(max(id),0) from notifications")
CAD_A=$($PSQL "select cadence_days from sites where id = $A")
CAD_B=$($PSQL "select cadence_days from sites where id = $B")

clean() {
  $PSQL "delete from referrals where id > $REF0;
         update sites set active=true, do_not_call=false, lead='none', lead_at=null,
           lead_by=null, visit_policy='unknown', cadence_days=$CAD_A where id = $A;
         update sites set active=true, do_not_call=false, lead='none', lead_at=null,
           lead_by=null, visit_policy='unknown', cadence_days=$CAD_B where id = $B;" >/dev/null 2>&1
}
clean
trap clean EXIT

log() { as intake POST /api/referrals "$1"; }

echo "=== a date that cannot be right ==="
code=$(log "{\"site_id\":$A,\"received_date\":\"$TOMORROW\",\"therapy\":\"IVIG\"}")
check "tomorrow is refused" 400 "$code"
assert "  and says why" "true" "$(ev "/future/i.test(o.error)")"
code=$(log "{\"site_id\":$A,\"received_date\":\"$LONG_AGO\",\"therapy\":\"IVIG\"}")
check "over a year ago is refused" 400 "$code"
assert "  and points at the year" "true" "$(ev "/year/i.test(o.error)")"
code=$(log "{\"site_id\":$A,\"received_date\":\"$YESTERDAY\",\"therapy\":\"IVIG\"}")
check "yesterday is fine" 201 "$code"
R1=$(ev ".id")

echo
echo "=== the same fax, twice ==="
# Two machines, or two people at the desk. Almost always one referral.
code=$(log "{\"site_id\":$A,\"received_date\":\"$BIZ\",\"therapy\":\"IVIG\"}")
check "the second one is refused" 409 "$code"
assert "  and hands back the first" "$R1" "$(ev ".existing.id")"
assert "  with the date it came in" "$YESTERDAY" "$(ev ".existing.received_date")"
assert "  and who logged it" "true" "$(ev "!!o.existing.logged_by_name")"
assert "  and says it can be forced" "true" "$(ev "/duplicate_ok/.test(o.error)")"
assert "nothing was written" "1" \
  "$($PSQL "select count(*) from referrals where site_id = $A and id > $REF0")"
# A practice really can send two in a week.
code=$(log "{\"site_id\":$A,\"received_date\":\"$BIZ\",\"therapy\":\"IVIG\",\"duplicate_ok\":true}")
check "intake can say it is real" 201 "$code"
# A different line at the same practice is a different referral.
code=$(log "{\"site_id\":$A,\"received_date\":\"$BIZ\",\"therapy\":\"SCIG\"}")
check "another therapy is not a duplicate" 201 "$code"

echo
echo "=== a practice that referred from behind a closed door ==="
clean
# Retired in a tidy-up.
$PSQL "update sites set active = false where id = $A" >/dev/null
MARK=$($PSQL "select coalesce(max(id),0) from notifications")
code=$(log "{\"site_id\":$A,\"received_date\":\"$BIZ\",\"therapy\":\"IVIG\"}")
check "the referral still logs" 201 "$code"
assert "  and the practice is back in the book" "t" \
  "$($PSQL "select active from sites where id = $A")"
assert "  marked worth a visit" "lead" "$($PSQL "select lead from sites where id = $A")"
assert "  and the reply says what it woke up" "retired" "$(ev ".reactivated.was")"
assert "the manager is told" "1" \
  "$($PSQL "select count(*) from notifications where id > $MARK and user_id = $MGR
             and kind = 'woke_up'")"

# And the other way: one that told a caller not to ring.
clean
$PSQL "update sites set do_not_call = true, visit_policy = 'no_reps', lead = 'dead'
       where id = $B" >/dev/null
MARK=$($PSQL "select coalesce(max(id),0) from notifications")
code=$(log "{\"site_id\":$B,\"received_date\":\"$BIZ\",\"therapy\":\"IVIG\"}")
check "a do-not-contact practice refers" 201 "$code"
assert "  it is contactable again" "f" "$($PSQL "select do_not_call from sites where id = $B")"
assert "  and visitable again" "unknown" "$($PSQL "select visit_policy from sites where id = $B")"
assert "  and no longer written off" "lead" "$($PSQL "select lead from sites where id = $B")"
assert "  the reply says which it was" "marked do-not-contact" "$(ev ".reactivated.was")"
assert "the manager is told about that too" "1" \
  "$($PSQL "select count(*) from notifications where id > $MARK and user_id = $MGR
             and kind = 'woke_up'")"

# The same, through the path where intake types the practice in by hand and it
# matches an address already in the book.
clean
ADDR=$($PSQL "select addr from sites where id = $A")
$PSQL "update sites set active = false where id = $A" >/dev/null
CITY=$($PSQL "select coalesce(city,'Cincinnati') from sites where id = $A")
code=$(log "{\"received_date\":\"$BIZ\",\"therapy\":\"IVIG\",\"duplicate_ok\":true,
  \"new_site\":{\"name\":\"Typed In By Hand\",\"addr\":\"$ADDR\",\"city\":\"$CITY\"}}")
check "typed in, and it matches a retired practice" 201 "$code"
assert "  no second practice was made" "false" "$(ev "o.site_created === true")"
assert "  and the retired one is back" "t" "$($PSQL "select active from sites where id = $A")"

echo
echo "=== a practice that starts referring is seen more often ==="
clean
$PSQL "update sites set cadence_days = 90 where id = $A" >/dev/null
code=$(log "{\"site_id\":$A,\"received_date\":\"$BIZ\",\"therapy\":\"IVIG\"}")
R2=$(ev ".id")
code=$(as intake PATCH "/api/referrals/$R2" '{"status":"accepted"}')
check "accepted" 200 "$code"
assert "  and the cadence has not moved yet" "90" \
  "$($PSQL "select cadence_days from sites where id = $A")"
code=$(as intake PATCH "/api/referrals/$R2" '{"status":"started"}')
check "a patient is on service" 200 "$code"
assert "  now it is visited monthly" "30" \
  "$($PSQL "select cadence_days from sites where id = $A")"
assert "  and the reply says so" "30" "$(ev ".cadence_days")"
# A manager who deliberately set a tighter cadence does not want it loosened.
clean
$PSQL "update sites set cadence_days = 14 where id = $B" >/dev/null
code=$(log "{\"site_id\":$B,\"received_date\":\"$BIZ\",\"therapy\":\"IVIG\"}")
R3=$(ev ".id")
as intake PATCH "/api/referrals/$R3" '{"status":"accepted"}' >/dev/null
code=$(as intake PATCH "/api/referrals/$R3" '{"status":"started"}')
check "a tighter cadence is untouched" 200 "$code"
assert "  still every fortnight" "14" "$($PSQL "select cadence_days from sites where id = $B")"

echo
echo "=== two people on two screens ==="
clean
code=$(log "{\"site_id\":$A,\"received_date\":\"$BIZ\",\"therapy\":\"IVIG\"}")
R4=$(ev ".id")
# Intake moves it while the manager is looking at a stale list.
code=$(as intake PATCH "/api/referrals/$R4" '{"status":"accepted"}')
check "intake accepts it" 200 "$code"
# The manager's screen still says "received", which is what it sends back.
code=$(as manager PATCH "/api/referrals/$R4" \
  '{"status":"declined","status_reason":"out of area","if_status":"received"}')
check "the manager's stale move is refused" 409 "$code"
assert "  and says where it actually is" "accepted" "$(ev ".status")"
assert "  and the referral still says accepted" "accepted" \
  "$($PSQL "select status from referrals where id = $R4")"

echo
echo "=== logged under the wrong practice ==="
clean
code=$(log "{\"site_id\":$A,\"received_date\":\"$BIZ\",\"therapy\":\"IVIG\"}")
R5=$(ev ".id")
check "a rep cannot correct it" 403 "$(as rep PATCH "/api/referrals/$R5" "{\"site_id\":$B}")"
code=$(as intake PATCH "/api/referrals/$R5" "{\"site_id\":$B}")
check "intake can" 200 "$code"
assert "  and it is against the right practice now" "$B" \
  "$($PSQL "select site_id from referrals where id = $R5")"
assert "  the status is untouched" "received" "$($PSQL "select status from referrals where id = $R5")"
# The old lookback was about a different practice entirely.
assert "  and it was worked out again" "t" \
  "$($PSQL "select attributed_checked_at is not null from referrals where id = $R5")"
code=$(as intake PATCH "/api/referrals/$R5" '{"therapy":"SCIG"}')
check "the line can be corrected too" 200 "$code"
assert "  and it took" "SCIG" "$($PSQL "select therapy from referrals where id = $R5")"
code=$(as intake PATCH "/api/referrals/$R5" '{"site_id":999999}')
check "a practice that is not there is a 404" 404 "$code"

# Once a patient is on service it has been counted and reported.
as intake PATCH "/api/referrals/$R5" '{"status":"accepted"}' >/dev/null
as intake PATCH "/api/referrals/$R5" '{"status":"started"}' >/dev/null
code=$(as intake PATCH "/api/referrals/$R5" "{\"site_id\":$A}")
check "a finished referral cannot be moved" 409 "$code"
assert "  and says why" "true" "$(ev "/received|information/i.test(o.error)")"

echo
echo "=== nothing about a patient ==="
clean
code=$(log "{\"site_id\":$A,\"received_date\":\"$BIZ\",\"therapy\":\"IVIG\",
  \"note\":\"Pt DOB 03/14/1961, MRN 4482910\"}")
check "a note with a patient in it is refused" 400 "$code"
assert "  and says the rule" "true" "$(ev "/no patient details/i.test(o.error)")"
assert "nothing was logged" "0" \
  "$($PSQL "select count(*) from referrals where id > $REF0")"
code=$(log "{\"site_id\":$A,\"received_date\":\"$BIZ\",\"therapy\":\"IVIG\",
  \"note\":\"Faxed 03/14/2026, call (513) 555-0142, NPI 1245319590\"}")
check "a note about the practice is fine" 201 "$code"

echo
printf '%s\n' "──────────────────────────────"
printf 'passed %d   failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
