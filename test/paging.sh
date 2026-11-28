#!/usr/bin/env bash
# The site list hands down a page, not the whole book.
#
# This exists because of a real failure. With one imported therapy book the
# list was 240 practices and nobody noticed that /api/sites returned every
# one of them, with its therapy mix, its top organisations and its specialty
# list, on every page load — and that the Sites screen fetched it twice: once
# to distil a specialty dropdown out of it, which it threw away, and again to
# render sixty rows. Four statewide code sets later that was 3,143 practices,
# 5.3 MB a request, 10.5 MB a page view, and the rep's phone sat on a spinner.
#
# So the shape of the response is the thing under test here, not just its
# contents: a page by default, the counts measured against the whole filtered
# book, the facets the screen needs so it never has to download the book to
# build a dropdown, and an explicit way for the callers that genuinely want
# everything to say so.
#
# Needs a running server.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
PASS=0; FAIL=0
J=/tmp/rb-paging; mkdir -p "$J"

login() { curl -s -c "$J/$1.jar" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$2\",\"password\":\"$3\"}" "$BASE/api/login" >/dev/null; }
get() { curl -s -o "$J/out" -w '%{http_code}' -b "$J/$1.jar" "$BASE$2"; }
check() { if [ "$2" = "$3" ]; then printf 'ok    %-56s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-56s got %s want %s\n' "$1" "$3" "$2"; cut -c1-200 "$J/out" | head -2; FAIL=$((FAIL+1)); fi; }
assert() { if [ "$2" = "$3" ]; then printf 'ok    %-56s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-56s got "%s" want "%s"\n' "$1" "$3" "$2"; FAIL=$((FAIL+1)); fi; }
ok_() { printf 'ok    %-56s %s\n' "$1" "${2:-}"; PASS=$((PASS+1)); }
no_() { printf 'FAIL  %-56s %s\n' "$1" "${2:-}"; FAIL=$((FAIL+1)); }
# read a value out of the last response
v() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval('o'+process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }

login manager manager@example.test "$PW"
login rep     rep@example.test "$PW"

echo "=== a page by default ==="
code=$(get manager /api/sites); check "the list loads" 200 "$code"
TOTAL=$(v '.total')
node -e "process.exit(Number('$TOTAL')>60?0:1)" || {
  echo "      SKIP: the fixture has $TOTAL practices, fewer than one page."
  echo "      Paging cannot be observed below 61. Nothing asserted."
  exit 0
}
assert "sixty practices come down, not all $TOTAL" "60" "$(v '.sites.length')"
assert "and it says where the page starts" "0" "$(v '.offset')"
assert "and how big it is" "60" "$(v '.limit')"

echo
echo "=== but the counts are of the whole book ==="
assert "count is every match, not the page" "$TOTAL" "$(v '.count')"
# The header reads "<count> of <total> sites". If count were the page length
# it would always read "60 of 3143" however the rep filtered.
PROV=$(v '.totals.providers')
node -e "process.exit(Number('$PROV')>0?0:1)" \
  && ok_ "the prescriber total counts past the page" "$PROV" \
  || no_ "the prescriber total only counted the page" "$PROV"

echo
echo "=== the screen's dropdowns arrive as facets ==="
SPECS=$(v '.facets.specialties.length')
node -e "process.exit(Number('$SPECS')>0?0:1)" \
  && ok_ "specialties come with the first page" "$SPECS" \
  || no_ "no specialty facet, so the screen must download the book" "$SPECS"
# They must describe the whole book, not the sixty rows that came down, or the
# rep filters by a specialty and watches the other options disappear.
code=$(get manager '/api/sites?tier=A')
NARROWED=$(v '.facets.specialties.length')
assert "and they do not shrink when the list is filtered" "$SPECS" "$NARROWED"

echo
echo "=== paging through ==="
code=$(get manager '/api/sites?sort=name&limit=10&offset=0'); check "a first page" 200 "$code"
FIRST=$(v '.sites[0].id'); TENTH=$(v '.sites[9].id')
assert "ten rows" "10" "$(v '.sites.length')"
code=$(get manager '/api/sites?sort=name&limit=10&offset=10'); check "a second page" 200 "$code"
assert "also ten rows" "10" "$(v '.sites.length')"
NEXT=$(v '.sites[0].id')
[ "$NEXT" != "$FIRST" ] && [ "$NEXT" != "$TENTH" ] \
  && ok_ "which starts after the first page ended" \
  || no_ "the second page repeated the first" "first=$FIRST tenth=$TENTH next=$NEXT"
assert "and reports its own offset" "10" "$(v '.offset')"

echo
echo "=== the page is the top of the sort, not an arbitrary slice ==="
code=$(get manager '/api/sites?sort=score&limit=5')
node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const s=o.sites.map(x=>x.score);
const sorted=[...s].sort((a,b)=>b-a);
process.exit(JSON.stringify(s)===JSON.stringify(sorted)?0:1)" \
  && ok_ "the five that came down are the five highest" \
  || no_ "the page was not the top of the sort"
