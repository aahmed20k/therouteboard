#!/usr/bin/env bash
# A referral has to be able to move after it is logged.
#
# Until now its status was set once, at the moment somebody typed it in, and
# never again — so a referral could never visibly reach "patient on service"
# or "declined". Intake knew; the app did not, which meant the one number the
# whole program is judged by stopped at "received".
#
# What is pinned here is the shape of the moves rather than the fact that a
# column can be written. A status that can go anywhere is not a status, it is
# a free-text field with extra steps: "started" has to be the end of a path
# that went through "accepted", or the word stops meaning anything. And the
# two states that end a referral badly — declined and lost — have to say why,
# because "lost" with no reason is a row nobody can learn from.
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-refstatus; mkdir -p "$J"

login() { curl -s -c "$J/$1.jar" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$2\",\"password\":\"$3\"}" "$BASE/api/login" >/dev/null; }
post() { curl -s -o "$J/out" -w '%{http_code}' -b "$J/$1.jar" -X POST \
  -H 'Content-Type: application/json' -d "$3" "$BASE$2"; }
patch_() { curl -s -o "$J/out" -w '%{http_code}' -b "$J/$1.jar" -X PATCH \
  -H 'Content-Type: application/json' -d "$3" "$BASE$2"; }
get() { curl -s -o "$J/out" -w '%{http_code}' -b "$J/$1.jar" "$BASE$2"; }
check() { if [ "$2" = "$3" ]; then printf 'ok    %-58s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-58s got %s want %s\n' "$1" "$3" "$2"; cut -c1-180 "$J/out" | head -2; FAIL=$((FAIL+1)); fi; }
assert() { if [ "$2" = "$3" ]; then printf 'ok    %-58s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-58s got "%s" want "%s"\n' "$1" "$3" "$2"; FAIL=$((FAIL+1)); fi; }
ev() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval(process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }

login manager manager@example.test "$PW"
login intake  intake@example.test "$PW"
login rep     rep@example.test "$PW"
login caller  caller@example.test "$PW"

REP=$($PSQL "select id from users where email='rep@example.test'")
SITE=$($PSQL "select id from sites where active and lat is not null order by id limit 1")
PROV=$($PSQL "select id from providers where site_id=$SITE limit 1")
TODAY=$(date +%Y-%m-%d)
SOON=$(date -d "+7 days" +%Y-%m-%d)

# High-water marks, taken before anything is written.
#
# This suite shares a site with the fixture, which already holds referrals and
# visits that other suites count. Deleting everything for that site at the end
# took the fixture's rows with it, and the symptom was three conditional checks
# in test/encounter.sh quietly not running on the NEXT full pass — not failing,
# just absent, which is the kind of thing nobody notices for a month.
#
# So: only ever remove rows this file created.
REF0=$($PSQL "select coalesce(max(id), 0) from referrals")
VIS0=$($PSQL "select coalesce(max(id), 0) from visits")
NOTE0=$($PSQL "select coalesce(max(id), 0) from notifications")

wipe() { $PSQL "delete from referrals where id > $REF0;
                delete from visits where id > $VIS0;
                delete from notifications where id > $NOTE0;" >/dev/null 2>&1; }
wipe
trap wipe EXIT

# One visit behind the whole suite, so the attribution has somebody to notify.
# Created once rather than per referral: each seed() would otherwise leave
# another visit on a site other suites count.
$PSQL "insert into visits (site_id, user_id, checked_in_at, status, outcome)
       values ($SITE, $REP, now() - interval '5 days', 'complete', 'coordinator')" >/dev/null

# A referral in a known state.
seed() {
  $PSQL "delete from referrals where id > $REF0" >/dev/null
  post intake /api/referrals \
    "{\"provider_id\":$PROV,\"site_id\":$SITE,\"received_date\":\"$TODAY\",\"therapy\":\"IVIG\"}" >/dev/null
  $PSQL "select id from referrals where id > $REF0 order by id desc limit 1"
}
status_of() { $PSQL "select status from referrals where id=$1"; }

# Walk a referral to a starting state through moves that are allowed.
to_state() {   # $1 = referral id, $2 = target
  case "$2" in
    received) : ;;
    missing_info) patch_ intake "/api/referrals/$1" "{\"status\":\"missing_info\",\"chase_by\":\"$SOON\"}" >/dev/null ;;
    accepted) patch_ intake "/api/referrals/$1" '{"status":"accepted"}' >/dev/null ;;
    started) patch_ intake "/api/referrals/$1" '{"status":"accepted"}' >/dev/null
             patch_ intake "/api/referrals/$1" '{"status":"started"}' >/dev/null ;;
    declined) patch_ intake "/api/referrals/$1" '{"status":"declined","status_reason":"no coverage"}' >/dev/null ;;
    lost) patch_ intake "/api/referrals/$1" '{"status":"lost","status_reason":"went elsewhere"}' >/dev/null ;;
  esac
}

