// Turning what happened into what it was worth.
//
// Each listener does the same three things: gather the facts the rule needs
// from core tables, ask the pure rule in rules.js what that earns, and hand
// the answer to the ledger. None of them throw into a request — src/events.js
// guarantees that — but they are written as if they might, because a listener
// that silently does nothing is the worst outcome here.

const db = require('../db');
const { words: W } = require('../terms');
const events = require('../events');
const { businessTz } = require('../clock');
const rules = require('./rules');
const store = require('./store');

const { dayOf } = rules;

const fence = async () => (await db.getSetting('geofence', { verified_meters: 250 }))
  .verified_meters;

// ------------------------------------------------------------- a visit ---

async function onVisit(e) {
  const tz = businessTz();
  const day = dayOf(e.ended_at || e.arrived_at || Date.now(), tz);
  const site = await db.one('SELECT tier FROM sites WHERE id = $1', [e.site_id]);

  const verdict = rules.forVisit({
    duration_seconds: e.duration_seconds,
    meters_from_site: e.meters_from_site,
    debrief: e.debrief,
    fence_meters: await fence(),
    tier: site ? site.tier : null,
  });

  for (const a of verdict.awards) {
    await store.award({
      userId: e.user_id,
      ruleKey: a.rule_key,
      sourceType: 'visit',
      sourceId: e.visit_id,
      occurredOn: day,
      note: a.note,
    });
  }
  if (!verdict.verified) return;

  // Getting past the desk. Once per practice per 30 days, because the second
  // conversation with the same coordinator is worth having and is not worth
  // paying for again.
  const met = rules.metDecisionMaker({
    met_who: e.met_who,
    contact_role: e.contact_role,
    debrief: e.debrief,
  });
  if (met.awards.length) {
    const recent = await db.one(
      `SELECT 1 FROM pts_ledger l
         JOIN visits v ON v.id = l.source_id AND l.source_type = 'visit'
        WHERE l.rule_key = 'decision_maker_met' AND v.site_id = $1
          AND l.occurred_on > $2::date - 30 AND l.points > 0
        LIMIT 1`,
      [e.site_id, day],
    );
    if (!recent) {
      await store.award({
        userId: e.user_id,
        ruleKey: 'decision_maker_met',
        sourceType: 'visit',
        sourceId: e.visit_id,
        occurredOn: day,
        note: met.awards[0].note,
      });
    }
  }

  // The caller who set this up gets paid when the rep actually turns up.
  // Both people, which is the point of the rule: a confirmed appointment that
  // nobody drove to is worth nothing, and a visit the caller teed up is worth
  // more than one found on a list.
  await creditConfirmingCaller(e, day);
}

/**
 * Did a caller confirm an appointment at this practice that this visit kept?
 *
 * Window is the same business day as the visit. A confirmation is for a
 * specific booking on a specific day; one from three weeks ago about a
 * different appointment is not what this rule means.
 */
async function creditConfirmingCaller(e, day) {
  const conf = await db.one(
    `SELECT c.id, c.user_id
       FROM calls c
       JOIN calls booking ON booking.id = c.confirms_call_id
      WHERE c.confirmation = 'confirmed'
        AND booking.site_id = $1
        AND (booking.appointment_at AT TIME ZONE $3)::date = $2::date
      ORDER BY c.called_at DESC LIMIT 1`,
    [e.site_id, day, businessTz()],
  );
  if (!conf) return;
  for (const who of new Set([conf.user_id, e.user_id])) {
    await store.award({
      userId: who,
      ruleKey: 'caller_confirmed_visit',
      sourceType: 'visit',
      sourceId: e.visit_id,
      occurredOn: day,
      note: who === conf.user_id ? 'confirmed the appointment' : 'kept the appointment',
    });
  }
}

// -------------------------------------------------------------- a route ---

async function onPlanClosed(e) {
  const day = dayOf(e.plan_date instanceof Date ? e.plan_date : `${e.plan_date}T12:00:00Z`,
    businessTz());
  const verdict = rules.forPlan({ stops: e.stops, done: e.done });
  for (const a of verdict.awards) {
    await store.award({
      userId: e.user_id,
      ruleKey: a.rule_key,
      sourceType: 'plan',
      sourceId: e.plan_id,
      occurredOn: day,
      note: a.note,
    });
  }
}

