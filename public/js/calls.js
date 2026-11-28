// The caller's screen.
//
// This is a dialer, not a list. Someone working the phones makes forty calls
// in a morning and most of them reach nobody, so the common outcomes cost one
// tap and move straight to the next practice. Only a call that actually
// reached a human opens a form — and then it asks for the things still unknown
// about that practice and nothing else.
//
// One tap is also how you log the wrong thing, so every one-tap outcome can be
// taken back from the toast for fifteen minutes.

let QUEUE = [], POS = 0, CFG = {}, READONLY = false, VIEW = 'queue';
// Which list is on screen now, so a background refresh can tell itself apart
// from somebody switching views — see refresh().
let LAST_VIEW = null;
let SHOWN = 10, LAST = null, BUSY = false;
const SKIPPED = new Set();      // this session only; nothing is written
let DONE = 0, REACHED = 0, START_COUNT = 0;
// Whether the queue on screen is a list this person was given, and how many
// practices were on it before the queue's own rules thinned it.
let OWN_LIST = false, ASSIGNED = null;
// Practices held out of the queue until a call-back hour comes round, and
// when the first of them is due back.
let WAITING = 0, WAITING_AT = null;

const DAYS = [['mon', 'Mon'], ['tue', 'Tue'], ['wed', 'Wed'], ['thu', 'Thu'],
  ['fri', 'Fri'], ['sat', 'Sat'], ['sun', 'Sun']];

const OUTCOME_LABEL = {
  reached: 'Reached someone who could answer',
  gatekeeper: 'Spoke to reception, got nowhere',
  voicemail: 'Left a voicemail',
  no_answer: 'No answer',
  callback: 'They asked me to call back',
  wrong_number: 'Wrong or dead number',
  wrong_address: 'We have the wrong address',
  refused: 'Asked not to be called again',
};
const OUTCOME_SHORT = {
  reached: 'Reached', gatekeeper: 'Blocked', voicemail: 'Voicemail',
  no_answer: 'No answer', callback: 'Call back', wrong_number: 'Wrong number',
  wrong_address: 'Wrong address', refused: 'Do not call',
};

// When a practice says to try again. These four cover nearly everything a
// caller is told; anything else is typed into the two boxes underneath.
//
// LUNCH_BACK is when a practice that is at lunch is worth trying again. One
// o'clock is too early — the person who answers the phone is usually the last
// one back — and two is late enough to lose the afternoon on a practice that
// has been open an hour.
const LUNCH_BACK = '13:30';
const MORNING_AT = '09:30';

const CALLBACK_PRESETS = [
  { key: 'hour',    label: 'In an hour' },
  { key: 'lunch',   label: 'After lunch' },
  { key: 'tomorrow', label: 'Tomorrow morning' },
  { key: 'week',    label: 'Next week' },
];

/**
 * "13:30" — the next quarter-hour at least `mins` from now on the pharmacy's
 * clock, not the browser's. timeBiz is the server's hour, so a caller working
 * from a laptop in another timezone still books a real one.
 */
function clockIn(mins) {
  const [h, m] = timeBiz().split(':').map(Number);
  const total = h * 60 + m + mins;
  const rounded = Math.ceil(total / 15) * 15;
  const wrapped = ((rounded % 1440) + 1440) % 1440;
  return `${String(Math.floor(wrapped / 60)).padStart(2, '0')}:${String(wrapped % 60).padStart(2, '0')}`;
}

/**
 * How many days past midnight `mins` from now lands.
 *
 * clockIn wraps the clock and says nothing about it, so "in an hour" at
 * half eleven at night came back as 00:30 — paired with today's date, half
 * past midnight this morning, eleven hours in the past. The server refused
 * it, correctly, and the caller got an error with no way to tell what was
 * wrong with "call back in an hour".
 *
 * Out of hours is not a hypothetical here: the day-before run and anyone
 * catching up in the evening both reach this.
 */
function dayRollIn(mins) {
  const [h, m] = timeBiz().split(':').map(Number);
  return Math.floor((Math.ceil((h * 60 + m + mins) / 15) * 15) / 1440);
}

/** YYYY-MM-DD, `days` from the business today. */
function dayFromToday(days) {
  const [y, m, d] = todayBiz().split('-').map(Number);
  const t = new Date(y, m - 1, d + days);
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
}

/**
 * A preset as the date and time it means.
 *
 * "After lunch" is 1:30pm today — unless it is already 1:30, in which case
 * the practice is at lunch unusually late and an hour from now is the honest
 * answer. Returning a time that has already passed would be refused by the
 * server, and rightly: it would put the practice straight back at the top of
 * the queue, which is what this whole field exists to prevent.
 */
function presetWhen(key) {
  // An hour from now, on whichever day that turns out to be.
  const inAnHour = () => ({ on: dayFromToday(dayRollIn(60)), at: clockIn(60) });
  if (key === 'hour') return inAnHour();
  if (key === 'lunch') {
    // Ten minutes of headroom: at 1:25 "after lunch" should still mean 1:30,
    // but at 1:29 booking it for 1:30 is not a call back, it is a redial.
    // After 1:30 — and that includes the whole evening — an hour from now is
    // the honest answer, and it may be tomorrow.
    return clockIn(10) <= LUNCH_BACK && dayRollIn(10) === 0
      ? { on: todayBiz(), at: LUNCH_BACK }
      : inAnHour();
  }
  if (key === 'tomorrow') return { on: dayFromToday(1), at: MORNING_AT };
  if (key === 'week') return { on: dayFromToday(7), at: MORNING_AT };
  return null;
}

// What the manager sees on their map and route builder afterwards. "Not yet"
// is the default: a call that settled nothing should not pretend otherwise.
const LEAD_PICK = [
  ['none', 'Not yet', 'lp-none'],
  ['maybe', 'Maybe', 'lp-maybe'],
  ['lead', 'Yes — send a rep', 'lp-lead'],
  ['dead', "Don't send anyone", 'lp-dead'],
];
const LEAD_LABEL = {
  none: '', maybe: 'Warm', lead: 'Worth a visit', dead: 'Do not route',
};

const POLICY_LABEL = {
  unknown: "Don't know yet",
  walk_in: 'Walk-ins are fine',
  appointment: 'Appointment only',
  no_reps: 'Does not see reps at all',
};

// Short, scannable names for what a call still has to establish.
const NEED_CHIP = {
  name: 'the name on the door', contact: `who handles ${T.referrals}`,
  policy: 'do they see reps', window: 'best time to call in',
  days: `which days the ${T.contact} is in`, phone: 'a working number',
};

const BUCKET = {
  0: 'Assigned to you',
  1: 'Promised a call back',
  2: 'A rep is going there soon',
  3: 'Never called',
  4: 'Confirmed a long time ago',
  5: 'One or two gaps',
};

const telHref = (p) => 'tel:' + String(p || '').replace(/[^\d+]/g, '');
const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------- loading ---

// What this caller has done today, from the server rather than from this page.
//
// DONE and REACHED used to start at zero on every page load and count only
// what happened in that tab. A caller who made ten calls, reloaded, and looked
// up saw "0 called, 0 reached" — which is the one thing on the screen they
// check, and it was lying. The server already counts both (mine_today,
// mine_reached_today), so ask it.
async function loadToday() {
  if (READONLY) return;
  try {
    const s = await api.get('/api/calls/stats');
    DONE = Number(s.mine_today || 0);
    REACHED = Number(s.mine_reached_today || 0);
  } catch (e) { /* the counters are not worth failing the queue over */ }
}

async function loadQueue() {
  const p = new URLSearchParams({ limit: '500' });
  const zone = $('fZone').value, need = $('fNeed').value;
  if (zone) p.set('zone', zone);
  if (need) p.set('need', need);
  const [r] = await Promise.all([api.get('/api/calls/queue?' + p.toString()), loadToday()]);
  CFG = r.config || {};
  // Whether this is a list somebody was given, and how big it was before the
  // queue's own rules thinned it. "Nothing has been assigned to you" and
  // "you have worked through everything you were given" are different
  // sentences, and the second one is the good news.
  OWN_LIST = !!r.own_list;
  ASSIGNED = r.assigned;
  WAITING = Number(r.waiting || 0);
  WAITING_AT = r.waiting_until_time || null;
  paintDueBar(r.callbacks || []);

  // Which practice is on the card right now. The position in the list is not
  // the same thing, and this runs every five seconds in the background.
  //
  // The queue used to be replaced wholesale and the position kept, which
  // meant the practice under the caller's cursor was whatever the server
  // happened to put at that index this time. Picking a practice from the list
  // held for a few seconds and then the card quietly changed to a different
  // one — worse than not working, because the caller has already dialled.
  const onCard = current() && current().site_id;
  QUEUE = r.items.filter((i) => !SKIPPED.has(i.site_id));
  if (!START_COUNT) START_COUNT = QUEUE.length;
  if (onCard != null) {
    const still = QUEUE.findIndex((i) => i.site_id === onCard);
    // Gone from the queue entirely — rung by somebody else, or it dropped out
    // of the rules — so the position is all there is to fall back on.
    POS = still >= 0 ? still : Math.min(POS, Math.max(0, QUEUE.length - 1));
  }
  if (POS >= QUEUE.length) POS = 0;

  const s = r.skipped || {};
  // Those counts are about the whole territory, which is not what this
  // person is being shown. With nothing assigned they describe a list that
  // is not on screen, which reads as an explanation for an empty queue and
  // is not one.
  $('foot').hidden = OWN_LIST && !ASSIGNED;
  setText($('foot'), `Not in the list: ${s.nothing_to_ask || 0} already confirmed and current, ` +
    `${s.cooling || 0} called in the last ${CFG.cooldown_days || 3} days, ` +
    `${s.no_reps || 0} that don't see reps, ${s.do_not_call || 0} that asked not to be called, ` +
    `${s.no_phone || 0} with no usable number` +
    (s.needs_visit ? `, ${s.needs_visit} waiting on a visit — nobody there answers the phone` : '') +
    // Held rather than dropped, and they come back on their own. Said here as
    // well as on the empty screen, because a caller with work still in front
    // of them should know three more are due later rather than finding them.
    (WAITING ? `, ${WAITING} waiting until ${WAITING_AT || 'later today'}.` : '.'));
  paintShift();
  renderDialer();
  renderQueue();
}

