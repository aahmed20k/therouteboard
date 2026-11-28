// Domain events.
//
// A place for the app to say what just happened, so that something else can
// care about it without the app knowing anything about that something.
//
// The reason this exists: the points add-on needs to know when a visit is
// completed, a stop is skipped, a referral is logged. The alternative was
// calling into the points module from the request handlers, which would have
// meant core code importing a feature that is supposed to be deletable. This
// way core announces, listeners listen, and deleting every listener leaves
// core working exactly as before.
//
// Nothing in core requires anything from a listener's module. If the points
// folders are deleted tomorrow, these emits become announcements nobody
// subscribes to, which costs one function call and does nothing else. That is
// why this file is generic and stays in core after any such removal.
//
// Two rules for callers, both learned the hard way in other codebases:
//
//   1. Emit AFTER the transaction commits, never inside it. A listener that
//      reads the row it was told about must be able to find it, and a
//      listener that writes must not be enrolled in somebody else's
//      transaction — if it were, a slow listener would hold a lock on a core
//      table and a failing one would roll back the user's work.
//
//   2. A listener must never break the request. The user completed a visit;
//      whether a points ledger row was written is not their problem, and an
//      exception in an add-on must not turn a successful check-in into a 500.
//      emit() enforces this rather than trusting listeners to.

const { EventEmitter } = require('events');

const bus = new EventEmitter();

// Node prints a warning at eleven listeners on one event, on the theory that
// it is a leak. Several add-on rules may legitimately watch the same event.
bus.setMaxListeners(50);

/**
 * Announce that something happened.
 *
 * Every listener runs, errors and all: one bad listener does not stop the
 * next, and none of them can reach the caller. Listener exceptions are
 * logged rather than swallowed in silence, because an add-on that has
 * quietly stopped working is worse than one that is visibly broken.
 *
 * Synchronous by design. A listener that wants to do slow work returns
 * immediately and gets on with it; an async listener's rejected promise is
 * caught here too, which is the case a plain try/catch would miss.
 */
function emit(name, payload) {
  for (const fn of bus.listeners(name)) {
    try {
      const out = fn(payload);
      if (out && typeof out.then === 'function') {
        out.catch((e) => console.error(`[events] ${name} listener failed:`, e.message));
      }
    } catch (e) {
      console.error(`[events] ${name} listener failed:`, e.message);
    }
  }
}

const on = (name, fn) => bus.on(name, fn);
const off = (name, fn) => bus.off(name, fn);

// Used only by tests, to put the bus back how it was found.
const clear = (name) => (name ? bus.removeAllListeners(name) : bus.removeAllListeners());
const count = (name) => bus.listenerCount(name);

module.exports = { on, off, emit, clear, count };
