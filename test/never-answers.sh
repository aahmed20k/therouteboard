#!/usr/bin/env bash
# Practices that never answer the phone.
#
# A caller works a queue of a few hundred practices. One of them never picks
# up: voicemail, voicemail, no answer, and the cooldown puts it back in the
# list three days later for the next person to try the same thing. Over a
# quarter that is twenty dials into an empty room, and nobody ever decides
# anything about it.
#
# Three unanswered calls in a row is the point where the phone has been given
# a fair go. The practice stops being called and becomes a manager's decision:
# look up a better number, send a rep to the door, or say keep dialing.
#
# The two rules that matter most here, and the two that are easiest to get
# wrong:
#
#   in a row     somebody picking up resets the count. Three voicemails
#                spread over a year with conversations in between is not a
#                practice that never answers.
#
#   forgiveness  clearing the flag has to forgive the history. If the old
#                calls still counted, the next unanswered call would re-flag
#                it instantly and "clear" would do nothing at all.
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-na; mkdir -p "$J"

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
v() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval('o'+process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }

CALLER_EMAIL=caller@example.test
HAS=$($PSQL "select count(*) from users where email = '$CALLER_EMAIL'")
if [ "$HAS" = "0" ]; then
  node scripts/add-user.js "$CALLER_EMAIL" "Nora Caller" caller "$PW" >/dev/null 2>&1
fi

login caller  "$CALLER_EMAIL" "$PW"
login manager manager@example.test "$PW"
login rep     rep@example.test "$PW"
login owner   owner@example.test "$PW"
login intake  intake@example.test "$PW"

MGR=$($PSQL "select id from users where email='manager@example.test'")
REP=$($PSQL "select id from users where email='rep@example.test'")

# Two practices this suite owns. Taken from the quiet end of the list — lowest
# ids with a usable number — so they are not the ones the queue-ordering
# suites pick, which take the top of the territory by prescriber count.
read -r A B <<<"$($PSQL "select string_agg(id::text,' ' order by id)
  from (select id from sites where active and phone is not null
        order by id limit 2) t")"

# Notifications are shared, so only ones this suite caused may be counted.
NOTE0=$($PSQL "select coalesce(max(id),0) from notifications")

clean() {
  $PSQL "delete from calls where site_id in ($A,$B);
         delete from visits where site_id in ($A,$B) and user_id = $REP;
         -- a half-finished encounter left behind by a crashed run would make
         -- every begin below a 409
         delete from visits where user_id = $REP and status = 'in_progress';
         update sites set discovery_flagged_at=null, discovery_flag_tries=null,
           discovery_cleared_at=null, discovery_cleared_by=null,
           intel_verified_at=null, intel_by=null, do_not_call=false,
           visit_policy='unknown', assign_note=null, assign_due=null,
           -- a caller's queue is the list they were given, so these have to be
           -- on it to be in it. Backdated a year so the assignment is never
           -- the newer fact: a fresh assignment deliberately overrides the
           -- cooldown and the no-answer limit, which is not what is tested here.
           assigned_to = (select id from users where email = '$CALLER_EMAIL'),
           assigned_by = (select id from users where role = 'manager' order by id limit 1),
           assigned_at = now() - interval '365 days'
         where id in ($A,$B);" >/dev/null 2>&1
}
clean
trap clean EXIT

