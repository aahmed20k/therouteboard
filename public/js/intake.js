// What preceded a referral, in a few words. This is the column that closes
// the loop: without it the app knows a referral happened and nothing about
// whether any of the driving and phoning had anything to do with it.
//
// Worded as a sequence, never as credit. "Followed Sam's visit, 9 days" is
// what the data says. "Sam won this referral" is not, and the difference
// matters more here than it would in most apps — see src/attribution.js.
function followed(r) {
  if (!r.attributed_checked_at) return '<span class="sub">—</span>';
  if (!r.attributed_kind) {
    return '<span class="chip">nothing before it</span>';
  }
  const what = r.attributed_kind === 'visit' ? 'visit' : 'call';
  const when = r.days_after === 0 ? 'same day'
    : r.days_after === 1 ? 'next day'
      : `${plural(r.days_after, 'day')} later`;
  // One line, not a chip with a caption under it: inside a card on a phone
  // the caption wrapped to two lines of its own and made every row taller.
  return `<span class="chip ${r.days_after <= 14 ? 'open' : ''}">after a ${what}</span>
    <small class="aft">${esc(r.attributed_name || 'someone')} · ${when}</small>`;
}

// The moves a referral may make, fetched once. Kept on the server so there is
// one copy of the rules; see GET /api/referrals/statuses.
let MOVES = null;
async function moves() {
  if (!MOVES) MOVES = await api.get('/api/referrals/statuses');
  return MOVES;
}

const STATUS_TONE = {
  started: 'done', accepted: 'a', received: '',
  missing_info: 'warn', declined: 'over', lost: 'over',
};

// The monthly target from the spec. Not a setting yet; when it becomes one
// this is the single place that has to change.
const TARGET_LOW = 10, TARGET_HIGH = 12;

let ROWS = [];              // every referral, newest first
let SHOWN = 25;             // rows on screen before "show more"
let NEEDS = [];             // the subset somebody has to act on today

const asDay = (v) => (v ? String(v).slice(0, 10) : null);
const daysBetween = (a, b) => Math.round((Date.parse(`${a}T12:00:00Z`)
  - Date.parse(`${b}T12:00:00Z`)) / 86400000);

async function load() {
  const rows = await api.get('/api/referrals');
  ROWS = rows;
  await moves().catch(() => {});
  loadLoop().catch(() => {});
  await buildNeeds(rows).catch(() => { NEEDS = fromReferrals(rows); });
  renderNeeds();
  renderStats(rows);
  fillStatusFilter();
  renderList();
}

// --------------------------------------------------------------- needs you ---
//
// Three things, and they are the whole reason somebody opens this screen:
//
//   a chase-by date that has arrived or gone past
//   a referral that has sat in "received" for ten days without moving
//   a practice a rep was told has a patient for us, where nothing has arrived
//
// The first two are in the referral list already. The third is a mark the rep's
// debrief puts on the practice (expects_referral_at), and it is the most
// valuable row here: somebody said out loud they had someone to send, and
// nothing in the app noticed when it never turned up.
const RECEIVED_STALE = 10;        // the spec's ten days
const CHASE_SOON = 2;             // "near its chase-by date"

function fromReferrals(rows) {
  const today = todayBiz();
  const out = [];
  for (const r of rows) {
    if (r.status === 'missing_info' && r.chase_by) {
      const over = daysBetween(today, asDay(r.chase_by));
      if (over >= -CHASE_SOON) {
        out.push({
          sort: 100 - over,
          tone: over > 0 ? 'over' : 'warn',
          what: over > 0 ? `Chase ${plural(over, 'day')} overdue`
            : over === 0 ? 'Chase it today' : `Chase in ${plural(-over, 'day')}`,
          who: r.site_name || `${T.a_office} we do not have`,
          why: r.status_reason || 'waiting on missing information',
          act: `<button class="btn ghost sm" data-move="${r.id}" data-from="${esc(r.status)}">Move it on</button>`,
        });
      }
    }
    if (r.status === 'received') {
      const since = asDay(r.status_changed_at || r.created_at || r.received_date);
      const age = since ? daysBetween(today, since) : 0;
      if (age >= RECEIVED_STALE) {
        out.push({
          sort: 200 - age,
          tone: 'warn',
          what: `Sat in received for ${plural(age, 'day')}`,
          who: r.site_name || `${T.a_office} we do not have`,
          why: r.therapy ? `${spellTherapy(r.therapy)} · nothing has moved it on`
            : 'nothing has moved it on',
          act: `<button class="btn ghost sm" data-move="${r.id}" data-from="${esc(r.status)}">Move it on</button>`,
        });
      }
    }
  }
  return out;
}

