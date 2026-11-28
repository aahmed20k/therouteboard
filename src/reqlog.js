// Request log.
//
// Why this exists: the Sites screen went to a spinner at three thousand
// practices and no endpoint was slow. The slowest of thirty-two was 157ms.
// What was actually wrong was that /api/sites returned every practice with its
// full therapy mix — 5.3 MB — and the page fetched it twice, once to build a
// dropdown out of it and throw it away. Nothing in the app recorded response
// sizes, so proving that meant measuring all thirty-two endpoints by hand.
//
// This records what every request cost, which turns that afternoon into one
// look at a rollup. The bytes column is the point: time is rarely the problem
// here, because the database is small and the queries are indexed. Payload is
// the problem, because the rep is on a phone on mobile data.
//
// Everything is in memory. There is no value in a durable history of request
// timings for an app this size — the question is always "what is it doing
// now", or "what was it doing when that went wrong", and a ring buffer answers
// both without a table to maintain or sweep.

const RING_MAX = 500;
const SAMPLE_MAX = 100;        // durations kept per route, for the percentiles

const ring = [];
const routes = new Map();      // "GET /api/sites" -> aggregate

// Log a line for anything this slow. Not an alert, just a marker in the host's
// log so a slow request has a timestamp to line up against whatever else was
// happening. A second is far outside anything normal here.
const SLOW_MS = Number(process.env.SLOW_REQUEST_MS || 1000);

let startedAt = Date.now();

/**
 * Collapse a URL into the route it belongs to, so that three thousand
 * individual site requests roll up into one row rather than three thousand.
 *
 *   /api/sites/412/visits  ->  /api/sites/:id/visits
 *   /static/js/sites.js    ->  /static/*
 */
function routeOf(path) {
  const p = String(path || '').split('?')[0];
  if (p.startsWith('/static/')) return '/static/*';
  return p
    .replace(/\/\d+(?=\/|$)/g, '/:id')
    // Error references are not numbers, so the rule above misses them and
    // every failure anyone opens becomes its own row. Every real path segment
    // in this app is lowercase, and a reference is six upper-case characters
    // from a fixed alphabet, so this cannot swallow a route name.
    .replace(/\/[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}(?=\/|$)/g, '/:ref')
    || '/';
}

function percentile(sorted, q) {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[i];
}

function middleware(req, res, next) {
  const started = process.hrtime.bigint();

  // Response size has to be counted, not read off a header: compression strips
  // Content-Length and switches to chunked encoding, so by the time the
  // response finishes there is nothing to read. This counts what the handler
  // wrote — the uncompressed size — which is deliberately the number we want:
  // it is what the browser parses and holds in memory, and it was the thing
  // that was wrong.
  let bytes = 0;
  const { write, end } = res;
  res.write = function (chunk, ...rest) {
    if (chunk) bytes += Buffer.byteLength(chunk, typeof rest[0] === 'string' ? rest[0] : undefined);
    return write.apply(res, [chunk, ...rest]);
  };
  res.end = function (chunk, ...rest) {
    if (chunk && typeof chunk !== 'function') {
      bytes += Buffer.byteLength(chunk, typeof rest[0] === 'string' ? rest[0] : undefined);
    }
    return end.apply(res, [chunk, ...rest]);
  };

  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    const route = routeOf(req.originalUrl || req.url);
    const key = `${req.method} ${route}`;

    const rec = {
      at: new Date().toISOString(),
      method: req.method,
      route,
      path: (req.originalUrl || req.url || '').split('?')[0],
      status: res.statusCode,
      ms: Math.round(ms * 10) / 10,
      bytes,
      role: (req.user && req.user.role) || null,
      // Set by the error handler when this request failed, so a slow or broken
      // request in the log points straight at its own stack trace.
      ref: res.locals && res.locals.errorRef ? res.locals.errorRef : null,
    };
    ring.push(rec);
    if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);

    let agg = routes.get(key);
    if (!agg) {
      agg = {
        method: req.method, route, n: 0, ms_sum: 0, ms_max: 0,
        bytes_sum: 0, bytes_max: 0, errors: 0, refused: 0, samples: [],
      };
      routes.set(key, agg);
    }
    agg.n += 1;
    agg.ms_sum += ms;
    agg.ms_max = Math.max(agg.ms_max, ms);
    agg.bytes_sum += bytes;
    agg.bytes_max = Math.max(agg.bytes_max, bytes);
    // 5xx only. A 403 to a rep who tried a manager's screen, or a 404 for a
    // practice that was deleted, is the app working correctly — counting those
    // as failures puts a warning next to a healthy endpoint and teaches
    // whoever reads this screen to ignore it. They are kept separately in case
    // a flood of them is ever the question.
    if (res.statusCode >= 500) agg.errors += 1;
    else if (res.statusCode >= 400) agg.refused += 1;
    agg.samples.push(ms);
    if (agg.samples.length > SAMPLE_MAX) agg.samples.shift();

    if (ms >= SLOW_MS) {
      console.warn(`slow: ${rec.method} ${rec.path} ${rec.status} ${Math.round(ms)}ms ${bytes}B`);
    }
  });

  next();
}

// Worst first, by total bytes moved. That ordering is the whole point: the
// endpoint shifting the most data is the one making the app feel slow, and it
// will not be the one at the top of a list sorted by time.
function rollup() {
  const rows = [...routes.values()].map((a) => {
    const sorted = [...a.samples].sort((x, y) => x - y);
    return {
      method: a.method,
      route: a.route,
      n: a.n,
      errors: a.errors,       // the app failed
      refused: a.refused,     // the app said no, correctly
      ms_avg: Math.round((a.ms_sum / a.n) * 10) / 10,
      ms_p50: Math.round(percentile(sorted, 0.5) * 10) / 10,
      ms_p95: Math.round(percentile(sorted, 0.95) * 10) / 10,
      ms_max: Math.round(a.ms_max * 10) / 10,
      bytes_avg: Math.round(a.bytes_sum / a.n),
      bytes_max: a.bytes_max,
      bytes_total: a.bytes_sum,
    };
  });
  rows.sort((x, y) => y.bytes_total - x.bytes_total);
  return rows;
}

function recent(limit = 100) {
  const n = Math.max(1, Math.min(RING_MAX, Number(limit) || 100));
  return ring.slice(-n).reverse();
}

function summary() {
  const rows = rollup();
  return {
    since: new Date(startedAt).toISOString(),
    requests: rows.reduce((t, r) => t + r.n, 0),
    errors: rows.reduce((t, r) => t + r.errors, 0),
    refused: rows.reduce((t, r) => t + r.refused, 0),
    bytes_total: rows.reduce((t, r) => t + r.bytes_total, 0),
    slow_threshold_ms: SLOW_MS,
    recent_kept: ring.length,
    routes: rows.length,
  };
}

function reset() {
  ring.length = 0;
  routes.clear();
  startedAt = Date.now();
}

module.exports = { middleware, rollup, recent, summary, reset, routeOf, RING_MAX };
