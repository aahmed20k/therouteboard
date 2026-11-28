#!/usr/bin/env bash
# End-to-end check against a running server. Exercises each role's real path and
# asserts the permission boundaries actually hold.
set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
# The contact list to import: the synthetic fixture by default, named here so
# it can be pointed elsewhere without editing three curl lines.
RB_FIXTURE="${RB_FIXTURE:-test/fixtures/big.xlsx}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d ${TESTDB:-routeboard} -tAc"
PASS=0; FAIL=0
J=/tmp/rb-jars; mkdir -p "$J"

login() { # role email
  curl -s -c "$J/$1.jar" -H 'Content-Type: application/json' \
    -d "{\"email\":\"$2\",\"password\":\"$PW\"}" "$BASE/api/login" > "$J/$1.login"
}
as() { # role method path [json]
  local role=$1 method=$2 path=$3 body=${4:-}
  if [ -n "$body" ]; then
    curl -s -o "$J/out" -w '%{http_code}' -b "$J/$role.jar" -X "$method" \
      -H 'Content-Type: application/json' -d "$body" "$BASE$path"
  else
    curl -s -o "$J/out" -w '%{http_code}' -b "$J/$role.jar" -X "$method" "$BASE$path"
  fi
}
check() { # label expected_code actual_code
  if [ "$2" = "$3" ]; then printf 'ok    %-52s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-52s got %s want %s\n' "$1" "$3" "$2"; sed -n '1,3p' "$J/out"; FAIL=$((FAIL+1)); fi
}
assert() { # label expected actual
  if [ "$2" = "$3" ]; then printf 'ok    %-52s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-52s got "%s" want "%s"\n' "$1" "$3" "$2"; FAIL=$((FAIL+1)); fi
}
jqv() { node -e "const d=require('fs').readFileSync('$J/out','utf8');const o=JSON.parse(d);console.log(eval('o'+process.argv[1]))" "$1" 2>/dev/null; }

echo "=== sign in ==="
for r in manager rep owner intake; do
  login "$r" "$r@example.test"
  code=$(as "$r" GET /api/me); check "$r can read own session" 200 "$code"
done

echo
echo "=== unauthenticated is refused ==="
code=$(curl -s -o "$J/out" -w '%{http_code}' "$BASE/api/sites"); check "no cookie -> 401" 401 "$code"
code=$(curl -s -o "$J/out" -w '%{http_code}' -H 'Content-Type: application/json' \
  -d '{"email":"manager@example.test","password":"wrong"}' "$BASE/api/login")
check "wrong password -> 401" 401 "$code"

echo
echo "=== sites ==="
code=$(as rep GET /api/sites); check "rep lists sites" 200 "$code"
echo "      sites visible to rep: $(jqv '.total')  (filtered: $(jqv '.count'))"
code=$(as rep GET '/api/sites?opportunity=win&sort=win'); check "rep filters winnable" 200 "$code"
echo "      winnable sites: $(jqv '.count')"
code=$(as rep GET '/api/sites?opportunity=rival'); check "rep filters rival-facing" 200 "$code"
echo "      rival-facing sites: $(jqv '.count')"
code=$(as rep GET '/api/sites?q=riverhills'); check "rep searches by name" 200 "$code"
code=$(as rep GET '/api/sites?q=1760432760'); check "rep searches by NPI" 200 "$code"
echo "      NPI search hits: $(jqv '.count')"

echo
echo "=== permission boundaries ==="
code=$(as rep PATCH /api/sites/1 '{"tier":"A"}');      check "rep cannot edit a site" 403 "$code"
code=$(as rep GET /api/users);                          check "rep cannot list users" 403 "$code"
code=$(as rep GET /api/dashboard);                      check "rep cannot see dashboard" 403 "$code"
code=$(as rep GET /api/import/history);                 check "rep cannot see imports" 403 "$code"
code=$(as owner POST /api/visits '{"site_id":1,"outcome":"staff"}'); check "owner cannot log a visit" 403 "$code"
code=$(as owner GET /api/users);                        check "owner cannot list users" 403 "$code"
code=$(as intake GET /api/dashboard);                   check "intake cannot see dashboard" 403 "$code"
code=$(as intake POST /api/plan '{"zone":"Cincinnati","stops":8}'); check "intake cannot build a route" 403 "$code"
code=$(as owner GET /api/dashboard);                    check "owner CAN see dashboard" 200 "$code"
code=$(as manager GET /api/users);                      check "manager CAN list users" 200 "$code"

