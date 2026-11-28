#!/usr/bin/env bash
# What happens to a practice across repeated imports.
#
# Three fears, all of them reasonable before you have seen the code:
#
#   the export is one row per prescriber, not one per practice
#   re-importing will duplicate everything
#   re-importing will wipe what the reps and callers have learned
#
# And one real risk nobody asks about: nothing ever leaves. The importer
# never deactivates, so a practice that closes — or that simply falls outside
# a narrower code set — stays scored and routable forever.
#
# This suite drives all four against a file shaped like a typical vendor
# export of contacts, one row per person.
set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-imports; mkdir -p "$J"

login() { curl -s -c "$J/$1.jar" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$2\",\"password\":\"$3\"}" "$BASE/api/login" >/dev/null; }
as() { local r=$1 m=$2 p=$3 b=${4:-}
  if [ -n "$b" ]; then
    curl -s -o "$J/out" -w '%{http_code}' -b "$J/$r.jar" -X "$m" \
      -H 'Content-Type: application/json' -d "$b" "$BASE$p"
  else
    curl -s -o "$J/out" -w '%{http_code}' -b "$J/$r.jar" -X "$m" "$BASE$p"
  fi; }
upload() { curl -s -o "$J/out" -w '%{http_code}' -b "$J/$1.jar" \
  -F "file=@$2" -F "preserve_manual=true" "$BASE$3"; }
check() { if [ "$2" = "$3" ]; then printf 'ok    %-56s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-56s got %s want %s\n' "$1" "$3" "$2"; cut -c1-200 "$J/out" | head -2; echo; FAIL=$((FAIL+1)); fi; }
assert() { if [ "$2" = "$3" ]; then printf 'ok    %-56s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-56s got "%s" want "%s"\n' "$1" "$3" "$2"; FAIL=$((FAIL+1)); fi; }
v() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval('o'+process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }

login manager manager@example.test "$PW"
login rep     rep@example.test "$PW"
login caller  caller@example.test "$PW"

# --- a file shaped like a vendor export ------------------------------------
# Headers in a common vendor layout, including the ones that used
# to fall on the floor: Code Set, the split claim and patient counts, and
# "% of Orders" beside Highest Affiliated Organization. Two prescribers at one
# address, written two different ways, because that is the whole point.
FIX="$J/vendor.csv"
cat > "$FIX" <<'CSV'
NPI,Name,Street Address,City,ZIP Code,County,Phone,Specialty,Code Set,Claim Count - All,Patient Count - Total - All Payers,Highest Affiliated Organization,% of Orders
1999000001,"TEST-A, ONE",900 Importers Way STE 400,Cincinnati,45069,Butler,5135550900,Neurology,IG,41,12,SOME HOSPITAL SYSTEM,88
1999000002,"TEST-B, TWO",900 IMPORTERS WAY,Cincinnati,45069,Butler,5135550900,Rheumatology,IG,19,6,SOME HOSPITAL SYSTEM,74
CSV

cleanup() {
  $PSQL "delete from providers where npi in ('1999000001','1999000002');
         delete from sites where addr_key = '900 IMPORTERS WAY';" >/dev/null
}
cleanup
trap cleanup EXIT

echo "=== one row per prescriber becomes one practice ==="
code=$(upload manager "$FIX" /api/import/preview); check "the file previews" 200 "$code"
assert "two prescriber rows" "2" "$(v '.row_count')"
assert "collapse into one practice" "1" "$(v '.site_count')"
assert "and the suite number did not split them" "2" "$(v '.preview[0].n_providers')"
WANT='npi name address city zip county phone specialty therapy claims patients sendsTo sendShare'
assert "every vendor column is understood" "true" \
  "$(v ".mapping && '$WANT'.split(' ').every(k => k in o.mapping)")"
