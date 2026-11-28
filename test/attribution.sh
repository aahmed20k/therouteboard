#!/usr/bin/env bash
# Did the driving and the phoning have anything to do with the referrals?
#
# This is the loop that was open. Everything in the app fed forward — the
# imported list says who prescribes, the score ranks them, a caller rings, a rep visits — and
# nothing fed back, so the ranking could not tell a practice that refers
# because somebody keeps showing up from one that was always going to refer.
#
# What is under test is narrow and worth keeping narrow: when a referral is
# logged, the app looks backwards for the last thing anybody did at that
# practice and records it. The tests below pin that it finds the right touch,
# prefers a visit over a call on the same day, ignores things that establish
# nothing (an abandoned encounter, a voicemail), stops looking after the
# window, and says "nothing preceded this" rather than reaching for the nearest
# thing it can find.
#
# Nothing here claims causation, and neither does the app.
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-attr; mkdir -p "$J"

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

login manager manager@example.test "$PW"
REP=$($PSQL "select id from users where email='rep@example.test'")
CALLER=$($PSQL "select id from users where email='caller@example.test'")
SITE=$($PSQL "select id from sites where active and lat is not null order by id limit 1")
PROV=$($PSQL "select id from providers where site_id=$SITE limit 1")

wipe() { $PSQL "delete from referrals where site_id=$SITE;
                delete from visits where site_id=$SITE;
                delete from calls where site_id=$SITE;" >/dev/null 2>&1; }
# A finished encounter, N days ago, by whoever is named.
# Noon on the business day N days back, not N times twenty-four hours.
#
# Those are different dates for a week after every clock change: nine 24-hour
# periods back from a November evening lands just after midnight eight
# calendar days earlier, because one of the days in between had twenty-five
# hours in it. The app counts business days, so the fixtures have to be built
# in business days or the suite fails once a year for a reason that has
# nothing to do with the code.
BIZ_AGO="(((now() AT TIME ZONE 'America/New_York')::date - interval"
visit() { $PSQL "insert into visits (site_id, user_id, checked_in_at, status, outcome)
                 values ($SITE, $1,
                   $BIZ_AGO '$2 days') + interval '12 hours')
                     AT TIME ZONE 'America/New_York',
                   '${3:-complete}', 'coordinator')" >/dev/null; }
call_it() { $PSQL "insert into calls (site_id, user_id, called_at, outcome)
                   values ($SITE, $1,
                     $BIZ_AGO '$2 days') + interval '12 hours')
                       AT TIME ZONE 'America/New_York',
                     '${3:-reached}')" >/dev/null; }
# The business day, not the container's. A referral typed in Ohio at seven in
# the evening is dated today there and tomorrow in UTC, and dating it the UTC
# way made every evening's gap come out a day wrong — which is the same bug
# this suite exists to catch in src/attribution.js.
BIZ_TODAY=$(TZ=America/New_York date +%F)
log_ref() { post manager /api/referrals \
  "{\"provider_id\":$PROV,\"site_id\":$SITE,\"received_date\":\"$BIZ_TODAY\",\"therapy\":\"IVIG\"}"; }

wipe
trap wipe EXIT

echo "=== a referral with nothing before it says so ==="
code=$(log_ref); check "it logs" 201 "$code"
# The honest answer, and a useful one: somebody is referring for reasons the
# field program has nothing to do with.
assert "and reports nothing preceded it" "" "$(ev "o.followed")"
assert "but it was definitely looked at" "t" \
  "$($PSQL "select attributed_checked_at is not null from referrals where site_id=$SITE order by id desc limit 1")"
wipe

echo
echo "=== a referral after a visit ==="
visit "$REP" 9
code=$(log_ref); check "it logs" 201 "$code"
assert "the visit is what came before it" "visit" "$(ev "o.followed.kind")"
assert "nine days before" "9" "$(ev "o.followed.days_after")"
assert "and it names who was there" "Sam Rep" "$(ev "o.followed.name")"
wipe

echo
echo "=== a referral after a call ==="
call_it "$CALLER" 4
code=$(log_ref); check "it logs" 201 "$code"
assert "the call is what came before it" "call" "$(ev "o.followed.kind")"
assert "naming the caller" "Nora Caller" "$(ev "o.followed.name")"
wipe

