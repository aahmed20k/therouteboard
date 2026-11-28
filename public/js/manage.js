let OUTCOMES = {}, USERS = [], previewOk = false;

// A manager's screens used to be ten tabs on one page. They are four pages
// now — Assign, Map, Review and Manage — and this script serves three of
// them, because those views share helpers, state and a tab mechanism and
// splitting them apart would have meant copies of the same code.
//
// The Map is the exception and lives in manage-map.js, loaded by map.html
// instead of this file. It was the one part with no shared state in either
// direction, and keeping it here cost the map page 200KB it never ran and
// cost this file two outages: map setup running on a page with no map throws,
// and a throw inside init() silently kills every control registered after it.
//
// So every binding below still has to tolerate its element being on another
// page — three pages share this file — which is what $id and onId in
// common.js are for. A missing id has to be survivable, not fatal.

// Which view is on screen. The heartbeat asks, rather than keeping its own
// copy that can drift from the tabs.
function currentView() {
  const on = document.querySelector('.view.on');
  return on ? String(on.id).replace(/^v-/, '') : null;
}

function switchView(name) {
  document.querySelectorAll('nav.tabs button[data-view]').forEach((b) =>
    b.setAttribute('aria-current', String(b.dataset.view === name)));
  document.querySelectorAll('.view').forEach((v) => v.classList.toggle('on', v.id === 'v-' + name));
}

// ----------------------------------------------------------- who has what ---
//
// The strip at the top of Assign. Routes and call lists used to be assigned on
// two different tabs, so "is anybody short of work, and is anybody sitting on
// work they have not done" meant opening both and holding the first in your
// head. One line each, and the two jobs are read differently on purpose: a
// rep's problem is an empty diary ahead of them, a caller's is a list behind
// them that keeps growing.
async function loadOutstanding() {
  const el = $id('load');
  if (!el) return;
  const d = await api.get('/api/assign/outstanding');

  const rep = (r) => {
    // A manager with no route of their own is normal — they are not out
    // driving. Only a rep with an empty diary is a thing to act on.
    const empty = !r.stops_ahead && r.role === 'rep';
    // Today and tomorrow, named. The question this strip is read for is "who
    // is already booked", and the useful half of the answer is where: a
    // manager about to hand out Dayton needs to see that Dayton is covered
    // tomorrow, which a stop count cannot tell them.
    const day = (stops, zone, when) => {
      if (!stops) return `nothing ${when}`;
      const where = zone ? ` in ${zone}` : '';
      return `${stops} stop${stops === 1 ? '' : 's'}${where} ${when}`;
    };
    const line = !r.stops_ahead
      ? 'nothing booked from today on'
      : [
        r.stops_today
          ? `${r.done_today} of ${day(r.stops_today, r.zone_today, 'today')} done`
          : 'nothing today',
        day(r.stops_tomorrow, r.zone_tomorrow, 'tomorrow'),
        (r.last_day && r.stops_ahead > (r.stops_today + r.stops_tomorrow))
          ? `booked through ${fmtDate(r.last_day)}` : null,
      ].filter(Boolean).join(' · ');
    return `<div class="qrow">
      <span class="nm"><strong>${esc(r.name)}</strong><span class="where">${esc(line)}</span></span>
      <span class="tel">${empty
    ? '<span class="chip over">needs a route</span>'
    : (r.stops_ahead
      ? `<span class="chip done" title="Stops booked from today on">${
        plural(r.stops_ahead, 'stop')} ahead</span>` : '')}</span>
    </div>`;
  };

  const caller = (c) => {
    // A caller keeps the practices they are given, so "nothing left to call"
    // and "nothing on their list" are different states. Only the second one is
    // a problem a manager has to fix, so only that one goes red.
    const size = c.list_size == null ? c.outstanding : c.list_size;
    const line = [
      c.calls_today ? `${c.calls_today} called today` : 'no calls logged today',
      !size ? 'nothing on their list'
        : c.outstanding ? `${c.outstanding} of ${size} still to call`
          : `${size} on their list, all rung`,
      c.soonest_due ? `soonest due ${fmtDate(c.soonest_due)}` : null,
    ].filter(Boolean).join(' · ');
    return `<div class="qrow">
      <span class="nm"><strong>${esc(c.name)}</strong><span class="where">${esc(line)}</span></span>
      <span class="tel">${c.overdue
    ? `<span class="chip over">${c.overdue} overdue</span>`
    : (c.outstanding ? `<span class="chip a">${c.outstanding} to do</span>`
      : (size ? '<span class="chip done">list rung</span>'
        : '<span class="chip over">needs a list</span>'))}</span>
    </div>`;
  };

  // Only people whose job this is. A manager can log a visit when they cover
  // a day, which is why they are in the data at all — but a manager in the
  // "who has what" list reads as a rep with an empty diary, every day, for
  // ever. One who is actually out still appears.
  const reps = (d.reps || []).filter((r) => r.role === 'rep' || r.stops_ahead > 0);
  const rows = [...reps.map(rep), ...(d.callers || []).map(caller)].join('');
  setHTML(el, rows
    ? `<div class="card" style="margin-bottom:18px">
         <div class="eyebrow" style="margin-bottom:8px">Who is booked</div>
         <div class="alist">${rows}</div>
       </div>`
    : '');
}

// ------------------------------------------------------------- referrals ---
//
// The only screen in the app that answers "is any of this working". Everything
// else a manager reads measures effort: dials made, stops driven, boxes filled
// in. All of it can climb for a quarter while nothing comes out the other end.
//
// What this shows is what had been happening at each practice before a
// referral arrived — a visit, a call, or nothing. That is a correlation and it
// is labelled as one; see src/attribution.js for why it is deliberately not a
// per-person scoreboard.
async function loadReferrals() {
  const el = $id('revLoop');
  if (!el) return;
  const [s, recent] = await Promise.all([
    api.get('/api/referrals/summary?days=90'),
    api.get('/api/referrals'),
  ]);

  if (!s.referrals) {
    setHTML(el, `<div class="empty">
      <p>No ${T.referrals} logged in the last 90 days. Until they are, the ranking is
      working from the imported volume alone — who writes the most prescriptions
      anywhere, rather than who writes them to you.</p>
      <a class="btn blue" href="/intake">Log one</a></div>`);
    const sites = $id('revSites');
    if (sites) setHTML(sites, '');
    return;
  }

  const pct = Math.round((s.after_a_touch / s.referrals) * 100);
  const row = (label, n, tone) => (n ? `<div class="qrow">
      <span class="nm"><strong>${esc(label)}</strong>
        <span class="where">${n} of ${s.referrals}</span></span>
      <span class="tel"><span class="chip ${tone}">${Math.round((n / s.referrals) * 100)}%</span></span>
    </div>` : '');

  setHTML(el, `
    <div class="stats">
      <div><b>${s.referrals}</b><span class="eyebrow">in the last 90 days</span></div>
      <div><b>${pct}%</b><span class="eyebrow">followed a visit or a call</span></div>
      <div><b>${s.avg_days == null ? '—' : s.avg_days}</b><span class="eyebrow">days after, on average</span></div>
      <div><b>${s.practices}</b><span class="eyebrow">${T.offices} referring</span></div>
    </div>
    <div class="alist" style="margin-top:12px">
      ${row('Came in after a rep visited', s.after_a_visit, 'done')}
      ${row('Came in after a phone call', s.after_a_call, 'a')}
      ${row('Nothing from us preceded it', s.out_of_the_blue, '')}
    </div>
    ${s.buckets && s.buckets.length ? `
      <h3 style="margin:18px 0 6px;font-size:15px">How long after</h3>
      <div class="alist">${s.buckets.map((b) => `
        <div class="qrow"><span class="nm"><strong>${esc(b.bucket)}</strong></span>
          <span class="tel">${b.n}</span></div>`).join('')}</div>
      <p class="footnote">A cluster inside a fortnight is the shape to want: it means
        the visits and the calls are doing something. Spread evenly across two months
        and the timing is telling you nothing.</p>` : ''}
    ${s.out_of_the_blue ? `<p class="footnote">${s.out_of_the_blue} arrived with nothing
      before them inside ${s.window_days} days. Worth knowing rather than fixing — it
      usually means somebody refers for reasons the field program has nothing to do
      with, which is exactly what you want to find out before hiring another rep.</p>` : ''}
    <p class="footnote">This is what happened before each ${T.referral}, not proof of what
      caused it. ${T.A_referral} a few days after a visit probably followed it; one two
      months later may well have come anyway.</p>
    <div style="margin-top:12px"><a class="btn ghost sm" href="/intake">Log ${T.a_referral}</a></div>`);

  const sitesEl = $id('revSites');
  if (!sitesEl) return;
  setHTML(sitesEl, (s.sites || []).length ? `
    <table class="grid"><thead><tr>
      <th>${T.Office}</th><th class="num">${T.Referrals}</th><th class="num">After a visit or call</th>
      <th>Last one</th></tr></thead><tbody>${s.sites.map((x) => `<tr>
        <td class="wrap">${esc(tidyName(x.name))}${x.city ? ` <small style="color:var(--muted)">${esc(x.city)}</small>` : ''}</td>
        <td class="num">${x.referrals}</td>
        <td class="num">${x.after_a_touch} of ${x.referrals}</td>
        <td>${fmtDate(x.last_referral)}</td></tr>`).join('')}</tbody></table>
    <p class="footnote">${recent.length} logged in all.</p>`
    : '<div class="empty"><p>Nothing in this window.</p></div>');
}

// ---------------------------------------------------------------- routes ---
// Visits a caller booked that no route covers.
//
// The schedule builder keeps every appointment it can see when it runs; one
// booked afterwards lands nowhere, and the first anybody hears about it is
// the practice ringing to ask where the rep was. Where exactly one rep is
// already working that day in that zone, the answer is a tap.
async function loadLooseAppointments() {
  const el = document.getElementById('looseAppts');
  if (!el) return;
  const r = await api.get('/api/appointments/unrouted?days=14').catch(() => ({ items: [] }));
  const items = r.items || [];
  if (!items.length) { setHTML(el, ''); el.hidden = true; return; }
  el.hidden = false;
  // An alert, not a section. Somebody is expecting a rep on a day nobody is
  // going, and a heading halfway down a page of routes is not where that
  // belongs — it is the thing to fix before reading anything else here.
  setHTML(el, `<div class="needs">
    <h3>Booked, but on nobody's route — ${items.length}</h3>
    <p class="footnote" style="margin:0 0 var(--s2)">A caller agreed a time after these days
      were planned. The ${T.office} is expecting somebody.</p>
    ${items.map((a) => `
      <div class="nrow">
        <span class="chip over">${esc(fmtDate(`${a.date}T12:00:00Z`))} ${
  esc(fmtTime(`${a.date}T${a.time}:00`))}</span>
        <span class="nm"><strong>${esc(tidyName(a.name))}</strong>
          <small>${a.zone ? esc(a.zone) : 'no zone'}</small></span>
        ${a.add_to
    ? `<button class="btn blue sm" data-addappt="${a.add_to.plan_id}"
         data-site="${a.site_id}">Add to ${esc(String(a.add_to.rep).split(' ')[0])}'s route</button>`
    : a.options && a.options.length
      ? `<select class="panel-select" style="max-width:220px" data-apptpick="${a.site_id}">
           <option value="">Add to a route…</option>
           ${a.options.map((o) => `<option value="${o.plan_id}">${esc(o.rep)}</option>`).join('')}
         </select>`
      : `<button class="btn blue sm" data-planday="${esc(a.date)}"
           data-planzone="${esc(a.zone || '')}">Put a rep on ${esc(
  fmtDate(`${a.date}T12:00:00Z`).replace(/^\w+, /, ''))}</button>`}
      </div>`).join('')}</div>`);
}

// Stops that never happened, on routes whose day has finished.
//
// The practices are not lost — an unvisited stop never updates a site's
// last-visit date, so it stays due, and the builder only looks at stops from
// today onwards, so it will plan them again. The point of saying so is the
// pattern: one short day is weather, the same rep falling four stops short
// every week is a conversation, and neither was visible anywhere.
//
// Informational on purpose. There is no "add it back" button because there is
// nothing to add back — it is already in the pool, and a button implying
// otherwise would teach the opposite of what is true.
//
// There is a "seen it" button, which is a different thing. A notice nobody
// can clear only grows, and a number that only ever goes up stops being
// read: after a fortnight "Never visited — 15 stops" is wallpaper, which is
// the opposite of what a notice about a day falling short is for.
// Acknowledging changes nothing about the practices — it records that a
// person read it, and the day can be brought back.
let MISSED_SEEN = false;

// How many practices a recent day missed and nobody has got to since. Read
// beside the missed-stops block; see src/carryover.js for why it is worked
// out rather than stored.
let CARRYING = null;

async function loadMissedStops() {
  const el = document.getElementById('missedStops');
  if (!el) return;
  const r = await api.get(`/api/plans/missed?days=14${MISSED_SEEN ? '&seen=1' : ''}`)
    .catch(() => ({ items: [] }));
  // How many of them are actually carrying. Not the same number as the
  // stops listed below: a practice somebody got to another way, or that is
  // already on a route ahead, stops carrying — which is the outcome, and a
  // block that counted those as still owed would be nagging about work
  // already done.
  CARRYING = await api.get('/api/carryover')
    .then((c) => (c.carrying || []).length).catch(() => null);
  const items = r.items || [];
  const acked = Number(r.acked || 0);

  if (!items.length && !acked) { setHTML(el, ''); el.hidden = true; return; }
  el.hidden = false;

  const reopen = acked
    ? `<button class="link sm" id="missedSeen">${MISSED_SEEN
      ? 'Hide the ones already seen'
      : `${plural(acked, 'day')} acknowledged — show`}</button>`
    : '';

  if (!items.length) {
    setHTML(el, `<div class="needs">
      <h3>Nothing outstanding</h3>
      <p class="footnote" style="margin:0">Every short day in the last fortnight
        has been looked at. ${reopen}</p></div>`);
    return;
  }

  setHTML(el, `<div class="needs">
    <div class="row-between">
      <h3 style="margin:0">Never visited — ${plural(r.total, 'stop')}</h3>
      <button class="btn ghost sm" id="missedAckAll">Acknowledge all</button>
    </div>
    <p class="footnote" style="margin:var(--s2) 0">On routes whose day has finished.
      These ${T.offices} are carried: the next route built for their part of town
      picks them up <b>first</b>, ahead of a better-scoring ${T.office}, and the
      stop says which day it was missed on. Nothing needs doing here — it is
      worth knowing a day fell short. ${CARRYING == null ? ''
    : `<span class="carrynow">${CARRYING} ${
      CARRYING === 1 ? `${T.office} is` : `${T.offices} are`} carrying right now.</span>`}
      ${reopen}</p>
    ${items.map((d) => `
      <div class="nrow">
        <span class="chip over">${esc(fmtDate(`${d.date}T12:00:00Z`))}</span>
        <span class="nm"><strong>${esc(d.person)}</strong>
          <small>${d.done} of ${d.planned} done${d.skipped ? `, ${d.skipped} skipped` : ''} ·
            ${d.sites.map((x) => esc(tidyName(x.name))).join(', ')}</small></span>
        <a class="btn ghost sm" href="/review?day=${encodeURIComponent(d.date)}&person=${d.user_id}">See the day</a>
        <button class="btn ghost sm" data-ack="${d.plan_id}"
          data-acked="${d.acked_at ? '1' : ''}">${d.acked_at ? 'Put back' : 'Seen it'}</button>
      </div>`).join('')}</div>`);
}

async function loadRoutes() {
  await loadLooseAppointments().catch(() => {});
  await loadMissedStops().catch(() => {});
  const plans = await api.get('/api/plans');
  const el = document.getElementById('routeList');
  if (!plans.length) {
    setHTML(el, '<div class="empty"><p>No routes in the last 30 days.</p></div>');
    return;
  }
  // Forwards from today, because a route table is a diary and a diary reads
  // forwards. It used to come back newest-first, which put the eighteenth at
  // the top and today at the bottom of a list of fourteen past days.
  const today = todayBiz();
  const day = (p) => String(p.plan_date).slice(0, 10);
  const ahead = plans.filter((p) => day(p) >= today)
    .sort((a, b) => day(a).localeCompare(day(b)) || String(a.rep_name).localeCompare(b.rep_name));
  const past = plans.filter((p) => day(p) < today)
    .sort((a, b) => day(b).localeCompare(day(a)) || String(a.rep_name).localeCompare(b.rep_name));

  const table = (rows) => `<table class="grid cards"><thead><tr>
    <th>Date</th><th>Rep</th><th>Zone</th><th class="num">Stops</th>
    <th class="num">Done</th><th></th>
    </tr></thead><tbody>${rows.map((p) => `<tr${day(p) === today ? ' class="is-today"' : ''}>
      <td data-label="Date">${fmtDate(`${day(p)}T12:00:00Z`)}${day(p) === today
    ? ' <span class="chip open">today</span>' : ''}</td>
      <td data-label="Rep">${esc(tidyName(p.rep_name))}</td>
      <td data-label="Zone">${esc(p.zone || '—')}</td>
      <td class="num" data-label="Stops">${p.stops}</td>
      <td class="num" data-label="Done">${p.done}</td>
      <td class="act"><a class="btn ghost sm" href="#" data-routeopen="${esc(day(p))}"
        data-routerep="${p.rep_id}">Open</a></td>
    </tr>`).join('')}</tbody></table>`;

  setHTML(el, (ahead.length
    ? table(ahead)
    : '<div class="empty"><p>Nothing planned from today on.</p></div>')
    + (past.length ? `<details class="foldout" style="margin-top:var(--s3)">
        <summary>Earlier — ${plural(past.length, 'day')}</summary>
        <div style="margin-top:var(--s3)">${table(past)}</div>
      </details>` : ''));
}

// ------------------------------------------------------ one route, editable ---
//
// Before this a built route could be looked at on the rep's own screen and
// nothing else: to change one stop you rebuilt the day, which threw away every
// other decision already made about it. This is the whole route, in order,
// with a handle on each stop.
//
// Reordering is up and down arrows rather than dragging. Dragging is nicer on
// a desk and unusable on a phone held in one hand in a parking lot, which is
// where this gets opened when a practice rings to say they are shut.

let ROUTE = null;             // the plan on screen

function routeStopRow(s, i, n) {
  const settled = s.status !== 'pending';
  // Two practices in the same medical park are a walk, not a drive, and
  // "0.0 mi · 3 min" reads like something that failed to load.
  const leg = s.leg && s.leg.miles != null
    ? (s.leg.miles < 0.1 ? 'next door' : `${s.leg.miles.toFixed(1)} mi · ${s.leg.minutes} min`)
    : '';
  const where = [s.city, leg].filter(Boolean).join(' · ');
  const mark = s.status === 'done' ? '<span class="chip done">done</span>'
    : s.status === 'skipped' ? `<span class="chip b">skipped</span>`
      : s.status === 'pending' ? ''
        : `<span class="chip a">${esc(s.status.replace(/_/g, ' '))}</span>`;
  return `<div class="erow${settled ? ' settled' : ''}">
    <span class="eseq">${s.seq}</span>
    <span class="nm"><strong>${esc(tidyName(s.name))}</strong>
      <span class="where">${esc(where)}</span></span>
    <span class="etags">${s.appointment
      ? `<span class="chip done">${esc(s.appointment.time || 'booked')}</span>` : ''}${mark}</span>
    <span class="eact">${settled ? '' : `
      <button class="iconbtn sq" data-rmove="${s.stop_id}" data-dir="-1"
        ${i === 0 ? 'disabled' : ''} aria-label="Move ${esc(s.name)} earlier">↑</button>
      <button class="iconbtn sq" data-rmove="${s.stop_id}" data-dir="1"
        ${i === n - 1 ? 'disabled' : ''} aria-label="Move ${esc(s.name)} later">↓</button>
      <button class="iconbtn sq drop" data-rdrop="${s.stop_id}"
        aria-label="Take ${esc(s.name)} off the route">✕</button>`}</span>
  </div>`;
}

function renderRoute() {
  const el = $id('routeEdit');
  if (!el || !ROUTE) return;
  const p = ROUTE;
  const stops = p.stops || [];
  const pending = stops.filter((s) => s.status === 'pending');
  const firstPending = stops.findIndex((s) => s.status === 'pending');
  setHTML(el, `
    <div class="chathead routehead">
      <button class="iconbtn" id="btnRouteBack" aria-label="Back to all routes">←</button>
      <div class="chattitle">
        <strong>${esc(p.rep_name)} · ${fmtDate(p.plan_date)}</strong>
        <span class="eyebrow">${esc(p.zone || 'no zone')} · ${stops.length} stop${
  stops.length === 1 ? '' : 's'} · ${p.total_miles} mi · ${
  Math.round(p.total_minutes)} min</span>
      </div>
    </div>

    <div class="routebar">
      <button class="btn ghost sm" id="btnRouteAdd">Add ${T.a_office}</button>
      <button class="btn ghost sm" id="btnRouteOpt"${pending.length < 2 ? ' disabled' : ''}
        >Shortest order</button>
      <a class="btn ghost sm" href="/route?user_id=${p.rep_id}&date=${
  esc(String(p.plan_date).slice(0, 10))}">See it as the rep does</a>
      <button class="btn ghost sm danger" id="btnRouteDelete">Delete this route</button>
    </div>

    ${stops.length ? `<div class="elist">${
    stops.map((s, i) => routeStopRow(
      s, i - firstPending, pending.length
    )).join('')}</div>` : '<div class="empty"><p>No stops on this route.</p></div>'}

    <p class="footnote">The drive shown against each stop is from the one before it;
      the first is from the home base. A stop the rep has already started cannot be
      moved or taken off — they skip it and say why, which is how we learn an office
      keeps being shut.</p>`);
}

async function openRoute(repId, date) {
  const r = await api.get(`/api/plan?user_id=${repId}&date=${encodeURIComponent(date)}`);
  if (!r.plan) { toast('That route is gone.'); return loadRoutes(); }
  ROUTE = r.plan;
  switchView('route');
  // The Routes tab stays lit: the editor is somewhere inside it, not a
  // fourth tab the manager cannot see.
  const tab = document.querySelector('nav.tabs button[data-view="routes"]');
  if (tab) tab.setAttribute('aria-current', 'true');
  renderRoute();
  // The route is the thing that was asked for; the summary panel and the tab
  // row above it are not worth a scroll first. Stop short of the sticky
  // header, or it lands on top of the rep's name and the day's mileage.
  const el = $id('routeEdit');
  const chrome = document.querySelector('header.top');
  if (el) {
    const top = el.getBoundingClientRect().top + window.scrollY
      - ((chrome ? chrome.offsetHeight : 0) + 10);
    window.scrollTo(0, Math.max(0, top));
  }
}

// Take the whole day off the diary.
//
// The server refuses the first time if the rep has already worked part of it
// and says how much, because a day somebody has driven is not the same as a
// day nobody has touched and should not go on one click. Saying yes the
// second time sends it anyway.
//
// What goes: the planned day, its stops, and that day's GPS trail. What
// stays: every visit — the practice, the debrief, the time inside. Those are
// records of what happened and they outlive the plan they happened under.
async function deleteRoute() {
  if (!ROUTE) return;
  const when = fmtDate(ROUTE.plan_date);
  const who = tidyName(ROUTE.rep_name);
  const send = (force) => api.del(`/api/schedule/${ROUTE.id}`, force ? { force: true } : undefined);
  try {
    if (!window.confirm(`Delete ${who}'s route for ${when}?`)) return;
    await send(false);
  } catch (err) {
    if (!err.needs_confirm) return toast(err.message);
    const ok = window.confirm(`${err.error} Deleting the route removes the day and its `
      + 'location trail. The visits already logged are kept. Delete it anyway?');
    if (!ok) return;
    try { await send(true); } catch (e2) { return toast(e2.message); }
  }
  toast('Route deleted');
  ROUTE = null;
  switchView('routes');
  await loadRoutes();
  return undefined;
}

async function reloadRoute() {
  if (!ROUTE) return;
  const r = await api.get(`/api/plan?user_id=${ROUTE.rep_id}&date=${
    encodeURIComponent(String(ROUTE.plan_date).slice(0, 10))}`);
  if (!r.plan) { ROUTE = null; switchView('routes'); return loadRoutes(); }
  ROUTE = r.plan;
  renderRoute();
}

// Move one pending stop a place earlier or later. The order is worked out on
// screen and the whole list is sent, so the server never has to guess what
// "up" meant against a route that may have changed since this page drew it.
async function moveStop(stopId, dir) {
  if (!ROUTE) return;
  const ids = ROUTE.stops.filter((s) => s.status === 'pending').map((s) => s.stop_id);
  const at = ids.indexOf(Number(stopId));
  const to = at + Number(dir);
  if (at < 0 || to < 0 || to >= ids.length) return;
  ids.splice(to, 0, ids.splice(at, 1)[0]);
  try {
    const r = await api.put(`/api/plan/${ROUTE.id}/order`, { stop_ids: ids });
    ROUTE = r.plan;
    renderRoute();
  } catch (e) { toast(e.message); }
}

async function dropStop(stopId) {
  if (!ROUTE) return;
  const s = ROUTE.stops.find((x) => x.stop_id === Number(stopId));
  if (!s) return;
  try {
    const r = await api.del(`/api/plan/stops/${Number(stopId)}`);
    ROUTE = r.plan;
    renderRoute();
    toast(`${s.name} is off the route`);
  } catch (e) { toast(e.message); }
}

async function optimizeRoute(btn) {
  if (!ROUTE) return;
  btn.disabled = true;
  try {
    const r = await api.post(`/api/plan/${ROUTE.id}/optimize`, {});
    ROUTE = r.plan;
    renderRoute();
    toast(r.changed
      ? `Reordered — ${plural(r.saved_miles, "mile")} and ${plural(r.saved_minutes, "minute")} shorter`
      : 'Already the shortest way round');
  } catch (e) { toast(e.message); btn.disabled = false; }
}

// Adding a practice. Searching the whole list rather than the day's zone: the
// reason a manager adds a stop by hand is usually that something came up
// somewhere the day was not planned around.
function openAddStop() {
  if (!ROUTE) return;
  const on = new Set(ROUTE.stops.map((s) => s.id));
  openSheet(`<div class="eyebrow">Add to ${esc(ROUTE.rep_name)}'s day</div>
    <h3>Which ${T.office}?</h3>
    <label class="f"><span class="eyebrow">Search</span>
      <input id="addQ" type="search" placeholder="Name, street or city" autocomplete="off"></label>
    <div class="alist" id="addHits"><p class="sub" style="padding:12px">Start typing.</p></div>`);
  const hits = $id('addHits');
  let timer = null;
  const run = async () => {
    const q = $id('addQ').value.trim();
    if (q.length < 2) {
      setHTML(hits, '<p class="sub" style="padding:12px">Start typing.</p>');
      return;
    }
    const r = await api.get(`/api/sites?q=${encodeURIComponent(q)}&limit=12`).catch(() => null);
    const list = (r && r.sites ? r.sites : []).filter((s) => !on.has(s.id));
    setHTML(hits, list.length ? list.map((s) => `
      <button class="qrow" data-addstop="${s.id}">
        <span class="nm"><strong>${esc(tidyName(s.name))}</strong>
          <span class="where">${esc([s.addr, s.city, s.zone].filter(Boolean).join(' · '))}</span></span>
        <span class="tel">add</span>
      </button>`).join('')
      : `<p class="sub" style="padding:12px">${
        r ? 'Nothing matches, or it is already on this day.' : 'Could not search just now.'}</p>`);
  };
  $id('addQ').addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 250); });
  $id('addQ').focus();
}

document.addEventListener('click', async (e) => {
  const open = e.target.closest('[data-routeopen]');
  if (open) {
    e.preventDefault();
    return openRoute(Number(open.dataset.routerep), open.dataset.routeopen)
      .catch((err) => toast(err.message));
  }
  if (e.target.closest('#btnRouteBack')) { ROUTE = null; switchView('routes'); return loadRoutes(); }
  if (e.target.closest('#btnRouteAdd')) return openAddStop();
  if (e.target.closest('#btnRouteDelete')) return deleteRoute();
  const opt = e.target.closest('#btnRouteOpt');
  if (opt) return optimizeRoute(opt);
  const mv = e.target.closest('[data-rmove]');
  if (mv) return moveStop(mv.dataset.rmove, mv.dataset.dir);
  const drop = e.target.closest('[data-rdrop]');
  if (drop) return dropStop(drop.dataset.rdrop);
  const add = e.target.closest('[data-addstop]');
  if (add && ROUTE) {
    add.disabled = true;
    try {
      const r = await api.post(`/api/plan/${ROUTE.id}/stops`, { site_id: Number(add.dataset.addstop) });
      ROUTE = r.plan;
      closeSheet();
      renderRoute();
      toast('Added to the end — tap "Shortest order" to fit it in');
    } catch (err) { toast(err.message); add.disabled = false; }
  }
});

async function openAssign(pre) {
  const zones = await api.get('/api/zones');
  // Reps first, and selected first. A manager can be given a route because in a
  // shop this size the manager sometimes drives one — but they are the
  // exception, and listing them at the top meant the box opened pre-set to
  // somebody who was not going anywhere.
  const drivers = USERS.filter((u) => u.role === 'rep' && u.active);
  const alsoDrive = USERS.filter((u) => u.role === 'manager' && u.active);
  const opt = (u) => `<option value="${u.id}">${esc(u.name)}</option>`;
  openSheet(`<div class="eyebrow">Assign</div><h3>Build a route for someone</h3>
    <label class="f"><span class="eyebrow">Rep</span><select id="aUser">
      ${drivers.length ? `<optgroup label="Reps">${drivers.map(opt).join('')}</optgroup>` : ''}
      ${alsoDrive.length ? `<optgroup label="Managers — only if they are covering a route">${
        alsoDrive.map(opt).join('')}</optgroup>` : ''}
      ${!drivers.length && !alsoDrive.length
        ? '<option value="">Nobody to assign — add a rep under People</option>' : ''}
    </select></label>
    <label class="f"><span class="eyebrow">Date</span>
      <input id="aDate" type="date" value="${esc((pre && pre.date) || todayBiz())}"></label>
    <label class="f"><span class="eyebrow">Zone</span><select id="aZone">
      ${zones.filter((z) => z.sites > 0).map((z) =>
        `<option value="${esc(z.name)}"${pre && pre.zone === z.name ? ' selected' : ''}>${
  esc(z.name)} — ${z.sites} sites, ${z.winnable} winnable</option>`).join('')}
    </select></label>
    <label class="f"><span class="eyebrow">Stops</span>
      <input id="aN" type="number" min="1" max="20" step="1" value="8" inputmode="numeric">
      <small class="footnote">Any number from 1 to 20. A zone with fewer sites left
      than that gives you what it has.</small></label>
    <div class="sheet-actions"><button class="btn ghost" id="aCancel">Cancel</button>
      <button class="btn blue" id="aGo">Build route</button></div>`);
  document.getElementById('aCancel').onclick = closeSheet;
  document.getElementById('aGo').onclick = async (e) => {
    e.target.disabled = true;
    try {
      await api.post('/api/plan', {
        user_id: Number(document.getElementById('aUser').value),
        date: document.getElementById('aDate').value,
        zone: document.getElementById('aZone').value,
        stops: Math.max(1, Math.min(20, Number(document.getElementById('aN').value) || 8)),
      });
      closeSheet(); await loadRoutes(); toast('Route assigned');
    } catch (err) { toast(err.message); e.target.disabled = false; }
  };
}

// -------------------------------------------------------------- activity ---

// Who to filter the visit log by.
//
// Filled from the user list where there is one, and otherwise from the people
// named on the visits themselves — which is everyone who could appear in this
// list anyway. An owner reads this page and cannot read the user list.
function fillRepFilter(visits) {
  const el = document.getElementById('fRep');
  if (!el || el.dataset.filled) return;
  let opts;
  if (USERS.length) {
    opts = USERS.filter((u) => ['rep', 'manager'].includes(u.role))
      .map((u) => ({ id: u.id, name: u.name }));
  } else {
    const seen = new Map();
    for (const v of visits || []) if (v.user_id && v.rep) seen.set(v.user_id, v.rep);
    opts = [...seen.entries()].map(([id, name]) => ({ id, name }))
      .sort((a, b) => String(a.name).localeCompare(b.name));
  }
  if (!opts.length) return;
  setHTML(el, '<option value="">All reps</option>'
    + opts.map((u) => `<option value="${u.id}">${esc(u.name)}</option>`).join(''));
  el.dataset.filled = '1';
}

