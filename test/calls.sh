#!/usr/bin/env bash
# The caller: the queue, logging a call, what a call establishes, and the
# permission boundary around it. Needs a running server and a migrated database
# with a list imported.
set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-calls; mkdir -p "$J"

login() { curl -s -c "$J/$1.jar" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$2\",\"password\":\"$3\"}" "$BASE/api/login" >/dev/null; }
as() { local r=$1 m=$2 p=$3 b=${4:-}
  if [ -n "$b" ]; then
    curl -s -o "$J/out" -w '%{http_code}' -b "$J/$r.jar" -X "$m" \
      -H 'Content-Type: application/json' -d "$b" "$BASE$p"
  else
    curl -s -o "$J/out" -w '%{http_code}' -b "$J/$r.jar" -X "$m" "$BASE$p"
  fi; }
check() { if [ "$2" = "$3" ]; then printf 'ok    %-56s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-56s got %s want %s\n' "$1" "$3" "$2"; cut -c1-200 "$J/out" | head -2; echo; FAIL=$((FAIL+1)); fi; }
assert() { if [ "$2" = "$3" ]; then printf 'ok    %-56s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-56s got "%s" want "%s"\n' "$1" "$3" "$2"; FAIL=$((FAIL+1)); fi; }
gt() { if node -e "process.exit(Number('$2')>Number('$3')?0:1)"; then
    printf 'ok    %-56s %s\n' "$1" "$2"; PASS=$((PASS+1));
  else printf 'FAIL  %-56s %s not > %s\n' "$1" "$2" "$3"; FAIL=$((FAIL+1)); fi; }
v() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval('o'+process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }

# --- a caller account, created if this database has none -------------------
CALLER_EMAIL=caller@example.test
HAS=$($PSQL "select count(*) from users where email = '$CALLER_EMAIL'")
if [ "$HAS" = "0" ]; then
  node scripts/add-user.js "$CALLER_EMAIL" "Nora Caller" caller "$PW" >/dev/null 2>&1
fi

login caller  "$CALLER_EMAIL" "$PW"
login manager  manager@example.test "$PW"
login rep      rep@example.test "$PW"
login owner    owner@example.test "$PW"
login intake   intake@example.test "$PW"

# --- a clean slate on three sites this suite owns ---------------------------
# Picked by score so they are near the top of the queue, which is what the
# ordering assertions depend on.
read -r S1 S2 S3 <<<"$($PSQL "select string_agg(id::text,' ' order by n_ig desc, id)
  from (select id, n_ig from sites where active and phone is not null
        order by n_ig desc, id limit 3) t")"
# The database session runs in UTC, so current_date is already tomorrow for
# the last few hours of every business day. Everything that means "today"
# comes from the business clock, in the tests as much as in the app.
BIZ_TODAY=$(TZ=America/New_York date +%F)

reset_sites() {
  # Whether a site is on an upcoming route changes which bucket it lands in,
  # so a pending stop left behind by another suite would move the assertions
  # below. These three sites belong to this suite; nothing else should be
  # planning visits to them.
  $PSQL "delete from plan_stops ps using day_plans p
          where ps.plan_id = p.id and ps.site_id in ($S1,$S2,$S3)
            and ps.status = 'pending' and p.plan_date >= '$BIZ_TODAY'::date;
         delete from calls where site_id in ($S1,$S2,$S3);
         delete from site_contacts where site_id in ($S1,$S2,$S3);
         update sites set visit_policy='unknown', referral_contact=null,
           referral_contact_role=null, provider_days='[]', intel_note=null,
           intel_verified_at=null, intel_by=null, do_not_call=false,
           best_window=null, name_verified=false,
           -- A lead changes how the site is drawn, so it goes for the same
           -- reason the pending stops above do.
           assign_note=null, assign_due=null, lead='none', lead_at=null,
           lead_by=null, lead_note=null
         where id in ($S1,$S2,$S3);" >/dev/null

  # A caller's queue is the list they were given, the way a rep's day is the
  # route they were given — so these three have to be on it to be in it. The
  # assignment is backdated a year so it is never the newer fact: a fresh
  # assignment deliberately overrides the cooldown, and these assertions are
  # about the cooldown.
  #
  # The caller's whole list belongs to this suite while it runs. Leaving an
  # assignment made by another suite in place would change the manager's
  # backlog figure — "work handed out that has not come back" counts the
  # caller's whole list, so three fixture sites and twenty-five somebody else
  # assigned are different numbers, and an assertion about the first would be
  # reading the second.
  $PSQL "update sites set assigned_to = null, assigned_by = null, assigned_at = null,
                          assign_note = null, assign_due = null
          where assigned_to = (select id from users where email = '$CALLER_EMAIL');
         update sites
            set assigned_to = (select id from users where email = '$CALLER_EMAIL'),
                assigned_at = now() - interval '365 days',
                assigned_by = (select id from users where email = 'manager@example.test')
          where id in ($S1,$S2,$S3);" >/dev/null
}
reset_sites
echo "fixture sites: $S1 $S2 $S3"

