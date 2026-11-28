// Does a push notification actually leave this server, and is what arrives
// the thing we meant to say?
//
// Push is the one feature here that cannot be checked by looking. The message
// is encrypted for one browser, handed to Google or Apple, and shown by code
// running in a phone that is asleep. Every step is invisible, and the failure
// mode is silence — not an error anywhere, just a phone that never buzzes.
//
// So this test stands up a stand-in push service on localhost with its own
// certificate, points subscriptions at it, and then does the thing no amount
// of staring at the code can do: decrypts the body with the subscription's own
// private key, exactly as a browser would, and reads the text out.
//
// That is the assertion that counts. If the words a rep would see on their
// lock screen come back out of here, the whole chain is right: the key
// agreement, the HKDF derivation, the AES-GCM encryption, the padding, and the
// JSON the service worker parses. Everything else in this file is about what
// happens when the push service says no.
//
// Needs a database. No app server.

require('dotenv').config();
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const db = require('../src/db');
const push = require('../src/push');
const notify = require('../src/notify');

let pass = 0; let fail = 0;
const ok = (name, got, want) => {
  const g = JSON.stringify(got); const w = JSON.stringify(want);
  if (g === w) { console.log(`ok    ${name.padEnd(56)} ${g}`); pass += 1; }
  else { console.log(`FAIL  ${name.padEnd(56)} got ${g} want ${w}`); fail += 1; }
};
const truthy = (name, got) => ok(name, !!got, true);

// --- a stand-in push service ------------------------------------------------
//
// web-push refuses a plain http endpoint, correctly — a push endpoint is a
// bearer URL and sending one in the clear would leak it. So the stub speaks
// real TLS with a certificate made here, and push.js is handed an agent that
// trusts it. Production leaves that agent null and gets Node's own checks.

function selfSigned() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rb-push-'));
  const key = path.join(dir, 'k.pem'); const cert = path.join(dir, 'c.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  return { dir, key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

// What the push service was handed, so the test can read it back.
const received = [];

function startStub(tls) {
  return new Promise((resolve) => {
    const srv = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        received.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks) });
        // The path decides the answer, so one stub covers every case.
        if (req.url.includes('/gone')) { res.writeHead(410); return res.end('push subscription expired'); }
        if (req.url.includes('/missing')) { res.writeHead(404); return res.end('not found'); }
        if (req.url.includes('/boom')) { res.writeHead(500); return res.end('internal'); }
        res.writeHead(201); return res.end('');
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

// --- a browser's half of the subscription -----------------------------------

function makeBrowserKeys() {
  const ec = crypto.createECDH('prime256v1');
  ec.generateKeys();
  return {
    priv: ec,
    p256dh: ec.getPublicKey().toString('base64url'),
    auth: crypto.randomBytes(16).toString('base64url'),
  };
}

// --- decrypt, the way a browser does (RFC 8188 + RFC 8291) ------------------
//
// Written out longhand rather than pulled from a library on purpose: a library
// that shares code with the sender would agree with it even if both were
// wrong, which is the one thing this test exists to rule out.

const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const info = (label, ua, as) => Buffer.concat([
  Buffer.from(`WebPush: ${label}\0`), ua, as,
]);

function decrypt(body, browser) {
  // aes128gcm body: salt(16) | recordsize(4) | idlen(1) | keyid(idlen) | ciphertext
  const salt = body.subarray(0, 16);
  const idlen = body.readUInt8(20);
  const serverPub = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);

  const uaPub = browser.priv.getPublicKey();
  const shared = browser.priv.computeSecret(serverPub);
  const authSecret = Buffer.from(browser.auth, 'base64url');

  // The key agreement, then two derivations off the salt.
  const prkKey = hmac(authSecret, shared);
  const ikm = hmac(prkKey, Buffer.concat([info('info', uaPub, serverPub), Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0'), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: nonce\0'), Buffer.from([1])])).subarray(0, 12);

  const tag = ciphertext.subarray(ciphertext.length - 16);
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(tag);
  let plain = Buffer.concat([d.update(ciphertext.subarray(0, ciphertext.length - 16)), d.final()]);

  // A record is padded: content, then a delimiter (0x02 on the last record),
  // then zeros. Strip the zeros, then the delimiter.
  let end = plain.length;
  while (end > 0 && plain[end - 1] === 0x00) end -= 1;
  if (end > 0 && (plain[end - 1] === 0x02 || plain[end - 1] === 0x01)) end -= 1;
  return plain.subarray(0, end).toString('utf8');
}

