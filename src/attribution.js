// What had we been doing at this practice before the referral came in?
//
// This closes the only loop in the app that was still open. Everything else
// feeds forward: the imported list says who writes prescriptions, the score ranks them, a
// caller rings, a rep visits. Nothing fed back. The ranking could not tell a
// practice that refers because somebody keeps showing up from one that was
// always going to refer, so it kept sorting on claim volume — on who writes
// the most prescriptions anywhere, rather than who writes them to you.
//
// What this does is narrow and worth stating plainly: when a referral is
// logged, it looks backwards for the last thing anybody did at that practice,
// and records it. A visit, a call, or nothing.
//
// What it does NOT do is decide what caused the referral. A referral three
// days after a visit probably followed it. One fifty days after may well have
// come anyway. Some arrive with nothing before them at all, and that is a
// finding rather than a failure — it usually means somebody is referring for
// reasons that have nothing to do with the field program, which is exactly
// the thing worth knowing before hiring another rep.
//
// One deliberate limit, and one deliberate exception to it.
//
// This records which person made the last touch, which is useful for "what
// did my visits lead to" and is dangerous as anything else. Referrals come
// from identified prescribers, and paying somebody per referral they are
// credited with is the shape the Anti-Kickback Statute is about. So: nothing
// in THIS file produces a payout figure or ranks anybody by referral count.
//
// Two places in the app do credit a named person with a referral. Both rest
// on the same ground — the execs are W-2 employees, which brings it under
// the Statute's bona fide employee exception, 42 U.S.C. § 1320a-7b(b)(3)(B),
// safe harbour at 42 C.F.R. § 1001.952(i).
//
//   The points add-on in src/points/, decided 19 November 2026. Off by
//   default, removable, and its reasoning is in src/points/REMOVAL.md.
//
//   Practice progression, decided 24 November 2026. The stages a practice
//   passes through include "first referral" and "repeat referrer", and
//   Review credits stage advances to the person the attribution below
//   named — so a count of those advances is, for two of the six, a count of
//   referrals. This paragraph used to say the core app never did that, and
//   it was true until this feature; it is corrected rather than left
//   standing, because a comment that has quietly stopped being true is
//   worse than no comment. What it is limited to is worth keeping: a count
//   on one person's own detail screen under Review, never a leaderboard
//   ranking people against each other and never a payout figure.
//
// If that employment basis ever changes, both come off before anything else
// does. The exception is about who is on the payroll, not about this code.

const db = require('./db');
const { words: W } = require('./terms');
const tzone = require('./zone');

// pg hands back a DATE column as a JS Date, and String(aDate) is
// "Wed Nov 04 2026 …" — so slicing ten characters off it gives "Wed Nov 04",
// which Postgres then refuses as a date. Format it properly instead.
function asDay(v) {
  if (!v) return null;
  if (v instanceof Date) {
    return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  }
  const s = String(v);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
}

// How far back to look. Beyond about two months, "this followed that" stops
// being a reasonable thing to say about a referral at a busy practice, and a
// window wide enough to always find something would make the figure useless by
// never finding nothing.
const WINDOW_DAYS = Number(process.env.ATTRIBUTION_WINDOW_DAYS || 60);

// A visit is a person standing in the office; a call is a voice on the phone.
// When both happened on the same day the visit is the one to record.
const RANK = { visit: 2, call: 1 };

/**
 * The last thing anybody did at this practice on or before `date`.
 *
 * Only completed visits and calls that reached a human count. A drive-by that
 * was skipped, or a voicemail nobody returned, is not something to point at
 * and say the referral followed it.
 *
 * @param {number} siteId
 * @param {string} date    YYYY-MM-DD, the day the referral was received
 * @param {object} [client] an open transaction, if there is one
 * @returns {Promise<null|{kind,visit_id,call_id,user_id,at,days_after}>}
 */