echo
echo "=== who may work the phones ==="
code=$(as caller GET /api/calls/queue);   check "a caller sees the queue" 200 "$code"
code=$(as manager GET /api/calls/queue);  check "a manager does not" 403 "$code"
code=$(as rep GET /api/calls/queue);      check "nor does a rep" 403 "$code"
code=$(as intake GET /api/calls/queue);   check "nor does intake" 403 "$code"
code=$(as owner GET /api/calls/recent);   check "an owner can read the log" 200 "$code"
code=$(as owner POST /api/calls "{\"site_id\":$S1,\"outcome\":\"reached\"}")
check "but cannot log a call" 403 "$code"

# The manager watches the work and plans the routes it produces; they do not
# share the queue. Two people working one queue double-call practices and make
# the day's numbers meaningless.
code=$(as manager POST /api/calls "{\"site_id\":$S1,\"outcome\":\"reached\"}")
check "a manager cannot log a call either" 403 "$code"
code=$(as manager PATCH "/api/sites/$S1/intel" '{"best_window":"Tue 9-11a"}')
check "nor dates intel from a call they did not make" 403 "$code"
code=$(as manager GET /api/calls/stats);  check "but does see the progress" 200 "$code"
code=$(as manager GET /api/calls/recent); check "and the whole call log" 200 "$code"
as manager GET /api/calls/stats >/dev/null
gt "the progress names who is on the phone" "$(v '.by_caller.length')" 0
assert "and a caller with no calls still appears" "true" \
  "$(v ".by_caller.some(u => u.role === 'caller')")"
code=$(as rep POST /api/calls "{\"site_id\":$S1,\"outcome\":\"reached\"}")
check "and neither can a rep" 403 "$code"

code=$(curl -s -o /dev/null -w '%{http_code}' -b "$J/caller.jar" "$BASE/calls")
check "the calls page opens for a caller" 200 "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' -b "$J/rep.jar" "$BASE/calls")
check "and is closed to a rep" 403 "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' -b "$J/owner.jar" "$BASE/calls")
check "an owner may read the page" 200 "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' -b "$J/intake.jar" "$BASE/calls")
check "intake may not" 403 "$code"
code=$(as owner GET /api/calls/stats); check "an owner sees the counts" 200 "$code"
code=$(as owner GET /api/calls/queue); check "but not the work queue" 403 "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' -b "$J/caller.jar" "$BASE/route")
check "a caller cannot open a rep's route" 403 "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' -b "$J/caller.jar" "$BASE/manage")
check "nor the manage screen" 403 "$code"
as caller GET /api/me >/dev/null
assert "the role comes back as caller" "caller" "$(v '.user.role')"

