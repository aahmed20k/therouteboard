// Route Board's service worker.
//
// This is the only code in the app that runs when the app is closed. The
// browser keeps it, wakes it when a push message arrives, lets it show a
// notification, and puts it back to sleep.
//
// It deliberately does almost nothing else. In particular:
//
// There is no fetch handler and no cache. A service worker that caches is how
// you end up serving yesterday's JavaScript with today's HTML, which is the
// exact failure src/assets.js exists to make impossible — and a cache here
// would sit in front of it and undo it. If offline support is ever wanted it
// needs to be designed against the fingerprinting, not bolted on top.
//
// There is no app logic. It never reads the API and never decides anything. It
// is a pair of event handlers over whatever the server sent, so that it can
// stay correct without being redeployed in step with the rest of the app.
//
// Served from /sw.js, at the root, because a worker's scope is its own
// directory: from /static/js/ it could only see pages under /static/js/.

// Take over from any previous version immediately rather than waiting for
// every tab to close. There is no cached state for a mid-flight swap to
// corrupt, and the alternative is a bug fix here sitting unused for days on a
// phone whose browser is never fully quit.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  // A push with no readable body still gets a notification. Showing one is not
  // optional: on Chrome and Firefox, waking a worker with a push and then not
  // showing anything is counted against the site, and enough of them revokes
  // the permission. So every branch here ends in showNotification.
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch (e) { d = {}; }

  const title = d.title || 'Route Board 2.0';
  const body = d.body || 'Something has been assigned to you.';
  const link = typeof d.link === 'string' && d.link.startsWith('/') ? d.link : '/';

  event.waitUntil(self.registration.showNotification(title, {
    body,
    icon: '/static/icons/icon-192.png',
    badge: '/static/icons/icon-192.png',
    // One per kind: a second route notice for the same morning replaces the
    // first instead of stacking. renotify makes the replacement buzz again,
    // because a changed route is news even when a route notice is already
    // sitting there unread.
    tag: d.tag || 'rb-note',
    renotify: true,
    // Android only, and the reason this exists at all: a rep in a car with the
    // phone in a cradle needs to feel it, not see it.
    vibrate: [100, 50, 100],
    // Stays in the tray until it is dealt with. These are work items, not
    // chatter, and one that slides away unseen while someone is driving is a
    // notification that did not happen.
    requireInteraction: true,
    data: { link },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const link = (event.notification.data && event.notification.data.link) || '/';

  // Reuse a tab that is already open rather than piling up windows. Someone
  // who taps three notices over a morning should end up with one Route Board,
  // on the last thing they tapped.
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const target = new URL(link, self.location.origin).href;
    for (const w of wins) {
      // Same origin only — matchAll can only return our own pages, but the
      // navigate below is a real navigation and worth being literal about.
      if (new URL(w.url).origin !== self.location.origin) continue;
      try {
        await w.focus();
        if (w.url !== target && 'navigate' in w) await w.navigate(target);
        return;
      } catch (e) {
        // A tab that refuses focus (another window has it, on some desktops)
        // falls through to opening a new one rather than going nowhere.
      }
    }
    await self.clients.openWindow(target);
  })());
});

// Chrome and Firefox rotate a subscription on their own schedule and tell us
// here. Without this handler the phone goes quiet and nobody finds out: the
// server keeps pushing to an endpoint that answers 410, deletes it, and the
// person's alerts are simply off until they happen to reopen the settings.
//
// The page cannot do this job, because the rotation usually happens while no
// page is open. Hence the re-subscribe from in here.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    try {
      // Some browsers hand over the replacement; the rest expect us to make
      // one. Either way the server's key has to come from the server, since
      // nothing is hard-coded in this file.
      let sub = event.newSubscription;
      if (!sub) {
        const r = await fetch('/api/push/key', { credentials: 'include' });
        const { key } = await r.json();
        if (!key) return;
        sub = await self.registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: key,
        });
      }
      await fetch('/api/push/subscribe', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subscription: sub, old_endpoint: event.oldSubscription && event.oldSubscription.endpoint }),
      });
    } catch (e) {
      // Nothing useful to do from a worker with no page. The next time someone
      // opens the app it re-subscribes and the new endpoint is stored then.
    }
  })());
});