// The same strip the rep gets above their route, for the same reason: it is
// the one place to look to know where the day stands.
//
// No progress bar. Against a territory of a few hundred it moves half a
// percent a call and reads as decoration.
function paintShift() {
  if (READONLY) return;
  $('dayHead').hidden = false;
  $('daySub').hidden = false;
  setText($('daySub'), [
    $('fZone').value || 'All zones',
    $('fNeed').value ? 'filtered' : null,
    SKIPPED.size ? `${SKIPPED.size} skipped this session` : null,
  ].filter(Boolean).join(' · '));
  $('shift').hidden = false;
  // One line, not three stacked tiles. These are a glance — "am I getting
  // anywhere" — and the card they used to sit in was 120px of a 664px screen,
  // spent on three numbers that fit in a sentence.
  setHTML($('shift'), `<p class="shiftline">
    <b id="sDone">${DONE}</b> called ·
    <b id="sReached">${REACHED}</b> reached ·
    <b id="sLeft">${QUEUE.length}</b> left</p>`);
}

// ----------------------------------------------------------- the one card ---

// The practice on screen: normally whatever the queue has reached, but a
// returned call jumps the line. Somebody is waiting on the phone, and
// whatever the queue thought was next can wait a minute.
let JUMPED = null;
const current = () => JUMPED || QUEUE[POS] || null;

// How long the caller has had this practice in front of them.
//
// A rep's encounter is bracketed by two taps, so the manager's day replay has
// a real "twelve minutes inside". A call was one tap and nothing else, so the
// caller's half of that was a column in the database nothing ever filled —
// and "time on the phone" could only ever be blank. The two taps a caller
// already makes are the practice coming up on screen and the outcome going
// down, so that is the bracket.
//
// Keyed on which practice is showing, not on the render: the screen redraws
// itself every five seconds and a timer restarted by the redraw would read
// nought every time.
let ON_SITE = null, ON_SINCE = 0;

// Above this, it was not a call. A caller who leaves the tab open over lunch
// comes back to a practice that has been on screen for fifty minutes, and
// filing that as a fifty-minute phone call is worse than filing nothing: the
// number goes on a manager's screen as fact. Past the cutoff the length is
// left unrecorded, which the replay says out loud.
const CALL_MAX_MIN = 20;

/** Minutes on this call, or null when the figure cannot be trusted. */
function callMinutes() {
  if (!ON_SINCE) return null;
  const mins = (Date.now() - ON_SINCE) / 60000;
  if (mins > CALL_MAX_MIN) return null;
  // A twenty-second "no answer" is a real call and rounds to nought, which is
  // the truth and still counts as one call in the day's tally.
  return Math.max(0, Math.round(mins));
}

function noteOnScreen(siteId) {
  if (siteId === ON_SITE) return;
  ON_SITE = siteId;
  ON_SINCE = siteId == null ? 0 : Date.now();
}

function renderDialer() {
  const el = $('dialer');
  if (READONLY || VIEW !== 'queue') { el.hidden = true; return; }
  const i = current();
  el.hidden = false;

  if (!i) {
    noteOnScreen(null);
    // Three different empty screens, because they mean three different things
    // to the person reading them and only one of them is a problem.
    const nothingAssigned = OWN_LIST && !ASSIGNED;
    // A fourth state, and the one that would otherwise be alarming: the list
    // is not finished, it is waiting for an hour to come round. A queue that
    // empties at noon and fills itself at half past one looks exactly like
    // the app losing somebody's list.
    const held = WAITING > 0 && !nothingAssigned;
    setHTML(el, `<div class="dial-done">
      <h2>${nothingAssigned ? `No ${T.offices} assigned to you yet.`
    : held ? `${WAITING} waiting on a call-back time.`
      : 'Nothing left to call.'}</h2>
      <p class="sub">${nothingAssigned
    ? 'A manager gives you a list to work from Assign. When one arrives it shows up here.'
    : held
      ? `The first comes back at ${esc(WAITING_AT || 'the time you set')}. ${
        DONE ? `${DONE} call${DONE === 1 ? '' : 's'} logged so far.`
          : 'Nothing else is due in the meantime.'}`
      : DONE
        ? `${DONE} call${DONE === 1 ? '' : 's'} logged, ${REACHED} of them reached someone.`
        : OWN_LIST
          ? 'Everything on your list is confirmed and current, or the filters are too tight.'
          : 'Either everything is confirmed and current, or the filters are too tight.'}</p>
      <button class="btn ghost" id="dReload">Check again</button></div>`);
    $('dReload').onclick = () => { SKIPPED.clear(); POS = 0; loadQueue(); };
    return;
  }

  noteOnScreen(i.site_id);

  // Which practice this card is for. Eight practices in the real book share
  // the name "EXAMPLE HEALTH SYSTEM H LLC" at eight addresses, so the name alone does not
  // say which one is on screen.
  el.dataset.site = i.site_id;
  // The order is the order of the call: who you are ringing, the number, what
  // you have to come away with, then how it went. Everything that is context
  // rather than instruction — the chips, the reason, the script — sits under
  // the outcome buttons, where it is available but not in the way.
  setHTML(el, `
    <div class="eyebrow">Now calling</div>
    <h3>${esc(tidyName(i.name))}</h3>
    <p class="meta">${esc(i.addr || '')}${i.city ? ', ' + esc(i.city) : ''} ${esc(i.zip || '')}</p>

    ${i.phone
    ? `<a class="dial" href="${telHref(i.phone)}">${esc(fmtPhone(i.phone))}</a>`
    : '<div class="dial none">No number on file</div>'}

    ${asksRow(i)}
    ${routerLine(i)}
    ${visitLine(i)}

    <button class="btn blue" style="margin-top:14px;width:100%"
      data-out="reached">Reached someone<kbd>1</kbd></button>
    <div class="outcomes">
      <button class="oc" data-out="voicemail">Voicemail<kbd>2</kbd></button>
      <button class="oc" data-out="no_answer">No answer<kbd>3</kbd></button>
      <button class="oc" data-out="gatekeeper">Blocked<kbd>4</kbd></button>
    </div>
    <!-- The commonest thing a daytime caller hears, and until now it had no
         answer. Recording it as a call back with today's date put the
         practice straight back at the top of the queue, to be rung into the
         same lunch break; recording tomorrow lost the afternoon. One tap
         books it for after lunch and holds the practice until then.
         Full width rather than a quarter of a row: at 390px "Closed for
         lunch" wraps onto two lines in a third of a row and reads as an
         afterthought, which it is not. -->
    <button class="oc wide" data-lunch="1">Closed for lunch<kbd>6</kbd></button>
    <div class="dial-more">
      <button class="link" data-out="callback">Call back later<kbd>5</kbd></button>
      <button class="link" data-out="wrong_number">Wrong number</button>
      <!-- The other half of a bad record, and the expensive half: a wrong
           number costs a redial, a wrong address costs a rep an afternoon
           driving to an empty suite. Logging it takes the practice off every
           route until somebody who can edit an address fixes it. -->
      <button class="link" data-out="wrong_address">Wrong address</button>
      <button class="link" data-out="refused">Asked not to be called</button>
      <button class="link" id="dSkip">Skip for now<kbd>s</kbd></button>
    </div>

    ${knownBox(i)}
    ${scriptBox(i)}
    <div class="tags">${chipsFor(i)}</div>
    ${i.route_in_days == null ? `<div class="opp">◆ ${esc(i.reason)}</div>` : ''}

    <div id="detail" hidden></div>`);

  $('dSkip').onclick = skip;
}

// What this call has to come away with, as chips.
//
// It was a sentence — "Ask on this call: the name on the door · who handles
// referrals · do they see reps." — which is three facts hidden inside prose,
// read while a phone is ringing. Chips are countable at a glance, and the
// count is the thing: two gaps is a short call, five is a conversation.
function asksRow(i) {
  const asks = (i.need || []).map((n) => NEED_CHIP[n]).filter(Boolean);
  if (!asks.length) {
    return '<div class="asks"><span class="chip done">Nothing outstanding — confirm it still holds</span></div>';
  }
  return `<div class="asks" id="asks"><span class="eyebrow">Still to find out</span>
    ${asks.map((a) => `<span class="chip open">${esc(a)}</span>`).join('')}</div>`;
}

// A practice too big to ring your way into.
//
// Thirteen of the 239 practices hold 187 of the 558 prescribers. Nobody
// reaches twenty-nine hospital physicians by ringing the switchboard
// twenty-nine times and asking for each of them: the job at those places is
// to find the one person infusion referrals go through for the whole
// building, and then everything else follows from that one name.
//
// So the card says which job this call is. Above the threshold and nobody
// found yet, it says go and find them. Once somebody has, it says who — and
// that is the name to ask for, not whoever was written down last.
const ROUTER_MIN = 8;

function routerLine(i) {
  const n = Number(i.n_providers || 0);
  if (i.router_name) {
    return `<p class="rline found">Everything here goes through
      <strong>${esc(i.router_name)}</strong>${
  i.router_role ? `, ${esc(i.router_role)}` : ''} — ask for them by name.</p>`;
  }
  if (n < ROUTER_MIN) return '';
  return `<p class="rline hunt"><strong>${countOf(n, 'contact')} here.</strong>
    You will not get them one at a time — find whoever routes
    ${T.referrals} for the building, and tick <em>everything goes through them</em>
    on the form.</p>`;
}

// A rep is going there. One amber line, not a chip saying "rep there today"
// next to a reason line saying "On a route today and we still have gaps" —
// which is the same fact told twice, in two colours, in the same card.
function visitLine(i) {
  if (i.route_in_days == null) return '';
  const when = i.route_in_days === 0 ? 'today'
    : i.route_in_days === 1 ? 'tomorrow'
      : `in ${i.route_in_days} days`;
  return `<p class="note" style="margin:12px 0 0">A rep visits ${when} — get the gaps filled
    before they walk in.</p>`;
}

// The same chip vocabulary the rep reads on a stop card, so a practice looks
// like the same practice on both screens.
function chipsFor(i) {
  const c = [`<span class="chip ${i.tier.toLowerCase()}">Tier ${i.tier}</span>`,
    `<span class="chip">${i.n_providers} ${T.contact}${i.n_providers === 1 ? '' : 's'}</span>`];
  if (i.lead_therapy) c.push(`<span class="chip open">${esc(therapyLabel(i.lead_therapy.code))}</span>`);
  c.push(`<span class="chip">${esc(i.zone || 'Unzoned')}</span>`);
  if (i.visit_policy === 'appointment') c.push('<span class="chip warn">appointment only</span>');
  // A caller's queue is the list they were handed, so "assigned to you" on
  // every card says nothing. It is worth a chip only when a manager singled
  // this practice out — a note, a due date, or an override of a rule that
  // would otherwise have kept it off the list — or when somebody else is
  // looking at whose queue this is.
  if (OWN_LIST ? i.singled_out : i.assigned) {
    c.push(`<span class="chip assigned">${OWN_LIST ? 'from your manager' : 'assigned to them'}</span>`);
  }
  if (i.lead && i.lead !== 'none') {
    c.push(`<span class="chip lead-${i.lead}">${esc(LEAD_LABEL[i.lead])}</span>`);
  }
  if (i.callback_on) {
    c.push(`<span class="chip over">call back due${
      i.callback_time ? ' from ' + esc(i.callback_time) : ''}</span>`);
  }
  return c.join('');
}
// The rep-is-coming chips used to live here too. They say exactly what the
// amber line above the outcome buttons says, so they went; see visitLine.