async function loadActivity() {
  const repId = document.getElementById('fRep').value;
  const r = await api.get('/api/visits' + (repId ? '?user_id=' + repId : ''));
  const visits = r.visits;
  fillRepFilter(visits);
  const wk = Date.now() - 7 * 86400000;
  const week = visits.filter((v) => new Date(v.checked_in_at).getTime() >= wk);
  const withGeo = week.filter((v) => v.meters_from_site != null);
  const verified = withGeo.filter((v) => v.verified).length;
  setHTML(document.getElementById('actStats'), `
    <div><b>${week.length}</b><span class="eyebrow">Visits / 7 days</span></div>
    <div><b>${new Set(week.map((v) => v.site_id)).size}</b><span class="eyebrow">Unique sites</span></div>
    <div><b>${withGeo.length ? Math.round(verified / withGeo.length * 100) + '%' : '—'}</b>
      <span class="eyebrow">At the address</span></div>
    <div><b>${week.filter((v) => v.contact_name).length}</b><span class="eyebrow">Named a contact</span></div>`);

  const el = document.getElementById('actList');
  if (!visits.length) {
    setHTML(el, '<div class="empty"><p>No visits logged yet.</p></div>');
    return;
  }
  setHTML(el, visits.slice(0, 120).map((v) => {
    const geo = v.meters_from_site == null
      ? '<div class="geo none">◦ Location not available at check-in</div>'
      : v.verified
        ? `<div class="geo ok">● At the address — ${Math.round(v.meters_from_site)} m away</div>`
        : `<div class="geo bad">▲ ${fmtDist(Number(v.meters_from_site))} from the address</div>`;
    return `<div class="vrow"><div class="row-between">
      <div><strong>${esc(tidyName(v.site_name))}</strong>
        <div class="eyebrow" style="margin-top:2px">${fmtDateTime(v.checked_in_at)} · ${esc(v.rep)}</div></div>
      <span class="chip ${v.outcome === 'declined' ? 'over' : v.outcome === 'closed' ? 'warn' : 'done'}">
        ${esc(OUTCOMES[v.outcome] || v.outcome)}</span></div>
      ${v.contact_name ? `<p><b style="font-weight:550">Spoke with:</b> ${esc(v.contact_name)}${v.contact_role ? ', ' + esc(v.contact_role) : ''}</p>` : ''}
      ${v.note ? `<p>${esc(v.note)}</p>` : ''}
      ${v.next_action ? `<p style="color:var(--line)"><b style="font-weight:550">Next:</b> ${esc(v.next_action)}</p>` : ''}
      ${geo}</div>`;
  }).join(''));
}



// --------------------------------------------------------------- timeline ---
// Every day anybody worked, held so that picking a different person filters
// the day list without going back for it.
let REVIEW_DAYS = null;

async function loadTimelineDays(force) {
  // Callers included. A manager could already see exactly what a rep did all
  // day and nothing at all about what a caller did, which made half the field
  // effort unreadable from this screen.
  if (force || !REVIEW_DAYS) REVIEW_DAYS = await api.get('/api/days?include=calls');
  const who = document.getElementById('pnWho');
  // Who there is to pick between, built from who actually did something.
  if (who && !who.options.length) {
    const seen = new Map();
    for (const d of REVIEW_DAYS) {
      if (!seen.has(d.user_id)) seen.set(d.user_id, { id: d.user_id, name: d.rep_name, role: d.role });
    }
    const people = [...seen.values()].sort((a, b) =>
      String(a.role).localeCompare(String(b.role)) || String(a.name).localeCompare(String(b.name)));
    setHTML(who, people.length
      ? people.map((p) => `<option value="${p.id}">${esc(p.name)} · ${esc(p.role)}</option>`).join('')
      : '<option value="">Nobody has worked a day yet</option>');
  }
  const only = who && who.value ? Number(who.value) : null;
  const days = only == null ? REVIEW_DAYS : REVIEW_DAYS.filter((d) => d.user_id === only);
  const sel = document.getElementById('tlDay');
  if (!days.length) {
    setHTML(sel, '<option value="">No days with activity yet</option>');
    setHTML(document.getElementById('tlBody'), '<div class="empty"><p>Nothing to replay yet. A day appears here once a rep builds a '
      + 'route or a caller logs a call.</p></div>');
    setHTML(document.getElementById('tlStats'), '');
    return;
  }
  // Today first, then backwards, then anything still to come.
  //
  // The list arrives newest-first, so a schedule committed a month out put
  // 2026-12-04 at the top and opened the replay on it — a day that has not
  // happened, which replays nothing. What a manager opens this tab to see is
  // today, or failing that the last day anyone actually worked.
  const key = (d) => String(d.plan_date).slice(0, 10);
  const today = todayBiz();
  const rank = (d) => (key(d) === today ? 0 : key(d) < today ? 1 : 2);
  const ordered = [...days].sort((a, b) => rank(a) - rank(b)
    || (rank(a) === 2 ? key(a).localeCompare(key(b)) : key(b).localeCompare(key(a))));

  setHTML(sel, ordered.map((d) => {
    // What the day was, in the dropdown, so a manager picking one knows
    // whether they are about to read a drive or a morning on the phone.
    const what = d.kind === 'calls'
      ? `${d.calls} call${d.calls === 1 ? '' : 's'}`
      : key(d) > today ? 'planned' : `${d.done}/${d.stops} stops`;
    // The person is chosen above the list now, so repeating their name in
    // every option is noise. It stays when the list is unfiltered.
    return `<option value="${d.user_id}|${key(d)}">${key(d)}${
      document.getElementById('pnWho') && document.getElementById('pnWho').value
        ? '' : ` · ${esc(d.rep_name)}`} · ${esc(what)}</option>`;
  }).join(''));
  await loadTimeline();
}

// ------------------------------------------------------------ by person ----
//
// One person, either as a single day rebuilt from the timestamps or as how
// they have been doing over a stretch. Reps and callers both: a manager could
// already see exactly what a rep did all day and nothing about a caller, which
// made half the field effort unreadable.
async function loadPerson() {
  const mode = document.getElementById('pnMode');
  const picker = document.getElementById('tlDay');
  if (!mode) return;
  const over = mode.value === 'over';
  if (picker) picker.hidden = over;
  const window_ = document.getElementById('pnDays');
  if (window_) window_.hidden = !over;
  if (!over) { await loadTimelineDays(); return; }

  const who = document.getElementById('pnWho');
  const id = Number(who && who.value);
  if (!id) return;
  const win = (document.getElementById('pnDays') || {}).value || '90';
  const r = await api.get(`/api/review/person?user=${id}&days=${encodeURIComponent(win)}`);
  renderPerformance(r);
  // The summary says how much; the log says doing what. Both, because a
  // bonus conversation needs the figure and the evidence under it, and a
  // percentage on its own is not something anybody can be judged on fairly.
  await loadPersonLog(id, win).catch(() => {});
  // Points for the same person over the same period, if the add-on is
  // installed. Asked for here rather than on a tab of its own, because the
  // question a manager is answering is about one person and wants effort,
  // follow-through and points side by side.
  if (RB && RB.ext && typeof RB.ext.into === 'function') {
    const ctx = { user_id: id, days: win, person: r.person };
    RB.ext.into(document.querySelector('[data-slot="review.person"]'), 'review.person', ctx);
    // The container is in the page now, so whatever wants to fetch into it
    // can. Separate from the markup because a slot that needs the server
    // cannot answer synchronously.
    if (typeof RB.ext.run === 'function') RB.ext.run('review.person.paint', ctx);
  }
}

// --- every encounter, under the figures -------------------------------------

let LOG_FILTER = '';

const MET_WHO_LABEL = {
  prescriber: `${T.a_contact}`, coordinator: 'a decision-maker',
  office_manager: 'the office manager', front_desk: 'the front desk only',
  nobody: 'nobody',
};
const WENT_LABEL = { good: 'went well', ok: 'went OK', poor: 'went poorly' };
const NEXT_LABEL = {
  revisit: 'revisit next rotation', has_patient: 'they have a patient',
  send_info: 'send info, no visit', not_a_fit: 'not a fit',
};

function visitRow(v) {
  const mins = v.duration_seconds ? Math.round(v.duration_seconds / 60) : null;
  const verified = v.meters_from_site != null && Number(v.meters_from_site) <= 250;
  // A visit logged before the 2.0 debrief existed says so, rather than
  // showing a row of blanks that reads as a rep who could not be bothered.
  // Its old answers are still in v.debrief; they were deliberately not
  // mapped onto the new fields, because a wrong mapping feeds the
  // decision-maker points rule backwards.
  const old = !v.met_who;
  const who = old
    ? [v.contact_name, v.contact_role].filter(Boolean).join(', ')
    : [MET_WHO_LABEL[v.met_who] || v.met_who, v.met_name].filter(Boolean).join(' — ');
  return `<div class="lrow" data-out="${esc(v.outcome || '')}">
    <span class="when">${esc(fmtDateTime(v.at))}</span>
    <span class="nm"><strong>${esc(tidyName(v.site_name))}</strong>
      <small>${[
    esc(v.city || ''),
    who ? `${old ? 'spoke with' : 'got in front of'} ${esc(who)}` : null,
    v.went ? esc(WENT_LABEL[v.went] || v.went) : null,
    v.next_step ? esc(NEXT_LABEL[v.next_step] || v.next_step) : null,
    v.caller_info === 'wrong' ? "the caller's info was wrong"
      : (v.caller_info === 'partly' ? "the caller's info partly held up" : null),
    v.unanswered ? `could not answer: ${esc(String(v.unanswered).slice(0, 70))}` : null,
    v.skip_reason ? `skipped: ${esc(v.skip_reason.replace(/_/g, ' '))}` : null,
    v.note ? esc(String(v.note).slice(0, 110)) : null,
  ].filter(Boolean).join(' · ')}</small></span>
    <span class="tel">
      ${mins != null ? `<span class="chip">${mins} min</span>` : ''}
      ${verified ? '<span class="chip done">at the address</span>'
    : '<span class="chip warn" title="No GPS fix within 250m">unverified</span>'}
      ${old ? '<span class="chip" title="Logged before the 2.0 debrief">old form</span>' : ''}
      ${v.debrief && Object.keys(v.debrief).length
    ? `<a class="link sm" href="/review?day=${encodeURIComponent(String(v.at).slice(0, 10))}">debrief</a>`
    : ''}
    </span></div>`;
}

function callRow(c) {
  return `<div class="lrow" data-out="${esc(c.outcome || '')}">
    <span class="when">${esc(fmtDateTime(c.at))}</span>
    <span class="nm"><strong>${esc(tidyName(c.site_name))}</strong>
      <small>${[
    esc(c.city || ''),
    c.spoke_with ? `spoke with ${esc(c.spoke_with)}${
      c.contact_role ? `, ${esc(c.contact_role)}` : ''}` : null,
    c.callback_on ? `ring back ${esc(fmtDate(c.callback_on))}` : null,
    c.appointment_at ? 'visit booked' : null,
    c.note ? esc(String(c.note).slice(0, 110)) : null,
  ].filter(Boolean).join(' · ')}</small></span>
    <span class="tel">
      ${c.direction === 'in' ? '<span class="chip">they rang us</span>' : ''}
      <span class="chip ${c.outcome === 'reached' ? 'done' : ''}">${
  esc(OUTCOME_WORD[c.outcome] || c.outcome || '')}</span>
      ${c.minutes ? `<span class="chip">${c.minutes} min</span>` : ''}
      ${c.lead === 'lead' ? '<span class="chip a">worth a visit</span>' : ''}
    </span></div>`;
}

const OUTCOME_WORD = {
  reached: 'reached someone', gatekeeper: 'gatekeeper', no_answer: 'no answer',
  voicemail: 'voicemail', wrong_number: 'wrong number', busy: 'busy',
  declined: 'not interested',
};

async function loadPersonLog(id, win) {
  const el = document.getElementById('tlLog');
  if (!el) return;
  const r = await api.get(`/api/review/log?user=${id}&days=${encodeURIComponent(win)}&limit=500`);
  const rows = [
    ...(r.visits || []).map((v) => ({ at: v.at, html: visitRow(v), out: v.outcome })),
    ...(r.calls || []).map((c) => ({ at: c.at, html: callRow(c), out: c.outcome })),
  ].sort((a, b) => String(b.at).localeCompare(String(a.at)));

  const shown = LOG_FILTER ? rows.filter((x) => x.out === LOG_FILTER) : rows;
  const outcomes = [...new Set(rows.map((x) => x.out).filter(Boolean))];

  if (!rows.length) { setHTML(el, ''); return; }
  setHTML(el, `
    <div class="row-between" style="margin-top:var(--s5)">
      <h3 class="subsec" style="margin:0">Every encounter — ${plural(rows.length, 'row')}</h3>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <select id="logFilter" aria-label="Filter by outcome">
          <option value="">Everything</option>
          ${outcomes.map((o) => `<option value="${esc(o)}"${
  o === LOG_FILTER ? ' selected' : ''}>${esc(OUTCOME_WORD[o] || o)}</option>`).join('')}
        </select>
        <a class="btn ghost sm" id="logCsv"
           href="/api/review/log.csv?user=${id}&days=${encodeURIComponent(win)}">Download CSV</a>
      </div>
    </div>
    ${r.truncated ? `<p class="footnote" style="margin:var(--s2) 0">Showing the most
      recent ${r.limit} of each. Narrow the period, or download the CSV for the lot.</p>` : ''}
    <div class="loglist">${shown.map((x) => x.html).join('')}</div>
    ${LOG_FILTER && !shown.length
    ? '<p class="footnote">Nothing with that outcome in this period.</p>' : ''}`);
}

document.addEventListener('change', (e) => {
  if (!e.target || e.target.id !== 'logFilter') return;
  LOG_FILTER = e.target.value;
  const who = document.getElementById('pnWho');
  const win = (document.getElementById('pnDays') || {}).value || '90';
  if (who && who.value) loadPersonLog(Number(who.value), win).catch(() => {});
});

/**
 * How somebody has been doing, against how they were doing before it.
 *
 * Effort and follow-through only. No referral counts: see the note on
 * GET /api/review/person and the rule at the top of src/attribution.js.
 */
function renderPerformance(r) {
  setHTML(document.getElementById('tlStats'), '');

  // A share is only worth reading when there is something to take a share of,
  // and a trend is only worth reading when there was a before. Both say
  // nothing rather than 0% or a 100% rise from one.
  const share = (n, of) => (of ? `${Math.round((n / of) * 100)}%` : '—');
  const move = (now, before) => {
    if (!before) return now ? '<span class="chip done">new</span>' : '';
    const pct = Math.round(((now - before) / before) * 100);
    if (Math.abs(pct) < 5) return '<span class="chip">level</span>';
    return `<span class="chip ${pct > 0 ? 'done' : 'warn'}">${pct > 0 ? '+' : ''}${pct}%</span>`;
  };
  const row = (label, value, note, chip = '') => `
    <div class="arow"><span class="nm"><strong>${esc(label)}</strong>
      ${note ? `<small>${esc(note)}</small>` : ''}</span>
      <span class="tel"><span class="on">${value}</span>${chip}</span></div>`;

  const n = r.road.now, b = r.road.before;
  const c = r.phone.now, d = r.phone.before;

  const road = r.shows.road ? `
    <h3 class="subsec">On the road</h3>
    <div class="alist och">
      ${row('Days out', n.days_out, `was ${b.days_out}`, move(n.days_out, b.days_out))}
      ${row('Visits', n.visits, `was ${b.visits}`, move(n.visits, b.visits))}
      ${row(`${T.Offices}`, n.practices, `${n.days_out
    ? (n.visits / n.days_out).toFixed(1) : '0'} visits a day out`)}
      ${row('Stops done', n.stops ? `${n.done}/${n.stops}` : '—',
    n.stops ? `${share(n.done, n.stops)} of what was planned${
      n.skipped ? `, ${n.skipped} skipped` : ''}` : 'No planned route in this window')}
      ${row('At the address', share(n.at_address, n.with_gps),
    n.with_gps ? `${n.at_address} of ${n.with_gps} arrivals within 250m`
      : 'No arrival had a GPS fix')}
      ${row('Written up', share(n.written_up, n.visits),
    `${n.written_up} of ${n.visits} visits have a debrief`)}
      ${row('Typical visit', n.avg_seconds ? `${Math.round(n.avg_seconds / 60)} min` : '—', '')}
    </div>` : '';

  const phone = r.shows.phone ? `
    <h3 class="subsec">On the phone</h3>
    <div class="alist och">
      ${row('Days on', c.days_on, `was ${d.days_on}`, move(c.days_on, d.days_on))}
      ${row('Calls', c.calls, `was ${d.calls}`, move(c.calls, d.calls))}
      ${row(`${T.Offices}`, c.practices, `${c.days_on
    ? Math.round(c.calls / c.days_on) : 0} calls a day on`)}
      ${row('Reached someone', share(c.reached, c.calls),
    `${c.reached} of ${c.calls}${d.calls ? ` · was ${share(d.reached, d.calls)}` : ''}`)}
      ${row('Visits booked', c.booked, `was ${d.booked}`, move(c.booked, d.booked))}
      ${row('Marked worth a visit', c.worth_a_visit, `was ${d.worth_a_visit}`,
    move(c.worth_a_visit, d.worth_a_visit))}
      ${row('Call-backs kept', c.promised ? `${c.kept}/${c.promised}` : '—',
    c.promised ? `${share(c.kept, c.promised)} of the dates they promised`
      : 'None promised in this window')}
      ${row('Notes written', share(c.noted, c.reached),
    `${c.noted} of ${c.reached} calls that reached somebody`)}
    </div>` : '';

  // Practices this person moved along. Its own small block rather than a
  // row in "On the road", because a caller moves practices too — naming a
  // referral coordinator is the commonest way a practice reaches Contact
  // named — and burying it under a road heading would hide half of it.
  const adv = r.advances || { total: 0, by_stage: [] };
  const advance = adv.total ? `
    <h3 class="subsec">${T.Offices} moved along</h3>
    <div class="alist och">
      ${row('Advances', adv.total, 'stages reached from this person\u2019s own visits and calls')}
      ${adv.by_stage.map((x) => row(`To ${x.label}`, x.n, '')).join('')}
    </div>` : '';

  // The shape of the window. One series: a rep's weeks of visits or a
  // caller's weeks of calls, whichever this person does.
  const weeks = r.weeks || [];
  const series = [];
  if (r.shows.road && weeks.some((w) => w.visits)) {
    series.push({ key: 'visits', label: 'Visits', values: weeks.map((w) => w.visits) });
  }
  if (r.shows.phone && weeks.some((w) => w.calls)) {
    series.push({ key: 'calls', label: 'Calls', values: weeks.map((w) => w.calls) });
  }
  // The chart is a bonus, not the screen. A page that has not loaded chart.js
  // should still show the figures rather than throw and show nothing.
  const chart = series.length && weeks.length > 1 && typeof lineChart === 'function'
    ? lineChart(weeks.map((w) => w.week), series, { title: 'Week by week', height: 170 })
    : '';

  // A block of zeros is not a finding. Somebody who did nothing in the window
  // — a manager who neither drove nor dialled, a new starter — gets told that
  // in a sentence rather than shown eight rows of nought.
  const did = n.visits || n.stops || c.calls || adv.total;
  const body = did ? road + phone + advance : '';
  setHTML(document.getElementById('tlBody'), body ? `${body}${chart}
    <p class="footnote">Effort and follow-through.</p>`
    : `<div class="empty"><p>Nothing recorded in the last
       ${plural(r.days, 'day')}.</p></div>`);
  if (chart && typeof sizeCharts === 'function') sizeCharts(document.getElementById('tlBody'));
}

// --------------------------------------------------------------- by day ----
async function loadReviewDay() {
  const input = document.getElementById('dyDate');
  if (!input) return;
  if (!input.value) input.value = todayBiz();
  const d = await api.get(`/api/review/day?date=${encodeURIComponent(input.value)}`);
  const t = d.totals;
  const stat = (n, label) => `<div><b>${n}</b><span class="eyebrow">${esc(label)}</span></div>`;
  setHTML(document.getElementById('dyStats'), [
    stat(`${t.done}/${t.stops}`, 'Stops done'),
    stat(t.people_out, 'Out in the field'),
    stat(t.calls, 'Calls'),
    stat(t.reached, 'Reached someone'),
    stat(t.booked, 'Visits booked'),
    stat(t.referrals, `${T.Referrals} in`),
  ].join(''));

  const sec = (title, inner) => inner
    ? `<h3 class="subsec">${esc(title)}</h3><div class="alist">${inner}</div>` : '';
  const routes = d.routes.map((r) => `
    <a class="arow" href="/review?view=person&user=${r.user_id}&date=${esc(d.date)}">
      <span class="nm"><strong>${esc(r.name)}</strong>
        <small>${esc(r.zone || 'No zone')} · ${r.done} of ${plural(r.stops, 'stop')} done${
  r.skipped ? `, ${r.skipped} skipped` : ''}</small></span>
      <span class="tel"><span class="chip ${r.done === r.stops ? 'done' : 'open'}">${
  r.stops ? Math.round((r.done / r.stops) * 100) : 0}%</span></span></a>`).join('');
  const calls = d.calls.map((c) => `
    <div class="arow"><span class="nm"><strong>${esc(c.name)}</strong>
      <small>${plural(c.calls, 'call')} to ${countOf(c.practices, 'office')} ·
        ${c.reached} reached · ${c.blocked} blocked${
  c.bad_record ? ` · ${c.bad_record} bad records found` : ''}</small></span>
      <span class="tel">${c.booked ? `<span class="chip done">${
  plural(c.booked, 'booking')}</span>` : ''}${c.worth_a_visit
    ? `<span class="chip">${c.worth_a_visit} worth a visit</span>` : ''}</span></div>`).join('');
  const visits = d.visits.map((v) => `
    <a class="arow" href="/sites?site=${v.site_id}"><span class="nm">
      <strong>${esc(tidyName(v.site_name))}</strong>
      <small>${esc(v.who)}${v.outcome ? ` · ${esc(v.outcome)}` : ''}${
  v.next_action ? ` · next: ${esc(v.next_action)}` : ''}</small></span>
      <span class="tel"><span class="chip">${
  v.duration_seconds == null ? '—' : `${Math.round(v.duration_seconds / 60)} min`}</span></span></a>`).join('');
  const came = [
    d.booked.map((b) => `<div class="arow"><span class="nm">
      <strong>${esc(tidyName(b.site_name))}</strong>
      <small>Booked a visit for ${esc(b.at)}</small></span></div>`).join(''),
    d.referrals.map((r) => `<div class="arow"><span class="nm">
      <strong>${esc(tidyName(r.site_name || `${T.a_office} we do not have`))}</strong>
      <small>${T.Referral} in${r.therapy ? ` · ${esc(r.therapy)}` : ''} · ${esc(r.status)}</small>
      </span></div>`).join(''),
  ].join('');

  const body = [
    sec('Out in the field', routes),
    sec('On the phone', calls),
    sec('Visits', visits),
    sec('Results', came),
  ].filter(Boolean).join('');
  setHTML(document.getElementById('dyBody'), body
    || `<div class="empty"><p>Nothing was recorded on ${esc(fmtDate(d.date))}.</p></div>`);
}

// -------------------------------------------------------------- overall ----
//
// The brief was "don't give me junk", so every figure here is one where a
// different answer would change what to do next. A count of calls would not:
// it goes up when nothing is working.
async function loadOverall() {
  const sel = document.getElementById('ovDays');
  const days = Number(sel && sel.value) || 90;
  const r = await api.get(`/api/review/overall?days=${days}`);
  const { reach, effort, effect, friction } = r;

  const arrow = (now, before) => {
    if (!before) return now ? '<span class="chip done">new</span>' : '';
    const pct = Math.round(((now - before) / before) * 100);
    if (Math.abs(pct) < 5) return '<span class="chip">about the same</span>';
    return `<span class="chip ${pct > 0 ? 'done' : 'warn'}">${pct > 0 ? '+' : ''}${pct}%</span>`;
  };
  const line = (label, value, note, chip = '') => `
    <div class="arow"><span class="nm"><strong>${esc(label)}</strong>
      <small>${esc(note)}</small></span>
      <span class="tel"><span class="on">${value}</span>${chip}</span></div>`;

  const covered = `
    <h3 class="subsec">Reach</h3>
    <div class="alist och">
      ${line('Never contacted', reach.never_touched,
    `of ${countOf(reach.workable, 'office')} worth working`)}
      ${line('Spoken to', `${reach.spoken_to_pct ?? 0}%`, `${reach.spoken_to} ${T.offices}`)}
      ${line('Visited', `${reach.visited_pct ?? 0}%`, `${reach.ever_visited} ${T.offices}`)}
      ${line('Told us no', reach.said_no, 'honoured permanently')}
    </div>`;

  const trend = `
    <h3 class="subsec">Effort</h3>
    <div class="alist och">
      ${line('Visits', effort.visits_now, `was ${effort.visits_before}`,
    arrow(effort.visits_now, effort.visits_before))}
      ${line('Calls', effort.calls_now, `was ${effort.calls_before}`,
    arrow(effort.calls_now, effort.calls_before))}
      ${line(`${T.Referrals}`, effort.referrals_now, `was ${effort.referrals_before}`,
    arrow(effort.referrals_now, effort.referrals_before))}
    </div>`;

  // The one question the field program exists to answer — and the one most
  // easily turned into a lie by small numbers.
  const showing = effect.meaningful ? `
    <div class="alist och">
      ${line(`${T.Offices} we have visited`, `${effect.visited_pct}%`,
    `${effect.visited_referred} of ${effect.visited} have referred`)}
      ${line(`${T.Offices} we have not`, `${effect.unvisited_pct}%`,
    `${effect.unvisited_referred} of ${effect.unvisited} have referred`)}
    </div>
    <p class="footnote">A comparison, not a cause — ${T.offices} get visited because they
      looked promising.</p>`
    : `<div class="empty"><p>Needs about ten ${T.referrals} across both groups before the
       difference means anything. So far:
       ${countOf(effect.visited_referred + effect.unvisited_referred, 'referral')}.</p></div>`;

  const fix = [
    friction.only_zip_centroid ? line('ZIP centre only', friction.only_zip_centroid,
      'no street coordinates') : '',
    friction.addresses_wrong ? line('Address is wrong',
      friction.addresses_wrong, 'off every route until corrected') : '',
    friction.numbers_wrong ? line('Number is wrong', friction.numbers_wrong,
      'still on the call list') : '',
    friction.unplaced ? line('No coordinates', friction.unplaced,
      'cannot be routed or mapped') : '',
  ].filter(Boolean).join('');

  setHTML(document.getElementById('ovBody'), `
    ${covered}
    ${trend}
    <h3 class="subsec">${T.Referrals}</h3>
    ${showing}
    ${fix ? `<h3 class="subsec">Bad records</h3>
      <div class="alist och">${fix}</div>` : ''}
    <nav class="golinks">
      <a href="/review?view=referrals">Before each ${T.referral}</a>
      <a href="/review?view=debriefs">Debriefs</a>
      <a href="/review?view=activity">Visit log</a></nav>`);
}

const hhmm = (d) => d ? new Date(d).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
const mins = (s) => s == null ? '—' : Math.round(s / 60) + ' min';

async function loadTimeline() {
  const val = document.getElementById('tlDay').value;
  if (!val) return;
  const [userId, date] = val.split('|');
  const t = await api.get(`/api/timeline?user_id=${userId}&date=${date}`);
  if (t.kind === 'calls') return renderCallerDay(t);
  const s = t.summary;

  setHTML(document.getElementById('tlStats'), `
    <div><b>${s.stops_done}/${s.stops_planned}</b><span class="eyebrow">Stops done</span></div>
    <div><b>${mins(s.inside_seconds)}</b><span class="eyebrow">In offices</span></div>
    <div><b>${mins(s.driving_seconds)}</b><span class="eyebrow">Driving</span></div>
    <div><b>${s.driven_miles == null ? '—' : s.driven_miles}</b><span class="eyebrow">Miles est.</span></div>
    <div><b>${s.verified_arrivals}/${s.verified_arrivals + s.unverified_arrivals}</b>
      <span class="eyebrow">Arrivals verified</span></div>
    <div><b>${mins(s.day_span_seconds)}</b><span class="eyebrow">First to last</span></div>
    <div><b>${t.ended ? esc(hhmm(t.ended.at)) : '—'}</b>
      <span class="eyebrow">${t.ended ? 'Ended' : 'Not closed'}</span></div>`);

  // Whether the day was finished or just stopped.
  //
  // These look identical in the replay above — the same stops, the same gaps.
  // A rep who taps End today is saying "that was the plan, I'm done"; a day
  // with nothing is a day where the phone died, the app was closed, or they
  // forgot. Worth stating plainly rather than leaving a manager to infer it
  // from a blank, because the two call for completely different follow-ups.
  //
  // Only said for days that are over. "Not closed" against a day still being
  // driven is noise.
  const tlNote = document.getElementById('tlEnded');
  if (tlNote) {
    const over = date < todayBiz();
    if (t.ended) {
      setHTML(tlNote, `<p class="sub">${esc(t.rep.name.split(' ')[0])} ended the day at
        ${esc(fmtDateTime(t.ended.at))}.</p>`);
    } else if (over && t.events.length) {
      setHTML(tlNote, `<p class="sub">Nobody closed this day — it may have finished on
        its own, or the phone may have given up. The replay below is everything
        that was logged.</p>`);
    } else {
      setHTML(tlNote, '');
    }
  }

  const body = document.getElementById('tlBody');
  if (!t.events.length) {
    setHTML(body, `<div class="empty"><p>${esc(t.rep.name)} has a route for this day but
      hasn't started it. Nothing to replay.</p></div>`);
    return;
  }

  const row = (e) => {
    if (e.type === 'drive') {
      return `<li class="ev-drive"><div class="tm">${hhmm(e.at)}</div><div class="dot"></div>
        <div class="what"><b>↓ drove ${mins(e.seconds)}${
          e.miles ? ' · ' + e.miles.toFixed(1) + ' mi' : ''}</b></div></li>`;
    }
    if (e.type === 'arrive') {
      return `<li class="ev-arrive"><div class="tm">${hhmm(e.at)}</div><div class="dot"></div>
        <div class="what"><b>Arrived at ${esc(tidyName(e.site_name))}</b>
        <small>${e.verified
          ? `location confirmed, ${Math.round(e.arrival_meters)} m from the address`
          : 'recorded by hand — no location check'}</small></div></li>`;
    }
    if (e.type === 'encounter') {
      const d = e.debrief || {};
      const bits = [];
      if (d.how_it_went) bits.push(`<div><b>How it went:</b> ${esc(d.how_it_went)}</div>`);
      if (d.went_well) bits.push(`<div><b>Went well:</b> ${esc(d.went_well)}</div>`);
      if (d.went_poorly) bits.push(`<div><b>Went poorly:</b> ${esc(d.went_poorly)}</div>`);
      if (d.questions_asked) bits.push(`<div><b>They asked:</b> ${esc(d.questions_asked)}</div>`);
      if (d.unprepared_for) bits.push(
        `<div style="color:var(--over)"><b>Felt unprepared for:</b> ${esc(d.unprepared_for)}</div>`);
      if (e.next_action) bits.push(`<div style="color:var(--line)"><b>Next:</b> ${esc(e.next_action)}</div>`);
      return `<li class="ev-encounter"><div class="tm">${hhmm(e.at)}</div><div class="dot"></div>
        <div class="what"><b>${mins(e.seconds)} inside ${esc(tidyName(e.site_name))}</b>
        <small>${esc(OUTCOMES[e.outcome] || e.outcome || '')}${
          e.contact_name ? ' — ' + esc(e.contact_name) : ''}${
          e.contact_role ? ', ' + esc(e.contact_role) : ''}${
          e.off_plan ? ' · not on the planned route' : ''}</small>
        ${bits.length ? `<div class="dbrief">${bits.join('')}</div>` : ''}
        <button class="btn ghost sm" style="margin-top:8px" data-site-history="${e.site_id}">Site history</button>
        </div></li>`;
    }
    if (e.type === 'skip') {
      // "Skipped" on its own told a manager nothing. Which of the six it was
      // decides whether this is a scheduling problem, a routing problem or a
      // conversation to have today.
      const why = e.skip_reason ? (SKIP_WORDS[e.skip_reason] || e.skip_reason) : null;
      return `<li class="ev-skip"><div class="tm">${hhmm(e.at)}</div><div class="dot"></div>
        <div class="what"><b>Skipped ${esc(tidyName(e.site_name))}</b>
        ${why ? `<span class="where">${esc(why)}${
  e.skip_note ? ` — ${esc(e.skip_note)}` : ''}</span>` : ''}</div></li>`;
    }
    return `<li><div class="tm">${hhmm(e.at)}</div><div class="dot"></div>
      <div class="what"><b>${esc(e.label || e.type)}</b></div></li>`;
  };

  const notStarted = t.stops.filter((x) => !x.arrived_at && x.status !== 'skipped');

  setHTML(body, `
    <div class="row-between" style="margin:0 0 12px">
      <p class="sub" style="margin:0">${esc(t.rep.name)} · ${esc(t.plan ? t.plan.zone || 'all zones' : 'no plan')}
      ${t.trail.length ? ` · driven path kept for ${t.trail_retention_days} days` : ' · no driven path recorded'}</p>
      <button class="btn ghost sm" data-rep="${t.rep.id}">Rep summary</button>
    </div>
    <ul class="tl">${t.events.map(row).join('')}</ul>
    ${notStarted.length ? `<p class="footnote">${notStarted.length} planned stop${
      notStarted.length === 1 ? '' : 's'} never started: ${
      notStarted.map((x) => esc(tidyName(x.name))).join(', ')}.</p>` : ''}`);
}

// -------------------------------------------------- the caller's day -------
//
// The same screen, for the medium a caller works in. A rep's replay answers
// where they went, how long they were inside and whether the arrival checked
// out; a caller's answers who they rang, in what order, how long each call
// took, what came of it and where the quiet stretches were.
//
// The quiet stretches are the caller's drive legs. On a rep's day the gaps
// between offices are driving and the replay prices them; on a caller's day
// the gaps between calls are the hour that went somewhere, and leaving them
// off would make eleven calls spread over five hours look like eleven calls
// in a row.