assert "so the claim counts survive" "60" "$(v '.preview[0].therapy_mix.ig.claims')"
assert "and the patient counts" "18" "$(v '.preview[0].therapy_mix.ig.patients')"
assert "and Code Set picks the therapy line" "true" \
  "$(v ".preview[0].therapy_mix.ig !== undefined")"

code=$(upload manager "$FIX" /api/import/commit); check "and it imports" 200 "$code"
assert "one practice created" "1" "$(v '.sitesCreated')"
SID=$($PSQL "select id from sites where addr_key = '900 IMPORTERS WAY'")
assert "with both prescribers on it" "2" "$($PSQL "select count(*) from providers where site_id = $SID")"

echo
echo "=== work done on it, then the same file again ==="
# everything a human can add: a manager's judgement, a caller's intel, a lead
$PSQL "update sites set tier='A', cadence_days=14, best_window='Tue 9-11a',
         name_verified=true, visit_policy='appointment', referral_contact='Dana Ruiz',
         intel_verified_at=now(), lead='lead', lead_at=now() where id = $SID;
       insert into site_contacts (site_id, name, role) values ($SID,'Dana Ruiz','coordinator');" >/dev/null
CALLER_ID=$($PSQL "select id from users where role='caller' order by id limit 1")
$PSQL "insert into calls (site_id, user_id, outcome) values ($SID,$CALLER_ID,'reached')" >/dev/null

code=$(upload manager "$FIX" /api/import/commit); check "the same file imports again" 200 "$code"
assert "nothing new was created" "0" "$(v '.sitesCreated')"
assert "it was recognised as an update" "1" "$(v '.sitesUpdated')"
assert "so there is still one practice" "1" \
  "$($PSQL "select count(*) from sites where addr_key = '900 IMPORTERS WAY'")"
assert "and still two prescribers" "2" "$($PSQL "select count(*) from providers where site_id = $SID")"

assert "the manager's tier survived" "A" "$($PSQL "select tier from sites where id = $SID")"
assert "the cadence survived" "14" "$($PSQL "select cadence_days from sites where id = $SID")"
assert "the visit window survived" "Tue 9-11a" "$($PSQL "select best_window from sites where id = $SID")"
assert "the caller's policy survived" "appointment" "$($PSQL "select visit_policy from sites where id = $SID")"
assert "the caller's contact survived" "Dana Ruiz" "$($PSQL "select referral_contact from sites where id = $SID")"
assert "the lead survived" "lead" "$($PSQL "select lead from sites where id = $SID")"
assert "the confirmed name survived" "t" "$($PSQL "select name_verified from sites where id = $SID")"
assert "the call log survived" "1" "$($PSQL "select count(*) from calls where site_id = $SID")"
assert "the contact survived" "1" "$($PSQL "select count(*) from site_contacts where site_id = $SID")"

echo
echo "=== the same practice written differently is still the same practice ==="
ALT="$J/vendor-alt.csv"
cat > "$ALT" <<'CSV'
NPI,Name,Street Address,City,ZIP Code,Phone,Specialty,Code Set,Claim Count - All
1999000001,"TEST-A, ONE",900 Importers Wy. #400,Cincinnati,45069,5135550900,Neurology,IG,44
CSV
code=$(upload manager "$ALT" /api/import/preview); check "a differently spelled address previews" 200 "$code"
assert "and matches the practice we already have" "false" "$(v '.preview[0].is_new')"

echo
echo "=== nothing an import does can retire a practice ==="
as manager GET "/api/sites/stale?days=180" >/dev/null
assert "it is not stale, it was just imported" "false" "$(v ".sites.some(s => s.id === $SID)")"
$PSQL "update sites set last_seen_at = now() - interval '400 days' where id = $SID" >/dev/null
as manager GET "/api/sites/stale?days=180" >/dev/null
assert "aged out, it shows up" "true" "$(v ".sites.some(s => s.id === $SID)")"
assert "carrying what has been invested in it" "true" \
  "$(v ".sites.find(s => s.id === $SID).calls > 0")"