// Practices a rep was told have a patient for us. Read off the practices the
// app already marks as leads — no new endpoint, no new column — and crossed
// against the referrals already logged, so one that has arrived stops showing.
async function buildNeeds(rows) {
  NEEDS = fromReferrals(rows);
  const r = await api.get('/api/sites?call_state=lead&limit=all');
  const sites = Array.isArray(r) ? r : (r.items || []);
  const today = todayBiz();
  for (const s of sites) {
    const since = asDay(s.expects_referral_at);
    if (!since) continue;
    // Did one turn up after they said so?
    const came = rows.some((x) => x.site_id === s.id && asDay(x.received_date) >= since);
    if (came) continue;
    const age = daysBetween(today, since);
    NEEDS.push({
      sort: 300 - age,
      tone: age >= 14 ? 'over' : 'warn',
      what: `Promised ${T.a_referral} ${plural(age, 'day')} ago`,
      who: tidyName(s.name),
      why: `A rep was told they had someone to send${s.city ? ` · ${s.city}` : ''}`,
      act: `<button class="btn ghost sm" data-lognew>Log the ${T.referral}</button>`,
    });
  }
}

function renderNeeds() {
  const el = document.getElementById('needs');
  if (!el) return;
  if (!NEEDS.length) {
    setHTML(el, `<div class="needs is-clear"><p>✓ Nothing is waiting on you —
      every ${T.referral} has a next step and nothing promised is overdue.</p></div>`);
    return;
  }
  const rows = NEEDS.sort((a, b) => a.sort - b.sort).slice(0, 12);
  setHTML(el, `<div class="needs">
    <h3>Needs you — ${plural(NEEDS.length, 'thing')}</h3>
    ${rows.map((n) => `<div class="nrow">
      <span class="chip ${n.tone}">${esc(n.what)}</span>
      <span class="nm"><strong>${esc(n.who)}</strong><small>${esc(n.why)}</small></span>
      ${n.act}</div>`).join('')}
    ${NEEDS.length > rows.length
    ? `<p class="footnote" style="margin:10px 0 0">${NEEDS.length - rows.length} more below.</p>` : ''}
  </div>`);
}

// One row, not two.
//
// There were eight tiles across two rows: this month, last 30 days, all time,
// the target, and then four more under the analysis. A month against its
// target is the only one anybody steers by, and a count of all time is a
// number that goes up and never means anything.
function renderStats(rows) {
  const now = new Date();
  const month = rows.filter((r) => {
    const d = new Date(r.received_date);
    return d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear();
  }).length;
  const pct = Math.min(100, Math.round((month / TARGET_LOW) * 100));
  const tone = month >= TARGET_LOW ? 'is-ahead' : 'is-behind';
  setHTML(document.getElementById('stats'), `<div class="kpi few">
    <div>
      <div class="bar2-l"><span class="eyebrow">${esc(fmtMonth(
    `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`))}</span>
        <span class="eyebrow">target ${TARGET_LOW}–${TARGET_HIGH}</span></div>
      <span class="bar2-n">${month}</span>
      <div class="bar2 ${tone}"><i style="width:${pct}%"></i>
        <span class="tick" style="left:${Math.min(100, Math.round((TARGET_HIGH / TARGET_LOW) * 100))}%"></span></div>
      <span class="eyebrow">${month >= TARGET_LOW ? 'at or past the target this month'
    : `${TARGET_LOW - month} more to reach the bottom of the range`}</span>
    </div>
    <div>
      <span class="kpi-n">${NEEDS.length}</span>
      <span class="eyebrow">${NEEDS.length === 1 ? 'thing needs you' : 'things need you'}</span>
    </div>
  </div>`);
}

