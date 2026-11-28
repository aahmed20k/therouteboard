#!/usr/bin/env bash
# Where everything lives, and who can reach it.
#
# A manager's work used to be ten tabs behind one "Manage" link, which put the
# thing they do every morning — handing out work — at the same depth as the
# therapy weights they set once a quarter. It is four pages now, named after
# the job rather than the data: Assign, Map, Review, Manage.
#
# Two things are worth a test rather than a look. Permissions, because the
# split created four new doors and a page guarded by the wrong one is invisible
# until the wrong person opens it. And the tab list each role sees, because the
# whole point was fewer things on screen, and nothing stops that drifting back.
#
# Needs a running server.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
PASS=0; FAIL=0
J=/tmp/rb-struct; mkdir -p "$J"

login() { curl -s -c "$J/$1.jar" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$2\",\"password\":\"$3\"}" "$BASE/api/login" >/dev/null; }
code_for() { curl -s -o /dev/null -w '%{http_code}' -b "$J/$1.jar" "$BASE$2"; }
check() { if [ "$2" = "$3" ]; then printf 'ok    %-58s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-58s got %s want %s\n' "$1" "$3" "$2"; FAIL=$((FAIL+1)); fi; }
assert() { if [ "$2" = "$3" ]; then printf 'ok    %-58s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-58s got "%s" want "%s"\n' "$1" "$3" "$2"; FAIL=$((FAIL+1)); fi; }
# Which views a page actually carries.
views() { curl -s -b "$J/$1.jar" "$BASE$2" \
  | grep -o 'id="v-[a-z]*"' | sed 's/id="v-//;s/"//' | paste -sd, -; }
# The views a manager can actually switch between, which is what "how many
# tabs does this page have" means. A page may also hold a view it opens from
# inside itself — the route editor opens from a row in the route list — and
# that is not a tab and must not be counted as one.
tabs() { curl -s -b "$J/$1.jar" "$BASE$2" \
  | grep -o 'data-view="[a-z]*"' | sed 's/data-view="//;s/"//' | sort -u | paste -sd, -; }

for r in manager owner rep caller intake; do login $r $r@example.test "$PW"; done

echo "=== the four pages, and the door on each ==="
check "a manager can open Assign"  200 "$(code_for manager /assign)"
check "and Map"                    200 "$(code_for manager /map)"
check "and Review"                 200 "$(code_for manager /review)"
check "and Manage"                 200 "$(code_for manager /manage)"

# An owner reads everything and writes nothing.
#
# Assign and Manage used to be closed to an owner outright, which left two
# of the six screens they are meant to read refusing them. They open now.
# The boundary did not move: it was never the page, it is every write
# endpoint behind it, and those still refuse an owner — see roles-v2.js,
# which posts to four of them and expects 403 from each.
check "an owner can read Assign"     200 "$(code_for owner /assign)"
check "and the Map"                  200 "$(code_for owner /map)"
check "and Review"                   200 "$(code_for owner /review)"
check "and the settings screen"      200 "$(code_for owner /manage)"

for r in rep caller intake; do
  # "an intake", "a rep" — a label that reads as broken English on a test
  # everybody looks at is a small thing that makes the rest look careless.
  case "$r" in intake) A="an" ;; *) A="a" ;; esac
  for p in /assign /map /review /manage; do
    check "$A $r cannot reach $p" 403 "$(code_for $r $p)"
  done
done
check "and a stranger is sent to sign in" 302 \
  "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/assign")"

echo
echo "=== each page carries its own views and no others ==="
# The split is only worth anything if the pages stay small. A view appearing
# on two pages is two places to keep correct and the beginning of the ten-tab
# page growing back.
# Two ways to hand out work, not three. "Field routes" and "Months ahead" were
# the same decision at two lengths, split across two tabs because they were
# built at different times — so a manager had to know which screen a four-day
# trip belonged on. One tab holds a day, a stretch of days and a rotation.
assert "Assign is the two ways to hand out work" "calling,routes" "$(tabs manager /assign)"
# Two views that are not tabs: the route editor, opened from a row in the route
# list, and the stretch-of-days block that used to be its own tab. Both are
# part of Routes, so neither may add a tab back to the page.
assert "  and the route editor is inside Routes, not beside it" \
  "routes,route,calling" "$(views manager /assign)"
# The day replay used to be Map's second tab, on the grounds that the map
# already draws the GPS trail — which is where the data comes from, not what
# the screen is for. It is a reconstruction of what somebody did all day, and
# it covers callers too, whose day has no map in it at all. Map does one job
# now; Review holds the replay next to the visit log, which is the same
# question at a coarser grain.
assert "Map is only coverage"                     "map"                     "$(views manager /map)"
# Three questions, in the order a manager asks them: what happened yesterday,
# how is one person doing, where is the whole thing going. Review used to be
# four tabs organised by where the data came from — debriefs, the visit log,
# one person's replay, referrals — so answering any of the three meant opening
# two or three of them and holding the first in your head.
#
# The visit log, the debrief reader and the referral list are still views, just
# not tabs. None of them is a question somebody opens Review to ask, so each is
# reached from a link inside Overall, where the number that prompts the
# question is.
assert "Review is three questions, in the order they get asked" \
  "day,person,overall,debriefs,activity,referrals" "$(views manager /review)"
assert "  and its tabs are only those three"       "day,overall,person"      "$(tabs manager /review)"
assert "Manage is only the settings"               "people,data,health"      "$(views manager /manage)"

echo
echo "=== the weight of each page ==="
# Leaflet is 150KB and only one page draws a map. Loading it on the other
# three was the kind of thing that makes a phone feel slow for no reason.
for p in assign review manage; do
  assert "no map library on /$p" "0" \
    "$(curl -s -b "$J/manager.jar" "$BASE/$p" | grep -c 'leaflet\.js')"
done
assert "but the Map page has it" "1" \
  "$(curl -s -b "$J/manager.jar" "$BASE/map" | grep -c 'leaflet\.js')"

echo
echo "=== who has what, in one line each ==="
# The question the old layout could not ask at all, because routes and call
# lists were assigned on different screens.
code=$(curl -s -o "$J/out" -w '%{http_code}' -b "$J/manager.jar" "$BASE/api/assign/outstanding")
check "a manager can read it" 200 "$code"
assert "it covers the reps" "true" \
  "$(node -e "const o=require('fs').readFileSync('$J/out','utf8');console.log(Array.isArray(JSON.parse(o).reps))")"
assert "and the callers" "true" \
  "$(node -e "const o=require('fs').readFileSync('$J/out','utf8');console.log(Array.isArray(JSON.parse(o).callers))")"
assert "a rep row says what is booked ahead" "true" \
  "$(node -e "const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
     console.log(o.reps.every(r => Number.isInteger(r.stops_ahead)))")"
assert "a caller row says what is overdue" "true" \
  "$(node -e "const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
     console.log(o.callers.every(c => Number.isInteger(c.overdue)))")"
check "and only a manager can" 403 "$(code_for owner /api/assign/outstanding)"
check "not a rep"              403 "$(code_for rep /api/assign/outstanding)"

echo
echo "=== the old address still goes somewhere sensible ==="
# Manage did not disappear, it got smaller. Anybody with it bookmarked lands
# on the settings rather than a 404.
check "/manage is still a page" 200 "$(code_for manager /manage)"

echo
printf '%s\n' "──────────────────────────────"
printf 'passed %d   failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
