// Geocoding as a background job, so it can be run from the manager screen
// instead of a shell.
//
// Why a job and not a plain request: ~240 sites at one Census lookup each takes
// minutes, far past any sensible request timeout. The manager screen starts it,
// then polls for progress — and on a free host that polling is what keeps the
// instance awake while the job runs.
//
// Each site is written the moment it is placed, not in one transaction at the
// end, so a job that dies halfway keeps everything it had already found.

const db = require('./db');
const { geocodeOne } = require('./geocode');

const SLEEP_MS = 250; // be polite to a free public geocoder
// Twenty consecutive failures is the geocoder, not the addresses. Low enough
// to stop in five seconds, high enough that a run of genuinely bad addresses
// in one ZIP does not abandon the rest of the book.
const GIVE_UP_AFTER = 20;

let job = null;

function state() {
  if (!job) return { running: false, ran: false };
  return {
    running: job.running,
    ran: true,
    total: job.total,
    done: job.done,
    placed: job.placed,
    missed: job.missed,
    errors: job.errors,
    started_at: job.startedAt,
    finished_at: job.finishedAt,
    current: job.current,
    error: job.error,
    remaining_centroid: job.remainingCentroid,
    // how many were never attempted, because the geocoder stopped answering
    abandoned: job.abandoned || 0,
    misses: job.misses.slice(0, 25),
  };
}

async function countCentroid() {
  const r = await db.one(
    `SELECT count(*)::int n FROM sites WHERE active AND geo_source = 'zip_centroid'`
  );
  return r.n;
}

async function start({ all = false, limit = null, startedBy = null } = {}) {
  if (job && job.running) {
    const e = new Error('A geocoding run is already going.');
    e.status = 409;
    throw e;
  }

  const where = all
    ? `geo_source IN ('zip_centroid','geocoded')`
    : `geo_source = 'zip_centroid'`;
  const sites = await db.many(
    `SELECT id, name, addr, city, state, zip FROM sites
     WHERE active AND ${where}
     ORDER BY n_ig DESC, id ${limit ? 'LIMIT ' + Number(limit) : ''}`
  );

  job = {
    running: true,
    total: sites.length,
    done: 0,
    placed: 0,
    missed: 0,
    errors: 0,
    misses: [],
    current: null,
    error: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    startedBy,
    abandoned: 0,
    remainingCentroid: await countCentroid(),
  };

  if (!sites.length) {
    job.running = false;
    job.finishedAt = new Date().toISOString();
    return state();
  }

  // deliberately not awaited: the caller gets an immediate answer and polls
  (async () => {
    // One address failing is normal; every address failing in a row means the
    // geocoder is down, blocked, or rate-limiting us, and the next thousand
    // requests will fail the same way. A statewide import is three thousand
    // addresses at a quarter-second apart, so grinding through them all takes
    // a quarter of an hour to learn what the first twenty already said.
    let streak = 0;
    for (const s of sites) {
      if (streak >= GIVE_UP_AFTER) {
        job.abandoned = sites.length - job.done;
        job.error = `gave up after ${streak} addresses in a row failed: ${job.error}`;
        console.error(`geocoding run abandoned with ${job.abandoned} addresses left: ${job.error}`);
        break;
      }
      job.current = s.name;
      try {
        const hit = await geocodeOne(s.addr, s.city, s.state, s.zip);
        streak = 0;
        if (hit) {
          await db.query(
            `UPDATE sites SET lat = $2, lng = $3, geo_source = 'geocoded', updated_at = now()
             WHERE id = $1 AND geo_source IN ('zip_centroid','geocoded')`,
            [s.id, hit.lat, hit.lng]
          );
          job.placed++;
        } else {
          job.missed++;
          job.misses.push({ id: s.id, name: s.name, addr: s.addr, city: s.city, zip: s.zip });
        }
      } catch (e) {
        job.errors++;
        streak++;
        // a single failure should not end the run; the first one is worth seeing
        if (!job.error) job.error = e.message;
      }
      job.done++;
      if (SLEEP_MS) await new Promise((r) => setTimeout(r, SLEEP_MS));
    }
    job.current = null;
    job.running = false;
    job.finishedAt = new Date().toISOString();
    try { job.remainingCentroid = await countCentroid(); } catch (e) { /* cosmetic */ }
    console.log(
      `geocoding run finished: placed ${job.placed}, not found ${job.missed}, errors ${job.errors}`
    );
  })().catch((e) => {
    job.running = false;
    job.error = e.message;
    job.finishedAt = new Date().toISOString();
    console.error('geocoding run failed:', e.message);
  });

  return state();
}

module.exports = { start, state, countCentroid };