// ------------------------------------------------------------- the table ----

function fillStatusFilter() {
  const sel = document.getElementById('fStatus');
  if (!sel || sel.dataset.filled) return;
  const m = MOVES || { label: {} };
  const seen = [...new Set(ROWS.map((r) => r.status))];
  setHTML(sel, '<option value="">Any status</option>'
    + seen.map((s) => `<option value="${esc(s)}">${esc((m.label || {})[s] || s)}</option>`).join(''));
  sel.dataset.filled = '1';
}

function renderList() {
  const el = document.getElementById('list');
  const q = (document.getElementById('q').value || '').trim().toLowerCase();
  const st = document.getElementById('fStatus').value;
  const rows = ROWS.filter((r) => (!st || r.status === st)
    && (!q || `${r.site_name || ''} ${r.provider_name || ''} ${r.therapy || ''}`
      .toLowerCase().includes(q)));

  if (!ROWS.length) {
    setHTML(el, `<div class="empty"><p>Nothing logged yet. Every ${T.referral} recorded here feeds `
      + 'the attribution report, which is what tells you whether field visits are actually working.</p></div>');
    return;
  }
  if (!rows.length) {
    setHTML(el, '<div class="empty"><p>Nothing matches that.</p></div>');
    return;
  }
  // A column of dashes is a column nobody needs. Most of this book has no
  // prescriber on the referral, and an empty column still costs its width on
  // every screen the table is read on.
  const anyPrescriber = rows.some((r) => r.provider_name);

  const page = rows.slice(0, SHOWN);
  setHTML(el, `<table class="grid cards"><thead><tr>
    <th>Received</th><th>From</th>${anyPrescriber ? '<th>Prescriber</th>' : ''}<th>${T.Product}</th>
    <th>What came before it</th><th>Status</th><th></th>
    </tr></thead><tbody>${page.map((r) => `<tr>
      <td data-label="Received">${fmtDate(r.received_date)}</td>
      <td class="wrap" data-label="From">${esc(tidyName(r.site_name || '—'))}</td>
      ${anyPrescriber ? `<td class="wrap" data-label="Prescriber">${esc(tidyName(r.provider_name || "—"))}</td>` : ""}
      <td data-label="Therapy">${esc(spellTherapy(r.therapy) || '—')}</td>
      <td class="wrap" data-label="What came before it">${followed(r)}</td>
      <td data-label="Status">${statusCell(r)}</td>
      <td class="act">${moveButton(r)}</td>
    </tr>`).join('')}</tbody></table>
    ${rows.length > page.length
    ? `<button class="more" id="moreRefs">Show ${Math.min(25, rows.length - page.length)} more — ${
      rows.length - page.length} not shown</button>` : ''}`);
  const m = document.getElementById('moreRefs');
  if (m) m.onclick = () => { SHOWN += 25; renderList(); };
}