// The one thing a test has to do that the app deliberately does not: wait.
// notify.push() fires the fan-out and returns, so the HTTPS request is still
// in flight when the caller gets its answer. That is the point of it.
function settle(n, ms = 3000) {
  const until = Date.now() + ms;
  return new Promise((resolve) => {
    const tick = () => {
      if (received.length >= n || Date.now() > until) return resolve(received.length);
      return setTimeout(tick, 20);
    };
    tick();
  });
}

// --- the run ----------------------------------------------------------------

let tls;
async function main() {
  if (!push.configured()) {
    console.log('FAIL  push is not configured — set VAPID keys in .env');
    process.exit(1);
  }

  tls = selfSigned();
  const { srv, port } = await startStub(tls);
  push._setAgent(push._agentFor({ rejectUnauthorized: false }));

  const user = await db.one("SELECT id FROM users WHERE email = 'rep@example.test'");
  const other = await db.one("SELECT id FROM users WHERE email = 'caller@example.test'");
  // A real id, because notifications.actor_id is a foreign key and an invented
  // one is refused — which is how it should be, and is worth knowing: a notice
  // whose actor cannot be stored is dropped rather than sent, so nobody is
  // buzzed about something there is no record of.
  const boss = await db.one("SELECT id FROM users WHERE email = 'manager@example.test'");
  if (!user || !other || !boss) {
    console.log('FAIL  the demo accounts are not in this database');
    process.exit(1);
  }
  await db.query('DELETE FROM push_subscriptions WHERE user_id = ANY($1::int[])', [[user.id, other.id]]);

  // ---- storing a browser ---------------------------------------------------
  const phone = makeBrowserKeys();
  const ep = (p) => `https://127.0.0.1:${port}${p}`;

  const saved = await push.save({
    userId: user.id,
    subscription: { endpoint: ep('/push/ok'), keys: { p256dh: phone.p256dh, auth: phone.auth } },
    label: 'Android phone · Chrome',
  });
  truthy('a browser subscription is stored', saved && saved.id);
  ok('and counted against its owner', await push.countFor(user.id), 1);

  // Every page load re-posts the same subscription. That must be free rather
  // than a second row, or one notice would buzz a phone twice over.
  await push.save({
    userId: user.id,
    subscription: { endpoint: ep('/push/ok'), keys: { p256dh: phone.p256dh, auth: phone.auth } },
  });
  ok('re-posting the same one adds nothing', await push.countFor(user.id), 1);
  // A re-post from a page load sends no label. It must not wipe the one the
  // row already has, or a person's two devices both end up nameless and they
  // cannot tell which to switch off.
  const kept = await db.one('SELECT label FROM push_subscriptions WHERE user_id = $1', [user.id]);
  ok('and does not wipe the label', kept.label, 'Android phone \u00b7 Chrome');

  // The same browser, signed in as somebody else, is still the same browser.
  // Two rows would mean pushing one person's work to the other's phone.
  await push.save({
    userId: other.id,
    subscription: { endpoint: ep('/push/ok'), keys: { p256dh: phone.p256dh, auth: phone.auth } },
  });
  ok('the same browser under a new account moves', await push.countFor(other.id), 1);
  ok('and leaves the old account with none', await push.countFor(user.id), 0);
  await push.save({
    userId: user.id,
    subscription: { endpoint: ep('/push/ok'), keys: { p256dh: phone.p256dh, auth: phone.auth } },
  });

  // Rubbish in is refused rather than stored to fail later.
  ok('no endpoint is refused', await push.save({ userId: user.id, subscription: { keys: { p256dh: 'a', auth: 'b' } } }), null);
  ok('no keys are refused', await push.save({ userId: user.id, subscription: { endpoint: ep('/x') } }), null);
  ok('a plain http endpoint is refused', await push.save({
    userId: user.id,
    subscription: { endpoint: `http://127.0.0.1:${port}/push/ok`, keys: { p256dh: phone.p256dh, auth: phone.auth } },
  }), null);

  // ---- the message a phone would show --------------------------------------
  received.length = 0;
  const out = await push.fanout({
    user_id: user.id,
    kind: 'route',
    title: 'You have a route for 2026-11-05',
    body: '5 stops in Beavercreek.',
    link: '/route?date=2026-11-05',
  });
  ok('one notice reaches one device', out, { sent: 1, gone: 0, failed: 0 });
  ok('the push service was called once', received.length, 1);

  const req = received[0];
  ok('encrypted the way every current browser expects', req.headers['content-encoding'], 'aes128gcm');
  truthy('signed with the server key', /^vapid t=/.test(String(req.headers.authorization)));
  ok('held for the day, not forever', req.headers.ttl, String(12 * 60 * 60));
  ok('and marked worth waking a phone for', req.headers.urgency, 'high');
  // A phone on a slow link gets one small message. Several push services cap
  // the body at 4KB and reject anything over it outright.
  truthy('well inside the 4KB body limit', req.body.length < 4096);

  // The assertion this file was written for.
  let shown = null;
  try { shown = JSON.parse(decrypt(req.body, phone)); } catch (e) {
    console.log(`FAIL  the body could not be decrypted: ${e.message}`); fail += 1;
  }
  if (shown) {
    ok('the phone reads back the title', shown.title, 'You have a route for 2026-11-05');
    ok('and the body', shown.body, '5 stops in Beavercreek.');
    ok('and somewhere to go', shown.link, '/route?date=2026-11-05');
    ok('tagged by kind, so a second route notice replaces it', shown.tag, 'rb-route');
  }

  // Nothing in a payload may be private: it lands on a locked screen that
  // anybody holding the phone can read. The schema has no room for a patient
  // name, but the wording is written by hand, so this pins it.
  const text = JSON.stringify(shown || {});
  ok('and says nothing about a patient', /patient|dob|mrn|diagnos/i.test(text), false);

  // ---- a device that has gone -----------------------------------------------
  const dead = makeBrowserKeys();
  await push.save({
    userId: user.id,
    subscription: { endpoint: ep('/push/gone'), keys: { p256dh: dead.p256dh, auth: dead.auth } },
  });
  ok('two devices now', await push.countFor(user.id), 2);

  const r2 = await push.fanout({ user_id: user.id, kind: 'calls', title: '3 practices to call', link: '/calls' });
  ok('the live one is sent, the expired one is not', r2, { sent: 1, gone: 1, failed: 0 });
  // 410 means this will never work again. Keeping the row would mean retrying
  // it on every notice for the rest of the pharmacy's life.
  ok('an expired subscription deletes itself', await push.countFor(user.id), 1);

  const missing = makeBrowserKeys();
  await push.save({
    userId: user.id,
    subscription: { endpoint: ep('/push/missing'), keys: { p256dh: missing.p256dh, auth: missing.auth } },
  });
  await push.fanout({ user_id: user.id, kind: 'stops', title: '1 stop added to your route' });
  ok('a 404 subscription deletes itself too', await push.countFor(user.id), 1);

  // ---- a push service having a bad minute ----------------------------------
  const flaky = makeBrowserKeys();
  await push.save({
    userId: user.id,
    subscription: { endpoint: ep('/push/boom'), keys: { p256dh: flaky.p256dh, auth: flaky.auth } },
  });
  const r3 = await push.fanout({ user_id: user.id, kind: 'route', title: 'You have a route for tomorrow' });
  ok('a 500 counts as a failure, not a death', r3, { sent: 1, gone: 0, failed: 1 });
  // The opposite of the rule above: a 500 is Google's problem and probably
  // over by the next notice, so the row stays.
  ok('and the subscription is kept', await push.countFor(user.id), 2);
  const f = await db.one("SELECT fail_count, last_fail FROM push_subscriptions WHERE endpoint LIKE '%/boom'");
  ok('the failure is counted where it can be seen', f.fail_count, 1);
  truthy('with the reason recorded', /^500/.test(f.last_fail || ''));

  // A phone that comes back resets the count, or a working device would look
  // dead on the Health tab forever.
  await push.save({
    userId: user.id,
    subscription: { endpoint: ep('/push/boom'), keys: { p256dh: flaky.p256dh, auth: flaky.auth } },
  });
  const f2 = await db.one("SELECT fail_count FROM push_subscriptions WHERE endpoint LIKE '%/boom'");
  ok('and cleared when it re-subscribes', f2.fail_count, 0);
  await db.query("DELETE FROM push_subscriptions WHERE endpoint LIKE '%/boom'");

  // ---- the rules the bell already lives by, kept by push -------------------
  received.length = 0;
  await notify.routeAssigned({
    userId: user.id, actorId: boss.id, date: '2026-11-06', zone: 'Beavercreek', stops: 4,
  });
  // This is the requirement, not a quirk: a manager pressing "assign" waits for
  // the database write and nothing else. The push is still in the air here, and
  // if this ever reads 1 then someone has made the fan-out blocking and a
  // manager's click now waits on Google.
  ok('assigning does not wait for the push', received.length, 0);
  ok('and the phone is buzzed a moment later', await settle(1), 1);

  received.length = 0;
  // The whole point of the actor check: a rep who builds their own route is
  // not told about it, and must not be buzzed about it either.
  await notify.routeAssigned({
    userId: user.id, actorId: user.id, date: '2026-11-07', zone: 'Beavercreek', stops: 4,
  });
  // Waiting the full window on purpose: "nothing arrived yet" and "nothing is
  // ever going to arrive" are the same reading at zero milliseconds.
  ok('your own doing buzzes nothing', await settle(1, 600), 0);

  // ---- never load-bearing --------------------------------------------------
  received.length = 0;
  const r4 = await push.fanout({ user_id: other.id, kind: 'route', title: 'x' });
  ok('a person with no devices is not an error', r4, { sent: 0, gone: 0, failed: 0 });

  // A notice must be written and returned even when every push fails, because
  // the row is what the bell reads and the bell is the feature that matters.
  await db.query('DELETE FROM push_subscriptions WHERE user_id = $1', [user.id]);
  await push.save({
    userId: user.id,
    subscription: { endpoint: ep('/push/boom'), keys: { p256dh: flaky.p256dh, auth: flaky.auth } },
  });
  const id = await notify.callsAssigned({ userId: user.id, actorId: boss.id, count: 2, due: '2026-11-08' });
  truthy('a notice is written even when every push fails', Number.isInteger(id));
  await settle(1);   // let the doomed send finish before the stub is closed

  // ---- the test button ----------------------------------------------------
  await db.query('DELETE FROM push_subscriptions WHERE user_id = $1', [user.id]);
  ok('a test with no device says so plainly', await push.sendTest(user.id), { sent: 0, gone: 0, failed: 0, devices: 0 });
  await push.save({
    userId: user.id,
    subscription: { endpoint: ep('/push/ok'), keys: { p256dh: phone.p256dh, auth: phone.auth } },
    label: 'Android phone \u00b7 Chrome',
  });
  received.length = 0;
  const t = await push.sendTest(user.id);
  ok('and with one, it sends', { sent: t.sent, devices: t.devices }, { sent: 1, devices: 1 });
  const testText = JSON.parse(decrypt(received[0].body, phone));
  truthy('saying it is only a test', /test/i.test(testText.title + testText.body));
  // So nobody goes looking for a route that was never assigned.
  truthy('and that nothing was assigned', /nothing has been assigned/i.test(testText.body));

  // ---- what a person sees about their own devices --------------------------
  const list = await push.listFor(user.id);
  ok('one device listed', list.length, 1);
  ok('with the label the browser gave', list[0].label, 'Android phone · Chrome');
  // An endpoint is a bearer URL: anyone holding it can push to that phone
  // without any key of ours. Only the tail ever leaves the server.
  ok('and only the tail of the endpoint', list[0].tail.length, 8);
  truthy('never the whole endpoint', !('endpoint' in list[0]));

  // ---- cleanup -------------------------------------------------------------
  await db.query('DELETE FROM push_subscriptions WHERE user_id = ANY($1::int[])', [[user.id, other.id]]);
  await db.query('DELETE FROM notifications WHERE user_id = ANY($1::int[])', [[user.id, other.id]]);

  srv.close();
  push._setAgent(null);
}

main()
  .catch((e) => { console.log(`FAIL  the suite threw: ${e.stack}`); fail += 1; })
  .finally(async () => {
    if (tls) fs.rmSync(tls.dir, { recursive: true, force: true });
    await db.pool.end().catch(() => {});
    console.log('──────────────────────────────');
    console.log(`passed ${pass}   failed ${fail}`);
    process.exit(fail ? 1 : 0);
  });
