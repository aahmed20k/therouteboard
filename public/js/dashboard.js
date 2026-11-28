// The manager's morning, in the order a morning actually goes.
//
// The old page was ordered by how it got built: activity tiles, charts, a
// coverage table, a table per role, referrals, an attribution table, top
// targets. Seven blocks of history and one block — buried behind the heading
// "Nothing has stopped moving" — that asked for a decision.
//
// So it reads top to bottom as the questions a manager has at nine in the
// morning:
//
//   1  follow ups                     the only block that needs a decision
//   2  today                          who is out, and how far through
//   3  this month                     referrals against the target
//   4  the last thirty days           calls and visits, a line per person
//   5  what the phones have established what calls turned into
//
// Follow-ups replaced the Stuck list rather than sitting beside it. Stuck only
// ever showed a commitment after it had gone wrong; this shows every
// outstanding commitment, overdue first, and lets a manager put a name against
// each one. A practice that stopped moving is still in there — it is one kind
// of follow-up, not a separate genre of problem.
//
// Two blocks are deliberately gone. "Where to go next" moved into Review,
// under the overall analysis, where a ranking belongs next to the numbers that
// justify it; "The record" was history nobody acted on from here, and all of
// it is in Review by person. A dashboard is for deciding, not for reading.

const TARGET_LOW = 10, TARGET_HIGH = 12;

// Folding the history away.
//
// Six sections on one scroll, and only the first three are things to do
// today. The rest is how the month is going, which is worth having and is not
// worth scrolling past every morning to reach the thing with a deadline.
//
// So the backward-looking four fold, and whether they are folded is
// remembered against the person rather than the browser: a manager who shuts
// them on Monday means it on Tuesday, and on their phone as well as their
// desk. The blocks that need a decision do not fold at all — a dashboard
// whose actionable half can be hidden is one people stop opening.
//
// Open by default. Somebody who has never folded anything should see the
// whole page, not discover later that half of it existed.
let SHUT = [];

function foldable(key, html) {
  if (!html) return '';
  // The section's own <h2> becomes the summary, so the page reads the same
  // folded or not — no second row of headings, no "Show more" to hunt for.
  const m = /^\s*<h2 class="sec([^"]*)"[^>]*>([\s\S]*?)<\/h2>/.exec(html);
  if (!m) return html;
  const title = m[2];
  const rest = html.slice(m[0].length);
  const shut = SHUT.includes(key);
  return `<details class="dashfold" data-fold="${key}"${shut ? '' : ' open'}>
    <summary><h2 class="sec secgap">${title}</h2></summary>
    <div class="dashfold-body">${rest}</div>
  </details>`;
}

function wireFolds() {
  for (const el of document.querySelectorAll('[data-fold]')) {
    el.addEventListener('toggle', async () => {
      const key = el.dataset.fold;
      const next = el.open ? SHUT.filter((k) => k !== key) : [...new Set([...SHUT, key])];
      if (next.join() === SHUT.join()) return;
      SHUT = next;
      // Saved quietly. Failing to remember a fold is not worth a message in
      // front of somebody — the page is already in the state they asked for,
      // and it will simply be open again next time.
      try { await api.put('/api/me/prefs', { shut_blocks: SHUT }); } catch (e) { /* no-op */ }
    });
  }
  // Charts inside a section that starts folded have no width to draw at, so
  // they size themselves the first time it is opened.
  const charts = document.querySelector('[data-fold="charts"]');
  if (charts) charts.addEventListener('toggle', () => { if (charts.open) sizeCharts(); });
}

// Who the follow-ups can be handed to. Fetched once, because the list of
// people changes about as often as somebody is hired.
let PEOPLE = [];