// The answer to "is any of this working". Deliberately above the list: the
// list is a record, this is the reason to keep one.
async function loadLoop(){
  const el = document.getElementById('loop');
  if (!el) return;
  const s = await api.get('/api/referrals/summary?days=90');
  if (!s.referrals) {
    setHTML(el, `<div class="empty"><p>Once ${T.referrals} are logged here, this is where
      you find out whether the visits and the calls had anything to do with them.</p></div>`);
    return;
  }
  const pct = Math.round((s.after_a_touch / s.referrals) * 100);
  const bar = (label, n, tone) => n ? `<div class="qrow">
      <span class="nm"><strong>${esc(label)}</strong>
        <span class="where">${n} of ${s.referrals}</span></span>
      <span class="tel"><span class="chip ${tone}">${Math.round((n / s.referrals) * 100)}%</span></span>
    </div>` : '';

  setHTML(el, `
    <div class="stats">
      <div><b>${s.referrals}</b><span class="eyebrow">in the last 90 days</span></div>
      <div><b>${pct}%</b><span class="eyebrow">came after a visit or call</span></div>
      <div><b>${s.avg_days == null ? '—' : s.avg_days}</b><span class="eyebrow">days after, on average</span></div>
      <div><b>${s.practices}</b><span class="eyebrow">${T.offices} referring</span></div>
    </div>
    <div class="alist" style="margin-top:12px">
      ${bar('Came in after a rep visited', s.after_a_visit, 'done')}
      ${bar('Came in after a phone call', s.after_a_call, 'a')}
      ${bar('Nothing preceded it', s.out_of_the_blue, '')}
    </div>
    ${s.out_of_the_blue ? `<p class="footnote">${s.out_of_the_blue} arrived with nothing
      before them inside ${s.window_days} days. That is worth knowing rather than fixing —
      it usually means somebody refers for reasons the field program has nothing to do
      with, which is exactly what you want to find out before hiring another rep.</p>` : ''}
    ${s.not_looked_at ? `<p class="footnote">${s.not_looked_at} have not been looked at yet.</p>` : ''}
    <p class="footnote">This is what happened before each ${T.referral}, not proof of what
      caused it. ${T.A_referral} a few days after a visit probably followed it; one two months
      later may well have come anyway.</p>`);
}

// Where a referral is, and the one tap that moves it.
//
// A referral that has finished shows its state and nothing else: offering a
// button that cannot work is worse than offering none.
function statusCell(r) {
  const m = MOVES || { label: {}, moves: {} };
  const label = (m.label || {})[r.status] || r.status;
  const extra = r.status === 'missing_info' && r.chase_by
    ? `<small style="display:block;color:var(--warning)">chase by ${fmtDate(r.chase_by)}</small>`
    : (r.status_reason
      ? `<small style="display:block;color:var(--muted)">${esc(r.status_reason)}</small>` : '');
  return `<span class="chip ${STATUS_TONE[r.status] || ''}">${esc(label)}</span>${extra}`;
}

// The row's action, in its own column at the end, where the eye already is
// after reading the status — rather than stacked under the status chip, which
// pushed every row to two lines whether it had an action or not.
function moveButton(r) {
  const m = MOVES || { moves: {} };
  const next = ((m.moves || {})[r.status] || []);
  if (!next.length) return '';
  return `<button class="btn ghost sm" data-move="${r.id}"
    data-from="${esc(r.status)}">Move it on</button>`;
}

