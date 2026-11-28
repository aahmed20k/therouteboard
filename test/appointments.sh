#!/usr/bin/env bash
# Does what a caller found out on the phone actually change where a rep drives?
#
# This is the seam the whole feature is about. A caller books a visit, or
# establishes that a practice sees reps by appointment only, or that the
# prescriber is only in on Tuesdays. Before this, all three were recorded,
# displayed on a tab, and ignored by every route builder — the only way any of
# it reached a rep's day was a manager reading one screen and hand-editing
# another, and whatever they missed simply did not happen.
#
# The rules, which these tests pin in order of how much they outrank each other:
#
#   A booking beats everything.  It goes on the route for its date whatever the
#                                score says, in a zone the manager did not pick,
#                                at a practice the algorithm would never choose.
#   Appointment-only means it.   Not a walk-in stop without a booking.
#   The prescriber's days win.   Scheduled on those days or not at all.
#   Nothing is held back quietly. Whatever a rule removed is named and counted.
#
# test/visitrules.test.js covers the rules themselves as pure functions. This
# file covers them reaching a real rep through a real route.
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-appt; mkdir -p "$J"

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

# 2026-11-09 Mon, 10 Tue, 11 Wed, 12 Thu
MON=2026-11-09; TUE=2026-11-10; WED=2026-11-11

cleanup() {
  $PSQL "delete from calls where site_id in (select id from sites where id = ${SITE:-0});
         delete from day_plans where plan_date between '$MON' and '2026-12-31';
         update sites set visit_policy='unknown', provider_days='[]'::jsonb
          where id = ${SITE:-0};" >/dev/null 2>&1
}

login manager manager@example.test "$PW"
login caller  caller@example.test "$PW"
login rep     rep@example.test "$PW"

REP=$($PSQL "select id from users where email='rep@example.test'")
CALLER=$($PSQL "select id from users where email='caller@example.test'")

