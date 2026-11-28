// Trail retention.
//
// The breadcrumb trail is short-lived by design: it exists so a manager can see
// how a day actually ran, not as a permanent record of where someone drove.
// This deletes anything past the window, on boot and then daily. Arrival points
// and visit records are untouched — those are the durable history.

const db = require('./db');

const DAY_MS = 24 * 60 * 60 * 1000;
let timer = null;

async function sweep() {
  const cfg = await db.getSetting('trail', { retention_days: 30 });
  const days = Math.max(1, Math.min(3650, Number(cfg.retention_days) || 30));
  const r = await db.query(
    `DELETE FROM route_pings WHERE at < now() - ($1 || ' days')::interval`,
    [String(days)]
  );
  if (r.rowCount) {
    console.log(`trail retention: removed ${r.rowCount} ping(s) older than ${days} days`);
  }
  return { removed: r.rowCount, retention_days: days };
}

function start() {
  if (timer) return;
  // don't block startup on it, and never let a failure take the server down
  sweep().catch((e) => console.error('trail retention sweep failed:', e.message));
  timer = setInterval(() => {
    sweep().catch((e) => console.error('trail retention sweep failed:', e.message));
  }, DAY_MS);
  timer.unref?.();
}

function stop() { if (timer) { clearInterval(timer); timer = null; } }

module.exports = { sweep, start, stop };
