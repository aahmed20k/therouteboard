#!/usr/bin/env bash
# Where the practice stands, asked at the end of every visit.
#
# The debrief recorded how the visit felt — how it went, what they asked, what
# the rep was unprepared for — and all of it was for the rep and the talk
# track. None of it answered the only question the rest of the app needs: did
# this practice say anything that changes what happens next.
#
# So one more question, with four answers, and each answer does something:
#
#   has_patient  somebody is about to send a referral. The practice becomes a
#                lead and intake is told to watch for it.
#   interested   nothing today. Come back in three weeks.
#   not_now      come back in three months. Not dead — "not now" on one
#                morning is not a practice writing us off.
#   no_access    never got in front of anyone. The cadence already covers it;
#                the only thing worth keeping is a name, if they got one.
#
# It is required, and it starts unanswered: a dropdown sitting on the first
# option collects that option by accident, and this one has consequences.
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-stance; mkdir -p "$J"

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
# The same, for an expression that is not a path off the response — a regex
# test, say. v() prepends "o" and this one does not.
ev() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval(process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }

login rep     rep@example.test "$PW"
login manager manager@example.test "$PW"
login intake  intake@example.test "$PW"

REP=$($PSQL "select id from users where email='rep@example.test'")
INTAKE=$($PSQL "select id from users where email='intake@example.test'")

# Business dates, not the container's. The database session runs in UTC, so
# current_date is already tomorrow for the last few hours of every working day.
TODAY=$(TZ=America/New_York date +%F)
IN21=$(date -d "$TODAY +21 days" +%F)
IN90=$(date -d "$TODAY +90 days" +%F)

# Four practices this suite owns, one per answer, taken from the quiet end of
# the list so the queue-ordering suites keep their own.
read -r S1 S2 S3 S4 <<<"$($PSQL "select string_agg(id::text,' ' order by id)
  from (select id from sites where active order by id desc limit 4) t")"

NOTE0=$($PSQL "select coalesce(max(id),0) from notifications")
VIS0=$($PSQL "select coalesce(max(id),0) from visits")
CON0=$($PSQL "select coalesce(max(id),0) from site_contacts")

clean() {
  $PSQL "delete from visits where id > $VIS0;
         delete from visits where user_id = $REP and status = 'in_progress';
         delete from site_contacts where id > $CON0;
         update sites set lead='none', lead_at=null, lead_by=null, lead_note=null
          where id in ($S1,$S2,$S3,$S4);" >/dev/null 2>&1
}
clean
trap clean EXIT

# Begin an encounter at a site and print its id.
begin() {
  as rep POST /api/encounters "{\"site_id\":$1}" >/dev/null
  v ".encounter.id"
}
lead() { $PSQL "select lead from sites where id = $1"; }
due() { $PSQL "select coalesce(next_visit_due::text,'-') from visits where id = $1"; }
stance() { $PSQL "select coalesce(debrief->>'practice_stance','-') from visits where id = $1"; }

echo "=== it has to be answered ==="
ENC=$(begin "$S1")
code=$(as rep POST "/api/encounters/$ENC/end" '{"outcome":"staff","debrief":{"how_it_went":"Well"}}')
check "finishing without saying where they stand" 400 "$code"
assert "  and it says which question" "true" "$(ev "/stand|stance/i.test(o.error)")"
assert "  and the encounter is still running" "in_progress" \
  "$($PSQL "select status from visits where id = $ENC")"

code=$(as rep POST "/api/encounters/$ENC/end" \
  '{"outcome":"staff","debrief":{"how_it_went":"Well","practice_stance":"not_interested"}}')
check "an answer nobody recognises" 400 "$code"
assert "  and it lists the real ones" "true" "$(ev "/has_patient/.test(o.error)")"
assert "  the encounter is still running" "in_progress" \
  "$($PSQL "select status from visits where id = $ENC")"

echo
echo "=== they have a patient for us ==="
code=$(as rep POST "/api/encounters/$ENC/end" \
  '{"outcome":"prescriber","debrief":{"how_it_went":"Well","practice_stance":"has_patient"}}')
check "the rep writes it up" 200 "$code"
assert "the practice becomes a lead" "lead" "$(lead "$S1")"
assert "  and who said so is recorded" "$REP" \
  "$($PSQL "select coalesce(lead_by,0) from sites where id = $S1")"