// The whole page is one render, so refreshing it is the same function again.
async function draw() {
  SHUT = (ME && ME.prefs && ME.prefs.shut_blocks) || [];
  const [d, followups, who, stage] = await Promise.all([
    api.get('/api/dashboard'),
    // The block that needs a decision comes first on the page, so it is
    // fetched alongside rather than after. A failure here must not cost the
    // whole dashboard.
    api.get(`/api/followups${FU_SHOW_ASSIGNED ? '?assigned=1' : ''}`)
      .catch(() => ({ total: 0, items: [], by_kind: {}, kinds: {} })),
    // Who has what, today and tomorrow. An owner can read this too. A
    // failure here costs this one block, not the page.
    api.get('/api/whohas').catch(() => ({ people: [] })),
    // Where the practices stand. Its own request so that a failure costs
    // this one block rather than the page, like the two above it.
    api.get('/api/stages/summary').catch(() => null),
  ]);
  // Only a manager can hand work out, and only a manager can read the user
  // list — so an owner never asks for it and never sees a 403 in the console.
  if (can('plan:write') && !PEOPLE.length) {
    PEOPLE = (await api.get('/api/users').catch(() => []))
      .filter((u) => u.active && u.role !== 'owner');
  }
  const cov = d.coverage, call = d.calling || {};
  const callable = Math.max(0, cov.sites - (cov.off_limits || 0));
  setText(document.getElementById('sub'), [
    `${plural(cov.sites, 'active site')}`,
    `${cov.tier_a} tier A`,
    `${cov.confirmed} confirmed by phone`,
    cov.leads ? `${countOf(cov.leads, 'office')} worth a visit` : null,
  ].filter(Boolean).join(' · '));

  const days = (d.series || []).map((r) => r.day);
  const col = (k) => (d.series || []).map((r) => r[k]);

  setHTML(document.getElementById('body'), [
    // Who has what first. Everything else on this page is something to read;
    // an exec with nothing tomorrow is something to do, and it has a deadline
    // of about four in the afternoon.
    whoHasBlock(who),
    followupsBlock(followups),
    todayBlock(d, call),
    foldable('week', weekBlock(d.week)),
    foldable('month', monthBlock(d)),
    foldable('charts', chartsBlock(days, col, d.series_by_person || [])),
    foldable('phones', phonesBlock(d.outcomes || {}, cov)),
    foldable('stages', stagesBlock(stage)),
  ].join(''));
  wireFolds();
  // The charts draw themselves at the width they are actually shown at, which
  // is only knowable once they are in the page.
  sizeCharts();
  // Drawing them changed the subtree, so tell setHTML this is what the page
  // is meant to look like now — otherwise every refresh would find the
  // element different from what it last wrote and rebuild the lot.
  markHTML(document.getElementById('body'));
}

// --- 1. follow ups -----------------------------------------------------------
//
// An empty list is the target, and it should look like one: a line of green
// that takes a second to read. It used to be a full heading and a paragraph —
// the largest thing on the page said that nothing had happened.

// Take a practice off the call list it has been sitting on. The row is
// inside a link to the Call lists screen, so the click has to be caught
// before the navigation it is sitting on top of.
async function liftAssignment(siteIds, owner, btn) {
  const n = siteIds.length;
  const what = n === 1 ? `this ${T.office}` : `all ${n} of these ${T.offices}`;
  if (!confirm(`Take ${what} off ${owner}'s call list?`
    + ' They go back in the pool for anybody to pick up, and nothing about them is lost.')) return;
  btn.disabled = true;
  try {
    await api.post('/api/calls/assign', { site_ids: siteIds, user_id: null });
    await draw();
    toast(n === 1 ? `Taken off ${owner}'s list` : `${n} taken off ${owner}'s list`);
  } catch (e) { toast(e.message); btn.disabled = false; }
}

document.addEventListener('click', (e) => {
  // One person's whole overdue batch. Handed out together, due together,
  // overdue together — undoing that one row at a time is eight decisions
  // about what was one decision.
  const all = e.target.closest('[data-liftall]');
  if (all) {
    e.preventDefault();
    e.stopPropagation();
    liftAssignment(all.dataset.liftall.split(',').map(Number), all.dataset.owner, all);
    return;
  }
  const b = e.target.closest('[data-lift]');
  if (!b) return;
  e.preventDefault();
  e.stopPropagation();
  liftAssignment([Number(b.dataset.lift)], b.dataset.owner, b);
});

/**
 * One line per person who has more than one practice overdue on their list.
 *
 * A manager hands somebody a batch, the batch goes past its due date, and
 * every practice in it turns up here on the same day — which is the shape of
 * one decision, not eight. Taking them off individually makes a manager
 * confirm the same thing eight times, and the eighth confirmation is read
 * about as carefully as you would expect.
 */
function liftAllRows(items) {
  const byOwner = new Map();
  for (const i of items) {
    if (!i.can_unassign || !i.owner_id) continue;
    if (!byOwner.has(i.owner_id)) byOwner.set(i.owner_id, { owner: i.owner, ids: [] });
    byOwner.get(i.owner_id).ids.push(i.site_id);
  }
  return [...byOwner.values()]
    .filter((g) => g.ids.length > 1)
    .map((g) => `<p class="liftall"><button data-liftall="${g.ids.join(',')}"
        data-owner="${esc(g.owner)}">Take all ${g.ids.length} off ${esc(g.owner)}'s list</button></p>`)
    .join('');
}