// Only the fields the chosen state actually needs. A form that asks for a
// reason and a chase-by date every time teaches people to leave both blank.
function moveSheet(id, from) {
  const m = MOVES;
  const next = (m.moves[from] || []);
  openSheet(`<div class="eyebrow">${esc(m.label[from] || from)}</div>
    <h3>Where is it now?</h3>
    <div class="outs" id="mvPick">${next.map((t) => `
      <button class="out" data-to="${esc(t)}">
        <span>${esc(m.label[t] || t)}</span></button>`).join('')}</div>
    <div id="mvExtra"></div>
    <div class="sheet-actions">
      <button class="btn ghost" id="mvCancel">Cancel</button>
      <button class="btn blue" id="mvGo" disabled>Save</button></div>
    <p class="footnote" id="mvMsg"></p>`);

  let to = null;
  document.getElementById('mvPick').addEventListener('click', (e) => {
    const b = e.target.closest('[data-to]');
    if (!b) return;
    to = b.dataset.to;
    for (const x of document.querySelectorAll('#mvPick .out')) {
      x.classList.toggle('on', x === b);
    }
    const needReason = m.needs_reason.includes(to);
    const needChase = m.needs_chase_by.includes(to);
    setHTML(document.getElementById('mvExtra'), `
      ${needReason ? `<label class="f"><span class="eyebrow">Why</span>
        <input id="mvReason" placeholder="A few words — this is the part anyone can learn from"></label>` : ''}
      ${needChase ? `<label class="f"><span class="eyebrow">Chase it by</span>
        <input id="mvChase" type="date" value="${todayBiz()}"></label>` : ''}`);
    document.getElementById('mvGo').disabled = false;
  });

  document.getElementById('mvCancel').onclick = closeSheet;
  document.getElementById('mvGo').onclick = async (e) => {
    if (!to) return;
    e.target.disabled = true;
    // What this screen was showing when the button was pressed. The server
    // refuses the move if somebody else has shifted it since, rather than
    // quietly writing over a decision nobody here knew about.
    const body = { status: to, if_status: from };
    const reason = document.getElementById('mvReason');
    const chase = document.getElementById('mvChase');
    if (reason) body.status_reason = reason.value.trim();
    if (chase) body.chase_by = chase.value;
    try {
      await api.patch(`/api/referrals/${id}`, body);
      closeSheet();
      await load();
      toast(`Moved to ${m.label[to] || to}`);
    } catch (err) {
      setText(document.getElementById('mvMsg'), err.message);
      e.target.disabled = false;
    }
  };
}

document.addEventListener('click', async (e) => {
  if (e.target.closest('[data-lognew]')) { openNew(); return; }
  const b = e.target.closest('[data-move]');
  if (!b) return;
  await moves().catch(() => {});
  if (MOVES) moveSheet(Number(b.dataset.move), b.dataset.from);
});

// What preceded a referral at this practice, shown before it is saved.
//
// Core says what happened and in what order, and stops there. The wording
// is the same one the list uses, for the reason set out at the top of
// src/attribution.js: a referral nine days after a visit probably followed
// it, and "followed" is as much as the data supports.
async function showPreceding(siteId, date) {
  const box = document.getElementById('rBefore');
  if (!box) return;
  if (!siteId) { box.hidden = true; return; }
  let d;
  try {
    d = await api.get(`/api/referrals/preceding?site_id=${siteId}&date=${
      encodeURIComponent(date || todayBiz())}`);
  } catch (e) { box.hidden = true; return; }

  const t = d.touch;
  setHTML(box, `<div class="eyebrow">What came before it</div>${t
    ? `<p class="cs-row"><b>${esc(t.who || 'Somebody')}</b> ${
      t.kind === 'visit' ? 'visited' : 'called'} ${
      t.days_after === 0 ? 'the same day'
        : t.days_after === 1 ? 'the day before'
          : `${t.days_after} days before`}.</p>
       <p class="footnote">That is the sequence, not a conclusion about why
         the ${T.referral} came.</p>`
    : `<p class="sub">Nothing at this ${T.office} in the last ${
      d.window_days} days.</p>
       <p class="footnote">Worth knowing: ${T.a_referral} with nothing before it
         usually means somebody is referring for reasons that have nothing
         to do with the field program.</p>`}`);
  box.hidden = false;
  // Whatever is keeping score adds its own line under this one.
  if (window.RB && RB.ext) {
    RB.ext.into('ext-intake-credit', 'intake.credit',
      { site_id: siteId, date: date || todayBiz(), touch: t });
    RB.ext.run('intake.credit.paint',
      { site_id: siteId, date: date || todayBiz(), touch: t });
  }
}

