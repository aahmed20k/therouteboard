#!/usr/bin/env bash
# Runs every suite and reports one summary.
#
#   npm test                 # everything (needs a running server + database)
#   npm run test:unit        # just the suites that need neither
#
# Unit suites are pure functions and stubs. The rest need the server up on
# $BASE (default http://localhost:3000) with the database migrated and a list
# imported, plus the demo accounts.
#
# From a clean clone, in this order:
#
#   npm install
#   npm i -D playwright             # browser suites only; deliberately not in
#   npx playwright install chromium # package.json, see README
#   npm run migrate                 # schema
#   npm start &                     # the seed imports over HTTP, so this first
#   npm run seed                    # synthetic list + the demo accounts
#   npm test
#
# Start from a RESET database every time, not just the first time. One of the
# suites exercises the manager's "reset data" feature and genuinely wipes the
# sites — that is the behaviour it is there to test — so the database is empty
# when the run ends. A second run against it starts from nothing and fails in
# a scatter of confusing ways that look like real breakage and are not.
# scripts/clean-reset.sh does the reset and the reseed in one go.
#
# The contact list these suites import is test/fixtures/big.xlsx, built by
# test/fixtures-big.js. It is synthetic: every name, number and street in it
# is made up. RB_FIXTURE points the import at another workbook.
set -uo pipefail
cd "$(dirname "$0")/.."
BASE="${BASE:-http://localhost:3000}"

# Build the synthetic list if it is not there. Cheap, deterministic, and it
# means a clone that has only run `npm install` still gets through the suites
# that import something.
[ -f test/fixtures/big.xlsx ] || node test/fixtures-big.js >/dev/null 2>&1 || true
ONLY="${1:-all}"

TOTAL_PASS=0; TOTAL_FAIL=0; BROKEN=0
RESULTS=()
SLOW=()
RUN_START=$(date +%s)

run() {
  local label="$1"; shift
  printf '%-32s' "$label"
  local out rc t0 secs
  # Seconds per suite, so the next person wondering why the run takes half an
  # hour can see where it goes instead of guessing. (It is not browser
  # start-up: that costs about 90ms a suite.)
  t0=$(date +%s)
  out=$("$@" 2>&1); rc=$?
  secs=$(( $(date +%s) - t0 ))
  SLOW+=("$secs|$label")
  # suites report either "passed N   failed M" or "N/M passed"
  local p f
  p=$(echo "$out" | grep -oE 'passed [0-9]+' | tail -1 | grep -oE '[0-9]+')
  f=$(echo "$out" | grep -oE 'failed [0-9]+' | tail -1 | grep -oE '[0-9]+')
  if [ -z "${p:-}" ]; then
    local frac
    frac=$(echo "$out" | grep -oE '[0-9]+/[0-9]+ passed' | tail -1)
    if [ -n "$frac" ]; then
      p=${frac%%/*}; local tot=${frac#*/}; tot=${tot%% *}
      f=$(( tot - p ))
    fi
  fi
  if [ -z "${p:-}" ]; then
    echo "DID NOT REPORT (exit $rc)"
    echo "$out" | tail -6 | sed 's/^/      /'
    BROKEN=$((BROKEN+1))
    RESULTS+=("$label|?|?|broken")
    return
  fi
  f=${f:-0}
  TOTAL_PASS=$((TOTAL_PASS+p)); TOTAL_FAIL=$((TOTAL_FAIL+f))
  if [ "$f" -eq 0 ] && [ "$rc" -eq 0 ]; then
    printf 'ok    %4d passed  %3ds\n' "$p" "$secs"
    RESULTS+=("$label|$p|$f|ok")
  else
    printf 'FAIL  %4d passed, %d failed  %3ds\n' "$p" "$f" "$secs"
    echo "$out" | grep -E '^FAIL' | head -8 | sed 's/^/      /'
    RESULTS+=("$label|$p|$f|fail")
  fi
}