const CALL_WORDS = {
  reached: 'Reached someone', gatekeeper: 'Blocked at reception',
  voicemail: 'Left a voicemail', no_answer: 'No answer',
  callback: 'Asked to call back', wrong_number: 'Wrong number',
  refused: 'Asked not to be called',
};
// Green for a conversation, amber for a try that went nowhere, red for a door
// closing — the same colour vocabulary as everywhere else in the app.
const CALL_TONE = {
  reached: 'done', gatekeeper: 'warn', callback: 'warn',
  voicemail: '', no_answer: '', wrong_number: 'warn', refused: 'over',
};
// The caller's screen has these too, in calls.js, which this page does not
// load. Same words, so a practice marked on the phone reads the same here.
const LEAD_WORDS = {
  none: '', maybe: 'Warm', lead: 'Worth a visit', dead: 'Do not route',
};

function renderCallerDay(t) {
  const s = t.summary;
  const rate = s.calls ? Math.round((s.spoke_to_somebody / s.calls) * 100) : null;

  // Six tiles, the same six slots the rep's day uses, answering the caller's
  // versions of the same questions.
  setHTML(document.getElementById('tlStats'), `
    <div><b>${s.calls}</b><span class="eyebrow">Calls logged</span></div>
    <div><b>${s.spoke_to_somebody}</b><span class="eyebrow">Spoke to somebody</span>${
  rate == null ? '' : `<span class="eyebrow" style="opacity:.7">${rate}% of calls</span>`}</div>
    <div><b>${s.timed_calls ? mins(s.on_phone_seconds) : '—'}</b>
      <span class="eyebrow">On the phone</span>${
  s.untimed_calls ? `<span class="eyebrow" style="opacity:.7">${
    s.untimed_calls} not timed</span>` : ''}</div>
    <div><b>${mins(s.quiet_seconds)}</b><span class="eyebrow">Between calls</span></div>
    <div><b>${s.booked}</b><span class="eyebrow">Visits booked</span>${
  s.leads ? `<span class="eyebrow" style="opacity:.7">${s.leads} worth a visit</span>` : ''}</div>
    <div><b>${mins(s.day_span_seconds)}</b><span class="eyebrow">First to last</span></div>`);

  const body = document.getElementById('tlBody');
  if (!t.events.length) {
    setHTML(body, `<div class="empty"><p>${esc(t.person.name)} logged no calls on this day.${
      s.list_size ? ` ${s.list_size} ${T.office}${s.list_size === 1 ? '' : 's'} on their list.` : ''
    }</p></div>`);
    return;
  }

  const row = (e) => {
    if (e.type === 'gap') {
      return `<li class="ev-drive"><div class="tm">${hhmm(e.at)}</div><div class="dot"></div>
        <div class="what"><b>↓ ${mins(e.seconds)} between calls</b></div></li>`;
    }
    // What the call produced, as chips, because that is what a manager is
    // reading the day for.
    const got = [];
    if (e.appointment_at) {
      got.push(`<span class="chip done">visit booked ${esc(fmtDate(e.appointment_at))}</span>`);
    }
    if (e.lead && e.lead !== 'none') {
      got.push(`<span class="chip lead-${esc(e.lead)}">${esc(LEAD_WORDS[e.lead] || e.lead)}</span>`);
    }
    if (e.callback_on) {
      got.push(`<span class="chip warn">call back ${
        esc(fmtCallback(e.callback_on, e.callback_at))}</span>`);
    }
    if (e.confirmation) {
      got.push(`<span class="chip">${esc(e.confirmation === 'confirmed' ? 'visit confirmed'
        : e.confirmation === 'moved' ? 'visit moved' : 'no answer on the confirm')}</span>`);
    }

    const said = [];
    if (e.note) said.push(`<div><b>Note:</b> ${esc(e.note)}</div>`);
    if (e.next_action) {
      said.push(`<div style="color:var(--line)"><b>Next:</b> ${esc(e.next_action)}</div>`);
    }

    const who = [e.spoke_with, e.contact_role].filter(Boolean).join(', ');
    const tone = CALL_TONE[e.outcome] || '';
    return `<li class="ev-encounter"><div class="tm">${hhmm(e.at)}</div><div class="dot"></div>
      <div class="what">
        <b>${esc(tidyName(e.site_name))}</b>
        <small><span class="chip ${tone}">${esc(CALL_WORDS[e.outcome] || e.outcome)}</span>${
  e.seconds != null ? ` ${mins(e.seconds)}` : ' length not recorded'}${
  who ? ` · ${esc(who)}` : ''}${e.zone ? ` · ${esc(e.zone)}` : ''}</small>
        ${got.length ? `<div class="chips" style="margin-top:6px">${got.join('')}</div>` : ''}
        ${said.length ? `<div class="dbrief">${said.join('')}</div>` : ''}
        <button class="btn ghost sm" style="margin-top:8px" data-site-history="${e.site_id}">Site history</button>
      </div></li>`;
  };

  setHTML(body, `
    <div class="row-between" style="margin:0 0 12px">
      <p class="sub" style="margin:0">${esc(t.person.name)} · ${s.practices} ${T.office}${
    s.practices === 1 ? '' : 's'} of ${s.list_size} on their list${
    s.untimed_calls === s.calls && s.calls
      ? ' · call lengths were not recorded on this day' : ''}</p>
      <button class="btn ghost sm" data-caller="${t.person.id}">Caller summary</button>
    </div>
    <ul class="tl">${t.events.map(row).join('')}</ul>
    ${s.unrung_count ? `<p class="footnote">${s.unrung_count} ${T.office}${
      s.unrung_count === 1 ? '' : 's'} on their list went unrung${
      t.unrung.length ? `: ${t.unrung.slice(0, 6).map((x) => esc(tidyName(x.name))).join(', ')}${
        t.unrung.length > 6 ? ` and ${t.unrung.length - 6} more` : ''}` : ''}.</p>` : ''}`);
}

// ------------------------------------------------------------ drill-downs ---
async function openSiteHistory(siteId) {
  const h = await api.get('/api/sites/' + siteId + '/history');
  const s = h.site;
  const diff = h.attribution && h.attribution.first_visit
    ? (h.attribution.after_60 - h.attribution.before_60) : null;
  openSheet(`<div class="eyebrow">${esc(s.zone || 'Unzoned')} zone · ${esc(s.zip || '')}</div>
    <h3>${esc(tidyName(s.name))}</h3>
    <p class="sub">${esc(s.addr)}, ${esc(s.city || '')}${s.phone ? ' · ' + fmtPhone(s.phone) : ''}</p>
    <div class="stats" style="margin-bottom:14px">
      <div><b>${h.totals.visits}</b><span class="eyebrow">Visits</span></div>
      <div><b>${Math.round(h.totals.inside_seconds / 60)}</b><span class="eyebrow">Minutes total</span></div>
      <div><b>${h.totals.referrals}</b><span class="eyebrow">${T.Referrals}</span></div>
      <div><b>${esc(s.tier || '—')}</b><span class="eyebrow">Tier</span></div>
    </div>
    <div class="oppbox"><b>${esc(s.opportunity)}</b>
      <div style="margin-top:8px;font-size:13px;color:var(--muted)">${esc(s.pitch)}</div></div>
    ${diff !== null ? `<div class="${diff > 0 ? 'ok' : diff < 0 ? 'err' : 'note'}">
      ${T.Referrals} in the 60 days after the first visit: ${h.attribution.after_60},
      against ${h.attribution.before_60} in the 60 before${
        diff === 0 ? ' — no change yet' : diff > 0 ? ` — up ${diff}` : ` — down ${-diff}`}.</div>` : ''}
    ${h.contacts.length ? `<div class="eyebrow">Ask for</div><ul class="roster">${
      h.contacts.map((c) => `<li><b>${esc(c.name)}</b>${c.role ? ', ' + esc(c.role) : ''}
        <small>added by ${esc(c.added_by || 'a rep')} · ${fmtDate(c.created_at)}</small></li>`).join('')
      }</ul>` : ''}
    <div class="eyebrow" style="margin-top:16px">Every visit (${h.visits.length})</div>
    ${h.visits.length ? `<ul class="roster">${h.visits.map((v) => {
      const d = v.debrief || {};
      return `<li><span class="eyebrow">${fmtDateTime(v.checked_in_at)}${
        v.duration_seconds ? ' · ' + Math.round(v.duration_seconds / 60) + ' min' : ''} · ${esc(v.rep || '')}</span>
        <b>${esc(OUTCOMES[v.outcome] || v.outcome || '')}</b>${v.contact_name ? ' — ' + esc(v.contact_name) : ''}
        ${v.meters_from_site != null
          ? `<small>${Number(v.meters_from_site) <= 250 ? 'at the address' : fmtDist(Number(v.meters_from_site)) + ' away'}</small>`
          : '<small>no location recorded</small>'}
        ${d.questions_asked ? `<small><b>They asked:</b> ${esc(d.questions_asked)}</small>` : ''}
        ${d.unprepared_for ? `<small style="color:var(--over)"><b>Unprepared for:</b> ${esc(d.unprepared_for)}</small>` : ''}
        ${v.next_action ? `<small style="color:var(--line)"><b>Next:</b> ${esc(v.next_action)}</small>` : ''}</li>`;
    }).join('')}</ul>` : '<p class="sub">Never visited.</p>'}
    ${h.referrals.length ? `<div class="eyebrow" style="margin-top:16px">${T.Referrals}</div>
      <ul class="roster">${h.referrals.map((r) => `<li><span class="eyebrow">${fmtDate(r.received_date)}</span>
        ${esc(spellTherapy(r.therapy) || `${T.product} not recorded`)} · ${esc(r.status)}${
          r.provider_name ? ' · ' + esc(r.provider_name) : ''}</li>`).join('')}</ul>` : ''}
    <div class="eyebrow" style="margin-top:16px">Providers (${h.providers.length})</div>
    <ul class="roster">${h.providers.map((p) => {
      const pc = p.send_share == null ? '' : Math.round(Number(p.send_share) * 100) + '%';
      return `<li class="${p.is_ig_relevant ? 'rel' : ''}"><b>${esc(p.name)}</b>${
        p.credential ? ', ' + esc(p.credential) : ''}
        <small>${esc(p.subspecialty || p.specialty || '')} · NPI ${esc(p.npi)}</small>
        ${p.sends_to_org ? `<span class="send ${Number(p.send_share) >= 1 ? 'full' : ''}">→ ${
          esc(p.sends_to_org)}${pc ? ' · ' + pc : ''}</span>` : ''}</li>`;
    }).join('')}</ul>
    <div class="sheet-actions" style="margin-top:18px">
      <button class="btn ghost" data-close>Close</button></div>`);
}

async function openRepSummary(repId) {
  const r = await api.get('/api/reps/' + repId + '?days=90');
  const t = r.totals;
  openSheet(`<div class="eyebrow">Last ${r.days} days</div><h3>${esc(r.rep.name)}</h3>
    <p class="sub">${esc(r.rep.email)} · ${esc(r.rep.role)}${
      r.rep.last_login_at ? ' · last signed in ' + fmtDate(r.rep.last_login_at) : ''}</p>
    <div class="stats" style="margin-bottom:14px">
      <div><b>${t.encounters}</b><span class="eyebrow">Encounters</span></div>
      <div><b>${t.unique_sites}</b><span class="eyebrow">Unique sites</span></div>
      <div><b>${Math.round(t.inside_seconds / 3600)}h</b><span class="eyebrow">In offices</span></div>
      <div><b>${Math.round(t.avg_seconds / 60)}</b><span class="eyebrow">Avg minutes</span></div>
      <div><b>${t.with_gps ? Math.round(t.at_address / t.with_gps * 100) + '%' : '—'}</b>
        <span class="eyebrow">At the address</span></div>
    </div>
    <div class="oppbox"><b>Who they actually reached</b>
      <ul><li>${T.Contact}: ${t.saw_prescriber}</li>
      <li>Decision-maker: ${t.saw_coordinator}</li>
      <li>Found the office closed: ${t.found_closed}</li></ul></div>
    <div class="eyebrow" style="margin-top:16px">Where the time went</div>
    ${r.sites.length ? `<table class="grid" style="font-size:13px"><thead><tr>
      <th>Site</th><th>Visits</th><th>Minutes</th></tr></thead><tbody>${
      r.sites.slice(0, 15).map((s) => `<tr><td class="wrap">${esc(tidyName(s.name))}</td>
        <td class="num">${s.visits}</td>
        <td class="num">${Math.round(s.inside_seconds / 60)}</td></tr>`).join('')}</tbody></table>`
      : '<p class="sub">No visits in this window.</p>'}
    ${r.themes.filter((x) => x.gap).length ? `<div class="eyebrow" style="margin-top:16px">What they flagged as gaps</div>
      <ul class="roster">${r.themes.filter((x) => x.gap).slice(0, 12).map((x) =>
        `<li><b>${esc(x.gap)}</b><small>${esc(tidyName(x.site_name))} · ${fmtDate(x.checked_in_at)}</small></li>`).join('')}</ul>` : ''}
    <div class="sheet-actions" style="margin-top:18px">
      <button class="btn ghost" data-close>Close</button></div>`);
}

async function openCallerSummary(userId) {
  const r = await api.get('/api/callers/' + userId + '?days=90');
  const t = r.totals;
  const pct = (n, of) => (of ? `${Math.round((n / of) * 100)}%` : '—');
  openSheet(`<div class="eyebrow">Last ${r.days} days</div><h3>${esc(r.person.name)}</h3>
    <p class="sub">${esc(r.person.email)} · ${esc(r.person.role)}${
  r.person.last_login_at ? ' · last signed in ' + fmtDate(r.person.last_login_at) : ''}</p>
    <div class="stats" style="margin-bottom:14px">
      <div><b>${t.calls}</b><span class="eyebrow">Calls</span></div>
      <div><b>${t.unique_sites}</b><span class="eyebrow">${T.Offices}</span></div>
      <div><b>${pct(t.answered, t.calls)}</b><span class="eyebrow">Somebody answered</span></div>
      <div><b>${t.timed ? hoursMins(t.minutes) : '—'}</b>
        <span class="eyebrow">On the phone</span></div>
      <div><b>${t.timed ? t.avg_minutes : '—'}</b><span class="eyebrow">Avg minutes</span></div>
    </div>
    <div class="oppbox"><b>What the dialling produced</b>
      <ul><li>Visits booked: ${t.booked}</li>
      <li>Marked worth a visit: ${t.leads}</li>
      <li>Call backs arranged: ${t.callbacks}</li>
      <li>Asked not to be called again: ${t.refused}</li></ul></div>
    <div class="oppbox" style="margin-top:12px"><b>How the calls went</b>
      <ul><li>Reached someone who could answer: ${t.reached}</li>
      <li>Blocked at reception: ${t.gatekeeper}</li>
      <li>Voicemail: ${t.voicemail}</li>
      <li>No answer: ${t.no_answer}</li></ul></div>
    ${t.timed < t.calls ? `<p class="footnote">${t.calls - t.timed} of these calls have no
      length recorded, so the hours and the average are drawn from the other ${t.timed}.</p>` : ''}
    <div class="eyebrow" style="margin-top:16px">Where the dialling went</div>
    ${r.sites.length ? `<table class="grid" style="font-size:13px"><thead><tr>
      <th>${T.Office}</th><th>Calls</th><th>Answered</th><th>Minutes</th></tr></thead><tbody>${
  r.sites.slice(0, 15).map((s) => `<tr><td class="wrap">${esc(tidyName(s.name))}</td>
        <td class="num">${s.calls}</td><td class="num">${s.answered}</td>
        <td class="num">${s.minutes || '—'}</td></tr>`).join('')}</tbody></table>`
    : '<p class="sub">No calls in this window.</p>'}
    ${r.notes.length ? `<div class="eyebrow" style="margin-top:16px">What they wrote down</div>
      <ul class="roster">${r.notes.slice(0, 12).map((x) =>
    `<li><b>${esc(x.note || x.next_action)}</b><small>${esc(tidyName(x.site_name))} · ${
      fmtDate(x.called_at)}${x.spoke_with ? ' · ' + esc(x.spoke_with) : ''}</small></li>`).join('')}</ul>` : ''}
    <div class="sheet-actions" style="margin-top:18px">
      <button class="btn ghost" data-close>Close</button></div>`);
}

// Put a booked visit on somebody's route. One tap where there is one answer;
// the dropdown next to it where there is more than one.
async function addBookedStop(planId, siteId, btn) {
  if (btn) { btn.disabled = true; setText(btn, 'Adding…'); }
  try {
    await api.post(`/api/plan/${planId}/stops`, { site_id: siteId });
    await loadRoutes();
    toast('Added to the route');
  } catch (err) {
    toast(err.message);
    if (btn) btn.disabled = false;
  }
}

document.addEventListener('change', (e) => {
  const pick = e.target.closest('[data-apptpick]');
  if (pick && pick.value) {
    addBookedStop(Number(pick.value), Number(pick.dataset.apptpick), null);
  }
});

document.addEventListener('click', (e) => {
  // Nobody is driving that day, so the answer is not a route to join — it is
  // a route that does not exist yet. The sheet opens on that date and zone
  // rather than on today, which is never the day in question.
  const plan = e.target.closest('[data-planday]');
  if (plan) {
    openAssign({ date: plan.dataset.planday, zone: plan.dataset.planzone || null });
    return;
  }
  const add = e.target.closest('[data-addappt]');
  if (add) {
    addBookedStop(Number(add.dataset.addappt), Number(add.dataset.site), add);
    return;
  }
  // Right idea, wrong day. The practice goes back in the pool flagged, and
  // the next route built for its zone picks it up without anybody having to
  // remember. This is the answer for a lead an hour outside the zone being
  // routed today, which "Add to a route" could never be.
  const pri = e.target.closest('[data-leadpri]');
  if (pri) {
    pri.disabled = true;
    api.post(`/api/leads/${Number(pri.dataset.leadpri)}/action`, { action: 'priority' })
      .then(() => { toast('Flagged for the next route in its zone.'); return loadLeads(); })
      .catch((err) => { toast(err.message); pri.disabled = false; });
    return;
  }
  // The honest answer, which had nowhere to go before. A reason is asked for
  // because "we decided not to bother with this practice" is a fair thing to
  // be asked about in six months.
  const drop = e.target.closest('[data-leaddrop]');
  if (drop) {
    openDismissLead(Number(drop.dataset.leaddrop), drop.dataset.leadname || `this ${T.office}`);
    return;
  }
  // Given to a person by name, with a date. It lands in their own "handed to
  // you" strip on whichever screen they work from, rather than becoming a
  // stop on a route that does not suit it.
  const give = e.target.closest('[data-leadgive]');
  if (give) {
    openGiveLead(Number(give.dataset.leadgive), give.dataset.leadname || `this ${T.office}`)
      .catch((err) => toast(err.message));
    return;
  }
  // A practice with a patient waiting is not a sales lead, and "add it to a
  // route" is the wrong answer to it.
  const intake = e.target.closest('[data-leadintake]');
  if (intake) {
    intake.disabled = true;
    api.post(`/api/leads/${Number(intake.dataset.leadintake)}/action`, { action: 'intake' })
      .then(() => { toast('Sent to intake.'); return loadLeads(); })
      .catch((err) => { toast(err.message); intake.disabled = false; });
    return;
  }
  // Seen it. Nothing about the day or the practices changes — this only
  // takes the notice off the list, and puts it back if the button says so.
  const ack = e.target.closest('[data-ack]');
  if (ack) {
    const id = Number(ack.dataset.ack);
    const undo = !!ack.dataset.acked;
    ack.disabled = true;
    (undo ? api.del(`/api/plans/${id}/ack`) : api.post(`/api/plans/${id}/ack`, {}))
      .then(() => loadMissedStops())
      .catch((err) => { toast(err.message); ack.disabled = false; });
    return;
  }
  if (e.target.closest('#missedAckAll')) {
    api.post('/api/plans/missed/ack-all', { days: 14 })
      .then(() => loadMissedStops())
      .catch((err) => toast(err.message));
    return;
  }
  if (e.target.closest('#missedSeen')) {
    MISSED_SEEN = !MISSED_SEEN;
    loadMissedStops().catch((err) => toast(err.message));
    return;
  }
  const sh = e.target.closest('[data-site-history]');
  if (sh) { openSiteHistory(Number(sh.dataset.siteHistory)); return; }
  const wt = e.target.closest('[data-whotoggle]');
  if (wt) {
    const id = Number(wt.dataset.whotoggle);
    if (WHO_OPEN.has(id)) WHO_OPEN.delete(id); else WHO_OPEN.add(id);
    loadWhoHas().catch(() => {});
    return;
  }
  const mv = e.target.closest('[data-moveasg]');
  if (mv) { moveAssignment(Number(mv.dataset.moveasg), Number(mv.dataset.from)); return; }
  const dp = e.target.closest('[data-dropasg]');
  if (dp) { dropAssignment(Number(dp.dataset.dropasg), dp); return; }
  const cl = e.target.closest('[data-caller]');
  if (cl) { openCallerSummary(Number(cl.dataset.caller)); return; }
  const rp = e.target.closest('[data-rep]');
  if (rp) { openRepSummary(Number(rp.dataset.rep)); }
});

// -------------------------------------------------------------- debriefs ---

// Short forms for the table, where the full sentence would not fit. The
// server sends the long labels with the counts above; these are the same four
// answers in two or three words.
const STANCE_WORDS = {
  has_patient: 'Has a patient', interested: 'Interested',
  not_now: 'Not now', no_access: 'No access',
};

async function loadDebriefs() {
  const d = await api.get('/api/debriefs?days=90');
  const t = d.totals;
  setHTML(document.getElementById('dbStats'), `
    <div><b>${t.encounters}</b><span class="eyebrow">Encounters / 90d</span></div>
    <div><b>${Math.round(t.avg_seconds / 60) || 0}</b><span class="eyebrow">Avg minutes inside</span></div>
    <div><b>${Math.round(t.total_seconds / 3600)}h</b><span class="eyebrow">Total time in offices</span></div>
    <div><b>${t.went_well}</b><span class="eyebrow">Went well</span></div>
    <div><b>${t.flagged_gaps}</b><span class="eyebrow">Gaps flagged</span></div>`);

  const body = document.getElementById('dbBody');
  if (!d.debriefs.length) {
    setHTML(body, '<div class="empty"><p>No debriefs yet. They appear here as soon as a rep ' +
      'finishes an encounter.</p></div>');
    return;
  }

  const list = (rows, empty) => rows.length
    ? `<ul class="roster">${rows.map((g) => `<li><b>${esc(g.text)}</b>
        <small>${esc(g.site)} · ${esc(g.rep)} · ${fmtDate(g.when)}</small></li>`).join('')}</ul>`
    : `<p class="sub">${empty}</p>`;

  // The one block on this screen that is about outcomes rather than effort.
  // Everything else here counts what the reps did; this counts what the
  // practices said back.
  const stanceTone = {
    has_patient: 'done', interested: 'a', not_now: '', no_access: 'over',
  };
  const stances = (d.stances || []).some((s) => s.n) ? `
    <h2 class="sec" style="margin-top:22px">Where ${T.offices} stand</h2>
    <div class="alist">${(d.stances || []).map((s) => `
      <div class="qrow"><span class="nm"><strong>${esc(s.label)}</strong></span>
        <span class="tel"><span class="chip ${stanceTone[s.stance] || ''}">${s.n}</span></span>
      </div>`).join('')}</div>
    ${d.stance_unknown ? `<p class="footnote">${d.stance_unknown} visit${
      d.stance_unknown === 1 ? ' was' : 's were'} written up before this question existed,
      so nothing was recorded for ${d.stance_unknown === 1 ? 'it' : 'them'}.</p>` : ''}` : '';

  // One heading, not two.
  //
  // "Gaps" and "Questions asked" were two lists of the same thing: what a rep
  // was asked at a door and could not answer. They came from two fields on
  // two versions of the debrief, so they were rendered as two sections —
  // which split one answer across two headings and made each look thinner
  // than it was. A manager reading this is looking for what to put in the
  // cheat sheets, and that is one list.
  const unanswered = [...(d.gaps || []), ...(d.questions || [])];

  setHTML(body, `
    ${stances}
    <h2 class="sec" style="margin-top:22px">Questions they could not answer</h2>
    <p class="sub" style="margin:2px 0 10px">What was asked at a door and went
      unanswered. This is the list the cheat sheets are written from.</p>
    ${list(unanswered, 'Nothing captured yet.')}

    <h2 class="sec" style="margin-top:26px">Every encounter</h2>
    <table class="grid cards"><thead><tr>
      <th>When</th><th>Site</th><th>Rep</th><th>Mins</th><th>How it went</th><th>Where they stand</th><th>Spoke with</th><th>Next</th>
      </tr></thead><tbody>${d.debriefs.map((r) => `<tr>
        <td data-label="When">${fmtDate(r.checked_in_at)}</td>
        <td class="wrap" data-label="Site">${esc(tidyName(r.site_name))}</td>
        <td data-label="Rep">${esc(tidyName(r.rep))}</td>
        <td class="num" data-label="Mins">${r.duration_seconds ? Math.round(r.duration_seconds / 60) : '—'}</td>
        <td class="wrap" data-label="How it went">${esc((r.debrief && r.debrief.how_it_went) || '—')}</td>
        <td class="wrap" data-label="Where they stand">${esc(STANCE_WORDS[r.debrief && r.debrief.practice_stance] || '—')}</td>
        <td class="wrap" data-label="Spoke with">${esc(r.contact_name || '—')}${r.contact_role ? ', ' + esc(r.contact_role) : ''}</td>
        <td class="wrap" data-label="Next">${esc(r.next_action || '—')}</td>
      </tr>`).join('')}</tbody></table>`);
}

// ----------------------------------------------------------- talk track ----
// ------------------------------------------------- what a caller says -------
//
// A form rather than the JSON box the talk track still uses. The reason is
// what this gets edited for: filling in the answers nobody at the pharmacy has
// given yet. Somebody doing that should not have to get a comma right.

const ASK_LABEL = {
  name: `Confirming the ${T.office} name`,
  contact: `Who handles ${T.referrals} — the one that matters`,
  policy: 'Whether they see reps',
  days: `Which days the ${T.contact} is in`,
  window: 'The best day and time',
  phone: 'A better number',
};
const CLOSE_LABEL = {
  walk_in: 'Where they take drop-ins',
  appointment: 'Where it is appointment only',
  unknown: 'Where we do not know yet',
};
const BRANCH_LABEL = {
  gatekeeper: 'Blocked at reception',
  callback: 'Asked to call back',
  refused: 'Asked not to be called',
  wrong_number: 'Wrong number',
  voicemail: 'Voicemail',
  no_answer: 'No answer',
};

function callTrackFields(t) {
  const area = (id, label, value, rows = 3) =>
    `<label class="f"><span class="eyebrow">${esc(label)}</span>
      <textarea id="${id}" rows="${rows}">${esc(value || '')}</textarea></label>`;
  const group = (title, obj, labels, prefix) =>
    `<div class="eyebrow" style="margin-top:16px">${esc(title)}</div>`
    + Object.keys(labels).map((k) =>
      area(`${prefix}_${k}`, labels[k], (obj || {})[k], 2)).join('');

  return `
    ${area('ct_opener', 'The opening line', t.opener, 4)}
    <label class="f"><span class="eyebrow">Note under it</span>
      <input id="ct_opener_note" value="${esc(t.opener_note || '')}"></label>
    ${group('The six questions — only the outstanding ones show on a call', t.asks, ASK_LABEL, 'ct_ask')}
    ${area('ct_ask_note', 'Note under the questions', t.ask_note, 3)}
    ${group('Asking for the visit', t.close, CLOSE_LABEL, 'ct_close')}
    ${group('When it goes another way', t.branches, BRANCH_LABEL, 'ct_branch')}
    <div class="eyebrow" style="margin-top:16px">Do not say</div>
    ${(t.avoid || []).map((a, i) => `
      <label class="f"><span class="eyebrow">Line ${i + 1}</span>
        <input id="ct_avoid_t${i}" value="${esc(a.text || '')}"></label>
      <label class="f"><span class="eyebrow">Why</span>
        <textarea id="ct_avoid_n${i}" rows="2">${esc(a.note || '')}</textarea></label>`).join('')}`;
}

function collectCallTrack(t) {
  const val = (id) => { const el = $id(id); return el ? el.value.trim() : ''; };
  const pick = (labels, prefix) => Object.fromEntries(
    Object.keys(labels).map((k) => [k, val(`${prefix}_${k}`)]).filter(([, v]) => v)
  );
  return {
    opener: val('ct_opener'),
    opener_note: val('ct_opener_note'),
    asks: pick(ASK_LABEL, 'ct_ask'),
    ask_note: val('ct_ask_note'),
    close: pick(CLOSE_LABEL, 'ct_close'),
    branches: pick(BRANCH_LABEL, 'ct_branch'),
    avoid: (t.avoid || []).map((a, i) => ({
      text: val(`ct_avoid_t${i}`), note: val(`ct_avoid_n${i}`),
    })).filter((a) => a.text),
  };
}

async function openCallTrack() {
  const t = await api.get('/api/call-track');
  openSheet(`<div class="eyebrow">Phone script</div><h3>What a caller says</h3>
    <p class="sub">This is what comes up on the caller's screen beside the dial button.
      Only the questions ${T.a_office} still owes an answer on are shown, so the list
      stays short. Anything still marked PLACEHOLDER is an answer nobody here has
      given yet — a caller reads it out as written, so it is better left visible than
      guessed.</p>
    ${callTrackFields(t)}
    <div class="sheet-actions"><button class="btn ghost" id="ctCancel">Cancel</button>
      <button class="btn blue" id="ctSave">Save</button></div>
    <div id="ctErr"></div>`);
  $id('ctCancel').onclick = closeSheet;
  $id('ctSave').onclick = async (e) => {
    e.target.disabled = true;
    setHTML($id('ctErr'), '');
    try {
      await api.put('/api/call-track', collectCallTrack(t));
      closeSheet();
      toast('Phone script saved — callers see it on their next call');
    } catch (err) {
      setHTML($id('ctErr'), `<div class="err">${esc(err.message)}</div>`);
      e.target.disabled = false;
    }
  };
}

async function openTalkTrack() {
  const track = await api.get('/api/talk-track');
  openSheet(`<div class="eyebrow">Discussion template</div><h3>What the rep covers</h3>
    <p class="sub">This is what comes up on their phone when they walk in. Edit it as
    JSON for now — sections with a title and a list of items, each item with
    text and an optional note.</p>
    <label class="f"><span class="eyebrow">Talk track</span>
      <textarea id="ttJson" style="min-height:340px;font-family:var(--mono);font-size:13px"
      >${esc(JSON.stringify(track, null, 2))}</textarea></label>
    <div class="sheet-actions"><button class="btn ghost" id="ttCancel">Cancel</button>
      <button class="btn blue" id="ttSave">Save</button></div>
    <div id="ttErr"></div>`);
  document.getElementById('ttCancel').onclick = closeSheet;
  document.getElementById('ttSave').onclick = async (e) => {
    e.target.disabled = true;
    setHTML(document.getElementById('ttErr'), '');
    let parsed;
    try {
      parsed = JSON.parse(document.getElementById('ttJson').value);
    } catch (err) {
      setHTML(document.getElementById('ttErr'), '<div class="err">That is not valid JSON: ' + esc(err.message) + '</div>');
      e.target.disabled = false;
      return;
    }
    try {
      await api.put('/api/talk-track', parsed);
      closeSheet(); toast('Talk track saved');
    } catch (err) {
      setHTML(document.getElementById('ttErr'), '<div class="err">' + esc(err.message) + '</div>');
      e.target.disabled = false;
    }
  };
}

// ---------------------------------------------------------------- people ---
// The people who have been taken off the app. Shown only when there are any:
// an empty "Removed people" heading is a question nobody asked.
async function loadRemoved() {
  const box = $id('goneBox');
  if (!box) return;
  let gone = [];
  try { gone = await api.get('/api/users?removed=1'); } catch (e) { return; }
  box.hidden = !gone.length;
  const n = $id('goneN');
  if (n) setText(n, gone.length ? String(gone.length) : '');
  const list = $id('goneList');
  if (!list) return;
  setHTML(list, `<div class="alist">${gone.map((u) => `<div class="arow">
    <span class="nm"><strong>${esc(tidyName(u.name))}</strong><small>${[
    esc(u.email), esc(u.role),
    u.removed_at ? `removed ${esc(fmtDate(u.removed_at))}` : null,
  ].filter(Boolean).join(' · ')}</small></span>
    <button class="btn ghost sm" data-restore="${u.id}"
      data-name="${esc(tidyName(u.name))}">Bring back</button>
  </div>`).join('')}</div>
  <p class="footnote">Everything they did is still here, under their name. Bringing
  somebody back gives them the role they had${
  gone.some((u) => !u.has_password) ? ' — anyone who never set a password will need a new invite link' : ''}.</p>`);
}

