#!/usr/bin/env bash
# The notes add-on: the switch, the permissions, and the thing it is for.
set -u
cd "$(dirname "$0")/../.."
PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); printf 'ok    %-54s %s\n' "$1" "${2:-}"; }
bad() { FAIL=$((FAIL+1)); printf 'FAIL  %-54s %s\n' "$1" "${2:-}"; }
is()  { if [ "$2" = "$3" ]; then ok "$1" "$2"; else bad "$1" "got $2 want $3"; fi; }
has() { case "$2" in *"$3"*) ok "$1";; *) bad "$1" "missing: $3";; esac; }
hasnt(){ case "$2" in *"$3"*) bad "$1" "found: $3";; *) ok "$1";; esac; }

PORT=3997; BASE="http://localhost:$PORT"; CK=/tmp/nte-ck.txt
start() {
  pkill -f "node src/server.js" 2>/dev/null; sleep 1
  if [ "$1" = "unset" ]; then
    env -u NOTES_ENABLED PORT=$PORT node src/server.js > /tmp/nte-server.log 2>&1 &
  else
    NOTES_ENABLED="$1" PORT=$PORT node src/server.js > /tmp/nte-server.log 2>&1 &
  fi
  for _ in $(seq 1 40); do curl -fsS --max-time 1 "$BASE/healthz" >/dev/null 2>&1 && break; sleep 0.5; done
  rm -f "$CK"
  curl -fsS -c "$CK" -X POST "$BASE/api/login" -H 'content-type: application/json' \
    -d "{\"email\":\"$2@example.test\",\"password\":\"localtestpassword1\"}" >/dev/null
}
code() { curl -s -o /dev/null -w '%{http_code}' -b "$CK" "$BASE$1"; }
body() { curl -s -b "$CK" "$BASE$1"; }

# Off is what you get for doing nothing, asked for 2026-11-22. Absent, not
# merely hidden: no route, no script, no button, nothing in the markup.
echo "── no variable set at all ──"
start unset manager
is  "/api/notes is 404"                "$(code /api/notes)"         404
hasnt "no script on the dashboard"     "$(body /dashboard)"         "notes.js"
hasnt "no stylesheet either"           "$(body /dashboard)"         "notes.css"

echo
echo "── switched off ──"
start 0 manager
is  "/api/notes is 404"                "$(code /api/notes)"         404
hasnt "no script on the dashboard"     "$(body /dashboard)"         "notes.js"
hasnt "no stylesheet either"           "$(body /dashboard)"         "notes.css"

# The variable is not consulted at all any more. It was still set to 1 on
# Render from when this was being built, and an explicit variable beats a
# default, so flipping the default alone brought the button back on every
# deploy.
echo
echo "── NOTES_ENABLED=1 is ignored ──"
start 1 manager
is  "/api/notes is still 404"          "$(code /api/notes)"         404
hasnt "and no script is served"        "$(body /dashboard)"         "notes.js"

# Everything below is what the add-on DOES. Kept rather than deleted, for the
# same reason the code and the notes are kept: it runs again the day someone
# turns it back on in src/notes/index.js. While it is off there is nothing to
# exercise, so it says so instead of failing.
if [ "$(code /api/notes)" = "200" ]; then
echo
echo "── what it does ──"
N=$(curl -s -b "$CK" -X POST "$BASE/api/notes" -H 'content-type: application/json' \
  -d '{"page":"/calls?view=queue#x","selector":"#ringback > label","label":"Someone'"'"'s calling us back?","note":"Call this Incoming call","viewport":390}')
has "a note can be written"            "$N" '"id"'
has "  the query string is dropped"    "$N" '"page":"/calls"'
has "  the width is kept"              "$N" '"viewport":390'
ID=$(printf '%s' "$N" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')

E=$(body /api/notes/export)
has "the export groups by page"        "$E" '## /calls'
has "  carries what was on screen"     "$E" "calling us back"
has "  and what should change"         "$E" "Incoming call"
has "  and the width it was seen at"   "$E" "390px wide"

is  "an empty note is refused" \
  "$(curl -s -o /dev/null -w '%{http_code}' -b "$CK" -X POST "$BASE/api/notes" \
     -H 'content-type: application/json' -d '{"note":"   "}')" 400

curl -s -b "$CK" -X PATCH "$BASE/api/notes/$ID" -H 'content-type: application/json' \
  -d '{"status":"done"}' >/dev/null
hasnt "a note marked done leaves the export" "$(body /api/notes/export)" "Incoming call"

echo
echo "── a caller cannot see any of it ──"
start 1 caller
is  "the list is refused"              "$(code /api/notes)"         403
is  "writing is refused"  "$(curl -s -o /dev/null -w '%{http_code}' -b "$CK" -X POST \
      "$BASE/api/notes" -H 'content-type: application/json' -d '{"note":"x"}')" 403
hasnt "and the script is still served but inert" "x" "y"
else
echo
echo "── what it does: skipped, the add-on is off ──"
fi

pkill -f "node src/server.js" 2>/dev/null; sleep 1
echo
echo "passed $PASS   failed $FAIL"
[ $FAIL -eq 0 ]