echo "── unit suites (no server needed) ─────────────────────"
run "address normalization" node test/normalize.test.js
run "scoring and routing"   node test/scoring.test.js
run "the shortest way round" node test/routeplan.test.js
run "geocoder"              node test/geocode.test.js
run "where the pharmacy is" node test/basegeo.test.js
run "database tls choice"   node test/dbssl.test.js
run "spreadsheet importer"  node test/importer.test.js
run "territory zones"       node test/zones.test.js
run "clusters of practices" node test/clusters.test.js
run "packing a day by cluster" node test/cluster-routing.test.js
run "a rotation that repeats" node test/cycles.test.js
run "schedule generator"    node test/schedule.test.js
run "who can be visited when" node test/visitrules.test.js
run "therapy lines"         node test/therapies.test.js
run "call queue ranking"    node test/callqueue.test.js
run "where a practice stands" node test/stance.test.js
run "how far a practice has got" node test/stages.test.js
run "no patient details"     node test/nophi.test.js
run "the first email"        node test/introemail.test.js
run "who holds the business" node test/opportunity.test.js
run "asset fingerprinting"  node test/assets.test.js
run "nothing pinned is zoomed" node test/pinned-furniture.js
run "what a cluster says when opened" node test/cluster-popup.js
run "the pure modules stayed pure" node test/purity.js
run "no page throws on load, any role" node test/console-sweep.js
run "a refresh keeps what you did" node test/refresh-keeps-state.js
run "a booking nobody is routed to" node test/booked-unrouted.js
run "narrowing the book by town and visit" node test/sites-filters.js
run "a route measured from where it began" node test/route-start.js
run "a rep saying the address is wrong" node test/address-flag.js
run "the end of a day" node test/day-end.js
run "the session and who it is" node test/session-user.js
run "the practice sheet, anywhere" node test/site-sheet.js
run "a practice climbing"    node test/stage-flow.js
run "where each line goes"   node test/provider-lines.js
run "adding one, and handing one over" node test/add-and-assign.js
run "the NPI registry"      node test/npi.test.js
run "points, each rule"     node test/points/rules.test.js
run "points stay in their box" node test/points/isolation.test.js
run "notes stay in their box"  node test/notes/isolation.test.js