// Whether somebody has signed in is settled by whether they have a password,
// not by whether an invite link happens to be outstanding.
//
// "Invite pending" was `invite_token IS NOT NULL`, and pressing "Invite link"
// on an account that already signs in mints a new token — so a manager who
// had been using the app for a week, and whose last sign-in was on the row
// beside it, was labelled as never having arrived. A pending link is not a
// pending account.
function statusChipFor(u) {
  if (!u.active) return '<span class="chip">disabled</span>';
  if (!u.has_password) return '<span class="chip warn">invite pending</span>';
  return '<span class="chip done">active</span>'
    + (u.invite_pending ? ' <span class="chip">reset link out</span>' : '');
}

async function loadUsers() {
  USERS = await api.get('/api/users');
  await loadRemoved();
  const list = $id('userList');
  if (list) setHTML(list, `<table class="grid cards"><thead><tr>
    <th>Name</th><th>Email</th><th>Role</th><th>Status</th><th>Last sign-in</th><th></th>
    </tr></thead><tbody>${USERS.map((u) => `<tr>
      <td data-label="Name"><input class="namefield" data-rename="${u.id}"
        value="${esc(tidyName(u.name))}" maxlength="80" aria-label="Name"
        autocomplete="off" spellcheck="false"></td>
      <td class="wrap" data-label="Email">${esc(u.email)}</td>
      <td data-label="Role"><select data-role="${u.id}">
        ${['rep','manager','owner','intake','caller'].map((r) =>
          `<option ${r === u.role ? 'selected' : ''}>${r}</option>`).join('')}
      </select></td>
      <td data-label="Status">${statusChipFor(u)}</td>
      <td data-label="Last sign-in">${u.last_login_at ? fmtDate(u.last_login_at) : '—'}</td>
      <td class="act" style="white-space:nowrap">
        <button class="btn ghost sm" data-reinvite="${u.id}"
          data-has-password="${u.has_password ? 'true' : 'false'}"
          data-name="${esc(tidyName(u.name))}">${
  u.has_password ? 'Reset sign-in' : 'Invite link'}</button>
        <button class="btn ghost sm" data-toggle="${u.id}" data-active="${u.active}">
          ${u.active ? 'Disable' : 'Enable'}</button>
        ${u.id === (ME && ME.user && ME.user.id) ? ''
    : `<button class="btn ghost sm danger" data-remove="${u.id}"
         data-name="${esc(tidyName(u.name))}">Remove</button>`}</td>
    </tr>`).join('')}</tbody></table>`);

  fillRepFilter();
}

function openInvite() {
  openSheet(`<div class="eyebrow">Invite</div><h3>Add someone</h3>
    <p class="sub">They get a one-time link to set their own password. It expires in 14 days.</p>
    <label class="f"><span class="eyebrow">Name</span><input id="iName" required></label>
    <label class="f"><span class="eyebrow">Email</span><input id="iEmail" type="email" required></label>
    <label class="f"><span class="eyebrow">Role</span><select id="iRole">
      <option value="rep">Rep — own route, logs visits</option>
      <option value="manager">Manager — assigns routes, sees everyone, imports data</option>
      <option value="owner">Owner — read-only dashboard</option>
      <option value="intake">Intake — logs ${T.referrals} received</option>
      <option value="caller">Caller — works the phones ahead of the reps</option>
    </select></label>
    <div class="sheet-actions"><button class="btn ghost" id="iCancel">Cancel</button>
      <button class="btn blue" id="iGo">Create invite</button></div>
    <div id="iOut"></div>`);
  document.getElementById('iCancel').onclick = closeSheet;
  document.getElementById('iGo').onclick = async (e) => {
    e.target.disabled = true;
    try {
      const r = await api.post('/api/users', {
        name: document.getElementById('iName').value.trim(),
        email: document.getElementById('iEmail').value.trim(),
        role: document.getElementById('iRole').value,
      });
      setHTML(document.getElementById('iOut'), `<div class="ok">
        Invite created for ${esc(r.user.email)}. Send them this link:</div>
        <label class="f"><input readonly value="${esc(r.invite_url)}"
          data-select-all style="font-family:var(--mono);font-size:13px"></label>`);
      await loadUsers();
    } catch (err) {
      setHTML(document.getElementById('iOut'), '<div class="err">' + esc(err.message) + '</div>');
      e.target.disabled = false;
    }
  };
}

// ------------------------------------------------------------------ data ---
// Every import keeps the record of what its file contained, so "why is nothing
// from that spreadsheet scoring" is answerable months later without the
// spreadsheet. The last column opens it.
let BATCHES = [];

async function loadHistory() {
  const rows = await api.get('/api/import/history');
  BATCHES = rows;
  const el = document.getElementById('impHistory');
  if (!rows.length) { setHTML(el, '<div class="empty"><p>No imports yet.</p></div>'); return; }
  setHTML(el, `<table class="grid cards"><thead><tr>
    <th>When</th><th>File</th><th>By</th><th>Rows</th><th>Sites +/~</th><th>Providers +/~</th><th></th>
    </tr></thead><tbody>${rows.map((b) => {
      const thin = Object.values((b.audit && b.audit.fields) || {})
        .filter((f) => !f.mapped || !f.filled).length;
      return `<tr>
      <td data-label="When">${fmtDateTime(b.created_at)}</td>
      <td data-label="File">${esc(b.filename)}</td>
      <td data-label="By">${esc(tidyName(b.uploaded_by_name || 'command line'))}</td>
      <td class="num" data-label="Rows">${b.row_count}</td>
      <td class="num" data-label="Sites +/~">${b.sites_created} / ${b.sites_updated}</td>
      <td class="num" data-label="Providers +/~">${b.providers_created} / ${b.providers_updated}</td>
      <td class="num act"><button class="btn ghost sm" data-batch="${b.id}">What was in it${
        thin ? ` <span class="chip over">${thin} empty</span>` : ''}</button></td>
    </tr>`; }).join('')}</tbody></table>`);
}

document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-batch]');
  if (!btn) return;
  const b = BATCHES.find((x) => String(x.id) === btn.dataset.batch);
  if (!b) return;
  const w = b.warnings || [];
  openSheet(`
    <h3>${esc(b.filename)}</h3>
    <p class="sub">Imported ${fmtDateTime(b.created_at)} by
      ${esc(b.uploaded_by_name || 'the command line')}.</p>
    ${b.audit && b.audit.fields ? auditCard(b.audit)
      : '<div class="note">This import ran before the app kept a record of what '
        + 'was in the file. Re-import it to get one.</div>'}
    ${w.length ? `<div class="card"><div class="eyebrow">Notes at the time</div>
      <ul style="margin:7px 0 0;padding-left:17px">${w.slice(0, 20).map((x) =>
        `<li>${esc(x.detail)}</li>`).join('')}</ul></div>` : ''}
    <div class="sheet-actions"><button class="btn ghost" data-close>Close</button></div>`);
});

// ---- calling: what came back, and what to send out ------------------------
//
// The manager's half of the calling loop. The top of the tab is the output —
// practices the phone warmed up, which are the ones to route next. The bottom
// is the input: hand a caller a specific list when the queue's own order is
// not what this week needs.

let ASG_SITES = [], ASG_MATCHED = 0, ASG_READY = false;
const ASG_PICKED = new Set();

async function loadLeads() {
  const rows = await api.get('/api/calls/leads?state=lead');
  const el = document.getElementById('leadList');
  if (!rows.length) {
    setHTML(el, `<div class="empty"><p>No ${T.office} has been marked worth a visit yet.
      A caller sets this on the call itself, under "Is this worth a rep's visit?".</p></div>`);
    return;
  }
  // A practice already on somebody's route is not waiting for a decision, so
  // it says who is going and when instead of offering to route it again.
  const waiting = rows.filter((s) => !s.planned_date).length;
  setHTML(el, `<div class="alist">${rows.map((s) => `
    <div class="arow is-lead${s.planned_date ? ' is-booked' : ''}">
      <span class="chip ${String(s.tier || '').toLowerCase()}">${esc(s.tier || '')}</span>
      <span class="nm"><strong>${esc(tidyName(s.name))}</strong><small>${[
        esc(s.city || ''), esc(s.zone || 'Unzoned'),
        s.referral_contact ? 'ask for ' + esc(s.referral_contact) : null,
        s.best_window ? esc(s.best_window) : null,
        s.visit_policy === 'appointment' ? 'appointment only' : null,
      ].filter(Boolean).join(' · ')}</small>
      ${s.lead_note ? `<small class="leadmark">${esc(s.lead_note)}</small>` : ''}</span>
      <span class="sub" style="text-align:right;font-size:13px">
        ${esc(tidyName(s.lead_by_name || 'a caller'))}<br>${s.lead_at ? fmtDate(s.lead_at) : ''}</span>
      ${s.planned_date
    ? `<span class="chip done">${esc(tidyName(s.planned_rep || 'a rep'))} · ${
      esc(fmtDate(`${String(s.planned_date).slice(0, 10)}T12:00:00Z`).replace(/^\w+, /, ''))}</span>`
    : `<button class="btn blue sm" data-leadroute="${s.id}"
         data-leadzone="${esc(s.zone || '')}"
         data-leadname="${esc(tidyName(s.name))}">Add to a route</button>
       <button class="btn ghost sm" data-leadpri="${s.id}"
         title="Back in the pool, flagged. The next route built for ${
  esc(s.zone || 'its zone')} picks it up.">Priority next time</button>
       <button class="btn ghost sm" data-leadgive="${s.id}"
         data-leadname="${esc(tidyName(s.name))}">Assign to…</button>
       <button class="btn ghost sm" data-leadintake="${s.id}"
         data-leadname="${esc(tidyName(s.name))}"
         title="They have a patient for us — this is not a sales call">Send to intake</button>
       <button class="btn ghost sm" data-leaddrop="${s.id}"
         data-leadname="${esc(tidyName(s.name))}">Not worth it</button>`}
      ${s.lead_action === 'priority' ? '<span class="chip a">priority</span>' : ''}
      ${s.lead_action === 'assigned' ? `<span class="chip done">with ${
  esc(tidyName(s.lead_action_who || 'somebody'))}</span>` : ''}
      ${s.lead_action === 'intake' ? '<span class="chip done">with intake</span>' : ''}
      <button class="btn ghost sm" data-unlead="${s.id}">Clear</button>
    </div>`).join('')}</div>
    <p class="footnote">${waiting
    ? `${countOf(waiting, 'office', 'practices')} waiting for a route.`
    : 'Every one of these is on somebody\'s route.'}</p>`);
}

// Hand it to a person.
//
// The third answer to a lead, and the one his note asked for: a practice an
// hour outside the zone being routed today does not belong on anybody's day,
// but it does belong to somebody. A date is optional — "when you get to it"
// is a real instruction — but a note is worth asking for, because the person
// receiving it only sees the practice name and whatever is written here.
let LEAD_PEOPLE = [];

async function openGiveLead(siteId, name) {
  if (!LEAD_PEOPLE.length) LEAD_PEOPLE = await api.get('/api/users').catch(() => []);
  // Anybody who works a list: a rep can go, a caller can ring, a manager can
  // cover, intake can take it if it turns out to be a patient.
  const people = LEAD_PEOPLE.filter((u) => u.active
    && ['rep', 'caller', 'manager', 'intake'].includes(u.role));
  openSheet(`
    <h3>Hand ${esc(name)} to somebody</h3>
    <p class="sub">It shows up in their own follow-ups, on whichever screen
      they work from, and comes off the list here.</p>
    <label class="f"><span class="eyebrow">Who</span>
      <select id="giveWho">
        <option value="">Pick a person…</option>
        ${people.map((u) => `<option value="${u.id}">${esc(u.name)} · ${esc(u.role)}</option>`).join('')}
      </select></label>
    <label class="f"><span class="eyebrow">By when (optional)</span>
      <input id="giveWhen" type="date"></label>
    <label class="f"><span class="eyebrow">What should they do?</span>
      <input id="giveWhy" placeholder="e.g. ring and ask for the MA on duty"></label>
    <div class="row-right" style="margin-top:var(--s4)">
      <button class="btn ghost" data-close>Cancel</button>
      <button class="btn blue" id="giveGo">Hand it over</button>
    </div>`);
  const go = document.getElementById('giveGo');
  go.onclick = async () => {
    const who = Number(document.getElementById('giveWho').value);
    if (!who) { toast('Pick who should do it.'); return; }
    go.disabled = true;
    try {
      await api.post(`/api/leads/${siteId}/action`, {
        action: 'assigned',
        assigned_to: who,
        due_on: document.getElementById('giveWhen').value || null,
        reason: (document.getElementById('giveWhy').value || '').trim() || null,
      });
      closeSheet();
      await loadLeads();
    } catch (e) { toast(e.message); go.disabled = false; }
  };
}

// Not worth it, with a reason.
//
// A reason is asked for rather than offered, because this is the one action
// here that ends with nobody ever visiting the practice, and "who decided we
// would not bother with Dayton Arthritis" is a fair question to be asked six
// months from now. The answer is kept; nothing is deleted.
function openDismissLead(siteId, name) {
  openSheet(`
    <h3>Not worth a visit</h3>
    <p class="sub">${esc(name)} comes off the list and stops appearing in
      follow-ups. The ${T.office} itself is untouched — a caller can mark it
      again later if something changes.</p>
    <label class="f"><span class="eyebrow">Why not? (kept on the record)</span>
      <input id="dropWhy" placeholder="e.g. closed, or nothing we supply is prescribed here"></label>
    <div class="row-right" style="margin-top:var(--s4)">
      <button class="btn ghost" data-close>Cancel</button>
      <button class="btn blue" id="dropGo">Take it off the list</button>
    </div>`);
  const go = document.getElementById('dropGo');
  go.onclick = async () => {
    const reason = (document.getElementById('dropWhy').value || '').trim();
    if (!reason) { toast('A reason, however short.'); return; }
    go.disabled = true;
    try {
      await api.post(`/api/leads/${siteId}/action`, { action: 'dismissed', reason });
      closeSheet();
      await loadLeads();
    } catch (e) { toast(e.message); go.disabled = false; }
  };
}

// Put one of them on a route. The routes that already exist come first —
// adding a stop to Tuesday is the cheap answer and usually the right one —
// and building a new day is underneath, for when there is nothing to join.
async function openLeadRoute(siteId, siteName, zone) {
  const plans = await api.get('/api/plans');
  const today = todayBiz();
  const day = (p) => String(p.plan_date).slice(0, 10);
  const ahead = plans.filter((p) => day(p) >= today)
    .sort((a, b) => day(a).localeCompare(day(b)) || String(a.rep_name).localeCompare(b.rep_name));
  // A route into the practice's own zone is the one the rep is already driving
  // past, so those are offered first.
  const near = zone ? ahead.filter((p) => p.zone === zone) : [];
  const rest = ahead.filter((p) => !near.includes(p));

  const row = (p) => `<button class="btn ghost rowbtn" data-pickplan="${p.id}">
    <span><strong>${esc(tidyName(p.rep_name))}</strong>
      <small>${esc(fmtDate(`${day(p)}T12:00:00Z`))} · ${esc(p.zone || 'no zone')} · ${
  plural(p.stops, 'stop')}</small></span></button>`;

  openSheet(`<div class="eyebrow">Worth a visit</div>
    <h3>${esc(siteName)}</h3>
    <p class="sub">Add it to a route somebody is already driving, or start a new day.</p>
    ${near.length ? `<div class="eyebrow" style="margin-top:4px">In ${esc(zone)}</div>
      <div class="rowlist">${near.map(row).join('')}</div>` : ''}
    ${rest.length ? `<div class="eyebrow" style="margin-top:12px">${
  near.length ? 'Other routes' : 'Routes coming up'}</div>
      <div class="rowlist">${rest.map(row).join('')}</div>` : ''}
    ${!ahead.length ? `<div class="empty"><p>No routes from today on.</p></div>` : ''}
    <div class="sheet-actions">
      <button class="btn ghost" id="lrCancel">Cancel</button>
      <button class="btn blue" id="lrNew">Build a new route</button>
    </div>`);

  document.getElementById('lrCancel').onclick = closeSheet;
  document.getElementById('lrNew').onclick = () => openAssign({ zone: zone || null });
  document.querySelectorAll('[data-pickplan]').forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      try {
        await api.post(`/api/plan/${b.dataset.pickplan}/stops`, { site_id: siteId });
        closeSheet();
        await loadRoutes();
        await loadLeads();
        toast('Added to the route');
      } catch (err) { toast(err.message); b.disabled = false; }
    };
  });
}

// The pool a manager assigns from. Asking the server to narrow it keeps this
// honest at any size: pulling the whole book and sifting it here meant "never
// called" really meant "never called, among the first few hundred we had".
const ASG_PAGE = 200;

async function loadAssignable(firstRun) {
  const p = new URLSearchParams({ sort: 'score', limit: String(ASG_PAGE) });
  const state = document.getElementById('asgState').value;
  p.set('call_state', state === 'all' ? 'callable' : state);
  const zone = document.getElementById('asgZone').value;
  if (zone) p.set('zone', zone);
  const q = document.getElementById('asgQ').value.trim();
  if (q) p.set('q', q);

  const [sites, users] = await Promise.all([
    api.get('/api/sites?' + p.toString()),
    firstRun ? api.get('/api/users') : Promise.resolve(null),
  ]);
  ASG_SITES = sites.sites || [];
  ASG_MATCHED = sites.count || 0;

  if (users) {
    const callers = users.filter((u) => u.active && CAN_CALL.has(u.role));
    setHTML(document.getElementById('asgWho'), callers.length
      ? callers.map((u) => `<option value="${u.id}">${esc(u.name)}</option>`).join('')
      : '<option value="">No caller accounts yet</option>');
    const zones = await api.get('/api/zones');
    const zoneOpts = '<option value="">All zones</option>'
      + (zones || []).map((z) => `<option>${esc(z.name)}</option>`).join('');
    setHTML(document.getElementById('asgZone'), zoneOpts);
    // the batch card draws from the same two lists
    const bkWho = document.getElementById('bkWho');
    const bkZone = document.getElementById('bkZone');
    if (bkWho) setHTML(bkWho, document.getElementById('asgWho').innerHTML);
    if (bkZone) setHTML(bkZone, zoneOpts);
  }
  renderAssignable();
}

// ------------------------------------------------------- who has what ------
//
// A manager could hand somebody forty practices and never see the list again.
// "What did I give Nora", "is she through it", "take that one off, she is out
// Thursday" — none of those had an answer, and the only place the list existed
// was on the caller's own screen, which a manager cannot open.
//
// Collapsed by default, because the useful part is the line: how many they
// have, how many are still unrung, anything overdue. The list underneath is
// for when the answer is "take that one off".
let WHO_OPEN = new Set();

async function loadWhoHas() {
  const r = await api.get('/api/calls/assigned');
  const el = document.getElementById('whoHas');
  if (!el) return;

  const working = r.callers.filter((c) => c.active || c.total);
  if (!working.length) {
    setHTML(el, '<div class="empty"><p>No caller accounts yet. Add one under '
      + '<a href="/manage?view=people">People</a> and their list will show up here.</p></div>');
    return;
  }

  const card = (c) => {
    const open = WHO_OPEN.has(c.id);
    // Three numbers, and only one of them is ever a problem. "25 on the list"
    // is the size of their territory; "25 still to ring" is a backlog; an
    // overdue one is a promise already broken.
    const line = !c.total
      ? 'Nothing assigned'
      : [
        `${c.total} on the list`,
        c.unrung ? `${c.unrung} still to ring` : 'all rung at least once',
        c.with_note ? `${c.with_note} with a note` : null,
      ].filter(Boolean).join(' · ');

    const rows = !open ? '' : (c.sites.length ? `<div class="alist">${c.sites.map((s) => `
      <div class="qrow">
        <span class="nm">
          <strong>${esc(tidyName(s.name))}</strong>
          <small>${esc([s.city, s.zone].filter(Boolean).join(' · '))}${
  s.assign_due ? ` · wanted by ${esc(fmtDate(s.assign_due))}` : ''}${
  s.assigned_by_name ? ` · from ${esc(s.assigned_by_name)}` : ''}</small>
          ${s.assign_note ? `<small class="note">“${esc(s.assign_note)}”</small>` : ''}
        </span>
        <span class="tel">${s.rung_since
    ? `<span class="chip done">rung ${esc(fmtDate(s.last_call_at))}</span>`
    : (s.assign_due && s.assign_due < r.today
      ? '<span class="chip over">overdue</span>'
      : '<span class="chip">not rung yet</span>')}</span>
        <span class="act">
          <button class="btn ghost sm" data-moveasg="${s.id}" data-from="${c.id}">Move</button>
          <button class="btn ghost sm" data-dropasg="${s.id}">Take off</button>
        </span>
      </div>`).join('')}</div>`
      : '<p class="sub" style="padding:12px">Nothing on this list.</p>');

    return `<div class="card" style="margin-bottom:12px">
      <div class="qrow">
        <span class="nm"><strong>${esc(c.name)}</strong><small>${esc(line)}${
  c.active ? '' : ' · account removed'}</small></span>
        <span class="tel">${c.overdue
    ? `<span class="chip over">${c.overdue} overdue</span>`
    : (c.unrung ? `<span class="chip a">${c.unrung} to do</span>`
      : (c.total ? '<span class="chip done">list rung</span>'
        : '<span class="chip over">needs a list</span>'))}</span>
        <span class="act">
          <button class="btn ghost sm" data-whotoggle="${c.id}">${
  open ? 'Hide the list' : 'Show the list'}</button>
        </span>
      </div>
      ${rows}</div>`;
  };

  setHTML(el, working.map(card).join('')
    + (r.orphaned ? `<p class="footnote">${r.orphaned} ${T.office}${r.orphaned === 1 ? ' is' : 's are'}
       still assigned to somebody whose account has been removed. Move them to a
       working caller and they come back into a queue.</p>` : ''));
}

async function moveAssignment(siteId, fromId) {
  const users = await api.get('/api/users');
  const callers = users.filter((u) => u.active && CAN_CALL.has(u.role) && u.id !== fromId);
  if (!callers.length) {
    toast('There is no other caller to move it to.');
    return;
  }
  openSheet(`<div class="eyebrow">Move</div><h3>Who should have this one?</h3>
    <label class="f"><span class="eyebrow">Caller</span><select id="mvTo">${
  callers.map((u) => `<option value="${u.id}">${esc(u.name)}</option>`).join('')}</select></label>
    <label class="f"><span class="eyebrow">Why, in a few words — the caller sees this</span>
      <input id="mvWhy" placeholder="Optional"></label>
    <div class="sheet-actions"><button class="btn ghost" data-close>Cancel</button>
      <button class="btn blue" id="mvGo">Move it</button></div>`);
  document.getElementById('mvGo').onclick = async (e) => {
    e.target.disabled = true;
    try {
      await api.post('/api/calls/assign', {
        site_ids: [siteId],
        user_id: Number(document.getElementById('mvTo').value),
        note: document.getElementById('mvWhy').value.trim() || null,
      });
      closeSheet();
      toast('Moved.');
      await loadWhoHas();
    } catch (err) {
      toast(err.message);
      e.target.disabled = false;
    }
  };
}

async function dropAssignment(siteId, btn) {
  if (btn) btn.disabled = true;
  try {
    // user_id null is the unassign case the endpoint already handles.
    await api.post('/api/calls/assign', { site_ids: [siteId], user_id: null });
    toast('Taken off the list.');
    await loadWhoHas();
  } catch (e) {
    toast(e.message);
    if (btn) btn.disabled = false;
  }
}

const CAN_CALL = new Set(['caller']);

// ---- handing out a batch ---------------------------------------------------
//
// Ticking boxes works for three practices and falls apart at forty: the one
// you missed looks exactly like the one you meant to leave out. This takes the
// criteria instead and lets the server pick, the same shape as giving a rep a
// month of routes — say what you want, look at what it picked, then commit.

let bkPreviewed = null;   // the last preview, so Hand them over cannot drift

// The basket: any number of clusters, any number of counties, any tiers.
// Counties and clusters are OR'd — a practice counts if it is in any chosen
// patch — and tier and call state narrow whatever that came to. An empty
// basket means the top of the list, which is what the count box is for.
const bkClusters = new Set();
// Labels of clusters seen in any load, so one that drops out of the list
// under a tighter filter can still be shown as ticked rather than silently
// staying in the basket where nobody can see or remove it.
const bkSeen = new Map();
const bkZones = new Set();
const bkTiers = new Set();   // empty means every tier, not no tiers

function bkOptions() {
  const o = {
    user_id: Number(document.getElementById('bkWho').value) || null,
    call_state: document.getElementById('bkState').value,
    due: document.getElementById('bkDue').value || null,
    note: document.getElementById('bkNote').value.trim() || null,
    tier: [...bkTiers],
    cluster_id: [...bkClusters],
    zone: [...bkZones],
  };
  // A patch means the whole patch; the count only governs an empty basket.
  o.count = (bkClusters.size || bkZones.size)
    ? 200
    : Number(document.getElementById('bkCount').value) || 25;
  return o;
}

// What is in the basket, in words, above the cluster list.
function bkSaySelection() {
  const n = bkClusters.size;
  const z = bkZones.size;
  const bits = [];
  if (n) bits.push(`${n} cluster${n === 1 ? '' : 's'}`);
  if (z) bits.push(`${z} count${z === 1 ? 'y' : 'ies'}`);
  setText(document.getElementById('bkPicked'),
    bits.length ? bits.join(' + ') : 'none picked — the whole book');
  const clear = document.getElementById('bkClearCl');
  if (clear) clear.hidden = !(n || z);
  const row = document.getElementById('bkCountRow');
  // The count box is meaningless once a patch is chosen, so it goes away
  // rather than sitting there implying it still decides something.
  if (row) row.hidden = !!(n || z);
}


async function bkLoadClusters() {
  const box = document.getElementById('bkClusters');
  const who = document.getElementById('bkWho');
  if (!box || !who) return;
  const q = new URLSearchParams({
    call_state: document.getElementById('bkState').value,
    user_id: String(Number(who.value) || 0),
  });
  if (bkTiers.size) q.set('tier', [...bkTiers].join(','));
  setHTML(box, '<p class="sub" style="padding:12px">Loading…</p>');
  let r;
  try {
    r = await api.get(`/api/calls/clusters?${q}`);
  } catch (err) {
    setHTML(box, `<p class="err" style="padding:12px">${esc(err.message)}</p>`);
    return;
  }
  const list = r.clusters || [];
  for (const c of list) bkSeen.set(c.id, c);
  // A cluster already in the basket stays on screen even when the current
  // filters leave nothing in it to call. Dropping it from the list while
  // keeping it in the basket is the worst of both: the count includes it
  // and there is no way to untick it.
  const shownIds = new Set(list.map((c) => c.id));
  const stranded = [...bkClusters]
    .filter((id) => !shownIds.has(id))
    .map((id) => ({ ...(bkSeen.get(id) || { id, label: `Cluster ${id}` }), to_call: 0 }));
  // The counties on offer, from the clusters that have work in them, so the
  // two controls can never disagree about what exists.
  const zoneBox = document.getElementById('bkZones');
  if (zoneBox) {
    const zs = [...new Set(list.map((c) => c.zone).filter(Boolean))].sort();
    setHTML(zoneBox, zs.map((z) =>
      `<button type="button" data-bkzone="${esc(z)}" aria-pressed="${bkZones.has(z)}">${esc(z)}</button>`
    ).join('') || '<span class="meta" style="padding:0 10px">none</span>');
  }

  if (!list.length && !stranded.length) {
    setHTML(box, `<p class="sub" style="padding:12px">
      Nothing left to call in any cluster under those filters.${
  r.unclustered ? ` ${r.unclustered} ${T.offices} have no usable address and
      can only be handed out by zone or off the top of the list.` : ''}</p>`);
    return;
  }
  // Grouped by county, because forty in a flat list is not navigable.
  const byZone = {};
  for (const c of [...list, ...stranded]) (byZone[c.zone || 'No county'] ||= []).push(c);
  const parts = [];
  for (const zone of Object.keys(byZone).sort()) {
    parts.push(`<div class="zhead">${esc(zone)}</div>`);
    for (const c of byZone[zone]) {
      parts.push(`<label>
        <input type="checkbox" name="bkcl" value="${c.id}"${bkClusters.has(c.id) ? ' checked' : ''}>
        <span class="nm">${esc(c.label)}</span>
        ${c.last_visit_at
    ? `<span class="seen">last visit ${esc(fmtDate(c.last_visit_at))}</span>`
    : '<span class="seen">never visited</span>'}
        <span class="n">${c.to_call
    ? `${c.to_call} to call`
    : '<i>nothing under these filters</i>'}</span>
      </label>`);
    }
  }
  if (r.unclustered) {
    parts.push(`<div class="zhead">${r.unclustered} ${T.offices} have no usable
      address and are not in any cluster</div>`);
  }
  setHTML(box, parts.join(''));
}

// Any change to the criteria invalidates the preview: handing over a batch
// that is not the one on screen is the one unforgivable bug in this feature.
function bkDirty() {
  bkPreviewed = null;
  const go = document.getElementById('bkGo');
  go.disabled = true;
  setText(go, 'Hand them over');
  const el = document.getElementById('bkResult');
  if (el && el.dataset.shown) {
    setHTML(el, '<p class="footnote">Criteria changed — take another look before handing over.</p>');
    delete el.dataset.shown;
  }
}

async function bkRun(preview) {
  const o = bkOptions();
  if (!o.user_id) return toast('Pick who this is for.');
  // An empty basket is allowed — it means the top of the list — so there is
  // nothing to refuse here beyond having somebody to give it to.
  const btn = document.getElementById(preview ? 'bkPreview' : 'bkGo');
  const el = document.getElementById('bkResult');
  const was = btn.textContent;
  btn.disabled = true; setText(btn, 'Working…');
  try {
    const r = await api.post('/api/calls/assign/bulk', { ...o, preview });
    if (preview) {
      bkPreviewed = JSON.stringify(o);
      const go = document.getElementById('bkGo');
      go.disabled = !r.picked;
      // Say the number on the button. Picking a cluster hands over all of
      // it, and the only honest place to show how many that is, is the
      // thing being pressed.
      setText(go, r.picked ? `Hand over all ${r.picked}` : 'Hand them over');
    } else {
      bkPreviewed = null;
      const go = document.getElementById('bkGo');
      go.disabled = true;
      setText(go, 'Hand them over');
      await loadAssignable().catch(() => {});
      // Those practices now belong to somebody, so every cluster count is
      // one batch out of date.
      // Those practices belong to somebody now, so every count beside a
      // cluster is one batch out of date.
      await bkLoadClusters();
    }
    const byZone = {};
    for (const x of (r.sites || [])) byZone[x.zone || 'Unzoned'] = (byZone[x.zone || 'Unzoned'] || 0) + 1;
    // What the basket actually was, rather than "1 cluster" when three
    // things were picked. Names them while there are few enough to read.
    const baskets = r.baskets || [];
    const zoneNames = Object.keys(byZone);
    let where;
    if (baskets.length) {
      const named = baskets.length <= 3
        ? baskets.map((c) => c.label).join(', ')
        : `${baskets.length} clusters`;
      where = `<div><b>${baskets.length}</b><span class="eyebrow">${
        baskets.length === 1 ? 'cluster' : 'clusters'}: ${esc(named)}</span></div>`;
    } else {
      where = `<div><b>${zoneNames.length}</b><span class="eyebrow">${
        zoneNames.length === 1 ? 'zone' : 'zones'} covered</span></div>`;
    }
    el.dataset.shown = '1';
    setHTML(el, `
      <div class="stats" style="margin-top:14px">
        <div><b>${preview ? r.picked : r.assigned}</b><span class="eyebrow">${
  preview ? 'would go to' : 'handed to'} ${esc((r.to && r.to.name) || '')}</span></div>
        <div><b>${r.matched}</b><span class="eyebrow">matched the criteria</span></div>
        ${where}
      </div>
      ${r.short && !r.cluster ? `<p class="footnote">Only ${r.picked} matched — fewer than you asked for.
        Widen the zone, or pick a different kind of ${T.office}.</p>` : ''}
      ${preview ? `<p class="sub" style="margin-top:10px">Nothing has been handed over yet.</p>` : ''}
      <div class="chips" style="margin-top:10px">${Object.entries(byZone)
    .sort((a, b) => b[1] - a[1])
    .map(([z, n]) => `<span class="chip">${esc(z)} · ${n}</span>`).join('')}</div>
      <details style="margin-top:12px"><summary class="sub">
        ${preview ? 'Which ones' : 'What went over'} (${(r.sites || []).length})</summary>
        <div class="alist" style="margin-top:8px">${(r.sites || []).map((x) => `
          <div class="qrow"><span class="nm"><strong>${esc(x.name)}</strong>
            <span class="where">${esc(x.city || '')} · ${esc(x.zone || 'Unzoned')}</span></span>
            <span class="tel"><span class="chip ${String(x.tier || '').toLowerCase()}">Tier ${
  esc(x.tier || '—')}</span></span></div>`).join('')}</div>
      </details>`);
    if (!preview) {
      toast(`${r.assigned} handed to ${(r.to && r.to.name) || 'them'}`);
      await loadWhoHas().catch(() => {});
    }
  } catch (e) {
    toast(e.message);
  } finally {
    btn.disabled = false; setText(btn, was);
  }
  return undefined;
}


