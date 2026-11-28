#!/usr/bin/env bash
# The three things around calling that are not the caller's own screen:
# handing out a batch, what the manager sees, and where everybody else goes
# when something breaks.
#
# Handing out a batch replaces ticking forty checkboxes across three pages of
# a list, where the one you missed looked exactly like the one you meant to
# leave out. It takes criteria rather than ids and previews before it writes,
# the same shape as giving a rep a month of routes.
#
# The manager's view used to be activity — dials, people, percentages of a
# file filled in — all of which can climb for a month while nothing useful
# comes out. What is pinned here is the output: appointments, practices worth
# a visit, names to ask for, call-backs owed, and the practices that are
# quietly stuck.
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-cm; mkdir -p "$J"

login() { curl -s -c "$J/$1.jar" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$2\",\"password\":\"$3\"}" "$BASE/api/login" >/dev/null; }
get() { curl -s -o "$J/out" -w '%{http_code}' -b "$J/$1.jar" "$BASE$2"; }
post() { curl -s -o "$J/out" -w '%{http_code}' -b "$J/$1.jar" -X POST \
  -H 'Content-Type: application/json' -d "$3" "$BASE$2"; }
check() { if [ "$2" = "$3" ]; then printf 'ok    %-58s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-58s got %s want %s\n' "$1" "$3" "$2"; cut -c1-200 "$J/out" | head -2; FAIL=$((FAIL+1)); fi; }
assert() { if [ "$2" = "$3" ]; then printf 'ok    %-58s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-58s got "%s" want "%s"\n' "$1" "$3" "$2"; FAIL=$((FAIL+1)); fi; }
ev() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval(process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }
has() { if grep -qE "$2" "$1"; then echo true; else echo false; fi; }

login manager manager@example.test "$PW"
login caller  caller@example.test "$PW"
login rep     rep@example.test "$PW"
login owner   owner@example.test "$PW"

CALLER=$($PSQL "select id from users where email='caller@example.test'")
REP=$($PSQL "select id from users where email='rep@example.test'")

cleanup() {
  $PSQL "update sites set assigned_to=null, assigned_by=null, assigned_at=null,
           assign_note=null, assign_due=null where assigned_to is not null;
         delete from notifications;" >/dev/null 2>&1
}
cleanup
trap cleanup EXIT

echo "=== handing out a batch: look before you commit ==="
code=$(post manager /api/calls/assign/bulk \
  "{\"user_id\":$CALLER,\"count\":20,\"call_state\":\"uncalled\",\"preview\":true}")
check "a manager can preview a batch" 200 "$code"
assert "it says how many matched" "true" "$(ev "o.matched > 20")"
assert "and how many it would take" "20" "$(ev "o.picked")"
assert "naming who they would go to" "Nora Caller" "$(ev "o.to.name")"
assert "it lists them, so the pick can be checked" "20" "$(ev "o.sites.length")"
# The whole point of a preview.
assert "and nothing was actually handed over" "0" "$(ev "o.assigned")"
assert "nothing in the database either" "0" \
  "$($PSQL "select count(*) from sites where assigned_to is not null")"

echo
echo "=== then commit ==="
code=$(post manager /api/calls/assign/bulk \
  "{\"user_id\":$CALLER,\"count\":20,\"call_state\":\"uncalled\",\"note\":\"Before Friday\"}")
check "the batch goes over" 200 "$code"
assert "twenty of them" "20" "$(ev "o.assigned")"
assert "and the database agrees" "20" \
  "$($PSQL "select count(*) from sites where assigned_to = $CALLER")"
# The caller must find out, the same as for a route.
assert "the caller is told once, not twenty times" "1" \
  "$($PSQL "select count(*) from notifications where user_id = $CALLER")"
assert "and the notice names the number" "t" \
  "$($PSQL "select title like '%20 offices%' from notifications where user_id = $CALLER limit 1")"
assert "carrying the manager's note" "t" \
  "$($PSQL "select body like '%Before Friday%' from notifications where user_id = $CALLER limit 1")"

echo
echo "=== a batch is work somebody can actually do ==="
# Nothing to dial is not work: handing over a practice with no number is
# handing somebody a dead end to work out for themselves.
assert "every practice handed over has a phone number" "0" \
  "$($PSQL "select count(*) from sites where assigned_to = $CALLER and phone is null")"
assert "and none of them asked not to be called" "0" \
  "$($PSQL "select count(*) from sites where assigned_to = $CALLER and do_not_call")"
# Highest-scoring first, so a batch that only half gets worked was still the
# right half.
assert "they are the highest-scoring that matched" "true" "$(ev "
  const picked = o.sites.map(s => s.score);
  picked.every((v, i) => i === 0 || picked[i-1] >= v)")"
cleanup

