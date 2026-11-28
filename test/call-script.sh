#!/usr/bin/env bash
# What a caller says, on the screen they are already looking at.
#
# The talk track's sibling, for the phone. The thing worth protecting here is
# not the wording — a manager can change every line of it — but the shape:
#
#   Only what is outstanding.  The six questions are keyed to the six things
#                              the call queue tracks, and a practice that has
#                              already answered four should see two. A caller
#                              reading past questions they answered last month
#                              is a caller who stops reading.
#   Editing is a manager's.    Callers read it, managers write it.
#   A save keeps the rest.     The editor is a form; saving one changed line
#                              must not drop the other twenty-five.
#   It is never load-bearing.  A caller with no script can still work the
#                              queue. A missing script must not take the
#                              phones down with it.
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-script; mkdir -p "$J"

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
yes() { if [ "$2" = "true" ]; then printf 'ok    %-58s %s\n' "$1" "${3:-}"; PASS=$((PASS+1));
  else printf 'FAIL  %-58s %s\n' "$1" "${3:-}"; FAIL=$((FAIL+1)); fi; }
# v() prepends "o", so it only takes a path like .asks.name. Anything that is
# a whole expression needs ev(), or it is silently evaluated as nonsense and
# comes back empty — which reads exactly like a field that is missing.
ev() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval(process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }
v() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval('o'+process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }

login manager manager@example.test "$PW"
login caller  caller@example.test "$PW"
login rep     rep@example.test "$PW"

# Start from the wording the app ships with, not from whatever a previous run
# or a hand edit left behind — two of these checks are about that wording.
$PSQL "delete from settings where key='call_track'" >/dev/null
psql -h 127.0.0.1 -p 5433 -U postgres -d "$DB" -q -f migrations/004_defaults.sql >/dev/null 2>&1
# Keep a copy on disk rather than in a shell variable: the script is full of
# apostrophes and em dashes, and passing it through the shell twice mangles it.
curl -s -b "$J/manager.jar" "$BASE/api/call-track" -o "$J/before.json"

echo "=== it is there, and it has the shape the screen expects ==="
code=$(as caller GET /api/call-track); check "a caller can read the script" 200 "$code"
yes "it has an opening line" "$([ -n "$(v '.opener')" ] && echo true)"
assert "a question for each of the six things the queue tracks" "6" "$(ev 'Object.keys(o.asks||{}).length')"
for k in name contact policy days window phone; do
  yes "  $k" "$([ -n "$(v ".asks.$k")" ] && echo true)"
done
assert "a closing line for each door policy" "3" "$(ev 'Object.keys(o.close||{}).length')"
yes "  including one for a practice we know nothing about" \
  "$([ -n "$(v '.close.unknown')" ] && echo true)"
echo "and a line for every outcome the app records:"
for k in gatekeeper callback refused wrong_number voicemail no_answer; do
  yes "  $k" "$([ -n "$(v ".branches.$k")" ] && echo true)"
done
yes "things not to say, with the reason for each" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(Array.isArray(o.avoid) && o.avoid.length>0 && o.avoid.every(a=>a.text&&a.note))")"

echo
echo "=== it is honest about what nobody has answered ==="
# The two questions that come up on every call are the two the pharmacy has
# not settled. A script that invented an answer would be worse than one that
# says so out loud.
yes "the voicemail line still says PLACEHOLDER for the number" \
  "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(/PLACEHOLDER/.test(o.branches.voicemail))")"
yes "and the unconfirmed-numbers warning is in the do-not-say list" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.avoid.some(a=>/confirm/i.test(a.text+a.note)))")"
yes "nothing in it mentions a patient" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const all=JSON.stringify(o);
console.log(!/date of birth[^.]*patient|patient name/i.test(all))")"

echo
echo "=== who may change it ==="
code=$(as caller PUT /api/call-track '{"opener":"hello"}')
check "a caller cannot rewrite it" 403 "$code"
code=$(as rep PUT /api/call-track '{"opener":"hello"}')
check "nor a rep" 403 "$code"
code=$(as manager PUT /api/call-track '{"opener":""}')
check "a script with no opening line is refused" 400 "$code"
code=$(as manager PUT /api/call-track '[]')
check "a list instead of a script is refused" 400 "$code"
code=$(as manager PUT /api/call-track '{"opener":"hi","asks":"not an object"}')
check "questions that are not a set of lines" 400 "$code"
code=$(as manager PUT /api/call-track '{"opener":"hi","avoid":"not a list"}')
check "a do-not-say that is not a list" 400 "$code"

echo
echo "=== changing one line keeps the rest ==="
# The editor is a form, so a save sends everything. If a round trip lost the
# questions, a caller would open their next call to a script with no questions
# in it and nothing would say why.
node -e "
const fs=require('fs');
const o=JSON.parse(fs.readFileSync('$J/before.json','utf8'));
o.branches.voicemail='Hello, this is a test voicemail line.';
fs.writeFileSync('$J/new.json', JSON.stringify(o));"
code=$(curl -s -o "$J/out" -w '%{http_code}' -b "$J/manager.jar" -X PUT \
  -H 'Content-Type: application/json' --data-binary "@$J/new.json" "$BASE/api/call-track")
check "a changed line saves" 200 "$code"
code=$(as caller GET /api/call-track)
assert "  and it is what the caller now reads" "Hello, this is a test voicemail line." \
  "$(v '.branches.voicemail')"
assert "  the six questions are still there" "6" "$(ev 'Object.keys(o.asks||{}).length')"
assert "  so are the closing lines" "3" "$(ev 'Object.keys(o.close||{}).length')"
yes "  and the opening line" "$([ -n "$(v '.opener')" ] && echo true)"

echo
echo "=== a stray field cannot be stored ==="
code=$(as manager PUT /api/call-track '{"opener":"hi","smuggled":"nothing reads this"}')
check "it saves the parts that are real" 200 "$code"
assert "  and drops the rest" "" "$(v '.smuggled')"

echo
echo "=== the phones work without it ==="
# A caller with no script can still work the queue; a caller with no queue
# cannot. So the script must never be the thing that takes the phones down.
#
# A caller's queue is the list they were handed, so give them one — backdated
# a year so the assignment is not overriding any of the queue's own rules.
$PSQL "update sites
          set assigned_to = (select id from users where role = 'caller' order by id limit 1),
              assigned_by = (select id from users where role = 'manager' order by id limit 1),
              assigned_at = now() - interval '365 days'
        where active and not do_not_call and phone is not null
          and intel_verified_at is null
          and id in (select id from sites where active order by id limit 20)" >/dev/null
$PSQL "delete from settings where key='call_track'" >/dev/null
code=$(as caller GET /api/call-track)
check "with no script at all, the endpoint still answers" 200 "$code"
code=$(as caller GET '/api/calls/queue?limit=3')
check "and the queue is unaffected" 200 "$code"
yes "  with practices still in it" "$([ "$(v '.items.length')" -gt 0 ] && echo true)" \
  "$(v '.items.length')"

# Put it back exactly as it was, through the same endpoint rather than by
# hand-quoting JSON into psql.
curl -s -o /dev/null -b "$J/manager.jar" -X PUT -H 'Content-Type: application/json' \
  --data-binary "@$J/before.json" "$BASE/api/call-track"
code=$(as caller GET /api/call-track)
assert "and the real script goes back" "6" "$(ev 'Object.keys(o.asks||{}).length')"

echo
echo "──────────────────────────────"
echo "passed $PASS   failed $FAIL"
[ "$FAIL" -eq 0 ]
