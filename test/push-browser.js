// The browser half of push: does the service worker work, and does the switch
// in the notices sheet do the right thing in every state it can be in?
//
// Be clear about what a test can reach here. A push notification crosses three
// places: this server encrypts a message, Google's or Apple's push service
// carries it, and a service worker in the browser decrypts it and shows it.
// The middle one does not exist locally — a headless browser has no push
// service to register with, and pushManager.subscribe() fails outright with
// "permission denied" however the permission is set, because there is nothing
// on the other end. So the chain is proved from both ends and one handshake is
// stubbed:
//
//   test/push.test.js   takes what the server sends and decrypts it with the
//                       subscription's own private key, exactly as a browser
//                       would. Proves the encryption, the headers and the
//                       wording a phone shows.
//
//   this file, part 1   hands the real service worker a real push through
//                       Chromium's debugging protocol and reads back the
//                       notification that came out. No stub: this is the
//                       worker doing its actual job.
//
//   this file, part 2   stubs pushManager.subscribe — the one call that needs
//                       Google — and tests everything either side of it: the
//                       key conversion, the POST, the label, the server's
//                       upsert, the reload path, and the off switch.
//
//   this file, part 3   the states nobody wants to be in: permission refused,
//                       a browser that cannot, a server with no keys, an
//                       iPhone that has not been installed to the home screen.
//
// What is left over is one HTTPS request to a vendor, made by a library this
// repository did not write. The Send a test button covers it on a real phone
// in about five seconds, which is the only place it can honestly be covered.
//
// Needs a running server, a database, and push keys in .env.

const { chromium } = require('playwright');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';

let pass = 0; let fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(54)} ${extra}`); pass += 1; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(54)} ${extra}`); fail += 1; };
const is = (m, got, want) => (JSON.stringify(got) === JSON.stringify(want)
  ? ok(m, JSON.stringify(got))
  : bad(m, `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`));

async function signIn(page) {
  await page.goto(`${BASE}/login`);
  await page.fill('#email', 'rep@example.test');
  await page.fill('#pw', PW);
  await Promise.all([page.waitForURL((u) => !u.pathname.endsWith('/login')), page.click('#go')]);
}

const alertText = (page) => page.textContent('#alertRow').then((t) => t.trim());

async function openBell(page) {
  // A sheet left open from the last check puts its scrim over the bell, and
  // the click lands on the scrim instead of the button.
  await page.evaluate(() => { if (typeof closeSheet === 'function') closeSheet(); });
  await page.waitForTimeout(120);
  await page.click('#btnBell');
  await page.waitForSelector('#alertRow');
  // The row paints from an async read of the permission state.
  await page.waitForFunction(() => {
    const el = document.getElementById('alertRow');
    return el && el.textContent.trim().length > 10;
  }, null, { timeout: 5000 });
}

// Wait for the worker to have recorded a notification.
async function shownIn(sw, ms = 5000) {
  const until = Date.now() + ms;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const s = await sw.evaluate(() => self.__shown || []);
    if (s.length || Date.now() > until) return s;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 100));
  }
}