ring() { as caller POST /api/calls "{\"site_id\":$1,\"outcome\":\"$2\"}" >/dev/null; }
flag() { $PSQL "select coalesce(discovery_flagged_at::text,'-') from sites where id = $1"; }
flagged() { $PSQL "select discovery_flagged_at is not null from sites where id = $1"; }
# The cooldown is not what is being tested here, and three calls in one morning
# is exactly what a real caller cannot do. Age them instead.
backdate() { $PSQL "update calls set called_at = called_at - interval '$2 days'
                    where site_id = $1" >/dev/null; }

echo "=== two unanswered calls are not three ==="
ring "$A" voicemail; backdate "$A" 8
assert "one voicemail does not flag it" "f" "$(flagged "$A")"
ring "$A" no_answer; backdate "$A" 4
assert "two in a row still does not" "f" "$(flagged "$A")"
code=$(as caller GET "/api/calls/queue?limit=500")
check "the queue loads" 200 "$code"
assert "and the practice is still in it" "true" \
  "$(v ".items.some(i=>i.site_id===$A)")"

echo
echo "=== the third one stops the calling ==="
code=$(as caller POST /api/calls "{\"site_id\":$A,\"outcome\":\"no_answer\"}")
check "the third unanswered call logs" 201 "$code"
assert "  and the caller is told why it will stop" "true" "$(v ".flagged_for_visit")"
assert "  with the count that did it" "3" "$(v ".unanswered_in_a_row")"
assert "the practice is flagged" "t" "$(flagged "$A")"
assert "and how many tries it took is kept" "3" \
  "$($PSQL "select coalesce(discovery_flag_tries,0) from sites where id = $A")"

code=$(as caller GET "/api/calls/queue?limit=500")
assert "it is out of the queue" "false" "$(v ".items.some(i=>i.site_id===$A)")"
assert "and counted, not silently dropped" "true" "$(v ".skipped.needs_visit >= 1")"

echo
echo "=== the manager hears about it ==="
assert "a notice went to the manager" "1" \
  "$($PSQL "select count(*) from notifications
             where id > $NOTE0 and user_id = $MGR and kind = 'needs_visit'")"
assert "  and it names the practice" "t" \
  "$($PSQL "select exists(select 1 from notifications n
             where n.id > $NOTE0 and n.user_id = $MGR and n.kind = 'needs_visit'
               and n.title like '%' || (select name from sites where id = $A) || '%')")"
# It is about a practice, not about a caller. Naming the person who happened
# to dial it, or counting their work, is the thing the Anti-Kickback note in
# src/attribution.js keeps out of this app.
assert "  and does not name the caller" "f" \
  "$($PSQL "select coalesce(bool_or(n.title || ' ' || coalesce(n.body,'')
                     like '%' || u.name || '%'), false)
             from notifications n join users u on u.email = '$CALLER_EMAIL'
            where n.id > $NOTE0 and n.kind = 'needs_visit'")"
assert "  and says nothing about referrals" "f" \
  "$($PSQL "select coalesce(bool_or(body ilike '%referral%'), false)
             from notifications where id > $NOTE0 and kind = 'needs_visit'")"

echo
echo "=== who sees the list, and who can clear it ==="
code=$(as manager GET /api/calls/discovery)
check "a manager has the list" 200 "$code"
assert "  with the practice on it" "true" "$(v ".some(x=>x.id===$A)")"
assert "  and when it was flagged" "true" \
  "$(v ".filter(x=>x.id===$A).every(x=>!!x.flagged_at)")"
check "an owner can look" 200 "$(as owner GET /api/calls/discovery)"
check "the caller can look too" 200 "$(as caller GET /api/calls/discovery)"
check "a rep cannot" 403 "$(as rep GET /api/calls/discovery)"
check "nor intake" 403 "$(as intake GET /api/calls/discovery)"
check "nor a stranger" 401 \
  "$(curl -s -o "$J/out" -w '%{http_code}' "$BASE/api/calls/discovery")"

check "a caller cannot clear the flag" 403 \
  "$(as caller POST "/api/sites/$A/discovery/clear" '{}')"
check "nor a rep" 403 "$(as rep POST "/api/sites/$A/discovery/clear" '{}')"
check "nor an owner, who only watches" 403 \
  "$(as owner POST "/api/sites/$A/discovery/clear" '{}')"
assert "  and it is still flagged" "t" "$(flagged "$A")"

echo
echo "=== clearing it, and meaning it ==="
# Age the three calls first. Clearing the flag does not lift the ordinary
# cooldown — a practice called an hour ago is still a practice called an hour
# ago — and a manager who wants it dialed today assigns it instead.
backdate "$A" 5
code=$(as manager POST "/api/sites/$A/discovery/clear" '{}')
check "the manager says keep dialing" 200 "$code"
assert "the flag is gone" "f" "$(flagged "$A")"
assert "and who cleared it is recorded" "$MGR" \
  "$($PSQL "select coalesce(discovery_cleared_by,0) from sites where id = $A")"
code=$(as caller GET "/api/calls/queue?limit=500")
assert "it is back in the queue" "true" "$(v ".items.some(i=>i.site_id===$A)")"

# This is the whole point of the clear. The three old calls are still in the
# history; if they still counted, one more voicemail would re-flag it and the
# manager's decision would have lasted ten seconds.
code=$(as caller POST /api/calls "{\"site_id\":$A,\"outcome\":\"voicemail\"}")
check "one more unanswered call after clearing" 201 "$code"
assert "  does not flag it again" "false" "$(v ".flagged_for_visit")"
assert "  and the count starts over" "1" "$(v ".unanswered_in_a_row")"
assert "the practice is still callable" "f" "$(flagged "$A")"
# Nothing is backdated from here on. Ageing a call moves it behind the moment
# the flag was cleared, which is exactly the boundary under test.
ring "$A" no_answer
assert "two after the clear is still not three" "f" "$(flagged "$A")"
ring "$A" no_answer
assert "three after the clear flags it again" "t" "$(flagged "$A")"

echo
echo "=== undoing the third call undoes the flag ==="
# One tap logs a no-answer, which is the point of the screen, and one tap also
# logs the wrong thing. A mis-tap must not hand a practice to a manager.
clean
ring "$A" no_answer; backdate "$A" 9
ring "$A" voicemail; backdate "$A" 5
code=$(as caller POST /api/calls "{\"site_id\":$A,\"outcome\":\"no_answer\"}")
check "the third call lands" 201 "$code"
CALL=$(v ".id")
assert "  and flags the practice" "t" "$(flagged "$A")"
code=$(as caller DELETE "/api/calls/$CALL")
check "the caller undoes it" 200 "$code"
assert "the flag comes down with the call" "f" "$(flagged "$A")"
# Not forgiven, though. The two real unanswered calls still count, so the next
# one puts it straight back — an undo is a mis-tap, not a decision.
assert "  and nothing was forgiven" "" \
  "$($PSQL "select coalesce(discovery_cleared_at::text,'') from sites where id = $A")"
code=$(as caller POST /api/calls "{\"site_id\":$A,\"outcome\":\"no_answer\"}")
assert "  so the next unanswered call is still the third" "3" "$(v ".unanswered_in_a_row")"
assert "  and flags it again" "t" "$(flagged "$A")"

echo
echo "=== somebody picking up resets the count ==="
clean
ring "$B" no_answer;  backdate "$B" 30
ring "$B" voicemail;  backdate "$B" 25
# Reception counts. Being told the office is shut to callers is an answer.
ring "$B" gatekeeper; backdate "$B" 24
ring "$B" no_answer;  backdate "$B" 10
ring "$B" voicemail;  backdate "$B" 5
assert "five calls, four unanswered, nobody flagged" "f" "$(flagged "$B")"
code=$(as caller POST /api/calls "{\"site_id\":$B,\"outcome\":\"no_answer\"}")
assert "  and the streak counts from the voice, not the start" "3" "$(v ".unanswered_in_a_row")"
assert "the third since reception does flag it" "t" "$(flagged "$B")"

echo
echo "=== a visit is the other way out ==="
# "Not called again until it is visited" — so a rep standing in the office has
# to lift it, without anybody remembering to.
code=$(as rep POST /api/encounters "{\"site_id\":$B}")
check "the rep begins an encounter" 201 "$code"
ENC=$(v ".encounter.id")
assert "  and the flag is still up while they are inside" "t" "$(flagged "$B")"
code=$(as rep POST "/api/encounters/$ENC/end" \
  '{"outcome":"staff","debrief":{"how_it_went":"Well","practice_stance":"interested"}}')
check "they finish the debrief" 200 "$code"
assert "the flag is lifted by the visit" "f" "$(flagged "$B")"
assert "and the visit is what cleared it" "$REP" \
  "$($PSQL "select coalesce(discovery_cleared_by,0) from sites where id = $B")"

# An office that was shut is not a practice that was visited: nobody was
# spoken to, which is the same reason a closed visit does not reset the
# visit clock anywhere else in the app.
clean
ring "$B" no_answer; backdate "$B" 20
ring "$B" no_answer; backdate "$B" 10
ring "$B" no_answer
assert "flagged again for the closed-door case" "t" "$(flagged "$B")"
as rep POST /api/encounters "{\"site_id\":$B}" >/dev/null
ENC=$(v ".encounter.id")
code=$(as rep POST "/api/encounters/$ENC/end" \
  '{"outcome":"closed","debrief":{"how_it_went":"Could not get in front of anyone",
    "practice_stance":"no_access"}}')