// How many rows before the list stops being a list and starts being a wall.
const FOLLOWUP_ROWS = 14;

/** The chip at the front of a row: how late it is, or when it is due. */
function dueChip(i) {
  if (i.overdue_days > 0) {
    return `<span class="chip ${i.overdue_days >= 14 ? 'over' : 'warn'}">${
      plural(i.overdue_days, 'day')}</span>`;
  }
  if (!i.due_on) return '<span class="chip">no date</span>';
  const today = todayBiz();
  if (i.due_on === today) return '<span class="chip warn">today</span>';
  return `<span class="chip">${esc(fmtDate(i.due_on))}</span>`;
}

/**
 * Follow-ups: everything outstanding, overdue first, each one assignable.
 *
 * The tick boxes and the person picker are one control, not two: a manager
 * looking at this is deciding who does a batch of things, and making them
 * confirm each row separately is how a list of fourteen becomes a list of
 * fourteen nobody touches.
 */
// Items handed to somebody are off this list by default — see followups.js.
// The link back to them is kept in view, because "where did it go" is the
// first thing anybody asks the first time one disappears.
let FU_SHOW_ASSIGNED = false;

function assignedLink(f) {
  if (!f.assigned) return '';
  return `<button class="link sm" id="fuAssigned">${FU_SHOW_ASSIGNED
    ? 'Hide the ones already handed out'
    : `${f.assigned} handed to somebody — show`}</button>`;
}

// The two decisions that are not "give it to somebody".
//
// A follow-up a manager cannot act on today has three honest endings: put it
// back in the pool flagged so the next route for its cluster picks it up,
// hand it to a person by name, or say out loud that nobody is going. Only the
// middle one was on this screen, so the other two were reached by going to
// Assign, finding the practice in a different list, and acting there — which
// is why follow-ups accumulated.
//
// Not on every kind. "Priority next time" and "Dismiss" are decisions about
// whether a practice gets visited, and most of this list is not that: a call
// back is a promise a caller made, a booked visit is an appointment somebody
// at the practice agreed to, and "dismiss" against either of those would mean
// something quite different from what it says. These three are the ones where
// the answer really is about a future route.
const ROUTE_DECISIONS = new Set(['revisit', 'stuck', 'email']);

async function leadDecision(siteId, action, btn, reason) {
  btn.disabled = true;
  try {
    await api.post(`/api/leads/${siteId}/action`, { action, reason });
    await draw();
    toast(action === 'priority'
      ? 'Flagged for the next route in its cluster.'
      : 'Noted, and off the list.');
  } catch (err) { toast(err.message); btn.disabled = false; }
}

document.addEventListener('click', (e) => {
  const pri = e.target.closest('[data-fupri]');
  if (pri) { leadDecision(Number(pri.dataset.fupri), 'priority', pri); return; }

  const drop = e.target.closest('[data-fudrop]');
  if (!drop) return;
  const site = Number(drop.dataset.fudrop);
  const name = drop.dataset.funame || `this ${T.office}`;
  // A reason, because "we decided not to bother with this practice" is a fair
  // thing to be asked about in six months, and the server refuses a dismissal
  // without one anyway.
  openSheet(`<div class="eyebrow">Dismiss</div>
    <h3>Why are we leaving ${esc(name)}?</h3>
    <label class="f"><span class="eyebrow">A few words — this is kept</span>
      <input id="fuwhy" maxlength="300" placeholder="e.g. closed, or nothing we supply is prescribed here"></label>
    <div class="sheet-actions">
      <button class="btn ghost" data-close>Cancel</button>
      <button class="btn blue" id="fudo">Dismiss</button>
    </div>`);
  const go = document.getElementById('fudo');
  if (!go) return;
  go.onclick = () => {
    const why = (document.getElementById('fuwhy') || {}).value || '';
    if (!why.trim()) { toast('Say why, however briefly.'); return; }
    closeSheet();
    leadDecision(site, 'dismissed', go, why.trim());
  };
});