// What this call is for, in the box the rep sees the answers in. Deliberately
// the same component: one side asks the question, the other side reads it back.
// What is already known. The questions moved out of here and became the chips
// above the outcome buttons (see asksRow), so this box does one job now: read
// back what a previous call established, and say how old it is.
function knownBox(i) {
  const known = [];
  if (i.referral_contact) known.push(`Ask for ${i.referral_contact}`);
  if (i.best_window) known.push(i.best_window);
  if (i.visit_policy && i.visit_policy !== 'unknown') known.push(POLICY_LABEL[i.visit_policy]);
  const gaps = (i.need || []).length;

  if (!known.length) {
    return `<div class="intel none"><b>Nothing confirmed by phone yet</b>
      <span>Whatever this call establishes is the first thing anyone knows about them.</span></div>`;
  }
  return `<div class="intel ${gaps ? 'stale' : 'fresh'}"><b>${esc(known.join(' · '))}</b>
    <span>Confirmed ${i.intel_age_days == null ? 'at some point' : plural(i.intel_age_days, 'day')} ago${
  gaps ? '' : ' — check it still holds'}.</span></div>`;
}

// ------------------------------------------------------ what to say ---------
//
// The talk track on a rep's phone, for the handset. It is above the dial
// button rather than below the form, because it is read before the call and
// the form is filled after it.
//
// Only the lines that apply: the opener, then the wording for whichever of the
// six questions this practice still owes an answer on, then the closing line
// for what we already know about their door policy. A caller reading past four
// questions they answered last month to reach the one they did not is a caller
// who stops reading.
//
// Collapsed once they know it. The state is remembered per browser, so an
// experienced caller is not opening the same panel two hundred times a week
// and a new one has it open by default.

let CALL_TRACK = null;

const SCRIPT_OPEN_KEY = 'rb.script.open';

// Least intrusive first, so a call cut short has still collected the cheap
// ones. The server sends what is missing, not what order to ask it in, so the
// order is set here rather than taken from however the list arrived.
const ASK_ORDER = ['name', 'contact', 'policy', 'days', 'window', 'phone'];

function scriptOpen() {
  try {
    const v = localStorage.getItem(SCRIPT_OPEN_KEY);
    return v === null ? true : v === '1';
  } catch (e) { return true; }   // private mode: show it
}

function scriptBox(i) {
  const t = CALL_TRACK;
  if (!t || !t.opener) return '';
  const need = new Set(i.need || []);
  const asks = ASK_ORDER.filter((n) => need.has(n))
    .map((n) => (t.asks || {})[n]).filter(Boolean);
  const policy = i.visit_policy && i.visit_policy !== 'unknown' ? i.visit_policy : 'unknown';
  const close = (t.close || {})[policy] || (t.close || {}).unknown || '';
  const open = scriptOpen();

  return `<details class="script"${open ? ' open' : ''} id="scriptBox">
    <summary>What to say</summary>
    <p class="line">${esc(t.opener)}</p>
    ${t.opener_note ? `<p class="why">${esc(t.opener_note)}</p>` : ''}
    ${asks.length ? `<div class="eyebrow">Still to ask</div>
      <ol class="asks">${asks.map((a) => `<li>${esc(a)}</li>`).join('')}</ol>`
    : '<p class="why">Nothing outstanding on this one — confirm what we have still holds.</p>'}
    ${close ? `<div class="eyebrow">Then ask for the visit</div>
      <p class="line">${esc(close)}</p>` : ''}
    <div class="eyebrow">If it goes another way</div>
    <ul class="branches">${Object.entries(t.branches || {})
    .filter(([k]) => k !== 'no_answer')
    .map(([k, line]) => `<li><b>${esc(OUTCOME_LABEL[k] || k)}</b> ${esc(line)}</li>`).join('')}</ul>
    ${(t.avoid || []).length ? `<div class="eyebrow">Do not say</div>
      <ul class="branches">${t.avoid.map((a) => `<li><b>${esc(a.text || '')}</b>${
    a.note ? ` ${esc(a.note)}` : ''}</li>`).join('')}</ul>` : ''}
  </details>`;
}

// Remembered per browser so a caller who knows it by heart is not reopening
// the same panel every call, and a new one still gets it open.
document.addEventListener('toggle', (e) => {
  if (!e.target || e.target.id !== 'scriptBox') return;
  try { localStorage.setItem(SCRIPT_OPEN_KEY, e.target.open ? '1' : '0'); } catch (err) { /* fine */ }
}, true);

// Only the fields this practice still needs. A caller should never scroll past
// four questions they already answered last month to reach the one they didn't.
function detailForm(i, outcome) {
  const need = new Set(i.need || []);
  const f = [];

  // Short answers pair up across two columns; anything that needs room takes
  // the full width. A form that fits on one screen gets filled in.
  f.push(`<label class="f"><span class="eyebrow">Who you spoke to</span>
      <input id="cSpoke" placeholder="first name is enough"></label>
    <label class="f"><span class="eyebrow">Their job</span>
      <input id="cRole" placeholder="e.g. office manager"></label>`);

  if (outcome === 'reached') {
    if (need.has('name')) {
      f.push(`<label class="f wide"><span class="eyebrow">${T.Office} name as they say it</span>
        <input id="cName" value="${esc(i.name)}"></label>
        <label class="cb wide"><input type="checkbox" id="cNameOk">
        <span>That's the name on the door</span></label>`);
    }
    if (need.has('contact')) {
      f.push(`<label class="f"><span class="eyebrow">Who handles ${T.referrals}</span>
          <input id="cContact" placeholder="name"></label>
        <label class="f"><span class="eyebrow">Their job</span>
          <input id="cContactRole" placeholder="e.g. ${T.referral} coordinator"></label>
        <label class="cb wide"><input type="checkbox" id="cRouter"${
  Number(i.n_providers || 0) >= ROUTER_MIN ? ' data-hint="1"' : ''}>
          <span>Everything here goes through them${
  Number(i.n_providers || 0) >= ROUTER_MIN
    ? ` — worth asking at ${T.a_office} this size (${countOf(Number(i.n_providers), 'contact')})`
    : ''}</span></label>`);
    }
    if (need.has('policy')) {
      f.push(`<label class="f"><span class="eyebrow">Do they see reps</span><select id="cPolicy">
        ${Object.entries(POLICY_LABEL).map(([v, l]) =>
          `<option value="${v}">${esc(l)}</option>`).join('')}</select></label>`);
    }
    if (need.has('window')) {
      f.push(`<label class="f"><span class="eyebrow">Best time to drop in</span>
        <input id="cWindow" placeholder="e.g. Tue/Thu 9–11a"></label>`);
    }
    if (need.has('days')) {
      f.push(`<div class="f wide"><span class="eyebrow">Days the ${T.contact} is actually in</span>
        <div class="daypick" id="cDays">${DAYS.map(([c, l]) =>
          `<label data-day="${c}"><input type="checkbox" value="${c}">${l}</label>`).join('')}</div></div>`);
    }
  }

  if (outcome === 'callback') {
    // A date on its own was the whole option, and it is the wrong grain for
    // most of what a caller is actually told: "we're at lunch", "she's back
    // at two", "try first thing tomorrow". A date-only call back is due all
    // day, which in practice means due immediately.
    //
    // The presets write both boxes, so the common answers are one tap and
    // the uncommon one is still typed in full.
    f.push(`<div class="f wide"><span class="eyebrow">Call back</span>
      <div class="whenpick" id="cWhen">
        ${CALLBACK_PRESETS.map((p) =>
          `<button type="button" class="fchip" data-when="${p.key}">${esc(p.label)}</button>`
        ).join('')}
      </div></div>
    <div class="frow">
      <label class="f" style="flex:2 1 150px"><span class="eyebrow">On</span>
        <input id="cCallback" type="date" required></label>
      <label class="f" style="flex:1 1 120px"><span class="eyebrow">At (optional)</span>
        <input id="cCallbackTime" type="time" step="300"></label>
    </div>
    <p class="footnote" id="cWhenNote" style="margin:-6px 0 10px">A time keeps the
      ${T.office} out of your queue until then. Without one it is due all day.</p>`);
  }
  if (outcome === 'wrong_number') {
    f.push(`<label class="f wide"><span class="eyebrow">The right number, if they gave you one</span>
      <input id="cPhone" placeholder="leave blank if you don't have it"></label>`);
  }
  if (outcome === 'wrong_address') {
    // Deliberately not an editable address field. Changing an address needs
    // sites:write, which a caller does not have and should not — it moves the
    // practice on the map and into a different territory. What the caller can
    // do is write down what they were told, which goes straight onto the
    // manager's follow-up list with the practice attached.
    f.push(`<p class="footnote" style="margin:-2px 0 10px">This takes them off every
      route until a manager fixes the address. Write down whatever they told you
      below — it goes on the follow-up list with the ${T.office}.</p>`);
  }

  f.push(`<label class="f wide">
    <span class="eyebrow">Note — about the ${T.office}, never about a patient</span>
    <textarea id="cNote" placeholder="what was said"></textarea></label>`);
  if (outcome === 'reached' || outcome === 'gatekeeper') {
    f.push(`<label class="f wide"><span class="eyebrow">Next step</span>
      <input id="cNext" placeholder="e.g. email the one-pager to Dana"></label>`);
  }
  // The one question the manager is waiting on. It is a row of buttons rather
  // than a dropdown because it is the answer that decides whether a rep
  // drives there, and it should not be the field people skip.
  if (outcome === 'reached' || outcome === 'gatekeeper') {
    f.push(`<div class="f wide"><span class="eyebrow">Is this worth a rep's visit?</span>
      <div class="leadpick" id="cLead">${LEAD_PICK.map(([v, l, cls], n) =>
        `<label class="${cls}${n === 0 ? ' on' : ''}">
          <input type="radio" name="cLead" value="${v}"${n === 0 ? ' checked' : ''}>${l}</label>`
      ).join('')}</div></div>`);
  }
  if (outcome === 'reached') {
    // Booking a visit is the rare, good outcome — out of the way until wanted,
    // so it is not one more empty box between the caller and Save.
    //
    // The days come from the routes that already exist in this practice's
    // cluster. A free datetime box let a caller promise a practice a visit on
    // a Thursday when the nearest rep is eighty miles away, and nothing
    // anywhere said so until the booking turned up on a manager's screen with
    // no route under it. The days a rep is genuinely nearby are a short list,
    // and a short list of real answers beats an empty box.
    //
    // "Another time" stays, though, because a practice saying "come Tuesday
    // at ten" is real information and refusing to write it down does not make
    // it go away. It lands in "Booked, with no route under it" on Assign,
    // which is where a manager can do something about it.
    f.push(`<details class="f wide" id="cBook">
      <summary>They offered a time for a visit</summary>
      <div id="cSlots"><p class="sub">Looking for days a rep is nearby…</p></div>
      </details>
      <label class="cb wide"><input type="checkbox" id="cSaveContact" checked>
      <span>Save this person as a contact the rep can ask for</span></label>`);
  }

  return `<div class="detail-in">
    <div class="eyebrow">${esc(OUTCOME_LABEL[outcome])} — ${esc(tidyName(i.name))}</div>
    <div class="fgrid">${f.join('')}</div>
    <div class="sheet-actions">
      <button class="btn ghost" id="dCancel">Cancel<kbd>esc</kbd></button>
      <button class="btn blue" id="dSave">Log it &amp; next<kbd>⌘↵</kbd></button>
    </div></div>`;
}