echo
echo "=== zones and route building ==="
code=$(as rep GET /api/zones); check "zones listed" 200 "$code"
# Re-importing a list leaves the old zone rows behind — they are kept because
# past routes point at them — but an empty zone is not a zone anybody can pick,
# and this list only ever fills a dropdown.
assert "and none of them is empty" "true" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.length > 0 && o.every(z => z.sites > 0))")"
assert "every one is named" "true" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.every(z => typeof z.name === 'string' && z.name.trim().length > 0))")"
ZONE=$(node -e "const o=require('/tmp/rb-jars/out');" 2>/dev/null; node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const z=o.filter(x=>x.sites>2).sort((a,b)=>b.winnable-a.winnable)[0];console.log(z.name)")
echo "      busiest zone: $ZONE"
# a day the manager planned is not the rep's to rebuild, so clear today first
TODAY_RESET=$(node -e "console.log(require('$PWD/src/clock').todayIn())")
$PSQL "delete from day_plans where user_id=(select id from users where email='rep@example.test') and plan_date='$TODAY_RESET'" >/dev/null
code=$(as rep POST /api/plan "{\"zone\":\"$ZONE\",\"stops\":8}"); check "rep builds own route" 201 "$code"
echo "      stops: $(jqv '.plan.stops.length')  miles: $(jqv '.plan.total_miles')  minutes: $(jqv '.plan.total_minutes')"
code=$(as rep GET /api/plan); check "rep reads own route" 200 "$code"
STOP1=$(jqv '.plan.stops[0].id'); STOPID=$(jqv '.plan.stops[0].stop_id')
echo "      first stop site id: $STOP1 (stop $STOPID)"
# A skip has to say why now: "the office was closed" and "they asked me to
# leave" want completely different answers, and before this they looked the
# same in the data.
code=$(as rep PATCH "/api/plan/stops/$STOPID" '{"status":"skipped","skip_reason":"closed"}')
check "rep skips a stop" 200 "$code"
code=$(as rep PATCH "/api/plan/stops/$STOPID" '{"status":"skipped"}')
check "but not without saying why" 400 "$code"
code=$(as rep PATCH "/api/plan/stops/$STOPID" '{"status":"pending"}'); check "rep un-skips a stop" 200 "$code"
code=$(as manager POST /api/plan "{\"zone\":\"$ZONE\",\"stops\":6,\"user_id\":2}")
check "manager assigns a route to the rep" 201 "$code"
code=$(as rep POST /api/plan '{"zone":"Cincinnati","stops":8,"user_id":1}')
check "rep cannot build for someone else" 403 "$code"

echo
echo "=== check-in and the geofence ==="
code=$(as rep GET "/api/sites/$STOP1"); check "site detail loads" 200 "$code"
SLAT=$(jqv '.lat'); SLNG=$(jqv '.lng')
echo "      site at $SLAT,$SLNG — providers: $(jqv '.providers.length')"
# at the address
code=$(as rep POST /api/visits "{\"site_id\":$STOP1,\"outcome\":\"coordinator\",\"contact_name\":\"Dana Reyes\",\"contact_role\":\"referral coordinator\",\"save_contact\":true,\"note\":\"Dropped benefits sheet\",\"next_action\":\"Follow up in 2 weeks\",\"lat\":$SLAT,\"lng\":$SLNG}")
check "visit at the address accepted" 201 "$code"
echo "      geofence meters: $(jqv '.geofence_meters')"
# far away: a rep logging from the couch
code=$(as rep POST /api/visits "{\"site_id\":$STOP1,\"outcome\":\"staff\",\"lat\":40.5,\"lng\":-83.0}")
check "visit far away still logged (and flagged)" 201 "$code"
echo "      geofence meters: $(jqv '.geofence_meters')"
# claimed distance must be ignored
code=$(as rep POST /api/visits "{\"site_id\":$STOP1,\"outcome\":\"staff\",\"lat\":40.5,\"lng\":-83.0,\"meters_from_site\":5}")
check "client-sent distance is ignored" 201 "$code"
M=$(jqv '.geofence_meters')
node -e "process.exit(Number('$M') > 100000 ? 0 : 1)" \
  && { printf 'ok    %-52s %s\n' "server recomputed distance, not 5 m" "${M%.*}m"; PASS=$((PASS+1)); } \
  || { printf 'FAIL  %-52s %s\n' "server trusted the client distance" "$M"; FAIL=$((FAIL+1)); }
# no location at all
code=$(as rep POST /api/visits "{\"site_id\":$STOP1,\"outcome\":\"materials\"}")
check "visit with no location accepted" 201 "$code"
code=$(as rep POST /api/visits "{\"site_id\":$STOP1,\"outcome\":\"nonsense\"}")
check "bad outcome rejected" 400 "$code"
code=$(as rep POST /api/visits '{"outcome":"staff"}')
check "visit without a site rejected" 400 "$code"

echo
echo "=== closed office does not reset the cadence clock ==="
code=$(as manager GET "/api/sites/$STOP1"); V_BEFORE=$(jqv '.last_visit_at')
code=$(as rep POST /api/visits "{\"site_id\":$STOP1,\"outcome\":\"closed\"}"); check "closed visit logged" 201 "$code"
code=$(as manager GET "/api/sites/$STOP1"); V_AFTER=$(jqv '.last_visit_at')
if [ "$V_BEFORE" = "$V_AFTER" ]; then
  printf 'ok    %-52s unchanged\n' "closed office left last_visit_at alone"; PASS=$((PASS+1))
else
  printf 'FAIL  %-52s %s -> %s\n' "closed office reset the clock" "$V_BEFORE" "$V_AFTER"; FAIL=$((FAIL+1))
fi

echo
echo "=== visit visibility ==="
code=$(as rep GET /api/visits);     check "rep sees own visits" 200 "$code"
echo "      rep visit count: $(jqv '.visits.length')"
code=$(as manager GET /api/visits); check "manager sees all visits" 200 "$code"
echo "      manager visit count: $(jqv '.visits.length')"
code=$(as owner GET /api/visits);   check "owner sees all visits" 200 "$code"

echo
echo "=== manager edits a site ==="
code=$(as manager PATCH "/api/sites/$STOP1" '{"tier":"A","cadence_days":14,"best_window":"Tue/Thu 9-11a","name_verified":true}')
check "manager edits tier/cadence/window" 200 "$code"
echo "      tier now: $(jqv '.tier')  cadence: $(jqv '.cadence_days')  score: $(jqv '.score')"
code=$(as manager PATCH "/api/sites/$STOP1" '{"tier":"Z"}'); check "invalid tier rejected" 400 "$code"
code=$(as manager PATCH "/api/sites/$STOP1" '{"lat":39.1,"lng":-84.5}'); check "manager sets real coordinates" 200 "$code"
echo "      geo_source now: $(jqv '.geo_source')"

echo
echo "=== referrals and attribution ==="
# Find a prescriber who is actually in whatever list got imported.
#
# This used to search for one fixed name. Against any other list the search
# came back empty, PROV was blank, and
# the referral two lines down was posted with no prescriber — a 400 that
# looked like the referral endpoint was broken when it was the fixture.
#
# Taking the first prescriber at the first practice works whatever is loaded,
# and still exercises the search: the name is read back out of the practice
# and typed into it, which is what intake actually does.
code=$(as intake GET '/api/sites?limit=1&has_providers=1'); check "intake reads the list" 200 "$code"
ASITE=$(node -e "
const a=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log((a.sites && a.sites[0] || {}).id || '')")
code=$(as intake GET "/api/sites/$ASITE"); check "and opens a practice" 200 "$code"
# Surname only. The list stores names as "OBRIEN, JUNO", and the search
# matches on the surname.
PNAME=$(node -e "
const s=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const p=(s.providers||[])[0]||{};
const n=String(p.name||'').replace(/,.*$/, '').trim().split(/\\s+/);
console.log(n[n.length-1]||'')")
code=$(as intake GET "/api/providers/search?q=$PNAME"); check "intake searches prescribers" 200 "$code"
PROV=$(jqv '[0].id'); PSITE=$(jqv '[0].site_id')
echo "      searched for \"$PNAME\""

echo "      matched provider id $PROV at site $PSITE"
# duplicate_ok because this suite runs repeatedly against the same fixture
# practice; the guard against logging the same fax twice is tested properly in
# test/referral-care.sh. The business day, not the container's UTC one.
code=$(as intake POST /api/referrals "{\"provider_id\":$PROV,\"site_id\":$PSITE,\"received_date\":\"$(TZ=America/New_York date +%F)\",\"therapy\":\"IVIG\",\"status\":\"received\",\"duplicate_ok\":true}")
check "intake logs a referral" 201 "$code"
code=$(as intake POST /api/referrals '{"received_date":"2026-10-01"}')
check "referral with no source rejected" 400 "$code"
code=$(as intake GET /api/referrals); check "intake reads referrals" 200 "$code"
code=$(as rep GET /api/referrals);    check "rep cannot read referrals" 403 "$code"
code=$(as owner GET /api/referrals);  check "owner can read referrals" 200 "$code"

echo
echo "=== dashboard ==="
code=$(as owner GET /api/dashboard); check "dashboard renders" 200 "$code"
echo "      visits 7d: $(jqv '.activity.visits_7')  at-address: $(jqv '.activity.at_address_pct')%"
echo "      sites: $(jqv '.coverage.sites')  on our lines: $(jqv '.coverage.served_sites')  never visited: $(jqv '.coverage.never_visited')"
echo "      top target: $(jqv '.top_targets[0].name') (score $(jqv '.top_targets[0].score'))"

echo
echo "=== users and invites ==="
# unique address per run so the suite is repeatable without a manual cleanup
NEWMAIL="newrep-$$-$(date +%s)@example.test"
code=$(as manager POST /api/users "{\"email\":\"$NEWMAIL\",\"name\":\"New Rep\",\"role\":\"rep\"}")
check "manager invites a rep" 201 "$code"
INV=$(jqv '.invite_url'); NEWID=$(jqv '.user.id')
TOKEN="${INV##*token=}"
code=$(as manager POST /api/users "{\"email\":\"$NEWMAIL\",\"name\":\"Dup\",\"role\":\"rep\"}")
check "duplicate email rejected" 400 "$code"
code=$(as manager POST /api/users '{"email":"x@y.test","name":"X","role":"wizard"}')
check "invalid role rejected" 400 "$code"
code=$(as manager POST /api/users '{"email":"notanemail","name":"X","role":"rep"}')
check "invalid email rejected" 400 "$code"
# the page asks this before showing a password form it may not be able to use
code=$(curl -s -o "$J/out" -w '%{http_code}' "$BASE/api/invite/check?token=$TOKEN")
check "an unused invite checks out" 200 "$code"
assert "and reports itself valid" "true" "$(jqv '.valid')"
code=$(curl -s -o "$J/out" -w '%{http_code}' -c "$J/new.jar" -H 'Content-Type: application/json' \
  -d "{\"token\":\"$TOKEN\",\"password\":\"anotherlongpassword\"}" "$BASE/api/invite/accept")
check "invitee sets their own password" 200 "$code"
curl -s -o "$J/out" "$BASE/api/invite/check?token=$TOKEN" >/dev/null
assert "the same invite is spent afterwards" "false" "$(jqv '.valid')"
curl -s -o "$J/out" "$BASE/api/invite/check?token=bogus" >/dev/null
assert "a bogus token is not valid" "false" "$(jqv '.valid')"
KEYS=$(node -e "console.log(Object.keys(JSON.parse(require('fs').readFileSync('$J/out','utf8'))).join(','))")
assert "and the check leaks nothing else" "valid" "$KEYS"
code=$(curl -s -o "$J/out" -w '%{http_code}' -H 'Content-Type: application/json' \
  -d "{\"token\":\"$TOKEN\",\"password\":\"anotherlongpassword\"}" "$BASE/api/invite/accept")
check "invite token cannot be reused" 400 "$code"
code=$(curl -s -o "$J/out" -w '%{http_code}' -H 'Content-Type: application/json' \
  -d '{"token":"bogus","password":"anotherlongpassword"}' "$BASE/api/invite/accept")
check "bogus invite token rejected" 400 "$code"
code=$(as manager PATCH "/api/users/$NEWID" '{"active":false}'); check "manager disables a user" 200 "$code"
code=$(as manager PATCH /api/users/1 '{"active":false}'); check "manager cannot disable self" 400 "$code"
code=$(curl -s -o "$J/out" -w '%{http_code}' -b "$J/new.jar" "$BASE/api/me")
check "disabled user's session is dead" 401 "$code"

echo
echo "=== short password refused ==="
code=$(as manager POST /api/password '{"current":"localtestpassword1","next":"short"}')
check "short new password rejected" 400 "$code"

echo
echo "=== import through the API ==="
code=$(curl -s -o "$J/out" -w '%{http_code}' -b "$J/manager.jar" \
  -F "file=@$RB_FIXTURE" "$BASE/api/import/preview")
check "manager previews an import" 200 "$code"
echo "      rows $(jqv '.row_count')  sites $(jqv '.site_count')  new $(jqv '.sites_new')  warnings $(jqv '.warnings.length')"
code=$(curl -s -o "$J/out" -w '%{http_code}' -b "$J/rep.jar" \
  -F "file=@$RB_FIXTURE" "$BASE/api/import/preview")
check "rep cannot import" 403 "$code"
code=$(curl -s -o "$J/out" -w '%{http_code}' -b "$J/manager.jar" \
  -F "preserve_manual=true" -F "file=@$RB_FIXTURE" "$BASE/api/import/commit")
check "manager commits the import" 200 "$code"
echo "      sites +$(jqv '.sitesCreated')/~$(jqv '.sitesUpdated')  providers +$(jqv '.providersCreated')/~$(jqv '.providersUpdated')"

echo
echo "=== hand edits survive a re-import ==="
code=$(as manager GET "/api/sites/$STOP1")
echo "      after re-import: tier=$(jqv '.tier') cadence=$(jqv '.cadence_days') window=\"$(jqv '.best_window')\" geo=$(jqv '.geo_source') lat=$(jqv '.lat')"
T=$(jqv '.tier'); C=$(jqv '.cadence_days'); G=$(jqv '.geo_source')
[ "$T" = "A" ] && { printf 'ok    %-52s A\n' "tier survived re-import"; PASS=$((PASS+1)); } \
               || { printf 'FAIL  %-52s %s\n' "tier was overwritten" "$T"; FAIL=$((FAIL+1)); }
[ "$C" = "14" ] && { printf 'ok    %-52s 14\n' "cadence survived re-import"; PASS=$((PASS+1)); } \
                || { printf 'FAIL  %-52s %s\n' "cadence was overwritten" "$C"; FAIL=$((FAIL+1)); }
[ "$G" = "manual" ] && { printf 'ok    %-52s manual\n' "manual coordinates survived re-import"; PASS=$((PASS+1)); } \
                    || { printf 'FAIL  %-52s %s\n' "coordinates were overwritten" "$G"; FAIL=$((FAIL+1)); }

echo
echo "=== page routing per role ==="
# manager:/route is 200 because the Routes tab links to it — "view" on a
# route opens that rep's day on this page. It used to 403, which made the one
# link the one role that sees that tab would click a dead end. An owner still
# gets 403: they read the dashboard, they do not look at how a day is laid out.
for pair in "rep:/route:200" "rep:/manage:403" "rep:/dashboard:403" \
            "manager:/manage:200" "manager:/route:200" \
            "owner:/dashboard:200" "owner:/route:403" \
            "intake:/intake:200" "intake:/manage:403"; do
  IFS=: read -r role path want <<< "$pair"
  code=$(curl -s -o /dev/null -w '%{http_code}' -b "$J/$role.jar" "$BASE$path")
  check "$role GET $path" "$want" "$code"
done
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/route"); check "signed out /route redirects" 302 "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/login"); check "login page is public" 200 "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/static/css/app.css"); check "stylesheet served" 200 "$code"
code=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/nope"); check "unknown page -> 404" 404 "$code"

echo
echo "=== sign out ==="
code=$(as rep POST /api/logout '{}'); check "rep signs out" 200 "$code"
code=$(as rep GET /api/me);           check "session is gone" 401 "$code"

# leave no test accounts behind
psql -h 127.0.0.1 -p 5433 -U postgres -d ${TESTDB:-routeboard} -qc \
  "delete from users where email = '$NEWMAIL'" >/dev/null 2>&1 || true

echo
echo "────────────────────────────────"
echo "passed $PASS   failed $FAIL"
[ "$FAIL" -eq 0 ] || exit 1