echo
echo "=== it will not take somebody else's work ==="
OTHER=$($PSQL "select id from sites where active and phone is not null
               and intel_verified_at is null order by id limit 1")
$PSQL "update sites set assigned_to = $REP, assigned_at = now() where id = $OTHER" >/dev/null
code=$(post manager /api/calls/assign/bulk \
  "{\"user_id\":$CALLER,\"count\":50,\"call_state\":\"uncalled\",\"preview\":true}")
assert "a practice already on someone's list is skipped" "false" \
  "$(ev "o.sites.some(s => s.id === $OTHER)")"
$PSQL "update sites set assigned_to=null, assigned_at=null where id=$OTHER" >/dev/null

echo
echo "=== and it refuses what it cannot do ==="
code=$(post manager /api/calls/assign/bulk "{\"count\":10,\"preview\":false}")
check "no caller named" 400 "$code"
code=$(post manager /api/calls/assign/bulk "{\"user_id\":$REP,\"count\":10}")
check "handing calls to a rep" 400 "$code"
assert "and says why in words" "true" "$(ev "/not a caller/i.test(o.error)")"
code=$(post manager /api/calls/assign/bulk \
  "{\"user_id\":$CALLER,\"count\":10,\"due\":\"next tuesday\"}")
check "a date that is not a date" 400 "$code"
code=$(post caller /api/calls/assign/bulk "{\"user_id\":$CALLER,\"count\":10}")
check "a caller cannot hand work to themselves" 403 "$code"
code=$(post rep /api/calls/assign/bulk "{\"user_id\":$CALLER,\"count\":10}")
check "nor can a rep" 403 "$code"
code=$(curl -s -o "$J/out" -w '%{http_code}' -X POST -H 'Content-Type: application/json' \
  -d '{}' "$BASE/api/calls/assign/bulk")
check "nor a stranger" 401 "$code"
cleanup

echo
echo "=== what the manager sees about the phones ==="
code=$(get manager /api/calls/stats)
check "a manager can read it" 200 "$code"
# Output, not activity. These are the numbers worth judging a week by.
assert "appointments ahead" "true" "$(ev "Number.isInteger(o.produced.appointments_ahead)")"
assert "practices marked worth a visit" "true" "$(ev "Number.isInteger(o.produced.leads_open)")"
assert "names learned this month" "true" "$(ev "Number.isInteger(o.produced.contacts_30d)")"
assert "call-backs owed" "true" "$(ev "Number.isInteger(o.produced.callbacks_due)")"
assert "where the dials went" "true" "$(ev "Array.isArray(o.mix)")"
assert "practices that never answer" "true" "$(ev "Array.isArray(o.resisting)")"
assert "numbers known to be wrong" "true" "$(ev "Array.isArray(o.bad_numbers)")"
assert "and who is sitting on assigned work" "true" "$(ev "Array.isArray(o.assigned)")"
# Per-caller, enough to tell a bad week from a bad list.
assert "each caller has a month's dials" "true" \
  "$(ev "o.by_caller.every(c => Number.isInteger(c.month))")"
assert "and how often somebody answered" "true" \
  "$(ev "o.by_caller.every(c => Number.isInteger(c.answered_month))")"
assert "and what they booked" "true" \
  "$(ev "o.by_caller.every(c => Number.isInteger(c.booked_month))")"

echo
echo "=== a wrong number is reported rather than vanishing ==="
# A wrong number takes a practice out of the queue silently — there is nothing
# to dial — so without this they disappear and nobody notices for a quarter.
WN=$($PSQL "select id from sites where active and phone is not null order by id desc limit 1")
$PSQL "delete from calls where site_id=$WN;
       insert into calls (site_id, user_id, outcome) values ($WN, $CALLER, 'wrong_number')" >/dev/null
code=$(get manager /api/calls/stats)
assert "it shows up on the manager's screen" "true" "$(ev "o.bad_numbers.some(x => x.id === $WN)")"
# ...and stops being reported once somebody fixes it.
$PSQL "insert into calls (site_id, user_id, outcome) values ($WN, $CALLER, 'reached')" >/dev/null
code=$(get manager /api/calls/stats)
assert "and drops off once the number works" "false" "$(ev "o.bad_numbers.some(x => x.id === $WN)")"
$PSQL "delete from calls where site_id=$WN;
       update sites set intel_verified_at=null, intel_by=null where id=$WN" >/dev/null

echo
echo "=== only a manager sees any of it ==="
for r in caller rep owner; do
  code=$(post $r /api/calls/assign/bulk "{\"user_id\":$CALLER,\"count\":5,\"preview\":true}")
  check "$r cannot preview a batch" 403 "$code"
done

echo
echo "=== somewhere to go when it breaks ==="
# For everybody whose job is not running the place. A manager and an owner
# have the Health tab under Manage, which is this and a great deal more.
for r in caller rep; do
  code=$(get $r /help); check "a $r can open Help" 200 "$code"
done
code=$(get manager /help)
check "a manager can too, to see what their staff see" 200 "$code"
code=$(curl -s -o "$J/out" -w '%{http_code}' "$BASE/help")
check "but a stranger cannot" 302 "$code"

# Who to ring comes with the page, set under Manage, not from a request the
# broken app might not be able to make.
curl -s -b "$J/caller.jar" -o "$J/help" "$BASE/api/account.js"
assert "it ends at the owner by name" "true" "$(has "$J/help" "Olive Owner")"
assert "with a number that can be dialed" "true" "$(has "$J/help" "555-0100")"
# The number is the point of the page, so it must not depend on a request
# the broken app might fail: it arrives with the page itself, served from
# memory, and the card is drawn without asking the server for anything.
curl -s -o "$J/helpjs" "$BASE/static/js/help.js"
assert "drawn from what came with the page" "true" \
  "$(has "$J/helpjs" "const OWNER")"
assert "and it hands over the error code to quote" "true" "$(has "$J/helpjs" "recentRefs")"

# The tab itself: the three working roles get it, the two who run the place
# get the Health tab instead.
curl -s -o "$J/common" "$BASE/static/js/common.js"
assert "the Help tab is in the nav" "true" "$(has "$J/common" "label: 'Help'")"
code=$(get caller /api/me)
assert "a caller is given the permission for it" "true" "$(ev "o.can.includes('help')")"
code=$(get rep /api/me)
assert "so is a rep" "true" "$(ev "o.can.includes('help')")"
code=$(get manager /api/me)
assert "a manager is not, so gets no second place to look" "false" "$(ev "o.can.includes('help')")"
code=$(get owner /api/me)
assert "nor an owner" "false" "$(ev "o.can.includes('help')")"

echo
printf '%s\n' "──────────────────────────────"
printf 'passed %d   failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