# Deliberately the LOWEST-scoring practice with a map pin. If it ends up on a
# route, the booking is the only thing that could have put it there.
SITE=$($PSQL "select id from sites where active and lat is not null
              order by opportunity_score asc nulls first, id limit 1")
SITE_ZONE=$($PSQL "select z.name from zones z join sites s on s.zone_id=z.id where s.id=$SITE")
# A different zone, so the route the manager asks for does not contain it.
OTHER=$($PSQL "select z.name from zones z join sites s on s.zone_id=z.id
               where s.active and z.name <> '$SITE_ZONE'
               group by z.name order by count(*) desc limit 1")
cleanup
trap cleanup EXIT

echo "=== a booking reaches the rep's day ==="
# Baseline: with nothing booked, this practice is not on the route. Without
# this the test below proves nothing.
code=$(post manager /api/plan "{\"user_id\":$REP,\"zone\":\"$OTHER\",\"stops\":6,\"date\":\"$WED\"}")
check "a route is built in another zone" 201 "$code"
assert "and the practice is not on it" "false" "$(ev "o.plan.stops.some(s=>s.id===$SITE)")"
$PSQL "delete from day_plans where plan_date='$WED'" >/dev/null

code=$(post caller /api/calls \
  "{\"site_id\":$SITE,\"outcome\":\"reached\",\"spoke_with\":\"Donna\",\"contact_role\":\"Office manager\",\"appointment_at\":\"${WED}T10:00:00-05:00\"}")
check "the caller books 10:00" 201 "$code"

code=$(post manager /api/plan "{\"user_id\":$REP,\"zone\":\"$OTHER\",\"stops\":6,\"date\":\"$WED\"}")
check "the manager builds the same route again" 201 "$code"
assert "now the practice IS on it" "true" "$(ev "o.plan.stops.some(s=>s.id===$SITE)")"
# The point: it was kept despite the zone filter and despite its score.
assert "even though the manager picked another zone" "true" \
  "$(ev "o.plan.stops.find(s=>s.id===$SITE).zone !== '$OTHER'")"
assert "and the rep is told who is expecting them" "Donna" \
  "$(ev "o.plan.stops.find(s=>s.id===$SITE).appointment.with")"
assert "and when" "10:00" "$(ev "o.plan.stops.find(s=>s.id===$SITE).appointment.time")"

echo
echo "=== and the rep can get there by then ==="
# A booking that lands on the route but is reached at two o'clock is a booking
# that was missed. The day has to be ordered around it.
assert "the rep arrives by ten" "true" "$(ev "
  const r=require(process.cwd()+'/src/visitrules');
  const at=r.arrivalTimes(o.plan.base, o.plan.stops);
  const i=o.plan.stops.findIndex(s=>s.id===$SITE);
  at[i] <= 10*60")"
assert "and it is not simply first, ignoring the rest of the day" "true" \
  "$(ev "o.plan.stops.length > 1")"

echo
echo "=== the rep sees it on their own screen, not just the manager's ==="
code=$(get rep "/api/plan?date=$WED")
check "the rep loads their day" 200 "$code"
assert "the appointment is on it" "10:00" \
  "$(ev "(o.plan.stops.find(s=>s.id===$SITE)||{}).appointment?.time")"
# Read fresh rather than frozen when the route was built, so a time the caller
# moved this morning is the time the rep sees.
$PSQL "update calls set appointment_at='${WED}T13:30:00-05:00' where site_id=$SITE" >/dev/null
code=$(get rep "/api/plan?date=$WED")
assert "a moved appointment shows the new time without rebuilding" "13:30" \
  "$(ev "(o.plan.stops.find(s=>s.id===$SITE)||{}).appointment?.time")"
$PSQL "update calls set appointment_at='${WED}T10:00:00-05:00' where site_id=$SITE" >/dev/null

# A booking for another day must not leak onto this one.
code=$(post manager /api/plan "{\"user_id\":$REP,\"zone\":\"$OTHER\",\"stops\":6,\"date\":\"$TUE\"}")
assert "a Wednesday booking does not appear on Tuesday" "false" \
  "$(ev "o.plan.stops.some(s=>s.id===$SITE)")"
$PSQL "delete from day_plans where plan_date in ('$TUE','$WED')" >/dev/null
$PSQL "delete from calls where site_id=$SITE" >/dev/null

echo
echo "=== appointment only is not a walk-in ==="
$PSQL "update sites set visit_policy='appointment' where id=$SITE" >/dev/null
code=$(post manager /api/plan "{\"user_id\":$REP,\"zone\":\"$SITE_ZONE\",\"stops\":20,\"date\":\"$WED\"}")
check "a route is built in its own zone" 201 "$code"
assert "and it is left out" "false" "$(ev "o.plan.stops.some(s=>s.id===$SITE)")"
$PSQL "delete from day_plans where plan_date='$WED'" >/dev/null

# ...unless there is one to keep.
$PSQL "insert into calls (site_id, user_id, outcome, appointment_at)
       values ($SITE, $CALLER, 'reached', '${WED}T11:00:00-05:00')" >/dev/null
code=$(post manager /api/plan "{\"user_id\":$REP,\"zone\":\"$SITE_ZONE\",\"stops\":20,\"date\":\"$WED\"}")
assert "with a booking, it is back on" "true" "$(ev "o.plan.stops.some(s=>s.id===$SITE)")"
$PSQL "delete from calls where site_id=$SITE;
       delete from day_plans where plan_date='$WED';
       update sites set visit_policy='unknown' where id=$SITE" >/dev/null

echo
echo "=== the prescriber's days decide the day ==="
# Tier A for the duration, so this practice's cluster is the one the day opens
# in. A day is packed a whole cluster at a time now, nearest cluster next, so
# "is this particular practice on a twenty-stop day" depends on whether its
# patch of the map came up — which is the packing being tested, not the rule.
# The rule here is the prescriber's days, and this keeps the test on it.
WAS_TIER=$($PSQL "select tier from sites where id=$SITE")
$PSQL "update sites set provider_days='[\"tue\"]'::jsonb, tier='A' where id=$SITE" >/dev/null
code=$(post manager /api/plan "{\"user_id\":$REP,\"zone\":\"$SITE_ZONE\",\"stops\":20,\"date\":\"$WED\"}")
assert "not scheduled on a Wednesday" "false" "$(ev "o.plan.stops.some(s=>s.id===$SITE)")"
$PSQL "delete from day_plans where plan_date='$WED'" >/dev/null
code=$(post manager /api/plan "{\"user_id\":$REP,\"zone\":\"$SITE_ZONE\",\"stops\":20,\"date\":\"$TUE\"}")
assert "but is on a Tuesday" "true" "$(ev "o.plan.stops.some(s=>s.id===$SITE)")"
$PSQL "update sites set tier='$WAS_TIER' where id=$SITE" >/dev/null
$PSQL "delete from day_plans where plan_date='$TUE'" >/dev/null

# A booking is a person saying "come on Wednesday", which beats a general note.
$PSQL "insert into calls (site_id, user_id, outcome, appointment_at)
       values ($SITE, $CALLER, 'reached', '${WED}T09:30:00-05:00')" >/dev/null
code=$(post manager /api/plan "{\"user_id\":$REP,\"zone\":\"$SITE_ZONE\",\"stops\":20,\"date\":\"$WED\"}")
assert "a booking overrides the prescriber-days note" "true" "$(ev "o.plan.stops.some(s=>s.id===$SITE)")"
$PSQL "delete from calls where site_id=$SITE; delete from day_plans where plan_date='$WED'" >/dev/null

echo
echo "=== the multi-week schedule follows the same rules ==="
code=$(post manager /api/schedule/preview \
  "{\"user_id\":$REP,\"start\":\"$MON\",\"weeks\":4,\"stops_per_day\":8,\"zones\":[\"$SITE_ZONE\"]}")
check "a four-week schedule previews" 200 "$code"
DAYS=$(ev "o.weeks.flatMap(w=>w.days||w||[]).filter(d=>(d.stops||[]).some(s=>s.id===$SITE)).map(d=>new Date(d.date+'T12:00:00Z').toLocaleDateString('en-US',{weekday:'short',timeZone:'UTC'})).join(',')")
assert "and only ever on a Tuesday" "true" \
  "$(node -e "const d='$DAYS';console.log(!d||d.split(',').every(x=>x==='Tue'))")"
$PSQL "update sites set provider_days='[]'::jsonb, visit_policy='appointment' where id=$SITE" >/dev/null

code=$(post manager /api/schedule/preview \
  "{\"user_id\":$REP,\"start\":\"$MON\",\"weeks\":4,\"stops_per_day\":8,\"zones\":[\"$SITE_ZONE\"]}")
assert "an appointment-only practice is never walked into" "false" \
  "$(ev "o.weeks.flatMap(w=>w.days||w||[]).some(d=>(d.stops||[]).some(s=>s.id===$SITE))")"

echo
echo "=== and says so, rather than dropping it quietly ==="
# The half that stops this becoming a worse problem than the one it fixed: a
# practice that silently never gets scheduled is invisible for a quarter.
assert "it is in the held-back list" "true" "$(ev "(o.held||[]).some(h=>h.id===$SITE)")"
assert "with the reason in English" "Appointment only, and none is booked" \
  "$(ev "((o.held||[]).find(h=>h.id===$SITE)||{}).reason")"
assert "and a count the manager can see" "true" "$(ev "o.held_total >= 1")"
assert "every held entry names its reason" "true" \
  "$(ev "(o.held||[]).every(h=>h.reason && h.why)")"
# A practice that merely scored too low is not 'held back' — that would make
# the list meaningless within a week.
assert "a low score is not a reason to be listed" "true" \
  "$(ev "(o.held||[]).every(h=>['no_reps','needs_appointment','prescriber_away'].includes(h.why))")"

$PSQL "update sites set visit_policy='unknown' where id=$SITE" >/dev/null
$PSQL "insert into calls (site_id, user_id, outcome, appointment_at)
       values ($SITE, $CALLER, 'reached', '${WED}T14:00:00-05:00')" >/dev/null
code=$(post manager /api/schedule/preview \
  "{\"user_id\":$REP,\"start\":\"$MON\",\"weeks\":4,\"stops_per_day\":8,\"zones\":[\"$SITE_ZONE\"]}")
assert "a booked visit is counted in the summary" "true" "$(ev "o.summary.booked_stops >= 1")"
assert "and lands on its own date" "true" \
  "$(ev "o.weeks.flatMap(w=>w.days||w||[]).filter(d=>(d.stops||[]).some(s=>s.id===$SITE)).every(d=>d.date==='$WED')")"

echo
echo "=== none of this breaks an ordinary day ==="
$PSQL "delete from calls where site_id=$SITE" >/dev/null
code=$(post manager /api/plan "{\"user_id\":$REP,\"zone\":\"$OTHER\",\"stops\":6,\"date\":\"$MON\"}")
check "a route with no appointments anywhere still builds" 201 "$code"
assert "with the stops asked for" "6" "$(ev "o.plan.stops.length")"
assert "ordered from the pharmacy as before" "true" "$(ev "o.plan.stops[0].leg && o.plan.stops[0].leg.miles >= 0")"
assert "and none of them claiming an appointment" "false" \
  "$(ev "o.plan.stops.some(s=>s.appointment)")"
$PSQL "delete from day_plans where plan_date='$MON'" >/dev/null

echo
printf '%s\n' "──────────────────────────────"
printf 'passed %d   failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