function followupsBlock(f) {
  if (!f.total) {
    return `<div class="needs is-clear"><p>✓ Nothing outstanding — every call back,
      booked visit, revisit and ${T.referral} has a date that has not passed.
      ${assignedLink(f)}</p></div>`;
  }
  const mine = can('plan:write');
  const kinds = f.kinds || {};
  const rows = (f.items || []).slice(0, FOLLOWUP_ROWS).map((i) => {
    const who = i.assigned_to_name
      ? `<span class="who">${esc(i.assigned_to_name)}</span>`
      : `<span class="who none">${esc((kinds[i.kind] || {}).role === 'manager' ? 'You'
        : `any ${(kinds[i.kind] || {}).role || 'one'}`)}</span>`;
    return `
    <div class="nrow fu" data-key="${esc(i.item_key)}">
      ${mine ? `<label class="pick"><input type="checkbox" class="fupick"
        value="${esc(i.item_key)}" aria-label="Pick ${esc(tidyName(i.name))}"></label>` : ''}
      ${dueChip(i)}
      <a class="nm" href="${esc(i.link)}"><strong>${esc(tidyName(i.name))}</strong>
        <small>${esc(i.why)}</small></a>
      <span class="eyebrow">${esc((kinds[i.kind] || {}).label || i.kind)}${who}${
  mine && i.can_unassign ? `<button class="liftasg" data-lift="${i.site_id}"
          data-owner="${esc(i.owner_id ? (i.assigned_to_name || 'them') : 'them')}"
          >Take off their list</button>` : ''}</span>
      ${mine && i.site_id && ROUTE_DECISIONS.has(i.kind) ? `<span class="fuacts">
        <button class="btn ghost sm" data-fupri="${i.site_id}">Priority next time</button>
        <button class="btn ghost sm" data-fudrop="${i.site_id}"
          data-funame="${esc(tidyName(i.name))}">Dismiss</button>
      </span>` : ''}
    </div>`;
  }).join('');

  // The picker is hidden until something is ticked: an empty "assign to" bar
  // sitting over the list all day is a control that looks broken.
  const bar = mine ? `
    <div class="fubar" id="fubar" hidden>
      <span id="fucount">0 picked</span>
      <select id="fuwho" aria-label="Who should do these">
        <option value="">Assign to…</option>
        ${PEOPLE.map((u) => `<option value="${u.id}">${esc(u.name)} · ${esc(u.role)}</option>`).join('')}
        <option value="none">— nobody, put it back —</option>
      </select>
      <button class="btn blue" id="fugo">Assign</button>
    </div>` : '';

  return `<div class="needs is-stuck">
    <h3>Follow ups — ${f.total}${f.overdue ? ` · ${f.overdue} overdue` : ''}</h3>
    ${mine ? liftAllRows(f.items || []) : ''}
    ${bar}
    ${rows}
    <p class="footnote" style="margin:10px 0 0">${
  f.total > FOLLOWUP_ROWS ? `${f.total - FOLLOWUP_ROWS} more. ` : ''}Call backs we promised,
      visits ${T.a_office} booked, revisit dates a rep set, ${T.referrals} to chase, addresses to
      fix and anything that has stopped moving. An item leaves on its own once the
      call is logged or the visit happens, and leaves this list as soon as it is
      handed to somebody. ${assignedLink(f)}</p>
  </div>`;
}

// --- picking and assigning ---------------------------------------------------
document.addEventListener('change', (e) => {
  if (!e.target.classList || !e.target.classList.contains('fupick')) return;
  const picked = [...document.querySelectorAll('.fupick:checked')];
  const bar = document.getElementById('fubar');
  if (!bar) return;
  bar.hidden = picked.length === 0;
  setText(document.getElementById('fucount'),
    `${picked.length} picked`);
});

document.addEventListener('click', (e) => {
  if (!e.target.closest('#fuAssigned')) return;
  FU_SHOW_ASSIGNED = !FU_SHOW_ASSIGNED;
  draw().catch((err) => toast(err.message));
});

document.addEventListener('click', async (e) => {
  if (!e.target.closest('#fugo')) return;
  const sel = document.getElementById('fuwho');
  const keys = [...document.querySelectorAll('.fupick:checked')].map((n) => n.value);
  if (!keys.length) return;
  if (!sel.value) { toast('Pick who should do these first.'); return; }
  const btn = e.target.closest('#fugo');
  btn.disabled = true;
  try {
    await api.post('/api/followups/assign', {
      item_keys: keys,
      user_id: sel.value === 'none' ? null : Number(sel.value),
    });
    const name = sel.value === 'none' ? 'nobody'
      : (PEOPLE.find((u) => String(u.id) === sel.value) || {}).name;
    await draw();
    toast(keys.length === 1 ? `Assigned to ${name}` : `${keys.length} assigned to ${name}`);
  } catch (err) { toast(err.message); btn.disabled = false; }
});