echo
echo "=== the queue itself ==="
code=$(as caller GET /api/calls/queue); check "readable" 200 "$code"
TOTAL=$(v '.total')
gt "there is something to call" "$TOTAL" 0
assert "the default page is a day of work, not the lot" "true" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.items.length === Math.min(50, o.total))")"
# everything below is about which sites are in the queue at all, not which
# rank in the first page — a visit logged by another suite moves a score, so
# ask for the whole list
code=$(as caller GET "/api/calls/queue?limit=500"); check "the whole list is one request" 200 "$code"
assert "the three fixture sites are all in it" "3" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const want=new Set([$S1,$S2,$S3]);
console.log(o.items.filter(i=>want.has(i.site_id)).length)")"
assert "a never-called site says so" "Never confirmed by phone" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log((o.items.find(i=>i.site_id===$S1)||{}).reason||'')")"
assert "and lists what to ask" "contact,policy,window,days" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const i=o.items.find(x=>x.site_id===$S1)||{};
console.log((i.need||[]).filter(n=>n!=='name').join(','))")"
assert "every row carries a number to dial" "true" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.items.every(i=>!!i.phone))")"
assert "the config is reported with it" "3" "$(v '.config.cooldown_days')"

echo
echo "=== logging a call ==="
code=$(as caller POST /api/calls "{\"site_id\":$S1,\"outcome\":\"chatted\"}")
check "an unknown outcome is refused" 400 "$code"
code=$(as caller POST /api/calls '{"outcome":"reached"}')
check "a call with no site is refused" 400 "$code"
code=$(as caller POST /api/calls '{"site_id":999999,"outcome":"reached"}')
check "a call on a site that does not exist is a 404" 404 "$code"
code=$(as caller POST /api/calls "{\"site_id\":$S1,\"outcome\":\"callback\"}")
check "a call back with no date is refused" 400 "$code"
code=$(as caller POST /api/calls "{\"site_id\":$S1,\"outcome\":\"callback\",\"callback_on\":\"next tuesday\"}")
check "and a date that is not a date" 400 "$code"
code=$(as caller POST /api/calls "{\"site_id\":$S1,\"outcome\":\"reached\",\"appointment_at\":\"soon\"}")
check "an appointment that is not a time" 400 "$code"

code=$(as caller POST /api/calls "{\"site_id\":$S1,\"outcome\":\"reached\",
  \"spoke_with\":\"Dana\",\"contact_role\":\"office manager\",\"minutes\":4,
  \"note\":\"happy to see us\",\"next_action\":\"send the one-pager\",
  \"contact\":{\"name\":\"Dana\",\"role\":\"office manager\",\"phone\":\"5135550199\"},
  \"intel\":{\"name_verified\":true,\"referral_contact\":\"Dana Ruiz\",
    \"referral_contact_role\":\"referral coordinator\",\"visit_policy\":\"appointment\",
    \"best_window\":\"Tue/Thu 9-11a\",\"provider_days\":[\"thu\",\"tue\"],
    \"intel_note\":\"closed Friday afternoons\"}}")
check "a real call is accepted" 201 "$code"
assert "it says the details are now dated" "true" "$(v '.confirmed_intel')"

as caller GET "/api/sites/$S1" >/dev/null
assert "the referral contact stuck" "Dana Ruiz" "$(v '.referral_contact')"
assert "so did their job" "referral coordinator" "$(v '.referral_contact_role')"
assert "the visit policy stuck" "appointment" "$(v '.visit_policy')"
assert "the window stuck" "Tue/Thu 9-11a" "$(v '.best_window')"
assert "the days came back in week order" "tue,thu" "$(v ".provider_days.join(',')")"
assert "the name is marked confirmed" "true" "$(v '.name_verified')"
assert "the note stuck" "closed Friday afternoons" "$(v '.intel_note')"
assert "a contact was added for the rep" "Dana" "$(v '.contacts[0].name')"
assert "the rep's one-line summary is built" \
  "Ask for Dana Ruiz, referral coordinator · Appointment only · Tue/Thu 9-11a · Prescriber in Tue, Thu" \
  "$(v '.intel_line')"
assert "and it is dated today" "0" "$(v '.intel_age_days')"

as caller GET "/api/sites/$S1/calls" >/dev/null
assert "the call is in the site's history" "reached" "$(v '[0].outcome')"
assert "with who took it" "Dana" "$(v '[0].spoke_with')"
assert "and who made it" "Nora Caller" "$(v '[0].caller')"
assert "and how long it took" "4" "$(v '[0].minutes')"