assert "the answer is stored on the visit" "has_patient" "$(stance "$ENC")"
# A referral is coming; a revisit in three weeks would be a guess sitting on
# the practice looking like a plan.
assert "and no revisit date is invented" "-" "$(due "$ENC")"

echo
echo "=== intake is told to watch for it ==="
assert "intake gets a notice" "1" \
  "$($PSQL "select count(*) from notifications
             where id > $NOTE0 and user_id = $INTAKE and kind = 'referral_expected'")"
assert "  naming the practice" "t" \
  "$($PSQL "select exists(select 1 from notifications
             where id > $NOTE0 and user_id = $INTAKE and kind = 'referral_expected'
               and title like '%' || (select name from sites where id = $S1) || '%')")"
assert "  and the rep who was there" "t" \
  "$($PSQL "select exists(select 1 from notifications n
             where n.id > $NOTE0 and n.user_id = $INTAKE and n.kind = 'referral_expected'
               and n.title || ' ' || coalesce(n.body,'')
                   like '%' || (select name from users where id = $REP) || '%')")"
# The rep is told what the practice said; nobody is told how many referrals
# anybody is credited with. See the note in src/attribution.js.
assert "  and counts nobody's referrals" "f" \
  "$($PSQL "select coalesce(bool_or(coalesce(body,'') ~ '[0-9]+ referral'), false)
             from notifications where id > $NOTE0 and kind = 'referral_expected'")"
assert "the manager is not copied in on it" "0" \
  "$($PSQL "select count(*) from notifications n join users u on u.id = n.user_id
             where n.id > $NOTE0 and n.kind = 'referral_expected' and u.role = 'manager'")"

echo
echo "=== interested, but nothing today ==="
ENC=$(begin "$S2")
code=$(as rep POST "/api/encounters/$ENC/end" \
  '{"outcome":"coordinator","debrief":{"how_it_went":"Mixed","practice_stance":"interested"}}')
check "the rep writes it up" 200 "$code"
assert "come back in three weeks" "$IN21" "$(due "$ENC")"
assert "it is not a lead yet" "none" "$(lead "$S2")"
assert "and intake hears nothing" "0" \
  "$($PSQL "select count(*) from notifications
             where id > $NOTE0 and kind = 'referral_expected'
               and title like '%' || (select name from sites where id = $S2) || '%'")"

# The rep standing in the office knows better than the default.
ENC=$(begin "$S2")
code=$(as rep POST "/api/encounters/$ENC/end" \
  "{\"outcome\":\"coordinator\",\"next_visit_due\":\"$TODAY\",
    \"debrief\":{\"how_it_went\":\"Well\",\"practice_stance\":\"interested\"}}")
check "a rep who set their own date" 200 "$code"
assert "  keeps it" "$TODAY" "$(due "$ENC")"

echo
echo "=== not now ==="
ENC=$(begin "$S3")
code=$(as rep POST "/api/encounters/$ENC/end" \
  '{"outcome":"staff","debrief":{"how_it_went":"Poorly","practice_stance":"not_now"}}')
check "the rep writes it up" 200 "$code"
assert "come back in three months" "$IN90" "$(due "$ENC")"
# "Not now" is not "never": marking it dead would take the practice out of the
# ranking on one receptionist's bad morning.
assert "the practice is not marked dead" "none" "$(lead "$S3")"

echo
echo "=== never got in front of anyone ==="
ENC=$(begin "$S4")
code=$(as rep POST "/api/encounters/$ENC/end" \
  '{"outcome":"materials","contact_name":"Dana Reyes","contact_role":"front desk",
    "save_contact":false,
    "debrief":{"how_it_went":"Could not get in front of anyone","practice_stance":"no_access"}}')
check "the rep writes it up" 200 "$code"
# A name is the only thing worth having from a visit that got nowhere, so it
# is kept whether or not the box was ticked.
assert "the name they did get is kept anyway" "1" \
  "$($PSQL "select count(*) from site_contacts
             where site_id = $S4 and name = 'Dana Reyes' and id > $CON0")"
assert "  and only once" "1" \
  "$($PSQL "select count(*) from site_contacts where site_id = $S4 and id > $CON0")"
assert "no date is set — the cadence already has this" "-" "$(due "$ENC")"
assert "and nothing about the practice changes" "none" "$(lead "$S4")"

ENC=$(begin "$S4")
code=$(as rep POST "/api/encounters/$ENC/end" \
  '{"outcome":"materials","debrief":{"how_it_went":"Poorly","practice_stance":"no_access"}}')