function openDetail(outcome) {
  const i = current();
  if (!i) return;
  const d = $('detail');
  setHTML(d, detailForm(i, outcome));
  d.hidden = false;
  d.dataset.outcome = outcome;
  // the outcome is settled now; leaving the buttons live invites a mis-tap
  // that would throw away whatever has just been typed
  $('dialer').classList.add('answering');
  const first = d.querySelector('input,select,textarea');
  if (first) first.focus();
  $('dCancel').onclick = closeDetail;
  $('dSave').onclick = () => submitDetail(outcome);
  wireWhenPicks();
  // A fresh panel starts with nothing booked. Without this a slot picked on
  // the last practice would be carried onto the next one and quietly saved
  // against it.
  BOOK_PICK = null;
  const book = $('cBook');
  if (book) {
    book.addEventListener('toggle', () => {
      if (book.open && !book.dataset.loaded) {
        book.dataset.loaded = '1';
        loadSlots(i.site_id || i.id).catch(() => {});
      }
    });
  }
  d.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// ---------------------------------------------------- booking a visit ------
//
// The days a rep is already going to be in this practice's cluster, each with
// the hours still free on it. Fetched when the caller opens the foldout, not
// when the panel is drawn: most calls never get this far, and a request per
// call to answer a question nobody asked is a request wasted.
let BOOK_PICK = null;      // { date, time, rep } — what the caller has chosen

async function loadSlots(siteId) {
  const box = $('cSlots');
  if (!box) return;
  let r;
  try {
    r = await api.get(`/api/sites/${siteId}/nearby-days`);
  } catch (e) {
    setHTML(box, `<p class="sub">Could not look up the routes (${esc(e.message)}).
      You can still write a time in below.</p>${freeTimeHtml()}`);
    return;
  }
  const days = (r.days || []).filter((d) => d.slots.length);
  if (!days.length) {
    // Said plainly, with the reason, because "no days" and "we could not ask"
    // look identical on a screen and only one of them is the manager's to fix.
    setHTML(box, `<p class="sub">No rep is scheduled in this ${T.office}'s cluster, or
      anywhere near it, in the next six weeks, so there is no day to offer them.
      Anything you book here shows up on the manager's Assign screen as a visit
      with no route under it.</p>${freeTimeHtml()}`);
    return;
  }
  setHTML(box, `<p class="sub">Days a rep is already in ${
  esc(days[0].cluster || 'this cluster')} or passing close by. Booking one puts
    this ${T.office} on that route at the hour you pick.</p>
    <div class="bookdays">${days.map((d) => `
      <div class="bookday">
        <span class="eyebrow">${esc(fmtDate(d.date))} · ${esc(d.rep)}${
  d.already_on_it ? ' · already on this route' : ''}${
  // How close that route actually comes. A caller saying "she is a mile away
  // that morning" is making a far easier offer than one reading out a date,
  // and it is the thing the practice asks next.
  !d.already_on_it && d.near_mi != null
    ? ` · ${d.near_mi < 0.2 ? 'next door' : `${d.near_mi} mi away`}` : ''}</span>
        <div class="bookslots">${d.slots.map((t) => `
          <button type="button" class="slot" data-slot="${esc(t)}"
            data-date="${esc(d.date)}" data-rep="${esc(d.rep)}">${esc(fmtSlot(t))}</button>`)
    .join('')}</div>
      </div>`).join('')}</div>
    <details class="f"><summary>They want a different day</summary>
      ${freeTimeHtml()}</details>`);
}

// 09:00 as "9:00 am", the way a caller would say it on the phone.
function fmtSlot(t) {
  const [h, m] = String(t).split(':').map(Number);
  const ampm = h < 12 ? 'am' : 'pm';
  const hr = h % 12 === 0 ? 12 : h % 12;
  return `${hr}:${String(m).padStart(2, '0')} ${ampm}`;
}

function freeTimeHtml() {
  return `<label class="f"><span class="eyebrow">Another day and time</span>
    <input id="cAppt" type="datetime-local"></label>`;
}

document.addEventListener('click', (e) => {
  const b = e.target.closest('.slot');
  if (!b) return;
  e.preventDefault();
  const on = b.classList.contains('on');
  document.querySelectorAll('.slot.on').forEach((x) => x.classList.remove('on'));
  // Tapping the chosen slot again clears it. Without that, a caller who
  // picked the wrong hour had no way back except closing the whole panel and
  // losing everything else they had typed.
  if (on) { BOOK_PICK = null; return; }
  b.classList.add('on');
  BOOK_PICK = { date: b.dataset.date, time: b.dataset.slot, rep: b.dataset.rep };
  // A slot and a typed time are two answers to one question. Picking a slot
  // clears the typed one rather than leaving both to be reconciled at save.
  const free = $('cAppt');
  if (free) free.value = '';
});

document.addEventListener('input', (e) => {
  if (e.target && e.target.id === 'cAppt' && e.target.value) {
    document.querySelectorAll('.slot.on').forEach((x) => x.classList.remove('on'));
    BOOK_PICK = null;
  }
});

/** The call-back presets: one tap fills both boxes and says what it booked. */
function wireWhenPicks() {
  const pick = $('cWhen');
  if (!pick) return;
  pick.addEventListener('click', (e) => {
    const b = e.target.closest('[data-when]');
    if (!b) return;
    const when = presetWhen(b.dataset.when);
    if (!when) return;
    $('cCallback').value = when.on;
    $('cCallbackTime').value = when.at;
    for (const other of pick.querySelectorAll('[data-when]')) {
      other.classList.toggle('on', other === b);
    }
    describeWhen();
  });
  // Typing in either box is a choice of its own, so the chip stops claiming it.
  for (const id of ['cCallback', 'cCallbackTime']) {
    const el = $(id);
    if (el) el.addEventListener('input', () => {
      for (const c of pick.querySelectorAll('[data-when]')) c.classList.remove('on');
      describeWhen();
    });
  }
  describeWhen();
}

/** Say in words what the two boxes add up to, since a date plus a time is not
 *  obviously "held out of your queue until then". */
function describeWhen() {
  const note = $('cWhenNote');
  if (!note) return;
  const on = val('cCallback');
  const at = val('cCallbackTime');
  if (!on) {
    return setText(note, `A time keeps the ${T.office} out of your queue until then.`
      + ' Without one it is due all day.');
  }
  const when = on === todayBiz() ? 'today'
    : on === dayFromToday(1) ? 'tomorrow'
      : fmtDate(on);
  setText(note, at
    ? `Back in your queue ${when} at ${hhmmLabel(at)}, and not before.`
    : `Due all day ${when}.`);
}

/** "13:30" → "1:30pm". */
function hhmmLabel(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  if (!Number.isFinite(h)) return hhmm;
  const suffix = h < 12 ? 'am' : 'pm';
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${hour}:${String(m).padStart(2, '0')}${suffix}`;
}

function closeDetail() {
  const d = $('detail');
  d.hidden = true; setHTML(d, ''); delete d.dataset.outcome;
  $('dialer').classList.remove('answering');
}

const val = (id) => { const e = $(id); return e ? (e.value || '').trim() : ''; };

async function submitDetail(outcome) {
  const i = current();
  if (!i || BUSY) return;
  const need = new Set(i.need || []);
  const body = {
    site_id: i.site_id,
    outcome,
    spoke_with: val('cSpoke') || null,
    contact_role: val('cRole') || null,
    note: val('cNote') || null,
    next_action: val('cNext') || null,
    intel: {},
  };

  if (outcome === 'callback') {
    if (!val('cCallback')) { toast('A call back needs a date.'); return; }
    body.callback_on = val('cCallback');
    // The hour is optional. Sent as a wall clock rather than an instant
    // because "13:30" means half past one at the pharmacy, and the server is
    // the only thing here that knows what that is in UTC.
    if (val('cCallbackTime')) body.callback_time = val('cCallbackTime');
  }
  if (outcome === 'wrong_number' && val('cPhone')) body.intel.phone = val('cPhone');

  const picked = document.querySelector('#cLead input:checked');
  if (picked) body.lead = picked.value;

  if (outcome === 'reached') {
    if (need.has('name') && $('cName')) {
      body.intel.name = val('cName') || i.name;
      body.intel.name_verified = $('cNameOk').checked;
    }
    if (need.has('contact') && val('cContact')) {
      body.intel.referral_contact = val('cContact');
      body.intel.referral_contact_role = val('cContactRole') || null;
      // "Everything goes through them" is a different claim from "this is
      // who handles referrals", and only at a big practice is it the one
      // that matters. Saved as a named contact as well as on the site, so
      // the rep's card and the ring-back box both have the name.
      if ($('cRouter') && $('cRouter').checked) {
        body.contact = {
          name: val('cContact'),
          role: val('cContactRole') || null,
          routes_referrals: true,
        };
      }
    }
    if (need.has('policy') && $('cPolicy') && $('cPolicy').value !== 'unknown') {
      body.intel.visit_policy = $('cPolicy').value;
    }
    if (need.has('window') && val('cWindow')) body.intel.best_window = val('cWindow');
    if (need.has('days')) {
      const days = [...document.querySelectorAll('#cDays input:checked')].map((x) => x.value);
      if (days.length) body.intel.provider_days = days;
    }
    // A slot beats a typed time. They cannot both be set — picking either
    // clears the other — but if a stale one ever survived, the slot is the
    // one a rep can actually keep.
    if (BOOK_PICK) {
      body.appointment_at = new Date(`${BOOK_PICK.date}T${BOOK_PICK.time}:00`).toISOString();
    } else if (val('cAppt')) {
      body.appointment_at = new Date(val('cAppt')).toISOString();
    }
    // Only when the router box has not already claimed it: the person who
    // routes the whole building outranks whoever picked up the phone.
    const saveC = $('cSaveContact');
    if (saveC && saveC.checked && val('cSpoke') && !body.contact) {
      body.contact = { name: val('cSpoke'), role: val('cRole') || null };
    }
  }

  await send(body, outcome);
}

// --------------------------------------------------------- one-tap logging ---

async function quickLog(outcome) {
  const i = current();
  if (!i || BUSY) return;
  if (outcome === 'refused') {
    // the only outcome that changes the practice's status for good
    if (!window.confirm(`Record that ${i.name} asked not to be called again?\n\n` +
      'They come off the call list for good. A rep can still visit.')) return;
  }
  await send({ site_id: i.site_id, outcome }, outcome);
}

/**
 * Closed for lunch, in one tap.
 *
 * Recorded as an ordinary call back, because that is what it is — somebody
 * told us when to try again — rather than as a new outcome nothing else in
 * the app would know how to count. The note is what makes it legible on the
 * manager's day and on the practice afterwards.
 */
async function lunchLog() {
  const i = current();
  if (!i || BUSY) return;
  const when = presetWhen('lunch');
  await send({
    site_id: i.site_id,
    outcome: 'callback',
    callback_on: when.on,
    callback_time: when.at,
    note: 'Closed for lunch',
  }, 'callback', `Back at ${hhmmLabel(when.at)}`);
}

async function send(body, outcome, label) {
  BUSY = true;
  const i = current();
  try {
    // How long it took, where that is a figure worth keeping. The caller is
    // not asked and does not see it; it is the same timestamp arithmetic the
    // rep's encounter already does, and it is what puts a real number on the
    // manager's day replay instead of a dash.
    const mins = callMinutes();
    // A call that came in carries that fact and the message it answers. Both
    // are cleared below the moment it is logged — leaving INBOUND set would
    // mark the whole afternoon as inbound.
    const r = await api.post('/api/calls', {
      ...body,
      ...(mins == null ? {} : { minutes: mins }),
      ...(INBOUND || {}),
    });
    DONE += 1;
    if (outcome === 'reached') REACHED += 1;
    LAST = {
      id: r.id, name: i.name, site_id: i.site_id, outcome,
      // What to call it in the undo bar. "Call back — Sample Physicians Group" is
      // true of a lunch log and tells the caller nothing; "Back at 1:30pm" is
      // the thing they want to see land.
      label,
      undoable: !Object.keys(body.intel || {}).length,
      // the third unanswered call in a row: this practice has just left the
      // queue for good until somebody goes there
      flagged: !!r.flagged_for_visit, tries: r.unanswered_in_a_row || 0,
    };
    // The one thing a caller wants to hear back after booking a visit: that
    // it is on somebody's day, not sitting in a list waiting for a manager.
    if (r.booked_onto_route) {
      const b = r.booked_onto_route;
      toast(`${fmtDate(b.date)} at ${fmtSlot(b.at)} — on the route`);
    }
    closeDetail();
    // A practice that jumped the line was never in the queue position, so
    // removing POS would throw away somebody else's next call.
    if (JUMPED) { clearJump(); } else { QUEUE.splice(POS, 1); INBOUND = null; }
    if (POS >= QUEUE.length) POS = Math.max(0, QUEUE.length - 1);
    paintShift();
    renderDialer();
    renderQueue();
    showLogged();
  } catch (e) {
    toast(e.message);
  } finally {
    BUSY = false;
  }
}

// A toast that can be acted on, since one tap logs and one tap mislogs.
function showLogged() {
  if (!LAST) return;
  let t = $('undo');
  if (!t) {
    t = document.createElement('div');
    t.id = 'undo'; t.className = 'undobar';
    document.body.appendChild(t);
  }
  const label = LAST.label || OUTCOME_SHORT[LAST.outcome] || LAST.outcome;
  // Worth saying out loud rather than letting the practice vanish: the caller
  // has just done the last thing anyone is going to do on the phone here, and
  // that is a result, not a failure.
  const note = LAST.flagged
    ? ` · ${LAST.tries} with no answer, so it goes to your manager for a visit`
    : '';
  setHTML(t, `<span>${esc(label)} — ${esc(LAST.name)}${esc(note)}</span>` +
    (LAST.undoable ? '<button class="link" id="undoBtn">Undo</button>' : ''));
  t.hidden = false;
  clearTimeout(t._t);
  t._t = setTimeout(() => { t.hidden = true; }, LAST.flagged ? 12000 : 7000);
  const b = $('undoBtn');
  if (b) b.onclick = undoLast;
}

async function undoLast() {
  if (!LAST) return;
  try {
    await api.req('DELETE', '/api/calls/' + LAST.id);
    DONE = Math.max(0, DONE - 1);
    if (LAST.outcome === 'reached') REACHED = Math.max(0, REACHED - 1);
    const back = LAST.site_id;
    LAST = null;
    const u = $('undo'); if (u) u.hidden = true;
    await loadQueue();
    // Undo means the call did not happen, so the practice it was about has to
    // be the one on the card again. loadQueue on its own holds whatever is
    // already there — which after a log is the next practice, not this one.
    const at = QUEUE.findIndex((x) => x.site_id === back);
    if (at >= 0) { POS = at; renderDialer(); renderQueue(); }
    toast('Undone');
  } catch (e) { toast(e.message); }
}

function skip() {
  const i = current();
  if (!i) return;
  SKIPPED.add(i.site_id);
  QUEUE.splice(POS, 1);
  if (POS >= QUEUE.length) POS = Math.max(0, QUEUE.length - 1);
  paintShift(); renderDialer(); renderQueue();
}

// "Call next" on a practice further down the list.
//
// This used to move the caller to it — POS = idx — and that quietly threw away
// everything in between. The dialer only ever goes forward and the list only
// ever shows what is after POS, so jumping from the top to the fifth practice
// took the three above it off the screen for the rest of the session. They
// were still in the queue; nothing would ever show them again. A caller who
// spotted a name they wanted to ring first lost three calls for it, and the
// counter dropped by four, which is what it looked like from the outside.
//
// The practice is moved to the front instead. Nothing is skipped, because the
// button does not say skip — the ones it jumped ahead of are still there,
// directly behind it.
function jumpTo(siteId) {
  const idx = QUEUE.findIndex((x) => x.site_id === siteId);
  if (idx < 0 || idx === POS) return;
  const [item] = QUEUE.splice(idx, 1);
  // Taking it out shifts everything after it down one, so a practice that was
  // behind the current call lands one place earlier.
  const at = idx < POS ? Math.max(0, POS - 1) : POS;
  QUEUE.splice(at, 0, item);
  POS = at;
  closeDetail();
  renderDialer(); renderQueue();
  $('dialer').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// Skipping from the list, rather than having to make it the current call
// first. Session-only, like the skip on the card — nothing is written, so a
// reload brings it back.
function dropFromList(siteId) {
  const idx = QUEUE.findIndex((x) => x.site_id === siteId);
  if (idx < 0) return;
  SKIPPED.add(siteId);
  QUEUE.splice(idx, 1);
  if (idx <= POS && POS > 0) POS -= 1;
  paintShift(); renderDialer(); renderQueue();
}

// ------------------------------------------------------------- the list ----

function renderQueue() {
  const el = $('list');
  if (!QUEUE.length) { setHTML(el, ''); $('listHead').hidden = true; setText($('sub'), ''); return; }
  $('listHead').hidden = false;
  const rest = Math.max(0, QUEUE.length - POS - 1);
  setText($('listHead'), 'After this one');
  setText($('sub'), rest
    ? `${rest} more in the queue, in the order they are worth calling`
    : 'This is the last one in the queue.');

  // What is coming, as a list rather than as twenty-nine more copies of the
  // card at the top.
  //
  // Each of those carried the full chip set, the intel box and three buttons,
  // and twenty-nine of them made this page 6,700px tall on a phone — most of
  // it about practices the caller will not reach for another two hours. A row
  // is a name, where it is, why it is next, and the one thing worth doing to
  // it from here: bringing it up. Ten at a time.
  const page = QUEUE.slice(POS + 1, POS + 1 + SHOWN);
  el.className = 'alist';
  setHTML(el, page.map((i, n) => `
    <div class="qrow callrow">
      <span class="eseq">${n + 2}</span>
      <button class="nm" data-jump="${i.site_id}">
        <strong>${esc(tidyName(i.name))}</strong>
        <span class="where">${esc(i.city || i.zone || 'Unzoned')}${
  i.phone ? ' · ' + esc(fmtPhone(i.phone)) : ' · no number'}</span>
        <!-- Why it is on the list, in two or three words. The sentence is
             what a caller reads once they are on the practice; this is
             what they scan down a list of twenty. Same judgement, from
             the same place, so the two cannot disagree. -->
        ${i.tag ? `<span class="tags"><span class="chip ${whyTone(i.tag)}">${
  esc(i.tag)}</span></span>` : ''}
        <span class="opp">◆ ${esc(i.reason)}</span>
      </button>
      <span class="tel">
        <button class="btn ghost sm" data-jump="${i.site_id}">Call next</button>
        <button class="link" data-drop="${i.site_id}">Skip</button>
      </span>
    </div>`).join('')
    + (QUEUE.length - POS - 1 > SHOWN
      ? `<button class="more" id="more">Show ${
        Math.min(10, QUEUE.length - POS - 1 - SHOWN)} more — ${
        QUEUE.length - POS - 1 - SHOWN} still to call</button>` : ''));
  const m = $('more');
  if (m) m.onclick = () => { SHOWN += 10; renderQueue(); };
}

// The hours somebody promised, named and timed, across the top.
//
// "3 call-backs due" is a number a caller has to go and find. An office
// that was told "I'll ring you back at two" and is rung at four has been
// let down by the app as much as by the caller, and the count alone never
// made that urgent enough to act on.
function paintDueBar(list) {
  const el = document.getElementById('dueBar');
  if (!el) return;
  if (!list.length) { el.hidden = true; setHTML(el, ''); return; }
  setHTML(el, `<b>${plural(list.length, 'call back')} due today</b> · ${
    list.map((c) => `<button class="link" data-jump="${c.site_id}">${
      esc(tidyName(c.name))}${c.at ? ` ${esc(c.at)}` : ''}</button>`).join(' · ')}`);
  el.hidden = false;
}

// One colour per meaning, the same five the rest of the app uses. A booking
// is a commitment somebody made, so it reads as the warm one; a carried-over
// stop and a manager's request are both "somebody is waiting"; everything
// else is grey, because most of a call list is ordinary work.
function whyTone(tag) {
  if (/^Booked/.test(tag)) return 'done';
  if (/^(Carried over|Asked for|Call back due)/.test(tag)) return 'warn';
  if (/^On a route/.test(tag)) return 'open';
  return '';
}

// ------------------------------------------------------------ other views ---

function renderCalls(rows, empty) {
  const el = $('list');
  el.className = 'alist';
  $('listHead').hidden = false;
  if (!rows.length) {
    setHTML(el, `<div class="empty">${esc(empty)}</div>`);
    return;
  }
  setHTML(el, rows.map((c) => {
    const inner = `<strong>${esc(tidyName(c.site_name))}</strong>
      <span class="where">${fmtDateTime(c.called_at)} · ${esc(c.caller || 'unknown')}${
        c.spoke_with ? ' · ' + esc(c.spoke_with) : ''}${
        c.callback_on ? ' · call back ' + esc(fmtCallback(c.callback_on, c.callback_at)) : ''}</span>
      ${c.note ? `<span class="where">${esc(c.note)}</span>` : ''}
      ${c.next_action ? `<span class="where">Next: ${esc(c.next_action)}</span>` : ''}`;
    const chip = `<span class="chip ${c.outcome === 'reached' ? 'done'
      : c.outcome === 'refused' ? 'over' : ''}">${esc(OUTCOME_SHORT[c.outcome] || c.outcome)}</span>`;
    return READONLY
      ? `<div class="qrow">${chip}<span class="nm">${inner}</span></div>`
      : `<button class="qrow" data-jump="${c.site_id}">${chip}<span class="nm">${inner}</span></button>`;
  }).join(''));
}