function renderAssignable() {
  const rows = ASG_SITES;
  const el = document.getElementById('asgList');
  setHTML(el, rows.length ? rows.map((s, i) => `
    <label class="arow asg ${s.lead === 'lead' ? 'is-lead' : s.lead === 'maybe' ? 'is-maybe' : ''}">
      <input type="checkbox" value="${s.id}"${ASG_PICKED.has(s.id) ? ' checked' : ''}>
      <span class="nm"><strong>${esc(tidyName(s.name))}</strong><small>${[
        esc(s.city || ''), esc(s.zone || 'Unzoned'),
        s.intel_verified_at ? 'called' : 'never called',
        s.assigned_to_name ? 'with ' + esc(s.assigned_to_name) : null,
      ].filter(Boolean).join(' · ')}</small></span>
      <span class="rank"><b>#${i + 1}</b><small>priority</small></span>
    </label>`).join('') + (ASG_MATCHED > rows.length
      ? `<p class="footnote">The ${rows.length} highest-priority of
         ${ASG_MATCHED} matches. Narrow by zone or search to see the rest.</p>` : '')
    : '<div class="empty"><p>Nothing matches that.</p></div>');
  paintAsgCount();
}

function paintAsgCount() {
  const n = ASG_PICKED.size;
  setText(document.getElementById('asgCount'), n ? `${n} ${T.office}${n === 1 ? '' : 's'} picked` : 'Nothing picked');
  document.getElementById('asgGo').disabled = !n;
  document.getElementById('asgClear').disabled = !n;
}

async function assignPicked(unassign) {
  const btn = document.getElementById(unassign ? 'asgClear' : 'asgGo');
  const msg = document.getElementById('asgMsg');
  const who = document.getElementById('asgWho').value;
  if (!unassign && !who) { setText(msg, 'There is no caller account to assign to yet.'); return; }
  btn.disabled = true;
  try {
    const r = await api.post('/api/calls/assign', {
      site_ids: [...ASG_PICKED],
      user_id: unassign ? null : Number(who),
      due: unassign ? null : (document.getElementById('asgDue').value || null),
      note: unassign ? null : (document.getElementById('asgNote').value || null),
    });
    const name = document.getElementById('asgWho').selectedOptions[0];
    setText(msg, unassign
      ? `${r.assigned} taken back off the queue.`
      : `${r.assigned} sent to ${name ? name.textContent : 'the caller'}. They are at the top of that queue now.`);
    ASG_PICKED.clear();
    document.getElementById('asgNote').value = '';
    await loadAssignable();
    // The list at the top of the page is now out of date by exactly the
    // change that was just made.
    await loadWhoHas().catch(() => {});
  } catch (e) {
    setHTML(msg, '<span class="err">' + esc(e.message) + '</span>');
  }
  paintAsgCount();
}

// ---- practices that have gone quiet in the imports ------------------------
//
// The list leads with what the practice is worth and what has already been
// invested in it — visits, calls, a lead — because those are the facts that
// decide whether a gap in the spreadsheets means anything. A practice nobody
// has ever called that no file has mentioned in a year is dead weight; one a
// rep visited last month is a narrower code set, not a closure.

const STALE_PICKED = new Set();

async function loadStale() {
  const days = document.getElementById('stDays').value;
  const r = await api.get('/api/sites/stale?days=' + days);
  const el = document.getElementById('stList');
  STALE_PICKED.clear();

  setText(document.getElementById('stSummary'), `${r.sites.length} of your active ${T.offices} · ${r.imports_total} imports on record`);

  if (!r.sites.length) {
    setHTML(el, `<div class="empty"><p>Every active ${T.office} has been in an import
      in the last ${esc(String(r.days))} days. Nothing to look at.</p></div>`);
    paintStaleCount();
    return;
  }

  setHTML(el, r.sites.map((s) => {
    const worked = [
      s.visits ? `${s.visits} visit${s.visits === 1 ? '' : 's'}` : null,
      s.calls ? `${s.calls} call${s.calls === 1 ? '' : 's'}` : null,
      s.lead === 'lead' ? 'marked worth a visit' : null,
    ].filter(Boolean).join(' · ');
    return `<label class="arow asg ${s.lead === 'lead' ? 'is-lead' : ''}">
      <input type="checkbox" value="${s.id}">
      <span class="nm"><strong>${esc(s.name)}</strong><small>${[
        esc(s.city || ''), esc(s.zone || 'Unzoned'),
        `${s.n_providers} ${T.contact}${s.n_providers === 1 ? '' : 's'}`,
        s.last_seen_at ? `last in a file ${fmtDate(s.last_seen_at)}` : 'never in a tracked import',
        s.imports_since ? `${s.imports_since} import${s.imports_since === 1 ? '' : 's'} since`
          : null,
      ].filter(Boolean).join(' · ')}</small>
      ${worked ? `<small class="leadmark">${esc(worked)} — somebody has worked this one</small>`
        : '<small style="color:var(--muted);font-size:13px">never visited, never called</small>'}
      </span>
      <span class="chip ${String(s.tier || '').toLowerCase()}">${esc(s.tier || '')}</span>
    </label>`;
  }).join(''));
  paintStaleCount();
}

function paintStaleCount() {
  const n = STALE_PICKED.size;
  setText(document.getElementById('stCount'), n ? `${n} ${T.office}${n === 1 ? '' : 's'} picked` : 'Nothing picked');
  document.getElementById('stRetire').disabled = !n;
}

async function retireStale() {
  const btn = document.getElementById('stRetire');
  btn.disabled = true;
  try {
    const r = await api.post('/api/sites/deactivate',
      { site_ids: [...STALE_PICKED], active: false });
    toast(`${r.changed} retired. Nothing was deleted.`);
    await loadStale();
  } catch (e) { toast(e.message); paintStaleCount(); }
}

// ---- clearing test data ---------------------------------------------------
// Same discipline as the importer: you see what it would do before it does
// it. Here that means real row counts next to each thing you can clear, and
// the button stays dead until something is ticked and the word is typed.

let RESET_CONFIRM = 'RESET';

async function loadReset() {
  const r = await api.get('/api/reset/preview');
  RESET_CONFIRM = r.confirm;
  const el = document.getElementById('resetGroups');
  const rebuilt = setHTML(el, r.groups.map((g) => `
    <label class="rgroup ${g.danger ? 'is-danger' : ''} ${g.rows ? '' : 'is-empty'}">
      <input type="checkbox" value="${g.key}" ${g.rows ? '' : 'disabled'}>
      <span class="nm"><strong>${esc(g.label)}</strong><small>${esc(g.detail)}</small></span>
      <span class="n">${g.rows ? g.rows.toLocaleString() : 'nothing'}</span>
    </label>`).join(''));
  setText(document.getElementById('resetKeeps'), `Never touched: ${r.kept.join(', ')}. Clearing the provider list does not remove `
    + `anyone's account or your ${T.product} priorities.`);
  // Only when the boxes were actually rebuilt. setHTML leaves the subtree
  // alone when the markup has not changed, and the inputs still carry the
  // listener from last time — binding again would stack a second copy on
  // every refresh.
  if (rebuilt) el.querySelectorAll('input').forEach((b) => b.addEventListener('change', resetReady));
  resetReady();
}

const resetPicked = () =>
  [...document.querySelectorAll('#resetGroups input:checked')].map((b) => b.value);

function resetReady() {
  const typed = document.getElementById('resetConfirm').value.trim();
  document.getElementById('btnReset').disabled =
    !resetPicked().length || typed !== RESET_CONFIRM;
}

async function runReset() {
  const groups = resetPicked();
  const btn = document.getElementById('btnReset');
  const out = document.getElementById('resetResult');
  btn.disabled = true;
  setHTML(out, '<p class="sub">Clearing…</p>');
  try {
    const r = await api.post('/api/reset', {
      groups, confirm: document.getElementById('resetConfirm').value.trim(),
    });
    const rows = Object.entries(r.cleared).filter(([, n]) => n > 0);
    setHTML(out, `<div class="ok" style="margin-top:12px">Cleared.
      ${rows.length ? rows.map(([t, n]) => `${n.toLocaleString()} ${t.replace(/_/g, ' ')}`).join(', ')
        : 'Nothing was there to clear'}.</div>`);
    document.getElementById('resetConfirm').value = '';
    await loadReset();
    if (groups.includes('sites')) await loadHistory();
  } catch (err) {
    setHTML(out, '<div class="err" style="margin-top:12px">' + esc(err.message) + '</div>');
    resetReady();
  }
}

// --- what the spreadsheet actually contained --------------------------------
//
// The row count is a reassuring number that says nothing about whether the
// import is any good. A whole therapy book once came in reporting 764 rows and
// carried claim counts on none of them, which left the opportunity half of the
// score dead for every prescriber in it, and nothing said so for weeks.
//
// This is that, visible: one row per column that changes what the app does,
// how full it came in, and — for anything that did not come in clean — what it
// was needed for. Problems sort to the top; a healthy file is a short card of
// green with nothing to read.
const AUDIT_LABEL = {
  claims: 'Volume', patients: 'Second volume', sendsTo: 'Who they use now',
  sendShare: 'Share sent there', account: `${T.Office} name`, zip: 'ZIP',
  phone: 'Phone', specialty: 'Specialty', subspecialty: 'Subspecialty',
  therapy: `${T.Product}`, city: 'City',
};

const NAME_SOURCE_LABEL = {
  account: `from the ${T.office} name`, facility: 'from the facility name',
  address: `named after the street — no ${T.office} name in the file`,
};

function auditState(f) {
  if (!f.mapped) return { cls: 'over', text: 'no column', bad: true };
  if (!f.filled) return { cls: 'over', text: 'all empty', bad: true };
  if (f.pct < 25) return { cls: 'warn', text: f.pct + '%', bad: true };
  if (f.pct < 90) return { cls: 'warn', text: f.pct + '%', bad: true };
  return { cls: 'done', text: f.pct + '%', bad: false };
}

function auditCard(a) {
  if (!a || !a.fields) return '';
  const rows = Object.entries(a.fields)
    .map(([key, f]) => ({ key, f, st: auditState(f) }))
    .sort((x, y) => (y.st.bad - x.st.bad) || (x.f.pct - y.f.pct));

  const sheets = (a.sheets || []).length;
  return `
    <div class="card"><div class="eyebrow">What the file contained</div>
      <p class="sub">${a.rows} rows${sheets > 1 ? ` across ${sheets} sheets` : ''} →
        ${a.sites} sites. One row per column that changes what the app does.</p>
      <table class="grid" style="border:0"><thead><tr>
        <th>Column</th><th>From</th><th class="num">Rows with a value</th>
      </tr></thead><tbody>${rows.map(({ key, f, st }) => `
        <tr>
          <td>${esc(AUDIT_LABEL[key] || key)}${st.bad
            ? `<br><small style="color:var(--muted)">needed for: ${esc(f.matters)}</small>` : ''}</td>
          <td>${f.column
            ? `<small style="font-family:var(--mono)">${esc(f.column)}</small>`
            : '<small style="color:var(--muted)">not in this file</small>'}</td>
          <td class="num">${f.mapped ? f.filled : '—'}
            <span class="chip ${st.cls}">${esc(st.text)}</span></td>
        </tr>`).join('')}</tbody></table>
      ${Object.keys(a.name_sources || {}).length ? `<p class="footnote">Site names:
        ${Object.entries(a.name_sources).map(([k, n]) =>
          `${n} ${esc(NAME_SOURCE_LABEL[k] || k)}`).join(' · ')}</p>` : ''}
      ${(a.ignored_columns || []).length ? `<p class="footnote">
        ${a.ignored_columns.length} column${a.ignored_columns.length === 1 ? '' : 's'} in the
        file went unused — harmless unless one of them is something above under a
        name the app does not recognize:
        <span style="font-family:var(--mono);font-size:13px">${
          a.ignored_columns.slice(0, 30).map((c) => esc(c)).join(', ')
        }${a.ignored_columns.length > 30 ? ', …' : ''}</span></p>` : ''}
    </div>`;
}

// Guarded like every other binding: the import form lives on the Manage page
// only, and an unguarded listener here threw at load time on Assign, Map and
// Review — which killed every line of top-level code after it, including the
// tab handlers at the bottom of this file. The symptom was four pages whose
// sub-tabs did nothing at all.
// Which column of the file feeds which field. Filled from the server's guess
// (or the mapping last used), changed with the selects, and sent with both
// the check and the import so the two always read the file the same way.
let IMP_MAP = null;

function mappingCard(r) {
  const headers = r.headers || [];
  const fields = r.fields || [];
  if (!headers.length || !fields.length) return '';
  const current = r.mapping || {};
  const opt = (field) => `<option value="">— not in this file —</option>${
    headers.map((h) => `<option value="${esc(h)}"${current[field] === h ? ' selected' : ''}>${esc(h)}</option>`).join('')}`;
  const source = r.mapping_source === 'saved' ? 'Using the columns from your last import, where this file has them.'
    : r.mapping_source === 'chosen' ? 'Using the columns you picked.'
      : 'Guessed from the column names. Change anything that is wrong.';
  return `<details class="card impmap" id="impMap"${r.error || r.mapping_source !== 'saved' ? ' open' : ''}>
    <summary><b>Columns</b> <span class="sub">${esc(source)}</span></summary>
    <p class="sub" style="margin:8px 0">Pick which column holds each thing. Only the first two are
    required; the rest make the ranking and the map better.</p>
    <div class="mapgrid">${fields.map((fd) => `<label class="f">
      <span class="eyebrow${fd.required ? ' req' : ''}">${esc(fd.label)}</span>
      <select data-mapfield="${esc(fd.key)}">${opt(fd.key)}</select>
      ${fd.note ? `<small class="sub">${esc(fd.note)}</small>` : ''}</label>`).join('')}</div>
    <button class="btn ghost sm" type="button" id="impRecheck">Check again with these columns</button>
  </details>`;
}

function readMapping() {
  const out = {};
  document.querySelectorAll('#impMap [data-mapfield]').forEach((el) => {
    out[el.getAttribute('data-mapfield')] = el.value;
  });
  return out;
}

document.addEventListener('click', (e) => {
  if (e.target && e.target.id === 'impRecheck') {
    IMP_MAP = readMapping();
    const form = document.getElementById('impForm');
    if (form) form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit'));
  }
});

onId('impFile', 'change', () => { IMP_MAP = null; });

// A made-up company's offices and contacts, shipped with the app, so a new
// install can see every screen working before its own list is ready. Put in
// the file box and checked exactly as if somebody had chosen it.
onId('impSample', 'click', async () => {
  try {
    const res = await fetch('/static/samples/acme-offices.csv', { credentials: 'same-origin' });
    if (!res.ok) throw new Error('The sample list is not on this server.');
    const file = new File([await res.blob()], 'acme-offices.csv', { type: 'text/csv' });
    const dt = new DataTransfer();
    dt.items.add(file);
    document.getElementById('impFile').files = dt.files;
    IMP_MAP = null;
    const form = document.getElementById('impForm');
    if (form.requestSubmit) form.requestSubmit(); else form.dispatchEvent(new Event('submit'));
  } catch (e) { toast(e.message); }
});

onId('impForm', 'submit', async (e) => {
  e.preventDefault();
  const f = document.getElementById('impFile').files[0];
  if (!f) return;
  const out = document.getElementById('impResult');
  // Two waits, said separately. Sending a statewide book takes a second;
  // reading it takes ten, and "Reading the file…" shown during the upload
  // makes the second half look like a hang.
  setHTML(out, `<p class="sub">Sending ${esc(f.name)}…</p>`);
  document.getElementById('impCommit').disabled = true;
  previewOk = false;
  const fd = new FormData();
  fd.append('file', f);
  if (IMP_MAP) fd.append('mapping', JSON.stringify(IMP_MAP));
  try {
    const r = await api.form('/api/import/preview', fd, () => {
      setHTML(out, '<p class="sub">Reading the file — this can take a few '
        + 'seconds on a large export. Nothing is written yet.</p>');
    });
    previewOk = true;
    document.getElementById('impCommit').disabled = false;
    const kinds = {};
    (r.warnings || []).forEach((w) => { kinds[w.kind] = (kinds[w.kind] || 0) + 1; });
    IMP_MAP = r.mapping || IMP_MAP;
    setHTML(out, `
      <div class="ok">Read ${r.row_count} rows from "${esc(r.sheet)}". Nothing written yet.</div>
      ${mappingCard(r)}
      <div class="stats">
        <div><b>${r.site_count}</b><span class="eyebrow">${T.Offices}</span></div>
        <div><b>${r.sites_new}</b><span class="eyebrow">New ${T.offices}</span></div>
        <div><b>${r.provider_count}</b><span class="eyebrow">${T.Contacts}</span></div>
        <div><b>${r.providers_new}</b><span class="eyebrow">New ${T.contacts}</span></div>
        ${(r.therapies || []).slice(0, 3).map((t) =>
          `<div><b>${t.providers}</b><span class="eyebrow">${esc(therapyLabel(t.code))}</span></div>`
        ).join('')}
        <div><b>${r.zones.length}</b><span class="eyebrow">Zones</span></div>
      </div>
      ${auditCard(r.audit)}
      ${Object.keys(kinds).length ? `<div class="note"><b>Worth a look:</b>
        ${Object.entries(kinds).map(([k, n]) => `${esc(k.replace(/_/g, ' '))} (${n})`).join(', ')}
        <ul style="margin:7px 0 0;padding-left:17px">${(r.warnings || []).slice(0, 12).map((w) =>
          `<li>${esc(w.detail)}</li>`).join('')}</ul></div>` : ''}
      <div class="card"><div class="eyebrow">First ${Math.min(25, r.site_count)} sites</div>
        <table class="grid cards" style="border:0"><thead><tr>
          <th>Site</th><th>City</th><th>Zone</th><th>Tier</th><th>On our lines</th><th>${T.Contacts}</th><th></th>
        </tr></thead><tbody>${r.preview.map((p) => `<tr>
          <td class="wrap" data-label="Site">${esc(tidyName(p.name))}<br><small style="color:var(--muted)">${esc(p.addr)}</small></td>
          <td data-label="City">${esc(p.city || '')}</td>
          <td data-label="Zone">${esc(p.zone)}</td>
          <td data-label="Tier">${p.tier}</td>
          <td class="num wrap" data-label="On our lines">${therapyText(p) || "—"}</td>
          <td class="num" data-label="Prescribers">${p.n_providers}</td>
          <td class="act">${p.is_new ? '<span class="chip open">new</span>' : '<span class="chip">update</span>'}</td>
        </tr>`).join('')}</tbody></table></div>`);
  } catch (err) {
    // A file whose columns were not recognised comes back with its headers,
    // so the fix is picking them here rather than editing the spreadsheet.
    const d = err.data || {};
    setHTML(out, '<div class="err">' + esc(err.message) + '</div>'
      + mappingCard({ ...d, error: true, mapping_source: 'guessed' }));
  }
});

onId('impCommit', 'click', async (e) => {
  if (!previewOk) return;
  const f = document.getElementById('impFile').files[0];
  if (!f) return;
  e.target.disabled = true;
  setText(e.target, 'Sending…');
  const fd = new FormData();
  fd.append('file', f);
  fd.append('preserve_manual', document.getElementById('impPreserve').checked ? 'true' : 'false');
  if (document.getElementById('impMap')) fd.append('mapping', JSON.stringify(readMapping()));
  try {
    const r = await api.form('/api/import/commit', fd, () => {
      setText(e.target, 'Importing…');
      setHTML(document.getElementById('impResult'), '<p class="sub">Writing the '
        + `${T.offices} and ${T.contacts}, then rescoring. Do not close this tab.</p>`);
    });
    // The audit is repeated after committing on purpose. Before, it is advice;
    // after, it is the record of what went in — and this is the last moment
    // anyone is looking at this file, so a column that landed empty gets said
    // once more rather than being discovered from the scores next month.
    const notes = (r.notes || []).filter((w) => /volume|destination|practice_name/.test(w.kind));
    setHTML(document.getElementById('impResult'), `<div class="ok">
      Imported. Sites: ${r.sitesCreated} new, ${r.sitesUpdated} updated.
      Providers: ${r.providersCreated} new, ${r.providersUpdated} updated.</div>
      ${notes.length ? `<div class="note"><b>Went in, but worth knowing:</b>
        <ul style="margin:7px 0 0;padding-left:17px">${notes.map((w) =>
          `<li>${esc(w.detail)}</li>`).join('')}</ul></div>` : ''}
      ${auditCard(r.audit)}`);
    await loadHistory();
    toast('Import complete');
  } catch (err) {
    setHTML(document.getElementById('impResult'), '<div class="err">' + esc(err.message) + '</div>');
  } finally {
    setText(e.target, 'Import');
    e.target.disabled = true;
    previewOk = false;
  }
});

document.addEventListener('click', async (e) => {
  const rm = e.target.closest('[data-remove]');
  if (rm) {
    // Said plainly, because it is reversible and the reversal is one click
    // away on the same screen. The thing worth saying is what does not
    // happen: their work stays.
    if (!window.confirm(`Remove ${rm.dataset.name} from Route Board? `
      + 'They are signed out everywhere and come off every list. Everything they '
      + 'did stays, under their name, and you can bring them back from this page.')) return;
    try {
      await api.post(`/api/users/${rm.dataset.remove}/remove`, {});
      await loadUsers();
      toast(`${rm.dataset.name} removed`);
    } catch (err) { toast(err.message); }
    return;
  }
  const back = e.target.closest('[data-restore]');
  if (back) {
    try {
      await api.post(`/api/users/${back.dataset.restore}/restore`, {});
      await loadUsers();
      toast(`${back.dataset.name} is back`);
    } catch (err) { toast(err.message); }
    return;
  }
  const t = e.target.closest('[data-reinvite],[data-toggle]');
  if (!t) return;
  try {
    if (t.dataset.reinvite) {
      // On an account that already signs in this is not an invitation, it is
      // a password reset: the new link lets whoever opens it become them,
      // their old password stops working, and they are signed out of every
      // device. Say all of that before doing it.
      //
      // The server refuses the first ask with a 409 whatever this screen
      // does, so a second screen written later cannot skip the warning by
      // forgetting to ask. This sends confirm only once a person has said
      // yes to those words.
      const reset = t.dataset.hasPassword === 'true';
      if (reset
        && !window.confirm(`${t.dataset.name} already signs in. A new link sets a new `
          + 'password, stops the old one working, and signs them out everywhere. '
          + 'Make one anyway?')) return;
      const r = await api.post('/api/users/' + t.dataset.reinvite + '/invite',
        reset ? { confirm: true } : {});
      openSheet(`<h3>${r.reset ? 'Reset link' : 'Invite link'}</h3>
        <p class="sub">Send this to them. It expires in 14 days.${r.reset
    ? ` They have been signed out${r.sessions_ended
      ? ` of ${plural(r.sessions_ended, 'device')}` : ''}, and every other manager
      has been told.` : ''}</p>
        <label class="f"><input readonly value="${esc(r.invite_url)}" data-select-all
          style="font-family:var(--mono);font-size:13px"></label>
        <div class="sheet-actions"><button class="btn ghost" data-close>Close</button></div>`);
    } else {
      await api.patch('/api/users/' + t.dataset.toggle, { active: t.dataset.active !== 'true' });
      await loadUsers(); toast('Updated');
    }
  } catch (err) { toast(err.message); }
});

// A name is typed in place, like the role beside it. People get married, go
// by something other than what HR wrote down, or were typed in wrong on the
// invite — and until now the only way to change one was to delete the account
// and start again, which would have taken their history with it.
document.addEventListener('change', async (e) => {
  const f = e.target.closest('[data-rename]');
  if (!f) return;
  const was = f.defaultValue;
  const now = f.value.trim();
  if (!now) { f.value = was; return toast('A name cannot be empty'); }
  if (now === was) return undefined;
  try {
    await api.patch('/api/users/' + f.dataset.rename, { name: now });
    f.defaultValue = now;
    // Their name is on visits, calls, routes and conversations all over the
    // app, and those screens hold the old one until they are drawn again.
    await loadUsers();
    toast('Name changed');
  } catch (err) { f.value = was; toast(err.message); }
  return undefined;
});

// Enter commits rather than waiting for the field to lose focus, because on a
// phone the next thing you do is usually tap somewhere unrelated.
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  const f = e.target.closest && e.target.closest('[data-rename]');
  if (f) { e.preventDefault(); f.blur(); }
});

document.addEventListener('change', async (e) => {
  if (!e.target.dataset.role) return;
  try {
    await api.patch('/api/users/' + e.target.dataset.role, { role: e.target.value });
    toast('Role changed');
  } catch (err) { toast(err.message); await loadUsers(); }
});

// ------------------------------------------------------------- geocoding ----
// Starts the background run and then polls. The polling doubles as the thing
// that keeps a sleepy free-tier host awake while the run is going, so leave
// the page open.

let geoTimer = null;

// ------------------------------------------------- the practice groups ----
//
// Nothing built them.
//
// The clusters are what a day is built from, what the map draws as circles,
// and what a caller is offered when a practice asks when somebody will be
// nearby. The endpoint to build them has been there since clustering was
// written, and the only thing that has ever called it is the test suite — so
// on a fresh install there were no groups, the map drew no circles, and the
// one sentence the circles exist to make possible ("0 of 44 covered")
// silently fell back to counting pins instead.
//
// It is a button on the Data screen because it is a once-after-an-import job,
// like the geocoder above it, and because rebuilding is a decision: it can
// move a practice from one group to another, which changes whose day it lands
// on.

async function loadClusterCard() {
  const st = document.getElementById('cluState');
  if (!st) return;
  let r;
  try { r = await api.get('/api/clusters'); } catch (e) { return; }
  const cl = r.clusters || [];
  const grouped = cl.reduce((n, c) => n + (c.site_ids || []).length, 0);
  const geo = r.geo || {};
  const ungrouped = Math.max(0, (geo.total || 0) - grouped - (geo.unplaced || 0));

  const radius = document.getElementById('cluRadius');
  if (radius && !radius.value) radius.value = (r.settings || {}).radius_mi ?? 2.5;
  const most = document.getElementById('cluMax');
  if (most && !most.value) most.value = (r.settings || {}).max_sites ?? 12;
  const merge = document.getElementById('cluMerge');
  if (merge && !merge.value) merge.value = (r.settings || {}).merge_mi ?? 5;

  setText(st, cl.length
    ? [`${plural(cl.length, 'group')}`,
      `${grouped} of ${countOf(geo.total || 0, 'office')} in one`,
      ungrouped ? `${ungrouped} on their own` : null,
      (r.settings || {}).built_at ? `built ${fmtDate((r.settings || {}).built_at)}` : null,
    ].filter(Boolean).join(' · ')
    : 'No groups yet. Until they are built the map draws no circles, days cannot be '
      + `planned by area, and a caller has no days to offer ${T.a_office}.`);

  // Clusters built on ZIP centres are ZIP codes with a circle round them and
  // will not save anybody a mile. Said here rather than only on the map,
  // because this is the screen where somebody can do something about it.
  setText(document.getElementById('cluNote'), geo.centroid
    ? `${geo.centroid} ${T.offices} are still at the centre of their ZIP. Find their street `
      + 'coordinates first, or the groups will be ZIP codes with a circle round them.'
    : '');
}

document.addEventListener('click', async (e) => {
  const b = e.target.closest('#btnClusters');
  if (!b) return;
  b.disabled = true;
  const was = b.textContent;
  setText(b, 'Working…');
  try {
    const val = (id) => Number((document.getElementById(id) || {}).value);
    const body = {};
    const radius = val('cluRadius');
    if (Number.isFinite(radius) && radius > 0) body.radius_mi = radius;
    const most = val('cluMax');
    if (Number.isFinite(most) && most >= 2) body.max_sites = most;
    const merge = (document.getElementById('cluMerge') || {}).value;
    if (merge !== undefined && merge !== '' && Number.isFinite(Number(merge))) body.merge_mi = Number(merge);
    const r = await api.post('/api/clusters/rebuild', body);
    // What it actually did, including what it deliberately left alone: a
    // group a scheduled day is already built around is not moved, and a
    // manager who pressed this should be told which ones those were rather
    // than wondering why the shapes did not change.
    const pinned = (r.pinned_by_scheduled_days || []).length;
    toast([
      `${plural(r.clusters || 0, 'group')} across ${countOf(r.placed || 0, 'office')}`,
      r.created ? `${r.created} new` : null,
      r.unplaced ? `${r.unplaced} still unplaced` : null,
      pinned ? `${pinned} left alone — a day is already built on ${
        pinned === 1 ? 'it' : 'them'}` : null,
    ].filter(Boolean).join(' · '));
    await loadClusterCard();
  } catch (err) { toast(err.message); } finally { b.disabled = false; setText(b, was); }
});

// ------------------------------------------ addresses a rep says are wrong ----
//
// The queue a rep's report lands in. Oldest first: an address nobody has
// looked at in a fortnight is the one still costing drives.
//
// Two things are shown side by side on purpose — what the list says, and
// where the rep was standing when they said it was wrong. The distance
// between them is usually the whole story: 30 m means wrong suite, 9 km
// means the address belongs to somebody else entirely.

const FLAG_WHAT = {
  not_here: 'Not at this address',
  wrong_suite: 'Right building, wrong suite',
  closed: 'Closed or moved out',
  someone_else: 'A different business is there',
  other: 'Address looks wrong',
};

async function loadFlags() {
  const box = document.getElementById('flagList');
  if (!box) return;
  let rows = [];
  try { rows = await api.get('/api/address-flags'); } catch (e) { return; }
  if (!rows.length) {
    setHTML(box, '<div class="card"><p class="sub">Nothing reported.</p></div>');
    return;
  }
  setHTML(box, `<div class="alist">${rows.map((f) => {
    const listed = [f.addr, f.city, f.zip].filter(Boolean).join(', ');
    const far = f.meters_from_site == null ? null
      : (f.meters_from_site < 1000
        ? `${f.meters_from_site} m from the listed address`
        : `${(f.meters_from_site / 1609.34).toFixed(1)} mi from the listed address`);
    return `
    <div class="qrow stack">
      <span class="nm"><strong>${esc(tidyName(f.site_name))}</strong>
        <small>${esc(FLAG_WHAT[f.kind] || FLAG_WHAT.other)} ·
          ${esc(f.raised_by_name || 'a rep')} · ${esc(fmtWhen(f.raised_at))}</small></span>
      ${f.note ? `<span class="sub">“${esc(f.note)}”</span>` : ''}
      <span class="npiside">
        <span class="eyebrow">Listed as</span>
        <span>${esc(listed || 'no address on file')}</span>
      </span>
      ${far ? `<span class="npiside">
        <span class="eyebrow">Rep was</span>
        <span>${esc(far)}${f.accuracy_m ? ` (±${Math.round(f.accuracy_m)} m)` : ''}</span>
      </span>` : ''}
      <span class="act">
        <a class="btn blue sm" href="/sites?open=${f.site_id}">Open the ${T.office}</a>
        ${(f.lat != null) ? `<a class="btn ghost sm"
          href="https://www.google.com/maps?q=${f.lat},${f.lng}"
          target="_blank" rel="noopener">Where the rep stood</a>` : ''}
        <button class="btn ghost sm" data-flagdone="${f.id}">Sorted</button>
      </span>
    </div>`;
  }).join('')}</div>
    <p class="footnote">“Sorted” closes the report and keeps it. If the same ${T.office}
      comes back a month later that is worth knowing, so nothing is deleted.</p>`);
}

document.addEventListener('click', async (e) => {
  const done = e.target.closest('[data-flagdone]');
  if (!done) return;
  const why = prompt(`What was it? (optional — for whoever sees this ${T.office} next)`);
  if (why === null) return;
  done.disabled = true;
  try {
    await api.post(`/api/address-flags/${Number(done.dataset.flagdone)}/resolve`,
      { resolution: why || null });
    await loadFlags();
  } catch (err) {
    done.disabled = false;
    toast(err.message || 'Could not close that.');
  }
});

// ---------------------------------------------- the NPI registry check ----
//
// What the registry says our addresses are, and what a manager does about
// it. Nothing here changes an address on its own: a registry address is
// often the billing office, which is the very error we are hunting in our
// own data, so a difference is a question rather than a verdict.
//
// Taking the registry's address goes through the ordinary practice edit —
// the one path every address change in this app takes — so it is marked as a
// hand correction, the next import cannot undo it, and the practice gets
// re-placed, because the old coordinates point at the old address.
let npiTimer = null;

function npiPaint(s) {
  const st = document.getElementById('npiState');
  const btn = document.getElementById('btnNpi');
  const note = document.getElementById('npiNote');
  if (!st) return;

  if (s.running) {
    setText(st, 'Asking the registry. It goes at two a second to be a good '
      + 'neighbour, so a full list takes a few minutes.');
    if (btn) { btn.disabled = true; setText(btn, 'Working…'); }
    setText(note, 'You can leave this page; it carries on.');
    return;
  }
  if (btn) { btn.disabled = false; setText(btn, 'Check the registry'); }

  const left = Math.max(0, (s.providers || 0) - (s.checked || 0));
  setText(st, [
    s.checked ? `${s.checked} of ${countOf(s.providers || 0, 'contact')} looked up`
      : `${countOf(s.providers || 0, 'contact')} to look up`,
    s.open_diffs ? `${plural(s.open_diffs, 'difference')} to settle` : null,
    s.checked && !s.open_diffs ? 'nothing left to settle' : null,
    s.errors ? `${s.errors} the registry would not answer` : null,
  ].filter(Boolean).join(' · '));
  setText(note, s.error ? `Last run stopped: ${s.error}`
    : (left ? `${left} still to do — press it again to carry on.` : ''));
}