echo
echo "=== a call that established nothing ==="
code=$(as caller POST /api/calls "{\"site_id\":$S2,\"outcome\":\"voicemail\",
  \"intel\":{\"best_window\":\"mornings per the greeting\"}}")
check "a voicemail logs fine" 201 "$code"
assert "but nothing is marked confirmed" "false" "$(v '.confirmed_intel')"
assert "the fact is still stored" "mornings per the greeting" \
  "$($PSQL "select best_window from sites where id = $S2")"
assert "undated, because no human said it" "" \
  "$($PSQL "select coalesce(intel_verified_at::text,'') from sites where id = $S2")"

echo
echo "=== asked not to be called ==="
code=$(as caller POST /api/calls "{\"site_id\":$S3,\"outcome\":\"refused\",\"note\":\"no cold calls\"}")
check "logged" 201 "$code"
assert "the site is flagged without anyone ticking a box" "t" \
  "$($PSQL "select do_not_call from sites where id = $S3")"
as caller GET "/api/calls/queue?limit=500" >/dev/null
assert "it is gone from the queue" "0" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.items.filter(i=>i.site_id===$S3).length)")"
gt "and counted as such" "$(v '.skipped.do_not_call')" 0

echo
echo "=== the cooldown ==="
# S2 was the voicemail: still plenty to ask, so only the cooldown can be
# keeping it out. S1 answered everything, which is a different reason.
as caller GET "/api/calls/queue?limit=500" >/dev/null
assert "a site called today drops out" "0" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.items.filter(i=>i.site_id===$S2).length)")"
gt "counted as cooling" "$(v '.skipped.cooling')" 0
# Push both calls back past their own cooldown, so whatever keeps a site out
# now is the state of its intel rather than the clock.
#
# Two different intervals on purpose. S2 was a voicemail: nobody answered, so
# the short wait applies and four days clears it. S1 was answered by a human,
# which earns the longer wait — redialling the same desk three days later to
# ask the same questions gets the same answer and annoys the practice. Four
# days would leave S1 held by the clock and this would measure the cooldown
# twice instead of measuring the thing below.
$PSQL "update calls set called_at = now() - interval '4 days' where site_id = $S2;
       update calls set called_at = now() - interval '30 days' where site_id = $S1" >/dev/null
as caller GET "/api/calls/queue?limit=500" >/dev/null
assert "a site with every answer still stays out" "0" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.items.filter(i=>i.site_id===$S1).length)")"
gt "for its own reason" "$(v '.skipped.nothing_to_ask')" 0
assert "four days later it is callable again" "1" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.items.filter(i=>i.site_id===$S2).length)")"
assert "and a voicemail still counts as never confirmed" "3" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log((o.items.find(i=>i.site_id===$S2)||{}).bucket||'')")"
# and once a confirmation is old enough, the site comes back as stale
# Anchored to the business day, not to now(). "now() minus 400 days" is 400
# lots of 24 hours, which after a DST change and a timezone conversion is not
# 400 calendar days in Ohio — and the app counts calendar days.
#
# The call moves with it. Reaching somebody IS the confirmation, so the two
# describe one event and a four-day-old answered call beside a year-old
# confirmation is a state that cannot happen — and would be held out by the
# longer cooldown that applies once somebody has actually picked up.
$PSQL "update sites set intel_verified_at = ('$BIZ_TODAY'::date - 400) + time '12:00'
       where id = $S1;
       update calls set called_at = ('$BIZ_TODAY'::date - 400) + time '12:00'
       where site_id = $S1" >/dev/null
as caller GET "/api/calls/queue?limit=500" >/dev/null
assert "a year-old confirmation is worth redoing" "4" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log((o.items.find(i=>i.site_id===$S1)||{}).bucket||'')")"
assert "and it says how old" "400" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log((o.items.find(i=>i.site_id===$S1)||{}).intel_age_days||'')")"

