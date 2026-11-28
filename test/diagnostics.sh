#!/usr/bin/env bash
# Can this app tell you what it just did?
#
# Three things are under test here, and all three exist because of the same
# problem: when something goes wrong, the person who sees it is a rep on a
# phone or a manager at a desk, and all either of them can do is describe it.
#
#   1. Error references.   A failure used to read "Something went wrong on our
#      end" and nothing else. A screenshot of that is not a bug report. Now
#      every 500 carries a short code, and the code finds the stack trace, who
#      hit it and what they were doing.
#
#   2. The request log.    The Sites screen went to a spinner at three thousand
#      practices and no endpoint was slow — the slowest of thirty-two was
#      157ms. What was wrong was 5.3 MB of JSON, fetched twice. Nothing
#      recorded response sizes, so proving that took an afternoon of measuring
#      endpoints by hand.
#
#   3. The import audit.   A therapy book imported cleanly, reported 764 rows,
#      and carried claim counts on none of them. The row count said everything
#      was fine. The opportunity half of the score was dead for weeks.
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-diag; mkdir -p "$J"

login() { curl -s -c "$J/$1.jar" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$2\",\"password\":\"$3\"}" "$BASE/api/login" >/dev/null; }
get() { curl -s -o "$J/out" -w '%{http_code}' -b "$J/$1.jar" "$BASE$2"; }
post() { curl -s -o "$J/out" -w '%{http_code}' -b "$J/$1.jar" -X POST \
  -H 'Content-Type: application/json' -d "$3" "$BASE$2"; }
upload() { curl -s -o "$J/out" -w '%{http_code}' -b "$J/$1.jar" \
  -F "file=@$2" "$BASE$3"; }
check() { if [ "$2" = "$3" ]; then printf 'ok    %-58s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-58s got %s want %s\n' "$1" "$3" "$2"; cut -c1-200 "$J/out" | head -2; FAIL=$((FAIL+1)); fi; }
assert() { if [ "$2" = "$3" ]; then printf 'ok    %-58s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-58s got "%s" want "%s"\n' "$1" "$3" "$2"; FAIL=$((FAIL+1)); fi; }
ok_() { printf 'ok    %-58s %s\n' "$1" "${2:-}"; PASS=$((PASS+1)); }
no_() { printf 'FAIL  %-58s %s\n' "$1" "${2:-}"; FAIL=$((FAIL+1)); }
v() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval('o'+process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }
# Same, but for an expression that is not a path off `o` — a .some(), a
# .find(), anything that has to name `o` in the middle of itself.
ev() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval(process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }

# Everything this suite writes is identifiable and goes away again: the
# deliberate failures it triggers, and the two sentinel practices it imports.
cleanup() {
  $PSQL "delete from error_log where message like '%selftest%' or message like 'rb-diag-test%';
         delete from providers where npi in ('1999000801','1999000802');
         delete from sites where addr_key = '901 DIAGNOSTIC WAY';
         delete from import_batches where filename like 'rb-diag-%';" >/dev/null 2>&1
}
cleanup
trap cleanup EXIT

login manager manager@example.test "$PW"
login rep     rep@example.test "$PW"

# ============================================================================
echo "=== a failure gives you something to quote ==="
# /api/_diag/selftest throws on purpose. That is the point of it: the error
# path itself has to be testable, rather than relying on a bug existing.
code=$(get manager /api/_diag/selftest)
check "a server error is still a 500" 500 "$code"
REF=$(v '.error_ref || o.ref')
assert "and the body carries a reference" "6" "${#REF}"
assert "which says nothing about what broke" "Something went wrong on our end." "$(v '.error')"

# The reference gets read off a photograph of a phone screen and typed into a
# message, so the characters people confuse must not be in it.
if printf '%s' "$REF" | grep -qE '^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$'; then
  ok_ "and contains no 0, O, 1, I or L" "$REF"
else
  no_ "the reference uses characters people misread" "$REF"
fi