// --- 2. who has what ---------------------------------------------------------
//
// Today and tomorrow, a line per person, whether or not they have a route.
//
// This block used to list the routes that exist, which answers a different
// question. "Is tomorrow covered" could only be read as an absence — by
// noticing that somebody was not in a list — and nobody notices an absence.
// A rep with nothing tomorrow now says so, in words, with the one link that
// fixes it.
//
// Tomorrow is the next working day, worked out on the server: on a Friday the
// question is about Monday, and a dashboard that spent every weekend asking
// who was covering Saturday would be right and useless.

// What a day amounts to, in the fewest words that are still true.
function dayState(day) {
  if (!day || !day.plan_id) return { chip: 'none', label: 'No route' };
  if (!day.stops) return { chip: 'none', label: 'Route with no stops' };
  const left = day.stops - day.done - day.skipped;
  if (!left) {
    return {
      chip: 'done',
      label: day.skipped ? `Done · ${day.skipped} skipped` : 'Done',
    };
  }
  // Arriving somewhere is the usual proof a day has begun, but it is not the
  // only one: a stop answered for — done or skipped — says the rep is out,
  // whether or not an arrival was ever recorded against it. Without this a
  // day with four stops done could still read "not started" beside a progress
  // bar that was plainly not at zero.
  if (!day.started && !day.done && !day.skipped) {
    return { chip: '', label: `${plural(day.stops, 'stop')}, not started` };
  }
  return { chip: 'open', label: `${day.done} of ${plural(day.stops, 'stop')} done` };
}

function whoHasBlock(w) {
  const people = (w && w.people) || [];
  const today = (w && w.today) || todayBiz();
  const tomorrow = (w && w.tomorrow) || today;
  const mine = can('plan:write');

  if (!people.length) {
    return `<h2 class="sec" style="margin-top:0">Who has what</h2>
      <div class="empty"><p>No account execs yet. Add one under
      <a href="/manage?view=people">People</a>.</p></div>`;
  }

  // One cell per day. A route links to the route; a missing one links to the
  // screen that builds it, carrying the date and the person — a manager who
  // has just been told Sam has nothing on Monday should not then have to tell
  // Assign who and when.
  const cell = (p, date, when) => {
    const day = p.days[date] || null;
    const st = dayState(day);
    const extra = day && day.plan_id ? [
      day.booked ? `${day.booked} booked` : null,
      day.carried ? `${day.carried} carried over` : null,
    ].filter(Boolean).join(' · ') : '';
    if (!day || !day.plan_id) {
      // Today and tomorrow read differently because only one of them can be
      // fixed. By mid-afternoon "needs a route today" is an instruction
      // nobody can carry out, and a button offering to build one is a button
      // that wastes the press — so today states the fact and tomorrow asks
      // for the decision.
      const isToday = date === today;
      return `<div class="wh-day is-none${isToday ? ' is-past' : ''}">
        <span class="eyebrow">${esc(when)}</span>
        <strong>${isToday ? 'No route today' : `Needs a route ${esc(when.toLowerCase())}`}</strong>
        ${mine && !isToday ? `<a class="btn blue sm"
          href="/assign?date=${esc(date)}&user_id=${p.user_id}">Assign</a>` : ''}
      </div>`;
    }
    const pct = day.stops ? Math.round(((day.done + day.skipped) / day.stops) * 100) : 0;
    return `<a class="wh-day" href="/route?user_id=${p.user_id}&date=${esc(date)}">
      <span class="eyebrow">${esc(when)}${day.area ? ` · ${esc(day.area)}` : ''}</span>
      <strong>${esc(st.label)}</strong>
      <span class="bar"><i style="width:${pct}%"></i></span>
      ${extra ? `<span class="eyebrow">${esc(extra)}</span>` : ''}
    </a>`;
  };

  const rows = people.map((p) => `
    <div class="wh-row">
      <span class="wh-who"><strong>${esc(p.name)}</strong></span>
      ${cell(p, today, 'Today')}
      ${cell(p, tomorrow, tomorrow === today ? 'Today' : 'Tomorrow')}
    </div>`).join('');

  // Said once, under the rows, rather than on every line that has no route.
  const short = people.filter((p) => !(p.days[tomorrow] || {}).plan_id).length;

  return `<h2 class="sec" style="margin-top:0">Who has what</h2>
    <div class="whohas" id="whohas">${rows}</div>
    ${short ? `<p class="footnote">${short === 1 ? 'One exec has' : `${short} execs have`}
      nothing for ${tomorrow === today ? 'today' : 'tomorrow'} yet.</p>` : ''}`;
}