function npiAddr(a) {
  return [a.addr, [a.city, a.state].filter(Boolean).join(', '), a.zip]
    .filter(Boolean).join(' · ');
}

async function loadNpi() {
  const box = document.getElementById('npiDiffs');
  if (!box) return;
  let s;
  try { s = await api.get('/api/npi/status'); } catch (e) { return; }
  npiPaint(s);

  // Polling only while something is running, and stopped the moment it is
  // not: a timer left running on a settings tab is a request every three
  // seconds for ever.
  if (s.running && !npiTimer) npiTimer = setInterval(() => loadNpi().catch(() => {}), 3000);
  if (!s.running && npiTimer) { clearInterval(npiTimer); npiTimer = null; }

  if (!s.open_diffs) { setHTML(box, ''); return; }
  const r = await api.get('/api/npi/diffs');
  setHTML(box, `<div class="alist" style="margin-top:12px">${(r.diffs || []).map((d) => `
    <div class="qrow stack">
      <span class="nm"><strong>${esc(tidyName(d.name))}</strong>
        <small>${esc(countOf(d.prescribers, 'contact'))} filed a different address</small></span>
      <span class="npiside">
        <span class="eyebrow">Ours</span>
        <span>${esc(npiAddr(d))}</span>
      </span>
      <span class="npiside">
        <span class="eyebrow">The registry</span>
        <span>${esc(npiAddr({ addr: d.reg_addr, city: d.reg_city,
    state: d.reg_state, zip: d.reg_zip }))}</span>
      </span>
      <span class="act">
        <button class="btn blue sm" data-npitake="${d.site_id}"
          data-npis="${esc((d.npis || []).join(','))}">Use the registry's</button>
        <button class="btn ghost sm" data-npikeep="${d.site_id}"
          data-npis="${esc((d.npis || []).join(','))}">Keep ours</button>
      </span>
    </div>`).join('')}</div>
    <p class="footnote">Taking the registry's address records it as a correction, so the
      next import will not undo it, and moves the pin. Clusters are not rebuilt — do that
      once, from the ${T.Office} groups card above, after you have settled the ones you mean to.</p>`);
}

document.addEventListener('click', async (e) => {
  const take = e.target.closest('[data-npitake]');
  const keep = e.target.closest('[data-npikeep]');
  const btn = take || keep;
  if (!btn) return;
  const siteId = Number(btn.dataset.npitake || btn.dataset.npikeep);
  const npis = String(btn.dataset.npis || '').split(',').filter(Boolean);
  btn.disabled = true;
  try {
    if (take) {
      // The address first, through the practice edit, then the decision.
      // In that order on purpose: if the edit fails, the question stays open
      // and the address stays as it was, which is recoverable. The other way
      // round leaves the question closed and the address wrong.
      const d = (await api.get('/api/npi/diffs')).diffs
        .find((x) => Number(x.site_id) === siteId);
      if (!d) { toast('That one has already been settled.'); return; }
      await api.patch(`/api/sites/${siteId}`, {
        addr: d.reg_addr,
        city: d.reg_city || undefined,
        state: d.reg_state || undefined,
        zip: d.reg_zip || undefined,
      });
    }
    await api.post('/api/npi/resolve', { site_id: siteId, npis, take: take ? 'registry' : 'ours' });
    toast(take ? 'Address updated, and the pin moved.' : 'Left as it is.');
    await loadNpi();
  } catch (err) { toast(err.message); btn.disabled = false; }
});

document.addEventListener('click', async (e) => {
  const b = e.target.closest('#btnNpi');
  if (!b) return;
  b.disabled = true;
  try {
    await api.post('/api/npi/run', {});
    await loadNpi();
  } catch (err) { toast(err.message); b.disabled = false; }
});

function geoPaint(s) {
  const st = document.getElementById('geoState');
  const note = document.getElementById('geoNote');
  const btn = document.getElementById('btnGeocode');
  if (!st) return;

  if (s.running) {
    const pct = s.total ? Math.round((s.done / s.total) * 100) : 0;
    setText(st, `Looking up ${s.done} of ${s.total} (${pct}%) — found ${s.placed}, ` +
      `not found ${s.missed}${s.current ? ' · ' + s.current : ''}`);
    btn.disabled = true;
    setText(btn, 'Working…');
    setText(note, 'Leave this page open until it finishes.');
    return;
  }

  btn.disabled = false;
  setText(btn, 'Find street coordinates');
  const left = s.remaining_centroid;
  if (s.ran && s.finished_at) {
    setText(st, `Last run: found ${s.placed}, not found ${s.missed}` +
      (s.errors ? `, errors ${s.errors}` : '') +
      (left != null ? ` · ${left} sites still at a ZIP centroid` : ''));
  } else if (left === 0) {
    setText(st, 'Every active site has street coordinates. Nothing to do.');
  } else if (left != null) {
    setText(st, `${left} sites are still at a ZIP centroid, so arrival has to be ` +
      'confirmed by hand at them.');
  } else {
    setText(st, '');
  }

  const bits = [];
  if (s.errors && !s.placed) {
    bits.push('Could not reach the US Census lookup service, so nothing was changed. ' +
      'It is free and occasionally down — try again in a few minutes.');
  } else if (s.error) {
    bits.push(`Some lookups failed: ${s.error}`);
  }
  if (s.misses && s.misses.length) {
    bits.push('Could not be placed (they keep their ZIP centroid): ' +
      s.misses.slice(0, 8).map((m) => m.name).join(', ') +
      (s.missed > 8 ? ` and ${s.missed - 8} more` : ''));
  }
  setText(note, bits.join(' '));
  if (geoTimer) { clearInterval(geoTimer); geoTimer = null; }
}

async function loadGeoStatus() {
  try { geoPaint(await api.get('/api/geocode/status')); } catch (e) { /* tab may not be open */ }
}

// ------------------------------------------- taking one entry out of history ---
//
// The category wipes below this on the screen are for starting clean. This is
// for the everyday case: one test account, one route given to the wrong
// person. Archiving moves the entry out of the live tables, so it stops
// counting the moment it goes; deleting from the archive is the step with
// nothing behind it, and is deliberately a second action.

const HKIND = {
  visit: 'Visit', call: 'Call', route: 'Route', referral: `${T.Referral}`,
};

async function loadHistoryPicker() {
  const list = $id('hList');
  if (!list) return;
  const kind = $id('hKind') ? $id('hKind').value : '';
  try {
    const r = await api.get(`/api/history?limit=40${kind ? `&kind=${kind}` : ''}`);
    setHTML(list, (r.items || []).length ? r.items.map((x) => `
      <div class="qrow">
        <span class="nm"><strong>${esc(x.label)}</strong>
          <span class="where">${esc([fmtDate(x.at), x.detail].filter(Boolean).join(' · '))}</span></span>
        <span class="tel"><button class="btn ghost sm" data-hist="${x.kind}:${x.id}"
          >Archive</button></span>
      </div>`).join('')
      : '<p class="sub" style="padding:12px">Nothing logged yet.</p>');
  } catch (e) { setHTML(list, '<p class="sub" style="padding:12px">Could not read the history.</p>'); }
  await loadArchive();
}

async function loadArchive() {
  const wrap = $id('archWrap');
  if (!wrap) return;
  try {
    const r = await api.get('/api/archive');
    const items = r.items || [];
    wrap.hidden = items.length === 0;
    setText($id('archN'), items.length);
    setHTML($id('archList'), items.map((x) => `
      <div class="qrow">
        <span class="nm"><strong>${esc(x.label)}</strong>
          <span class="where">${esc([HKIND[x.kind] || x.kind,
    x.happened_on ? fmtDate(x.happened_on) : null, x.detail,
    x.archived_by_name ? `archived by ${x.archived_by_name}` : null]
    .filter(Boolean).join(' · '))}</span></span>
        <span class="tel" style="display:flex;gap:6px">
          <button class="btn ghost sm" data-unarch="${x.id}">Put it back</button>
          <button class="btn danger sm" data-droparch="${x.id}">Delete</button>
        </span>
      </div>`).join(''));
  } catch (e) { wrap.hidden = true; }
}

document.addEventListener('click', async (e) => {
  const arch = e.target.closest('[data-hist]');
  if (arch) {
    const [kind, id] = arch.dataset.hist.split(':');
    arch.disabled = true;
    const send = (force) => api.post('/api/history/archive',
      force ? { kind, id: Number(id), force: true } : { kind, id: Number(id) });
    try {
      try {
        await send(false);
      } catch (err) {
        // Some of these are warnings rather than rules: a route the rep has
        // started, a visit a referral is credited to. The server says which,
        // and the answer is to ask once rather than to refuse for ever.
        if (!err.needs_confirm) throw err;
        if (!window.confirm(`${err.message} Archive it anyway? `
          + 'It keeps a full copy and can be restored from this page.')) {
          arch.disabled = false;
          return;
        }
        await send(true);
      }
      toast('Archived — out of every screen and count, and recoverable');
      await loadHistoryPicker();
    } catch (err) { toast(err.message); arch.disabled = false; }
    return;
  }
  const back = e.target.closest('[data-unarch]');
  if (back) {
    back.disabled = true;
    try {
      const r = await api.post(`/api/archive/${Number(back.dataset.unarch)}/restore`, {});
      toast(`${r.restored.label} is back`);
      await loadHistoryPicker();
    } catch (err) { toast(err.message); back.disabled = false; }
    return;
  }
  const drop = e.target.closest('[data-droparch]');
  if (drop) {
    drop.disabled = true;
    try {
      await api.del(`/api/archive/${Number(drop.dataset.droparch)}`);
      toast('Deleted for good');
      await loadHistoryPicker();
    } catch (err) { toast(err.message); drop.disabled = false; }
  }
});

// --------------------------------------------------- where the pharmacy is ---
//
// It arrived as a ZIP centroid, which put the marker on the interstate rather
// than on the building. That is not only an odd-looking pin: every route is
// measured out from this point and back to it, so a position a quarter of a
// mile out has been quietly shading every mileage and drive time the app has
// produced. Until now there was no way to correct it without going into the
// database by hand.

const BASE_FIELDS = {
  baseName: 'name', baseShort: 'short', baseAddr: 'addr', baseCity: 'city', baseState: 'state',
  baseZip: 'zip', basePhone: 'phone', baseLat: 'lat', baseLng: 'lng',
};

async function loadBaseSetting() {
  if (!$id('baseAddr')) return;
  try {
    const b = await api.get('/api/settings/base');
    for (const [id, key] of Object.entries(BASE_FIELDS)) {
      $id(id).value = b[key] == null ? '' : String(b[key]);
    }
  } catch (e) { toast('Could not read the home base address.'); }
}

async function findBaseCoords(btn) {
  const note = $id('baseNote');
  btn.disabled = true;
  const was = note.textContent;
  setText(note, 'Looking up the address…');
  try {
    const hit = await api.post('/api/geocode/address', {
      addr: $id('baseAddr').value.trim(),
      city: $id('baseCity').value.trim(),
      state: $id('baseState').value.trim(),
      zip: $id('baseZip').value.trim(),
    });
    $id('baseLat').value = hit.lat;
    $id('baseLng').value = hit.lng;
    setText(note, `Found: ${hit.matched}. Check it on the map before saving.`);
  } catch (e) {
    setText(note, e.message);
    setTimeout(() => { setText(note, was); }, 12000);
  }
  btn.disabled = false;
}

async function saveBaseSetting() {
  const body = {};
  for (const [id, key] of Object.entries(BASE_FIELDS)) body[key] = $id(id).value.trim();
  try {
    await api.put('/api/settings/base', body);
    toast('Saved — the map and every route distance now measure from here');
    await loadBaseSetting();
  } catch (e) { toast(e.message); }
}

// ------------------------------------------------------ the map background ---
//
// The pins, the routes and the rep positions are all drawn by this app. This
// is only the picture underneath them, and it comes from somebody else's
// servers. Left unset it comes from OpenStreetMap's volunteers, who block
// apps that lean on them — at which point the map fills with "Access blocked"
// squares and nothing says why. So this screen says which one is in use, and
// the Map tab says it too.

async function loadMapSetting() {
  const state = $id('mapState');
  if (!state) return;
  try {
    const cfg = await api.get('/api/map/config');
    if (cfg.from_env) {
      setHTML(state, '<span class="chip warn">set outside the app</span> '
        + 'A Render environment variable is choosing the map, so this field does nothing '
        + 'until MAP_TILE_URL is removed there.');
      return;
    }
    if (cfg.using_fallback) {
      setHTML(state, '<span class="chip over">using the free one</span> '
        + 'No provider set, so the map is coming from OpenStreetMap\'s volunteer servers. '
        + 'If the map shows black and yellow "Access blocked" squares, this is why.');
      $id('mapTile').value = '';
      $id('mapAttr').value = '';
    } else {
      setHTML(state, '<span class="chip done">set</span> The map is coming from your own provider.');
      $id('mapTile').value = cfg.tile_url || '';
      $id('mapAttr').value = (cfg.attribution || '').replace(/&copy;/g, '©');
    }
  } catch (e) { setText(state, 'Could not read the map setting.'); }
}

// Fetch one real tile and see whether a picture comes back. A key that is
// wrong, expired or restricted to another domain fails here in two seconds,
// rather than silently in a map somebody opens on a Monday.
function testMapTiles(btn) {
  const url = $id('mapTile').value.trim();
  const note = $id('mapNote');
  if (!url) return toast('Put an address in first.');
  // A tile over the territory this app covers, so a provider that only serves
  // part of the world fails here rather than looking fine over the ocean.
  const probe = url.replace('{z}', '10').replace('{x}', '271').replace('{y}', '391')
    .replace('{s}', 'a').replace('{r}', '');
  btn.disabled = true;
  setText(note, 'Asking for one tile…');
  const img = new Image();
  const done = (msg) => { setText(note, msg); btn.disabled = false; };
  const timer = setTimeout(() => {
    img.src = '';
    done('No answer in ten seconds. Check the address, or try again.');
  }, 10000);
  img.onload = () => {
    clearTimeout(timer);
    done(`That works — a ${img.naturalWidth}×${img.naturalHeight} tile came back. Save it.`);
  };
  img.onerror = () => {
    clearTimeout(timer);
    done('That address did not give back a map tile. The key may be wrong, or restricted '
      + 'to a different web address than this one.');
  };
  img.src = probe;
}

async function saveMapSetting(tile, attr) {
  try {
    await api.put('/api/settings/map', { tile_url: tile, attribution: attr });
    await loadMapSetting();
    toast(tile ? 'Map background saved' : 'Back to the free map');
  } catch (e) { toast(e.message); }
}

async function startGeocode() {
  const btn = document.getElementById('btnGeocode');
  btn.disabled = true;
  try {
    const all = document.getElementById('geoAll').checked;
    geoPaint(await api.post('/api/geocode/run', { all }));
    if (geoTimer) clearInterval(geoTimer);
    geoTimer = setInterval(() => loadGeoStatus(), 3000);
  } catch (e) {
    btn.disabled = false;
    toast(e.message);
  }
}

// ---------------------------------------------------------------- health ---
//
// Two questions a manager should be able to answer without a terminal: has
// anything broken, and is anything heavy. Both of these existed before this
// screen, as raw JSON at /api/_diag/..., which is fine for whoever is fixing
// the app and no use at all to whoever is running it.

// A route is an address; this is what it is for. Anything not listed falls
// back to the address itself, which is better than a wrong guess.
// Why a stop was skipped, in the words the rep was shown. Kept in step with
// SKIP_REASONS in src/routes/api.js.
const SKIP_WORDS = {
  closed: 'The office was closed',
  ran_out_of_time: 'Ran out of time',
  no_parking: 'Nowhere to park',
  unsafe: "Didn't feel safe",
  told_to_leave: 'Asked to leave',
  // Not something a rep picks — the app sets it when a practice says it does
  // not want visits, and the stop comes off the route by itself.
  practice_declined: `The ${T.office} asked us not to come`,
  other: 'Something else',
};

const SCREEN_NAME = {
  // pages
  'GET /': 'The front door, which sends you to your own start page',
  'GET /login': 'Sign-in page',
  'GET /sites': 'Sites page',
  'GET /manage': 'Manage page',
  'GET /dashboard': 'Dashboard page',
  'GET /route': 'My route page',
  'GET /calls': 'Calls page',
  'GET /intake': `${T.Referrals} page`,
  'GET /static/*': 'Page files — scripts, styles, map images',

  // practices
  'GET /api/sites': 'Sites list',
  'GET /api/sites/:id': `One ${T.office}`,
  'GET /api/sites/:id/history': `One ${T.office} — its history`,
  'GET /api/sites/:id/calls': `One ${T.office} — its calls`,
  'GET /api/sites/stale': `${T.Offices} nobody has seen lately`,
  'PATCH /api/sites/:id': `Editing ${T.a_office}`,
  'PATCH /api/sites/:id/intel': 'Saving what a call established',
  'PATCH /api/sites/:id/questions': 'Saving the four questions',
  'GET /api/sites/:id/stage': `One ${T.office} — how far it has got`,
  'GET /api/sites/:id/stage/history': `One ${T.office} — its stage history`,
  'POST /api/sites/:id/stage': 'Setting a stage by hand',
  'POST /api/sites/:id/stage/hold': `Parking ${T.a_office}`,
  'GET /api/stages': 'The six stages',
  'GET /api/stages/summary': `Where the ${T.offices} stand`,
  'GET /api/stages/by-person': 'Stage advances, by person',
  'GET /js/stages.js': 'Page files — the stage rules',
  'PATCH /api/sites/:id/lead': `Marking ${T.a_office} as a prospect`,
  'POST /api/sites/:id/contacts': `Adding a contact at ${T.a_office}`,
  'POST /api/sites/deactivate': `Retiring ${T.offices}`,
  'GET /api/zones': 'Zones',
  'GET /api/clusters': 'Clusters — the groups driven together',
  'POST /api/clusters/rebuild': 'Rebuilding the clusters',
  'GET /api/therapies': `${T.Products}`,
  'PUT /api/therapies/weights': `Saving ${T.product} priorities`,

  // routes and visits
  'GET /api/plan': 'A rep\'s route for the day',
  'POST /api/plan': 'Building a route',
  'GET /api/plans': 'Routes list',
  'POST /api/plan/:id/stops': 'Adding stops to a route',
  'POST /api/plan/by-sites': `Putting named ${T.offices} on a day`,
  'PATCH /api/plan/stops/:id': 'Changing a stop',
  'GET /api/cycles': 'Rotations',
  'POST /api/cycles': 'Saving a rotation',
  'POST /api/cycles/suggest': 'Working out a rotation',
  'POST /api/cycles/:id/generate': 'Turning a rotation into days',
  'PUT /api/cycles/:id/slots': 'Changing who has which day',
  'DELETE /api/cycles/:id': 'Stopping a rotation',
  'GET /api/followups': 'Follow-ups — what is outstanding',
  'POST /api/followups/assign': 'Putting a name against a follow-up',
  'GET /api/review/day': 'Review — one day',
  'GET /api/review/overall': 'Review — where this stands',
  'POST /api/intro-email/:id/sent': 'Recording that an introduction went out',
  'GET /api/visits': 'Visit log',
  'POST /api/visits': 'Logging a visit',
  'GET /api/debriefs': 'Debriefs',
  'GET /api/encounters/current': 'Whether a rep is inside a visit right now',
  'POST /api/encounters': 'Starting a visit',
  'POST /api/encounters/:id/end': 'Finishing a visit',
  'POST /api/stops/:id/arrive': 'A rep arriving somewhere',
  'POST /api/stops/:id/en-route': 'A rep setting off',
  'POST /api/position': 'A rep\'s phone reporting where it is',
  'GET /api/positions': 'Where everyone is',
  'GET /api/timeline': 'Day replay',
  'GET /api/map/sites': 'Map pins',
  'GET /api/map/config': 'Map settings',

  // calling
  'GET /api/calls/queue': 'The calling queue',
  'GET /api/calls/stats': 'Calling progress',
  'GET /api/calls/recent': 'Recent calls',
  'GET /api/calls/leads': `${T.Offices} the phone warmed up`,
  'GET /api/calls/appointments': 'Appointments booked by phone',
  'POST /api/calls': 'Logging a call',
  'POST /api/calls/assign': 'Assigning calls to someone',
  'DELETE /api/calls/:id': 'Removing a call',

  // schedule, referrals, data
  'GET /api/schedule': 'The schedule',
  'POST /api/schedule/preview': 'Working out a schedule',
  'POST /api/schedule/commit': 'Saving a schedule',
  'GET /api/referrals': `${T.Referrals}`,
  'POST /api/referrals': `Logging ${T.a_referral}`,
  'PATCH /api/referrals/:id': `Moving ${T.a_referral} along`,
  'GET /api/skip-reasons': 'Why a stop was skipped',
  'PATCH /api/plan/stops/:id': 'Marking a stop done or skipped',
  'GET /api/referrals/statuses': `The moves ${T.a_referral} can make`,
  'GET /api/referrals/summary': 'What came of it',
  'GET /api/referrals/mine': 'What my own visits led to',
  // The four downloads. These were unlabelled, so whichever one happened to
  // be busy that day appeared on the Health tab as a raw address — which is
  // exactly the thing that screen exists to stop.
  'GET /api/export/visits.csv': 'Download: visits and debriefs',
  'GET /api/export/sites.csv': `Download: the ${T.office} list`,
  'GET /api/export/referrals.csv': `Download: ${T.referrals}`,
  'GET /api/export/schedule.csv': 'Download: the schedule',
  'GET /api/assign/outstanding': 'Who has what, on Assign',
  'GET /api/dashboard': 'Dashboard figures',
  'GET /api/import/history': 'Import history',
  'POST /api/import/preview': 'Checking a spreadsheet',
  'POST /api/import/commit': 'Importing a spreadsheet',
  'GET /api/geocode/status': 'Coordinate lookup progress',
  'POST /api/geocode/run': 'Looking up street coordinates',

  // accounts and settings
  'GET /api/me': 'Your account',
  'PUT /api/me/prefs': 'Saving your settings',
  // The bell and the message count, which every open page asks for on a
  // timer — so they are near the top of this table on any busy day and need
  // a name like everything else.
  'GET /api/notifications': 'The bell',
  'POST /api/notifications/read': 'Marking a notice read',
  'GET /api/chat/unread': 'Unread message count',
  'GET /api/stuck': 'What has stopped moving',
  'GET /api/users': 'People',
  'POST /api/users': 'Adding someone',
  'PATCH /api/users/:id': 'Changing someone\'s account',
  'POST /api/login': 'Signing in',
  'POST /api/logout': 'Signing out',
  'GET /api/settings': 'Settings',
  'GET /api/settings/base': 'The home base address',
  'GET /api/account.js': "This account's words and product lines",
  'GET /api/account': 'Account settings',
  'PUT /api/account/labels': 'Saving the words',
  'PUT /api/account/timezone': 'Saving the time zone',
  'PUT /api/account/competitors': 'Saving competitors',
  'PUT /api/account/support': 'Saving who to ring',
  'PUT /api/account/debrief': 'Saving the debrief wording',
  'POST /api/therapies': 'Adding a product line',
  'PUT /api/settings/routing': 'Saving the long-day mileage',
  'GET /api/outcomes': 'Visit outcomes',
  'GET /api/talk-track': 'The discussion template',
  'GET /api/needs-setup': 'Checking whether anyone has an account yet',
  'GET /healthz': 'The hosting provider checking the app is alive',

  // this screen costs something too, and hiding that from a page whose job is
  // to show what things cost would be the wrong instinct
  'GET /api/_diag/requests': 'This Health tab',
  'GET /api/_diag/errors': 'This Health tab — the failures list',
  'GET /api/_diag/errors/:ref': 'Opening one failure',
  'GET /api/_diag/selftest': 'The "check this is working" button',
  'POST /api/_diag/client-error': 'A page reporting its own error',
};
const screenName = (r) => SCREEN_NAME[`${r.method} ${r.route}`] || `${r.method} ${r.route}`;

// The raw message is a developer's sentence. This is the same thing in words
// that say whether it matters, with the original kept underneath — because the
// original is what actually gets it fixed.
function plainCause(e) {
  const m = String(e.message || '');
  if (/selftest/i.test(m)) return 'A deliberate test. Nothing is wrong.';
  if (e.kind === 'client') return 'A page stopped working in somebody\'s browser.';
  if (/invalid input syntax/i.test(m)) return 'Something was entered in a format the app did not expect.';
  if (/violates not-null|null value in column/i.test(m)) return 'A required field came through empty.';
  if (/duplicate key|unique constraint/i.test(m)) return 'Something was added that already exists.';
  if (/violates foreign key/i.test(m)) return 'A link pointed at something that is no longer there.';
  if (/ECONNREFUSED|terminating connection|connection terminated|no pg_hba/i.test(m)) {
    return 'The app could not reach the database.';
  }
  if (/timeout|ETIMEDOUT/i.test(m)) return 'Something took too long and gave up.';
  if (/ENOENT|no such file/i.test(m)) return 'A file the app expected was not there.';
  return 'The app failed partway through this request.';
}

const kb = (n) => (Number(n) / 1024 < 0.1 ? '<0.1 KB' : (Number(n) / 1024).toFixed(1) + ' KB');
const ms = (n) => (Number(n) >= 1000 ? (Number(n) / 1000).toFixed(1) + ' s' : Math.round(Number(n)) + ' ms');

let HEALTH_ERRORS = [];

async function loadHealthErrors() {
  const el = document.getElementById('healthErrors');
  const r = await api.get('/api/_diag/errors?limit=40');
  HEALTH_ERRORS = r.errors || [];
  if (!HEALTH_ERRORS.length) {
    setHTML(el, '<div class="empty"><p>Nothing has failed. Nothing to do.</p></div>');
    return;
  }
  const real = HEALTH_ERRORS.filter((e) => !/selftest/i.test(e.message || ''));
  setHTML(el, `
    <p class="sub" style="margin-top:0">${real.length
      ? `${real.length} real failure${real.length === 1 ? '' : 's'} on record`
      : 'Only test failures on record — nothing has actually broken'}.</p>
    <table class="grid cards" style="border:0"><thead><tr>
      <th>When</th><th>Code</th><th>What happened</th><th>Where</th><th>Who</th>
    </tr></thead><tbody>${HEALTH_ERRORS.map((e) => `<tr>
      <td data-label="When">${fmtDateTime(e.at)}</td>
      <td data-label="Code"><button class="btn ghost sm" data-errref="${esc(e.ref)}"
            style="font-family:var(--mono)">${esc(e.ref)}</button></td>
      <td class="wrap" data-label="What happened">${esc(plainCause(e))}
        <br><small style="color:var(--muted);font-family:var(--mono)">${esc(
          String(e.message || '').slice(0, 90))}</small></td>
      <td class="wrap" data-label="Where"><small style="font-family:var(--mono)">${esc(e.path || '—')}</small>
        ${e.kind === 'client' ? '<span class="chip warn">in the browser</span>' : ''}</td>
      <td data-label="Who">${esc(tidyName(e.user_name || e.role || '—'))}</td>
    </tr>`).join('')}</tbody></table>`);
}

async function loadHealthRequests() {
  const el = document.getElementById('healthRequests');
  const r = await api.get('/api/_diag/requests?limit=1');
  const rows = r.routes || [];
  if (!rows.length) {
    setHTML(el, '<div class="empty"><p>Nothing has been loaded since the app '
      + 'last restarted.</p></div>');
    return;
  }
  const total = r.summary.bytes_total;
  setHTML(el, `
    <p class="sub" style="margin-top:0">${r.summary.requests} requests since
      ${fmtDateTime(r.summary.since)}, ${kb(total)} sent in all.</p>
    <table class="grid cards" style="border:0"><thead><tr>
      <th>Part of the app</th><th class="num">Times</th>
      <th class="num">Usual wait</th><th class="num">Size each</th>
    </tr></thead><tbody>${rows.slice(0, 25).map((x) => {
      // Two thresholds worth a mark. Half a megabyte is where a phone on
      // mobile data starts visibly waiting; a second is far outside anything
      // normal here, where the database is small and every query is indexed.
      const heavy = x.bytes_avg > 512 * 1024;
      const slow = x.ms_p95 > 1000;
      return `<tr>
        <td class="wrap" data-label="Part of the app">${esc(screenName(x))}
          ${heavy ? '<span class="chip over">heavy</span>' : ''}
          ${slow ? '<span class="chip over">slow</span>' : ''}
          ${x.errors ? `<span class="chip over">${x.errors} failed</span>` : ''}</td>
        <td class="num" data-label="Times">${x.n}</td>
        <td class="num" data-label="Usual wait">${ms(x.ms_p95)}</td>
        <td class="num" data-label="Size each">${kb(x.bytes_avg)}</td>
      </tr>`;
    }).join('')}</tbody></table>`);
}

// Counts only, deliberately. Whether alerts are working is a manager's
// business; whose phone has them switched on is not, and there is no endpoint
// here that would tell them.
async function loadHealthPush() {
  const el = document.getElementById('healthPush');
  if (!el) return;
  const p = await api.get('/api/_diag/push');

  if (!p.configured) {
    // The one thing standing between here and working alerts is two lines in
    // the environment, so say which two rather than "not configured".
    setHTML(el, `
      <p class="sub" style="margin-top:0"><b>Alerts to phones are switched off
        on this server.</b> Everything else is unaffected: the bell in the
        header still shows people what has been handed to them whenever they
        open the app.</p>
      <p class="sub">To switch them on, run <code>npm run push:keys</code> once
        and put the three lines it prints into the app's environment variables,
        then restart. Keep them — replacing them silently switches alerts off
        on every phone that already has them on.</p>
      <p class="footnote">Reason given: ${esc(p.reason || 'no keys set')}</p>`);
    return;
  }

  const n = p.devices || 0;
  const failing = p.failing || 0;
  setHTML(el, `
    <p class="sub" style="margin-top:0">
      ${n === 0
    ? '<b>Nobody has switched alerts on yet.</b> They are set up and ready on this server — each person turns them on from the bell in their own header, on each phone or computer they want buzzed.'
    : `<b>${n} device${n === 1 ? '' : 's'}</b> across
         ${p.people} ${p.people === 1 ? 'person' : 'people'}.
         ${p.last_ok ? `Last one reached ${fmtDateTime(p.last_ok)}.` : 'None reached yet.'}`}
    </p>
    ${failing ? `
      <p class="sub"><span class="chip over">${failing} not being reached</span>
        A device that keeps failing is usually a phone that was wiped or an app
        that was removed. Those clear themselves out: once Google or Apple says
        the subscription is gone for good it is deleted here, and the person
        just switches alerts on again next time they open the app.</p>` : ''}
    <p class="footnote">A message is held for
      ${Math.round((p.ttl_seconds || 0) / 3600)} hours for a phone that is off
      or out of signal, then dropped — everything sent is same-day work, so a
      buzz the next morning would confuse more than it helps.</p>`);
}