// ---------------------------------------------------------------------------
// Part 1: the real service worker, handed a real push.
// ---------------------------------------------------------------------------
async function part1(browser) {
  console.log('=== the service worker, with no stubs at all ===');
  const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await signIn(page);

  // Register it the way the app does, rather than through the app, because the
  // app will not get this far in a headless browser (no permission, no push
  // service). The worker itself is the real file, doing its real job.
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;
  });
  const sw = ctx.serviceWorkers()[0];
  if (!sw) { bad('the worker registers and runs'); await ctx.close(); return; }
  ok('the worker registers and runs', new URL(sw.url()).pathname);

  // Its scope is the whole app, which is why it is served from the root. From
  // /static/js/ it could receive a push and then not be allowed to open /route.
  const scope = await page.evaluate(() => navigator.serviceWorker.getRegistration('/').then((r) => r.scope));
  is('and its scope covers every page', new URL(scope).pathname, '/');

  // showNotification would put a notification on the operating system, which
  // nothing here can see. Its arguments are the whole observable result.
  await sw.evaluate(() => {
    self.__shown = [];
    self.registration.showNotification = (title, opts) => {
      self.__shown.push({ title, opts });
      return Promise.resolve();
    };
  });

  const cdp = await ctx.newCDPSession(page);
  await cdp.send('ServiceWorker.enable');
  const regs = await new Promise((resolve) => {
    const seen = [];
    cdp.on('ServiceWorker.workerRegistrationUpdated', (e) => {
      seen.push(...(e.registrations || []));
      if (seen.length) resolve(seen);
    });
    setTimeout(() => resolve(seen), 4000);
  });
  const reg = regs.find((r) => r.scopeURL && r.scopeURL.startsWith(BASE) && !r.isDeleted)
    || regs.find((r) => r.scopeURL && r.scopeURL.startsWith(BASE));
  if (!reg) { bad('the registration is visible to the protocol'); await ctx.close(); return; }
  ok('the registration is visible to the protocol');

  const push = async (data) => {
    await sw.evaluate(() => { self.__shown = []; });
    await cdp.send('ServiceWorker.deliverPushMessage', {
      origin: BASE, registrationId: reg.registrationId, data,
    });
    return shownIn(sw);
  };

  // The payload the server really sends, byte for byte: this string is what
  // src/push.js payloadFor() produces and what test/push.test.js decrypted out
  // of a real encrypted body. That shared shape is where the two halves meet.
  const shown = await push(JSON.stringify({
    title: 'You have a route for 2026-11-05',
    body: '5 stops in Beavercreek.',
    link: '/route?date=2026-11-05',
    tag: 'rb-route',
    at: Date.now(),
  }));
  is('a push produces exactly one notification', shown.length, 1);
  if (shown.length) {
    const n = shown[0];
    is('with the title the server sent', n.title, 'You have a route for 2026-11-05');
    is('and the body', n.opts.body, '5 stops in Beavercreek.');
    // One tag per kind, so a second route notice for the same morning replaces
    // the first rather than leaving three unread badges to swipe away.
    is('tagged so a later route notice replaces it', n.opts.tag, 'rb-route');
    is('and set to buzz again when it does', n.opts.renotify, true);
    // A rep driving with the phone in a cradle needs to feel it, not see it.
    is('with a vibration', Array.isArray(n.opts.vibrate), true);
    // These are work items. One that slides away unseen while someone is
    // driving is a notification that did not happen.
    is('and it stays until it is dealt with', n.opts.requireInteraction, true);
    is('a tap would open the route it is about', n.opts.data && n.opts.data.link, '/route?date=2026-11-05');
    is('and it carries the app icon', /icon-192/.test(n.opts.icon || ''), true);
  }

  // Chrome counts a push that shows nothing against the site and revokes the
  // permission after enough of them. Every branch must end in a notification.
  const junk = await push('not json at all');
  is('an unreadable push still shows something', junk.length, 1);
  if (junk.length) {
    is('named for the app', junk[0].title, 'Route Board 2.0');
    is('and pointing at the home page', junk[0].opts.data.link, '/');
  }
  const empty = await push('');
  is('an empty push shows something too', empty.length, 1);

  // The payload is written by this server, so this is defence in depth — but a
  // notification that opens somewhere else entirely is a bad thing to leave
  // possible, and one line in the worker closes it.
  const offsite = await push(JSON.stringify({ title: 'x', link: 'https://example.test/evil' }));
  is('an off-site link is ignored, not followed', offsite.length && offsite[0].opts.data.link, '/');
  const scheme = await push(JSON.stringify({ title: 'x', link: 'javascript:alert(1)' }));
  is('and so is a javascript: link', scheme.length && scheme[0].opts.data.link, '/');

  if (errors.length) bad('no page errors in part 1', errors.slice(0, 2).join(' | '));
  else ok('no page errors in part 1');
  await ctx.close();
}

