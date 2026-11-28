#!/usr/bin/env bash
# Clearing test data.
#
# The only action in the app with no undo, so the boundary around it gets more
# attention than the feature itself: who may do it, that the word has to be
# typed, that a group clears what it says and nothing else, and above all that
# no combination of it can delete the accounts or the settings. A manager who
# clears the wrong thing loses a week of test data; a manager who deletes the
# users loses the app.
#
# This is the one suite whose job is to destroy things, which makes it the one
# suite that has to put everything back. Every other suite reads the same
# fixture — the imported site list, the visits, the referrals — and a run that
# left those cleared would quietly break the next run of everything else. (It
# did exactly that once: gaps.sh started failing on a scoring assertion
# because this file had wiped the visits out from under it.)
#
# So: copy every table any group can touch to disk first, and restore it on
# the way out, whether the suite passed, failed or was interrupted.
#
# Needs a running server and a migrated database with a list imported.
set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PG="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB"
PSQL="$PG -tAc"
PASS=0; FAIL=0
J=/tmp/rb-reset; mkdir -p "$J"

# Parent-first. Restoring runs in this order; truncating does not care.
#
# import_batches comes before sites: sites.last_seen_batch references it, and
# restoring sites first fails the whole \copy on a foreign key — which is how
# this suite once silently emptied the sites table and reported success,
# because the restore's errors went to /dev/null. Hence the loud check below.
TABLES="zones import_batches sites providers provider_therapies day_plans \
plan_stops visits calls referrals site_contacts route_pings rep_positions"

SNAP="$J/snapshot"; rm -rf "$SNAP"; mkdir -p "$SNAP"
for t in $TABLES; do
  $PG -qc "\\copy $t TO '$SNAP/$t.tsv'" >/dev/null || { echo "could not snapshot $t"; exit 1; }
done

restore() {
  local rc=$?
  local broke=0
  $PSQL "TRUNCATE $(echo "$TABLES" | tr -s ' \n' ',,' | sed 's/,$//') CASCADE" >/dev/null
  for t in $TABLES; do
    if ! $PG -qc "\\copy $t FROM '$SNAP/$t.tsv'" >/dev/null 2>"$J/restore.err"; then
      echo "RESTORE FAILED for $t — the database is NOT back as it was:"
      sed 's/^/      /' "$J/restore.err"
      broke=1
    fi
  done
  # the id sequences have to follow the rows back, or the next insert collides
  $PSQL "DO \$\$ DECLARE r record; s text; mx bigint; BEGIN
    FOR r IN SELECT unnest(string_to_array('$(echo $TABLES | tr -s ' ' ',')', ',')) AS t LOOP
      -- provider_therapies is a join table with no id of its own
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = r.t AND column_name = 'id');
      s := pg_get_serial_sequence(r.t, 'id');
      IF s IS NOT NULL THEN
        EXECUTE format('SELECT COALESCE(max(id),0) FROM %I', r.t) INTO mx;
        PERFORM setval(s, GREATEST(mx, 1));
      END IF;
    END LOOP;
  END \$\$;" >/dev/null

  # A restore that half-works is worse than one that fails: every later suite
  # would read a database missing rows nobody deleted on purpose.
  local back
  back=$($PSQL "select count(*) from sites")
  if [ "$broke" = "1" ] || [ "${back:-0}" -eq 0 ]; then
    echo "FAIL  the snapshot did not go back (sites=${back:-?}); snapshot kept at $SNAP"
    exit 1
  fi
  exit $rc
}
trap restore EXIT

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

n() { $PSQL "select count(*) from $1"; }

for r in manager owner rep intake caller; do login "$r" "$r@example.test" "$PW"; done

echo "=== who may clear data ==="
code=$(as manager GET /api/reset/preview); check "a manager sees what is there" 200 "$code"
for r in owner rep intake caller; do
  code=$(as "$r" GET /api/reset/preview);  check "$r cannot even look" 403 "$code"
  code=$(as "$r" POST /api/reset '{"groups":["field"],"confirm":"RESET"}')
  check "and $r certainly cannot clear" 403 "$code"
done