// Is anything wrong, in three lines.
//
// The tab under this answers that in about two thousand words, which is the
// right amount when something IS wrong and the wrong amount when somebody is
// checking. Green, amber or red per thing, and the detail stays underneath
// for whoever needs it.
// What this screen is actually giving the app.
//
// A photograph cannot answer this. Something pinned to the bottom that looks
// like it is floating is either sitting at the bottom of a window the phone
// is drawing too short, or sitting short of the bottom of a full-height
// window — opposite causes, identical photographs, and only one of them is
// anything this app can do something about.
//
// Re-measured on a timer rather than once, because the numbers that matter
// are the ones that change: a phone that gets the window wrong at first paint
// and corrects it on the first scroll looks fine by the time anybody has
// navigated here to look.
function screenFacts() {
  const bar = document.querySelector('.tabbar');
  const vv = window.visualViewport;

  // There is no way to read env() from JavaScript, so it is measured: a
  // hidden box as tall as the inset, asked how tall it came out.
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;bottom:0;width:0;visibility:hidden;'
    + 'height:env(safe-area-inset-bottom)';
  document.body.appendChild(probe);
  const inset = Math.round(probe.getBoundingClientRect().height);
  probe.remove();

  const standalone = (window.matchMedia
    && window.matchMedia('(display-mode: standalone)').matches)
    || window.navigator.standalone === true;

  // The worst the bottom anchor has been out by since this page opened. It
  // is the number the whole thing turns on and it is gone by the time anybody
  // has navigated here to look, so it is kept rather than measured now.
  const worst = typeof worstDrift === 'function' ? worstDrift() : 0;

  const rows = [
    ['Window', `${window.innerWidth} x ${window.innerHeight}`],
    ['Screen', `${(window.screen || {}).width || '?'} x ${(window.screen || {}).height || '?'}`],
    ['Visible area', vv ? `${Math.round(vv.width)} x ${Math.round(vv.height)}` : 'not reported'],
    ['Pixel ratio', String(window.devicePixelRatio || 1)],
    ['Home indicator', `${inset}px`],
    ['Text size', document.documentElement.dataset.text || 'normal'],
    ['Opened from', standalone ? 'a home-screen icon' : 'a browser tab'],
    // Which front end this phone is actually running. Four rounds of this
    // were reported within a minute or two of a push, which is less than a
    // deploy takes, and there was no way for either side to tell whether the
    // screen being looked at was the one that had just changed.
    ['Build', (document.querySelector('meta[name="build"]') || {}).content || 'not reported'],
    // The commit is the one that answers "is the latest deploy live?". Build
    // is a hash of the CSS and JS, so a deploy that changed a migration, a
    // route or a test leaves it identical and tells you nothing.
    ['Running commit', (document.querySelector('meta[name="commit"]') || {}).content
      || 'not set — running locally, or RENDER_GIT_COMMIT is unavailable'],
    ['Started', (() => {
      const t = (document.querySelector('meta[name="started"]') || {}).content;
      if (!t) return 'unknown';
      const mins = Math.round((Date.now() - new Date(t).getTime()) / 60000);
      const ago = mins < 1 ? 'just now'
        : mins < 60 ? `${mins} min ago`
          : `${Math.round(mins / 60)} h ago`;
      return `${fmtDateTime(t)} · ${ago}`;
    })()],
  ];
  if (bar) {
    const r = bar.getBoundingClientRect();
    const short = Math.round(window.innerHeight - r.bottom);
    // The number that settles it. Zero is right.
    rows.push(['Bottom bar', `${Math.round(r.height)}px tall, `
      + (short === 0 ? 'sitting on the bottom' : `${short}px above the bottom`)]);
  } else {
    rows.push(['Bottom bar', 'not on this screen — it only appears on a phone']);
  }
  rows.push(['Bottom anchor', worst
    ? `${worst}px out at worst since this screen opened`
    : 'correct since this screen opened']);
  // Every number that claims to know where the bottom is, and where something
  // pinned to it actually landed. When they disagree, which one is lying
  // decides the fix — and two rounds of working that out from a photograph
  // produced two wrong answers, so it is reported instead.
  // What the OTHER screens saw. The point of the whole readout: the screens
  // that go wrong are the ones nobody can measure, because reading the number
  // means coming here and leaving them.
  if (typeof barReport === 'function') {
    const seen = barReport();
    const names = {
      '/': 'Dashboard', '/map': 'Map', '/review': 'Review', '/manage': 'Manage',
      '/assign': 'Assign', '/calendar': 'Calendar', '/calls': 'Calls',
    };
    for (const [path, v] of Object.entries(seen)) {
      rows.push([names[path] || path, `${v.now ? `${v.now}px out NOW` : 'level now'}`
        + `${v.worst ? ` (worst ${v.worst})` : ''}`
        + ` · landed ${v.landed} · window ${v.win} · screen ${v.scr || '?'}`
        + ` · page ${v.doc || '?'}`
        + ` · ${v.anchored ? 'anchored' : 'NOT anchored'} · ${v.at}`]);
    }
    if (!Object.keys(seen).length) {
      rows.push(['Other screens', 'none measured yet — open one and come back']);
    }
  }
  if (typeof bottomRefs === 'function') {
    const r = bottomRefs();
    rows.push(['Pinned to bottom lands at', `${r.landed}`]);
    rows.push(['Bottom according to', [
      `window ${r.inner}`,
      `document ${r.client}`,
      r.visual != null ? `visible ${r.visual}` : null,
      r.fromScreen != null ? `screen ${r.fromScreen}` : null,
    ].filter(Boolean).join(' · ')]);
  }
  return rows;
}

function healthScreen() {
  const el = document.getElementById('healthScreen');
  if (!el) return;
  const rows = screenFacts();
  const odd = rows.find(([k, v]) => k === 'Bottom bar' && /above the bottom/.test(v));
  setHTML(el, `<div class="alist">${rows.map(([k, v]) => `
    <div class="qrow">
      <span class="nm"><strong>${esc(k)}</strong></span>
      <span class="tel" style="font-family:var(--mono);font-size:13px">${esc(v)}</span>
    </div>`).join('')}</div>
    ${odd ? '<p class="footnote">The bar should be sitting on the bottom. Read these '
    + 'numbers out — they say which of two opposite things is happening, which a '
    + 'photograph of the screen cannot.</p>' : ''}`);
}

document.addEventListener('click', (e) => {
  const b = e.target.closest('#btnScreenCopy');
  if (!b) return;
  const text = screenFacts().map(([k, v]) => `${k}: ${v}`).join('\n');
  const done = () => { setText(b, 'Copied'); setTimeout(() => setText(b, 'Copy these numbers'), 2500); };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => toast(text));
  } else { toast(text); }
});

async function healthSummary() {
  const el = document.getElementById('healthSummary');
  if (!el) return;
  const [errs, pushes] = await Promise.all([
    api.get('/api/_diag/errors?limit=200').catch(() => null),
    api.get('/api/_diag/push').catch(() => null),
  ]);

  const rows = [];
  if (errs) {
    const cut = Date.now() - 24 * 3600 * 1000;
    const n = (errs.errors || []).filter((e) => Date.parse(e.at) >= cut).length;
    rows.push(n === 0
      ? { k: 'ok', t: 'Nothing has broken', s: 'No failures recorded in the last 24 hours.' }
      : {
        k: n > 10 ? 'bad' : 'warn',
        t: `${plural(n, 'failure')} in the last 24 hours`,
        s: 'Each one has a code. The list below says what happened and who was using it.',
      });
  }
  if (pushes) {
    const n = Number(pushes.devices || 0);
    const failing = Number(pushes.failing || 0);
    rows.push(!pushes.configured
      ? { k: 'bad', t: 'Alerts cannot be sent', s: 'No push keys are set on this server, so nothing buzzes a phone.' }
      : n === 0
        ? { k: 'warn', t: 'Nobody has alerts switched on', s: 'Push is ready; each person turns it on from the bell in their own header.' }
        : failing
          ? { k: 'warn', t: `${plural(n, 'device')} on, ${failing} not being reached`, s: 'A device that keeps failing is usually a phone that was wiped. Those clear themselves out.' }
          : { k: 'ok', t: `${plural(n, 'device')} being reached`, s: pushes.last_ok ? `Last one reached ${fmtDateTime(pushes.last_ok)}.` : 'Nothing sent yet.' });
  }
  rows.push({ k: 'ok', t: 'The app is answering', s: 'This page loaded, which is the check.' });

  setHTML(el, `<div class="hlist">${rows.map((r) => `
    <div class="hrow is-${r.k}"><span class="dotl"></span>
      <span class="nm"><strong>${esc(r.t)}</strong><small>${esc(r.s)}</small></span>
    </div>`).join('')}</div>`);
}

async function loadHealth() {
  // Measured here and not fetched, so it costs nothing and works when the
  // server does not.
  healthScreen();
  await Promise.all([
    healthSummary().catch(() => { /* the detail below still loads */ }),
    loadHealthErrors().catch((e) => {
      setHTML(document.getElementById('healthErrors'), '<div class="err">' + esc(e.message) + '</div>');
    }),
    loadHealthRequests().catch((e) => {
      setHTML(document.getElementById('healthRequests'), '<div class="err">' + esc(e.message) + '</div>');
    }),
    loadHealthPush().catch((e) => {
      const el = document.getElementById('healthPush');
      if (el) setHTML(el, '<div class="err">' + esc(e.message) + '</div>');
    }),
  ]);
}

// One failure in full. The top half is for whoever is running the app; the
// stack trace below it is for whoever is fixing it, and is labelled as such so
// nobody has to wonder whether they are supposed to understand it.
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-errref]');
  if (!btn) return;
  const ref = btn.dataset.errref;
  openSheet('<h3>' + esc(ref) + '</h3><p class="sub">Loading…</p>');
  try {
    const d = await api.get('/api/_diag/errors/' + encodeURIComponent(ref));
    const det = d.detail || {};
    openSheet(`
      <div class="eyebrow">Failure ${esc(ref)}</div>
      <h3>${esc(plainCause(d))}</h3>
      <ul class="roster">
        <li><b>When</b> <small>${fmtDateTime(d.at)}</small></li>
        <li><b>Where</b> <small>${esc(d.path || '—')}${
          d.method ? ' · ' + esc(d.method) : ''}</small></li>
        <li><b>Who was using it</b> <small>${esc(d.user_name || '—')}${
          d.role ? ' (' + esc(d.role) + ')' : ''}</small></li>
        ${d.kind === 'client' ? `<li><b>Their browser</b>
          <small>${esc(det.agent || 'not recorded')}</small></li>` : ''}
      </ul>
      <div class="card" style="margin-top:14px">
        <div class="eyebrow">For whoever is fixing it</div>
        <p class="footnote" style="margin:4px 0 8px">Send them this code — ${esc(ref)}
          — or copy the text below. You are not expected to read it.</p>
        <textarea readonly data-select-all rows="9" style="width:100%;font-family:var(--mono);
          font-size:13px;line-height:1.45;background:var(--card);border:1px solid var(--rule);
          border-radius:8px;padding:9px;resize:vertical">${esc(d.message || '')}
${esc(det.stack || '(no stack trace recorded)')}</textarea>
      </div>
      <div class="sheet-actions"><button class="btn ghost" data-close>Close</button></div>`);
  } catch (err) {
    openSheet(`<h3>${esc(ref)}</h3><div class="err">${esc(err.message)}</div>
      <div class="sheet-actions"><button class="btn ghost" data-close>Close</button></div>`);
  }
});

// What each view needs loading before it is any use. Pulled out of the click
// handler so that opening a page straight onto a view does the same work as
// clicking across to it — the four pages all open on different views.
async function runView(name) {
  switchView(name);
  // Leaving the tab the route editor lives in closes it, so coming back to
  // Routes lands on the list rather than on whichever day was last open.
  if (name !== 'route') ROUTE = null;
  if (name !== 'data' && geoTimer) { clearInterval(geoTimer); geoTimer = null; }
  // rep markers keep refreshing only while the map is the visible view
  // "Months ahead" used to be a tab of its own. It is the same decision as a
  // single day at a different length, so it loads with the routes tab now —
  // along with the rotations, which are that decision made standing.
  if (name === 'routes') {
    await loadRoutes();
    await loadLeads();
    await loadSchedule();
    await loadCycles().catch(() => {});
    await loadRotGrid().catch((e) => setHTML(document.getElementById('rotGrid'),
      `<div class="err">${esc(e.message)}</div>`));
    // The strip at the top is part of this view, not something painted once
    // at boot. Without this it kept saying "needs a route" after a route had
    // just been assigned, until the page was reloaded — and the manager who
    // had just done the assigning is exactly the person looking at it.
    await loadOutstanding().catch(() => {});
  }
  if (name === 'activity') await loadActivity();
  if (name === 'referrals') await loadReferrals();
  if (name === 'calling') {
    // the caller list and the zone dropdown only need building once
    await loadAssignable(!ASG_READY);
    await loadWhoHas().catch(() => {});
    ASG_READY = true;
  }
  if (name === 'data') {
    await loadHistory(); await loadGeoStatus(); await loadHistoryPicker();
    await loadClusterCard().catch(() => {});
    await loadFlags().catch(() => {});
    await loadNpi().catch(() => {});
    await loadBaseSetting(); await loadMapSetting(); await loadTherapies();
    await loadCheatSheets(); await loadStale(); await loadReset();
    await loadBackfill().catch(() => {});
  }
  if (name === 'health') await loadHealth();
  if (name === 'debriefs') await loadDebriefs();
  if (name === 'day') await loadReviewDay();
  if (name === 'person') await loadPerson();
  if (name === 'overall') await loadOverall();
  if (name === 'timeline') await loadTimelineDays();
}

document.querySelectorAll('nav.tabs button[data-view]').forEach((b) => {
  b.onclick = () => runView(b.dataset.view).catch((e) => toast(e.message));
});

// Which part of Data is on screen. Everything under Data stays in the page
// and keeps loading; this only decides what is in front of you, so nothing
// has to be fetched again when you move between sections.
//
// Remembered per browser, because the section somebody is in is usually the
// section they will be in again — running a geocode, then coming back to see
// whether it finished.
const DATA_SEC_KEY = 'rb.data.section';
function showDataSection(name) {
  const nav = document.getElementById('dataNav');
  if (!nav) return;
  let found = false;
  for (const b of nav.querySelectorAll('[data-data]')) {
    const on = b.dataset.data === name;
    if (on) found = true;
    b.setAttribute('aria-current', String(on));
  }
  if (!found) return showDataSection('import');
  for (const s of document.querySelectorAll('.datasec')) {
    s.classList.toggle('on', s.id === `ds-${name}`);
  }
  try { localStorage.setItem(DATA_SEC_KEY, name); } catch (e) { /* private mode */ }
  // The row of section names is six labels long, which no phone fits. It
  // measures itself and swaps to a dropdown when it would otherwise clip —
  // the same fallback the caller's tabs use. Re-measured here because the
  // Data pane is hidden until it is opened, and a hidden row measures zero.
  if (typeof segmentize === 'function') segmentize();
}
{
  const nav = document.getElementById('dataNav');
  if (nav) {
    nav.addEventListener('click', (e) => {
      const b = e.target.closest('[data-data]');
      if (b) showDataSection(b.dataset.data);
    });
    let start = 'import';
    try { start = localStorage.getItem(DATA_SEC_KEY) || 'import'; } catch (e) { /* fine */ }
    // Never the danger zone. Coming back to a page that has opened itself on
    // "empty the archive for good" is not a convenience.
    showDataSection(start === 'danger' ? 'import' : start);
  }
}

// The view this page opens on: whichever tab is marked current, or the first.
//
// A page with one view has no tab nav to read — a row of tabs with a single
// tab in it is just a heading. So fall back to the section itself, or such a
// page loads its markup and never runs the loader that fills it.
function openingView() {
  const first = document.querySelector('nav.tabs button[data-view][aria-current="true"]')
    || document.querySelector('nav.tabs button[data-view]');
  if (first) return first.dataset.view;
  const only = document.querySelectorAll('.view');
  return only.length === 1 ? String(only[0].id).replace(/^v-/, '') : null;
}

(async function init() {
  if (!await boot()) return;
  OUTCOMES = await api.get('/api/outcomes');

  // An empty place for an optional feature. Renders nothing unless an add-on
  // has registered into it; see RB.ext in common.js. The map's own slot is in
  // manage-map.js, which is what runs the map page.
  RB.ext.into('ext-manage-tabs', 'manage.tabs', { page: 'manage' });

  clickId('btnAssign', openAssign);
  clickId('btnInvite', openInvite);
  clickId('btnTalkTrack', openTalkTrack);
  clickId('btnCallTrack', openCallTrack);
  clickId('btnHealthRefresh', loadHealth);
  // Breaks something on purpose and shows you the code that came back. The
  // point is to see the chain work once, on the real deployment, rather than
  // find out it was broken at the moment something actually goes wrong.
  clickId('btnHealthTest', async () => {
    const note = $id('healthTestNote');
    setText(note, 'Testing…');
    try {
      await api.get('/api/_diag/selftest');
      setText(note, 'That should have failed and did not — tell me about this one.');
    } catch (err) {
      setText(note, err.ref
        ? `Working. That test failure came back as ${err.ref}, and it is in the list above.`
        : `Something failed but gave no code: ${err.message}`);
    }
    await loadHealth();
  });
  clickId('btnReset', runReset);
  clickId('stRetire', retireStale);
  onId('stDays', 'change', () => loadStale().catch((e) => toast(e.message)));
  onId('stList', 'change', (e) => {
    const box = e.target.closest('input[type=checkbox]');
    if (!box) return;
    const id = Number(box.value);
    if (box.checked) STALE_PICKED.add(id); else STALE_PICKED.delete(id);
    paintStaleCount();
  });

  clickId('bkPreview', () => bkRun(true));
  clickId('bkGo', () => {
    // Only ever hand over exactly what was previewed.
    if (bkPreviewed !== JSON.stringify(bkOptions())) return bkDirty();
    return bkRun(false);
  });
  for (const id of ['bkCount', 'bkDue', 'bkNote']) {
    onId(id, 'input', bkDirty);
  }
  // Who it is for and which practices both change the counts beside every
  // cluster, because the pool leaves out whatever is already on somebody
  // else's list. Reload rather than leave stale numbers on screen.
  for (const id of ['bkWho', 'bkState']) {
    onId(id, 'input', () => { bkDirty(); bkLoadClusters(); });
  }
  onId('bkTier', 'click', (e) => {
    const b = e.target.closest('[data-tier]');
    if (!b) return;
    const on = b.getAttribute('aria-pressed') === 'true';
    b.setAttribute('aria-pressed', on ? 'false' : 'true');
    if (on) bkTiers.delete(b.dataset.tier); else bkTiers.add(b.dataset.tier);
    bkDirty();
    bkLoadClusters();
  });
  onId('bkZones', 'click', (e) => {
    const b = e.target.closest('[data-bkzone]');
    if (!b) return;
    const z = b.dataset.bkzone;
    if (bkZones.has(z)) bkZones.delete(z); else bkZones.add(z);
    b.setAttribute('aria-pressed', bkZones.has(z) ? 'true' : 'false');
    bkSaySelection();
    bkDirty();
  });
  onId('bkClusters', 'change', (e) => {
    const c = e.target.closest('input[name=bkcl]');
    if (!c) return;
    const id = Number(c.value) || 0;
    if (c.checked) bkClusters.add(id); else bkClusters.delete(id);
    bkSaySelection();
    bkDirty();
  });
  onId('bkClearCl', 'click', () => {
    bkClusters.clear();
    bkZones.clear();
    bkSaySelection();
    bkDirty();
    bkLoadClusters();
  });
  // The card only exists on Assign; manage.js is loaded by four pages.
  if (document.getElementById('bkClusters')) { bkSaySelection(); bkLoadClusters(); }

  clickId('asgGo', () => assignPicked(false));
  clickId('asgClear', () => assignPicked(true));
  // Narrowing now asks the server, so the typing is debounced — a manager
  // searching "allergy" should cost one request, not eight.
  let asgTimer = null;
  const narrowAssignable = () => {
    clearTimeout(asgTimer);
    asgTimer = setTimeout(() => { loadAssignable().catch(() => {}); }, 250);
  };
  for (const id of ['asgQ', 'asgZone', 'asgState']) {
    onId(id, 'input', narrowAssignable);
    onId(id, 'change', narrowAssignable);
  }
  onId('asgList', 'change', (e) => {
    const box = e.target.closest('input[type=checkbox]');
    if (!box) return;
    const id = Number(box.value);
    if (box.checked) ASG_PICKED.add(id); else ASG_PICKED.delete(id);
    paintAsgCount();
  });
  onId('leadList', 'click', async (e) => {
    const route = e.target.closest('[data-leadroute]');
    if (route) {
      openLeadRoute(Number(route.dataset.leadroute),
        route.dataset.leadname, route.dataset.leadzone || null);
      return;
    }
    const b = e.target.closest('[data-unlead]');
    if (!b) return;
    b.disabled = true;
    try {
      await api.patch(`/api/sites/${b.dataset.unlead}/lead`, { lead: 'none' });
      await loadLeads();
    } catch (err) { toast(err.message); b.disabled = false; }
  });

  onId('resetConfirm', 'input', resetReady);
  clickId('btnGeocode', startGeocode);
  onId('hKind', 'change', () => loadHistoryPicker().catch(() => {}));
  clickId('btnArchEmpty', async () => {
    const word = $id('archConfirm').value.trim();
    try {
      const r = await api.req('DELETE', '/api/archive', { confirm: word });
      toast(`${r.deleted} archived entr${r.deleted === 1 ? 'y' : 'ies'} deleted for good`);
      $id('archConfirm').value = '';
      await loadHistoryPicker();
    } catch (err) { toast(err.message); }
  });
  clickId('btnBaseFind', (e) => findBaseCoords(e.target.closest('button')));
  clickId('btnBaseSave', saveBaseSetting);
  clickId('btnMapTest', (e) => testMapTiles(e.target));
  clickId('btnMapSave', () =>
    saveMapSetting($id('mapTile').value.trim(), $id('mapAttr').value.trim()));
  clickId('btnMapClear', () => saveMapSetting('', ''));
  clickId('btnSaveWeights', saveWeights);
  clickId('btnResetWeights', resetWeights);

  clickId('schPreview', schedulePreview);
  clickId('schCommit', scheduleCommit);
  clickId('schReload', () => loadBooked().catch((e) => toast(e.message)));
  // Any change to the inputs invalidates the preview. Typing in a number or a
  // date fires input, not change, until blur — listen for both, or the Create
  // button stays live for a preview that no longer matches what is on screen.
  const staleCheck = () => {
    schedulePreviewOk = false;
    const c = $id('schCommit');
    if (c) c.disabled = true;
  };
  for (const id of ['schRep', 'schStart', 'schWeeks', 'schStops', 'schSkip', 'schReplace', 'schDays']) {
    onId(id, 'change', staleCheck);
    onId(id, 'input', staleCheck);
  }

  // The weeks ahead: how many to show, and building more of them.
  onId('rotWeeks', 'change', () => loadRotGrid().catch((e) => toast(e.message)));
  onId('rotMore', 'click', async (e) => {
    const btn = e.target.closest('#rotMore');
    // Which rotation to extend. One is the usual case and needs no asking;
    // with several, the manager picks, because building three weeks of the
    // wrong one writes routes into days that already had plans.
    const r = await api.get('/api/cycles?kind=routes').catch(() => ({ cycles: [] }));
    const live = (r.cycles || []).filter((c) => c.active);
    if (!live.length) { toast('Set up a rotation first.'); return; }
    if (live.length > 1) {
      openSheet(`<div class="eyebrow">Build</div><h3>Which rotation?</h3>
        <label class="f"><span class="eyebrow">Rotation</span>
          <select id="rotWhich">${live.map((c) => `<option value="${c.id}">${
  esc(c.name)}</option>`).join('')}</select></label>
        <div class="sheet-actions">
          <button class="btn ghost" data-close>Cancel</button>
          <button class="btn blue" id="rotGo">Build 3 more weeks</button>
        </div>`);
      const go = document.getElementById('rotGo');
      if (go) {
        go.onclick = () => {
          const id = Number((document.getElementById('rotWhich') || {}).value);
          closeSheet();
          buildMoreWeeks(id, btn);
        };
      }
      return;
    }
    buildMoreWeeks(live[0].id, btn);
  });

  onId('tlDay', 'change', () => loadTimeline().catch((e) => toast(e.message)));
  // Review's three tabs. Picking a different person refilters the day list
  // rather than fetching it again — the days are held from the first load.
  onId('pnWho', 'change', () => loadPerson().catch((e) => toast(e.message)));
  onId('pnMode', 'change', () => loadPerson().catch((e) => toast(e.message)));
  onId('pnDays', 'change', () => loadPerson().catch((e) => toast(e.message)));
  onId('dyDate', 'change', () => loadReviewDay().catch((e) => toast(e.message)));
  onId('ovDays', 'change', () => loadOverall().catch((e) => toast(e.message)));
  onId('fRep', 'change', loadActivity);

  // The people list, for whoever is allowed one.
  //
  // This used to be an unconditional await on /api/users, and manage.js is
  // the script behind four pages — Assign, Map, Review and Manage. An owner
  // may open Map and Review and may not read the user list, so the call came
  // back 403, init threw on it, and the owner's map sat on "Loading…" under a
  // toast reading "Your role (owner) cannot do that". Two screens they are
  // entitled to, dead, because of a list neither of them needs.
  //
  // The rep filter on Review is the one thing on those pages that wanted it,
  // and the visits themselves carry the names.
  if (can('users:manage')) {
    await loadUsers().catch((e) => toast(e.message));
  } else {
    USERS = [];
  }

  // The strip is above the tabs, so it loads once rather than per view.
  await loadOutstanding().catch(() => {});

  const first = openingView();
  if (first) await runView(first);

  // Arriving from somewhere that already knows which route it means — the
  // calendar links straight at one. Opening the editor is the whole point of
  // the link, so a link that only gets you to the right page is a link that
  // makes you do the search again.
  const q = new URLSearchParams(location.search);

  // ?view= opens a named view directly. Needed because some views are no
  // longer tabs: the visit log and the debrief reader are reached from links
  // inside Review's Overall tab, and without this those links land on the
  // page's default tab and look broken.
  const wantView = q.get('view');
  if (wantView && /^[a-z]+$/.test(wantView)
      && document.getElementById(`v-${wantView}`)) {
    history.replaceState(null, '', location.pathname);
    await runView(wantView).catch((e) => toast(e.message));
  }

  const wantDay = q.get('route');
  const wantRep = q.get('rep');
  if (wantDay && wantRep && /^\d{4}-\d{2}-\d{2}$/.test(wantDay) && /^\d+$/.test(wantRep)) {
    // The parameter has been used, so it comes out of the address bar: a
    // reload after closing the editor should land on the page, not reopen it.
    history.replaceState(null, '', location.pathname);
    await openRoute(Number(wantRep), wantDay).catch((e) => toast(e.message));
  }

  // Same idea for a day replay. "Never visited — 2 stops" on Assign links at
  // one person on one day, and a link that only gets you to Review leaves you
  // hunting for the day in a dropdown of every day everybody has worked.
  const wantReplay = q.get('day');
  const wantPerson = q.get('person');
  if (wantReplay && wantPerson
      && /^\d{4}-\d{2}-\d{2}$/.test(wantReplay) && /^\d+$/.test(wantPerson)) {
    history.replaceState(null, '', location.pathname);
    // The replay lives inside the By person tab now, not a tab of its own.
    switchView('person');
    const who = document.getElementById('pnWho');
    await loadTimelineDays().catch(() => {});
    if (who && [...who.options].some((o) => o.value === wantPerson)) {
      who.value = wantPerson;
      await loadTimelineDays().catch(() => {});
    }
    const sel = document.getElementById('tlDay');
    const want = `${wantPerson}|${wantReplay}`;
    if (sel && [...sel.options].some((o) => o.value === want)) {
      sel.value = want;
      await loadTimeline().catch((e) => toast(e.message));
    } else {
      toast('That day is no longer in the replay list.');
    }
  }

  // Whatever view is open refreshes itself. Data and Health are left out on
  // purpose: one is a destructive screen somebody is reading carefully, and
  // the other runs checks rather than reads rows.
  const LIVE_VIEWS = new Set(['routes', 'activity', 'referrals', 'calling', 'people']);
  // Thirty seconds, not five. Nothing on Manage or Assign changes second to
  // second: routes are made by hand, people are added once. Five seconds
  // meant sixteen queries a minute per open screen to redraw a page that had
  // not moved, and twelve more chances an hour for a refresh to land on
  // somebody mid-click.
  live(() => {
    const now = currentView();
    return LIVE_VIEWS.has(now) ? runView(now) : Promise.resolve();
  }, { every: 30000 });
})().catch((e) => toast(e.message));

// ------------------------------------------------------------- schedule ----
// Months of routes laid out in one pass. Preview first — the same discipline
// as the importer, because this writes to days the rep will actually work.

let schedulePreviewOk = false;

const WEEKDAY = (d) => new Date(d + 'T12:00:00Z')
  .toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
const PRETTY = (d) => new Date(d + 'T12:00:00Z')
  .toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

function schOptions() {
  const days = [...document.querySelectorAll('#schDays input:checked')].map((i) => i.value);
  const skip = document.getElementById('schSkip').value
    .split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
  return {
    user_id: Number(document.getElementById('schRep').value) || null,
    start: document.getElementById('schStart').value,
    weeks: Number(document.getElementById('schWeeks').value),
    stops_per_day: Number(document.getElementById('schStops').value) || 8,
    days,
    skip,
    replace: document.getElementById('schReplace').checked,
  };
}

const ACTION_NOTE = {
  create: '',
  replace: '<span class="chip over">replaces</span>',
  'skipped-exists': '<span class="chip">already booked</span>',
  'skipped-started': '<span class="chip done">already started</span>',
  'nothing-available': '<span class="chip">nothing due</span>',
};

function weekTable(weeks, { showAction = false } = {}) {
  if (!weeks.length) return '<div class="empty"><p>Nothing in this window.</p></div>';
  return weeks.map((w) => `<div class="wk">
    <h4>Week of ${esc(PRETTY(w.week_of))}</h4>
    ${w.days.map((d) => {
      const names = d.stops.map((s) => s.name).join(' · ');
      const note = showAction ? (ACTION_NOTE[d.action] || '') : '';
      const who = d.rep ? `<span class="dzone">${esc(d.rep)}</span>` : '';
      return `<div class="dayrow">
        <span class="dday">${esc(WEEKDAY(d.date))} ${esc(PRETTY(d.date))}</span>
        <span class="dzone">${esc(d.zone || '—')}</span>
        <span class="dstops">${d.stops.length} stop${d.stops.length === 1 ? '' : 's'}${
          d.day_minutes ? ` · ${hoursMins(d.day_minutes)}` : ''}</span>
        <span class="dnames" title="${esc(names)}">${esc(names) || '<em>nothing scheduled</em>'}</span>
        <span>${note}${who}</span>
        ${d.stops.length ? `<details><summary class="eyebrow">See the stops</summary>
          <ol class="daylist">${d.stops.map((s) => `<li>${esc(s.name)}${
            s.city ? ' — ' + esc(s.city) : ''}${
            s.tier ? ` <span class="chip ${String(s.tier).toLowerCase()}">${esc(s.tier)}</span>` : ''}${
            s.status && s.status !== 'pending' ? ` <span class="chip done">${esc(s.status)}</span>` : ''}</li>`).join('')}
          </ol></details>` : ''}
      </div>`;
    }).join('')}
  </div>`).join('');
}

// Practices a rule kept off the schedule, grouped by the rule.
//
// This is the half of the feature that stops a silent exclusion. A practice
// that quietly never gets scheduled because the prescriber is only in on a day
// nobody routes is exactly the thing that goes unnoticed for a quarter, and
// the fix is almost always one thing the manager can do in a minute — route
// that weekday, or get the caller to book a time.
const HELD_FIX = {
  needs_appointment: 'Have a caller book a time. Once there is an appointment they go on the route for that day.',
  prescriber_away: `Either add those weekdays to the schedule, or send someone anyway for the ${T.referral} coordinator and clear the note.`,
  no_reps: 'Nothing to do — they told us they do not see reps. They stay in the list and out of routes.',
};

function heldBack(r) {
  const held = r.held || [];
  if (!held.length) return '';
  const groups = new Map();
  for (const h of held) {
    if (!groups.has(h.why)) groups.set(h.why, []);
    groups.get(h.why).push(h);
  }
  return `
    <div class="card" style="margin-top:16px">
      <h3 style="margin-top:0">${r.held_total} held back, and why</h3>
      <p class="sub" style="margin-top:4px">These are not on the schedule above. Not
        because they scored low — because of something a caller found out.</p>
      ${[...groups.entries()].map(([why, list]) => `
        <div style="margin-top:14px">
          <div class="eyebrow">${esc(list[0].reason)} · ${list.length}</div>
          <p class="footnote" style="margin:2px 0 6px">${esc(HELD_FIX[why] || '')}</p>
          <div class="chips">${list.slice(0, 12).map((h) => `
            <span class="chip">${esc(h.name)}${h.days
    ? ` · ${h.days.map((d) => d[0].toUpperCase() + d.slice(1)).join('/')}` : ''}</span>`).join('')}
            ${list.length > 12 ? `<span class="chip">+${list.length - 12} more</span>` : ''}</div>
        </div>`).join('')}
    </div>`;
}

async function schedulePreview() {
  const o = schOptions();
  if (!o.user_id) return toast('Pick which rep this is for.');
  if (!o.start) return toast('Pick a start date.');
  if (!o.days.length) return toast('Pick at least one day of the week.');
  const btn = document.getElementById('schPreview');
  btn.disabled = true; setText(btn, 'Working it out…');
  try {
    const r = await api.post('/api/schedule/preview', o);
    schedulePreviewOk = true;
    document.getElementById('schCommit').disabled = false;
    const s = r.summary;
    setHTML(document.getElementById('schResult'), `
      <div class="stats" style="margin:14px 0">
        <div><b>${s.will_create}</b><span>days to create</span></div>
        <div><b>${s.will_replace}</b><span>to replace</span></div>
        <div><b>${s.skipped}</b><span>left alone</span></div>
        <div><b>${s.stops}</b><span>stops in total</span></div>
        <div><b>${s.sites_touched}</b><span>of ${s.sites_available} sites covered</span></div>
        <div><b>${hoursMins(s.day_minutes)}</b><span>of ${esc(r.rep.name.split(' ')[0])}'s time</span></div>
      </div>
      <p class="sub">${esc(r.rep.name)} · ${esc(s.first_date || '')} to ${esc(s.last_date || '')} ·
      ${s.zones.length} zones${s.empty_days ? ` · ${s.empty_days} days had nothing due` : ''}.
      Nothing is written yet.</p>
      <p class="sub">About <b>${aboutDrive(s.drive_minutes)} driving</b> and
      ${s.miles ? s.miles.toLocaleString() + ' miles' : 'no measurable distance'} across
      ${s.will_create + s.will_replace} days — ${hoursMins(Math.round(
        (s.day_minutes || 0) / Math.max(1, s.will_create + s.will_replace)))} on an average day,
      ${aboutDrive(s.longest_day_minutes)} on the longest. Visit time is reckoned at 15 minutes
      a stop; driving comes from the same estimate the rep's own route uses, which is
      straight-line distance with a detour factor and a speed that rises with the
      length of the leg — good to within a few minutes, and no better than that.</p>
      ${s.booked_stops ? `<p class="sub"><span class="chip done">${s.booked_stops}
        booked</span> Appointments your callers made are already in there, on their
        own dates, and the rest of each day is built around them.</p>` : ''}
      ${weekTable(r.weeks, { showAction: true })}
      ${heldBack(r)}
      ${r.unused_total ? `<p class="footnote">${r.unused_total} sites never come up in this
        window — either they were visited recently or the horizon is shorter than the list.</p>` : ''}`);
  } catch (e) {
    toast(e.message);
  } finally {
    btn.disabled = false; setText(btn, 'Preview the schedule');
  }
}