// What a manager gets in place of the dialer. Two questions, in order: is
// anyone on the phone today, and is the file getting any less empty. Coverage
// is the slow number — it is the whole reason the calling job exists — so it
// goes second, under the day's activity, where it reads as progress rather
// than as a scoreboard.
// What a manager needs from the phones.
//
// The old version of this screen was activity: dials, people, percentages of a
// file filled in. All of it can go up for a month while nothing useful comes
// out the other end. So the shape here is: what came OUT first, then who did
// it, then where the dials are going, then what is quietly stuck — and the
// file-coverage bars last, because they are the slowest-moving thing on the
// page and the least likely to change what anybody does today.
function renderProgress(s) {
  const el = $('progress');
  const cov = s.coverage || {};
  const prod = s.produced || {};
  const callable = Math.max(0, (cov.sites || 0) - (cov.do_not_call || 0));
  const pct = (n) => (callable ? Math.round((n / callable) * 100) : 0);

  // Of everything dialed in the last month, how often did a human answer.
  // The one number that separates a bad list from a bad week: a connect rate
  // on the floor is a phone-number problem, and dialing harder will not fix it.
  const answered = (s.mix || [])
    .filter((m) => m.outcome === 'reached' || m.outcome === 'gatekeeper')
    .reduce((t, m) => t + m.n, 0);
  const connect = s.mix_total ? Math.round((answered / s.mix_total) * 100) : null;

  const stat = (b, label, note) => `<div><b>${b}</b><span class="eyebrow">${label}</span>${
    note ? `<span class="eyebrow" style="opacity:.7">${note}</span>` : ''}</div>`;

  // ---- who is on the phone -------------------------------------------------
  const load = new Map((s.assigned || []).map((a) => [a.id, a]));
  const callerRow = (u) => {
    const rate = u.month ? Math.round((u.answered_month / u.month) * 100) : null;
    const a = load.get(u.id);
    const bits = [
      u.last_call ? `last call ${fmtDateTime(u.last_call)}` : 'has not logged a call yet',
      u.minutes_week ? `${u.minutes_week} min on the phone this week` : null,
    ].filter(Boolean);
    return `<div class="qrow">
      <span class="nm"><strong>${esc(u.name)}</strong>
        <span class="where">${esc(bits.join(' · '))}</span>
        ${a ? `<span class="where">${a.outstanding} still to call${
    a.overdue ? ` · <b style="color:var(--over)">${a.overdue} overdue</b>` : ''}</span>` : ''}
      </span>
      <span class="tel">
        ${u.today} today · ${u.week} this week
        ${rate == null ? '' : `<span class="chip ${rate >= 25 ? 'done' : rate >= 12 ? 'a' : 'over'}"
          title="of calls in the last 30 days, how often somebody answered">${rate}% answered</span>`}
        ${u.booked_month ? `<span class="chip done">${u.booked_month} booked</span>` : ''}
      </span>
    </div>`;
  };
  const people = (s.by_caller || []).length
    ? (s.by_caller || []).map(callerRow).join('')
    : '<div class="empty">Nobody has a caller account yet. Add one under Manage.</div>';

  // ---- where the dials go --------------------------------------------------
  const TONE = {
    reached: 'done', gatekeeper: 'a', callback: 'a',
    refused: 'over', wrong_number: 'over',
  };
  const mix = (s.mix || []).length ? `
    <div class="alist">${(s.mix || []).map((m) => `
      <div class="qrow">
        <span class="nm"><strong>${esc(m.label)}</strong>
          <span class="where">${m.n} call${m.n === 1 ? '' : 's'}</span></span>
        <span class="tel"><span class="chip ${TONE[m.outcome] || ''}">${m.pct}%</span></span>
      </div>`).join('')}</div>
    <p class="footnote">Last 30 days, ${s.mix_total} calls.
      ${connect == null ? '' : `Somebody answered ${connect}% of the time.`}
      A connect rate under about 15% is usually the phone numbers rather than
      the caller — those are worth checking before anybody dials harder.</p>`
    : '<div class="empty">No calls logged in the last 30 days.</div>';

  // ---- quietly stuck -------------------------------------------------------
  const stuckRow = (x, right) => `<div class="qrow">
    <span class="nm"><strong>${esc(x.name)}</strong>
      <span class="where">${esc(x.city || '')}</span></span>
    <span class="tel">${right}</span></div>`;

  // Two kinds of row here and the difference matters: a flagged practice has
  // already left the caller's queue and is waiting on a decision, which is
  // what the button is for. The rest are just not going well.
  const canClear = can('calls:assign');
  const resistRow = (x) => stuckRow(x, [
    x.flagged_at
      ? '<span class="chip over">off the call list</span>'
      : `<span class="chip">${x.attempts} tries</span>`,
    x.flagged_at && canClear
      ? `<button class="link" data-undiscover="${x.id}">Keep dialing</button>`
      : '',
  ].join(' '));

  const resisting = (s.resisting || []).length ? `
    <h2 class="sec">Never answer</h2>
    <p class="sub">Off the call list after three unanswered in a row. "Keep dialing"
      gives one three more.</p>
    <div class="alist">${(s.resisting || []).map(resistRow).join('')}</div>` : '';

  const badNums = (s.bad_numbers || []).length ? `
    <h2 class="sec">Wrong numbers</h2>
    <p class="sub">Out of the queue until somebody looks the number up.</p>
    <div class="alist">${(s.bad_numbers || []).map((x) => stuckRow(x,
    `<span class="chip over">${esc(x.phone || 'no number')}</span>`)).join('')}</div>` : '';

  // The big practices nobody has found a way into yet. Not a problem list —
  // these are the ones with the most at stake, and the calls made to them so
  // far say whether the difficulty is that nobody has tried or that trying
  // the usual way does not work.
  const bigs = (s.no_router || []).length ? `
    <h2 class="sec">Too big to ring your way into</h2>
    <p class="sub">${countOf((s.no_router || []).length, 'office')} with eight or more
      ${T.contacts} and nobody yet marked as the person ${T.referrals} go through.
      One name is the whole ${T.office}; thirty calls asking for thirty doctors
      is not.</p>
    <div class="alist">${(s.no_router || []).map((x) => `
      <div class="qrow stack">
        <span class="nm"><strong>${esc(x.name)}</strong>
          <span class="where">${esc(x.city || '')}</span></span>
        <span class="chips">${[
    `<span class="chip">${countOf(x.n_providers || 0, 'contact')}</span>`,
    x.n_chased ? `<span class="chip">${x.n_chased} on our lines</span>` : '',
    x.calls ? `<span class="chip">${plural(x.calls, 'call')} so far</span>`
      : '<span class="chip over">never called</span>',
    x.referral_contact
      ? `<span class="chip done">${esc(x.referral_contact)} named</span>` : '',
  ].filter(Boolean).join(' ')}</span>
      </div>`).join('')}</div>` : '';

  setHTML(el, `
    <h2 class="sec" style="margin-top:0">What the calls led to</h2>
    <div class="stats">
      ${stat(prod.appointments_ahead || 0, 'appointments ahead', 'already on routes')}
      ${stat(prod.leads_open || 0, `${T.offices} worth a visit`, `${prod.leads_30d || 0} marked this month`)}
      ${stat(prod.contacts_30d || 0, 'new names to ask for', 'this month')}
      ${stat(prod.callbacks_due || 0, 'call-backs due', prod.callbacks_due ? 'promised, not yet made' : '')}
    </div>
    ${prod.callbacks_due ? `<p class="footnote"><span class="chip over">${prod.callbacks_due}</span>
      promised a call back on or before today.</p>` : ''}
    ${prod.messages_left ? `<p class="footnote">
      <strong>${prod.messages_returned} of ${plural(prod.messages_left, 'voicemail')}
      came back</strong> — ${Math.round((prod.messages_returned / prod.messages_left) * 100)}%.
      ${prod.messages_returned / prod.messages_left < 0.05
    ? 'At that rate the messages are not the way in; try a different hour, or ask a rep to walk in.'
    : ''}</p>` : ''}

    <h2 class="sec">Today</h2>
    <div class="stats">
      ${stat(s.all_today || 0, 'calls today')}
      ${stat(s.all_week || 0, 'calls this week')}
      ${stat(connect == null ? '—' : connect + '%', 'answered', 'last 30 days')}
      ${stat(cov.confirmed || 0, `${T.offices} confirmed`, `${callable - (cov.confirmed || 0)} never called`)}
    </div>

    <h2 class="sec">Who is on the phone</h2>
    <div class="alist">${people}</div>

    <h2 class="sec">Where the calls go</h2>
    ${mix}
    ${bigs}
    ${resisting}
    ${badNums}

    <h2 class="sec">What we know</h2>
    <div class="alist">
      ${covRow('Confirmed by phone at least once', cov.confirmed, callable, pct(cov.confirmed || 0))}
      ${covRow('Name on the door confirmed', cov.names_confirmed, callable, pct(cov.names_confirmed || 0))}
      ${covRow('Someone named to ask for', cov.with_contact, callable, pct(cov.with_contact || 0))}
      ${covRow('Know whether they see reps', cov.with_policy, callable, pct(cov.with_policy || 0))}
      ${covRow('Best time to drop in', cov.with_window, callable, pct(cov.with_window || 0))}
    </div>
    <p class="footnote">Out of ${callable} ${T.offices} worth calling.
      ${cov.do_not_call || 0} asked not to be called and
      ${cov.no_reps || 0} said they do not see reps at all — those are already
      out of the route builder.</p>`);
  el.hidden = false;
}