// ---------------------------------------------------------------------------
// Part 2: the switch, with only the call to Google stubbed.
// ---------------------------------------------------------------------------
async function part2(browser) {
  console.log();
  console.log('=== turning alerts on, with only the vendor handshake stubbed ===');
  const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
  await ctx.grantPermissions(['notifications'], { origin: BASE });

  // Two stubs, and only two.
  //
  // Notification.permission is hardcoded to 'denied' by headless Chromium
  // whatever the permission really is — navigator.permissions.query() says
  // 'granted' in the same breath. The app reads the canonical API, which is
  // correct, so the browser is what has to be worked around here.
  //
  // pushManager.subscribe() needs a live push service and fails with
  // "permission denied" without one. The stub returns the shape a browser
  // returns, and records what it was asked for, so everything on both sides of
  // that one call is the real thing.
  await ctx.addInitScript(() => {
    // Starts at 'default' and flips on the ask, which is the real first run:
    // nobody has been asked yet, so the sheet must offer, and only the tap may
    // trigger the prompt. A permission that began granted would have had the
    // page subscribe silently on load — correct behaviour, and tested by the
    // reload below, but it would skip the path being tested here.
    // Kept in sessionStorage so it survives a reload. A permission that reset
    // to 'default' on reload would make the reload test pass for the wrong
    // reason: nothing would re-register, and the row already on the server
    // from before the reload is what would get counted.
    const read = () => { try { return sessionStorage.getItem('__perm') || 'default'; } catch (e) { return 'default'; } };
    Object.defineProperty(Notification, 'permission', { get: read, configurable: true });
    Notification.requestPermission = () => {
      try { sessionStorage.setItem('__perm', 'granted'); } catch (e) { /* ignore */ }
      return Promise.resolve('granted');
    };

    window.__askedWith = null;
    // A real browser keeps its subscription across reloads; so must this.
    const held = () => { try { return sessionStorage.getItem('__sub') === '1'; } catch (e) { return false; } };
    const hold = (on) => { try { sessionStorage.setItem('__sub', on ? '1' : '0'); } catch (e) { /* ignore */ } };
    const fake = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/test-endpoint-abcd1234',
      toJSON() {
        return {
          endpoint: this.endpoint,
          keys: {
            // A real P-256 point and 16 bytes, so the server's validation and
            // its encryption are exercised against something usable.
            p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcx'
              + 'aOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
            auth: 'BTBZMqHH6r4Tts7J_aSIgg',
          },
        };
      },
      unsubscribe() { hold(false); return Promise.resolve(true); },
    };
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).then(() => {});
    const patch = (reg) => {
      if (!reg || !reg.pushManager || reg.pushManager.__patched) return reg;
      reg.pushManager.__patched = true;
      reg.pushManager.subscribe = (opts) => {
        window.__askedWith = {
          userVisibleOnly: opts.userVisibleOnly,
          keyLen: opts.applicationServerKey && opts.applicationServerKey.byteLength,
          keyFirst: opts.applicationServerKey && new Uint8Array(opts.applicationServerKey)[0],
          isBytes: opts.applicationServerKey instanceof Uint8Array,
        };
        hold(true);
        return Promise.resolve(fake);
      };
      reg.pushManager.getSubscription = () => Promise.resolve(held() ? fake : null);
      return reg;
    };
    const realGet = navigator.serviceWorker.getRegistration.bind(navigator.serviceWorker);
    navigator.serviceWorker.getRegistration = (s) => realGet(s).then(patch);
    const realReg = navigator.serviceWorker.register.bind(navigator.serviceWorker);
    navigator.serviceWorker.register = (u, o) => realReg(u, o).then(patch);
  });

  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await signIn(page);

  // Clear anything a previous run left on the server for this account.
  await page.evaluate(() => fetch('/api/push/unsubscribe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ endpoint: 'https://fcm.googleapis.com/fcm/send/test-endpoint-abcd1234' }),
  }));

  await openBell(page);
  const beforeTap = await page.evaluate(() => window.__askedWith);
  const before = await alertText(page);
  is('the sheet offers to turn alerts on', /get a notification/i.test(before), true);
  is('saying what it is for', /route or calls are assigned/i.test(before), true);
  is('and that it works with the app closed', /app closed/i.test(before), true);
  const onBtn = await page.$('#alertOn');
  if (!onBtn) {
    bad('a turn-on button is offered', before.slice(0, 80));
    await ctx.close();
    return;
  }
  ok('a turn-on button is offered');

  await onBtn.click();
  await page.waitForFunction(() => !document.getElementById('alertOn'), null, { timeout: 15000 })
    .catch(() => {});
  const after = await alertText(page);
  is('it then reports itself on', /alerts are on for this device/i.test(after), true);
  is('naming the device, so two can be told apart', /Chrom|browser/i.test(after), true);
  is('and offers a test', !!(await page.$('#alertTest')), true);
  is('and a way off', !!(await page.$('#alertOff')), true);

  // What the browser was asked for. This is the assertion that covers the
  // base64url-to-bytes conversion in common.js: 65 bytes starting with 0x04 is
  // an uncompressed P-256 point, and anything else would be refused by a real
  // browser with an error nobody could interpret.
  const asked = await page.evaluate(() => window.__askedWith);
  is('the subscription promises every push is visible', asked && asked.userVisibleOnly, true);
  is('the server key was converted to bytes', asked && asked.isBytes, true);
  is('65 of them, a full P-256 point', asked && asked.keyLen, 65);
  is('starting with the uncompressed-point marker', asked && asked.keyFirst, 4);

  // ---- what reached the server --------------------------------------------
  const devices = await page.evaluate(() => fetch('/api/push/devices').then((r) => r.json()));
  is('the server now holds one device', (devices.devices || []).length, 1);
  // Nothing was asked for before the tap. Browsers punish a site that prompts
  // on load — Chrome stops showing the prompt at all after a few dismissals —
  // so this pins that the only requestPermission() call is in a click handler.
  is('and nothing was asked for before the tap', beforeTap, null);
  const d = (devices.devices || [])[0] || {};
  is('labelled by what it is, not by a fingerprint', /Chrom|browser/.test(d.label || ''), true);
  // An endpoint is a bearer URL: anyone holding it can push to that phone.
  is('and the endpoint never came back out', 'endpoint' in d, false);

  // Every page load re-posts the subscription on purpose, so a rotated one is
  // noticed. If that doubled the rows, one notice would buzz the same phone
  // twice, then three times, and the feature would become the thing people
  // turn off.
  let reposts = 0;
  const countReposts = (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/api/push/subscribe')) reposts += 1;
  };
  page.on('request', countReposts);
  await page.reload();
  await page.waitForFunction(() => !!document.getElementById('btnBell'));
  await page.waitForTimeout(800);
  page.off('request', countReposts);
  // Both halves matter. It must re-post — that is the only reliable moment to
  // catch a subscription the browser rotated on its own — and it must not end
  // up as a second row.
  is('a reload re-posts the subscription', reposts, 1);
  const again = await page.evaluate(() => fetch('/api/push/devices').then((r) => r.json()));
  is('without duplicating the device', (again.devices || []).length, 1);
  // And it reused the one the browser already had rather than minting another.
  is('and did not ask the browser for a new one', await page.evaluate(() => window.__askedWith), null);

  // ---- the test button ----------------------------------------------------
  await openBell(page);
  const testBtn = await page.$('#alertTest');
  if (!testBtn) bad('the test button survives a reload');
  else {
    ok('the test button survives a reload');
    await testBtn.click();
    await page.waitForTimeout(1500);
    // The endpoint is fictional, so the send fails. What is under test is that
    // the button says so rather than claiming success.
    const label = await page.textContent('#alertTest');
    is('a test that goes nowhere says so', /nothing went out|could not send|sending/i.test(label), true);
  }

  // ---- the off switch ------------------------------------------------------
  await openBell(page);
  const off = await page.$('#alertOff');
  if (!off) bad('a way to turn alerts off');
  else {
    ok('a way to turn alerts off');
    await off.click();
    await page.waitForTimeout(1200);
    const left = await page.evaluate(() => fetch('/api/push/devices').then((r) => r.json()));
    // Told to the server first, then to the browser: once the browser has
    // dropped it the endpoint is gone from the page and the row would sit
    // there failing until a push service got round to answering 410.
    is('turning it off clears the device from the server', (left.devices || []).length, 0);
  }

  // And the bell — the part that works whether or not any of this does.
  const bell = await page.evaluate(() => fetch('/api/notifications').then((r) => r.json()));
  is('the in-app bell is untouched by all of it', typeof bell.unread, 'number');

  const real = errors.filter((e) => !/Failed to load resource/.test(e));
  if (real.length) bad('no console errors in part 2', real.slice(0, 2).join(' | '));
  else ok('no console errors in part 2');
  await ctx.close();
}