echo
echo "=== and the reference finds what actually happened ==="
code=$(get manager "/api/_diag/errors/$REF"); check "the reference resolves" 200 "$code"
assert "to the request that failed" "/api/_diag/selftest" "$(v '.path')"
assert "with the method" "GET" "$(v '.method')"
assert "the status" "500" "$(v '.status')"
assert "and who hit it" "Dana Manager" "$(v '.user_name')"
STACK=$(v '.detail.stack')
[ -n "$STACK" ] && ok_ "a stack trace came with it" "${#STACK} chars" \
                || no_ "no stack trace was kept, which is the whole point"
case "$STACK" in
  *diag.js*) ok_ "that names the file it was thrown from" ;;
  *) no_ "the stack does not name a source file" "$(printf '%s' "$STACK" | head -1)" ;;
esac

echo
echo "=== it survives the process that recorded it ==="
# In the table, not only in memory. A screenshot sent tomorrow morning is the
# normal case, and by then the app has very likely been restarted or deployed.
ROWS=$($PSQL "select count(*) from error_log where ref = '$REF'" 2>/dev/null | tr -d ' ')
assert "the record is in the database, not just in memory" "1" "$ROWS"

echo
echo "=== a 4xx is not a failure and gets no reference ==="
# A missing field or the wrong role already tells the user what to fix. Giving
# those a reference and a stack trace would bury the real failures.
code=$(get manager /api/sites/99999999999999999999)
check "a bad request is a 400" 400 "$code"
assert "with no reference" "" "$(v '.ref')"
assert "and the actual reason, not a generic message" "true" \
  "$(v ".error.includes('not a valid id')")"

echo
echo "=== an unreadable reference says so plainly ==="
code=$(get manager /api/_diag/errors/ZZZZZZ); check "an unknown reference is a 404" 404 "$code"
assert "that mentions the characters it never contains" "true" \
  "$(v ".error.includes('0, O, 1, I or L')")"

echo
echo "=== a page can report its own JavaScript error ==="
# Until now a page whose script threw left no trace at all: the screen stopped
# responding and nothing anywhere knew.
code=$(post manager /api/_diag/client-error \
  '{"message":"rb-diag-test client failure","stack":"at nowhere (sites.js:1:1)","page":"/sites","build":"testbuild","kind":"error"}')
check "the report is accepted" 200 "$code"
CREF=$(v '.ref')
assert "and gets its own reference" "6" "${#CREF}"
code=$(get manager "/api/_diag/errors/$CREF"); check "which resolves too" 200 "$code"
assert "filed as a browser error, not a server one" "client" "$(v '.kind')"
assert "naming the page it died on" "/sites" "$(v '.path')"
assert "and the build that page was running" "testbuild" "$(v '.detail.build')"

echo
echo "=== one broken page cannot flood the log ==="
# A throw inside a render or scroll handler fires continuously. Without a cap,
# one bad page fills the table and pushes out everything else in it.
THROTTLED=0
for i in $(seq 1 30); do
  post rep /api/_diag/client-error \
    "{\"message\":\"rb-diag-test flood $i\",\"page\":\"/route\"}" >/dev/null
  if [ "$(v '.throttled')" = "true" ]; then THROTTLED=1; break; fi
done
[ "$THROTTLED" = "1" ] && ok_ "the reports get throttled" \
                       || no_ "thirty reports in a row were all accepted"

# ============================================================================
echo
echo "=== every request is costed, in time and in bytes ==="
code=$(get manager /api/_diag/requests); check "the request log reads" 200 "$code"
N=$(v '.summary.requests')
node -e "process.exit(Number('$N')>0?0:1)" \
  && ok_ "requests have been counted" "$N" || no_ "nothing was counted" "$N"

# The bytes column is the point. Time is rarely the problem here; payload is.
node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=o.routes.find(x=>x.route==='/api/_diag/requests'||x.route==='/api/therapies'||x.bytes_avg>0);
process.exit(r && r.bytes_avg>0 ? 0 : 1)" \
  && ok_ "with a response size against them" \
  || no_ "every response was recorded as zero bytes"