check "the rep finds the office closed" 200 "$code"
assert "a closed door does not lift the flag" "t" "$(flagged "$B")"

echo
echo "=== a manager can still hand it to a caller ==="
# An assignment already outranks the cooldown and "nothing left to ask". It
# outranks this too: a manager who types the practice's name into an
# assignment has decided, and the queue is not going to argue.
$PSQL "update sites set assigned_to = (select id from users where email='$CALLER_EMAIL'),
         assigned_by = $MGR, assigned_at = now(), assign_note = 'try the back line'
       where id = $B" >/dev/null
code=$(as caller GET "/api/calls/queue?limit=500")
assert "assigned work appears despite the flag" "true" \
  "$(v ".items.some(i=>i.site_id===$B)")"
assert "  and sits at the top" "0" "$(v ".items.find(i=>i.site_id===$B).bucket")"

echo
echo "=== what has not changed ==="
clean
code=$(as caller POST /api/calls "{\"site_id\":$A,\"outcome\":\"reached\"}")
check "logging a normal call still works" 201 "$code"
assert "  and nothing is flagged by it" "f" "$(flagged "$A")"
code=$(as caller POST /api/calls "{\"site_id\":$A,\"outcome\":\"nonsense\"}")
check "a bad outcome is still refused" 400 "$code"
code=$(as manager POST "/api/sites/999999/discovery/clear" '{}')
check "clearing a site that is not there is a 404" 404 "$code"
code=$(as manager GET /api/calls/stats)
check "the manager's calling stats still load" 200 "$code"
assert "  and still list the practices that resist" "true" "$(v ".resisting instanceof Array")"

echo
printf '%s\n' "──────────────────────────────"
printf 'passed %d   failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