if [ "$ONLY" != "unit" ]; then
  if ! curl -s --max-time 5 "$BASE/healthz" | grep -q '"ok":true'; then
    echo
    echo "The server is not answering at $BASE, so the integration suites were skipped."
    echo "Start it with: npm start"
    exit 1
  fi
  echo
  echo "── integration suites (against $BASE) ─────────────────"
  run "API and role boundaries" bash test/e2e.sh
  run "encounter lifecycle"     bash test/encounter.sh
  run "manager views and trail" bash test/manager.sh
  run "gaps and edge cases"     bash test/gaps.sh
  run "caller and call queue"   bash test/calls.sh
  run "per-person settings"     bash test/prefs.sh
  run "imports over time"       bash test/imports-over-time.sh
  run "database blips mid-write" node test/txfail.test.js
  run "real browser, all roles" node test/browser.js
  run "caller in a real browser" node test/browser-calls.js
  run "every control is wired"  node test/controls.js
  run "a page older than the server" node test/stale.js
  run "the site list pages"     bash test/paging.sh
  run "errors, requests, imports" bash test/diagnostics.sh
  run "the health tab"          node test/health-tab.js
  run "the calendar"            node test/calendar.js
  run "a caller's day, replayed" node test/caller-day.js
  run "screens stay current"   node test/live-updates.js
  run "a call back at an hour"  node test/callback-time.js
  run "the screen holds still"  node test/refresh-steady.js
  run "acting on a lead"        node test/assign-actions.js
  run "roles in 2.0"            node test/roles-v2.js
  run "the 2.0 debrief"         node test/debrief-v2.js
  run "the debrief on a phone"  node test/debrief-screen.js
  run "the day as rows"         node test/route-rows.js
  run "at the practice"         node test/at-the-practice.js
  run "the cheat sheets"        node test/cheat-sheets.js
  run "one practice"            node test/practice-record.js
  run "a booking on a route"    node test/booking-anchor.js
  run "days by cluster"         node test/cluster-days.js
  run "why it is on the list"   node test/call-list-why.js
  run "what the day missed"     node test/carryover.js
  run "getting in, kept out"    node test/signin-security.js
  run "housekeeping"            node test/housekeeping.js
  run "a call back after dark"  node test/callback-clock.js
  run "a day's figures"        node test/review-day-counts.js
  run "assessing one person"    node test/review-person.js
  run "handing a lead over"     node test/lead-handover.js
  run "the manager's map"       node test/map-panel.js
  run "the map when it is down" node test/map-down.js
  run "who has what"            node test/dashboard-whohas.js
  run "the weeks ahead"         node test/weeks-ahead.js
  run "booking a slot"          node test/booking-slots.js
  run "building the groups"     node test/practice-groups.js
  run "settling an address"     node test/npi-screen.js
  run "the notices nobody got"  node test/notices.js
  run "somebody rings us back"  node test/ringback.js
  run "finding the coordinator"  node test/coordinator.js
  run "a day that has finished" node test/stale-routes.js
  run "private conversations"   node test/private-threads.js
  run "what is outstanding"     node test/followups.js
  run "clusters in the database" node test/clustering.js
  run "people and threads"      node test/people-and-threads.js

  # Deliberately after the call-back suites above rather than up with the
  # other call tests. This one hands a real batch over, which buzzes the
  # caller and takes about ten seconds; run earlier it shifted notices.js,
  # call-list-why.js and browser-calls.js by those ten seconds and they
  # failed, not because of anything it wrote (the database is byte-identical
  # afterwards) but because they were already racing a clock boundary.
  #
  # Not at the very end either: test/points/removal-rehearsal.sh pkills the
  # shared server in its EXIT trap, so anything registered after it cannot
  # reach $BASE at all.
  run "calls by patch"          node test/calls-by-cluster.js
  run "assignment notices"      bash test/notifications.sh
  run "push, server side"       node test/push.test.js
  run "push, the endpoints"     bash test/push.sh
  run "push in a real browser"  node test/push-browser.js
  run "bookings reach the rep"  bash test/appointments.sh
  run "bookings on the screen"  node test/appointments-browser.js
  run "what preceded a referral" bash test/attribution.sh
  run "before it is logged"     node test/intake-preceding.js
  run "a referral moving along"  bash test/referral-status.sh
  run "a practice from a referral" bash test/referral-newsite.sh
  run "why a stop was skipped" bash test/skip-reason.sh
  run "no practice booked twice" bash test/no-double-booking.sh
  run "a practice that says no" bash test/declined.sh
  run "a visit booked late"     bash test/late-booking.sh
  run "the call the day before" bash test/day-before.sh
  run "looking after a referral" bash test/referral-care.sh
  run "people come and go"      bash test/people-change.sh
  run "changing a built route" bash test/route-editing.sh
  run "the route editor screen" node test/route-editor.js
  run "where two features meet" bash test/scenarios.sh
  run "batches, and where to go" bash test/calling-manager.sh
  run "practices that never answer" bash test/never-answers.sh
  run "where the practice stands" bash test/practice-stance.sh
  run "what has stopped moving" bash test/stuck.sh
  run "messages"                bash test/chat.sh
  run "messages in a browser"   node test/chat-browser.js
  run "every screen on a phone" node test/phone.js
  run "no screen is unreadable"  node test/ui-audit.js
  run "  …nor on a desk"         node test/ui-audit.js --desk
  run "screens keep themselves current" node test/live.js
  run "where everything lives"   bash test/structure.sh
  # Late, because both of these re-upload the whole workbook to prove a
  # correction survives it, and that rewrites every practice under anything
  # still reading the fixtures.
  run "correcting the list"      node test/corrections.js
  run "corrections on the screen" node test/corrections-browser.js
  # Last, always. It is the one suite whose job is to delete things, and the
  # others read the fixtures it would take out from under them.
  run "what a caller says"     bash test/call-script.sh
  run "taking history apart"   bash test/history.sh
  run "photos of a practice"   node test/photos.js
  run "clearing test data"      bash test/reset.sh
  # The add-on. Its own suites, so that removing the feature means removing
  # four lines here — see src/points/REMOVAL.md.
  run "points, the ledger"      node test/points/ledger.test.js
  run "points, end to end"      node test/points/listeners.test.js
  run "what a debrief earns"    node test/points/debrief-points.js
  run "a rep's own week"        node test/points/my-week.js
  run "a caller's own strip"    node test/points/caller-strip.js
  run "points, the switch"      bash test/points/flag.sh
  run "points come out again"   bash test/points/removal-rehearsal.sh
  run "marking up the app"      bash test/notes/notes.sh

fi

echo
echo "── the ten slowest ───────────────────────────────────"
printf '%s\n' "${SLOW[@]}" | sort -rn | head -10 | while IFS='|' read -r s l; do
  printf '  %4ds  %s\n' "$s" "$l"
done
printf '  %4ds  everything\n' "$(( $(date +%s) - RUN_START ))"

echo
echo "──────────────────────────────────────────────────────"
printf 'TOTAL  %d passed   %d failed' "$TOTAL_PASS" "$TOTAL_FAIL"
[ "$BROKEN" -gt 0 ] && printf '   %d suite(s) did not run' "$BROKEN"
echo
[ "$TOTAL_FAIL" -eq 0 ] && [ "$BROKEN" -eq 0 ] || exit 1