echo
echo "=== a practice that does not see reps ==="
code=$(as caller PATCH "/api/sites/$S2/intel" '{"visit_policy":"no_reps"}')
check "a caller may record that" 200 "$code"
as caller GET "/api/calls/queue?limit=500" >/dev/null
assert "it leaves the call queue" "0" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.items.filter(i=>i.site_id===$S2).length)")"
code=$(as manager POST /api/plan "{\"stops\":20,\"user_id\":$($PSQL "select id from users where role='rep' order by id limit 1"),\"date\":\"2026-12-28\"}")
check "a route still builds" 201 "$code"
assert "but never stops there" "0" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const stops=(o.plan?o.plan.stops:o.stops)||[];
console.log(stops.filter(s=>s.id===$S2).length)")"
code=$(as manager POST /api/schedule/preview \
  "{\"start\":\"2027-01-04\",\"weeks\":2,\"stops_per_day\":20,\"user_id\":$($PSQL "select id from users where role='rep' order by id limit 1")}")
check "a month of scheduling builds" 200 "$code"
assert "and skips it too" "0" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const ids=[];(o.weeks||[]).forEach(w=>(w.days||[]).forEach(d=>(d.stops||[]).forEach(s=>ids.push(s.id))));
console.log(ids.filter(x=>x===$S2).length)")"
$PSQL "delete from day_plans where plan_date = '2026-12-28'" >/dev/null

echo
echo "=== what a caller may not touch ==="
code=$(as caller PATCH "/api/sites/$S1" '{"tier":"A"}')
check "the site record proper is closed to them" 403 "$code"
code=$(as caller PATCH "/api/sites/$S1/intel" '{"visit_policy":"nope"}')
check "an invalid policy is refused" 400 "$code"
code=$(as caller PATCH "/api/sites/$S1/intel" '{}')
check "an empty change is refused" 400 "$code"
code=$(as caller PATCH "/api/sites/$S1/intel" '{"name":"   "}')
check "a blank name is refused" 400 "$code"
code=$(as caller PATCH /api/sites/999999/intel '{"visit_policy":"walk_in"}')
check "a site that does not exist is a 404" 404 "$code"
code=$(as caller POST /api/plan '{"stops":5}')
check "a caller cannot build routes" 403 "$code"
code=$(as caller POST /api/visits "{\"site_id\":$S1,\"outcome\":\"met\"}")
check "nor log a visit" 403 "$code"
code=$(as caller GET /api/referrals)
check "nor read referrals" 403 "$code"
code=$(as caller GET /api/users)
check "nor the user list" 403 "$code"
code=$(as caller PUT /api/settings/geofence '{"verified_meters":10}')
check "nor change settings" 403 "$code"

# A caller may fix a name — that is the point of the narrow permission. The
# real name is captured and put straight back, so the suite leaves no fixture
# string behind in the data.
REAL_NAME=$($PSQL "select name from sites where id = $S1")
code=$(as caller PATCH "/api/sites/$S1/intel" '{"name":"  Example Health System Rheumatology  ","name_verified":true}')
check "but may correct what the practice is called" 200 "$code"
assert "and it takes" "Example Health System Rheumatology" \
  "$($PSQL "select name from sites where id = $S1")"
assert "with the stray whitespace trimmed off" "1" \
  "$($PSQL "select count(*) from sites where id = $S1 and name = trim(name)")"
$PSQL "update sites set name = \$fx\$$REAL_NAME\$fx\$ where id = $S1" >/dev/null
assert "and the real name goes back" "$REAL_NAME" \
  "$($PSQL "select name from sites where id = $S1")"

echo
echo "=== a manager hands work to a caller ==="
reset_sites
CALLER_ID=$($PSQL "select id from users where email = '$CALLER_EMAIL'")
code=$(as caller POST /api/calls/assign "{\"site_ids\":[$S1],\"user_id\":$CALLER_ID}")
check "a caller cannot assign work to themselves" 403 "$code"
code=$(as rep POST /api/calls/assign "{\"site_ids\":[$S1],\"user_id\":$CALLER_ID}")
check "nor can a rep" 403 "$code"
code=$(as owner POST /api/calls/assign "{\"site_ids\":[$S1],\"user_id\":$CALLER_ID}")
check "nor an owner" 403 "$code"
code=$(as manager POST /api/calls/assign "{\"site_ids\":[],\"user_id\":$CALLER_ID}")
check "assigning nothing is refused" 400 "$code"
REP_ID=$($PSQL "select id from users where role='rep' order by id limit 1")
code=$(as manager POST /api/calls/assign "{\"site_ids\":[$S1],\"user_id\":$REP_ID}")
check "and a rep has no queue to assign to" 400 "$code"