async function lastTouch(siteId, date, client) {
  const q = client ? client.query.bind(client) : db.query.bind(db);
  const day = asDay(date);
  if (!siteId || !day) return null;

  // The business day, not the UTC day.
  //
  // A visit at half past seven on a Tuesday evening in Ohio is already
  // Wednesday in UTC, so dating the touch by its UTC day and comparing it
  // against a received_date typed in Ohio made every evening's work land a
  // day late. The error only appears after 7pm local, which is exactly how it
  // survived being written: it is correct all morning.
  const zone = tzone.get();
  const { rows } = await q(
    `WITH window_start AS (SELECT $2::date - $3::int AS d)
     SELECT 'visit' AS kind, v.id AS visit_id, NULL::int AS call_id,
            v.user_id, v.checked_in_at AS at,
            to_char(v.checked_in_at AT TIME ZONE $4, 'YYYY-MM-DD') AS local_day
       FROM visits v, window_start w
      WHERE v.site_id = $1
        AND v.checked_in_at IS NOT NULL
        -- A finished encounter, not one still open or abandoned halfway. A
        -- rep who tapped "I'm here" and drove off is not something to point
        -- at and say the referral followed it.
        AND v.status = 'complete'
        AND v.checked_in_at::date <= $2::date
        AND v.checked_in_at::date >= w.d
     UNION ALL
     SELECT 'call', NULL, c.id, c.user_id, c.called_at,
            to_char(c.called_at AT TIME ZONE $4, 'YYYY-MM-DD')
       FROM calls c, window_start w
      WHERE c.site_id = $1
        -- Somebody at the practice knew we rang. Being blocked at reception
        -- counts: a receptionist who took a message is a human contact, and
        -- it is the same set of outcomes the app treats as confirming
        -- everywhere else. A voicemail or a ring-out is not a touch anybody
        -- can say a referral followed.
        AND c.outcome IN ('reached', 'gatekeeper')
        AND c.called_at::date <= $2::date
        AND c.called_at::date >= w.d
     ORDER BY at DESC
     LIMIT 10`,
    [siteId, day, WINDOW_DAYS, zone]
  );
  if (!rows.length) return null;

  // Newest wins; a visit beats a call made the same day. Compared on the
  // business day, so "the same day" means the same working day in Ohio.
  const best = rows.reduce((a, b) => {
    if (a.local_day !== b.local_day) return a.local_day > b.local_day ? a : b;
    return (RANK[a.kind] || 0) >= (RANK[b.kind] || 0) ? a : b;
  });

  const received = new Date(`${day}T12:00:00Z`);
  const days = Math.max(0, Math.round(
    (received - new Date(`${best.local_day}T12:00:00Z`)) / 86400000
  ));

  return {
    kind: best.kind,
    visit_id: best.visit_id || null,
    call_id: best.call_id || null,
    user_id: best.user_id || null,
    at: best.at,
    days_after: days,
  };
}

/**
 * Work out and store the attribution for one referral. Never throws into the
 * caller: a referral that was logged is logged, and failing to work out what
 * preceded it must not lose the referral itself.
 */
async function attach(referralId, siteId, date, client) {
  try {
    const t = await lastTouch(siteId, date, client);
    const q = client ? client.query.bind(client) : db.query.bind(db);
    await q(
      `UPDATE referrals
          SET attributed_kind = $2, attributed_visit_id = $3, attributed_call_id = $4,
              attributed_user_id = $5, attributed_at = $6, days_after = $7,
              attributed_checked_at = now()
        WHERE id = $1`,
      [referralId, t ? t.kind : null, t ? t.visit_id : null, t ? t.call_id : null,
        t ? t.user_id : null, t ? t.at : null, t ? t.days_after : null]
    );
    return t;
  } catch (e) {
    console.error(`${W().referral} ${referralId} not attributed: ${e.message}`);
    return null;
  }
}

/**
 * Fill in anything that was never looked at — referrals logged before this
 * existed, or ones whose lookup failed. Runs at boot and is cheap after the
 * first pass because of the attributed_checked_at column.
 */
async function backfill(limit = 500) {
  try {
    const todo = await db.many(
      `SELECT id, site_id, received_date FROM referrals
        WHERE attributed_checked_at IS NULL AND site_id IS NOT NULL
        ORDER BY received_date DESC LIMIT $1`,
      [Math.max(1, Math.min(5000, Number(limit) || 500))]
    );
    let found = 0;
    for (const r of todo) {
      // eslint-disable-next-line no-await-in-loop
      const t = await attach(r.id, r.site_id, r.received_date);
      if (t) found += 1;
    }
    if (todo.length) {
      console.log(`${W().referrals}: looked back at ${todo.length}, found a visit or call before ${found}`);
    }
    return { checked: todo.length, found };
  } catch (e) {
    console.error(`${W().referral} backfill failed: ${e.message}`);
    return { checked: 0, found: 0 };
  }
}