check "nobody's name to keep" 200 "$code"
assert "  and nothing is written" "1" \
  "$($PSQL "select count(*) from site_contacts where site_id = $S4 and id > $CON0")"

echo
echo "=== where it shows up afterwards ==="
code=$(as rep GET "/api/sites/$S1")
check "the practice's own card loads" 200 "$code"
assert "  and carries what they said" "has_patient" \
  "$(v ".recent_visits[0].debrief.practice_stance")"
code=$(as manager GET "/api/debriefs?days=90")
check "the manager's debriefs load" 200 "$code"
assert "  with a count per answer" "true" "$(ev "!!o.stances")"
assert "  and at least one that has a patient" "true" \
  "$(ev "(o.stances.find(s=>s.stance==='has_patient')||{}).n >= 1")"
assert "  the words, not just the code" "true" \
  "$(ev "(o.stances.find(s=>s.stance==='has_patient')||{}).label.length > 8")"
assert "  and every encounter row says where it stands" "has_patient" \
  "$(ev "(o.debriefs.find(d=>d.site_id===$S1)||{debrief:{}}).debrief.practice_stance")"
code=$(as rep GET /api/debrief-questions)
check "the question is served to the form" 200 "$code"
assert "  as a choice with four answers" "4" \
  "$(ev "(o.find(q=>q.key==='practice_stance')||{options:[]}).options.length")"
assert "  and it starts unanswered" "true" \
  "$(ev "!!(o.find(q=>q.key==='practice_stance')||{}).placeholder")"

echo
echo "=== debriefs written before this existed ==="
# Every visit already in the table was written up without this question, and
# those screens still have to render.
OLD=$($PSQL "insert into visits (site_id, user_id, status, outcome, checked_in_at, started_at,
               ended_at, duration_seconds, debrief, covered)
             values ($S2, $REP, 'complete', 'staff', now() - interval '20 days',
               now() - interval '20 days', now() - interval '20 days', 900,
               '{\"how_it_went\":\"Well\"}'::jsonb, '[]'::jsonb) returning id" | head -1)
code=$(as manager GET "/api/debriefs?days=90")
check "they still load" 200 "$code"
assert "  and the old one is listed" "true" "$(v ".debriefs.some(d=>d.id===$OLD)")"
assert "  with nothing invented for it" "" \
  "$(ev "(o.debriefs.find(d=>d.id===$OLD)||{debrief:{}}).debrief.practice_stance")"
code=$(as rep GET "/api/sites/$S2")
check "the practice card still loads" 200 "$code"

echo
echo "=== what has not changed ==="
ENC=$(begin "$S3")
code=$(as rep POST "/api/encounters/$ENC/end" \
  '{"outcome":"wizard","debrief":{"how_it_went":"Well","practice_stance":"interested"}}')
check "a nonsense outcome is still refused" 400 "$code"
code=$(as rep POST "/api/encounters/$ENC/end" \
  '{"outcome":"staff","debrief":{"practice_stance":"interested"}}')
check "and how it went is still required" 400 "$code"
code=$(as manager POST "/api/encounters/$ENC/abandon" '{"reason":"testing"}')
check "abandoning still needs no stance" 200 "$code"
assert "  and the practice is untouched by it" "none" "$(lead "$S3")"

echo
echo "=== nothing about a patient, in a debrief either ==="
ENC=$(begin "$S1")
code=$(as rep POST "/api/encounters/$ENC/end" \
  '{"outcome":"staff","debrief":{"how_it_went":"Well","practice_stance":"interested",
    "went_well":"Took the referral for DOB 03/14/1961"}}')
check "a date of birth in an answer is refused" 400 "$code"
assert "  and says the rule" "true" "$(ev "/no patient details/i.test(o.error)")"
assert "  and the encounter is still running" "in_progress" \
  "$($PSQL "select status from visits where id = $ENC")"
code=$(as rep POST "/api/encounters/$ENC/end" \
  '{"outcome":"staff","note":"MRN 4482910 was on the form",
    "debrief":{"how_it_went":"Well","practice_stance":"interested"}}')
check "and in the note" 400 "$code"
code=$(as rep POST "/api/encounters/$ENC/end" \
  '{"outcome":"staff","note":"Visited 03/14/2026, ask for Dana on (513) 555-0142",
    "debrief":{"how_it_went":"Well","practice_stance":"interested"}}')
check "a note about the practice goes through" 200 "$code"

echo
printf '%s\n' "──────────────────────────────"
printf 'passed %d   failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