code=$(as manager POST /api/calls/assign "{\"site_ids\":[$S1,$S2],\"user_id\":$CALLER_ID,\"note\":\"Rep is in that zone Thursday\"}")
check "a manager can assign" 200 "$code"
assert "both landed" "2" "$(v '.assigned')"

as caller GET "/api/calls/queue?limit=500" >/dev/null
assert "assigned work is bucket zero" "0" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log((o.items.find(i=>i.site_id===$S1)||{}).bucket)")"
assert "and it carries the manager's reason" "Rep is in that zone Thursday" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log((o.items.find(i=>i.site_id===$S1)||{}).reason||'')")"
assert "it outranks everything else in the queue" "true" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log([$S1,$S2].includes(o.items[0].site_id))")"

# the other caller's queue must not show it
as manager GET "/api/calls/leads" >/dev/null
check "a manager reads the leads list" 200 "$(as manager GET /api/calls/leads)"

code=$(as caller POST /api/calls "{\"site_id\":$S1,\"outcome\":\"reached\",\"lead\":\"lead\",\"spoke_with\":\"Dana\"}")
check "logging the call clears the manager's request" 201 "$code"
assert "the note is gone" "" "$($PSQL "select coalesce(assign_note,'') from sites where id = $S1")"
assert "and the date wanted by" "" "$($PSQL "select coalesce(assign_due::text,'') from sites where id = $S1")"
# but the practice stays on the caller's list: it is their list, not a ticket
# queue, and a practice that asks to be called back has to come back to them.
assert "it is still theirs" "$CALLER_ID" "$($PSQL "select coalesce(assigned_to::text,'') from sites where id = $S1")"
# A manager's backlog is work handed out that has not come back, so this one
# has come back: three practices are on the caller's list, two still unrung.
assert "and it no longer counts as work handed out" "2" "$(as manager GET /api/calls/stats >/dev/null; node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const row=(o.assigned||[]).find(a=>a.id===$CALLER_ID);
console.log(row?row.outstanding:0)")"
assert "and it is marked worth a visit" "lead" "$($PSQL "select lead from sites where id = $S1")"
as manager GET "/api/calls/leads" >/dev/null
assert "so the manager sees it waiting" "true" "$(v ".some(s => s.id === $S1)")"

code=$(as caller PATCH "/api/sites/$S1/lead" '{"lead":"none"}')
check "a caller cannot un-mark it" 403 "$code"
code=$(as manager PATCH "/api/sites/$S1/lead" '{"lead":"none"}')
check "but a manager can" 200 "$code"
assert "and it clears" "none" "$($PSQL "select lead from sites where id = $S1")"

code=$(as caller POST /api/calls "{\"site_id\":$S2,\"outcome\":\"refused\"}")
check "asked-not-to-be-called logs" 201 "$code"
assert "and is never a lead, whatever was ticked" "dead" "$($PSQL "select lead from sites where id = $S2")"

code=$(as manager POST /api/calls/assign "{\"site_ids\":[$S3],\"user_id\":null}")
check "unassigning takes work back" 200 "$code"

echo
echo "=== call backs and appointments ==="
reset_sites
code=$(as caller POST /api/calls "{\"site_id\":$S1,\"outcome\":\"callback\",
  \"callback_on\":\"$(date -d '-1 day' +%F)\",\"spoke_with\":\"front desk\"}")
check "a call back in the past logs" 201 "$code"
as caller GET "/api/calls/queue?limit=500" >/dev/null
assert "an overdue call back goes to the top" "$S1" "$(v '.items[0].site_id')"
assert "in its own bucket" "1" "$(v '.items[0].bucket')"
gt "and is counted" "$(v '.callbacks_due')" 0

code=$(as caller POST /api/calls "{\"site_id\":$S2,\"outcome\":\"reached\",
  \"spoke_with\":\"Pat\",\"appointment_at\":\"2027-02-11T15:30:00.000Z\",
  \"next_action\":\"rep visit booked\"}")
