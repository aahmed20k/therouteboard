#!/usr/bin/env bash
# Per-person interface settings, and the two rules that keep them from
# stranding anyone:
#
#   a start page you cannot open is not a start page — a role change would
#   otherwise drop somebody on a 403 every time they sign in
#   the page you start on can never be hidden, or there is no way back to it
#
# Everything here is display-only, so a bad value is cosmetic rather than a
# security problem. It is still rejected, because the front end switches on
# these values and an unknown one would silently do nothing.
set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
PASS=0; FAIL=0
J=/tmp/rb-prefs; mkdir -p "$J"

login() { curl -s -c "$J/$1.jar" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$2\",\"password\":\"$3\"}" "$BASE/api/login" >/dev/null; }
as() { local r=$1 m=$2 p=$3 b=${4:-}
  if [ -n "$b" ]; then
    curl -s -o "$J/out" -w '%{http_code}' -b "$J/$r.jar" -X "$m" \
      -H 'Content-Type: application/json' -d "$b" "$BASE$p"
  else
    curl -s -o "$J/out" -w '%{http_code}' -b "$J/$r.jar" -X "$m" "$BASE$p"
  fi; }
lands() { curl -s -o /dev/null -w '%{redirect_url}' -b "$J/$1.jar" "$BASE/" | sed "s|$BASE||"; }
check() { if [ "$2" = "$3" ]; then printf 'ok    %-56s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-56s got %s want %s\n' "$1" "$3" "$2"; cut -c1-200 "$J/out" | head -2; echo; FAIL=$((FAIL+1)); fi; }
assert() { if [ "$2" = "$3" ]; then printf 'ok    %-56s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-56s got "%s" want "%s"\n' "$1" "$3" "$2"; FAIL=$((FAIL+1)); fi; }
v() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval('o'+process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }

for r in manager rep owner caller intake; do login "$r" "$r@example.test" "$PW"; done
reset_prefs() { as "$1" PUT /api/me/prefs \
  '{"start":"auto","density":"comfortable","text":"normal","hidden_tabs":[]}' >/dev/null; }
for r in manager rep owner caller intake; do reset_prefs "$r"; done

echo "=== where each role starts, left alone ==="
assert "a manager opens on the dashboard"  "/dashboard" "$(lands manager)"
assert "an owner too"                      "/dashboard" "$(lands owner)"
assert "a rep on their route"              "/route"     "$(lands rep)"
assert "a caller on the calls"             "/calls"     "$(lands caller)"
assert "intake on the referrals"           "/intake"    "$(lands intake)"

echo
echo "=== choosing your own ==="
code=$(as manager PUT /api/me/prefs '{"start":"/sites","density":"compact","text":"large"}')
check "a manager can set their own" 200 "$code"
assert "and it comes back" "/sites" "$(v '.prefs.start')"
assert "with the rest kept" "compact" "$(v '.prefs.density')"
assert "they land there now" "/sites" "$(lands manager)"
as manager GET /api/me >/dev/null
assert "/api/me carries them for the page to apply" "large" "$(v '.prefs.text')"
assert "and the choices it may offer" "true" "$(v '.pref_options.density.length >= 2')"

echo
echo "=== a start page you cannot open is not a start page ==="
code=$(as rep PUT /api/me/prefs '{"start":"/manage"}')
check "a rep may ask for Manage" 200 "$code"
assert "but is sent to their route anyway" "/route" "$(lands rep)"
code=$(as caller PUT /api/me/prefs '{"start":"/dashboard"}')
check "a caller may ask for the dashboard" 200 "$code"
assert "and still lands on the calls" "/calls" "$(lands caller)"

echo
echo "=== the page you start on is never hidden ==="
as manager PUT /api/me/prefs '{"start":"/sites","hidden_tabs":["/sites","/calls"]}' >/dev/null
assert "the start page drops out of the hidden list" "/calls" "$(v '.prefs.hidden_tabs.join(",")')"
assert "so there is always a way back to it" "false" \
  "$(v '.prefs.hidden_tabs.includes("/sites")')"

echo
echo "=== only the choices on the list ==="
code=$(as manager PUT /api/me/prefs '{"text":"enormous"}');      check "an invented text size" 400 "$code"
code=$(as manager PUT /api/me/prefs '{"density":"airy"}');       check "an invented density" 400 "$code"
code=$(as manager PUT /api/me/prefs '{"start":"/admin"}');       check "a page that does not exist" 400 "$code"
code=$(as manager PUT /api/me/prefs '{"hidden_tabs":"/sites"}'); check "hidden_tabs that is not a list" 400 "$code"
code=$(as manager PUT /api/me/prefs '{"hidden_tabs":["/secret"]}'); check "a tab that is not a tab" 400 "$code"
as manager GET /api/me >/dev/null
assert "and none of that was saved" "/sites" "$(v '.prefs.start')"

echo
echo "=== they are yours alone ==="
as manager PUT /api/me/prefs '{"text":"large"}' >/dev/null
as rep GET /api/me >/dev/null
assert "one person's size does not reach another" "normal" "$(v '.prefs.text')"
code=$(curl -s -o "$J/out" -w '%{http_code}' -X PUT "$BASE/api/me/prefs" \
  -H 'Content-Type: application/json' -d '{"text":"large"}')
check "and a stranger cannot set anyone's" 401 "$code"

for r in manager rep owner caller intake; do reset_prefs "$r"; done
echo
echo "────────────────────────────────"
echo "passed $PASS   failed $FAIL"
[ "$FAIL" -eq 0 ] || exit 1