TOP5=$(v '.sites[0].score')
code=$(get manager '/api/sites?sort=score&limit=all')
TOPALL=$(v '.sites[0].score')
assert "and the same practice leads the unpaged list" "$TOPALL" "$TOP5"

echo
echo "=== limit=all is still there for the callers that need it ==="
assert "every practice comes down when asked for" "$TOTAL" "$(v '.sites.length')"

echo
echo "=== a caller that forgets to page gets a page, not the book ==="
# The whole point: the expensive answer must be opt-in. A new screen written
# next year that calls /api/sites with no parameters must not quietly ship
# five megabytes to a phone.
BYTES=$(curl -s -b "$J/manager.jar" "$BASE/api/sites" | wc -c)
ALLBYTES=$(curl -s -b "$J/manager.jar" "$BASE/api/sites?limit=all" | wc -c)
# Not a fixed ratio: the page carries the same facets and totals whatever its
# length, so on a small fixture that fixed part is a real share of the bytes.
# Half is the bar — comfortable at any size, and a regression that ships the
# whole book again reads as 100%.
node -e "process.exit(Number('$BYTES') * 2 < Number('$ALLBYTES') ? 0 : 1)" \
  && ok_ "the default response is a fraction of the full one" "$BYTES vs $ALLBYTES bytes" \
  || no_ "the default response is not much smaller than the full one" "$BYTES vs $ALLBYTES"

echo
echo "=== a nonsense page is clamped, not obeyed ==="
code=$(get manager '/api/sites?limit=99999'); check "an enormous limit is accepted" 200 "$code"
node -e "process.exit(Number('$(v '.sites.length')') <= 500 ? 0 : 1)" \
  && ok_ "but capped" "$(v '.sites.length')" \
  || no_ "an unbounded limit was honoured" "$(v '.sites.length')"
code=$(get manager '/api/sites?limit=0'); check "a zero limit is accepted" 200 "$code"
node -e "process.exit(Number('$(v '.sites.length')') > 0 ? 0 : 1)" \
  && ok_ "and falls back to a page rather than nothing" "$(v '.sites.length')" \
  || no_ "a zero limit returned an empty list"
code=$(get manager '/api/sites?limit=-5&offset=-5'); check "negatives are accepted" 200 "$code"
assert "and clamped to the first page" "0" "$(v '.offset')"
code=$(get manager '/api/sites?limit=abc'); check "a non-numeric limit is accepted" 200 "$code"
assert "and falls back to the default page" "60" "$(v '.sites.length')"
code=$(get manager '/api/sites?offset=999999'); check "paging past the end is accepted" 200 "$code"
assert "and comes back empty rather than wrapping" "0" "$(v '.sites.length')"
assert "though it still reports the real count" "$TOTAL" "$(v '.count')"

echo
echo "=== where a practice stands with the phones is a server-side filter ==="
# The Calling tab used to pull the book and sift it in the browser, which made
# "never called" mean "never called, among whatever we happened to download".
code=$(get manager '/api/sites?call_state=uncalled&limit=5'); check "uncalled filters" 200 "$code"
UNCALLED=$(v '.count')
node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
process.exit(o.sites.every(s=>!s.intel_verified_at && !s.do_not_call)?0:1)" \
  && ok_ "and every practice on the page really is uncalled" "$UNCALLED match" \
  || no_ "a called or do-not-call practice came back as uncalled"
code=$(get manager '/api/sites?call_state=assigned&limit=5'); check "assigned filters" 200 "$code"
# An empty result proves nothing: every() on nothing is true. Say so rather
# than booking a pass this fixture never earned.
if [ "$(v '.sites.length')" = "0" ]; then
  ok_ "nothing is assigned in this fixture, so nothing to check" "0 match"
else
  node -e "
  const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
  process.exit(o.sites.every(s=>s.assigned_to)?0:1)" \
    && ok_ "and all of them are assigned to somebody" "$(v '.count') match" \
    || no_ "an unassigned practice came back as assigned"
fi
code=$(get manager '/api/sites?call_state=nonsense&limit=5'); check "an unknown state is ignored" 200 "$code"
assert "rather than filtering to nothing" "$TOTAL" "$(v '.count')"

echo
echo "=== paging does not become a way around the permissions ==="
code=$(get rep '/api/sites?limit=all'); check "a rep may read the list" 200 "$code"
curl -s -o "$J/out" -w '%{http_code}' "$BASE/api/sites?limit=all" > "$J/code"
assert "a stranger may not, however they page" "401" "$(cat "$J/code")"

echo
printf '%s\n' "──────────────────────────────"
printf 'passed %d   failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