echo
echo "=== the confirmation is not decoration ==="
code=$(as manager POST /api/reset '{"groups":["field"],"confirm":"reset"}')
check "the wrong case is not the word" 400 "$code"
code=$(as manager POST /api/reset '{"groups":["field"]}')
check "nor is leaving it out" 400 "$code"
code=$(as manager POST /api/reset '{"groups":[],"confirm":"RESET"}')
check "picking nothing clears nothing" 400 "$code"
code=$(as manager POST /api/reset '{"groups":["users"],"confirm":"RESET"}')
check "and there is no group for the accounts" 400 "$code"
code=$(as manager POST /api/reset '{"groups":["settings"],"confirm":"RESET"}')
check "nor for the settings" 400 "$code"

echo
echo "=== the preview counts what is actually there ==="
SITE=$($PSQL "select id from sites where active order by id limit 1")
REP=$($PSQL "select id from users where role='rep' order by id limit 1")
$PSQL "insert into site_contacts (site_id, name, role) values ($SITE, 'Reset Fixture', 'tester')" >/dev/null
as manager GET /api/reset/preview >/dev/null
assert "contacts are counted" "$(n site_contacts)" "$(v ".groups.find(g=>g.key==='contacts').rows")"
assert "so is the provider list" "true" "$(v ".groups.find(g=>g.key==='sites').rows > 0")"
assert "and it names what it will never touch" "true" "$(v ".kept.includes('users')")"

echo
echo "=== a group clears itself and nothing else ==="
USERS=$(n users); SETTINGS=$(n settings); SITES=$(n sites); THERAPIES=$(n therapies)
code=$(as manager POST /api/reset '{"groups":["contacts"],"confirm":"RESET"}')
check "clearing the contacts works" 200 "$code"
assert "the contacts are gone" "0" "$(n site_contacts)"
assert "the accounts are not" "$USERS" "$(n users)"
assert "nor the settings" "$SETTINGS" "$(n settings)"
assert "nor the sites" "$SITES" "$(n sites)"
assert "nor the therapy weights" "$THERAPIES" "$(n therapies)"

echo
echo "=== intel goes back to unknown without deleting the practice ==="
$PSQL "update sites set visit_policy='walk_in', referral_contact='Fixture Dana',
  best_window='Tue 9-11a', do_not_call=true, name_verified=true, intel_verified_at=now(),
  lead='lead', lead_at=now(), discovery_flagged_at=now(), discovery_flag_tries=3
  where id = $SITE" >/dev/null
code=$(as manager POST /api/reset '{"groups":["intel"],"confirm":"RESET"}')
check "clearing the intel works" 200 "$code"
assert "the practice is still there" "1" "$($PSQL "select count(*) from sites where id = $SITE")"
assert "but it knows nothing again" "unknown||false|false" \
  "$($PSQL "select visit_policy || '|' || coalesce(referral_contact,'') || '|' ||
            do_not_call || '|' || name_verified from sites where id = $SITE")"
# The never-answers flag is put there by calls, so it goes with them.
assert "  and so is the never-answers flag" "f" \
  "$($PSQL "select discovery_flagged_at is not null from sites where id = $SITE")"
# The coloured edge is deliberately not in this group: it has its own line in
# the list, below, so somebody clearing "what calls recorded" does not also
# silently lose which practices are worth a visit.
assert "  but the worth-a-visit mark is left alone" "lead" \
  "$($PSQL "select lead from sites where id = $SITE")"

echo
echo "=== the coloured edges in the site list ==="
# The thing people actually ask about: a green or amber bar appears next to a
# practice and nothing clears it. It is its own line in the list now, so it
# can be named and cleared on its own.
$PSQL "update sites set lead='lead', lead_at=now() where id = $SITE" >/dev/null
code=$(as manager GET /api/reset/preview)
assert "the list offers to clear them" "true" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log(o.groups.some(g=>g.key==='leads'))")"
assert "  and says how many there are" "true" "$(node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
console.log((o.groups.find(g=>g.key==='leads')||{}).rows >= 1)")"
code=$(as manager POST /api/reset '{"groups":["leads"],"confirm":"RESET"}')
check "clearing them works" 200 "$code"
assert "the mark is gone" "none" "$($PSQL "select lead from sites where id = $SITE")"
assert "  and the practice is untouched otherwise" "1" \
  "$($PSQL "select count(*) from sites where id = $SITE")"