echo
echo "=== the most recent touch wins ==="
visit "$REP" 30
call_it "$CALLER" 3
code=$(log_ref)
assert "a call three days ago beats a visit a month ago" "call" "$(ev "o.followed.kind")"
assert "three days" "3" "$(ev "o.followed.days_after")"
wipe

# On the same day a person standing in the office outranks a voice on the phone.
visit "$REP" 5
call_it "$CALLER" 5
code=$(log_ref)
assert "on the same day, the visit wins" "visit" "$(ev "o.followed.kind")"
wipe

echo
echo "=== things that establish nothing are not touches ==="
# A rep who tapped "I'm here" and drove off without finishing.
visit "$REP" 2 "abandoned"
code=$(log_ref)
assert "an unfinished encounter does not count" "" "$(ev "o.followed")"
wipe
visit "$REP" 2 "in_progress"
code=$(log_ref)
assert "nor one still open" "" "$(ev "o.followed")"
wipe

call_it "$CALLER" 2 "voicemail"
code=$(log_ref)
assert "nor does a voicemail" "" "$(ev "o.followed")"
wipe

call_it "$CALLER" 2 "no_answer"
code=$(log_ref)
assert "nor a call nobody answered" "" "$(ev "o.followed")"
wipe

# Blocked at reception is still a human who knows the rep rang.
call_it "$CALLER" 2 "gatekeeper"
code=$(log_ref)
assert "but being blocked at reception does" "call" "$(ev "o.followed.kind")"
wipe

echo
echo "=== the lookback has an end ==="
# Beyond two months, "this followed that" stops being a reasonable thing to say
# about a referral at a busy practice.
visit "$REP" 59
code=$(log_ref)
assert "a visit just inside the window counts" "visit" "$(ev "o.followed.kind")"
wipe
visit "$REP" 75
code=$(log_ref)
assert "one well outside it does not" "" "$(ev "o.followed")"
wipe

echo
echo "=== what it adds up to ==="
visit "$REP" 5
code=$(log_ref)
call_it "$CALLER" 1
code=$(get manager /api/referrals/summary?days=90)
check "a manager can read the summary" 200 "$code"
assert "it counts the referrals" "true" "$(ev "o.referrals >= 1")"
assert "and how many followed something" "true" "$(ev "o.after_a_touch >= 1")"
assert "the window is stated, not implied" "true" "$(ev "o.window_days > 0")"
assert "nothing is left unexamined" "0" "$(ev "o.not_looked_at")"
# Counts, never a ranking of people: see the note in src/attribution.js about
# why a per-person referral league table is a conversation with a lawyer first.
assert "and it is not a league table of people" "false" \
  "$(ev "JSON.stringify(o).includes('by_user') || JSON.stringify(o).includes('leaderboard')")"

echo
echo "=== what my own visits were followed by ==="
code=$(get manager "/api/referrals/mine?user_id=$REP")
check "a manager may ask about a rep" 200 "$code"
assert "and gets their referrals" "true" "$(ev "o.referrals >= 1")"
login rep rep@example.test "$PW"
code=$(get rep /api/referrals/mine)
check "a rep can read their own" 200 "$code"
assert "which is the same number" "true" "$(ev "o.referrals >= 1")"
code=$(get rep "/api/referrals/mine?user_id=$CALLER")
check "but not somebody else's" 403 "$code"
code=$(curl -s -o "$J/out" -w '%{http_code}' "$BASE/api/referrals/mine")
check "and a stranger gets nowhere" 401 "$code"
wipe

echo
echo "=== a referral is never lost to a failed lookback ==="
# The lookback is a nicety; the referral is the record. One must never cost
# the other.
code=$(post manager /api/referrals \
  "{\"provider_id\":$PROV,\"received_date\":\"$(date +%Y-%m-%d)\",\"therapy\":\"SCIG\"}")
check "a referral with no site given still logs" 201 "$code"
assert "and still has an id" "true" "$(ev "o.id > 0")"
wipe

echo
printf '%s\n' "──────────────────────────────"
printf 'passed %d   failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