assert "but it is still active until somebody says otherwise" "t" \
  "$($PSQL "select active from sites where id = $SID")"

code=$(upload manager "$FIX" /api/import/commit); check "importing it again" 200 "$code"
as manager GET "/api/sites/stale?days=180" >/dev/null
assert "takes it off the stale list" "false" "$(v ".sites.some(s => s.id === $SID)")"

echo
echo "=== retiring is explicit, and reversible ==="
code=$(as rep POST /api/sites/deactivate "{\"site_ids\":[$SID]}")
check "a rep cannot retire a practice" 403 "$code"
code=$(as caller POST /api/sites/deactivate "{\"site_ids\":[$SID]}")
check "nor can a caller" 403 "$code"
code=$(as manager POST /api/sites/deactivate '{"site_ids":[]}')
check "retiring nothing is refused" 400 "$code"
code=$(as manager POST /api/sites/deactivate "{\"site_ids\":[$SID]}")
check "a manager can" 200 "$code"
assert "and it is out of the list" "f" "$($PSQL "select active from sites where id = $SID")"
assert "but nothing was deleted" "1" "$($PSQL "select count(*) from calls where site_id = $SID")"
assert "and the visits would still be there" "1" \
  "$($PSQL "select count(*) from site_contacts where site_id = $SID")"
code=$(as manager POST /api/sites/deactivate "{\"site_ids\":[$SID],\"active\":true}")
check "bringing it back works" 200 "$code"
assert "and it is active again" "t" "$($PSQL "select active from sites where id = $SID")"

echo
echo "=== a second therapy book must not shrink a practice ==="
# This is a common way to import: a vendor exports one book per
# code set, so the Anti-Infectives file names a practice's ID prescriber and
# none of its IG ones. The importer used to write what its file could see
# straight onto the site row, so the second book reported a practice with four
# IG prescribers and one on antibiotics as having one prescriber, on
# antibiotics. The prescriber-line rows were always complete; only the summary
# was wrong, and the summary is what every screen reads.
OV="$J/overlap-ig.csv"
cat > "$OV" <<'CSV'
NPI,Name,Street Address,City,ZIP Code,Phone,Specialty,Code Set,Claim Count - All,Highest Affiliated Organization,% of Orders,Account
1999000901,"OVER-A, ONE",902 Overlap Way,Cincinnati,45069,5135550902,Neurology,IG,40,SOME HOSPITAL SYSTEM,80,Overlap Test Group
1999000902,"OVER-B, TWO",902 Overlap Way,Cincinnati,45069,5135550902,Rheumatology,IG,20,SOME HOSPITAL SYSTEM,80,Overlap Test Group
1999000903,"OVER-C, THREE",902 Overlap Way,Cincinnati,45069,5135550902,Hematology,IG,31,SOME HOSPITAL SYSTEM,80,Overlap Test Group
CSV
OVB="$J/overlap-abx.csv"
cat > "$OVB" <<'CSV'
NPI,Name,Street Address,City,ZIP Code,Phone,Specialty,Code Set,Claim Count - All,Highest Affiliated Organization,% of Orders,Account
1999000901,"OVER-A, ONE",902 Overlap Way,Cincinnati,45069,5135550902,Infectious Disease,Anti-Infectives,77,SOME HOSPITAL SYSTEM,80,Overlap Test Group
CSV
ovclean() {
  $PSQL "delete from providers where npi in ('1999000901','1999000902','1999000903');
         delete from sites where addr_key = '902 OVERLAP WAY';" >/dev/null
}
ovclean

code=$(upload manager "$OV" /api/import/commit); check "the IG book imports" 200 "$code"
OVID=$($PSQL "select id from sites where addr_key = '902 OVERLAP WAY'")
assert "three prescribers on the practice" "3" \
  "$($PSQL "select n_providers from sites where id = $OVID")"