// --- what it adds up to -----------------------------------------------------

/**
 * The picture a manager needs: did the field program precede the referrals,
 * and by how long. Deliberately counts rather than ranks — see the note at the
 * top of this file.
 */
async function summary({ days = 90 } = {}) {
  const n = Math.max(7, Math.min(730, Number(days) || 90));
  const totals = await db.one(
    `SELECT count(*)::int AS referrals,
            count(*) FILTER (WHERE attributed_kind IS NOT NULL)::int AS after_a_touch,
            count(*) FILTER (WHERE attributed_kind = 'visit')::int    AS after_a_visit,
            count(*) FILTER (WHERE attributed_kind = 'call')::int     AS after_a_call,
            count(*) FILTER (WHERE attributed_checked_at IS NOT NULL
                             AND attributed_kind IS NULL)::int        AS out_of_the_blue,
            count(*) FILTER (WHERE attributed_checked_at IS NULL)::int AS not_looked_at,
            count(DISTINCT site_id)::int                              AS practices,
            round(avg(days_after) FILTER (WHERE days_after IS NOT NULL))::int AS avg_days
       FROM referrals
      WHERE received_date >= current_date - $1::int`,
    [n]
  );

  // How quickly they land after a touch. The shape of this is the useful part:
  // a cluster inside a fortnight says the visits are doing something.
  const timing = await db.many(
    `SELECT CASE WHEN days_after <= 7 THEN 'within a week'
                 WHEN days_after <= 14 THEN '1-2 weeks'
                 WHEN days_after <= 30 THEN '2-4 weeks'
                 ELSE 'over a month' END AS bucket,
            count(*)::int AS n
       FROM referrals
      WHERE received_date >= current_date - $1::int AND days_after IS NOT NULL
      GROUP BY 1`,
    [n]
  );
  const order = ['within a week', '1-2 weeks', '2-4 weeks', 'over a month'];
  const buckets = order
    .map((b) => ({ bucket: b, n: (timing.find((t) => t.bucket === b) || {}).n || 0 }))
    .filter((b) => b.n > 0);

  const byTherapy = await db.many(
    `SELECT COALESCE(NULLIF(therapy, ''), 'not recorded') AS therapy, count(*)::int AS n
       FROM referrals WHERE received_date >= current_date - $1::int
      GROUP BY 1 ORDER BY n DESC LIMIT 8`,
    [n]
  );

  // Practices that referred, with what preceded it. Not a league table of
  // people: a list of places, which is what decides where to go next.
  const sites = await db.many(
    `SELECT s.id, s.name, s.city, count(*)::int AS referrals,
            max(r.received_date) AS last_referral,
            count(*) FILTER (WHERE r.attributed_kind IS NOT NULL)::int AS after_a_touch
       FROM referrals r JOIN sites s ON s.id = r.site_id
      WHERE r.received_date >= current_date - $1::int
      GROUP BY s.id, s.name, s.city
      ORDER BY referrals DESC, last_referral DESC LIMIT 15`,
    [n]
  );

  return { days: n, window_days: WINDOW_DAYS, ...totals, buckets, by_therapy: byTherapy, sites };
}

/**
 * What one person's own visits and calls were followed by. For the rep's own
 * screen — the single most motivating thing the app can show somebody who
 * spends their day driving — and read only by that person or a manager.
 */
async function forUser(userId, { days = 90 } = {}) {
  const n = Math.max(7, Math.min(730, Number(days) || 90));
  const rows = await db.many(
    `SELECT r.id, r.received_date, r.therapy, r.days_after, r.attributed_kind,
            s.id AS site_id, s.name AS site_name, s.city
       FROM referrals r LEFT JOIN sites s ON s.id = r.site_id
      WHERE r.attributed_user_id = $1 AND r.received_date >= current_date - $2::int
      ORDER BY r.received_date DESC LIMIT 25`,
    [userId, n]
  );
  const totals = await db.one(
    `SELECT count(*)::int AS referrals, count(DISTINCT site_id)::int AS practices
       FROM referrals
      WHERE attributed_user_id = $1 AND received_date >= current_date - $2::int`,
    [userId, n]
  );
  return { days: n, ...(totals || { referrals: 0, practices: 0 }), items: rows };
}

module.exports = { lastTouch, attach, backfill, summary, forUser, WINDOW_DAYS };
