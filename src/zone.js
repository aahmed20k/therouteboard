// The time zone the working day runs in, as a name.
//
// A manager sets it under Manage; until then BUSINESS_TZ, and until that the
// US Eastern zone the sample data is in. Pure: this only holds a name, it
// never reads the clock, so modules that must stay pure (callqueue.js) can
// format a date they were handed without depending on the minute.

const DEFAULT_ZONE = 'America/New_York';
let saved = null;

function valid(z) {
  if (!z || typeof z !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: z });
    return true;
  } catch (e) {
    return false;
  }
}

/** The zone in force: the saved setting, else BUSINESS_TZ, else the default. */
function get() {
  if (saved) return saved;
  const env = process.env.BUSINESS_TZ;
  return valid(env) ? env : DEFAULT_ZONE;
}

/** Set (or with null, clear) the saved zone. An unknown name is ignored. */
function set(z) {
  saved = valid(z) ? z : null;
  return get();
}

module.exports = { get, set, valid, DEFAULT_ZONE };