// --- 3. today's figures ------------------------------------------------------
//
// The day's numbers, each one a way through to the screen it came from.
function todayBlock(d, call) {

  // Every figure goes somewhere. A dashboard whose numbers cannot be opened is
  // decoration — and the way through was styled as a caption, which is why
  // nobody pressed it.
  const tile = (n, label, href, go) => `
    <a href="${href}"><span class="kpi-n">${n}</span>
      <span class="eyebrow">${label}</span>
      <span class="go">${go} →</span></a>`;

  // Not "Today": every figure in here is a seven-day one, and with a real
  // week block underneath it the heading was reading as a contradiction.
  return `<h2 class="sec secgap">The last 7 days</h2>
    <div class="kpi" style="margin-top:var(--s3)">
      ${tile(d.activity.visits_7, 'Visits, last 7 days', '/review', 'Who did what')}
      ${tile(call.calls_7 || 0, 'Calls, last 7 days', '/calls', 'The phones in detail')}
      ${tile(d.coverage.leads || 0, `${T.Offices} worth a visit`, '/assign', 'Put them on a route')}
      ${tile(d.activity.at_address_pct == null ? '—' : `${d.activity.at_address_pct}%`,
    'Check-ins at the address', '/map', 'Where they went')}
    </div>`;
}

// --- this week so far --------------------------------------------------------
//
// Four figures, and only the third is a reproach. A stop skipped with nothing
// written in the reason box is the one thing on this screen that somebody has
// to go and ask about — a rep who ran out of time and said so is fine, and a
// rep who tapped Skip and drove on is a conversation. The others say whether
// the week is happening at all.
//
// Monday to today, not the last seven days: a manager asking how this week is
// going on a Tuesday does not mean "since last Wednesday", and a rolling
// window makes every Monday morning look like a week's work gone missing.
function weekBlock(w) {
  if (!w) return '';
  const planned = Number(w.planned || 0);
  const done = Number(w.done || 0);
  const undone = Number(w.left_undone || 0);
  const refs = Number(w.referrals || 0);
  const linked = Number(w.referrals_linked || 0);

  const tile = (n, label, sub, href, go, bad) => `
    <a href="${href}" class="${bad ? 'is-bad' : ''}">
      <span class="kpi-n">${n}</span>
      <span class="eyebrow">${label}</span>
      ${sub ? `<span class="eyebrow">${sub}</span>` : ''}
      <span class="go">${go} →</span></a>`;

  return `<h2 class="sec secgap">This week so far</h2>
    <div class="kpi">
      ${tile(planned ? `${done}/${planned}` : '—', 'Stops done',
    planned ? `${Math.round((done / planned) * 100)}% of what was planned`
      : 'nothing planned this week', '/assign', 'The week\u2019s routes')}
      ${tile(undone, 'Left undone', undone
    ? 'nobody went, and nothing was said' : 'every stop was answered for',
  '/review', 'Whose days', undone > 0)}
      ${tile(Number(w.calls || 0), 'Calls logged', '', '/calls', 'The phones')}
      ${tile(refs, `${T.Referrals}`, refs
    ? `${linked} with a visit or call behind ${linked === 1 ? 'it' : 'them'}`
    : 'none yet', '/review', 'What led to them')}
    </div>`;
}