function covRow(label, n, total, pct) {
  return `<div class="qrow">
    <span class="nm"><strong>${esc(label)}</strong>
      <span class="where">${n || 0} of ${total}</span></span>
    <span class="tel">${pct}%</span>
  </div>`;
}

function renderAppointments(rows) {
  const el = $('list');
  el.className = 'alist';
  $('listHead').hidden = false;
  if (!rows.length) {
    setHTML(el, `<div class="empty">No appointments booked yet. When ${T.a_office} gives you ` +
      'a time, put it in the call — it shows up here for the manager to put on a route.</div>');
    return;
  }
  setHTML(el, rows.map((c) => `<div class="qrow">
    <span class="chip a">${esc(fmtDate(c.appointment_at))}</span>
    <span class="nm"><strong>${esc(tidyName(c.site_name))}</strong>
      <span class="where">${fmtDateTime(c.appointment_at)} · booked by ${esc(c.caller || 'unknown')}${
        c.spoke_with ? ' with ' + esc(c.spoke_with) : ''}</span>
      ${c.next_action ? `<span class="where">Next: ${esc(c.next_action)}</span>` : ''}</span>
  </div>`).join(''));
}

// Tomorrow's bookings, with the three answers.
//
// A booking made a fortnight ago is the thing most likely to have quietly
// evaporated: the coordinator who agreed is off, or the clinic moved. The
// whole screen is three buttons per row, because the call itself takes
// twenty seconds and the writing-up should not take longer.
function renderConfirm(r) {
  const el = $('list');
  el.className = 'alist';
  $('listHead').hidden = false;
  if (!r.items.length) {
    setHTML(el, `<div class="empty">Nothing booked for that day. When ${T.a_office} gives you `
      + 'a time, it appears here the afternoon before.</div>');
    return;
  }
  const WORD = { confirmed: 'Still on', moved: 'Moving it', no_answer: 'No answer' };
  const TONE = { confirmed: 'done', moved: 'over', no_answer: 'a' };
  setHTML(el, r.items.map((c) => `
    <div class="qrow confrow">
      <span class="nm"><strong>${esc(tidyName(c.name))}</strong>
        <span class="where">${esc(c.time)}${c.city ? ' · ' + esc(c.city) : ''}${
          c.rep ? ' · ' + esc(c.rep) : c.routed ? '' : ' · not on a route'}</span>
        ${c.referral_contact ? `<span class="where">Ask for ${esc(c.referral_contact)}</span>` : ''}
        ${c.phone ? `<a class="where tel-link" href="tel:${esc(c.phone)}">${esc(fmtPhone(c.phone))}</a>` : ''}
      </span>
      <span class="tel">${c.confirmation
        ? `<span class="chip ${TONE[c.confirmation] || ''}">${esc(WORD[c.confirmation]
            || c.confirmation)}</span>${c.confirmed_by
            ? `<span class="eyebrow">${esc(String(c.confirmed_by).split(' ')[0])}</span>` : ''}`
        : READONLY ? '<span class="chip">not rung yet</span>' : `
          <button class="btn blue sm" data-conf="${c.call_id}" data-ans="confirmed">Still on</button>
          <button class="btn ghost sm" data-conf="${c.call_id}" data-ans="moved">Moving it</button>
          <button class="btn ghost sm" data-conf="${c.call_id}" data-ans="no_answer">No answer</button>`}
      </span>
    </div>`).join(''));
}

