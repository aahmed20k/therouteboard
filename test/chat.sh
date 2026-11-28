#!/usr/bin/env bash
# Messages: a thread per practice, and one room for everything else.
#
# What this is for: everything this team knows about a practice ends up in
# three places — the call log, the debrief, and somebody's text messages. The
# third one is why "did anyone ever get past the desk at Allergy & Asthma?"
# gets asked out loud in a parking lot and answered from memory.
#
# The rules worth pinning down, because they are the ones that decide whether
# a work chat is worth opening:
#
#   the thread belongs to the practice     a rep who starts next spring opens
#                                          it and reads what worked there
#   a practice thread is everybody's      five people run this program, and
#                                          the thread belongs to the practice
#   a group thread is its members'         see test/private-threads.js
#   it is quiet by default                 a notice goes to people already in
#                                          the thread, and to @names, and to
#                                          nobody else
#   no patients                            the one free-text box in the app,
#                                          and the rule is the same as
#                                          everywhere else
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-chat; mkdir -p "$J"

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
# Takes either a path off the response (".conversation.id") or a whole
# expression ("o.messages.length > 0").
ev() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const expr=process.argv[1].startsWith('.') ? 'o'+process.argv[1] : process.argv[1];
const r=(()=>{try{return eval(expr)}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }

CALLER_EMAIL=caller@example.test
HAS=$($PSQL "select count(*) from users where email = '$CALLER_EMAIL'")
if [ "$HAS" = "0" ]; then
  node scripts/add-user.js "$CALLER_EMAIL" "Nora Caller" caller "$PW" >/dev/null 2>&1
fi

login rep     rep@example.test "$PW"
login manager manager@example.test "$PW"
login caller  "$CALLER_EMAIL" "$PW"
login intake  intake@example.test "$PW"
login owner   owner@example.test "$PW"

REP=$($PSQL "select id from users where email='rep@example.test'")
MGR=$($PSQL "select id from users where email='manager@example.test'")
CALLER=$($PSQL "select id from users where email='$CALLER_EMAIL'")
INTAKE=$($PSQL "select id from users where email='intake@example.test'")
SITE=$($PSQL "select id from sites where active order by id limit 1")
SITE2=$($PSQL "select id from sites where active order by id offset 1 limit 1")

MSG0=$($PSQL "select coalesce(max(id),0) from messages")
CONV0=$($PSQL "select coalesce(max(id),0) from conversations")
NOTE0=$($PSQL "select coalesce(max(id),0) from notifications")

clean() {
  $PSQL "delete from messages where id > $MSG0;
         delete from conversations where id > $CONV0;" >/dev/null 2>&1
}
clean
trap clean EXIT

echo "=== everybody has it ==="
for who in rep manager caller intake owner; do
  check "$who can open messages" 200 "$(as $who GET /api/chat)"
done
check "a stranger cannot" 401 "$(curl -s -o "$J/out" -w '%{http_code}' "$BASE/api/chat")"
code=$(as rep GET /api/chat)
assert "there is a room to talk in" "true" "$(ev "o.conversations.some(c=>c.kind==='room')")"
ROOM=$(ev "(o.conversations.find(c=>c.kind==='room')||{}).id")
assert "  and it has a name" "Everyone" \
  "$(ev "(o.conversations.find(c=>c.kind==='room')||{}).title")"

echo
echo "=== a thread about a practice ==="
code=$(as caller GET "/api/chat/site/$SITE")
check "the caller opens one" 200 "$code"
CONV=$(ev ".conversation.id")
assert "  it is about that practice" "$SITE" "$(ev ".conversation.site_id")"
assert "  and it is empty" "0" "$(ev ".messages.length")"
# Two people opening the same practice must land in the same conversation.
code=$(as rep GET "/api/chat/site/$SITE")
assert "the rep lands in the same one" "$CONV" "$(ev ".conversation.id")"
assert "and only one thread exists for it" "1" \
  "$($PSQL "select count(*) from conversations where site_id = $SITE")"
code=$(as rep GET "/api/chat/site/999999")
check "a practice that is not there is a 404" 404 "$code"

echo
echo "=== saying something ==="
code=$(as caller POST "/api/chat/$CONV" \
  '{"body":"Front desk will not put me through. Tried three times, mornings only."}')
check "the caller says it" 201 "$code"
M1=$(ev ".id")
assert "  and it comes back with their name" "Nora Caller" "$(ev ".author")"
code=$(as rep GET "/api/chat/$CONV")
assert "the rep sees it" "1" "$(ev ".messages.length")"
assert "  with the words" "true" "$(ev "/Front desk/.test(o.messages[0].body)")"
assert "  and who said it" "Nora Caller" "$(ev ".messages[0].author")"
assert "  and what they do" "caller" "$(ev ".messages[0].author_role")"

code=$(as caller POST "/api/chat/$CONV" '{"body":"   "}')
check "an empty message is refused" 400 "$code"
LONG=$(node -e "process.stdout.write('x'.repeat(2100))")
code=$(as caller POST "/api/chat/$CONV" "{\"body\":\"$LONG\"}")
check "and one longer than the limit" 400 "$code"
code=$(as caller POST /api/chat/999999 '{"body":"hello"}')
check "a thread that is not there is a 404" 404 "$code"

echo
echo "=== the thread is the practice's ==="
# The point of the whole feature: it is attached to the practice, so the next
# person to work it inherits what everybody else found out.
code=$(as manager GET "/api/chat/site/$SITE")
assert "a manager who has never opened it sees the history" "1" "$(ev ".messages.length")"
assert "  and it names the practice" "true" "$(ev "!!o.conversation.site_name")"

echo
echo "=== who hears about it ==="
# Only the people already in the thread. Not everybody with an account.
assert "the rep, who was not in it, hears nothing yet" "0" \
  "$($PSQL "select count(*) from notifications where id > $NOTE0 and user_id = $REP
             and kind = 'message'")"
code=$(as rep POST "/api/chat/$CONV" '{"body":"I am passing there Thursday, I will try the door."}')
check "the rep answers" 201 "$code"
assert "now the caller hears about it" "1" \
  "$($PSQL "select count(*) from notifications where id > $NOTE0 and user_id = $CALLER
             and kind = 'message'")"
assert "  and the rep does not hear their own" "0" \
  "$($PSQL "select count(*) from notifications where id > $NOTE0 and user_id = $REP
             and kind = 'message'")"
assert "  and nobody else is dragged in" "0" \
  "$($PSQL "select count(*) from notifications where id > $NOTE0 and kind = 'message'
             and user_id in ($MGR, $INTAKE)")"
assert "  the notice says where it was said" "t" \
  "$($PSQL "select exists(select 1 from notifications where id > $NOTE0 and kind='message'
             and title like '%' || (select name from sites where id = $SITE) || '%')")"

# An @name reaches somebody who was never in the thread.
code=$(as caller POST "/api/chat/$CONV" '{"body":"@manager can we get someone there Friday?"}')
check "an @name is sent" 201 "$code"
assert "  and reaches them" "1" \
  "$($PSQL "select count(*) from notifications where id > $NOTE0 and user_id = $MGR
             and kind = 'message'")"
code=$(as caller POST "/api/chat/$CONV" '{"body":"@nobodyatall are you there?"}')
check "an @name that is nobody is still just a message" 201 "$code"

echo
echo "=== unread, and reading ==="
code=$(as intake GET /api/chat/unread)
check "intake asks what they have missed" 200 "$code"
INTAKE_N=$(ev ".unread")
assert "  they have unread messages" "true" "$(node -e "process.stdout.write(String($INTAKE_N>0))")"
code=$(as intake GET /api/chat)
assert "  and the thread says how many" "true" \
  "$(ev "(o.conversations.find(c=>c.id===$CONV)||{}).unread > 0")"
code=$(as intake POST "/api/chat/$CONV/read" '{}')
check "they read it" 200 "$code"
code=$(as intake GET /api/chat)
assert "  and it is no longer unread" "0" \
  "$(ev "(o.conversations.find(c=>c.id===$CONV)||{}).unread")"
# Your own messages are not something you have to read.
code=$(as caller GET /api/chat)
assert "nobody has to read their own" "0" \
  "$(ev "(o.conversations.find(c=>c.id===$CONV)||{}).unread")"

echo
echo "=== taking one back ==="
code=$(as rep POST "/api/chat/$CONV" '{"body":"wrong thread, sorry"}')
M2=$(ev ".id")
code=$(as caller "DELETE" "/api/chat/messages/$M2" )
check "somebody else cannot take it back" 403 "$code"
code=$(as rep "DELETE" "/api/chat/messages/$M2")
check "the author can" 200 "$code"
code=$(as caller GET "/api/chat/$CONV")
assert "  the words are gone" "" \
  "$(ev "(o.messages.find(m=>m.id===$M2)||{}).body")"
assert "  but the message is still there, marked" "true" \
  "$(ev "!!(o.messages.find(m=>m.id===$M2)||{}).deleted_at")"
# A manager can take down anything, because somebody has to be able to.
code=$(as caller POST "/api/chat/$CONV" '{"body":"and another thing"}')
M3=$(ev ".id")
code=$(as manager "DELETE" "/api/chat/messages/$M3")
check "a manager can take down anybody's" 200 "$code"
# Not for ever, though.
OLD=$($PSQL "insert into messages (conversation_id, user_id, body, created_at)
             values ($CONV, $REP, 'said an hour ago', now() - interval '60 minutes')
             returning id" | head -1)
code=$(as rep "DELETE" "/api/chat/messages/$OLD")
check "an old one cannot be unsaid" 409 "$code"
code=$(as rep "DELETE" /api/chat/messages/999999
)
check "a message that is not there is a 404" 404 "$code"

echo
echo "=== writing to one person ==="
# The practice threads are the useful half; this is the other half, and
# without it "are you still doing Blue Ash Thursday?" goes back to being a
# text message, and so does everything else.
code=$(as rep GET /api/chat/people)
check "the team is listed" 200 "$code"
assert "  and it does not include you" "false" "$(ev "o.some(u=>u.id===$REP)")"
assert "  but does include the caller" "true" "$(ev "o.some(u=>u.id===$CALLER)")"
assert "  with what they do" "true" "$(ev "o.every(u=>!!u.role)")"

code=$(as rep GET "/api/chat/with/$CALLER")
check "the rep opens a thread with the caller" 200 "$code"
DM=$(ev ".conversation.id")
assert "  it is between two people" "dm" "$(ev ".conversation.kind")"
assert "  and named after the other one" "Nora Caller" "$(ev ".conversation.with_name")"
# Whichever of them opens it, it is the same thread.
code=$(as caller GET "/api/chat/with/$REP")
assert "the caller lands in the same one" "$DM" "$(ev ".conversation.id")"
assert "  named after the rep from their side" "Sam Rep" "$(ev ".conversation.with_name")"
assert "and only one exists" "1" \
  "$($PSQL "select count(*) from conversations where kind='dm'
             and dm_key = least($REP,$CALLER) || ':' || greatest($REP,$CALLER)")"
code=$(as rep GET "/api/chat/with/$REP")
check "nobody can message themselves" 404 "$code"
code=$(as rep GET "/api/chat/with/999999")
check "nor somebody who is not there" 404 "$code"

echo
echo "=== and nobody else can read it ==="
# The one place in this app where everybody-sees-everything would be wrong.
code=$(as rep POST "/api/chat/$DM" '{"body":"Are you still on for Blue Ash Thursday?"}')
check "the rep writes" 201 "$code"
code=$(as caller GET "/api/chat/$DM")
check "the caller reads it" 200 "$code"
assert "  and sees the message" "true" "$(ev "/Blue Ash/.test(o.messages[0].body)")"
# A manager is not an exception, and gets a 404 rather than a 403: whether two
# colleagues are talking is not something a third learns from an error.
check "a manager cannot read it" 404 "$(as manager GET "/api/chat/$DM")"
check "nor write to it" 404 "$(as manager POST "/api/chat/$DM" '{"body":"hello"}')"
check "nor mark it read" 404 "$(as manager POST "/api/chat/$DM/read" '{}')"
code=$(as manager GET /api/chat)
assert "and it is not in their list" "false" "$(ev "o.conversations.some(c=>c.id===$DM)")"
code=$(as rep GET /api/chat)
assert "but it is in the rep's" "true" "$(ev "o.conversations.some(c=>c.id===$DM)")"

# The first message in a new thread has to reach them, or a direct message is
# a message into a drawer.
assert "the first message reaches them" "1" \
  "$($PSQL "select count(*) from notifications where id > $NOTE0 and user_id = $CALLER
             and kind = 'message' and link like '%c=$DM'")"
assert "  and nobody else is told" "0" \
  "$($PSQL "select count(*) from notifications n
             where n.id > $NOTE0 and n.kind = 'message' and n.user_id in ($MGR, $INTAKE)
               and n.title like '%Blue Ash%'")"
code=$(as caller GET /api/chat/unread)
assert "it counts toward the caller's unread" "true" "$(ev "o.unread > 0")"

echo
echo "=== the list ==="

code=$(as caller POST "/api/chat/$ROOM" '{"body":"Running late, start without me."}')
check "something in the room" 201 "$code"
code=$(as manager GET /api/chat)
assert "the busiest thread is first" "true" \
  "$(ev "o.conversations[0].id === $ROOM")"
assert "the room is in the list" "true" "$(ev "o.conversations.some(c=>c.id===$ROOM)")"
assert "and so is the practice" "true" "$(ev "o.conversations.some(c=>c.id===$CONV)")"
assert "each row shows the last thing said" "true" \
  "$(ev "!!(o.conversations.find(c=>c.id===$ROOM)||{}).last_body")"
assert "  and who said it" "Nora Caller" \
  "$(ev "(o.conversations.find(c=>c.id===$ROOM)||{}).last_by")"
# An empty practice thread is not worth a row in a list of two hundred.
code=$(as rep GET "/api/chat/site/$SITE2")
EMPTY=$(ev ".conversation.id")
code=$(as rep GET /api/chat)
assert "a thread nobody has used is left out" "false" \
  "$(ev "o.conversations.some(c=>c.id===$EMPTY)")"

echo
echo "=== nothing about a patient ==="
# The one box in the app somebody can type anything into, which is exactly why
# the rule is under it — and now at it. A soft guard: it catches the shapes
# that are unmistakably a patient record pasted off a fax, and lets through
# the phone numbers, visit dates and NPIs that are the actual work.
code=$(as rep POST "/api/chat/$CONV" '{"body":"Referral for DOB 03/14/1961, needs IVIG"}')
check "a date of birth is refused" 400 "$code"
assert "  and says the rule" "true" "$(ev "/no patient details/i.test(o.error)")"
assert "  and which shape tripped it" "true" "$(ev "/date of birth/i.test(o.error)")"
code=$(as rep POST "/api/chat/$CONV" '{"body":"SSN 123-45-6789 on the fax"}')
check "a social security number is refused" 400 "$code"
code=$(as rep POST "/api/chat/$CONV" '{"body":"MRN 4482910 if you need it"}')
check "a record number is refused" 400 "$code"
assert "none of them were written" "0" \
  "$($PSQL "select count(*) from messages where conversation_id = $CONV
             and (body like '%1961%' or body like '%123-45%' or body like '%4482910%')")"
# And the things that belong here go through untouched.
code=$(as rep POST "/api/chat/$CONV" '{"body":"Call the back line on (513) 555-0142, visited 03/14/2026, NPI 1245319590"}')
check "a number, a date and an NPI are fine" 201 "$code"

echo
echo "=== what has not changed ==="
code=$(as rep GET /api/me)
assert "everybody can chat" "true" "$(ev "o.can.includes('chat')")"
check "the page is served" 200 "$(as rep GET /chat)"
check "and to a caller" 200 "$(as caller GET /chat)"
code=$(as rep GET /api/notifications)
check "the bell still works" 200 "$code"

echo
printf '%s\n' "──────────────────────────────"
printf 'passed %d   failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
