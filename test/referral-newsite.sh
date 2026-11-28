#!/usr/bin/env bash
# Logging a referral from a practice the app has never heard of.
#
# Until now POST /api/referrals needed an existing site or prescriber, so the
# referral that matters most — one from somewhere nobody had been — was the
# one that could not be logged. Intake either dropped it or attached it to the
# wrong practice, and both of those are worse than a duplicate.
#
# The thing that actually has to be right here is the address. A practice
# typed in by hand on Tuesday and imported from a spreadsheet on Friday must end up
# as one site, not two, or every count in the app quietly starts drifting:
# two rows for one building, each with half the history. So the address goes
# through the same normalisation the importer uses, and the test that matters
# most below is the boring one that sends the same address twice.
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-newsite; mkdir -p "$J"

login() { curl -s -c "$J/$1.jar" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$2\",\"password\":\"$3\"}" "$BASE/api/login" >/dev/null; }
post() { curl -s -o "$J/out" -w '%{http_code}' -b "$J/$1.jar" -X POST \
  -H 'Content-Type: application/json' -d "$3" "$BASE$2"; }
check() { if [ "$2" = "$3" ]; then printf 'ok    %-58s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-58s got %s want %s\n' "$1" "$3" "$2"; cut -c1-180 "$J/out" | head -2; FAIL=$((FAIL+1)); fi; }
assert() { if [ "$2" = "$3" ]; then printf 'ok    %-58s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-58s got "%s" want "%s"\n' "$1" "$3" "$2"; FAIL=$((FAIL+1)); fi; }
ev() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval(process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }

login intake  intake@example.test "$PW"
login manager manager@example.test "$PW"
login rep     rep@example.test "$PW"

