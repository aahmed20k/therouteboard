#!/usr/bin/env bash
# Where two features meet.
#
# Every other suite tests one thing working. This one tests pairs of things
# working together, which is where the bugs actually were: a practice that
# refuses after it has agreed to a visit, a rep who leaves while holding a
# fortnight of routes, a zone where everything is already spoken for, a
# practice that refers from behind three different kinds of closed door.
#
# Each section below was a real defect found by poking at a running copy, not
# a hypothetical. They are here so they stay fixed.
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-scen; mkdir -p "$J"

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
ev() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const e=process.argv[1].startsWith('.')?'o'+process.argv[1]:process.argv[1];
const r=(()=>{try{return eval(e)}catch(x){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }

CALLER_EMAIL=caller@example.test
LEAVER_EMAIL=leaver@example.test
for pair in "$CALLER_EMAIL Nora Caller caller" "$LEAVER_EMAIL Pat Leaver rep"; do
  set -- $pair
  if [ "$($PSQL "select count(*) from users where email='$1'")" = "0" ]; then
    node scripts/add-user.js "$1" "$2 $3" "$4" "$PW" >/dev/null 2>&1
  fi
done
$PSQL "update users set active=true where email in ('$CALLER_EMAIL','$LEAVER_EMAIL')" >/dev/null

login manager manager@example.test "$PW"
login rep     rep@example.test "$PW"
login caller  "$CALLER_EMAIL" "$PW"
login intake  intake@example.test "$PW"
login leaver  "$LEAVER_EMAIL" "$PW"

MGR=$($PSQL "select id from users where email='manager@example.test'")
REP=$($PSQL "select id from users where email='rep@example.test'")
CALLER=$($PSQL "select id from users where email='$CALLER_EMAIL'")
LEAVER=$($PSQL "select id from users where email='$LEAVER_EMAIL'")
BIZ=$(TZ=America/New_York date +%F)
SOON=$(date -d "$BIZ +3 days" +%F)
LATER=$(date -d "$BIZ +4 days" +%F)

read -r A B C <<<"$($PSQL "select string_agg(id::text,' ' order by id)
  from (select id from sites where active and phone is not null order by id limit 3) t")"
ZONE_A=$($PSQL "select coalesce(z.name,'') from sites s left join zones z on z.id=s.zone_id
                where s.id = $A")

PLAN0=$($PSQL "select coalesce(max(id),0) from day_plans")
REF0=$($PSQL "select coalesce(max(id),0) from referrals")
CALL0=$($PSQL "select coalesce(max(id),0) from calls")
NOTE0=$($PSQL "select coalesce(max(id),0) from notifications")
MSG0=$($PSQL "select coalesce(max(id),0) from messages")
CONV0=$($PSQL "select coalesce(max(id),0) from conversations")

clean() {
  # Threads this suite started go with it: the messages suites next door check
  # that a practice nobody has talked about has no thread, and a stray message
  # here makes that look false.
  $PSQL "delete from messages where id > $MSG0;
         delete from conversations where id > $CONV0;
         update conversations set last_message_at = (
           select max(created_at) from messages m where m.conversation_id = conversations.id);
         delete from day_plans where id > $PLAN0;
         delete from referrals where id > $REF0;
         delete from calls where id > $CALL0;
         update users set active = true, role = 'rep' where id = $LEAVER;
         update sites set active=true, do_not_call=false, visit_policy='unknown',
           lead='none', lead_at=null, lead_by=null, expects_referral_at=null,
           expects_referral_by=null, discovery_flagged_at=null, discovery_flag_tries=null,
           discovery_cleared_at=null, discovery_cleared_by=null,
           assigned_to=null, assign_due=null, assign_note=null
          where id in ($A,$B,$C);" >/dev/null 2>&1
}
clean
trap clean EXIT

plan_for() {   # user, date, site  -> plan id
  $PSQL "delete from day_plans where user_id = $1 and plan_date = '$2'" >/dev/null
  local pid
  pid=$($PSQL "insert into day_plans (user_id, plan_date, created_by)
               values ($1, '$2', $MGR) returning id" | head -1)
  $PSQL "insert into plan_stops (plan_id, site_id, seq, status)
         values ($pid, $3, 1, 'pending')" >/dev/null
  echo "$pid"
}
book() { as caller POST /api/calls \
  "{\"site_id\":$1,\"outcome\":\"reached\",\"appointment_at\":\"${2}T15:00:00.000Z\"}"; }

echo "=== a practice that agrees to a visit, then says do not contact us ==="
# The worst of the lot: the booking stayed on the manager's list, on the
# confirming list and on the Stuck list, all of them telling somebody to send
# a rep to an office that had just refused.
clean
code=$(book "$A" "$SOON")
check "a visit is booked" 201 "$code"
code=$(as manager GET "/api/appointments/unrouted?days=14")
assert "  and the manager is asked to route it" "true" "$(ev "o.items.some(i=>i.site_id===$A)")"
MARK=$($PSQL "select coalesce(max(id),0) from notifications")
code=$(as caller POST /api/calls "{\"site_id\":$A,\"outcome\":\"refused\"}")
check "then they ask not to be contacted" 201 "$code"
assert "  the reply says the booking is void" "true" "$(ev "o.bookings_voided.length > 0")"
code=$(as manager GET "/api/appointments/unrouted?days=14")
assert "nobody is asked to route it any more" "false" "$(ev "o.items.some(i=>i.site_id===$A)")"
code=$(as caller GET "/api/calls/confirm?date=$SOON")
assert "and there is nothing to confirm with them" "false" \
  "$(ev "o.items.some(i=>i.site_id===$A)")"
code=$(as manager GET /api/stuck)
assert "nor is it stuck waiting for a route" "false" \
  "$(ev "o.items.some(i=>i.kind==='appointment' && i.name && /$SOON/.test(i.why||''))")"
assert "the manager is told the visit will not happen" "t" \
  "$($PSQL "select exists(select 1 from notifications where id > $MARK and kind='declined'
             and body like '%will not happen%')")"
# The call that booked it is still in the log: it happened.
assert "but the booking is still in the call log" "1" \
  "$($PSQL "select count(*) from calls where site_id = $A and appointment_at is not null
             and id > $CALL0")"

echo
echo "=== somebody leaves holding a fortnight of routes ==="
# Their days are not going to be driven, so the practices on them must not be
# held back from the people who are still here.
clean
PID=$(plan_for "$LEAVER" "$SOON" "$A")
$PSQL "update users set active = false where id = $LEAVER" >/dev/null
code=$(as manager POST /api/plan "{\"user_id\":$REP,\"zone\":\"$ZONE_A\",\"stops\":20,\"date\":\"$SOON\"}")
check "a route builds for somebody still here" 201 "$code"
assert "  and the practice is available again" "false" \
  "$(ev "o.already_planned.some(x=>x.id===$A)")"
code=$(as manager GET /api/stuck)
assert "the abandoned day is on the Stuck list instead" "true" \
  "$(ev "o.items.some(i=>i.kind==='plan' && String(i.ref_id)==='$PID')")"
$PSQL "update users set active = true where id = $LEAVER" >/dev/null

echo
echo "=== a zone where everything is already spoken for ==="
# "Nothing in that zone can be visited" sent a manager looking at prescriber
# days and appointment-only practices. The real answer was that the other rep
# had all of them on Tuesday.
clean
SMALL=$($PSQL "select z.name from zones z join sites s on s.zone_id=z.id
               where s.active group by z.name order by count(*) asc limit 1")
code=$(as manager POST /api/plan "{\"user_id\":$REP,\"zone\":\"$SMALL\",\"stops\":30,\"date\":\"$SOON\"}")
check "the first rep takes the lot" 201 "$code"
code=$(as manager POST /api/plan "{\"user_id\":$MGR,\"zone\":\"$SMALL\",\"stops\":30,\"date\":\"$SOON\"}")
check "the second gets a refusal" 400 "$code"
assert "  that says they are already on a route" "true" "$(ev "/already on a route/i.test(o.error)")"
assert "  and names one of them with the rep and day" "true" \
  "$(ev "/Sam Rep/.test(o.error) && /$SOON/.test(o.error)")"
assert "  and hands back the list" "true" "$(ev "o.already_planned.length > 0")"

echo
echo "=== a practice that refers from behind every kind of closed door ==="
clean
# Off the call list because nobody ever answers — and then it faxes a referral.
$PSQL "update sites set discovery_flagged_at = now() - interval '5 days',
       discovery_flag_tries = 3 where id = $B" >/dev/null
MARK=$($PSQL "select coalesce(max(id),0) from notifications")
code=$(as intake POST /api/referrals "{\"site_id\":$B,\"received_date\":\"$BIZ\",\"therapy\":\"IVIG\"}")
check "the referral logs" 201 "$code"
assert "  and it is back in the calling queue" "cleared" \
  "$($PSQL "select coalesce(discovery_flagged_at::text,'cleared') from sites where id = $B")"
assert "  the reply says what it woke up" "off the call list" "$(ev ".reactivated.was")"
assert "  and a manager is told" "1" \
  "$($PSQL "select count(*) from notifications where id > $MARK and user_id = $MGR
             and kind = 'woke_up'")"

echo
echo "=== confirming the same booking twice ==="
clean
BK=$(book "$C" "$SOON" >/dev/null; $PSQL "select id from calls where site_id = $C
     and appointment_at is not null order by id desc limit 1")
code=$(as caller POST "/api/calls/confirm/$BK" '{"confirmation":"confirmed"}')
check "the caller confirms it" 201 "$code"
code=$(as caller POST "/api/calls/confirm/$BK" '{"confirmation":"confirmed"}')
check "pressing it again is harmless" 200 "$code"
assert "  and says it was already recorded" "true" "$(ev ".already_recorded")"
assert "  with only one call written" "1" \
  "$($PSQL "select count(*) from calls where confirms_call_id = $BK")"
# A practice really can ring back and move it.
MARK=$($PSQL "select coalesce(max(id),0) from notifications")
code=$(as caller POST "/api/calls/confirm/$BK" '{"confirmation":"moved"}')
check "but a different answer goes through" 201 "$code"
assert "  and the manager hears about that one" "1" \
  "$($PSQL "select count(*) from notifications where id > $MARK and user_id = $MGR
             and title ilike '%want to move%'")"
# A day that has gone is not a day anybody confirms.
OLD=$($PSQL "insert into calls (site_id, user_id, outcome, appointment_at)
             values ($C, $CALLER, 'reached', now() - interval '3 days') returning id" | head -1)
code=$(as caller POST "/api/calls/confirm/$OLD" '{"confirmation":"confirmed"}')
check "last week's visit cannot be confirmed" 409 "$code"

echo
echo "=== a status nobody has heard of ==="
clean
code=$(as intake POST /api/referrals "{\"site_id\":$A,\"received_date\":\"$BIZ\",\"therapy\":\"IVIG\"}")
R=$(ev ".id")
code=$(as intake PATCH "/api/referrals/$R" '{"status":"accepted","if_status":"banana"}')
check "is a bad request, not a conflict" 400 "$code"
assert "  and says so plainly" "true" "$(ev "/not a status/i.test(o.error)")"
assert "  and the referral did not move" "received" \
  "$($PSQL "select status from referrals where id = $R")"

echo
echo "=== clearing the marks clears all of them ==="
clean
$PSQL "update sites set lead='lead', lead_at=now(), expects_referral_at=now() - interval '40 days'
       where id = $A" >/dev/null
code=$(as manager GET /api/stuck)
assert "a promise with no referral is stuck" "true" \
  "$(ev "o.items.some(i=>i.kind==='site'&&String(i.ref_id)==='$A'&&/patient/i.test(i.why||''))")"
code=$(as manager POST /api/reset '{"groups":["leads"],"confirm":"RESET"}')
check "the manager clears the marks" 200 "$code"
assert "  the coloured edge is gone" "none" "$($PSQL "select lead from sites where id = $A")"
assert "  and so is the promise behind it" "" \
  "$($PSQL "select coalesce(expects_referral_at::text,'') from sites where id = $A")"
code=$(as manager GET /api/stuck)
assert "  so nothing is still nagging about it" "false" \
  "$(ev "o.items.some(i=>i.kind==='site'&&String(i.ref_id)==='$A'&&/patient/i.test(i.why||''))")"

echo
echo "=== a referral whose practice was unpicked from under it ==="
clean
RID=$($PSQL "insert into referrals (site_id, received_date, therapy, status, chase_by,
               status_changed_at)
             values ($B, '$BIZ'::date - 9, 'IVIG', 'missing_info', '$BIZ'::date - 9,
               now() - interval '9 days') returning id" | head -1)
$PSQL "update referrals set site_id = null where id = $RID" >/dev/null
code=$(as manager GET /api/stuck)
check "the Stuck list still loads" 200 "$code"
assert "  and the orphan is named honestly" "a practice we do not have" \
  "$(ev "(o.items.find(i=>i.kind==='referral'&&String(i.ref_id)==='$RID')||{}).name")"
$PSQL "delete from referrals where id = $RID" >/dev/null

echo
echo "=== a practice nobody can reach, in a thread about it ==="
clean
code=$(as rep GET "/api/chat/site/$B")
check "the thread opens" 200 "$code"
CONV=$(ev ".conversation.id")
as rep POST "/api/chat/$CONV" '{"body":"Anyone got past the desk here?"}' >/dev/null
$PSQL "update sites set active = false where id = $B" >/dev/null
code=$(as rep GET /api/chat)
check "the message list still loads with it retired" 200 "$code"
code=$(as rep GET "/api/chat/$CONV")
check "and the thread still opens" 200 "$code"
$PSQL "update sites set active = true where id = $B" >/dev/null

echo
echo "=== writing to somebody who has left ==="
clean
$PSQL "update users set active = false where id = $LEAVER" >/dev/null
code=$(as rep GET "/api/chat/with/$LEAVER")
check "there is no thread to start" 404 "$code"
code=$(as rep GET /api/chat/people)
assert "  and they are not in the list" "false" "$(ev "o.some(u=>u.id===$LEAVER)")"
$PSQL "update users set active = true where id = $LEAVER" >/dev/null

echo
echo "=== the patient guard on the box a rep reads at the door ==="
clean
code=$(as caller PATCH "/api/sites/$A/intel" '{"intel_note":"Ask about pt DOB 03/14/1961"}')
check "a note with a date of birth is refused" 400 "$code"
assert "  and says the rule" "true" "$(ev "/no patient details/i.test(o.error)")"
code=$(as caller PATCH "/api/sites/$A/intel" \
  '{"intel_note":"Closed 12/24-12/26. Ask for Dana, back line (513) 555-0142."}')
check "a note about the practice is fine" 200 "$code"
assert "  and it was kept" "t" \
  "$($PSQL "select intel_note like '%Dana%' from sites where id = $A")"

echo "=== two of the same thing at the same moment ==="
# A double tap on a slow connection sends two requests, not one. Every one of
# these wrote twice before: two referrals from one fax, two routes with the
# same practices on them, two "expect a referral" notices to intake from one
# rep pressing Finish twice.
clean
post_bg() { curl -s -o "$J/bg$1" -w '%{http_code}' -b "$J/$2.jar" -X POST \
  -H 'Content-Type: application/json' -d "$4" "$BASE$3" > "$J/code$1"; }

# the same referral, twice
post_bg 1 intake /api/referrals "{\"site_id\":$B,\"received_date\":\"$BIZ\",\"therapy\":\"RACE\"}" &
post_bg 2 intake /api/referrals "{\"site_id\":$B,\"received_date\":\"$BIZ\",\"therapy\":\"RACE\"}" &
wait
assert "only one referral is written" "1" \
  "$($PSQL "select count(*) from referrals where site_id = $B and therapy = 'RACE'")"
assert "  and one of the two was refused" "true" \
  "$(node -e "const a=require('fs').readFileSync('$J/code1','utf8').trim(),
     b=require('fs').readFileSync('$J/code2','utf8').trim();
     process.stdout.write(String([a,b].sort().join(',')==='201,409'))")"

# the same zone, two routes, same moment
clean
D=$(date -d "$BIZ +6 days" +%F)
post_bg 3 manager /api/plan "{\"user_id\":$REP,\"zone\":\"$ZONE_A\",\"stops\":5,\"date\":\"$D\"}" &
post_bg 4 manager /api/plan "{\"user_id\":$MGR,\"zone\":\"$ZONE_A\",\"stops\":5,\"date\":\"$D\"}" &
wait
assert "two routes built at once share no practices" "0" \
  "$($PSQL "select count(*) from (
      select ps.site_id from plan_stops ps join day_plans p on p.id=ps.plan_id
       where p.user_id=$REP and p.plan_date='$D'
      intersect
      select ps.site_id from plan_stops ps join day_plans p on p.id=ps.plan_id
       where p.user_id=$MGR and p.plan_date='$D') x")"

# the same encounter, finished twice
clean
code=$(as rep POST /api/encounters "{\"site_id\":$A}")
check "an encounter begins" 201 "$code"
ENC=$(ev ".encounter.id")
MARK=$($PSQL "select coalesce(max(id),0) from notifications")
BODY='{"outcome":"staff","debrief":{"how_it_went":"Well","practice_stance":"has_patient"}}'
post_bg 5 rep "/api/encounters/$ENC/end" "$BODY" &
post_bg 6 rep "/api/encounters/$ENC/end" "$BODY" &
wait
assert "intake is told once, not twice" "1" \
  "$($PSQL "select count(*) from notifications where id > $MARK and kind = 'referral_expected'")"
assert "  and the visit is finished once" "1" \
  "$($PSQL "select count(*) from visits where id = $ENC and status = 'complete'")"

echo
printf '%s\n' "──────────────────────────────"
printf 'passed %d   failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