check "an appointment logs" 201 "$code"
code=$(as manager GET /api/calls/appointments); check "the manager can list them" 200 "$code"
assert "the booking is there" "1" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.filter(a=>a.site_id===$S2).length)")"
assert "with who booked it" "Nora Caller" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log((o.find(a=>a.site_id===$S2)||{}).caller||'')")"
code=$(as caller GET /api/calls/appointments); check "so can the caller" 200 "$code"

echo
echo "=== undo ==="
reset_sites
CID=$(as caller POST /api/calls "{\"site_id\":$S1,\"outcome\":\"no_answer\"}" >/dev/null; v '.id')
code=$(as rep DELETE "/api/calls/$CID"); check "a rep cannot undo a call" 403 "$code"
code=$(as manager DELETE "/api/calls/$CID"); check "nor can someone else's manager" 403 "$code"
code=$(as caller DELETE /api/calls/999999); check "an unknown call is a 404" 404 "$code"
code=$(as caller DELETE "/api/calls/$CID"); check "the caller can take their own back" 200 "$code"
assert "and it is gone" "0" "$($PSQL "select count(*) from calls where id = $CID")"
code=$(as caller DELETE "/api/calls/$CID"); check "undoing it twice is a 404" 404 "$code"

# an outcome that changed the practice must put it back
CID=$(as caller POST /api/calls "{\"site_id\":$S1,\"outcome\":\"refused\"}" >/dev/null; v '.id')
assert "a refusal flags the site" "t" "$($PSQL "select do_not_call from sites where id = $S1")"
code=$(as caller DELETE "/api/calls/$CID"); check "undoing the refusal is allowed" 200 "$code"
assert "and the flag comes off again" "f" "$($PSQL "select do_not_call from sites where id = $S1")"

# but an older refusal still stands
as caller POST /api/calls "{\"site_id\":$S1,\"outcome\":\"refused\"}" >/dev/null
$PSQL "update calls set called_at = now() - interval '2 days' where site_id = $S1" >/dev/null
CID=$(as caller POST /api/calls "{\"site_id\":$S1,\"outcome\":\"refused\"}" >/dev/null; v '.id')
as caller DELETE "/api/calls/$CID" >/dev/null
assert "an earlier refusal keeps the flag on" "t" "$($PSQL "select do_not_call from sites where id = $S1")"

# the window closes
reset_sites
CID=$(as caller POST /api/calls "{\"site_id\":$S1,\"outcome\":\"voicemail\"}" >/dev/null; v '.id')
$PSQL "update calls set called_at = now() - interval '30 minutes' where id = $CID" >/dev/null
code=$(as caller DELETE "/api/calls/$CID"); check "an old call can no longer be undone" 409 "$code"
assert "and it is still there" "1" "$($PSQL "select count(*) from calls where id = $CID")"

echo
echo "=== counting the work ==="
# the undo block above cleared the day, so put one of each back first
as caller POST /api/calls "{\"site_id\":$S2,\"outcome\":\"reached\",\"spoke_with\":\"Pat\"}" >/dev/null
code=$(as caller GET /api/calls/stats); check "stats readable" 200 "$code"
gt "today's calls are counted" "$(v '.mine_today')" 0
gt "so are the ones that reached someone" "$(v '.mine_reached_today')" 0
gt "coverage is reported against every site" "$(v '.coverage.sites')" 100
assert "and the counts cannot exceed the sites" "true" "$(node -e "
const c=JSON.parse(require('fs').readFileSync('$J/out','utf8')).coverage;
console.log(['confirmed','with_contact','with_window','with_policy','names_confirmed']
  .every(k=>c[k]<=c.sites))")"
code=$(as caller GET '/api/calls/recent?mine=1'); check "a caller can list their own calls" 200 "$code"
assert "all of them are theirs" "true" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.every(c=>c.caller==='Nora Caller'))")"