echo
echo "=== clearing the messages ==="
CONV=$($PSQL "insert into conversations (kind, site_id, last_message_at)
              values ('site', $SITE, now())
              on conflict (site_id) where site_id is not null
              do update set last_message_at = now() returning id" | head -1)
$PSQL "insert into messages (conversation_id, user_id, body)
       values ($CONV, (select id from users where role='manager' limit 1), 'fixture message')" >/dev/null
gt "there is a message to clear" "$(n messages)" 0
code=$(as manager POST '/api/reset' '{"groups":["messages"],"confirm":"RESET"}')
check "clearing the messages works" 200 "$code"
assert "no messages left" "0" "$(n messages)"
assert "no practice threads left" "0" \
  "$($PSQL "select count(*) from conversations where kind <> 'room'")"
# Somewhere to talk has to survive, or the messages screen opens on nothing.
assert "the room is still there" "1" \
  "$($PSQL "select count(*) from conversations where kind = 'room'")"
assert "  and it is empty" "" \
  "$($PSQL "select coalesce(last_message_at::text,'') from conversations where kind='room'")"

echo
echo "=== clearing calls leaves what the calls established ==="
$PSQL "update sites set referral_contact='Kept Dana', intel_verified_at=now() where id=$SITE" >/dev/null
CALLER_ID=$($PSQL "select id from users where role='caller' order by id limit 1")
$PSQL "insert into calls (site_id, user_id, outcome) values ($SITE, $CALLER_ID, 'reached')" >/dev/null
gt "there is a call to clear" "$(n calls)" 0
code=$(as manager POST /api/reset '{"groups":["calls"],"confirm":"RESET"}')
check "clearing the call log works" 200 "$code"
assert "the log is empty" "0" "$(n calls)"
assert "the contact it found is still on the site" "Kept Dana" \
  "$($PSQL "select referral_contact from sites where id = $SITE")"

echo
echo "=== the field activity group ==="
$PSQL "insert into day_plans (user_id, plan_date, created_by) values ($REP, current_date + 400, $REP)" >/dev/null
gt "there is a plan to clear" "$(n day_plans)" 0
code=$(as manager POST /api/reset '{"groups":["field"],"confirm":"RESET"}')
check "clearing visits and routes works" 200 "$code"
assert "no visits left" "0" "$(n visits)"
assert "no plans left" "0" "$(n day_plans)"
assert "no stops left" "0" "$(n plan_stops)"
assert "no trail left" "0" "$(n rep_positions)"
assert "the accounts survived" "$USERS" "$(n users)"

echo
echo "=== it reports what it removed ==="
$PSQL "insert into site_contacts (site_id, name) values ($SITE, 'Counted')" >/dev/null
as manager POST /api/reset '{"groups":["contacts"],"confirm":"RESET"}' >/dev/null
assert "the response names the rows it took" "true" "$(v '.cleared.site_contacts >= 1')"
assert "and which groups it ran" "contacts" "$(v '.groups.join(",")')"

echo
echo "=== the provider list, the one that costs you a re-import ==="
# Only testable because this suite restores everything afterwards.
gt "there is a list to clear" "$(n sites)" 0
code=$(as manager POST /api/reset '{"groups":["sites"],"confirm":"RESET"}')
check "clearing the whole list works" 200 "$code"
assert "no sites" "0" "$(n sites)"
assert "no prescribers" "0" "$(n providers)"
assert "no zones" "0" "$(n zones)"
assert "no import history" "0" "$(n import_batches)"
assert "and everything hanging off them went too" "0" \
  "$(( $(n visits) + $(n calls) + $(n referrals) + $(n site_contacts) + $(n plan_stops) ))"
assert "but every account is still there" "$USERS" "$(n users)"
assert "and the settings" "$SETTINGS" "$(n settings)"
assert "and the therapy lines, so a re-import prices itself" "$THERAPIES" "$(n therapies)"
code=$(as manager GET /api/sites); check "the app still answers with an empty list" 200 "$code"
code=$(as manager GET /api/reset/preview); check "and the preview copes with nothing there" 200 "$code"

echo
echo "=== clearing nothing is not an error ==="
code=$(as manager POST /api/reset '{"groups":["contacts"],"confirm":"RESET"}')
check "a group that is already empty still succeeds" 200 "$code"
assert "and says it took nothing" "0" "$(v '.cleared.site_contacts')"

echo
echo "────────────────────────────────"
echo "passed $PASS   failed $FAIL"
[ "$FAIL" -eq 0 ] || exit 1