// --- 3. this month -----------------------------------------------------------
//
// A bar with the target drawn on it, not a twelve-row table in which this
// month is one row among eleven that are over.
function monthBlock(d) {
  const refs = d.referrals_by_month || [];
  const now = new Date();
  const key = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const row = refs.find((r) => r.month === key);
  const n = row ? row.n : 0;
  const prev = refs[refs.indexOf(row) - 1];
  const pct = Math.min(100, Math.round((n / TARGET_HIGH) * 100));
  const lowAt = Math.round((TARGET_LOW / TARGET_HIGH) * 100);

  return `<h2 class="sec secgap">This month</h2>
    <div class="kpi few">
      <div>
        <div class="bar2-l"><span class="eyebrow">${esc(fmtMonth(key))}</span>
          <span class="eyebrow">target ${TARGET_LOW}–${TARGET_HIGH}</span></div>
        <span class="bar2-n">${n}</span>
        <div class="bar2 ${n >= TARGET_LOW ? 'is-ahead' : 'is-behind'}">
          <i style="width:${pct}%"></i><span class="tick" style="left:${lowAt}%"></span></div>
        <span class="eyebrow">${n >= TARGET_LOW ? 'at or past the target'
    : `${TARGET_LOW - n} more to reach the bottom of the range`}${
  prev ? ` · ${prev.n} in ${esc(fmtMonth(prev.month))}` : ''}</span>
      </div>
    </div>`;
}

// --- 4. the last thirty days -------------------------------------------------
//
// A line per person, because the aggregate answered the wrong question. Two
// reps averaging four visits a day and one rep doing eight while the other
// does nothing draw exactly the same line, and only one of those is a problem
// a manager can do anything about.
//
// Still two charts, never one with two y-axes: calls run an order of magnitude
// above visits, and a shared axis between them can be made to tell any story
// at all.
//
// Deliberately NOT split by person: referrals. Crediting individuals with
// referral counts is the shape the Anti-Kickback Statute is about, and the
// rule is set out at the top of src/attribution.js. That chart stays whole.

/**
 * Turn the per-person rows into chart series, capped at the palette.
 *
 * A seventh person does not get a seventh colour — the palette is six and the
 * rest sum into one line. Seven lines over thirty days is a plaid, and the
 * seventh colour would be the one nobody can tell from the third.
 */
function peopleSeries(people, key) {
  const active = people
    .filter((p) => p[key].some((n) => n > 0))
    .sort((a, b) => b[key].reduce((x, y) => x + y, 0) - a[key].reduce((x, y) => x + y, 0));
  if (active.length <= CHART_SERIES_MAX) {
    return active.map((p) => ({ label: p.name, values: p[key] }));
  }
  const shown = active.slice(0, CHART_SERIES_MAX - 1);
  const rest = active.slice(CHART_SERIES_MAX - 1);
  const summed = rest[0][key].map((_, i) => rest.reduce((a, p) => a + p[key][i], 0));
  return [
    ...shown.map((p) => ({ label: p.name, values: p[key] })),
    { label: `${rest.length} others`, values: summed },
  ];
}

function chartsBlock(days, col, people) {
  const calls = peopleSeries(people, 'calls');
  const visits = peopleSeries(people, 'visits');
  // With nobody's name against anything — a fresh install, or a quiet month —
  // fall back to the totals rather than drawing an empty pair of axes.
  const phone = calls.length ? calls : [{ label: 'Calls', values: col('calls') }];
  const road = visits.length ? visits : [{ label: 'Visits', values: col('visits') }];
  return `<h2 class="sec secgap">The last 30 days</h2>
    <div class="chartrow" style="margin-top:0">
      ${lineChart(days, phone, { title: 'On the phone' })}
      ${lineChart(days, road, { title: 'On the road' })}
    </div>`;
}

// --- 5. what the phones have established -------------------------------------
//
// This used to show three slow-moving totals — confirmed, worth a visit, warm
// — out of every practice worth calling. True, and nearly useless day to day:
// those numbers move by one or two a week, so the block looked identical every
// morning and people stopped reading it.
//
// What it shows now is what the last thirty days of calling actually produced.
// Not how many calls, which goes up when nothing is working: what the calls
// turned into. Two groups, because they are two different jobs — things that
// moved a practice forward, and things that mean the record itself is wrong
// and somebody has to fix it before anybody drives anywhere.
function phonesBlock(o, cov) {
  const calls = o.calls || 0;
  if (!calls) {
    return `<h2 class="sec secgap">What the calls led to</h2>
      <div class="empty"><p>No calls in the last 30 days.</p>
      <a class="btn blue" href="/assign">Hand out a call list</a></div>`;
  }
  const row = (label, n, href, note) => `
    <a class="orow" href="${esc(href)}">
      <span class="on">${n}</span>
      <span class="nm"><strong>${esc(label)}</strong><small>${esc(note)}</small></span>
    </a>`;

  return `<h2 class="sec secgap">What the calls led to</h2>
    <div class="alist och">
      ${row('Visits booked', o.appointments || 0, '/calendar',
    `${T.a_office} gave us a time`)}
      ${row('Worth a visit', o.worth_a_visit || 0, '/assign',
    'a rep would be welcome')}
      ${row('Call backs promised', o.callbacks || 0, '/dashboard',
    'on the follow-up list above')}
      ${row('Blocked at reception', o.blocked || 0, '/calls',
    'no further than the front desk')}
    </div>
    <h3 class="subsec">Bad records</h3>
    <div class="alist och">
      ${row('Wrong number', o.wrong_number || 0, '/sites?needs=phone',
    'does not reach them')}
      ${row('Wrong address', o.wrong_address || 0, '/sites?needs=addr',
    'off every route until it is fixed')}
      ${row('Asked not to be called', o.refused || 0, '/sites?state=do_not_call',
    'honoured permanently')}
    </div>
    <p class="footnote" style="margin:10px 0 0">${o.unanswered || 0} of
      ${plural(calls, 'call')} rang out or went to voicemail ·
      ${cov.confirmed || 0} ${T.offices} confirmed by phone in all.</p>`;
}