assert "all three on the IG line" "3" \
  "$($PSQL "select (therapy_mix->'ig'->>'providers') from sites where id = $OVID")"

code=$(upload manager "$OVB" /api/import/commit)
check "then an Anti-Infectives book naming one of them" 200 "$code"
assert "the practice still has three prescribers" "3" \
  "$($PSQL "select n_providers from sites where id = $OVID")"
assert "it did not lose the IG line" "3" \
  "$($PSQL "select (therapy_mix->'ig'->>'providers') from sites where id = $OVID")"
assert "and its claim counts survived" "91" \
  "$($PSQL "select (therapy_mix->'ig'->>'claims') from sites where id = $OVID")"
assert "the new line was added alongside" "1" \
  "$($PSQL "select (therapy_mix->'abx'->>'providers') from sites where id = $OVID")"
assert "with its own volume" "77" \
  "$($PSQL "select (therapy_mix->'abx'->>'claims') from sites where id = $OVID")"
assert "and the prescriber on both lines has both" "2" \
  "$($PSQL "select count(*) from provider_therapies pt
              join providers p on p.id = pt.provider_id
             where p.npi = '1999000901'")"
ovclean

echo
echo "=== a book that is not IG is not described in IG terms ==="
# The preview used to head one of its six tiles "IG-relevant" whatever the file
# was. Importing the asthma book showed "55 IG-relevant" out of 280 prescribers
# — a count of how many happened to have an allergy or immunology specialty,
# which is a number about a line that file has nothing to do with. The same
# assumption put IG-relevant prescribers at the top of every roster and filtered
# the sites list by "has IG prescribers".
AS="$J/asthma.csv"
cat > "$AS" <<'CSV'
NPI,Name,Street Address,City,ZIP Code,Phone,Specialty,Subspecialty,Code Set,Claim Count - All,Highest Affiliated Organization,% of Orders,Account
1999000921,"ASTH-A, ONE",904 Asthma Way,Cincinnati,45069,5135550904,Pulmonology,Pulmonary Disease,Asthma,30,SOME HOSPITAL SYSTEM,0.8,Asthma Test Group
1999000922,"ASTH-B, TWO",904 Asthma Way,Cincinnati,45069,5135550904,Allergy,Allergy & Immunology,Asthma,22,SOME HOSPITAL SYSTEM,0.6,Asthma Test Group
CSV
asclean() {
  $PSQL "delete from providers where npi in ('1999000921','1999000922');
         delete from sites where addr_key = '904 ASTHMA WAY';" >/dev/null
}
asclean

code=$(upload manager "$AS" /api/import/preview); check "the asthma book previews" 200 "$code"
assert "the file reports the line it actually carries" "asthma" "$(v '.therapies[0].code')"
assert "with every prescriber on it" "2" "$(v '.therapies[0].providers')"
assert "and no second line invented" "1" "$(v '.therapies.length')"

code=$(upload manager "$AS" /api/import/commit); check "and it imports" 200 "$code"
ASID=$($PSQL "select id from sites where addr_key = '904 ASTHMA WAY'")
assert "the practice is on the asthma line" "2" \
  "$($PSQL "select (therapy_mix->'asthma'->>'providers') from sites where id = $ASID")"

# The filter that used to read "Has IG prescribers". A practice with no IG
# prescriber at all must still count as one we serve.
as manager GET "/api/sites?opportunity=relevant&limit=all" >/dev/null
assert "and it counts as a practice on a line we serve" "true" \
  "$(v ".sites.some(s => s.id === $ASID)")"
assert "even though nothing about it is IG" "0" \
  "$($PSQL "select coalesce((therapy_mix->'ig'->>'providers')::int, 0) from sites where id = $ASID")"
asclean

echo
echo "────────────────────────────────"
echo "passed $PASS   failed $FAIL"
[ "$FAIL" -eq 0 ] || exit 1
