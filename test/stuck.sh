#!/usr/bin/env bash
# The Stuck list.
#
# Every other screen in this app shows work. This one shows work that stopped:
# the practice nobody can call and nobody has been sent to, the referral that
# needed a document three weeks ago, the promised referral that never came,
# the encounter somebody started and walked away from. Each of those was
# invisible before — not because the data was missing, but because nothing
# ever looked for it.
#
# The rule is the one from the spec: no next step, or a next step more than
# two days overdue, or a visit left running more than twelve hours. An empty
# list means the loop is closed, and that is the whole point of it — it is a
# health check, not a to-do list, and it should normally be short.
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-stuck; mkdir -p "$J"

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
const r=(()=>{try{return eval(process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }
# Is there a row of this kind about this site (or referral)?
has() { ev "o.items.some(i=>i.kind==='$1' && String(i.ref_id)==='$2')"; }
why() { ev "(o.items.find(i=>i.kind==='$1' && String(i.ref_id)==='$2')||{}).why"; }

login manager manager@example.test "$PW"
login owner   owner@example.test "$PW"
login rep     rep@example.test "$PW"
login intake  intake@example.test "$PW"
login caller  caller@example.test "$PW"

REP=$($PSQL "select id from users where email='rep@example.test'")
MGR=$($PSQL "select id from users where email='manager@example.test'")
CALLER=$($PSQL "select id from users where email='caller@example.test'")

# Six practices, one per way of getting stuck, from the quiet end of the list.
read -r A B C D E F <<<"$($PSQL "select string_agg(id::text,' ' order by id)
  from (select id from sites where active order by id limit 6) t")"
ALL="$A,$B,$C,$D,$E,$F"

# Everything here is dated from the business day, the same one the app counts
# from. The database session runs in UTC, so current_date is already tomorrow
# for the last few hours of every working day — and a fixture built on that
# day comes out one short.
BIZ=$(TZ=America/New_York date +%F)

REF0=$($PSQL "select coalesce(max(id),0) from referrals")
VIS0=$($PSQL "select coalesce(max(id),0) from visits")
PLAN0=$($PSQL "select coalesce(max(id),0) from day_plans")
NOTE0=$($PSQL "select coalesce(max(id),0) from notifications")

clean() {
  # Referrals for these six go as well, not just the ones this suite made.
  #
  # "They said they had a patient and nothing came" is false the moment a
  # referral arrives after the promise — which is correct, and is why a
  # referral left on one of these practices by a suite that ran earlier made
  # this one report the wrong reason: the promise read as kept, so a later
  # rule supplied the reason instead. Visits and calls were already cleared
  # by practice for exactly this reason; referrals were cleared only by id.
  $PSQL "delete from referrals where id > $REF0;
         delete from referrals where site_id in ($ALL);
         delete from visits where id > $VIS0;
         delete from visits where site_id in ($ALL);
         delete from day_plans where id > $PLAN0;
         delete from calls where site_id in ($ALL);
         update sites set lead='none', lead_at=null, lead_by=null, lead_note=null,
           discovery_flagged_at=null, discovery_flag_tries=null,
           discovery_cleared_at=null, discovery_cleared_by=null,
           assigned_to=null, assigned_by=null, assigned_at=null, assign_due=null,
           assign_note=null
          where id in ($ALL);
         delete from settings where key = 'stuck_watch';" >/dev/null 2>&1
}
clean
trap clean EXIT

echo "=== who may look ==="
code=$(as manager GET /api/stuck)
check "a manager has it" 200 "$code"
check "an owner has it" 200 "$(as owner GET /api/stuck)"
check "a rep does not" 403 "$(as rep GET /api/stuck)"
check "nor a caller" 403 "$(as caller GET /api/stuck)"
check "nor a stranger" 401 "$(curl -s -o "$J/out" -w '%{http_code}' "$BASE/api/stuck")"

echo
echo "=== an empty list says so ==="
code=$(as manager GET /api/stuck)
assert "it comes back as a list" "true" "$(ev "Array.isArray(o.items)")"
assert "with a count" "true" "$(ev "typeof o.total === 'number'")"
assert "and the rule it used" "2" "$(ev "o.config.overdue_days")"
BASE_N=$(ev "o.total")

echo
echo "=== a referral that needed something weeks ago ==="
# Gap 1 gave a referral a chase-by date. Nothing ever looked at it again.
R1=$($PSQL "insert into referrals (site_id, received_date, therapy, status, status_reason,
              chase_by, status_changed_at)
            values ($A, '$BIZ'::date - 30, 'IG', 'missing_info', 'waiting on chart notes',
              '$BIZ'::date - 9, now() - interval '9 days') returning id" | head -1)
code=$(as manager GET /api/stuck)
assert "it is on the list" "true" "$(has referral "$R1")"
assert "  and says what is overdue" "true" "$(ev "/chase|chased|information|info/i.test(
  (o.items.find(i=>i.kind==='referral'&&String(i.ref_id)==='$R1')||{}).why||'')")"
assert "  how late it is" "9" \
  "$(ev "(o.items.find(i=>i.kind==='referral'&&String(i.ref_id)==='$R1')||{}).days")"
assert "  who should pick it up" "intake" \
  "$(ev "(o.items.find(i=>i.kind==='referral'&&String(i.ref_id)==='$R1')||{}).owner")"
assert "  and names the practice" "true" "$(ev "!!(o.items.find(
  i=>i.kind==='referral'&&String(i.ref_id)==='$R1')||{}).name")"
# No patient details anywhere near this list.
assert "  with nothing about a patient" "true" "$(ev "Object.keys(
  o.items.find(i=>i.kind==='referral'&&String(i.ref_id)==='$R1')||{}
).every(k=>!/patient|dob|mrn|member/i.test(k))")"

# Two days is the grace, so yesterday's date is not stuck yet.
R2=$($PSQL "insert into referrals (site_id, received_date, status, chase_by, status_changed_at)
            values ($B, '$BIZ'::date - 3, 'missing_info', '$BIZ'::date - 1, now() - interval '1 day')
            returning id" | head -1)
code=$(as manager GET /api/stuck)
assert "one day late is not stuck yet" "false" "$(has referral "$R2")"

echo
echo "=== a referral nobody has touched ==="
# Received, no chase-by, no movement. That is no next step at all.
R3=$($PSQL "insert into referrals (site_id, received_date, status, status_changed_at)
            values ($C, '$BIZ'::date - 6, 'received', now() - interval '6 days')
            returning id" | head -1)
code=$(as manager GET /api/stuck)
assert "it is on the list" "true" "$(has referral "$R3")"
assert "  and says nothing has happened to it" "true" "$(ev "/no next step|nothing|not been|untouched/i.test(
  (o.items.find(i=>i.kind==='referral'&&String(i.ref_id)==='$R3')||{}).why||'')")"

# A finished referral is never stuck, however old.
R4=$($PSQL "insert into referrals (site_id, received_date, status, status_changed_at)
            values ($C, '$BIZ'::date - 200, 'started', now() - interval '200 days')
            returning id" | head -1)
R5=$($PSQL "insert into referrals (site_id, received_date, status, status_reason, status_changed_at)
            values ($C, '$BIZ'::date - 200, 'declined', 'out of area', now() - interval '200 days')
            returning id" | head -1)
code=$(as manager GET /api/stuck)
assert "a referral on service is not stuck" "false" "$(has referral "$R4")"
assert "nor a declined one" "false" "$(has referral "$R5")"

echo
echo "=== a practice the phone gave up on ==="
# Gap 4 took it off the call list and told a manager. If nobody then sends
# anybody, that is the loop left open — and it is the case the whole flag
# exists to surface.
$PSQL "update sites set discovery_flagged_at = now() - interval '5 days',
       discovery_flag_tries = 3 where id = $D" >/dev/null
code=$(as manager GET /api/stuck)
assert "it is on the list" "true" "$(has site "$D")"
assert "  and says nobody has been sent" "true" "$(ev "/visit|nobody|no one|door/i.test(
  (o.items.find(i=>i.kind==='site'&&String(i.ref_id)==='$D')||{}).why||'')")"
assert "  the manager owns it" "manager" "$(why_owner=$(ev "(o.items.find(
  i=>i.kind==='site'&&String(i.ref_id)==='$D')||{}).owner"); echo "$why_owner")"

# Put a visit on a route for it and it stops being stuck: somebody is going.
$PSQL "insert into day_plans (user_id, plan_date, created_by)
       values ($REP, '$BIZ'::date + 2, $MGR) returning id" >/dev/null
PID=$($PSQL "select max(id) from day_plans")
$PSQL "insert into plan_stops (plan_id, site_id, seq, status)
       values ($PID, $D, 1, 'pending')" >/dev/null
code=$(as manager GET /api/stuck)
assert "a planned visit unsticks it" "false" "$(has site "$D")"

echo
echo "=== a referral somebody promised that never came ==="
# Gap 5: a rep was told there is a patient. Six weeks later, nothing. This is
# the most valuable row on the list and the easiest one to never notice.
# The rep's own words at the door, which is its own column now: a caller
# marking a practice promising is a different fact and must not be described
# this way.
$PSQL "update sites set lead='lead', lead_at = now() - interval '40 days', lead_by = $REP,
       expects_referral_at = now() - interval '40 days', expects_referral_by = $REP
       where id = $E" >/dev/null
code=$(as manager GET /api/stuck)
assert "it is on the list" "true" "$(has site "$E")"
assert "  and says what was promised" "true" "$(ev "/referral|patient|promised|expect/i.test(
  (o.items.find(i=>i.kind==='site'&&String(i.ref_id)==='$E')||{}).why||'')")"
# A referral since then closes it.
R6=$($PSQL "insert into referrals (site_id, received_date, status, status_changed_at)
            values ($E, '$BIZ'::date - 1, 'accepted', now()) returning id" | head -1)
code=$(as manager GET /api/stuck)
assert "a referral that did arrive closes it" "false" "$(ev "o.items.some(
  i=>i.kind==='site' && String(i.ref_id)==='$E' && /patient/i.test(i.why||''))")"
$PSQL "delete from referrals where id = $R6" >/dev/null

echo
echo "=== a caller lead is not a promised referral ==="
# These used to share a column, so the Stuck list told managers that a
# practice "said they had a patient for us" when all that had happened was a
# caller thinking it looked promising. One is a promise somebody is waiting
# on; the other is an opinion.
$PSQL "update sites set lead='lead', lead_at = now() - interval '31 days', lead_by = $CALLER,
       expects_referral_at = null where id = $E" >/dev/null
code=$(as manager GET /api/stuck)
assert "a month-old caller lead says nothing about a patient" "false" \
  "$(ev "o.items.some(i=>i.kind==='site' && String(i.ref_id)==='$E'
         && /patient/i.test(i.why||''))")"
# It is still stuck, for the right reason: nobody has routed it.
assert "  but it is still stuck for not being routed" "true" \
  "$(ev "o.items.some(i=>i.kind==='site' && String(i.ref_id)==='$E'
         && /route/i.test(i.why||''))")"

echo
echo "=== a call back that was promised and never made ==="
$PSQL "insert into calls (site_id, user_id, outcome, callback_on, called_at)
       values ($C, $CALLER, 'callback', '$BIZ'::date - 6, now() - interval '6 days')" >/dev/null
code=$(as manager GET /api/stuck)
assert "it is on the list" "true" "$(has site "$C")"
assert "  and says what was promised" "true" "$(ev "/call back|promised/i.test(
  (o.items.find(i=>i.kind==='site'&&String(i.ref_id)==='$C')||{}).why||'')")"
assert "  and names the caller who owes it" "true" "$(ev "/nora|caller/i.test(String(
  (o.items.find(i=>i.kind==='site'&&String(i.ref_id)==='$C')||{}).owner))")"
# Any later call is the call-back, whoever made it.
$PSQL "insert into calls (site_id, user_id, outcome, called_at)
       values ($C, $CALLER, 'reached', now())" >/dev/null
code=$(as manager GET /api/stuck)
assert "a call since clears it" "false" "$(ev "o.items.some(i=>i.kind==='site'
  && String(i.ref_id)==='$C' && /call back/i.test(i.why||''))")"
$PSQL "delete from calls where site_id = $C" >/dev/null

echo
echo "=== a practice that keeps being skipped ==="
# One skipped stop is a bad morning. The same practice twice in a month is a
# question nobody has asked.
# One plan per person per day, so clear whatever another suite left there.
$PSQL "delete from day_plans where user_id = $REP
        and plan_date in ('$BIZ'::date - 10, '$BIZ'::date - 3)" >/dev/null
PID1=$($PSQL "insert into day_plans (user_id, plan_date, created_by)
              values ($REP, '$BIZ'::date - 10, $MGR) returning id" | head -1)
PID2=$($PSQL "insert into day_plans (user_id, plan_date, created_by)
              values ($REP, '$BIZ'::date - 3, $MGR) returning id" | head -1)
$PSQL "insert into plan_stops (plan_id, site_id, seq, status, skip_reason)
       values ($PID1, $F, 1, 'skipped', 'closed'),
              ($PID2, $F, 1, 'skipped', 'no_parking')" >/dev/null
code=$(as manager GET /api/stuck)
assert "twice in a month is on the list" "true" "$(has site "$F")"
assert "  and says how many times" "true" "$(ev "/2 times|skipped/i.test(
  (o.items.find(i=>i.kind==='site'&&String(i.ref_id)==='$F')||{}).why||'')")"
# A stop the app itself removed because the practice said no is not a pattern
# of anything.
$PSQL "update plan_stops set skip_reason='practice_declined' where plan_id = $PID1" >/dev/null
code=$(as manager GET /api/stuck)
assert "a stop the practice refused does not count" "false" \
  "$(ev "o.items.some(i=>i.kind==='site'&&String(i.ref_id)==='$F'&&/skipped/i.test(i.why||''))")"
$PSQL "delete from day_plans where id in ($PID1,$PID2)" >/dev/null

echo
echo "=== a booked visit nobody is going to ==="
# The practice is expecting somebody. Inside three days that stops being an
# oversight and becomes a missed appointment.
$PSQL "insert into calls (site_id, user_id, outcome, appointment_at, called_at)
       values ($A, $CALLER, 'reached',
         (('$BIZ'::date + 1) + time '10:30') at time zone 'America/New_York', now())" >/dev/null
code=$(as manager GET /api/stuck)
assert "tomorrow's booking is on the list" "true" \
  "$(ev "o.items.some(i=>i.kind==='appointment')")"
assert "  and says when it is" "true" "$(ev "/10:30/.test(
  (o.items.find(i=>i.kind==='appointment')||{}).why||'')")"
# Put it on a route and it stops being stuck.
PID3=$($PSQL "insert into day_plans (user_id, plan_date, created_by)
              values ($REP, '$BIZ'::date + 1, $MGR) returning id" | head -1)
$PSQL "insert into plan_stops (plan_id, site_id, seq, status)
       values ($PID3, $A, 1, 'pending')" >/dev/null
code=$(as manager GET /api/stuck)
assert "a route covers it" "false" "$(ev "o.items.some(i=>i.kind==='appointment')")"
$PSQL "delete from day_plans where id = $PID3; delete from calls where site_id = $A" >/dev/null

echo
echo "=== an encounter somebody walked away from ==="
# Twelve hours, from the spec. A rep who taps Begin and drives off leaves a
# visit running for ever, and it silently holds a stop open too.
V1=$($PSQL "insert into visits (site_id, user_id, status, outcome, started_at, checked_in_at)
            values ($F, $REP, 'in_progress', 'staff', now() - interval '20 hours',
              now() - interval '20 hours') returning id" | head -1)
code=$(as manager GET /api/stuck)
assert "it is on the list" "true" "$(has visit "$V1")"
assert "  and says how long it has run" "true" "$(ev "/hour|still|running|open/i.test(
  (o.items.find(i=>i.kind==='visit'&&String(i.ref_id)==='$V1')||{}).why||'')")"
assert "  the rep owns it" "true" "$(ev "/rep|$REP/i.test(String((o.items.find(
  i=>i.kind==='visit'&&String(i.ref_id)==='$V1')||{}).owner))")"
$PSQL "update visits set started_at = now() - interval '3 hours',
       checked_in_at = now() - interval '3 hours' where id = $V1" >/dev/null
code=$(as manager GET /api/stuck)
assert "one that started this morning is not stuck" "false" "$(has visit "$V1")"
$PSQL "delete from visits where id = $V1" >/dev/null

echo
echo "=== work handed out and forgotten ==="
$PSQL "update sites set assigned_to = $CALLER, assigned_by = $MGR, assigned_at = now(),
       assign_due = '$BIZ'::date - 5, assign_note = 'try the back line' where id = $B" >/dev/null
code=$(as manager GET /api/stuck)
assert "an overdue assignment is stuck" "true" "$(has site "$B")"
assert "  and the caller owns it" "true" "$(ev "/caller|nora/i.test(String((o.items.find(
  i=>i.kind==='site'&&String(i.ref_id)==='$B')||{}).owner))")"

# This is the one kind of stuck row with an obvious thing to do about it, so
# it carries what the action needs. Every other kind is a judgement that needs
# the screen it links to.
assert "  it says it can be taken off a list" "true" "$(ev "(o.items.find(
  i=>i.kind==='site'&&String(i.ref_id)==='$B')||{}).can_unassign === true")"
assert "  and which practice" "$B" "$(ev "(o.items.find(
  i=>i.kind==='site'&&String(i.ref_id)==='$B')||{}).site_id")"
assert "  and whose list it is on" "$CALLER" "$(ev "(o.items.find(
  i=>i.kind==='site'&&String(i.ref_id)==='$B')||{}).owner_id")"

# Taking it off is the existing assign call with nobody to assign to, so the
# row has to carry enough to make that call and the result has to clear it.
code=$(as manager POST /api/calls/assign "{\"site_ids\":[$B],\"user_id\":null}")
check "a manager can take it off from there" 200 "$code"
assert "  the practice is on nobody's list" "" \
  "$($PSQL "select coalesce(assigned_to::text,'') from sites where id = $B")"
code=$(as manager GET /api/stuck)
assert "  and the row is gone" "false" "$(has site "$B")"
assert "  while the practice itself is untouched" "true" \
  "$($PSQL "select active::text from sites where id = $B")"

# A caller cannot take work off their own list — that is the manager's call,
# and a caller quietly clearing their own queue is the thing this guards.
$PSQL "update sites set assigned_to = $CALLER, assigned_by = $MGR, assigned_at = now(),
       assign_due = '$BIZ'::date - 5 where id = $B" >/dev/null
check "a caller cannot take it off their own list" 403 \
  "$(as caller POST /api/calls/assign "{\"site_ids\":[$B],\"user_id\":null}")"
check "and neither can a rep" 403 \
  "$(as rep POST /api/calls/assign "{\"site_ids\":[$B],\"user_id\":null}")"

$PSQL "update sites set assigned_to=null, assigned_by=null, assigned_at=null,
       assign_due=null, assign_note=null where id = $B" >/dev/null

echo
echo "=== how it is ordered and counted ==="
code=$(as manager GET /api/stuck)
assert "the count matches the rows" "true" "$(ev "o.total === o.items.length")"
assert "the longest stuck is first" "true" "$(ev "
  o.items.every((it,n)=> n===0 || (o.items[n-1].days||0) >= (it.days||0))")"
assert "every row says who should act" "true" "$(ev "o.items.every(i=>!!i.owner)")"
assert "every row says why" "true" "$(ev "o.items.every(i=>(i.why||'').length>10)")"
assert "every row can be opened" "true" "$(ev "o.items.every(i=>!!i.link)")"
assert "and is counted by kind" "true" "$(ev "typeof o.by_kind === 'object'")"

echo
echo "=== a manager is told when it grows ==="
# Once a day, and only when it got worse. A list that is the same size as
# yesterday is not news, and a notice every morning is one nobody reads.
$PSQL "delete from settings where key = 'stuck_watch'" >/dev/null
code=$(as manager POST /api/stuck/check '{}')
check "the first check just records where we are" 200 "$code"
assert "  and tells nobody" "false" "$(ev "o.told")"
assert "a count was stored" "1" "$($PSQL "select count(*) from settings where key='stuck_watch'")"
code=$(as manager POST /api/stuck/check '{}')
assert "running it again changes nothing" "false" "$(ev "o.told")"

# Something new gets stuck.
R7=$($PSQL "insert into referrals (site_id, received_date, status, chase_by, status_changed_at)
            values ($A, '$BIZ'::date - 20, 'missing_info', '$BIZ'::date - 10,
              now() - interval '10 days') returning id" | head -1)
code=$(as manager POST /api/stuck/check '{}')
assert "now the manager hears about it" "true" "$(ev "o.told")"
assert "  and the notice counts the list" "1" \
  "$($PSQL "select count(*) from notifications where id > $NOTE0 and user_id = $MGR
             and kind = 'stuck'")"
assert "  it names no practice in particular" "f" \
  "$($PSQL "select coalesce(bool_or(title ~ 'LLC|INC|HOSPITAL'), false) from notifications
             where id > $NOTE0 and kind = 'stuck'")"
code=$(as manager POST /api/stuck/check '{}')
assert "and not twice for the same growth" "false" "$(ev "o.told")"
check "a rep cannot run the check" 403 "$(as rep POST /api/stuck/check '{}')"

echo
printf '%s\n' "──────────────────────────────"
printf 'passed %d   failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