// ------------------------------------------------------------ a contact ---

async function onContact(e) {
  const verdict = rules.forContact({ filled: e.filled });
  for (const a of verdict.awards) {
    await store.award({
      userId: e.user_id,
      ruleKey: a.rule_key,
      sourceType: 'contact',
      sourceId: e.contact_id,
      occurredOn: dayOf(Date.now(), businessTz()),
      note: a.note,
    });
  }
  // A coordinator's name saved from the desk earns the same thing a visit
  // does, and only one of them: the cooldown is on the practice.
  if (rules.isDecisionMaker(e.role)) {
    const recent = await db.one(
      `SELECT 1 FROM pts_ledger l
        WHERE l.rule_key = 'decision_maker_met' AND l.points > 0
          AND l.occurred_on > CURRENT_DATE - 30
          AND ((l.source_type = 'visit'
                AND EXISTS (SELECT 1 FROM visits v WHERE v.id = l.source_id AND v.site_id = $1))
            OR (l.source_type = 'contact'
                AND EXISTS (SELECT 1 FROM site_contacts c WHERE c.id = l.source_id AND c.site_id = $1)))
        LIMIT 1`,
      [e.site_id],
    );
    if (!recent) {
      await store.award({
        userId: e.user_id,
        ruleKey: 'decision_maker_met',
        sourceType: 'contact',
        sourceId: e.contact_id,
        occurredOn: dayOf(Date.now(), businessTz()),
        note: String(e.role || '').slice(0, 80),
      });
    }
  }
}

// -------------------------------------------------------- an appointment ---

async function onAppointment(e) {
  const verdict = rules.forAppointment({
    appointment_at: e.appointment_at,
    kind: e.kind,
  });
  for (const a of verdict.awards) {
    await store.award({
      userId: e.user_id,
      ruleKey: a.rule_key,
      sourceType: 'call',
      sourceId: e.call_id,
      occurredOn: dayOf(Date.now(), businessTz()),
      note: a.note,
    });
  }
}

// ------------------------------------------------------------ a referral ---

/**
 * Who, if anybody, gets credit for a referral.
 *
 * The 60-day lookback is NOT repeated here. src/attribution.js has already
 * done it and stored the answer on the referral, and the event carries that
 * answer along. Two copies of that window would drift the first time either
 * was touched, and the window is not this feature's to own.
 *
 * What is decided here is narrower: the credit only stands if the touch was a
 * visit and that visit was verified. A phone call before a referral is a real
 * thing and is recorded as one; it is not somebody turning up at the door,
 * which is what these points are for.
 */
async function creditFor(e) {
  const touch = e.touch || await db.one(
    `SELECT attributed_kind AS kind, attributed_user_id AS user_id,
            attributed_visit_id AS visit_id, days_after
       FROM referrals WHERE id = $1`,
    [e.referral_id],
  );
  if (!touch || !touch.user_id) {
    return { why: `nothing happened at this ${W().office} inside the window` };
  }
  if (touch.kind !== 'visit' || !touch.visit_id) {
    return { why: `the last thing before it was a ${touch.kind || 'non-visit'}`, };
  }
  const v = await db.one(
    `SELECT id, user_id, site_id, meters_from_site, duration_seconds, debrief
       FROM visits WHERE id = $1 AND status = 'complete'`,
    [touch.visit_id],
  );
  if (!v) return { why: 'the visit it followed is no longer there' };

  const verdict = rules.forVisit({
    duration_seconds: v.duration_seconds,
    meters_from_site: v.meters_from_site,
    debrief: v.debrief,
    fence_meters: await fence(),
  });
  if (!verdict.verified) {
    return { why: `the visit it followed was not verified (${verdict.why.join(', ')})` };
  }
  return {
    user_id: touch.user_id,
    visit_id: v.id,
    days_after: touch.days_after ?? null,
  };
}