echo
echo "=== filters ==="
code=$(as caller GET '/api/calls/queue?need=policy&limit=500')
check "the queue filters by what is missing" 200 "$code"
assert "every row is missing that thing" "true" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.items.every(i=>i.need.includes('policy')))")"
ZONE=$($PSQL "select name from zones order by id limit 1")
# Encode the whole name, not only its spaces. Zones are counties now and
# several read "Hamilton Co — southwest"; an em dash left raw in a query
# string made the request a 400, and the test blamed the zone filter.
ZONE_ENC=$(node -e 'process.stdout.write(encodeURIComponent(process.argv[1]))' "$ZONE")
code=$(as caller GET "/api/calls/queue?zone=$ZONE_ENC&limit=500")
check "and by zone" 200 "$code"
assert "every row is in it" "true" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.items.every(i=>i.zone==='$ZONE'))")"

echo
echo "=== what the rep is handed ==="
as caller POST /api/calls "{\"site_id\":$S3,\"outcome\":\"reached\",\"spoke_with\":\"Jo\",
  \"intel\":{\"referral_contact\":\"Jo Tran\",\"referral_contact_role\":\"nurse\",
  \"visit_policy\":\"walk_in\",\"best_window\":\"Wed 1-3p\",\"provider_days\":[\"wed\"]}}" >/dev/null
as rep GET "/api/sites/$S3" >/dev/null
assert "a rep reads the intel on the site" "Ask for Jo Tran, nurse · Wed 1-3p · Prescriber in Wed" \
  "$(v '.intel_line')"
assert "with its age" "0" "$(v '.intel_age_days')"
REP=$($PSQL "select id from users where role='rep' order by id limit 1")
$PSQL "delete from day_plans where user_id = $REP and plan_date = '2027-03-01'" >/dev/null
as manager POST /api/plan "{\"stops\":3,\"user_id\":$REP,\"date\":\"2027-03-01\",
  \"site_ids\":[$S3]}" >/dev/null
as manager GET "/api/plan?date=2027-03-01&user_id=$REP" >/dev/null
assert "and on every stop of a route" "true" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const s=(o.plan&&o.plan.stops)||[];
console.log(s.length>0 && s.every(x=>'intel_line' in x && 'intel_age_days' in x))")"
$PSQL "delete from day_plans where user_id = $REP and plan_date = '2027-03-01'" >/dev/null

echo
echo "=== reaching a human is itself the confirmation ==="
# The bug this pins: a caller rings, somebody picks up, and they log it without
# typing anything into the form — because they were told nothing new, or
# because the form had no field for what they did learn. applyIntel() used to
# return early on an empty intel object, so nothing marked the practice as
# confirmed: the manager's count never moved, and the practice came back into
# the queue every three days for ever. Reaching a person IS the confirmation,
# whether or not they said anything worth typing.
CS=$($PSQL "select id from sites where active and phone is not null
            and intel_verified_at is null order by id desc limit 1")
$PSQL "delete from calls where site_id=$CS" >/dev/null
code=$(as caller POST /api/calls "{\"site_id\":$CS,\"outcome\":\"reached\"}")
check "a bare 'reached someone' is logged" 201 "$code"
assert "and the practice is now confirmed" "t" \
  "$($PSQL "select intel_verified_at is not null from sites where id=$CS")"
assert "with the caller recorded as who confirmed it" "t" \
  "$($PSQL "select intel_by is not null from sites where id=$CS")"

# A voicemail establishes nothing and must not claim otherwise.
CS2=$($PSQL "select id from sites where active and phone is not null
             and intel_verified_at is null and id <> $CS order by id desc limit 1")
$PSQL "delete from calls where site_id=$CS2" >/dev/null
code=$(as caller POST /api/calls "{\"site_id\":$CS2,\"outcome\":\"voicemail\"}")
check "a voicemail is logged too" 201 "$code"
assert "but confirms nothing" "f" \
  "$($PSQL "select intel_verified_at is not null from sites where id=$CS2")"
$PSQL "delete from calls where site_id in ($CS,$CS2);
       update sites set intel_verified_at=null, intel_by=null where id in ($CS,$CS2)" >/dev/null

reset_sites
echo
echo "passed $PASS   failed $FAIL"
[ "$FAIL" -eq 0 ]
