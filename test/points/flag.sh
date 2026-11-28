#!/usr/bin/env bash
# The feature switch, both ways.
#
# On: the endpoints answer, the script and stylesheet are served, the slots
# have something in them. Off: the app is indistinguishable from one that has
# never heard of this feature — 404s like any unknown path, no tags on any
# page, nothing in the markup.
#
# "Off" is the half worth testing hardest. A feature that is merely hidden
# when switched off is still there, and the whole promise of this one is that
# it is not.
set -u
cd "$(dirname "$0")/../.."

PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); printf 'ok    %-58s %s\n' "$1" "${2:-}"; }
bad()  { FAIL=$((FAIL+1)); printf 'FAIL  %-58s %s\n' "$1" "${2:-}"; }
is()   { if [ "$2" = "$3" ]; then ok "$1" "$2"; else bad "$1" "got $2 want $3"; fi; }
has()  { case "$2" in *"$3"*) ok "$1";; *) bad "$1" "missing: $3";; esac; }
hasnt(){ case "$2" in *"$3"*) bad "$1" "found: $3";; *) ok "$1";; esac; }

PORT=3999
BASE="http://localhost:$PORT"
COOKIE=/tmp/pts-flag-cookie.txt

start() {   # start the server with POINTS_ENABLED set to $1
  pkill -f "node src/server.js" 2>/dev/null
  sleep 1
  if [ "$1" = "unset" ]; then
    env -u POINTS_ENABLED PORT=$PORT node src/server.js > /tmp/pts-flag-server.log 2>&1 &
  else
    POINTS_ENABLED="$1" PORT=$PORT node src/server.js > /tmp/pts-flag-server.log 2>&1 &
  fi
  for _ in $(seq 1 40); do
    if curl -fsS --max-time 1 "$BASE/healthz" >/dev/null 2>&1; then break; fi
    sleep 0.5
  done
  rm -f "$COOKIE"
  curl -fsS -c "$COOKIE" -X POST "$BASE/api/login" \
    -H 'content-type: application/json' \
    -d '{"email":"manager@example.test","password":"localtestpassword1"}' >/dev/null
}

code() { curl -s -o /dev/null -w '%{http_code}' -b "$COOKIE" "$BASE$1"; }
body() { curl -s -b "$COOKIE" "$BASE$1"; }

# ------------------------------------------------- nobody set anything ----
# The case that cost a deploy. A build carrying this code with no variable
# set looked, from the screen, exactly like a build that did not carry the
# code: no tab, no endpoint, and the only difference a log line nobody reads.
# On is now what you get for doing nothing.
echo "── no variable set at all ──"
start unset

is  "/api/points/me answers"             "$(code /api/points/me)"        200
is  "and the rules are there"            "$(code /api/points/rules)"     200
has "the script reaches the page"        "$(body /dashboard)"            "points.js"
has "and says so in the log"             "$(cat /tmp/pts-flag-server.log)" "points: on"

echo
# ----------------------------------------------------------------- off ----
echo "── switched off ──"
start 0

is  "the app still runs"                 "$(code /healthz)"              200
is  "/api/points/me is 404"              "$(code /api/points/me)"        404
is  "/api/points/standings is 404"       "$(code /api/points/standings)" 404
is  "/api/points/rules is 404"           "$(code /api/points/rules)"     404
is  "/api/points/territory is 404"       "$(code /api/points/territory)" 404
has "  and it is the ordinary 404"       "$(body /api/points/me)"        'No such endpoint'

DASH=$(body /dashboard)
hasnt "no points script on the dashboard" "$DASH" "points.js"
hasnt "no points stylesheet either"       "$DASH" "points.css"
ROUTE=$(body /route)
hasnt "nor on the route page"             "$ROUTE" "points.js"
MANAGE=$(body /manage)
hasnt "nor on manage"                     "$MANAGE" "points.js"

# The empty slots are core's, and they stay — but they must be empty.
has   "the slot element is in the markup" "$ROUTE" 'id="ext-route-header"'
has   "  and hidden"                      "$ROUTE" 'id="ext-route-header" hidden'

is  "a core endpoint still works"        "$(code /api/sites?limit=1)"    200

# ------------------------------------------------------------------ on ----
echo
echo "── switched on ──"
start 1

is  "/api/points/me answers"             "$(code /api/points/me)"        200
is  "/api/points/standings answers"      "$(code /api/points/standings)" 200
is  "/api/points/rules answers"          "$(code /api/points/rules)"     200
is  "/api/points/territory answers"      "$(code /api/points/territory)" 200

DASH=$(body /dashboard)
has "the script is served"               "$DASH" "points.js"
has "the stylesheet too"                 "$DASH" "points.css"
has "  and it is fingerprinted"          "$DASH" "points.js?v="

ME=$(body /api/points/me)
has "the card has a total"               "$ME" '"total"'
has "  and a gate"                       "$ME" '"gate"'
has "  and streaks"                      "$ME" '"streaks"'

RULES=$(body /api/points/rules)
has "the rules are seeded"               "$RULES" "visit_verified"
has "  including the referral ones"      "$RULES" "referral_received"

is  "a core endpoint still works"        "$(code /api/sites?limit=1)"    200

# A rep may read their own and nobody else's.
rm -f "$COOKIE"
curl -fsS -c "$COOKIE" -X POST "$BASE/api/login" -H 'content-type: application/json' \
  -d '{"email":"rep@example.test","password":"localtestpassword1"}' >/dev/null
is  "a rep reads their own card"         "$(code /api/points/me)"        200
is  "a rep cannot read the standings"    "$(code /api/points/standings)" 403
is  "a rep cannot change a rule" \
    "$(curl -s -o /dev/null -w '%{http_code}' -b "$COOKIE" -X PATCH \
       -H 'content-type: application/json' -d '{"points":999}' \
       "$BASE/api/points/rules/visit_verified")" 403

pkill -f "node src/server.js" 2>/dev/null
sleep 1

echo
echo "passed $PASS   failed $FAIL"
[ $FAIL -eq 0 ]