node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const b=o.routes.map(r=>r.bytes_total);
process.exit(JSON.stringify(b)===JSON.stringify([...b].sort((x,y)=>y-x))?0:1)" \
  && ok_ "heaviest route first, which is the useful order" \
  || no_ "the rollup is not sorted by bytes"

echo
echo "=== one row per route, not per request ==="
# Three thousand site lookups must roll up into one line, or the log is as
# unreadable as no log at all.
get manager /api/sites/1 >/dev/null; get manager /api/sites/2 >/dev/null
get manager /api/_diag/requests >/dev/null
# One row per method, which is the right grain: a GET and a PATCH to the same
# practice are different work and cost different amounts. Run as part of the
# whole suite, other methods against this path will be in here too, so pin the
# count to the one method this test made requests with.
assert "an id in the path collapses to :id" "1" \
  "$(ev "o.routes.filter(r=>r.route==='/api/sites/:id' && r.method==='GET').length")"
node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=o.routes.find(x=>x.route==='/api/sites/:id');
process.exit(r && r.n>=2 ? 0 : 1)" \
  && ok_ "with both requests counted against the one row" \
  || no_ "the two site lookups did not roll up"
assert "and who made them" "true" \
  "$(ev "o.recent.some(r=>r.role==='manager')")"

echo
echo "=== a failed request points at its own stack ==="
get manager /api/_diag/selftest >/dev/null
get manager '/api/_diag/requests?limit=20' >/dev/null
LINKED=$(ev "o.recent.find(r=>r.route==='/api/_diag/selftest' && r.ref) ? 'yes' : 'no'")
assert "the log line carries the error reference" "yes" "$LINKED"

echo
echo "=== diagnostics are not for everyone ==="
code=$(get rep /api/_diag/requests);    check "a rep cannot read the request log" 403 "$code"
code=$(get rep /api/_diag/errors);      check "nor the error log" 403 "$code"
code=$(get rep /api/_diag/selftest);    check "nor trigger a test failure" 403 "$code"
code=$(curl -s -o "$J/out" -w '%{http_code}' "$BASE/api/_diag/errors")
check "and a stranger gets nowhere" 401 "$code"

# ============================================================================
echo
echo "=== an import says what was in the file, not just how many rows ==="
# Two files, same shape, one difference: the second has no volume column. That
# is the exact failure that went unnoticed — the row count is identical and
# everything looks fine.
WITH="$J/with-claims.csv"
cat > "$WITH" <<'CSV'
NPI,Name,Street Address,City,ZIP Code,Phone,Specialty,Code Set,Claim Count - All,Highest Affiliated Organization,% of Orders,Account
1999000801,"DIAG-A, ONE",901 Diagnostic Way,Cincinnati,45069,5135550901,Neurology,IG,41,SOME HOSPITAL SYSTEM,88,Diagnostic Test Group
1999000802,"DIAG-B, TWO",901 DIAGNOSTIC WAY,Cincinnati,45069,5135550901,Rheumatology,IG,19,SOME HOSPITAL SYSTEM,74,Diagnostic Test Group
CSV

WITHOUT="$J/no-claims.csv"
cat > "$WITHOUT" <<'CSV'
NPI,Name,Street Address,City,ZIP Code,Phone,Specialty,Code Set,Highest Affiliated Organization,% of Orders,Account
1999000801,"DIAG-A, ONE",901 Diagnostic Way,Cincinnati,45069,5135550901,Neurology,IG,SOME HOSPITAL SYSTEM,88,Diagnostic Test Group
1999000802,"DIAG-B, TWO",901 DIAGNOSTIC WAY,Cincinnati,45069,5135550901,Rheumatology,IG,SOME HOSPITAL SYSTEM,74,Diagnostic Test Group
CSV

