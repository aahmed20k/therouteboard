// The points add-on: one mount, one switch.
//
// This is the only file in the repo outside src/points/ that anything else
// requires, and src/server.js requires it in one line. Everything the feature
// does hangs off mount(); everything it stores lives in tables prefixed pts_.
// See REMOVAL.md in this folder for how to take it out again.
//
// The switch has two halves, and both have to be on:
//
//   POINTS_ENABLED        an environment variable, default ON. Deployment
//                         decides whether this code runs at all; set it to
//                         0, false, no or off to keep the whole feature out
//                         of a deployment.
//   settings.points.on    a row a manager can toggle without a redeploy.
//
// Off means genuinely absent: no listeners attached, no routes mounted so
// /api/points/* is a 404 like any other unknown path, and no script or
// stylesheet served to any page. Not hidden — not there. The one thing being
// off does NOT do is delete anything: the ledger survives, and turning the
// feature back on picks up where it left off.

const db = require('./../db');
const assets = require('../assets');
const listeners = require('./listeners');
const store = require('./store');

// Default on. It was default-off while this was being built, which meant a
// deploy that carried the code and no variable looked exactly like a deploy
// that did not carry the code at all — the same empty screen, with the
// reason only in a log line nobody reads. The off switch still exists,
// because being able to take the feature out of a deployment is the point of
// the flag; it just has to be asked for now.
const envOff = (v) => /^(0|false|no|off)$/i.test(String(v || '').trim());
const envOn = () => !envOff(process.env.POINTS_ENABLED);

let live = false;

/** Whether the feature is running right now. */
const enabled = () => live;

/**
 * Switch it on if it is wanted, and say whether it is.
 *
 * Called once at start-up. Deliberately tolerant: a database that is not
 * reachable yet, or a migration that has not run, must not stop the app
 * booting — the points tables are not load-bearing for anything else.
 */
function mount(app) {
  if (!envOn()) return Promise.resolve({ on: false, why: 'POINTS_ENABLED is set to off' });

  // The router goes on NOW, synchronously, while server.js is still laying
  // out its middleware. Everything below this line is async — reading a
  // setting, seeding the rules — and a router added when those finish would
  // be appended after the catch-all 404 at the bottom of server.js, so every
  // /api/points/* request would 404 no matter what the flag said. Mounting
  // first and deciding second keeps the order right.
  //
  // Until live is true this router hands every request straight on, so the
  // 404 at the bottom answers it. That is exactly the behaviour wanted when
  // the feature is off: not a forbidden endpoint, not an empty one — no such
  // endpoint.
  // eslint-disable-next-line global-require
  const real = require('./api');
  app.use('/api', (req, res, next) => (live ? real(req, res, next) : next()));

  return (async () => {
    let setting = {};
    try {
      setting = await db.getSetting('points', {});
    } catch (e) {
      return { on: false, why: `settings unreadable: ${e.message}` };
    }
    if (setting.on === false) return { on: false, why: 'switched off in Manage' };

    try {
      await store.seed();
    } catch (e) {
      // Almost always "relation pts_rules does not exist" — the migration
      // has not been run. Say which, rather than failing on the first event
      // hours later.
      console.error(`[points] not starting: ${e.message}`);
      return { on: false, why: `migration 002_points has not been run (${e.message})` };
    }

    listeners.attach();
    // The page assets. assets.extra() is generic and knows nothing about
    // points; it is how any optional module gets a tag onto the pages
    // without the pages naming it.
    assets.extra('/static/css/points.css');
    assets.extra('/static/js/points.js');
    live = true;
    return { on: true };
  })();
}

/** Used by tests, to put the process back how it was found. */
function unmount() {
  listeners.detach();
  live = false;
}

module.exports = { mount, unmount, enabled, envOn };