echo "=== the moves a referral is allowed to make ==="
# received is where every referral starts.
for target in accepted missing_info declined lost; do
  ID=$(seed)
  case "$target" in
    missing_info) body="{\"status\":\"missing_info\",\"chase_by\":\"$SOON\"}" ;;
    declined|lost) body="{\"status\":\"$target\",\"status_reason\":\"a reason\"}" ;;
    *) body="{\"status\":\"$target\"}" ;;
  esac
  code=$(patch_ intake "/api/referrals/$ID" "$body")
  check "received -> $target" 200 "$code"
  assert "  and it stuck" "$target" "$(status_of "$ID")"
done

# missing_info is the one state a referral can come back out of.
for target in received accepted declined lost; do
  ID=$(seed); to_state "$ID" missing_info
  case "$target" in
    declined|lost) body="{\"status\":\"$target\",\"status_reason\":\"a reason\"}" ;;
    *) body="{\"status\":\"$target\"}" ;;
  esac
  code=$(patch_ intake "/api/referrals/$ID" "$body")
  check "missing_info -> $target" 200 "$code"
  assert "  and it stuck" "$target" "$(status_of "$ID")"
done

for target in started declined lost; do
  ID=$(seed); to_state "$ID" accepted
  case "$target" in
    declined|lost) body="{\"status\":\"$target\",\"status_reason\":\"a reason\"}" ;;
    *) body="{\"status\":\"$target\"}" ;;
  esac
  code=$(patch_ intake "/api/referrals/$ID" "$body")
  check "accepted -> $target" 200 "$code"
  assert "  and it stuck" "$target" "$(status_of "$ID")"
done

echo
echo "=== and the ones it is not ==="
# A status that can go anywhere is not a status. These are the moves that
# would let "started" mean a referral nobody ever accepted.
refuse() {   # from, to, body
  ID=$(seed); to_state "$ID" "$1"
  before=$(status_of "$ID")
  code=$(patch_ intake "/api/referrals/$ID" "$3")
  check "$1 -> $2 is refused" 400 "$code"
  assert "  and nothing moved" "$before" "$(status_of "$ID")"
}
refuse received started '{"status":"started"}'
refuse accepted received '{"status":"received"}'
refuse accepted missing_info "{\"status\":\"missing_info\",\"chase_by\":\"$SOON\"}"
refuse missing_info started '{"status":"started"}'
# The three states that end it. Nothing follows them.
refuse started accepted '{"status":"accepted"}'
refuse declined accepted '{"status":"accepted"}'
refuse lost received '{"status":"received"}'
# A status the app has never heard of.
ID=$(seed)
code=$(patch_ intake "/api/referrals/$ID" '{"status":"on_fire"}')
check "a status that does not exist is refused" 400 "$code"
assert "  and nothing moved" "received" "$(status_of "$ID")"

echo
echo "=== an ending has to say why ==="
# "lost" with no reason is a row nobody can learn anything from.
ID=$(seed)
code=$(patch_ intake "/api/referrals/$ID" '{"status":"declined"}')
check "declined with no reason" 400 "$code"
assert "  and it says which field" "true" "$(ev "/reason/i.test(o.error)")"
code=$(patch_ intake "/api/referrals/$ID" '{"status":"lost"}')
check "lost with no reason" 400 "$code"
code=$(patch_ intake "/api/referrals/$ID" '{"status":"lost","status_reason":"   "}')
check "a reason of only spaces is no reason" 400 "$code"
assert "  and it is still where it was" "received" "$(status_of "$ID")"

# missing_info without a date is a referral that waits for ever.
code=$(patch_ intake "/api/referrals/$ID" '{"status":"missing_info"}')
check "missing_info with no chase-by date" 400 "$code"
assert "  and it says which field" "true" "$(ev "/chase/i.test(o.error)")"
code=$(patch_ intake "/api/referrals/$ID" '{"status":"missing_info","chase_by":"soon"}')
check "a chase-by that is not a date" 400 "$code"

echo
echo "=== what a move records ==="
ID=$(seed)
code=$(patch_ intake "/api/referrals/$ID" "{\"status\":\"missing_info\",\"chase_by\":\"$SOON\"}")
check "it moves" 200 "$code"
assert "the chase-by date is kept" "$SOON" "$($PSQL "select chase_by from referrals where id=$ID")"
assert "and when it changed" "t" "$($PSQL "select status_changed_at is not null from referrals where id=$ID")"
assert "and who changed it" "t" \
  "$($PSQL "select status_changed_by = (select id from users where email='intake@example.test') from referrals where id=$ID")"
code=$(patch_ intake "/api/referrals/$ID" '{"status":"declined","status_reason":"benefit check failed"}')
assert "a reason is kept too" "benefit check failed" "$($PSQL "select status_reason from referrals where id=$ID")"

echo
echo "=== the status given when it is first logged ==="
# The POST used to pass any string straight through to the database, where a
# constraint turned it into a 500 with no useful words in it.
code=$(post intake /api/referrals \
  "{\"provider_id\":$PROV,\"site_id\":$SITE,\"received_date\":\"$TODAY\",\"status\":\"on_fire\"}")