async function answerConfirm(bookingId, answer, btn) {
  if (btn) { btn.disabled = true; setText(btn, '…'); }
  try {
    await api.post(`/api/calls/confirm/${bookingId}`, { confirmation: answer });
    await refresh();
    if (answer === 'moved') toast('Your manager has been told — their route has a hole in it.');
  } catch (e) {
    toast(e.message);
    if (btn) btn.disabled = false;
  }
}

async function refresh() {
  for (const b of document.querySelectorAll('.subnav .link[data-view]')) {
    if (b.dataset.view === VIEW) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  const onQueue = VIEW === 'queue';
  // Two columns only where there are two things to show. Every other view is
  // one list and should have the whole width for it.
  $('split').className = onQueue && !READONLY ? 'callsplit' : '';
  $('fZone').hidden = !onQueue;
  $('fNeed').hidden = !onQueue;
  // "Today's calls · All zones" is the queue's own header. On any other view
  // it sits above a heading that contradicts it.
  $('dayHead').hidden = !onQueue || READONLY;
  $('daySub').hidden = !onQueue || READONLY;
  $('dialer').hidden = !onQueue || READONLY;
  $('shift').hidden = !onQueue || READONLY;
  // Not `= true` unconditionally. That hid the whole panel, then the refresh
  // went off to fetch the figures, then renderProgress put it back — so on
  // the Progress view the page lost a screenful of height and got it back
  // twice every five seconds. Measured: six layout shifts in three ticks, and
  // the scroll position thrown from 412 back to 0 and down again, because a
  // page with nothing in it has nowhere to be scrolled to.
  //
  // Same mistake as the list blanking described below, in the panel three
  // lines up from the comment explaining it.
  $('progress').hidden = VIEW !== 'progress';
  $('listHead').hidden = VIEW === 'progress';
  $('sub').hidden = VIEW === 'progress';

  // Emptying the list here and fetching afterwards is what made this screen
  // blink. The list was wiped, then the request went out, then the rows came
  // back — so for the length of a round trip there was nothing on screen, and
  // with the refresh running every five seconds that happened twelve times a
  // minute. On a phone on a bad signal the gap is not a blink, it is a
  // visibly empty page.
  //
  // So the old rows stay up until the new ones are ready. The one time the
  // list does have to be cleared first is a change of view: "My calls" and
  // "Appointments" are different lists, and leaving one under the other's
  // heading while it loads states something untrue.
  if (VIEW !== LAST_VIEW) {
    setText($('foot'), '');
    setHTML($('list'), '');
    LAST_VIEW = VIEW;
  }

  if (onQueue && !READONLY) return loadQueue();

  if (VIEW === 'progress') return renderProgress(await api.get('/api/calls/stats'));

  if (VIEW === 'confirm') {
    const r = await api.get('/api/calls/confirm');
    setText($('listHead'), `Confirming ${fmtDate(r.date + 'T12:00:00Z')}`);
    setText($('sub'), r.items.length
      ? `${r.left} of ${r.items.length} still to ring. A call this afternoon saves a rep a `
        + 'wasted morning.'
      : 'Nothing booked for that day.');
    return renderConfirm(r);
  }

  if (VIEW === 'appts') {
    setText($('listHead'), 'Appointments booked');
    setText($('sub'), 'The manager still decides which rep goes, and on what day.');
    return renderAppointments(await api.get('/api/calls/appointments'));
  }
  const mine = VIEW === 'mine';
  const rows = await api.get('/api/calls/recent?days=30' + (mine ? '&mine=1' : ''));
  setText($('listHead'), mine ? 'Calls you logged' : "Everyone's calls");
  setText($('sub'), `${rows.length} in the last 30 days`);
  return renderCalls(rows, mine ? 'You have not logged a call yet.' : 'No calls logged yet.');
}

// After five, the job changes.
//
// The queue is the morning's work. From late afternoon the thing that saves
// somebody a wasted morning is ringing tomorrow's bookings to check they are
// still on — and that view was sixth in a row of six, cut off the side of the
// screen on a phone. So after 5 pm, if there is anything booked for tomorrow,
// it goes first and carries the number still to ring.
//
// Only after 5 pm: the rest of the day this costs nothing and changes nothing.
async function promoteConfirming() {
  if (READONLY) return;
  if (new Date().getHours() < 17) return;
  const bar = document.getElementById('subnav');
  const tab = bar && bar.querySelector('.link[data-view="confirm"]');
  if (!tab) return;
  try {
    const r = await api.get('/api/calls/confirm');
    const left = Number(r.left || 0);
    if (!r.items || !r.items.length || !left) return;
    setHTML(tab, `Confirming tomorrow <span class="chip over">${left}</span>`);
    bar.insertBefore(tab, bar.firstElementChild);
    segmentize();
  } catch (e) { /* the row is fine in its usual order */ }
}

// A manager overruling the three-strike rule for one practice. It gives the
// phone another three, which is the whole decision — no form, no reason box.
async function keepDialling(siteId, btn) {
  if (!siteId) return;
  if (btn) { btn.disabled = true; setText(btn, 'Putting it back…'); }
  try {
    await api.post(`/api/sites/${siteId}/discovery/clear`, {});
    refresh();
  } catch (e) {
    toast(e.message);
    if (btn) { btn.disabled = false; setText(btn, 'Keep dialing'); }
  }
}

// ---------------------------------------------------------------- wiring ---

document.addEventListener('click', (e) => {
  if (e.target.closest('[data-lunch]')) { lunchLog(); return; }
  const out = e.target.closest('[data-out]');
  if (out) {
    const o = out.dataset.outcome || out.dataset.out;
    if (['reached', 'gatekeeper', 'callback', 'wrong_number'].includes(o)) openDetail(o);
    else quickLog(o);
    return;
  }
  const jump = e.target.closest('[data-jump]');
  if (jump) { jumpTo(Number(jump.dataset.jump)); return; }
  const drop = e.target.closest('[data-drop]');
  if (drop) { dropFromList(Number(drop.dataset.drop)); return; }
  const conf = e.target.closest('[data-conf]');
  if (conf) {
    answerConfirm(Number(conf.dataset.conf), conf.dataset.ans, conf);
    return;
  }
  const back = e.target.closest('[data-undiscover]');
  if (back) { keepDialling(Number(back.dataset.undiscover), back); return; }
  const tab = e.target.closest('.subnav .link[data-view]');
  if (tab) { VIEW = tab.dataset.view; SHOWN = 10; refresh(); return; }
  const pill = e.target.closest('.daypick label');
  if (pill) {
    setTimeout(() => {
      const box = pill.querySelector('input');
      pill.classList.toggle('on', !!(box && box.checked));
    }, 0);
  }
  const lead = e.target.closest('.leadpick label');
  if (lead) {
    setTimeout(() => {
      for (const l of document.querySelectorAll('.leadpick label')) {
        l.classList.toggle('on', !!l.querySelector('input:checked'));
      }
    }, 0);
  }
});

// A caller doing forty of these should not have to reach for the mouse.
const KEYS = { 1: 'reached', 2: 'voicemail', 3: 'no_answer', 4: 'gatekeeper', 5: 'callback' };
document.addEventListener('keydown', (e) => {
  if (READONLY || VIEW !== 'queue') return;
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target.tagName || ''));
  const open = !$('detail') || !$('detail').hidden;

  if (e.key === 'Escape' && open) { closeDetail(); return; }
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && open) {
    e.preventDefault();
    const d = $('detail');
    if (d && d.dataset.outcome) submitDetail(d.dataset.outcome);
    return;
  }
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
  if (open) return;                       // the form owns the keyboard while it is up
  if (KEYS[e.key]) {
    e.preventDefault();
    if (['reached', 'gatekeeper', 'callback'].includes(KEYS[e.key])) openDetail(KEYS[e.key]);
    else quickLog(KEYS[e.key]);
  } else if (e.key === '6') { e.preventDefault(); lunchLog(); }
  else if (e.key === 's') { e.preventDefault(); skip(); }
  else if (e.key === 'u' && LAST && LAST.undoable) { e.preventDefault(); undoLast(); }
});