code=$(upload manager "$WITH" /api/import/preview); check "a healthy file previews" 200 "$code"
assert "the audit comes with the preview" "true" "$(ev "!!(o.audit && o.audit.fields)")"
assert "the volume column was found" "true" "$(v '.audit.fields.claims.mapped')"
assert "and every row had a number in it" "2" "$(v '.audit.fields.claims.filled')"
assert "which is reported as a percentage" "100" "$(v '.audit.fields.claims.pct')"
assert "the column it came from is named" "Claim Count - All" "$(v '.audit.fields.claims.column')"
assert "no volume warning on a file that has volume" "false" \
  "$(ev "o.warnings.some(w=>w.kind==='no_volume_column')")"
assert "and the file's own headers are kept" "true" \
  "$(ev "o.audit.sheets[0].headers.includes('Claim Count - All')")"

echo
echo "=== and the same file without volume is caught before it lands ==="
code=$(upload manager "$WITHOUT" /api/import/preview); check "it previews just as cleanly" 200 "$code"
assert "the row count is identical, which is the trap" "2" "$(v '.row_count')"
assert "but the volume column is reported missing" "false" "$(v '.audit.fields.claims.mapped')"
assert "and it is said out loud" "true" \
  "$(ev "o.warnings.some(w=>w.kind==='no_volume_column')")"
assert "in terms of what it costs" "true" \
  "$(ev "o.warnings.find(w=>w.kind==='no_volume_column').detail.includes('opportunity score')")"
assert "with what to add" "true" \
  "$(ev "o.warnings.find(w=>w.kind==='no_volume_column').detail.includes('volume column')")"

echo
echo "=== a column that is present but empty is caught too ==="
# Harder than a missing column and more dangerous: it appears in the matched
# list, so everything looks correctly wired up.
EMPTY="$J/empty-claims.csv"
cat > "$EMPTY" <<'CSV'
NPI,Name,Street Address,City,ZIP Code,Phone,Specialty,Code Set,Claim Count - All,Highest Affiliated Organization,% of Orders,Account
1999000801,"DIAG-A, ONE",901 Diagnostic Way,Cincinnati,45069,5135550901,Neurology,IG,,SOME HOSPITAL SYSTEM,88,Diagnostic Test Group
1999000802,"DIAG-B, TWO",901 DIAGNOSTIC WAY,Cincinnati,45069,5135550901,Rheumatology,IG,,SOME HOSPITAL SYSTEM,74,Diagnostic Test Group
CSV
code=$(upload manager "$EMPTY" /api/import/preview); check "it previews" 200 "$code"
assert "the column is there" "true" "$(v '.audit.fields.claims.mapped')"
assert "but no row carried a value" "0" "$(v '.audit.fields.claims.filled')"
assert "and that is reported as its own problem" "true" \
  "$(ev "o.warnings.some(w=>w.kind==='empty_volume_column')")"

echo
echo "=== the rest of what the audit notices ==="
code=$(upload manager "$WITH" /api/import/preview)
assert "columns the app ignored are listed" "true" \
  "$(ev "Array.isArray(o.audit.ignored_columns)")"
assert "and what each practice ended up being named after" "true" \
  "$(ev "!!o.audit.name_sources")"
assert "the practice name column was used here" "account" \
  "$(ev "Object.keys(o.audit.name_sources)[0]")"

echo
echo "=== and it is kept with the import, not just shown once ==="
# Months later, "why is nothing from that spreadsheet scoring" has to be
# answerable without the spreadsheet.
cp "$WITHOUT" "$J/rb-diag-noclaims.csv"
code=$(upload manager "$J/rb-diag-noclaims.csv" /api/import/commit)
check "the file imports" 200 "$code"
assert "the commit hands back the audit too" "false" "$(v '.audit.fields.claims.mapped')"
code=$(get manager /api/import/history); check "history reads" 200 "$code"
assert "and the stored batch remembers the volume column was missing" "false" \
  "$(ev "o.find(b=>b.filename==='rb-diag-noclaims.csv').audit.fields.claims.mapped")"
assert "along with the rows it saw" "2" \
  "$(ev "o.find(b=>b.filename==='rb-diag-noclaims.csv').audit.rows")"

echo
printf '%s\n' "──────────────────────────────"
printf 'passed %d   failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