check "a status nobody recognises is refused" 400 "$code"
assert "  and it lists the real ones" "true" "$(ev "/received/.test(o.error)")"
code=$(post intake /api/referrals \
  "{\"provider_id\":$PROV,\"site_id\":$SITE,\"received_date\":\"$TODAY\",\"status\":\"accepted\"}")
check "a real one is accepted" 201 "$code"
$PSQL "delete from referrals where id > $REF0" >/dev/null

echo
echo "=== the person whose visit came before it finds out ==="
# A rep spends a morning driving. When one of those practices actually refers,
# and that referral turns into a patient, they should hear about it. The
# message names the practice: see the note in src/attribution.js about why a
# count per person is the one thing this must never become.
$PSQL "delete from notifications where id > $NOTE0" >/dev/null
ID=$(seed); to_state "$ID" accepted
$PSQL "delete from notifications where id > $NOTE0" >/dev/null
code=$(patch_ intake "/api/referrals/$ID" '{"status":"started"}')
check "a referral reaches a patient on service" 200 "$code"
assert "the rep behind it is told" "1" \
  "$($PSQL "select count(*) from notifications where user_id = $REP and id > $NOTE0")"
assert "and it names the practice" "t" \
  "$($PSQL "select body like '%' || (select name from sites where id=$SITE) || '%'
             or title like '%' || (select name from sites where id=$SITE) || '%'
            from notifications where user_id = $REP and id > $NOTE0
            order by id desc limit 1")"
# The rule the Anti-Kickback note exists for.
assert "and never a count of their referrals" "f" \
  "$($PSQL "select coalesce(bool_or(title ~ '[0-9]+ referral' or body ~ '[0-9]+ referral'), false)
            from notifications where user_id = $REP and id > $NOTE0")"

$PSQL "delete from notifications where id > $NOTE0" >/dev/null
ID=$(seed)
code=$(patch_ intake "/api/referrals/$ID" '{"status":"declined","status_reason":"no coverage"}')
assert "a declined referral is told too" "1" \
  "$($PSQL "select count(*) from notifications where user_id = $REP and id > $NOTE0")"

# Steps in the middle are not news to anybody.
$PSQL "delete from notifications where id > $NOTE0" >/dev/null
ID=$(seed)
patch_ intake "/api/referrals/$ID" '{"status":"accepted"}' >/dev/null
assert "but a step along the way is not" "0" \
  "$($PSQL "select count(*) from notifications where user_id = $REP and id > $NOTE0")"

# Nothing to notify when nothing preceded the referral.
#
# A different practice, chosen because nobody has been near it — rather than
# emptying this one's history, which belongs to the fixture and to the suites
# that count it.
$PSQL "delete from notifications where id > $NOTE0" >/dev/null
QUIET=$($PSQL "select s.id from sites s
                where s.active
                  and not exists (select 1 from visits v where v.site_id = s.id
                                   and v.checked_in_at > now() - interval '90 days')
                  and not exists (select 1 from calls c where c.site_id = s.id
                                   and c.called_at > now() - interval '90 days')
                  and exists (select 1 from providers p where p.site_id = s.id)
                order by s.id limit 1")
QPROV=$($PSQL "select id from providers where site_id=$QUIET limit 1")
post intake /api/referrals \
  "{\"provider_id\":$QPROV,\"site_id\":$QUIET,\"received_date\":\"$TODAY\"}" >/dev/null
ID=$($PSQL "select id from referrals where id > $REF0 order by id desc limit 1")
patch_ intake "/api/referrals/$ID" '{"status":"accepted"}' >/dev/null
code=$(patch_ intake "/api/referrals/$ID" '{"status":"started"}')
check "a referral with nothing behind it still moves" 200 "$code"
assert "and nobody is told" "0" "$($PSQL "select count(*) from notifications where id > $NOTE0")"

echo
echo "=== who may move one ==="
ID=$(seed)
code=$(patch_ manager "/api/referrals/$ID" '{"status":"accepted"}')
check "a manager can" 200 "$code"
ID=$(seed)
code=$(patch_ rep "/api/referrals/$ID" '{"status":"accepted"}')
check "a rep cannot" 403 "$code"
assert "  and nothing moved" "received" "$(status_of "$ID")"
code=$(patch_ caller "/api/referrals/$ID" '{"status":"accepted"}')
check "nor a caller" 403 "$code"
code=$(curl -s -o "$J/out" -w '%{http_code}' -X PATCH -H 'Content-Type: application/json' \
  -d '{"status":"accepted"}' "$BASE/api/referrals/$ID")
check "nor a stranger" 401 "$code"

echo
echo "=== a referral that is not there ==="
code=$(patch_ intake "/api/referrals/999999" '{"status":"accepted"}')
check "a missing referral is a 404" 404 "$code"
code=$(patch_ intake "/api/referrals/not-a-number" '{"status":"accepted"}')
assert "and a silly id is refused, not a crash" "true" \
  "$(node -e "console.log([400,404].includes($code))")"

echo
printf '%s\n' "──────────────────────────────"
printf 'passed %d   failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