// The view and the two filters, behind one button on a phone.
//
// The controls are moved into the sheet and moved back — never copied. A
// second copy would need keeping in step with the first, and the first one to
// drift is the one somebody is looking at.
function openCallFilters() {
  const bar = document.getElementById('subnav');
  const slot = document.getElementById('callFilterSlot');
  if (!bar || !slot) return;
  openSheet(`<h3>Filter the queue</h3>
    <div id="callFilterHome"></div>
    <div class="sheet-actions">
      <button class="btn ghost" id="cfClear">Clear filters</button>
      <button class="btn blue" id="cfDone">Back to calling</button>
    </div>`);
  // The dropdown that stands in for the tab row at this width goes with it.
  const sel = slot.querySelector('.segsel');
  const home = document.getElementById('callFilterHome');
  if (sel) home.appendChild(sel);
  home.appendChild(bar);
  const putBack = () => { if (sel) slot.appendChild(sel); slot.appendChild(bar); };
  document.getElementById('cfDone').onclick = () => { putBack(); closeSheet(); };
  document.getElementById('cfClear').onclick = () => {
    $('fZone').value = ''; $('fNeed').value = '';
    putBack(); closeSheet(); loadQueue().then(render).catch(() => {});
  };
  const scrim = document.getElementById('scrim');
  if (scrim) {
    scrim.addEventListener('click', function back(e) {
      if (e.target !== scrim) return;
      scrim.removeEventListener('click', back);
      putBack();
    });
  }
}

// How many of the two filters are set, so the button says whether it is doing
// anything without being opened.
function callFilterCount() {
  const el = document.getElementById('cfN');
  if (!el) return;
  const n = [$('fZone').value, $('fNeed').value].filter(Boolean).length;
  setText(el, n ? ` · ${n}` : '');
  el.className = n ? 'chip b' : '';
}

(async function init() {
  if (!requireDom(['subnav', 'dialer', 'progress', 'shift', 'list', 'fZone', 'fNeed'])) return;
  if (!await boot()) return;
  READONLY = !can('calls:write');
  // Call backs promised, practices to ring before a visit, anything this
  // caller has been handed. Above the dialler, because it is the work that
  // was promised rather than the work the queue worked out for itself.
  mountFollowups('myFollowups');
  // An empty place for an optional feature. Renders nothing unless one has
  // registered into it; see RB.ext in common.js.
  RB.ext.into('ext-calls-header', 'calls.header', { page: 'calls' });
  mountRingback();
  $('subnav').hidden = false;
  const cb = document.getElementById('callbar');
  if (cb) cb.hidden = false;
  if (READONLY) {
    // no queue to work and no form to fill: watch the progress, read the log
    for (const b of document.querySelectorAll('.subnav .link[data-view="queue"]')) b.remove();
    for (const b of document.querySelectorAll('.subnav .link[data-view="mine"]')) b.remove();
    for (const b of document.querySelectorAll('.subnav .link[data-view="progress"]')) b.hidden = false;
    VIEW = 'progress';
  }
  // Fetched once. It changes when a manager edits it, not between calls, and
  // a failure here must not stop the queue drawing — a caller with no script
  // can still work, a caller with no queue cannot.
  CALL_TRACK = await api.get('/api/call-track').catch(() => null);
  await promoteConfirming();
  const zones = await api.get('/api/zones');
  setHTML($('fZone'), '<option value="">All zones</option>' +
    zones.map((z) => `<option>${esc(z.name)}</option>`).join(''));
  ['fZone', 'fNeed'].forEach((id) => $(id).addEventListener('change', () => {
    POS = 0; SHOWN = 10; START_COUNT = 0; callFilterCount(); refresh();
  }));
  const fb = document.getElementById('btnCallFilters');
  if (fb) fb.addEventListener('click', openCallFilters);
  callFilterCount();
  await refresh();
  // A practice assigned to this caller, or called by somebody else, shows up
  // without a reload. Never while a call is being written up: BUSY covers the
  // moment between pressing an outcome and the row being saved.
  live(() => (BUSY ? Promise.resolve() : refresh()));
})().catch((e) => {
  setHTML($('sub'), '<div class="err">' + esc(e.message) + '</div>');
});

// ------------------------------------------- somebody is calling us back ---
//
// A returned call is the only part of a caller's day that is not on their
// own schedule: the phone rings, there is a person waiting, and the caller
// has a few seconds to work out who this is and what we last said to them.
// So this sits at the top of the screen, always open, and searches on the
// digits showing on the handset.
//
// Logging it as an inbound call matters for two reasons beyond tidiness. It
// keeps the reach rate honest — a call we did not make should not count as
// one we did — and tying it to the message that produced it is the only way
// to ever answer whether leaving voicemails is worth the time.

let RB_TIMER = null;
let RB_HITS = [];

function ringbackRow(s) {
  const open = s.open_messages || [];
  const last = s.last_call;
  return `
    <div class="rbhit" data-site="${s.id}">
      <div class="row-between">
        <div><strong>${esc(s.name)}</strong>
          <small>${esc(s.city || '')}${s.phone ? ` · ${esc(fmtPhone(s.phone))}` : ''}${
  s.prescribers > 1 ? ` · ${countOf(s.prescribers, 'contact')}` : ''}</small></div>
        <span class="chip">${esc(s.tier || '')}</span>
      </div>
      ${s.router ? `<p class="sub rbrouter">Routes ${T.referrals} here:
        <strong>${esc(s.router.name)}</strong>${
  s.router.role ? ` · ${esc(s.router.role)}` : ''}${
  s.router.phone ? ` · ${esc(fmtPhone(s.router.phone))}` : ''}</p>` : ''}
      ${last ? `<p class="sub">Last: ${esc(OUTCOME_LABEL[last.outcome] || last.outcome)}
        ${esc(fmtDate(last.called_at))}${last.who ? ` · ${esc(last.who)}` : ''}${
  last.note ? ` — ${esc(String(last.note).slice(0, 120))}` : ''}</p>` : ''}
      ${open.length ? `
        <p class="sub"><strong>${plural(open.length, 'message')} we left, nothing back
          yet.</strong> Pick the one they are returning:</p>
        <div class="rbmsgs">${open.map((m) => `
          <button class="btn ghost sm" data-answer="${m.id}" data-site="${s.id}">
            ${esc(fmtDate(m.called_at))}${m.who ? ` · ${esc(m.who)}` : ''}${
  m.note ? ` — ${esc(String(m.note).slice(0, 60))}` : ''}</button>`).join('')}
        </div>`
    : '<p class="sub">No message outstanding — log it as an ordinary call.</p>'}
      <button class="btn ghost sm" data-answer="" data-site="${s.id}">
        ${open.length ? 'None of these' : `Open this ${T.office}`}</button>
    </div>`;
}

async function ringbackSearch(q) {
  const out = document.getElementById('rbOut');
  if (!out) return;
  if (q.trim().length < 3) { out.innerHTML = ''; RB_HITS = []; return; }
  let d;
  try { d = await api.get(`/api/calls/incoming?q=${encodeURIComponent(q)}`); } catch (e) {
    out.innerHTML = `<p class="sub">${esc(e.message)}</p>`; return;
  }
  RB_HITS = d.sites || [];
  out.innerHTML = RB_HITS.length
    ? RB_HITS.map(ringbackRow).join('')
    : '<p class="sub">Nothing matches. Try fewer digits, or part of the name.</p>';

  out.querySelectorAll('button[data-answer]').forEach((btn) => {
    btn.onclick = () => {
      const siteId = Number(btn.dataset.site);
      const answers = btn.dataset.answer ? Number(btn.dataset.answer) : null;
      // Hand off to the ordinary logging screen, with the direction and the
      // message already set. One form, not two: a caller should not have to
      // learn a second way of writing a call down.
      jumpInbound(siteId, { direction: 'in', answers_call_id: answers })
        .catch((e) => toast(e.message));
      const box = document.getElementById('rbQ');
      if (box) { box.value = ''; }
      out.innerHTML = '';
    };
  });
}

function mountRingback() {
  const box = document.getElementById('rbQ');
  const wrap = document.getElementById('ringback');
  if (!box || !wrap) return;
  wrap.hidden = false;
  box.addEventListener('input', () => {
    clearTimeout(RB_TIMER);
    // Never swallowed. A search box that silently does nothing when its
    // render throws is indistinguishable from a practice we have no record
    // of, and that is the one wrong answer a caller on the phone cannot
    // afford to be given.
    RB_TIMER = setTimeout(() => ringbackSearch(box.value).catch((e) => {
      const out = document.getElementById('rbOut');
      if (out) out.innerHTML = `<p class="sub">${esc(e.message || String(e))}</p>`;
    }), 180);
  });
}

/**
 * Put a practice in front of the caller now, whatever the queue thought.
 *
 * The returning practice may not be in this caller's queue at all — it may
 * be somebody else's list, or already called today, or nowhere near the top.
 * None of that matters when they are on the line.
 *
 * INBOUND holds what the ordinary log form needs to know: that this call
 * came in, and which message it answers. It is cleared the moment the call
 * is logged, so the next practice off the queue is an ordinary outbound one
 * again — getting that wrong would mark a whole afternoon as inbound.
 */
let INBOUND = null;

async function jumpInbound(siteId, how) {
  // A practice already in this caller's list is reordered, not replaced: the
  // queue keeps its own item and the caller carries on down the list
  // afterwards. Only a practice that is not in the list at all needs one
  // built, and the server builds it, in the same shape as every other item,
  // so the log form knows what is still worth asking.
  INBOUND = how || null;
  const inList = QUEUE.findIndex((x) => x.site_id === siteId) >= 0;
  if (inList) {
    JUMPED = null;
    VIEW = 'queue';
    jumpTo(siteId);
    return;
  }
  const r = await api.get(`/api/calls/item/${siteId}`);
  JUMPED = { ...r.item, why: 'they rang us' };
  VIEW = 'queue';
  closeDetail();
  renderDialer(); renderQueue();
  const d = document.getElementById('dialer');
  if (d) d.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function clearJump() { JUMPED = null; INBOUND = null; }
