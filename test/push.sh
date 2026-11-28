#!/usr/bin/env bash
# The endpoints a browser talks to when someone switches alerts on.
#
# Sending is covered by test/push.test.js, which stands up a stand-in push
# service and decrypts what comes out of it. This file covers the other half:
# the HTTP surface, and above all who is allowed to touch whose devices.
#
# That boundary matters more here than anywhere else in the app. A push
# endpoint is a bearer URL — anyone holding it can send a notification to that
# phone without any key of ours — so an endpoint must never be readable by
# another account, and a subscription must never be registrable or cancellable
# on somebody else's behalf. There is deliberately no permission that grants
# it, not even to a manager.
#
# Needs a running server and a database.

set -uo pipefail
BASE="${BASE:-http://localhost:3000}"
PW="${PW:-localtestpassword1}"
DB="${TESTDB:-routeboard}"
PSQL="psql -h 127.0.0.1 -p 5433 -U postgres -d $DB -tAc"
PASS=0; FAIL=0
J=/tmp/rb-push; mkdir -p "$J"

login() { curl -s -c "$J/$1.jar" -H 'Content-Type: application/json' \
  -d "{\"email\":\"$2\",\"password\":\"$3\"}" "$BASE/api/login" >/dev/null; }
get() { curl -s -o "$J/out" -w '%{http_code}' -b "$J/$1.jar" "$BASE$2"; }
post() { curl -s -o "$J/out" -w '%{http_code}' -b "$J/$1.jar" -X POST \
  -H 'Content-Type: application/json' -d "$3" "$BASE$2"; }
check() { if [ "$2" = "$3" ]; then printf 'ok    %-56s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-56s got %s want %s\n' "$1" "$3" "$2"; cut -c1-200 "$J/out" | head -2; FAIL=$((FAIL+1)); fi; }
assert() { if [ "$2" = "$3" ]; then printf 'ok    %-56s %s\n' "$1" "$3"; PASS=$((PASS+1));
  else printf 'FAIL  %-56s got "%s" want "%s"\n' "$1" "$3" "$2"; FAIL=$((FAIL+1)); fi; }
v() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval('o'+process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }
# grep inside an assert means a pattern inside $( ) inside " " — nested quotes
# that bash will not give back. Keep the pattern in a function argument.
has() { if grep -qE "$2" "$1"; then echo true; else echo false; fi; }
hasnt() { if grep -qE "$2" "$1"; then echo false; else echo true; fi; }
ev() { node -e "
const o=JSON.parse(require('fs').readFileSync('$J/out','utf8'));
const r=(()=>{try{return eval(process.argv[1])}catch(e){return ''}})();
console.log(r===undefined||r===null?'':r)" "$1" 2>/dev/null; }

cleanup() { $PSQL "delete from push_subscriptions;" >/dev/null 2>&1; }
cleanup
trap cleanup EXIT

login rep     rep@example.test "$PW"
login caller  caller@example.test "$PW"
login manager manager@example.test "$PW"

# A browser subscription is an endpoint plus an ECDH public key and 16 random
# bytes. Shape-accurate so the server's validation is exercised for real;
# nothing is ever sent to these, so they need not be live.
mk() { node -e "
const c=require('crypto');const e=c.createECDH('prime256v1');e.generateKeys();
console.log(JSON.stringify({endpoint:process.argv[1],
  keys:{p256dh:e.getPublicKey().toString('base64url'),auth:c.randomBytes(16).toString('base64url')}}))
" "$1"; }

REP_SUB=$(mk "https://fcm.googleapis.com/fcm/send/rep-device-aaaaaaaa")
REP_SUB2=$(mk "https://updates.push.services.mozilla.com/wpush/v2/rep-laptop-bbbbbbbb")
CALLER_SUB=$(mk "https://fcm.googleapis.com/fcm/send/caller-device-cccccccc")

echo "=== the public key is public ==="
# Open without a session on purpose: the service worker fetches it when no page
# is open and the session may have lapsed, and a public key protects nothing.
code=$(curl -s -o "$J/out" -w '%{http_code}' "$BASE/api/push/key")
check "a browser can read the key without signing in" 200 "$code"
assert "and push is configured on this server" "true" "$(v '.configured')"
assert "the key is a P-256 point, base64url" "true" "$(ev "/^B[A-Za-z0-9_-]{86}$/.test(o.key)")"
# It is one key pair for the life of the server; a cached stale one would mean
# subscriptions nothing can push to.
hdr=$(curl -sI "$BASE/api/push/key" | grep -i '^cache-control' | tr -d '\r')
assert "and is never cached" "true" "$(node -e "console.log(/no-store/.test(process.argv[1]))" "$hdr")"

echo
echo "=== the service worker is served where it can do its job ==="
# From the root, not /static: a worker's scope is its own directory, so from
# /static/js/ it could receive a push and then not be allowed to open /route.
code=$(curl -s -o "$J/sw" -w '%{http_code}' "$BASE/sw.js")
check "the worker is at the root" 200 "$code"
ct=$(curl -sI "$BASE/sw.js" | grep -i '^content-type' | tr -d '\r')
assert "served as javascript" "true" "$(node -e "console.log(/javascript/.test(process.argv[1]))" "$ct")"
assert "it handles a push" "true" "$(has "$J/sw" "addEventListener\\('push'")"
assert "and a tap on the notification" "true" "$(has "$J/sw" "notificationclick")"
assert "and re-subscribes when the browser rotates one" "true" "$(has "$J/sw" "pushsubscriptionchange")"
# A caching worker would sit in front of the asset fingerprinting and undo the
# one thing it exists to prevent.
assert "and deliberately caches nothing" "true" "$(hasnt "$J/sw" "addEventListener\\('fetch'")"
assert "and promises every push is visible" "true" "$(has "$J/sw" "showNotification")"
curl -sI "$BASE/login" | tr -d '\r' > "$J/hdr"
assert "the page is told to allow a worker" "true" "$(has "$J/hdr" "worker-src 'self'")"

echo
echo "=== a signature is required for everything else ==="
for ep in /api/push/subscribe /api/push/unsubscribe /api/push/test; do
  code=$(curl -s -o "$J/out" -w '%{http_code}' -X POST -H 'Content-Type: application/json' \
    -d '{}' "$BASE$ep")
  check "a stranger cannot POST $ep" 401 "$code"
done
code=$(curl -s -o "$J/out" -w '%{http_code}' "$BASE/api/push/devices")
check "nor read a device list" 401 "$code"

echo
echo "=== registering this browser ==="
code=$(post rep /api/push/subscribe "{\"subscription\":$REP_SUB,\"label\":\"Android phone · Chrome\"}")
check "a rep registers their phone" 200 "$code"
assert "and has one device" "1" "$(v '.devices')"

# Every page load re-posts the same subscription, by design, so that a rotated
# one gets noticed. That must be free rather than a second row — two rows means
# one notice buzzing the same phone twice.
code=$(post rep /api/push/subscribe "{\"subscription\":$REP_SUB}")
check "the same one again is accepted" 200 "$code"
assert "and is still one device" "1" "$(v '.devices')"

code=$(post rep /api/push/subscribe "{\"subscription\":$REP_SUB2,\"label\":\"Windows PC · Edge\"}")
check "a second device is its own row" 200 "$code"
assert "two devices now" "2" "$(v '.devices')"

echo
echo "=== rubbish is refused rather than stored to fail later ==="
code=$(post rep /api/push/subscribe '{}')
check "nothing at all" 400 "$code"
code=$(post rep /api/push/subscribe '{"subscription":{"endpoint":"https://x.test/a"}}')
check "an endpoint with no keys" 400 "$code"
code=$(post rep /api/push/subscribe "{\"subscription\":$(mk 'http://fcm.googleapis.com/fcm/send/plain')}")
check "a plain http endpoint" 400 "$code"
assert "and none of them added a device" "2" "$(ev "2")"
code=$(get rep /api/push/devices)
assert "still two" "2" "$(ev "o.devices.length")"

echo
echo "=== a device list is yours and only yours ==="
code=$(post caller /api/push/subscribe "{\"subscription\":$CALLER_SUB,\"label\":\"iPhone · Safari\"}")
check "the caller registers their own" 200 "$code"
code=$(get caller /api/push/devices)
assert "and sees one device" "1" "$(ev "o.devices.length")"
assert "theirs, by its label" "iPhone · Safari" "$(v '.devices[0].label')"

code=$(get rep /api/push/devices)
assert "the rep still sees two" "2" "$(ev "o.devices.length")"
assert "and none of them the caller's" "false" "$(ev "o.devices.some(d=>/Safari/.test(d.label||''))")"

# The endpoint is the whole secret. Anyone holding it can push to that phone
# without any key of ours, so it must not come back out of the server even to
# the person who owns it.
assert "an endpoint never leaves the server" "false" "$(ev "o.devices.some(d=>'endpoint' in d)")"
assert "only the last few characters" "true" "$(ev "o.devices.every(d=>d.tail&&d.tail.length===8)")"

# A manager runs the place and still has no way to see a rep's devices. There
# is no permission for it on purpose: a manager who wants a rep to get alerts
# asks the rep to switch them on.
code=$(get manager /api/push/devices)
assert "a manager sees only their own, which is none" "0" "$(ev "o.devices.length")"

echo
echo "=== cancelling is yours and only yours ==="
REP_EP=$(node -e "console.log(JSON.parse(process.argv[1]).endpoint)" "$REP_SUB")
CALLER_EP=$(node -e "console.log(JSON.parse(process.argv[1]).endpoint)" "$CALLER_SUB")

# The rule that matters: holding somebody else's endpoint is not authority over
# it. Silencing a rep's phone from another account would be a way to make them
# miss a morning's work without touching anything that shows up in a log.
code=$(post caller /api/push/unsubscribe "{\"endpoint\":\"$REP_EP\"}")
check "the caller tries to cancel the rep's phone" 200 "$code"
assert "and removes nothing" "0" "$(v '.removed')"
code=$(get rep /api/push/devices)
assert "the rep's two are untouched" "2" "$(ev "o.devices.length")"

code=$(post manager /api/push/unsubscribe "{\"endpoint\":\"$REP_EP\"}")
assert "a manager cannot either" "0" "$(v '.removed')"
code=$(get rep /api/push/devices)
assert "still two" "2" "$(ev "o.devices.length")"

code=$(post rep /api/push/unsubscribe "{\"endpoint\":\"$REP_EP\"}")
check "the rep cancels their own phone" 200 "$code"
assert "one gone" "1" "$(v '.removed')"
assert "one left" "1" "$(v '.devices')"
code=$(post rep /api/push/unsubscribe "{\"endpoint\":\"$REP_EP\"}")
assert "cancelling it twice is not an error" "0" "$(v '.removed')"
code=$(post rep /api/push/unsubscribe '{}')
check "no endpoint at all is not an error either" 200 "$code"

code=$(get caller /api/push/devices)
assert "the caller's is still there throughout" "1" "$(ev "o.devices.length")"

echo
echo "=== the test button ==="
# The same job as /_diag/selftest: find out it is broken before it matters.
# Open to anyone signed in, because the only phone worth testing is the one in
# the hand of the person asking.
code=$(post manager /api/push/test '{}')
check "anyone signed in can test their own" 200 "$code"
assert "a manager with no device is told so, not failed" "0" "$(v '.devices')"
assert "and nothing went out" "0" "$(v '.sent')"

echo
echo "=== whoever runs the app can see that alerts work, not who has them ==="
code=$(get manager /api/_diag/push)
check "a manager can read the overview" 200 "$code"
assert "and is told push is set up" "true" "$(v '.configured')"
assert "with a device count" "true" "$(ev "Number.isInteger(o.devices)")"
assert "a person count" "true" "$(ev "Number.isInteger(o.people)")"
assert "and how many are failing" "true" "$(ev "Number.isInteger(o.failing)")"
# Counts and nothing else. A manager needs to know alerts are working, not
# whose phone is whose — and an endpoint is a bearer URL besides.
assert "but no endpoints" "false" "$(ev "JSON.stringify(o).includes('endpoint')")"
assert "and nobody's name" "false" "$(ev "/@/.test(JSON.stringify(o))")"
code=$(get rep /api/_diag/push)
check "a rep cannot read it at all" 403 "$code"
code=$(get caller /api/_diag/push)
check "nor a caller" 403 "$code"

echo
echo "=== the bell keeps working regardless ==="
# Push is an extra, never a replacement. Someone with no device registered must
# still get every notice in the header.
TODAY=$(date +%Y-%m-%d)
REP=$($PSQL "select id from users where email='rep@example.test'")
ZONE=$($PSQL "select z.name from zones z join sites s on s.zone_id=z.id
              where s.active group by z.name order by count(*) desc limit 1")
$PSQL "delete from push_subscriptions; delete from notifications;
       delete from day_plans where plan_date='$TODAY';" >/dev/null 2>&1
code=$(post manager /api/plan "{\"user_id\":$REP,\"zone\":\"$ZONE\",\"stops\":4,\"date\":\"$TODAY\"}")
check "a route is assigned with nobody subscribed" 201 "$code"
code=$(get rep /api/notifications)
assert "the rep still gets the notice" "1" "$(v '.unread')"
$PSQL "delete from notifications; delete from day_plans where plan_date='$TODAY';" >/dev/null 2>&1

echo
printf '%s\n' "──────────────────────────────"
printf 'passed %d   failed %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
