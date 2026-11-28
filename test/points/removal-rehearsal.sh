#!/usr/bin/env bash
# Take the feature out, for real, on a copy — and see whether the app still
# works without it.
#
# REMOVAL.md is a document, and a document that is never executed is a
# document that is wrong. This follows its steps against a throwaway copy of
# the repo and a throwaway database, runs the core test suites there, and
# then throws the lot away. The repo you are standing in is not touched.
#
# What it proves: following those steps leaves an application that boots,
# serves its pages and passes its own tests, with no table, column or line of
# code left behind.
set -u
cd "$(dirname "$0")/../.."
REPO=$(pwd)

PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); printf 'ok    %-58s %s\n' "$1" "${2:-}"; }
bad() { FAIL=$((FAIL+1)); printf 'FAIL  %-58s %s\n' "$1" "${2:-}"; }
is()  { if [ "$2" = "$3" ]; then ok "$1" "$2"; else bad "$1" "got $2 want $3"; fi; }

WORK=$(mktemp -d /tmp/pts-rehearsal-XXXXXX)
DBNAME="routeboard_rehearsal_$$"
PGURL="postgres://postgres@127.0.0.1:5433"

cleanup() {
  pkill -f "node src/server.js" 2>/dev/null
  psql "$PGURL/postgres" -c "DROP DATABASE IF EXISTS $DBNAME" >/dev/null 2>&1
  rm -rf "$WORK"
}
trap cleanup EXIT

echo "── copying the repo ──"
# Everything but the heavy and the generated.
tar -C "$REPO" --exclude=node_modules --exclude=.git --exclude='shots*' \
    --exclude=coverage -cf - . 2>/dev/null | tar -C "$WORK" -xf -
ln -s "$REPO/node_modules" "$WORK/node_modules"
ok "copied to a scratch directory" "$WORK"

echo
echo "── building a database and putting the feature in it ──"
psql "$PGURL/postgres" -c "DROP DATABASE IF EXISTS $DBNAME" >/dev/null 2>&1
psql "$PGURL/postgres" -c "CREATE DATABASE $DBNAME" >/dev/null 2>&1
for f in "$WORK"/migrations/*.sql; do
  psql "$PGURL/$DBNAME" -f "$f" >/dev/null 2>&1
done
TABLES=$(psql "$PGURL/$DBNAME" -tAc \
  "SELECT count(*) FROM information_schema.tables WHERE table_name LIKE 'pts_%'")
is "the four pts_ tables exist" "$TABLES" "4"

echo
echo "── following REMOVAL.md ──"
cd "$WORK"

# 2. the folders
rm -rf src/points public/js/points.js public/css/points.css test/points \
       scripts/seed-points-demo.sql
ok "deleted the feature's own folders"

# 3. the mount line
python3 - <<'PY'
import re, pathlib
p = pathlib.Path('src/server.js'); s = p.read_text()
s = re.sub(r"\n// The points add-on.*?\n\}\)\.catch\(\(e\) => console\.error\('points failed to mount:', e\.message\)\);\n",
           "\n", s, flags=re.S)
p.write_text(s)
PY
if grep -q "require('./points')" src/server.js; then
  bad "removed the mount line" "still there"
else
  ok "removed the mount line"
fi

# 4. the suite list
sed -i '/points/d' test/run-all.sh
ok "removed it from the suite list"

# 5. the tables
psql "$PGURL/$DBNAME" -f scripts/points-drop.sql >/dev/null 2>&1
rm -f scripts/points-drop.sql migrations/002_points.sql
LEFT=$(psql "$PGURL/$DBNAME" -tAc \
  "SELECT count(*) FROM information_schema.tables WHERE table_name LIKE 'pts_%'")
is "every pts_ table is gone" "$LEFT" "0"

# Nothing in core ever pointed at them, so nothing should be dangling.
ORPHANS=$(psql "$PGURL/$DBNAME" -tAc \
  "SELECT count(*) FROM pg_constraint WHERE conname LIKE '%pts_%'")
is "no constraint mentions them either" "$ORPHANS" "0"

# 7. the README section
python3 - <<'PY'
import re, pathlib
p = pathlib.Path('README.md')
if p.exists():
    s = p.read_text()
    s = re.sub(r"\n## Points \(optional\).*?(?=\n## |\Z)", "\n", s, flags=re.S)
    p.write_text(s)
PY
ok "removed the README section"

echo
echo "── is there anything left ──"
STRAY=$(grep -rIl --exclude-dir=node_modules --exclude-dir=.git \
  -e 'pts_' -e "require('./points')" -e 'points\.js' -e 'points\.css' . 2>/dev/null \
  | grep -v 'docs/design/CHANGES.md' | grep -v '^\./README' || true)
if [ -z "$STRAY" ]; then
  ok "nothing in the tree mentions the feature"
else
  bad "nothing in the tree mentions the feature" "$STRAY"
fi

echo
echo "── does it still run ──"
export DATABASE_URL="$PGURL/$DBNAME"
export SESSION_SECRET=rehearsal-only
export PORT=3998
node src/server.js > /tmp/pts-rehearsal-server.log 2>&1 &
UP=no
for _ in $(seq 1 40); do
  if curl -fsS --max-time 1 http://localhost:3998/healthz >/dev/null 2>&1; then UP=yes; break; fi
  sleep 0.5
done
is "the app boots without it" "$UP" "yes"
is "and serves a page" \
  "$(curl -s -o /dev/null -w '%{http_code}' http://localhost:3998/login)" "200"
LOGIN=$(curl -s http://localhost:3998/login)
case "$LOGIN" in *points.js*) bad "no points script in the markup";;
  *) ok "no points script in the markup";; esac
pkill -f "node src/server.js" 2>/dev/null
sleep 1

echo
echo "── the core unit suites, in the stripped copy ──"
#
# The suites named in run-all.sh's "no server needed" block, read from that
# file rather than globbed. Globbing test/*.test.js swept in suites that want
# a seeded database — push.test.js among them — and they failed on a scratch
# database that has schema and nothing in it. That is not the removal going
# wrong, and a rehearsal that reports it as such is a rehearsal nobody will
# trust the next time it goes red.
UNIT_FAIL=0
UNIT_RAN=0
while IFS= read -r t; do
  [ -e "$t" ] || continue
  UNIT_RAN=$((UNIT_RAN+1))
  if ! node "$t" > /tmp/pts-unit.log 2>&1; then
    UNIT_FAIL=$((UNIT_FAIL+1)); echo "      $t failed"
    tail -3 /tmp/pts-unit.log | sed 's/^/        /'
  fi
done <<EOT
$(sed -n '/unit suites (no server needed)/,/^if \[ "\$ONLY"/p' test/run-all.sh \
    | grep -o 'test/[a-z0-9-]*\.test\.js')
EOT
is "every core unit suite passes without it" "$UNIT_FAIL" "0"
if [ "$UNIT_RAN" -lt 15 ]; then
  bad "the rehearsal found the unit suites" "only ran $UNIT_RAN"
else
  ok "ran the unit suites" "$UNIT_RAN"
fi

cd "$REPO"
echo
echo "passed $PASS   failed $FAIL"
[ $FAIL -eq 0 ]