async function scheduleCommit() {
  if (!schedulePreviewOk) return toast('Preview it first.');
  const btn = document.getElementById('schCommit');
  btn.disabled = true; setText(btn, 'Creating…');
  try {
    const r = await api.post('/api/schedule/commit', schOptions());
    toast(`${r.created} days created${r.replaced ? `, ${r.replaced} replaced` : ''}`);
    setHTML(document.getElementById('schResult'), `<div class="done-note" style="margin:14px 0"><p><b>Done.</b> ${r.created} days created${
        r.replaced ? `, ${r.replaced} replaced` : ''}${
        r.skipped ? `, ${r.skipped} left alone` : ''} for ${esc(r.rep.name)},
        ${esc(r.from)} to ${esc(r.to)} — ${r.stops} stops.</p></div>`);
    schedulePreviewOk = false;
    // show the window that was just written, not whatever was being viewed
    if (r.from && r.to) {
      document.getElementById('schFrom').value = r.from;
      document.getElementById('schTo').value = r.to;
    }
    await loadBooked();
  } catch (e) {
    toast(e.message);
  } finally {
    btn.disabled = true; setText(btn, 'Create it');
  }
}

async function loadBooked() {
  const from = document.getElementById('schFrom').value;
  const to = document.getElementById('schTo').value;
  const qs = new URLSearchParams();
  if (from) qs.set('from', from);
  if (to) qs.set('to', to);
  document.getElementById('schCsv').href = '/api/export/schedule.csv?' + qs.toString();
  const r = await api.get('/api/schedule?' + qs.toString());
  // Bookings nobody is routed to, first and plainly.
  //
  // A practice expecting somebody on Wednesday with no route going there is
  // the one thing on this screen that needs doing something about, and it
  // used to be the one thing the screen could not show: Booked read routes,
  // and a booking is not a route. "0 planned days · nothing in this window"
  // was true of routes and the opposite of what the manager needed to know.
  const loose = r.unrouted || [];
  const warn = loose.length ? `<div class="alertrow is-warn">
      <p><strong>${loose.length} booked visit${loose.length === 1 ? '' : 's'} with
         nobody routed there</strong></p>
      <ul class="looselist">${loose.map((b) => `<li>
        <a href="/sites?open=${b.site_id}">${esc(b.site)}</a>${b.city ? ` · ${esc(b.city)}` : ''}
        · ${esc(fmtDate(b.date))}${b.at ? ` at ${esc(fmtTime(`${b.date}T${b.at}:00`))}` : ''}
        ${b.booked_by ? `· booked by ${esc(b.booked_by)}` : ''}</li>`).join('')}</ul>
      <p class="sub">Build a route that day, or move the visit.</p>
    </div>` : '';

  setHTML(document.getElementById('schBooked'), warn
     + `<p class="sub">${r.totals.days} planned days · ${r.totals.stops} stops ·
     ${r.totals.reps} rep${r.totals.reps === 1 ? '' : 's'}</p>` + weekTable(r.weeks));
}

// ------------------------------------------------------------- rotations ---
//
// A rotation is the setup a manager actually wants: "Sam has the north end
// every other Tuesday". The rep can plan around it and the territory gets
// covered, rather than whichever corner of it scored well the week somebody
// pressed the button.
//
// Dealing forty-odd clusters round fifteen working days by hand is not a thing
// anybody does twice, so the app proposes the rotation and the manager edits
// what comes back. Saving it stores the pattern; turning the next few weeks of
// it into real day plans stays a separate, deliberate press.

let CYCLE_DRAFT = null;

const WEEKDAY_SHORT = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

async function loadCycles() {
  const box = document.getElementById('cycleList');
  if (!box) return;
  const who = document.getElementById('cyWho');
  if (who && !who.children.length) {
    if (!USERS.length) USERS = await api.get('/api/users');
    setHTML(who, USERS.filter((u) => u.active && ['rep', 'manager'].includes(u.role))
      .map((u) => `<label><input type="checkbox" value="${u.id}"${
        u.role === 'rep' ? ' checked' : ''}><span>${esc(u.name)}</span></label>`).join(''));
  }
  const anchor = document.getElementById('cyAnchor');
  if (anchor && !anchor.value) {
    const d = new Date();
    d.setDate(d.getDate() + ((8 - d.getDay()) % 7 || 7));   // next Monday
    anchor.value = todayLocal(d);
  }

  const r = await api.get('/api/cycles?kind=routes');
  const live = (r.cycles || []).filter((c) => c.active);
  if (!live.length) {
    setHTML(box, `<div class="empty"><p>No rotation set up. Days are planned one at a
      time, or a stretch at a time, until there is one.</p></div>`);
    return;
  }
  setHTML(box, live.map((c) => {
    const byWeek = new Map();
    for (const s of c.slots) {
      if (!byWeek.has(s.week)) byWeek.set(s.week, []);
      byWeek.get(s.week).push(s);
    }
    // A rotation can be longer than the territory needs. Saying so turns five
    // slots reading "no clusters" from something that looks broken into
    // something that is being reported.
    const empty = c.slots.filter((s) => !s.cluster_ids.length).length;
    const weeks = [...byWeek.entries()].sort((a, b) => a[0] - b[0]).map(([w, slots]) => `
      <div class="cyweek"><span class="eyebrow">Week ${w + 1}</span>
        ${slots.sort((a, b) => a.weekday - b.weekday).map((s) => `
          <span class="cyslot"><b>${esc(WEEKDAY_SHORT[s.weekday])}</b>
            ${esc(s.user_name || 'nobody')}
            <small>${s.cluster_ids.length
    ? plural(s.cluster_ids.length, 'cluster') : 'no clusters'}</small></span>`).join('')}
      </div>`).join('');
    return `<div class="card cyc" data-cycle="${c.id}">
      <div class="row-between">
        <div><h3 style="margin:0;font-size:16px">${esc(c.name)}</h3>
          <p class="sub" style="margin:2px 0 0">Every ${plural(c.weeks, 'week')} ·
            ${c.per_day} stops a day · ${plural(c.slots.length, 'day')} in the rotation</p></div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <button class="btn ghost sm" data-cygen="${c.id}">Plan the next ${c.weeks} weeks</button>
          <button class="btn ghost sm" data-cydel="${c.id}">Stop using it</button>
        </div>
      </div>
      <div class="cyweeks">${weeks}</div>
      ${empty ? `<p class="footnote">${plural(empty, 'day')} in this rotation ${
  empty === 1 ? 'has' : 'have'} no clusters on them — at ${c.per_day} stops a day the
        territory is covered before the cycle is up. Shorten the cycle, drop a person from
        it, or leave them as slack for the follow-ups.</p>` : ''}
      <div id="cygen-${c.id}"></div>
    </div>`;
  }).join(''));
}

// ------------------------------------------------- the weeks ahead --------
//
// The rotation card above this shows the template: which weekday of which
// week in the cycle belongs to whom. That is what was set up, and it is not
// what anybody wants to look at. "Every third Tuesday Sam has the north end"
// does not answer "is the first week of December any good" — for that you
// need the days themselves, with what landed on them and what they cost.
//
// Four numbers a cell, because they are the four that decide whether a day is
// worth driving: stops, miles, visits somebody at the practice agreed to, and
// practices carried over from a day that missed them. A day over the mileage
// threshold is flagged rather than silently accepted; "worth the drive?" is a
// question for a person, not something a route builder should decide.
//
// Weekends are drawn as non-route days. Holidays are not, because nothing in
// the app stores them: "skip these dates" is typed into the schedule builder
// and never kept, so the grid has no way of telling Christmas from a Friday
// nobody was given work on. Noted in V2-NOTES rather than guessed at.
let ROT_WEEKS = 4;

// A date n days on, as YYYY-MM-DD. Through midday UTC so a daylight-saving
// change cannot land the arithmetic on the previous evening.
const rotDay = (from, n) => new Date(Date.parse(`${from}T12:00:00Z`) + n * 86400000)
  .toISOString().slice(0, 10);

// Just the day of the month, with the month named on the first of it. A grid
// of "Mon 16 · Tue 17 · Wed 18" across seven columns is a wall of numbers;
// the column headings already say which weekday each one is.
const rotLabel = (date) => {
  const d = asLocalDay(date);
  const day = d.getDate() === 1
    ? d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    : String(d.getDate());
  // The weekday comes from the heading row on a desk, where there is one. On
  // a phone the grid is one column and the heading row is hidden, so each row
  // has to say which day it is; the CSS shows one of these and hides the
  // other rather than the label being measured and rewritten in JavaScript.
  return `<span class="rdow">${esc(d.toLocaleDateString(undefined,
    { weekday: 'short' }))} </span>${esc(day)}`;
};

function rotCell(day) {
  const parts = [
    `${plural(day.stops, 'stop')}`,
    day.miles != null ? `${day.miles} mi` : null,
  ].filter(Boolean).join(' · ');
  const tags = [
    day.booked ? `<span class="chip done">${day.booked} booked</span>` : '',
    day.carried ? `<span class="chip a">${day.carried} carried</span>` : '',
    day.long_day ? '<span class="chip over">Worth the drive?</span>' : '',
  ].join('');
  return `<a class="rcell${day.long_day ? ' is-long' : ''}"
      href="/route?user_id=${day.user_id}&date=${esc(day.date)}">
    <strong>${esc(day.cluster || 'No cluster')}</strong>
    <span class="eyebrow">${esc(day.user_name)}</span>
    <span class="eyebrow">${esc(parts)}</span>
    ${tags ? `<span class="rtags">${tags}</span>` : ''}
  </a>`;
}

function rotGridHtml(r) {
  const today = todayBiz();
  const byDate = new Map();
  for (const d of r.days) {
    if (!byDate.has(d.date)) byDate.set(d.date, []);
    byDate.get(d.date).push(d);
  }
  const weeks = [];
  for (let w = 0; w < r.weeks; w++) {
    const days = [];
    for (let i = 0; i < 7; i++) {
      const date = rotDay(r.from, w * 7 + i);
      const weekend = i >= 5;
      const on = byDate.get(date) || [];
      const gone = date < today;
      // A weekend with work on it is a working day, whatever the calendar
      // says — somebody chose to route it, and greying it out would be the
      // screen arguing with the manager.
      //
      // The grid starts on the Monday of the current week, so up to four of
      // its days are already behind us. An empty Tuesday last week is not an
      // invitation to plan one: the link offered to build a route for a day
      // that has been and gone, which is a press that cannot do anything.
      // It reads as what it is — a day nobody went out — and says nothing
      // else.
      let body;
      if (on.length) body = on.map(rotCell).join('');
      else if (weekend) body = '';
      else if (gone) body = '<span class="rcell is-gone">Nobody out</span>';
      else {
        body = `<a class="rcell is-empty" href="/assign?date=${esc(date)}"
          >Nothing planned</a>`;
      }
      days.push(`<div class="rday${(weekend && !on.length) ? ' is-off' : ''}${
  gone ? ' is-gone' : ''}">
        <span class="eyebrow">${rotLabel(date)}</span>
        ${body}
      </div>`);
    }
    weeks.push(`<div class="rweek">${days.join('')}</div>`);
  }
  return `<div class="rgrid">
    <div class="rhead">${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
    .map((d) => `<span>${d}</span>`).join('')}</div>
    ${weeks.join('')}</div>`;
}

// What exists and has no day under it. Both kinds are work somebody has
// already committed to, and the grid is the only screen where their absence
// from it is obvious.
function rotWaitingHtml(r) {
  const carrying = r.carrying || [];
  const loose = r.unplanned || [];
  if (!carrying.length && !loose.length) return '';
  const block = (title, sub, rows) => (rows.length ? `
    <h3 class="sec" style="font-size:16px;margin-top:22px">${title}</h3>
    <p class="sub" style="margin:2px 0 8px">${sub}</p>
    <div class="alist">${rows}</div>` : '');

  return block('Carried over, waiting for their cluster',
    `${countOf(carrying.length, 'office')} missed on a day that has been and gone.
     The next route built for ${carrying.length === 1 ? 'its' : 'their'} cluster picks
     ${carrying.length === 1 ? 'it' : 'them'} up first.`,
    carrying.map((c) => `<div class="qrow">
      <span class="nm"><strong>${esc(tidyName(c.name))}</strong>
        <small>${esc([c.cluster, c.missed_on ? `missed ${fmtDate(c.missed_on)}` : null]
    .filter(Boolean).join(' · '))}</small></span>
      <span class="act"><a class="btn ghost sm" href="/sites?id=${c.site_id}">Open</a></span>
    </div>`).join(''))
    + block('Booked, with no route under it',
      `${plural(loose.length, 'visit')} somebody at the ${T.office} agreed to, on a day
       nobody has planned around.`,
      loose.map((a) => `<div class="qrow">
        <span class="nm"><strong>${esc(tidyName(a.name))}</strong>
          <small>${esc([fmtDate(a.date), a.time, a.zone].filter(Boolean).join(' · '))}</small></span>
        <span class="act"><button class="btn ghost sm" data-addappt="${a.call_id}"
          data-site="${a.site_id}">Put it on a route</button></span>
      </div>`).join(''));
}

// Three more weeks, from the day after the last one already planned.
//
// Not from today: building from today would re-plan days that already exist,
// and although the generator leaves a day somebody has started alone, it
// rewrites every other one — so a manager who had hand-fixed next Tuesday
// would lose it to a button labelled "build more".
async function buildMoreWeeks(cycleId, btn) {
  if (btn) btn.disabled = true;
  try {
    const grid = await api.get(`/api/schedule/grid?weeks=12`);
    const last = grid.days.map((d) => d.date).sort().pop();
    const from = last ? rotDay(last, 1) : todayBiz();
    const r = await api.post(`/api/cycles/${cycleId}/generate`,
      { from, days: 21, commit: true });
    toast(r.written
      ? `${plural(r.written, 'day')} planned from ${fmtDate(from)}`
      : `Nothing to plan — every ${T.office} in those clusters is already spoken for.`);
    await loadRotGrid();
  } catch (e) { toast(e.message); } finally { if (btn) btn.disabled = false; }
}

async function loadRotGrid() {
  const box = document.getElementById('rotGrid');
  if (!box) return;
  const sel = document.getElementById('rotWeeks');
  if (sel) ROT_WEEKS = Number(sel.value) || 4;
  const r = await api.get(`/api/schedule/grid?weeks=${ROT_WEEKS}`);
  const withWork = r.days.length;
  const longOnes = r.days.filter((d) => d.long_day).length;
  setText(document.getElementById('rotSub'), [
    `${fmtDate(r.from)} to ${fmtDate(r.to)}`,
    `${plural(withWork, 'day')} with work on`,
    longOnes ? `${longOnes} over ${r.long_day_miles} miles` : null,
  ].filter(Boolean).join(' · '));
  setHTML(box, withWork ? rotGridHtml(r)
    : `<div class="empty"><p>Nothing planned in these weeks yet. Build a rotation
       above, or plan a day at a time.</p></div>`);
  setHTML(document.getElementById('rotWaiting'), rotWaitingHtml(r));
}

/** Draw a proposed or saved rotation as a week-by-week grid. */
function cycleDraftRows(slots) {
  const byWeek = new Map();
  for (const s of slots) {
    if (!byWeek.has(s.week)) byWeek.set(s.week, []);
    byWeek.get(s.week).push(s);
  }
  return [...byWeek.entries()].sort((a, b) => a[0] - b[0]).map(([w, list]) => `
    <div class="cyweek"><span class="eyebrow">Week ${w + 1}</span>
      ${list.sort((a, b) => a.weekday - b.weekday).map((s) => `
        <span class="cyslot"><b>${esc(WEEKDAY_SHORT[s.weekday])}</b>
          ${esc((s.clusters || []).map((c) => c.label).join(', ') || 'nothing')}
          <small>${countOf(s.practices || 0, 'office')}</small></span>`).join('')}
    </div>`).join('');
}

async function suggestCycle() {
  const btn = document.getElementById('cySuggest');
  const weeks = Number(document.getElementById('cyWeeks').value);
  const perDay = Number(document.getElementById('cyPerDay').value) || 8;
  const days = [...document.querySelectorAll('#cyDays input:checked')].map((n) => Number(n.value));
  const people = [...document.querySelectorAll('#cyWho input:checked')].map((n) => Number(n.value));
  if (!days.length) { toast('Pick at least one day in the field.'); return; }
  if (!people.length) { toast('Pick at least one person for the rotation.'); return; }
  btn.disabled = true;
  try {
    const r = await api.post('/api/cycles/suggest',
      { weeks, per_day: perDay, days, user_ids: people });
    CYCLE_DRAFT = r;
    const short = r.covered < r.territory;
    setHTML(document.getElementById('cyResult'), `
      <p class="sub" style="margin-top:14px">${plural(r.slots.length, 'working day')} in the
        rotation, covering ${r.covered} of ${r.territory} ${T.offices}.${short
    ? ` <strong>${r.territory - r.covered} are not in it</strong> — either raise the stops
        a day, add a person, or make the rotation longer.` : ''}</p>
      <div class="cyweeks">${cycleDraftRows(r.slots)}</div>`);
    document.getElementById('cySave').disabled = false;
  } catch (e) { toast(e.message); } finally { btn.disabled = false; }
}

async function saveCycle() {
  if (!CYCLE_DRAFT) return;
  const btn = document.getElementById('cySave');
  const name = document.getElementById('cyName').value.trim();
  if (!name) { toast('Give the rotation a name.'); return; }
  btn.disabled = true;
  try {
    await api.post('/api/cycles', {
      name,
      weeks: CYCLE_DRAFT.weeks,
      per_day: CYCLE_DRAFT.per_day,
      anchor: document.getElementById('cyAnchor').value,
      slots: CYCLE_DRAFT.slots,
    });
    CYCLE_DRAFT = null;
    setHTML(document.getElementById('cyResult'), '');
    document.getElementById('cyName').value = '';
    await loadCycles();
    toast(`"${name}" saved`);
  } catch (e) { toast(e.message); btn.disabled = false; }
}

/**
 * Turn the next stretch of a rotation into day plans.
 *
 * Preview first, always. A rotation that quietly wrote routes weeks ahead is
 * how somebody ends up driving a day nobody ever looked at.
 */
async function generateCycle(id, commit) {
  const box = document.getElementById(`cygen-${id}`);
  setHTML(box, '<p class="sub" style="margin-top:12px">Working it out…</p>');
  try {
    const r = await api.post(`/api/cycles/${id}/generate`, { commit: commit === true });
    const rows = r.plan.filter((d) => d.stops.length).map((d) => `
      <div class="arow"><span class="nm">
          <strong>${esc(fmtDate(d.date))} · ${esc(d.user_name || 'nobody')}</strong>
          <small>${esc(d.clusters.join(', ') || 'no clusters')}</small></span>
        <span class="tel"><span class="chip">${plural(d.stops.length, 'stop')}</span>
          ${d.miles == null ? '' : `<span class="chip">${d.miles} mi</span>`}</span>
      </div>`).join('');
    setHTML(box, `
      <p class="sub" style="margin-top:14px">${r.summary.days_with_work} days,
        ${plural(r.summary.stops, 'stop')}, about ${r.summary.miles} miles.${
  r.summary.empty ? ` ${r.summary.empty} days had nothing due in their clusters.` : ''}</p>
      <div class="alist">${rows}</div>
      ${r.committed
    ? `<p class="footnote" style="margin-top:10px">${plural(r.written, 'day')} written.
       Days anybody had already started were left alone.</p>`
    : `<button class="btn blue sm" style="margin-top:10px" data-cycommit="${id}">
       Create these ${r.summary.days_with_work} days</button>`}`);
    if (r.committed) { await loadRoutes().catch(() => {}); toast(`${r.written} days created`); }
  } catch (e) { setHTML(box, `<p class="sub err">${esc(e.message)}</p>`); }
}

document.addEventListener('click', (e) => {
  const sug = e.target.closest('#cySuggest');
  if (sug) { suggestCycle(); return; }
  const save = e.target.closest('#cySave');
  if (save) { saveCycle(); return; }
  const gen = e.target.closest('[data-cygen]');
  if (gen) { generateCycle(Number(gen.dataset.cygen), false); return; }
  const go = e.target.closest('[data-cycommit]');
  if (go) { generateCycle(Number(go.dataset.cycommit), true); return; }
  const del = e.target.closest('[data-cydel]');
  if (del) {
    if (!confirm('Stop using this rotation? Days already created stay where they are.')) return;
    api.del(`/api/cycles/${del.dataset.cydel}`)
      .then(() => loadCycles())
      .then(() => toast('Rotation stopped'))
      .catch((err) => toast(err.message));
  }
});

async function loadSchedule() {
  const sel = document.getElementById('schRep');
  if (!sel.options.length) {
    if (!USERS.length) USERS = await api.get('/api/users');
    // reps first: scheduling is usually for them, and the first option is the
    // one a hurried manager will accept without looking
    setHTML(sel, USERS.filter((u) => u.active && ['rep', 'manager'].includes(u.role))
      .sort((a, b) => (a.role === b.role ? 0 : a.role === 'rep' ? -1 : 1))
      .map((u) => `<option value="${u.id}">${esc(u.name)}${
        u.role === 'manager' ? ' (manager)' : ''}</option>`).join(''));
  }
  const start = document.getElementById('schStart');
  if (!start.value) {
    // default to next Monday: scheduling usually starts with a fresh week
    const d = new Date();
    d.setDate(d.getDate() + ((8 - d.getDay()) % 7 || 7));
    start.value = todayLocal(d);
  }
  const from = document.getElementById('schFrom'), to = document.getElementById('schTo');
  if (!from.value) from.value = todayBiz();
  if (!to.value) {
    const t = new Date(); t.setDate(t.getDate() + 56);
    to.value = todayLocal(t);
  }
  await loadBooked();
}

// -------------------------------------------------------- therapy weights ---
// What each line is worth. The rest of the app reads these: scores, the route
// builder, the schedule. A line at 0 is one nobody drives for.

let THERAPIES = [];

function paintTherapies() {
  const el = document.getElementById('therapyList');
  if (!THERAPIES.length) {
    setHTML(el, `<p class="sub">No ${T.products} are set up.</p>`);
    return;
  }
  const max = Math.max(1, ...THERAPIES.map((t) => Number(t.weight) || 0));
  setHTML(el, THERAPIES.map((t) => {
    const covered = t.providers
      ? `${t.providers} ${T.contact}${t.providers === 1 ? '' : 's'} at ${t.sites} site${t.sites === 1 ? '' : 's'}` +
        (t.claims ? ` · ${Number(t.claims).toLocaleString('en-US')} claims` : '')
      : 'nothing imported on this line yet';
    const pct = Math.round((Number(t.weight) / max) * 100);
    return `<div class="ther ${Number(t.weight) ? '' : 'is-off'}">
      <label for="w-${esc(t.code)}"><span class="tname">${esc(t.name)}</span>
        <span class="tmeta">${esc(covered)}</span></label>
      <input id="w-${esc(t.code)}" type="number" min="0" max="10" step="0.1"
        value="${Number(t.weight)}" data-weight="${esc(t.code)}">
      <span class="tbar"><i style="width:${pct}%"></i></span>
    </div>`;
  }).join(''));
}

async function loadTherapies() {
  THERAPIES = await api.get('/api/therapies');
  paintTherapies();
}

async function saveWeights() {
  const body = {};
  for (const input of document.querySelectorAll('[data-weight]')) {
    body[input.dataset.weight] = Number(input.value);
  }
  const btn = document.getElementById('btnSaveWeights');
  btn.disabled = true;
  try {
    await api.put('/api/therapies/weights', body);
    await loadTherapies();
    toast('Priorities saved');
  } catch (e) {
    toast(e.message);
  } finally {
    btn.disabled = false;
  }
}

async function resetWeights() {
  try {
    await api.put('/api/therapies/weights', {});
    await loadTherapies();
    toast('Back to equal');
  } catch (e) { toast(e.message); }
}

// ------------------------------------------------------- cheat sheets ---
//
// Eight cards, one per therapy line, edited in place. No modal and no
// "add a sheet" button: the lines are fixed, every one of them already
// exists, and what varies is how much of it has been written.
//
// The card leads with what is missing rather than burying it, because the
// consequence of a hole is not a tidier screen here — it is a rep at a
// practice being told there is no sheet for the line that office
// prescribes. A sheet with "[REFERRAL FAX]" still in it counts as a hole;
// the previous version of this shipped exactly that to a rep's phone.

const CS_FIELDS = [
  ['lines_fit', 'Products that fit here', 'the products on this line, in the words a rep would use'],
  ['how_to_refer', 'How to send us one', 'phone 555-0144 or the web form'],
  ['what_we_need', 'What we need from them', 'the order form and a contact name'],
  ['benefits_check', 'How long it takes', '1–2 business days'],
  ['signed_order', 'Sign-off needed', `yes — the ${T.contact} signs the one on the form`],
  ['form_url', 'Form to leave behind (link)', 'https://…'],
  ['notes', 'Anything else', ''],
];
// The four a rep cannot do without. Marked on the card so a manager can see
// why a sheet is not live without reading the paragraph above it.
const CS_REQUIRED = new Set(['how_to_refer', 'what_we_need', 'benefits_check', 'form_url']);

async function loadCheatSheets() {
  const d = await api.get('/api/cheat-sheets');
  paintCheatSheets(d.sheets || []);
}

function paintCheatSheets(sheets) {
  const el = document.getElementById('csList');
  if (!el) return;
  const ready = sheets.filter((s) => s.ready).length;
  setHTML(el, `
    <p class="footnote">${ready} of ${sheets.length} finished${
  ready === sheets.length ? '.' : ` — the rest show as "Not written yet" to reps.`}</p>
    ${sheets.map((s) => `
      <div class="card csedit" data-cs="${esc(s.therapy)}">
        <div class="csedit-head">
          <h4>${esc(s.label)}</h4>
          <span class="chip ${s.ready ? 'done' : 'warn'}">${s.ready ? 'Live'
    : `Missing ${esc(s.blanks.join(', ').toLowerCase())}`}</span>
        </div>
        ${CS_FIELDS.map(([k, label, hint]) => `
          <label class="f"><span class="eyebrow">${esc(label)}${
  CS_REQUIRED.has(k) ? ' <small>needed</small>' : ''}</span>
            ${k === 'notes' || k === 'what_we_need'
    ? `<textarea data-csf="${k}" placeholder="${esc(hint)}">${esc(s[k] || '')}</textarea>`
    : `<input data-csf="${k}" value="${esc(s[k] || '')}" placeholder="${esc(hint)}">`}
          </label>`).join('')}
        <div class="card-actions">
          <button class="btn blue sm rw" data-cssave="${esc(s.therapy)}">Save</button>
          <span class="csnote" data-csnote="${esc(s.therapy)}"></span>
        </div>
      </div>`).join('')}`);
  markReadOnly();
}

async function saveCheatSheet(therapy) {
  const card = document.querySelector(`[data-cs="${therapy}"]`);
  if (!card) return;
  const body = {};
  for (const f of card.querySelectorAll('[data-csf]')) body[f.dataset.csf] = f.value;
  const note = card.querySelector('[data-csnote]');
  const btn = card.querySelector('[data-cssave]');
  if (btn) btn.disabled = true;
  try {
    const r = await api.put(`/api/cheat-sheets/${encodeURIComponent(therapy)}`, body);
    const s = r.sheet;
    const chip = card.querySelector('.chip');
    if (chip) {
      chip.className = `chip ${s.ready ? 'done' : 'warn'}`;
      setText(chip, s.ready ? 'Live' : `Missing ${s.blanks.join(', ').toLowerCase()}`);
    }
    if (note) setText(note, s.ready ? 'Saved — reps see this now.'
      : 'Saved, but not shown to reps yet.');
  } catch (e) {
    if (note) setText(note, e.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-cssave]');
  if (b) saveCheatSheet(b.dataset.cssave).catch((err) => toast(err.message));
});

// ------------------------------------------- working out the stages ------
//
// The same job scripts/backfill-stages.js does, for somebody who does not
// use a terminal. Both call src/backfillstages.js, so the button and the
// script cannot do subtly different things.
//
// Two presses, deliberately. The first writes nothing: it shows the counts
// and says what they were worked out from, because "0 Qualified" reads as a
// bug until you know the four questions are a new field nobody has answered.

async function loadBackfill() {
  const st = document.getElementById('bfState');
  if (!st) return;
  try {
    const c = await api.get('/api/stages/summary');
    const set = c.stages.filter((s) => s.n > 0 && s.count > 0).length;
    setText(st, set
      ? `Stages are set. ${c.stages.map((s) => `${s.count} ${s.label.toLowerCase()}`).join(' · ')}`
      : `No stages worked out yet — every ${T.office} reads Unknown on the dashboard.`);
  } catch (e) {
    setText(st, 'Could not read the stages.');
  }
}

function bfTable(before, after) {
  const moved = (i) => after[i].count - before[i].count;
  // table.grid with .num columns, the same as every other table on this
  // screen, rather than a one-off that looks almost but not quite like them.
  return `<table class="grid" style="margin-top:var(--s3);max-width:30em">
    <tr><th>Stage</th><th class="num">Now</th>
        <th class="num">After</th><th class="num">Change</th></tr>
    ${before.map((b, i) => {
    const d = moved(i);
    return `<tr><td>${esc(b.label)}</td>
      <td class="num">${b.count}</td>
      <td class="num"><b>${after[i].count}</b></td>
      <td class="num">${d === 0 ? '—' : (d > 0 ? `+${d}` : d)}</td></tr>`;
  }).join('')}
  </table>`;
}

async function previewBackfill() {
  const box = document.getElementById('bfPreview');
  const btn = document.getElementById('btnBfPreview');
  const go = document.getElementById('btnBfApply');
  btn.disabled = true;
  setHTML(box, '<p class="sub">Working it out…</p>');
  try {
    const p = await api.get('/api/stages/backfill/preview');
    const w = p.worked_from;

    // Why two columns read zero. Said here rather than left to be
    // discovered, because it is the first thing anybody asks.
    const why = [];
    if (!w.practices_qualified) {
      why.push('<b>Qualified</b> is zero because the four questions are new and nobody '
        + 'has answered them yet. It fills in as reps and callers ask them.');
    }
    if (!w.visits_typed) {
      why.push('<b>Engaged</b> is zero because it needs a visit logged as a booked '
        + 'meeting or a lunch, and that question is new too. It fills in from the next '
        + 'visit onwards.');
    }

    setHTML(box, `
      ${bfTable(p.before, p.after)}
      <p class="footnote" style="margin-top:var(--s3)">
        Worked out from ${plural(w.visits, 'logged visit')}
        (${w.visits_with_a_name} with a name on them),
        ${countOf(w.practices_with_a_contact, 'office')} with a named contact,
        and ${countOf(w.referrals, 'referral')}.</p>
      ${why.map((t) => `<div class="note" style="margin-top:var(--s2)">${t}</div>`).join('')}
      ${p.examples.length ? `<details class="foldout" style="margin-top:var(--s3)">
        <summary>${countOf(p.moving, 'office')} would move — see which</summary>
        <div class="alist och">${p.examples.map((x) => `<div class="arow">
          <span class="nm">${esc(x.name)}<small>${esc(x.city || '')}</small></span>
          <span class="tel">${esc(x.from)} → <b>${esc(x.to)}</b></span></div>`).join('')}
          ${p.moving > p.examples.length
    ? `<p class="footnote">and ${p.moving - p.examples.length} more</p>` : ''}
        </div></details>` : ''}`);

    setText(document.getElementById('bfNote'), p.moving
      ? 'Nothing has changed yet. Pressing "Set the stages" writes these figures, '
        + `and records one history line against each ${T.office} saying it came from `
        + 'existing data. It can be run again later without doing any harm.'
      : `Nothing would move — every ${T.office} is already at the stage its history `
        + 'supports.');
    go.hidden = !p.moving;
  } catch (e) {
    setHTML(box, `<div class="err">${esc(e.message)}</div>`);
  }
  btn.disabled = false;
}

async function applyBackfill() {
  const go = document.getElementById('btnBfApply');
  const box = document.getElementById('bfPreview');
  go.disabled = true;
  try {
    const r = await api.post('/api/stages/backfill', {});
    toast(`${countOf(r.moved, 'office')} moved`);
    setHTML(box, `<p class="sub" style="margin-top:var(--s3)">Done. ${
      r.counts.map((c) => `${c.count} ${esc(c.label.toLowerCase())}`).join(' · ')}${
      r.held ? ` · ${plural(r.held, `parked ${T.office}`)} counted separately` : ''}</p>`);
    setText(document.getElementById('bfNote'),
      'The dashboard will show these on its next load.');
    go.hidden = true;
    await loadBackfill();
  } catch (e) {
    setHTML(box, `<div class="err">${esc(e.message)}</div>`);
    go.disabled = false;
  }
}

// Delegated, like the other Data-tab buttons: the card is drawn after the
// pane opens, so a direct handler at load time would have nothing to bind to.
document.addEventListener('click', (e) => {
  if (e.target.closest('#btnBfPreview')) previewBackfill();
  if (e.target.closest('#btnBfApply')) applyBackfill();
});