async function onReferral(e) {
  const day = dayOf(
    typeof e.received_date === 'string' ? `${e.received_date}T12:00:00Z` : e.received_date,
    businessTz(),
  );
  const credit = await creditFor(e);

  // Recorded either way. A referral nobody is credited with is a finding —
  // it usually means somebody is referring for reasons that have nothing to
  // do with the field programme — and "no row" cannot tell you that.
  await db.query(
    `INSERT INTO pts_referral_credit
       (referral_id, user_id, site_id, basis, visit_id, days_after, declined_why)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (referral_id) DO UPDATE
        SET user_id = EXCLUDED.user_id, site_id = EXCLUDED.site_id,
            basis = EXCLUDED.basis, visit_id = EXCLUDED.visit_id,
            days_after = EXCLUDED.days_after, declined_why = EXCLUDED.declined_why`,
    [e.referral_id, credit.user_id || null, e.site_id,
      credit.user_id ? 'visit' : null, credit.visit_id || null,
      credit.days_after ?? null, credit.why || null],
  );
  if (!credit.user_id) return;

  // Is this the first this practice has ever sent, or the first in a while?
  // Both read from core, both as at the moment the referral arrived rather
  // than now, so a replay months later gives the same answer.
  const before = await db.one(
    `SELECT count(*)::int AS n, MAX(received_date)::text AS last
       FROM referrals
      WHERE site_id = $1 AND id <> $2 AND received_date <= $3::date`,
    [e.site_id, e.referral_id, day],
  );
  const firstEver = !before || before.n === 0;
  const dormant = (!firstEver && before.last)
    ? rules.daysBetween(before.last, day) : null;

  const verdict = rules.forReferral({ first_ever: firstEver, dormant_days: dormant });
  for (const a of verdict.awards) {
    await store.award({
      userId: credit.user_id,
      ruleKey: a.rule_key,
      sourceType: 'referral',
      sourceId: e.referral_id,
      occurredOn: day,
      note: a.note,
    });
  }
}

async function onReferralUpdated(e) {
  // Moved to another practice: every point awarded off the old one was about
  // a building this referral did not come from.
  if (e.moved_from_site_id && e.moved_from_site_id !== e.site_id) {
    await store.reverse({
      sourceType: 'referral',
      sourceId: e.referral_id,
      note: `${W().referral} moved to another ${W().office}`,
    });
    await db.query('DELETE FROM pts_referral_credit WHERE referral_id = $1', [e.referral_id]);
    await onReferral(e);
    // One edge worth naming rather than engineering around: if the SAME
    // person also has a verified visit at the practice it moved to, they get
    // nothing back. The reversal leaves the original row in place, so the
    // unique index refuses a second award off the same referral, and the
    // pair nets to zero. A different person is credited normally.
    //
    // Left as it is on purpose. It is rare, it errs towards not paying, and
    // the alternative is a ledger where one referral can pay the same person
    // twice depending on the order somebody fixed a mistake in.
    return;
  }
  // A patient on service. Paid to whoever the referral was credited to, not
  // to whoever moved the status — intake pressing a button is not field work.
  if (e.status === 'started' && e.was !== 'started') {
    const credit = await db.one(
      'SELECT user_id FROM pts_referral_credit WHERE referral_id = $1', [e.referral_id],
    );
    if (credit && credit.user_id) {
      await store.award({
        userId: credit.user_id,
        ruleKey: 'referral_started',
        sourceType: 'referral',
        sourceId: e.referral_id,
        occurredOn: dayOf(Date.now(), businessTz()),
        note: null,
      });
    }
  }
}

async function onReferralDeleted(e) {
  await store.reverse({
    sourceType: 'referral',
    sourceId: e.referral_id,
    note: `${W().referral} deleted`,
  });
}

// ---------------------------------------------------------------- wiring ---

const WIRED = [
  ['visit.completed', onVisit],
  ['plan.closed', onPlanClosed],
  ['contact.saved', onContact],
  ['appointment.booked', onAppointment],
  ['referral.logged', onReferral],
  ['referral.updated', onReferralUpdated],
  ['referral.deleted', onReferralDeleted],
];

function attach() {
  for (const [name, fn] of WIRED) events.on(name, fn);
}

function detach() {
  for (const [name, fn] of WIRED) events.off(name, fn);
}

module.exports = {
  attach, detach, WIRED,
  onVisit, onPlanClosed, onContact, onAppointment,
  onReferral, onReferralUpdated, onReferralDeleted, creditFor,
};
