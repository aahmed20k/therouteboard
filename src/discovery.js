// When the phone has had its fair go.
//
// The rule itself is in src/callqueue.js, where it can be tested without a
// database. This is the part that has to touch one: reading the recent
// outcomes at a practice, raising the flag, and lifting it.
//
// One thing here is worth more than the rest of it put together. The streak is
// only counted over calls made *after* the flag was last cleared. Without
// that, a manager clearing the flag would achieve nothing: the three old
// unanswered calls would still be the three most recent, so the next voicemail
// would re-flag the practice within the hour and the manager would conclude
// the button is broken. Clearing forgives the history, which is what clearing
// means.

const cq = require('./callqueue');

/**
 * Call outcomes at one practice, newest first, ignoring anything from before
 * the flag was last cleared.
 *
 * @param client an open transaction — this is read as part of logging a call
 */
async function outcomesSinceClear(client, siteId, limit) {
  const n = Math.max(1, Math.min(50, Number(limit) || cq.DEFAULTS.no_answer_limit));
  const { rows } = await client.query(
    `SELECT c.outcome
       FROM calls c
       JOIN sites s ON s.id = c.site_id
      WHERE s.id = $1
        AND (s.discovery_cleared_at IS NULL OR c.called_at > s.discovery_cleared_at)
      ORDER BY c.called_at DESC
      LIMIT $2`,
    [siteId, n]
  );
  return rows.map((r) => r.outcome);
}

/**
 * Raise the flag, unless it is already up.
 *
 * Returns true only when this call is the one that raised it, so the caller
 * knows whether to tell anybody. Re-flagging an already-flagged practice would
 * send a manager the same notice twice and reset a timestamp that means "when
 * did we stop calling this".
 */
async function flag(client, siteId, tries) {
  const { rowCount } = await client.query(
    `UPDATE sites
        SET discovery_flagged_at = now(), discovery_flag_tries = $2,
            discovery_cleared_at = NULL, discovery_cleared_by = NULL,
            updated_at = now()
      WHERE id = $1 AND discovery_flagged_at IS NULL`,
    [siteId, tries]
  );
  return rowCount > 0;
}

/**
 * Take the flag back down without forgiving anything.
 *
 * For an undone call: the flag was raised by a call that is now gone, so it
 * has to go too, but the unanswered calls before it are real and still count.
 * Stamping cleared_at here would forgive those, which is a decision nobody
 * made — undoing a mis-tap is not a manager saying keep dialing.
 */
async function unflag(client, siteId) {
  const { rowCount } = await client.query(
    `UPDATE sites
        SET discovery_flagged_at = NULL, discovery_flag_tries = NULL, updated_at = now()
      WHERE id = $1 AND discovery_flagged_at IS NOT NULL`,
    [siteId]
  );
  return rowCount > 0;
}

/**
 * Lift it — by a manager saying keep dialing, or by a rep having actually
 * gone there.
 *
 * Stamping cleared_at is not bookkeeping: it is what resets the count. Returns
 * true when a flag was actually lifted, so a visit to a practice nobody was
 * worried about does no writing at all.
 */
async function clear(client, siteId, userId) {
  const { rowCount } = await client.query(
    `UPDATE sites
        SET discovery_flagged_at = NULL, discovery_flag_tries = NULL,
            discovery_cleared_at = now(), discovery_cleared_by = $2,
            updated_at = now()
      WHERE id = $1 AND discovery_flagged_at IS NOT NULL`,
    [siteId, userId || null]
  );
  return rowCount > 0;
}

/**
 * Work out whether this call was the third strike, and flag it if so.
 *
 * Called inside the same transaction as the call it is judging, so a caller
 * who logs the third voicemail and loses their connection does not end up with
 * a logged call and no flag.
 *
 * @returns {Promise<{streak:number, flagged:boolean}>}
 */
async function afterCall(client, siteId, limit) {
  const n = Math.max(1, Number(limit) || cq.DEFAULTS.no_answer_limit);
  const outcomes = await outcomesSinceClear(client, siteId, n);
  const streak = cq.noAnswerStreak(outcomes);
  const flagged = streak >= n ? await flag(client, siteId, streak) : false;
  return { streak, flagged };
}

module.exports = { outcomesSinceClear, flag, unflag, clear, afterCall };