(async function init() {
  if (!await boot()) return;
  await draw();
  // An empty place for an optional feature. Renders nothing unless one
  // has registered into it; see RB.ext in common.js.
  RB.ext.into('ext-dashboard-sections', 'dashboard.sections', { page: 'dashboard' });
  // The follow-up list at the top is the reason this matters: a call back that
  // falls due, or a practice that goes overdue while the manager has the page
  // open, should not wait for a reload to say so.
  // The dashboard is sixteen queries and shows the shape of a month. It does
  // not need to ask again every five seconds.
  live(draw, { every: 30000 });
})().catch((e) => {
  setHTML(document.getElementById('sub'), '<div class="err">' + esc(e.message) + '</div>');
});

// ----------------------------------------------------- where they stand ---
//
// Counts per stage, what moved this week, and the two flags.
//
// A row of .kpi cards like the others on this page, so the dashboard keeps
// one shape. The counts link into the practice list filtered by stage, which
// is the thing a manager wants next: "twelve at Qualified" is interesting,
// "which twelve" is actionable.
function stagesBlock(st) {
  if (!st || !st.stages) return '';

  // No blurb on the tiles. Six of them with a sentence each wrapped to two
  // ragged rows and turned a glanceable row of numbers into a paragraph;
  // the stage names carry themselves, and the practice page explains them.
  const tiles = st.stages.map((s) => `<a href="/sites?stage=${s.n}">
      <span class="kpi-n">${s.count}</span>
      <span>${esc(s.label)}</span></a>`).join('');

  // Parked practices are counted apart from the six. They still hold the
  // stage they earned, so adding them into a column would double-count them
  // and make the row not add up to the list.
  const held = (st.held || []).reduce((a, h) => a + h.n, 0);

  const flagRow = (title, rows, line) => (rows.length ? `
    <h3 class="subsec">${esc(title)} — ${rows.length}</h3>
    <div class="alist och">${rows.slice(0, 8).map((r) => `<div class="arow">
      <span class="nm"><a href="/sites?q=${encodeURIComponent(r.name)}">${
  esc(tidyName(r.name))}</a><small>${esc(r.city || '')}${
  r.assigned_name ? ' · ' + esc(r.assigned_name) : ''}</small></span>
      <span class="tel">${esc(line(r))}</span></div>`).join('')}</div>
    ${rows.length > 8 ? `<p class="footnote">and ${rows.length - 8} more</p>` : ''}` : '');

  return `<h2 class="sec secgap">Where the ${T.offices} stand</h2>
    <div class="kpi six" style="margin-top:var(--s3)">${tiles}</div>
    <p class="footnote">${st.moved_up.length
    ? `${countOf(st.moved_up.length, 'office')} moved up in the last ${
      plural(st.days, 'day')}.`
    : `Nothing moved up in the last ${plural(st.days, 'day')}.`}${
  held ? ` ${countOf(held, 'office')} parked — they keep the stage they reached.` : ''}</p>
    ${flagRow('Stalled', st.stalled, (r) => (r.stall.why === 'visits'
    ? `${r.stall.visits} visits, no further on`
    : `${r.stall.days}d at this stage`))}
    ${flagRow('Lapsed', st.lapsed, (r) => `${r.lapse.days}d since ${T.a_referral}`)}`;
}
