// The points add-on's screens.
//
// This file is only served when the feature is switched on, so everything in
// it can assume it is wanted. It registers into the empty slots core pages
// declare (RB.ext in common.js) and otherwise keeps to itself: no core page
// names it, no core script imports it, and deleting it leaves four slots
// rendering nothing, which is their resting state anyway.
//
// It leans on what common.js already provides — api, esc, toast, can, ME,
// plural, fmtDate — the same way every other page script does.

(() => {
  const RB = window.RB || {};
  if (!RB.ext) return;              // core is older than this add-on; do nothing

  const pct = (n) => (n == null ? '—' : `${Math.round(n * 100)}%`);
  const signed = (n) => (n > 0 ? `+${n}` : String(n));

  // ------------------------------------------------- the rep's own card ---
  //
  // Lives at the top of the route screen, above the day. Deliberately small:
  // a rep opens that page to find out where they are going, and a scoreboard
  // that pushes the first stop below the fold is a scoreboard nobody thanks
  // you for.

  RB.ext.register('route.header', () => '<div id="ptsCard" class="ptscard" hidden></div>');

  // ------------------------------------------------- the caller's strip ---
  //
  // The same idea as the rep's card, made of the things a caller's week is
  // actually made of. A gate about planned stops means nothing to somebody
  // who never leaves the building, and a card that showed one would teach a
  // caller that this feature is not about them.
  //
  // Accuracy is the one worth having. The rep answers "was the caller's info
  // right" on every debrief, and this is the only place that answer goes —
  // without it, the question is one more box on a form whose point nobody
  // can see.

  RB.ext.register('calls.header', () => '<div id="ptsCall" class="ptscard" hidden></div>');

  async function paintCallStrip() {
    const el = document.getElementById('ptsCall');
    if (!el) return;
    let d;
    try { d = await api.get('/api/points/me'); } catch (e) { return; }
    const c = d.caller;
    if (!c) return;          // not somebody who makes calls
    const move = d.week - d.last_week;
    const toNext = d.next_level ? d.next_level.min_points - d.total : null;
    const span = d.next_level && d.level
      ? Math.max(1, d.next_level.min_points - d.level.min_points) : 1;
    const along = d.next_level && d.level
      ? Math.min(1, Math.max(0, (d.total - d.level.min_points) / span)) : 1;

    el.innerHTML = `
      <div class="ptsrow">
        <div class="ptsbig"><b>${d.week}</b><span>points this week</span></div>
        <div class="ptsmove ${move >= 0 ? 'up' : 'down'}">
          ${move === 0 ? 'same as last week' : `${signed(move)} on last week`}</div>
      </div>
      ${d.level ? `
      <div class="ptslevel">
        <div class="ptsbar"><i style="width:${Math.round(along * 100)}%"></i></div>
        <small>${esc(d.level.name)}${d.next_level
    ? ` · ${plural(toNext, 'point')} to ${esc(d.next_level.name)}` : ''}</small>
      </div>` : ''}
      <div class="ptschips">
        ${c.judged
    // "90%" on its own invites an argument about the tenth one. The two
    // numbers it came from do not, and a caller can go and look at them.
    ? `<span class="chip ${c.wrong ? 'warn' : 'done'}">${c.held_up} of ${
      c.judged} held up</span>`
    : '<span class="chip">nothing checked yet</span>'}
        ${c.waiting ? `<span class="chip">${countOf(c.waiting, 'office')} waiting
          on a visit</span>` : ''}
        ${c.callbacks_kept
    ? `<span class="chip done">${plural(c.callbacks_kept, 'call back')} kept
        in a row</span>` : ''}
        ${d.gate.planned === 0 ? ''
    : `<span class="chip ${d.gate.qualifies ? 'done' : 'warn'}">${
      pct(d.gate.rate)} of your planned stops · ${pct(d.gate.needed)} needed</span>`}
      </div>`;
    el.hidden = false;
  }

  // ------------------------------------------- what this visit will earn ---
  //
  // The Save button on the debrief, saying what pressing it is worth before
  // it is pressed. The number comes from the server, which runs the rules the
  // ledger runs — the geofence from settings, the values from the rules
  // editor, the daily caps already used and the once-per-practice window all
  // taken into account. Nothing about scoring is worked out here.
  //
  // One request per debrief, not one per tap: it prices all four answers at
  // once and this switches between them locally, because a rep tapping
  // "Prescriber" in a car park should see the button change immediately and
  // not after a round trip over a phone connection.

  const seen = new Map();          // visit id → the server's answer

  async function previewFor(visitId) {
    if (seen.has(visitId)) return seen.get(visitId);
    const d = await api.get(`/api/points/preview/visit/${visitId}`);
    seen.set(visitId, d);
    return d;
  }

  RB.ext.register('debrief.points', async (ctx) => {
    const btn = ctx.button;
    const line = ctx.line;
    if (!btn || !ctx.visit_id) return;

    let d;
    // A failure here is a missing line on a form, not a blocked save. The
    // rep is standing outside a practice; the debrief matters and the
    // scoreboard does not.
    try { d = await previewFor(ctx.visit_id); } catch (e) { return; }

    const pick = ctx.met_who ? d.by_met_who[ctx.met_who] : null;
    const total = pick ? pick.total : 0;
    btn.textContent = `Save${total ? ` · +${total} pts` : ''} · next stop`;

    if (!line) return;
    if (!d.verified) {
      line.textContent = `This visit earns nothing — ${(d.why || []).join(', ')}.`;
      line.hidden = false;
      return;
    }
    const bits = pick ? pick.bits : [];
    const held = pick ? (pick.skipped || []) : [];
    line.innerHTML = [
      bits.map((b) => `${esc(b.label)} +${b.points}`).join(' · '),
      held.map((s) => `<span class="ptsheld">${esc(s)}</span>`).join(' · '),
    ].filter(Boolean).join(' · ');
    line.hidden = !line.innerHTML;
  });

  async function paintCard() {
    const el = document.getElementById('ptsCard');
    if (!el) return;
    let d;
    try { d = await api.get('/api/points/me'); } catch (e) { return; }
    const move = d.week - d.last_week;
    const toNext = d.next_level ? d.next_level.min_points - d.total : null;
    const span = d.next_level && d.level
      ? Math.max(1, d.next_level.min_points - d.level.min_points) : 1;
    const along = d.next_level && d.level
      ? Math.min(1, Math.max(0, (d.total - d.level.min_points) / span)) : 1;

    el.innerHTML = `
      <div class="ptsrow">
        <div class="ptsbig"><b>${d.week}</b><span>points this week</span></div>
        <div class="ptsmove ${move >= 0 ? 'up' : 'down'}">
          ${move === 0 ? 'same as last week' : `${signed(move)} on last week`}</div>
      </div>
      ${d.level ? `
      <div class="ptslevel">
        <div class="ptsbar"><i style="width:${Math.round(along * 100)}%"></i></div>
        <small>${esc(d.level.name)}${d.next_level
    ? ` · ${plural(toNext, 'point')} to ${esc(d.next_level.name)}` : ''}</small>
      </div>` : ''}
      <div class="ptschips">
        ${d.streaks.adherence_days
    ? `<span class="chip done">${plural(d.streaks.adherence_days, 'day')} full route</span>` : ''}
        ${d.streaks.referral_weeks
    ? `<span class="chip done">${plural(d.streaks.referral_weeks, 'week')} with ${T.a_referral}</span>` : ''}
        ${d.gate.planned === 0 ? ''
    // "364% of 80% needed" is two percentages in a row that mean different
    // things, and reads as nonsense. One number, then what it has to beat.
    : `<span class="chip ${d.gate.qualifies ? 'done' : 'warn'}">${
      pct(d.gate.rate)} of your planned stops · ${pct(d.gate.needed)} needed</span>`}
      </div>
      <!-- The whole week is one tap away rather than another screen. A rep
           looking at "70 points" wants to know which stop was worth what,
           and most of all why a stop they remember doing is not in the
           list — which is the unverified ones, shown at zero below. -->
      <button class="ptsmore" id="ptsOpen" aria-expanded="false">This week, line by line</button>
      <div class="ptsweek" id="ptsWeek" hidden></div>`;
    el.hidden = false;
    const open = document.getElementById('ptsOpen');
    if (open) open.onclick = () => toggleWeek(d);
  }

  // The week, expanded. Earned lines and unearned visits in one list, so a
  // thin week reads as three four-minute stops rather than as nothing
  // happening.
  let WEEK_LOADED = false;
  async function toggleWeek(d) {
    const box = document.getElementById('ptsWeek');
    const btn = document.getElementById('ptsOpen');
    if (!box || !btn) return;
    const showing = !box.hidden;
    box.hidden = showing;
    btn.setAttribute('aria-expanded', String(!showing));
    setText(btn, showing ? 'This week, line by line' : 'Hide the week');
    if (showing || WEEK_LOADED) return;

    let w;
    try { w = await api.get('/api/points/me/week'); } catch (e) { return; }
    WEEK_LOADED = true;

    const gate = d.gate || {};
    box.innerHTML = `
      ${gate.planned ? `<div class="ptsgate ${gate.qualifies ? 'ok' : ''}">
        <div class="ptsgate-head"><span class="eyebrow">Bonus gate this month</span>
          <b>${pct(gate.rate)}</b></div>
        <div class="ptsbar"><i style="width:${Math.min(100,
    Math.round((gate.rate || 0) * 100))}%"></i></div>
        <small>${pct(gate.needed)} of your planned stops needed to qualify${
  gate.qualifies ? ' — you are over it' : ''}</small>
      </div>` : ''}

      <div class="ptsstreaks">
        <div class="qrow"><span class="nm">Days with the full route done</span>
          <span class="tel"><b>${d.streaks.adherence_days}</b></span></div>
        <div class="qrow"><span class="nm">Weeks with ${T.a_referral}</span>
          <span class="tel"><b>${d.streaks.referral_weeks}</b></span></div>
      </div>

      <div class="eyebrow ptswk-head">This week</div>
      ${w.lines.length ? `<ul class="ptslines">${w.lines.map((l) => `
        <li class="${l.points ? '' : 'nil'}">
          <span class="ptsline-what">${l.site_name
    ? `<b>${esc(l.site_name)}</b> · ` : ''}${esc(l.label)}${
  l.why ? `<small>${esc(l.why)}</small>` : ''}</span>
          <span class="ptsline-n">${l.points ? signed(l.points) : '0'}</span>
        </li>`).join('')}</ul>`
    : '<p class="sub">Nothing yet this week.</p>'}`;
  }

  // ------------------------------------------ credit, on the intake form --
  //
  // Core's block above says what came before this referral, as a sequence.
  // This says who it will credit, which is a different claim and rests on
  // a different basis — see REMOVAL.md. Separate blocks on purpose: with
  // this feature off, intake still gets the sequence and nothing claims
  // anybody won anything.

  RB.ext.register('intake.credit', () => '<div id="ptsCredit" class="ptscredit"></div>');

  RB.ext.register('intake.credit.paint', async (ctx) => {
    const el = document.getElementById('ptsCredit');
    if (!el || !ctx.site_id) return;
    let d;
    try {
      d = await api.get(`/api/points/preview/referral?site_id=${ctx.site_id}&date=${
        encodeURIComponent(ctx.date || '')}`);
    } catch (e) { return; }

    const box = document.getElementById('ext-intake-credit');
    if (d.credits) {
      el.innerHTML = `<span class="eyebrow">Who it credits</span>
        <p class="cs-row"><b>${esc(d.credits.name || 'somebody')}</b>${
  d.credits.days_after != null
    ? ` · visited ${d.credits.days_after === 0 ? 'the same day'
      : plural(d.credits.days_after, 'day') + ' before'}` : ''}${
  d.credits.points ? ` · ${esc(d.credits.label)} +${d.credits.points}` : ''}</p>`;
    } else {
      el.innerHTML = `<span class="eyebrow">Who it credits</span>
        <p class="sub">Nobody — ${esc(d.why || 'nothing qualifying before it')}.</p>`;
    }
    if (box) box.hidden = false;
  });

  // ----------------------------------------------------- the Points tab ---

  RB.ext.register('manage.tabs', () => '<button data-view="points" data-pts="1">Points</button>');

  let TAB_READY = false;

  /**
   * Lift what a slot rendered out of its wrapper and into the wrapper's
   * parent.
   *
   * Both the tab bar and the map's mode row style their buttons with a
   * direct-child selector — `main nav.tabs > button`. A button sitting
   * inside the slot's wrapper is not a direct child, so it misses every one
   * of those rules and comes out as a bare browser button next to a row of
   * pills. display:contents does not help: it changes how the box lays out,
   * not what the selector matches.
   *
   * So the add-on puts its own button where it has to be. The slot stays
   * generic — core renders a string into an element and knows nothing more.
   */
  function unwrap(id) {
    const box = document.getElementById(id);
    if (!box || !box.firstElementChild) return null;
    const first = box.firstElementChild;
    while (box.firstChild) box.parentNode.insertBefore(box.firstChild, box);
    box.hidden = true;
    return first;
  }

  function makeTab() {
    if (TAB_READY) return;
    const nav = document.querySelector('nav.tabs');
    const btn = unwrap('ext-manage-tabs') || (nav && nav.querySelector('button[data-pts]'));
    const main = document.querySelector('main');
    if (!btn || !main) return;
    TAB_READY = true;

    const view = document.createElement('section');
    view.className = 'view';
    view.id = 'v-points';
    view.innerHTML = `
      <div class="row-between">
        <div><h2 class="sec">Points</h2></div>
        <div style="display:flex;gap:8px">
          <button class="btn ghost sm" id="ptsCsv">Export CSV</button>
          ${can('settings:write') ? '<button class="btn ghost sm" id="ptsRules">Rules</button>' : ''}
        </div>
      </div>
      <div id="ptsBody"><p class="sub">Loading…</p></div>`;
    main.appendChild(view);

    // Wired here rather than by core, because core bound its tab handlers
    // before this script was parsed. Three lines of duplication beats a core
    // file that knows this tab can exist.
    btn.onclick = () => {
      document.querySelectorAll('nav.tabs button[data-view]').forEach(
        (b) => b.setAttribute('aria-current', String(b === btn)));
      document.querySelectorAll('.view').forEach(
        (v) => v.classList.toggle('on', v.id === 'v-points'));
      loadStandings().catch((e) => toast(e.message));
    };
  }

  async function loadStandings() {
    const body = document.getElementById('ptsBody');
    if (!body) return;
    const d = await api.get('/api/points/standings');
    if (!d.people.length) {
      body.innerHTML = '<div class="empty"><p>Nobody has earned anything yet.</p></div>';
      return;
    }
    body.innerHTML = `
      <table class="grid ptstable">
        <thead><tr><th>Person</th><th>Week</th><th>Month</th><th>Quarter</th>
          <th>${T.Referrals}</th><th>Gate</th><th></th></tr></thead>
        <tbody>${d.people.map((p) => `
          <tr><td><strong>${esc(p.name)}</strong><small>${esc(p.role)}</small></td>
            <td>${p.week}</td><td>${p.month}</td><td>${p.quarter}</td>
            <td>${p.referrals}</td>
            <td>${p.gate.planned === 0
    // Nobody planned them any stops, so there is nothing to be a share of.
    // An amber chip here would read as a fail, and a caller who never has
    // planned stops would fail every month for doing their job.
    ? '<span class="chip">n/a</span><small>no stops planned</small>'
    : `<span class="chip ${p.gate.qualifies ? 'done' : 'warn'}">${pct(p.gate.rate)}</span>
       <small>${p.gate.verified} of ${p.gate.planned}</small>`}</td>
            <td><button class="btn ghost sm" data-person="${p.user_id}">Ledger</button></td>
          </tr>`).join('')}</tbody>
      </table>
      <p class="footnote">The gate is verified visits against stops planned this
        month. ${pct(d.gate_rate)} qualifies.</p>`;
    body.querySelectorAll('button[data-person]').forEach((b) => {
      b.onclick = () => openLedger(Number(b.dataset.person)).catch((e) => toast(e.message));
    });
  }

  async function openLedger(id, days = 30) {
    const body = document.getElementById('ptsBody');
    const d = await api.get(`/api/points/person/${id}?days=${days}`);

    // A ledger is a hundred and fifty near-identical lines unless you give
    // it some shape. Three things do that: a window, so you are not handed
    // everything since the beginning; a count per rule, which is the
    // question somebody actually has ("where did it come from"); and days
    // as headings, because that is how the person earning them remembers
    // the work.
    const byRule = {};
    for (const l of d.ledger) {
      const k = l.label || l.rule_key;
      byRule[k] = byRule[k] || { n: 0, points: 0 };
      byRule[k].n += 1;
      byRule[k].points += l.points;
    }
    const summary = Object.entries(byRule)
      .sort((a, b2) => b2[1].points - a[1].points)
      .map(([k, v]) => `<span class="chip">${esc(k)} ×${v.n}
        <b>${signed(v.points)}</b></span>`).join('');

    const days_ = {};
    for (const l of d.ledger) (days_[l.occurred_on] = days_[l.occurred_on] || []).push(l);

    const windowed = d.ledger.reduce((t, l) => t + l.points, 0);

    body.innerHTML = `
      <button class="btn ghost sm" id="ptsBack">← Everyone</button>
      <div class="row-between" style="margin-top:14px">
        <div><h3 class="subsec" style="margin:0">${esc(d.person.name)}</h3>
          <p class="sub" style="margin:0">${d.total} points all told${
  d.level ? ` · ${esc(d.level.name)}` : ''}</p></div>
        <div style="display:flex;gap:8px;align-items:center">
          <select id="ptsWindow" aria-label="Over what period">
            <option value="7"${days === 7 ? ' selected' : ''}>Last 7 days</option>
            <option value="30"${days === 30 ? ' selected' : ''}>Last 30 days</option>
            <option value="90"${days === 90 ? ' selected' : ''}>Last 90 days</option>
            <option value="3650"${days === 3650 ? ' selected' : ''}>Everything</option>
          </select>
          ${can('settings:write')
    ? '<button class="btn ghost sm" id="ptsAdjust">Adjust</button>' : ''}
        </div>
      </div>
      ${d.ledger.length ? `
        <div class="ptschips" style="margin:12px 0">${summary}</div>
        <p class="sub" style="margin:0 0 10px">${signed(windowed)} in this window,
          over ${plural(Object.keys(days_).length, 'day')}.</p>
        ${Object.entries(days_).map(([day, rows]) => `
          <h4 class="ptsday">${esc(fmtDate(day))}
            <span>${signed(rows.reduce((t, l) => t + l.points, 0))}</span></h4>
          <div class="alist och">${rows.map((l) => `
            <div class="arow"><span class="nm">
              <strong>${esc(l.label || l.rule_key)}</strong>
              ${l.note || l.adjusted_by ? `<small>${esc(l.note || '')}${
  l.adjusted_by ? ` · by ${esc(l.adjusted_by)}` : ''}</small>` : ''}</span>
              <span class="tel"><span class="on">${signed(l.points)}</span></span></div>`).join('')}
          </div>`).join('')}`
    : '<div class="empty"><p>Nothing in this window.</p></div>'}`;
    document.getElementById('ptsBack').onclick = () => loadStandings().catch(() => {});
    const win = document.getElementById('ptsWindow');
    if (win) win.onchange = () => openLedger(id, Number(win.value)).catch((e) => toast(e.message));
    const adj = document.getElementById('ptsAdjust');
    if (adj) adj.onclick = () => adjust(id).catch((e) => toast(e.message));
  }

  async function adjust(id) {
    // eslint-disable-next-line no-alert
    const n = prompt('How many points? A negative number takes them away.');
    if (n === null) return;
    // eslint-disable-next-line no-alert
    const why = prompt('Why? This is written into the ledger and cannot be edited later.');
    if (why === null) return;
    await api.post('/api/points/adjust', { user_id: id, points: Number(n), note: why });
    toast('Adjusted.');
    await openLedger(id);
  }

  async function openRules() {
    const body = document.getElementById('ptsBody');
    const d = await api.get('/api/points/rules');
    body.innerHTML = `
      <button class="btn ghost sm" id="ptsBack">← Everyone</button>
      <h3 class="subsec" style="margin-top:14px">Rules</h3>
      <div class="alist och">${d.rules.map((r) => `
        <div class="arow"><span class="nm">
          <strong>${esc(r.label || r.rule_key)}</strong>
          <small>${esc(r.note || '')}${r.daily_cap ? ` · at most ${r.daily_cap} a day` : ''}</small>
        </span>
        <span class="tel">
          <input type="number" value="${r.points}" data-rule="${esc(r.rule_key)}"
                 style="width:5.5em" aria-label="Points for ${esc(r.label || r.rule_key)}">
          <label class="chip"><input type="checkbox" data-on="${esc(r.rule_key)}"
            ${r.active ? 'checked' : ''}> on</label>
        </span></div>`).join('')}</div>
      <p class="footnote">A change applies from now on. Points already awarded are
        never restated — somebody may have been paid on last month's figure.</p>`;
    document.getElementById('ptsBack').onclick = () => loadStandings().catch(() => {});
    body.querySelectorAll('input[data-rule]').forEach((i) => {
      i.onchange = async () => {
        try {
          await api.patch(`/api/points/rules/${i.dataset.rule}`, { points: Number(i.value) });
          toast('Saved. Applies from now on.');
        } catch (e) { toast(e.message); }
      };
    });
    body.querySelectorAll('input[data-on]').forEach((i) => {
      i.onchange = async () => {
        try {
          await api.patch(`/api/points/rules/${i.dataset.on}`, { active: i.checked });
          toast(i.checked ? 'Switched on.' : 'Switched off.');
        } catch (e) { toast(e.message); }
      };
    });
  }

  async function exportCsv() {
    const d = await api.get('/api/points/standings');
    const head = ['Person', 'Role', 'Week', 'Month', 'Quarter', `${T.Referrals}`,
      'Verified visits', 'Stops planned', 'Gate'];
    const rows = d.people.map((p) => [p.name, p.role, p.week, p.month, p.quarter,
      p.referrals, p.gate.verified, p.gate.planned,
      p.gate.rate == null ? '' : Math.round(p.gate.rate * 100)]);
    const csv = [head, ...rows]
      .map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = `points-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  // -------------------------------------------------- the territory layer ---
  //
  // Colour every practice by how far along it is. Derived on read from core
  // data, nothing stored, so it cannot be stale and it takes nothing with it
  // when this feature goes.

  // Named for what it draws, not for what it is near.
  //
  // This was labelled "Territory", which is the one thing on that map it is
  // not: the territory is the circles underneath — the groups of practices a
  // day gets built from, each drawn at its own spread. This is a dot per
  // practice coloured by how far along that practice is, and turning it on
  // covers the circles up. Somebody pressing a button marked Territory was
  // reasonably expecting the circles and got the opposite.
  RB.ext.register('map.layers', () => `
    <button id="ptsLayer" aria-pressed="false"
      title="Colour every ${T.office} by how far along it is">How far along</button>`);

  const STATE = {
    cold: { colour: '#8A8F98', label: 'Cold — nobody has been in 60 days' },
    warm: { colour: '#B4530A', label: 'Visited, no decision-maker yet' },
    engaged: { colour: '#1F4FD8', label: `Decision-maker known, no ${T.referral} in 90 days` },
    referring: { colour: '#0F7B3D', label: 'Referred in the last 90 days' },
  };

  let layer = null;

  async function toggleTerritory() {
    // manage.js declares MAP with a top-level `let`, which puts it in the
    // global lexical scope but NOT on window — so window.MAP is undefined
    // and reading the bare name is the only thing that works. typeof first,
    // because a bare undeclared name throws rather than coming back
    // undefined.
    // eslint-disable-next-line no-undef
    const map = typeof MAP === 'undefined' ? null : MAP;
    if (!map || !window.L) { toast('The map is still loading.'); return; }
    const btn = document.getElementById('ptsLayer');
    // aria-pressed, not aria-current: the two buttons beside this one are
    // exclusive modes, and this is an overlay you turn on over whichever
    // mode you are in. Same row, different kind of control, and a screen
    // reader should not be told they are the same.
    if (layer) {
      map.removeLayer(layer); layer = null; paintLegend(false);
      if (btn) btn.setAttribute('aria-pressed', 'false');
      return;
    }
    const d = await api.get('/api/points/territory');
    // Smaller than a pin and not quite opaque, so the group circles under it
    // still read. At six pixels and three-quarters opacity this was two
    // hundred and forty solid dots laid over forty-four circles, and the
    // circles simply disappeared — which is how the overlay came to look
    // like the whole map.
    layer = window.L.layerGroup(d.sites.map((s) => window.L.circleMarker([s.lat, s.lng], {
      radius: 4.5,
      color: STATE[s.state].colour,
      fillColor: STATE[s.state].colour,
      fillOpacity: 0.65,
      weight: 0,
    }).bindTooltip(`${s.name} — ${STATE[s.state].label}`))).addTo(map);
    paintLegend(true);
    if (btn) btn.setAttribute('aria-pressed', 'true');
  }

  function paintLegend(on) {
    let box = document.getElementById('ptsLegend');
    if (!on) { if (box) box.remove(); return; }
    if (box) return;
    box = document.createElement('div');
    box.id = 'ptsLegend';
    box.className = 'ptslegend';
    box.innerHTML = Object.entries(STATE).map(([k, v]) => `
      <span><i style="background:${v.colour}"></i>${esc(k)}</span>`).join('');
    const wrap = document.querySelector('.mapwrap') || document.body;
    wrap.appendChild(box);
  }

  // ------------------------------------------- points inside the review ----
  //
  // A manager assessing somebody for a bonus wants effort, follow-through
  // and points on one screen, not three. The Review tab owns the person and
  // the period; this fills a slot it leaves, with the same person over the
  // same period, and disappears with the rest of the add-on.

  RB.ext.register('review.person', () => '<div class="ptsreview" id="ptsReview"></div>');

  async function paintReviewPoints(ctx) {
    const box = document.getElementById('ptsReview');
    if (!box || !ctx || !ctx.user_id) return;
    // The review's "everything" is a very large number of days; the points
    // endpoint has its own ceiling, so the two are reconciled here rather
    // than by either side guessing what the other means.
    const win = String(ctx.days) === 'all' ? 3650
      : Math.min(3650, Math.max(1, Number(ctx.days) || 90));
    let d;
    try { d = await api.get(`/api/points/person/${ctx.user_id}?days=${win}`); }
    catch (e) { box.innerHTML = ''; return; }

    const earned = (d.ledger || []).reduce((t, l) => t + l.points, 0);
    const byRule = {};
    for (const l of d.ledger || []) {
      const k = l.label || l.rule_key;
      byRule[k] = (byRule[k] || 0) + l.points;
    }
    const chips = Object.entries(byRule)
      .sort((a, b2) => b2[1] - a[1]).slice(0, 8)
      .map(([k, v]) => `<span class="chip">${esc(k)} <b>${signed(v)}</b></span>`).join(' ');

    box.innerHTML = `
      <h3 class="subsec">Points</h3>
      <div class="alist och">
        <div class="arow"><span class="nm"><strong>In this period</strong>
          <small>${plural((d.ledger || []).length, 'entry', 'entries')}</small></span>
          <span class="tel"><span class="on">${earned}</span></span></div>
        <div class="arow"><span class="nm"><strong>All told</strong>
          <small>${d.level ? esc(d.level.name) : 'no level yet'}</small></span>
          <span class="tel"><span class="on">${d.total}</span></span></div>
        ${d.gate && d.gate.why ? `<div class="arow"><span class="nm">
          <strong>Gate</strong><small>${esc(d.gate.why)}</small></span>
          <span class="tel"><span class="chip ${d.gate.open ? 'done' : 'warn'}">${
  d.gate.open ? 'open' : 'held'}</span></span></div>` : ''}
      </div>
      ${chips ? `<p class="asks" style="margin-top:var(--s3)">${chips}</p>` : ''}`;
  }

  // The review screen re-renders its slot on every person or period change,
  // so the fill is driven by the slot appearing rather than by a one-off.
  RB.ext.register('review.person.paint', paintReviewPoints);

  // ------------------------------------------------ the dashboard section ---

  RB.ext.register('dashboard.sections', () => `
    <details class="ptsteam" id="ptsTeam">
      <summary>Points this month</summary>
      <div id="ptsTeamBody"><p class="sub">Loading…</p></div>
    </details>`);

  async function paintTeam() {
    const box = document.getElementById('ptsTeamBody');
    if (!box) return;
    const d = await api.get('/api/points/team');
    const along = d.target ? Math.min(1, d.referrals / d.target) : 0;
    box.innerHTML = `
      <div class="ptsrow">
        <div class="ptsbig"><b>${d.referrals}</b><span>${T.referrals} this month</span></div>
        <div class="ptsbig"><b>${d.points}</b><span>points, everybody</span></div>
      </div>
      <div class="ptsbar"><i style="width:${Math.round(along * 100)}%"></i></div>
      <small class="sub">${d.referrals} of a target of ${d.target}.
        ${d.credited} credited to somebody who had visited.</small>`;
  }

  // ------------------------------------------------------------- start up ---
  //
  // Each page gets only the piece that belongs to it. Which page this is gets
  // worked out from what the slots actually put on it, rather than from the
  // URL — a page that did not declare a slot gets nothing, which is how a
  // page that has never heard of this feature stays unaffected.

  function start() {
    if (document.getElementById('ptsCard')) paintCard().catch(() => {});
    if (document.getElementById('ptsCall')) paintCallStrip().catch(() => {});

    if (document.querySelector('nav.tabs button[data-pts]')) {
      makeTab();
      const csv = document.getElementById('ptsCsv');
      if (csv) csv.onclick = () => exportCsv().catch((e) => toast(e.message));
      const rules = document.getElementById('ptsRules');
      if (rules) rules.onclick = () => openRules().catch((e) => toast(e.message));
    }

    const lay = unwrap('ext-map-layers') || document.getElementById('ptsLayer');
    if (lay) lay.onclick = () => toggleTerritory().catch((e) => toast(e.message));

    const team = document.getElementById('ptsTeam');
    if (team) {
      // Collapsed until somebody asks for it, and only fetched then: the
      // dashboard is the busiest page in the app and this is an extra.
      team.addEventListener('toggle', () => {
        if (team.open) paintTeam().catch(() => {});
      }, { once: true });
    }
  }

  // The slots are filled by each page's own script at its own pace, so wait
  // for the elements rather than for the document. Gives up after a few
  // seconds instead of polling for ever on a page that has no slots.
  let tries = 0;
  const here = () => document.getElementById('ptsCard')
    || document.getElementById('ptsCall')
    || document.querySelector('nav.tabs button[data-pts]')
    || document.getElementById('ptsLayer')
    || document.getElementById('ptsTeam');
  if (here()) start();
  const wait = setInterval(() => {
    tries += 1;
    if (here() || tries > 60) { clearInterval(wait); if (here()) start(); }
  }, 100);
})();