// ---------------------------------------------------------------------------
// Part 3: the states nobody wants to be in.
// ---------------------------------------------------------------------------
async function part3(browser) {
  console.log();
  console.log('=== and when it cannot work, does it say the useful thing? ===');

  // Permission refused. Headless Chromium gives this one for free: it reports
  // 'denied' from Notification.permission no matter what.
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    const page = await ctx.newPage();
    await signIn(page);
    await openBell(page);
    const t = await alertText(page);
    is('a refused permission is named as such', /blocked/i.test(t), true);
    // The fix is in the browser, not in this app, so the row has to say where.
    is('and says where to undo it', /browser settings|padlock/i.test(t), true);
    is('with no button that cannot work', !!(await page.$('#alertOn')), false);
    await ctx.close();
  }

  // A browser that cannot do push at all. Also what iOS Safari looks like
  // before the app is added to the home screen, which is why the next case
  // exists separately.
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await ctx.addInitScript(() => {
      delete window.PushManager;
    });
    const page = await ctx.newPage();
    await signIn(page);
    await openBell(page);
    const t = await alertText(page);
    is('a browser that cannot is told plainly', /cannot send alerts/i.test(t), true);
    // The important half: the bell still works, so nothing is actually lost.
    is('and pointed at the bell, which still works', /bell/i.test(t), true);
    await ctx.close();
  }

  // An iPhone, in Safari, not yet added to the home screen. Telling this
  // person to use a different browser would be wrong: Safari can do it, from
  // iOS 16.4, but only once the app is installed. The fix is an install.
  {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15'
        + ' (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
    });
    await ctx.addInitScript(() => { delete window.PushManager; });
    const page = await ctx.newPage();
    await signIn(page);
    await openBell(page);
    const t = await alertText(page);
    is('an iPhone is told to install, not to switch browser', /home screen/i.test(t), true);
    is('and given the two taps that do it', /share/i.test(t) && /add to home screen/i.test(t), true);
    is('rather than being told its browser cannot', /cannot send alerts/i.test(t), false);
    await ctx.close();
  }

  // A server with no keys set up. The app must run exactly as before and the
  // row must say so, rather than offering a switch that silently does nothing.
  {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
    await ctx.addInitScript(() => {
      Object.defineProperty(Notification, 'permission', { get: () => 'default', configurable: true });
    });
    const page = await ctx.newPage();
    // Answer the key endpoint the way a server with no VAPID keys answers.
    await page.route('**/api/push/key', (r) => r.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ key: null, configured: false }),
    }));
    await signIn(page);
    await openBell(page);
    const t = await alertText(page);
    is('an unconfigured server is named as such', /not set up on this server/i.test(t), true);
    is('with no button that cannot work', !!(await page.$('#alertOn')), false);
    // And the notices themselves are unaffected.
    const bell = await page.evaluate(() => fetch('/api/notifications').then((r) => r.json()));
    is('while the bell carries on', typeof bell.unread, 'number');
    await ctx.close();
  }
}

(async () => {
  const browser = await chromium.launch();
  try {
    await part1(browser);
    await part2(browser);
    await part3(browser);
  } catch (e) {
    bad('the suite threw', e.message);
  }
  await browser.close();
  console.log('──────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})();