MGR=$($PSQL "select id from users where email='manager@example.test'")
TODAY=$(date +%Y-%m-%d)
# A ZIP the fixture already knows, so the centroid lookup has something to find.
KNOWN_ZIP=$($PSQL "select zip from sites where zip is not null and lat is not null
                   group by zip order by count(*) desc limit 1")

# Only ever remove what this file created. The fixture's own sites, referrals
# and notifications are counted by other suites.
SITE0=$($PSQL "select coalesce(max(id), 0) from sites")
REF0=$($PSQL "select coalesce(max(id), 0) from referrals")
NOTE0=$($PSQL "select coalesce(max(id), 0) from notifications")
wipe() { $PSQL "delete from referrals where id > $REF0;
                delete from notifications where id > $NOTE0;
                delete from sites where id > $SITE0;" >/dev/null 2>&1; }
wipe
trap wipe EXIT

echo "=== a practice nobody has heard of ==="
code=$(post intake /api/referrals "{
  \"received_date\":\"$TODAY\",\"therapy\":\"IVIG\",
  \"new_site\":{\"name\":\"Sample Oak Rheumatology\",\"addr\":\"742 Evergreen Terrace\",
                \"city\":\"Dayton\",\"zip\":\"$KNOWN_ZIP\",\"phone\":\"937-555-0142\"}}")
check "intake logs it" 201 "$code"
NEW=$(ev "o.site_id")
assert "and it is attached to a site" "true" "$(node -e "console.log(Number('$NEW')>0)")"
assert "the site was created" "Sample Oak Rheumatology" "$($PSQL "select name from sites where id=$NEW")"
assert "and is active" "t" "$($PSQL "select active from sites where id=$NEW")"
assert "with the phone number" "937-555-0142" "$($PSQL "select phone from sites where id=$NEW")"
assert "and the address as typed" "742 Evergreen Terrace" "$($PSQL "select addr from sites where id=$NEW")"
# The importer puts a site on the map from its ZIP when there is nothing
# better. Without this it has no coordinates and never lands on a route.
assert "it has a location from the ZIP" "t" \
  "$($PSQL "select lat is not null and lng is not null from sites where id=$NEW")"
assert "marked as a ZIP centroid, not a real pin" "zip_centroid" \
  "$($PSQL "select geo_source from sites where id=$NEW")"
# A practice with no prescribers on our lines is the bottom tier by the same
# rule the importer uses, not a special case.
assert "tier C, like any practice with nobody on our lines" "C" \
  "$($PSQL "select tier from sites where id=$NEW")"
assert "and the response says it made one" "true" "$(ev "o.site_created === true")"

echo
echo "=== the same building, typed again ==="
# This is the test the whole gap turns on. The same practice arriving twice —
# by hand on Tuesday, from a spreadsheet on Friday — has to end up as one row.
BEFORE=$($PSQL "select count(*) from sites")
code=$(post intake /api/referrals "{
  \"received_date\":\"$TODAY\",\"therapy\":\"SCIG\",\"duplicate_ok\":true,
  \"new_site\":{\"name\":\"Sample Oak Rheumatology\",\"addr\":\"742 Evergreen Terrace\",
                \"city\":\"Dayton\",\"zip\":\"$KNOWN_ZIP\"}}")
check "a second referral from the same address" 201 "$code"
assert "goes to the same site" "$NEW" "$(ev "o.site_id")"
assert "and nothing new was created" "$BEFORE" "$($PSQL "select count(*) from sites")"
assert "and it says so" "false" "$(ev "o.site_created === true")"

# Written differently by two people on two days. The importer's normalisation
# is what makes these the same building, and intake has to use the same one.
for variant in "742 EVERGREEN TERRACE" "742 Evergreen Ter." "  742 evergreen terrace  " "742 Evergreen Terrace, Suite 200"; do
  # Deliberately the same practice again: these are address spellings, not
  # four separate referrals, so the duplicate guard is told as much.
  code=$(post intake /api/referrals "{
    \"received_date\":\"$TODAY\",\"duplicate_ok\":true,
    \"new_site\":{\"name\":\"Oakwood Rheum\",\"addr\":\"$variant\",
                  \"city\":\"Dayton\",\"zip\":\"$KNOWN_ZIP\"}}")
  assert "\"$variant\" is the same building" "$NEW" "$(ev "o.site_id")"
done
assert "still one site for all of them" "$BEFORE" "$($PSQL "select count(*) from sites")"

echo
echo "=== an address that is already in the book ==="
# A practice that was imported months ago and that intake types in by hand.
OLD=$($PSQL "select id from sites where active and addr is not null order by id limit 1")
OLD_ADDR=$($PSQL "select addr from sites where id=$OLD")
OLD_NAME=$($PSQL "select name from sites where id=$OLD")
code=$(post intake /api/referrals "{
  \"received_date\":\"$TODAY\",\"duplicate_ok\":true,
  \"new_site\":{\"name\":\"Typed In Differently\",\"addr\":\"$OLD_ADDR\",\"city\":\"Cincinnati\",\"zip\":\"45229\"}}")
check "it logs" 201 "$code"
assert "against the practice already in the book" "$OLD" "$(ev "o.site_id")"
# The imported name is the one on the door. A referral typed in a hurry must
# not rename a practice the whole app already refers to.
assert "and does not rename it" "$OLD_NAME" "$($PSQL "select name from sites where id=$OLD")"

echo
echo "=== what it refuses ==="
code=$(post intake /api/referrals "{\"received_date\":\"$TODAY\",
  \"new_site\":{\"name\":\"No Address Clinic\",\"city\":\"Dayton\"}}")
check "a practice with no address" 400 "$code"
assert "  and says what is missing" "true" "$(ev "/address/i.test(o.error)")"
code=$(post intake /api/referrals "{\"received_date\":\"$TODAY\",
  \"new_site\":{\"addr\":\"1 Nameless Way\",\"city\":\"Dayton\",\"zip\":\"$KNOWN_ZIP\"}}")
check "a practice with no name" 400 "$code"
# An address that normalises to nothing is not an address.
code=$(post intake /api/referrals "{\"received_date\":\"$TODAY\",
  \"new_site\":{\"name\":\"Punctuation Clinic\",\"addr\":\"   ...   \",\"city\":\"Dayton\",\"zip\":\"$KNOWN_ZIP\"}}")
check "an address that is only punctuation" 400 "$code"
assert "and none of those made a site" "$BEFORE" "$($PSQL "select count(*) from sites")"

echo
echo "=== the old way still works ==="
# Everything that worked before this gap has to keep working.
PROV=$($PSQL "select id from providers where site_id=$OLD limit 1")
code=$(post intake /api/referrals "{\"provider_id\":$PROV,\"site_id\":$OLD,
  \"received_date\":\"$TODAY\",\"duplicate_ok\":true}")
check "a referral against a known prescriber" 201 "$code"
assert "and it did not create a site" "$BEFORE" "$($PSQL "select count(*) from sites")"
code=$(post intake /api/referrals "{\"received_date\":\"$TODAY\"}")
check "and a referral attached to nothing is still refused" 400 "$code"

echo
echo "=== somebody is told about the new practice ==="
# A practice that appeared from a referral is one nobody has researched, called
# or scored. It needs a manager to look at it, and a row that appears silently
# in a list of 240 is a row nobody looks at.
$PSQL "delete from notifications where id > $NOTE0" >/dev/null
code=$(post intake /api/referrals "{
  \"received_date\":\"$TODAY\",
  \"new_site\":{\"name\":\"Brand New Allergy\",\"addr\":\"9100 Lesourdsville West Rd\",
                \"city\":\"Liberty Township\",\"zip\":\"$KNOWN_ZIP\"}}")
check "a new practice is logged" 201 "$code"
assert "the manager is told" "1" \
  "$($PSQL "select count(*) from notifications where user_id = $MGR and id > $NOTE0")"
assert "and the notice names it" "t" \
  "$($PSQL "select coalesce(bool_or(title like '%Brand New Allergy%' or body like '%Brand New Allergy%'), false)
            from notifications where user_id = $MGR and id > $NOTE0")"
# A practice that was already in the book is not news.
$PSQL "delete from notifications where id > $NOTE0" >/dev/null
post intake /api/referrals "{\"provider_id\":$PROV,\"site_id\":$OLD,\"received_date\":\"$TODAY\"}" >/dev/null
assert "but a referral from a known practice is not" "0" \
  "$($PSQL "select count(*) from notifications where id > $NOTE0")"

echo
echo "=== who may do it ==="
code=$(post manager /api/referrals "{\"received_date\":\"$TODAY\",
  \"new_site\":{\"name\":\"Manager Added\",\"addr\":\"55 Manager Way\",\"city\":\"Mason\",\"zip\":\"$KNOWN_ZIP\"}}")
check "a manager can too" 201 "$code"
code=$(post rep /api/referrals "{\"received_date\":\"$TODAY\",
  \"new_site\":{\"name\":\"Rep Added\",\"addr\":\"56 Rep Way\",\"city\":\"Mason\",\"zip\":\"$KNOWN_ZIP\"}}")
check "a rep cannot" 403 "$code"
assert "and no site came of it" "0" \
  "$($PSQL "select count(*) from sites where name='Rep Added'")"

echo
echo "=== a new practice behaves like any other ==="
# The point of creating it properly rather than as a stub: it has to be
# routable, callable and countable from the moment it exists.
FRESH=$($PSQL "select id from sites where name='Brand New Allergy'")
code=$(curl -s -o "$J/out" -w '%{http_code}' -b "$J/manager.jar" "$BASE/api/sites?q=Brand%20New%20Allergy")
check "it shows up in the practice list" 200 "$code"
assert "as one result" "1" "$(ev "(o.sites||[]).length")"
assert "with a score like any other" "true" "$(ev "typeof (o.sites[0]||{}).score === 'number'")"
assert "and nothing held against it" "t" \
  "$($PSQL "select visit_policy='unknown' and not do_not_call from sites where id=$FRESH")"

echo
printf '%s\n' "──────────────────────────────"
printf 'passed %d   failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