function openNew(){
  openSheet(`<div class="eyebrow">New ${T.referral}</div><h3>Log ${T.a_referral}</h3>
    <p class="sub">Search the ${T.contact} by name or NPI. The site fills in automatically.</p>
    <label class="f"><span class="eyebrow">${T.Contact}</span>
      <input id="rSearch" placeholder="Start typing a name or NPI" autocomplete="off"></label>
    <div id="rHits"></div>
    <div id="rChosen"></div>
    <!-- The referral that matters most is the one from somewhere nobody has
         been. Before this it could not be logged at all. -->
    <p class="footnote" style="margin:-4px 0 10px">
      Not in the list? <button class="link" type="button" id="rNewToggle">Add the ${T.office}</button></p>
    <div id="rNew" hidden>
      <div class="row2">
        <label class="f"><span class="eyebrow">${T.Office} name</span>
          <input id="nsName" placeholder="As it is written on the ${T.referral}"></label>
        <label class="f"><span class="eyebrow">Phone</span>
          <input id="nsPhone" placeholder="Optional"></label>
      </div>
      <label class="f"><span class="eyebrow">Street address</span>
        <input id="nsAddr" placeholder="Street and number — this is what stops a duplicate"></label>
      <div class="row2">
        <label class="f"><span class="eyebrow">City</span><input id="nsCity"></label>
        <label class="f"><span class="eyebrow">ZIP</span><input id="nsZip" inputmode="numeric"></label>
      </div>
      <p class="footnote">If this address is already in the book the ${T.referral} goes to
        that ${T.office} instead, so typing it twice is safe.</p>
    </div>
    <label class="f"><span class="eyebrow">Date received</span>
      <input id="rDate" type="date" value="${todayBiz()}"></label>
    <label class="f"><span class="eyebrow">${T.Product}</span>
      <input id="rTherapy" list="thList" placeholder="e.g. ${esc(LINES.length ? LINES[0].name : '')}"></label>
    <datalist id="thList">
      <option value="Immunoglobulin (IV)"></option><option value="Immunoglobulin (subcutaneous)"></option>
      <option value="IV antibiotic"></option><option value="TPN (nutrition)"></option>
      <option value="Enteral nutrition"></option><option value="Other"></option></datalist>
    <label class="f"><span class="eyebrow">Status</span><select id="rStatus">
      <option value="received">Received</option><option value="accepted">Accepted</option>
      <option value="started">Started on ${T.product}</option><option value="declined">Declined</option>
    </select></label>
    <label class="f"><span class="eyebrow">Note</span>
      <textarea id="rNote" placeholder="Anything useful about the source. No patient details."></textarea></label>
    <!-- What came before this, worked out while the paper is still in front
         of whoever is typing. Afterwards it is a column on a list; here it
         is a thing somebody can still say is wrong. Anything that keeps
         score renders into the slot under it. -->
    <div id="rBefore" class="card beforebox" hidden></div>
    <div id="ext-intake-credit" hidden></div>
    <div class="sheet-actions"><button class="btn ghost" id="rCancel">Cancel</button>
      <button class="btn blue" id="rGo" disabled>Log ${T.referral}</button></div>`);

  let chosen = null;
  const search = document.getElementById('rSearch');
  let timer;
  search.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const q = search.value.trim();
      if (q.length < 2) { setHTML(document.getElementById('rHits'), ''); return; }
      const hits = await api.get('/api/providers/search?q=' + encodeURIComponent(q));
      setHTML(document.getElementById('rHits'), hits.length
        ? `<ul class="roster" style="max-height:200px">${hits.map(h =>
            `<li><button class="btn ghost sm" style="width:100%;text-align:left"
              data-pick='${esc(JSON.stringify({id:h.id,name:h.name,site:h.site_name,site_id:h.site_id}))}'>
              <b>${esc(h.name)}</b>${h.credential ? ', ' + esc(h.credential) : ''}
              <small style="display:block;color:var(--muted)">${esc(h.subspecialty || h.specialty || '')} · ${esc(h.site_name)}</small>
            </button></li>`).join('')}</ul>`
        : `<p class="sub">No ${T.contact} matches that.</p>`);
    }, 220);
  });

  document.getElementById('sheet').addEventListener('click', (e) => {
    const b = e.target.closest('[data-pick]');
    if (!b) return;
    chosen = JSON.parse(b.dataset.pick);
    setHTML(document.getElementById('rHits'), '');
    search.value = chosen.name;
    setHTML(document.getElementById('rChosen'), `<div class="ok">${esc(chosen.name)} — ${esc(chosen.site)}</div>`);
    document.getElementById('rGo').disabled = false;
    showPreceding(chosen.site_id, document.getElementById('rDate').value)
      .catch(() => {});
  });

  // The date decides the window as much as the practice does, so a date
  // typed in after the prescriber has to re-ask. Intake logs referrals that
  // arrived last week as often as ones that arrived this morning.
  document.getElementById('rDate').addEventListener('change', () => {
    if (chosen) {
      showPreceding(chosen.site_id, document.getElementById('rDate').value)
        .catch(() => {});
    }
  });

  // Either a prescriber from the list, or a practice typed in by hand. Showing
  // both at once would ask for the same thing twice.
  document.getElementById('rNewToggle').onclick = () => {
    const box = document.getElementById('rNew');
    box.hidden = !box.hidden;
    document.getElementById('rGo').disabled = box.hidden ? !chosen : false;
    if (!box.hidden) {
      chosen = null;
      setHTML(document.getElementById('rChosen'), '');
      setHTML(document.getElementById('rHits'), '');
      document.getElementById('rSearch').value = '';
      document.getElementById('nsName').focus();
      // A practice being typed in by hand is one nobody has been to, by
      // definition. There is nothing before it and saying so would be
      // noise next to the address fields.
      const before = document.getElementById('rBefore');
      if (before) before.hidden = true;
    }
  };

  document.getElementById('rCancel').onclick = closeSheet;
  document.getElementById('rGo').onclick = async (e) => {
    const byHand = !document.getElementById('rNew').hidden;
    if (!chosen && !byHand) return;
    e.target.disabled = true;
    try {
      const saved = await api.post('/api/referrals', {
        ...(byHand ? {
          new_site: {
            name: document.getElementById('nsName').value.trim(),
            addr: document.getElementById('nsAddr').value.trim(),
            city: document.getElementById('nsCity').value.trim(),
            zip: document.getElementById('nsZip').value.trim(),
            phone: document.getElementById('nsPhone').value.trim(),
          },
        } : { provider_id: chosen.id, site_id: chosen.site_id }),
        received_date: document.getElementById('rDate').value,
        therapy: document.getElementById('rTherapy').value.trim(),
        status: document.getElementById('rStatus').value,
        note: document.getElementById('rNote').value.trim(),
      });
      closeSheet(); await load();
      // The moment the loop is worth having: say straight away what had been
      // going on at that practice beforehand.
      if (saved.site_created) {
        toast(`Logged, and the ${T.office} was added. Your manager has been told.`);
        return;
      }
      const f = saved.followed;
      if (f) {
        const when = f.days_after === 0 ? 'the same day'
          : f.days_after === 1 ? 'the day before'
            : `${f.days_after} days earlier`;
        toast(`Logged. ${f.name || 'Someone'} ${f.kind === 'visit' ? 'visited' : 'called'} them ${when}.`);
      } else {
        toast('Logged. Nothing from us preceded this one.');
      }
    } catch (err) { toast(err.message); e.target.disabled = false; }
  };
}

(async function init() {
  if (!await boot()) return;
  // Referrals to chase, above the referrals to log.
  mountFollowups('myFollowups');
  document.getElementById('btnNew').onclick = openNew;
  // On a phone the one thing this screen is for should not be at the top of a
  // page somebody has already scrolled past.
  stickyPrimary('btnNew');
  for (const id of ['q', 'fStatus']) {
    const go = () => { SHOWN = 25; renderList(); };
    document.getElementById(id).addEventListener('input', go);
    document.getElementById(id).addEventListener('change', go);
  }
  await load();
  // A referral logged by somebody else, or a status moved by a manager,
  // appears without a reload.
  live(load);
})().catch(e => toast(e.message));
