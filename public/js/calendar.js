// The month, with everything already scheduled on it.
//
// A manager's week lived on five screens, each answering "what is on this
// list". None of them answered "what is happening on Thursday", which is the
// question you ask before you promise anybody anything. Six kinds of thing,
// all of them already dated in the database, on one grid.
//
// Nothing here is a new kind of record and nothing here can be edited: a chip
// is a statement about something that already exists, and tapping it takes
// you to the screen that owns it. A calendar that is also an editor is two
// screens pretending to be one, and the second one is always worse than the
// real thing.

const $ = (id) => document.getElementById(id);

// The first three are things somebody typed here. The rest are derived from
// work done on other screens, and cannot be edited from this page for the
// same reason you cannot change a thermometer: the number is somewhere else.
const KINDS = [
  { id: 'meeting', label: 'Meetings', hint: 'a meeting somebody arranged', mine: true },
  { id: 'event', label: 'Events', hint: 'anything else with a date on it', mine: true },
  { id: 'timeoff', label: 'Time off', hint: 'somebody is not working', mine: true },
  { id: 'booked', label: 'Booked visits', hint: `${T.a_office} expecting somebody, from a call` },
  { id: 'route', label: 'Routes', hint: 'a rep driving a zone' },
  { id: 'calllist', label: 'Call lists', hint: `a batch of ${T.offices} due` },
  { id: 'callback', label: 'Callbacks', hint: `${T.a_office} asked to be rung back` },
  { id: 'revisit', label: 'Return visits', hint: 'a rep said they would be back' },
  { id: 'chase', label: 'Chases', hint: `${T.a_referral} somebody is chasing` },
];
const MINE = new Set(KINDS.filter((k) => k.mine).map((k) => k.id));

const KIND_WORD = Object.fromEntries(KINDS.map((k) => [k.id, k.label.replace(/s$/, '')]));
KIND_WORD.timeoff = 'Time off';
KIND_WORD.calllist = 'Call list';

let SITES = [];            // for the practice picker, fetched once
let PEOPLE = [];
let CAN_EDIT = false;

const PREFS_KEY = 'rb:cal:off';

let MONTH = null;          // the first of the month on screen, as YYYY-MM-01
let EVENTS = [];
let OFF = new Set();       // kinds switched off
let WHO = '';              // '' is everyone
let VIEW = 'month';
// The day a week or day view is centred on. The month grid uses MONTH; these
// two need a day of their own, or stepping a week would move a month.
let ANCHOR = null;
// Picking days to put work on. The calendar was read-only — you could see
// that Thursday was empty and had to go to Assign and type the date in. These
// two hold the pick mode and which days are in it.
let PICKING = false;
const SELECTED = new Set();

// ---------------------------------------------------------------- dates ----
// All of this is done on plain YYYY-MM-DD strings rather than Date objects.
// A Date is a moment in time and a day on a calendar is not one: build one
// from a date-only string and you get UTC midnight, which in Ohio is the
// evening before, and the whole grid slides by a day. Strings compare and
// sort correctly and cannot drift.

const pad = (n) => String(n).padStart(2, '0');
const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const parts = (s) => s.split('-').map(Number);
const daysIn = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

// Day of the week, 0 = Sunday, worked out at noon UTC so no timezone can
// nudge it over a boundary.
const dow = (s) => new Date(`${s}T12:00:00Z`).getUTCDay();

function addDays(s, n) {
  const d = new Date(`${s}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function addMonths(s, n) {
  const [y, m] = parts(s);
  const total = (y * 12) + (m - 1) + n;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  return ymd(ny, nm, 1);
}

const monthName = (s) => new Date(`${s}T12:00:00Z`)
  .toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

// The six weeks a month grid covers: back to the Sunday on or before the 1st,
// forward to the Saturday on or after the last. Always six rows, so the grid
// does not change height as you page through the year.
function gridRange(month) {
  const [y, m] = parts(month);
  const first = ymd(y, m, 1);
  const start = addDays(first, -dow(first));
  return { start, end: addDays(start, 41) };
}

// ----------------------------------------------------------- the events ----

// The span each view is asking about. A month grid always draws six whole
// weeks, so it fetches from the first Sunday on screen; a week fetches its own
// seven days and a day its one. ANCHOR is the day a week or day view is
// centred on, which is what the arrows move.
function viewRange() {
  if (VIEW === 'list') return { from: todayBiz(), to: addDays(todayBiz(), 45) };
  if (VIEW === 'day') return { from: ANCHOR, to: ANCHOR };
  if (VIEW === 'week') {
    const start = addDays(ANCHOR, -dow(ANCHOR));
    return { from: start, to: addDays(start, 6) };
  }
  const { start, end } = gridRange(MONTH);
  return { from: start, to: end };
}

async function load() {
  const { from, to } = viewRange();
  const r = await api.get(`/api/calendar?from=${from}&to=${to}`);
  EVENTS = r.events || [];
  draw();
}

const shown = () => EVENTS.filter((e) => !OFF.has(e.kind)
  && (!WHO || String(e.who_id) === WHO || e.who === WHO));

function byDay(list) {
  const m = new Map();
  for (const e of list) {
    if (!m.has(e.day)) m.set(e.day, []);
    m.get(e.day).push(e);
  }
  return m;
}

// ------------------------------------------------------------ the chips ----

const target = (e) => (e.entry_id ? `data-entry="${e.entry_id}"` : `data-ev="${esc(e.href)}"`);

const chip = (e) => `<button class="calev k-${esc(e.kind)}${e.done ? ' is-done' : ''}${
  e.warn ? ' is-warn' : ''}" ${target(e)}
  title="${esc(`${KIND_WORD[e.kind]} — ${e.title}${e.sub ? ` · ${e.sub}` : ''}`)}">
  ${e.at ? `<b>${esc(fmtTime(`${e.day}T${e.at}:00`))}</b>` : ''}
  <span>${esc(tidyName(e.title))}</span></button>`;

// A row in the day sheet and in the list view: the same facts with room to
// read them, because here there is no grid cell to fit inside.
const row = (e) => `<button class="calrow k-${esc(e.kind)}${e.warn ? ' is-warn' : ''}"
  ${target(e)}>
  <span class="calrow-when">${e.at
    ? esc(fmtTime(`${e.day}T${e.at}:00`)) + (e.until
      ? `<br>${fmtTime(`${e.day}T${e.until}:00`)}` : '')
    : 'all day'}</span>
  <span class="calrow-what">
    <strong>${esc(tidyName(e.title))}</strong>
    <small>${esc(KIND_WORD[e.kind])}${
  e.therapy ? ` · ${esc(spellTherapy(e.therapy))}` : ''}${
  e.sub ? ` · ${esc(e.sub)}` : ''}</small>
  </span>
  <span class="chev">›</span></button>`;

// ------------------------------------------------------------- the grid ----

function drawMonth() {
  const { start } = gridRange(MONTH);
  const [my, mm] = parts(MONTH);
  const today = todayBiz();
  const map = byDay(shown());

  // What fits in a cell at the height the grid wants to be. On a desk a chip
  // is a label you read and press, so it is 32px tall and two of them fit. On
  // a phone it is a 5px bar you only count, so three fit easily. Either way
  // the rest are not hidden: the day says how many more and opens them.
  const MAX = window.innerWidth <= 760 ? 3 : 2;
  const head = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    .map((d) => `<div class="calhead"><span class="long">${d}</span><span class="short">${
      d[0]}</span></div>`).join('');

  let cells = '';
  for (let i = 0; i < 42; i += 1) {
    const day = addDays(start, i);
    const [, m, d] = parts(day);
    const here = map.get(day) || [];
    const other = m !== mm || parts(day)[0] !== my;
    const weekend = dow(day) === 0 || dow(day) === 6;
    cells += `<div class="calday${other ? ' is-other' : ''}${weekend ? ' is-weekend' : ''}${
      day === today ? ' is-today' : ''}${here.length ? ' has-events' : ''}"
      data-day="${day}"${here.length ? ` role="button" tabindex="0"` : ''}>
      <div class="caldate">${d}${day === today ? '<span class="todaydot"></span>' : ''}</div>
      <div class="calevs">${here.slice(0, MAX).map(chip).join('')}</div>
      ${here.length > MAX
    ? `<div class="calmore">+${here.length - MAX}<span class="word"> more</span></div>` : ''}
    </div>`;
  }

  setHTML($('calGrid'), `<div class="calgrid">${head}${cells}</div>`);
  $('calGrid').hidden = false;
  $('calList').hidden = true;
}

// ------------------------------------------------------- putting work on ----
//
// The calendar could say Thursday was empty and nothing more: you went to
// Assign and typed the date back in. Picking days here and saying what goes
// on them is the same decision without the retyping.
//
// Only a manager sees any of this — handing work out is plan:write.

function drawPickBar() {
  let bar = document.getElementById('calPick');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'calPick';
    bar.className = 'calpick';
    const grid = $('calGrid');
    grid.parentNode.insertBefore(bar, grid);
  }
  if (!can('plan:write') || VIEW === 'list') { bar.hidden = true; return; }
  bar.hidden = false;
  if (!PICKING) {
    setHTML(bar, `<button class="btn ghost sm" id="calPickOn">Put work on days…</button>`);
    return;
  }
  const n = SELECTED.size;
  setHTML(bar, `
    <span class="calpick-n">${n ? plural(n, 'day') + ' picked' : 'Pick a day'}</span>
    <select id="calPickWho" aria-label="Who"></select>
    <select id="calPickWhat" aria-label="What to put on it">
      <option value="route">A route</option>
      <option value="calls">A call list</option>
      <option value="timeoff">Time off</option>
    </select>
    <button class="btn blue sm" id="calPickGo"${n ? '' : ' disabled'}>Add it</button>
    <button class="btn ghost sm" id="calPickOff">Cancel</button>`);
  const who = document.getElementById('calPickWho');
  setHTML(who, (PEOPLE || []).filter((u) => u.role !== 'owner').map((u) =>
    `<option value="${u.id}">${esc(u.name)} · ${esc(u.role)}</option>`).join(''));
}

async function putWorkOnDays() {
  const who = Number(document.getElementById('calPickWho').value);
  const what = document.getElementById('calPickWhat').value;
  const days = [...SELECTED].sort();
  if (!who || !days.length) return;
  const person = PEOPLE.find((u) => u.id === who);
  const btn = document.getElementById('calPickGo');
  btn.disabled = true;
  let done = 0;
  const failed = [];
  for (const day of days) {
    try {
      if (what === 'route') {
        await api.post('/api/plan', { user_id: who, date: day, stops: 8 });
      } else if (what === 'calls') {
        await api.post('/api/calls/batch', { user_id: who, due: day, count: 25 });
      } else {
        await api.post('/api/calendar/entries',
          { kind: 'timeoff', day, title: `${person.name} off`, user_id: who });
      }
      done += 1;
    } catch (e) { failed.push(`${day}: ${e.message}`); }
  }
  SELECTED.clear();
  PICKING = false;
  await load();
  // Say what did not work as well as what did. A silent partial result on a
  // week of days is how somebody finds out in the field.
  toast(failed.length
    ? `${done} of ${days.length} added — ${failed[0]}`
    : `Added to ${plural(done, 'day')}`);
}

document.addEventListener('click', async (e) => {
  if (e.target.closest('#calPickOn')) {
    PICKING = true;
    // PEOPLE is already loaded for the entry editor's "whose" picker; it is
    // the same active list with the same shape, so there is nothing to fetch.
    if (!PEOPLE.length) await pickers().catch(() => {});
    // Picking days needs days to pick, and a month cell is too small to hold
    // a checkbox — so turning it on moves to the week.
    if (VIEW === 'month') { VIEW = 'week'; ANCHOR = ANCHOR || todayBiz(); await load(); }
    else draw();
    return;
  }
  if (e.target.closest('#calPickOff')) {
    PICKING = false; SELECTED.clear(); draw(); return;
  }
  if (e.target.closest('#calPickGo')) { putWorkOnDays(); }
});

document.addEventListener('change', (e) => {
  const box = e.target.closest('.daypick');
  if (!box) return;
  if (box.checked) SELECTED.add(box.value); else SELECTED.delete(box.value);
  drawPickBar();
  const col = box.closest('.calcol');
  if (col) col.classList.toggle('is-picked', box.checked);
});

// ------------------------------------------------------- a day or a week ----
//
// A month cell holds two chips and a "+4 more", which is the wrong grain for
// "what is happening now". These draw the same events as full rows with room
// to read them — a day is one column, a week is seven.
function drawSpan() {
  const { from, to } = viewRange();
  const today = todayBiz();
  const map = byDay(shown());
  const days = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);

  const cols = days.map((day) => {
    const here = map.get(day) || [];
    const [, , dnum] = parts(day);
    const name = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday',
      'Friday', 'Saturday'][dow(day)];
    return `<div class="calcol${day === today ? ' is-today' : ''}${
  SELECTED.has(day) ? ' is-picked' : ''}" data-day="${day}">
      <div class="calcol-h">
        ${PICKING ? `<label class="pick"><input type="checkbox" class="daypick"
          value="${day}"${SELECTED.has(day) ? ' checked' : ''}
          aria-label="Pick ${esc(name)} the ${dnum}"></label>` : ''}
        <b>${esc(VIEW === 'day' ? name : name.slice(0, 3))}</b>
        <span>${dnum}</span></div>
      <div class="calcol-b">${here.length
    // Which component depends on how wide the column is, which is what the
    // view decides. Day view is one column across the screen and `row` is
    // built for that. Week view is seven columns of about two hundred
    // pixels, and `row` holds its time in a fixed 72px gutter — so the title
    // got roughly a hundred pixels, wrapped one word per line, and ran out
    // of the card. `chip` is the component for a cell, truncates with an
    // ellipsis, and carries the full text as a tooltip.
    ? here.map(VIEW === 'day' ? row : chip).join('')
    : '<p class="calcol-none">Nothing</p>'}</div>
    </div>`;
  }).join('');

  setHTML($('calGrid'), `<div class="calspan is-${VIEW}">${cols}</div>`);
  $('calGrid').hidden = false;
  $('calList').hidden = true;
}

// -------------------------------------------------------------- the list ----

function drawList() {
  const today = todayBiz();
  const map = byDay(shown().filter((e) => e.day >= today));
  const days = [...map.keys()].sort();
  setHTML($('calList'), days.length
    ? days.map((day) => `<section class="calgroup">
        <h2 class="sec">${esc(fmtDate(`${day}T12:00:00Z`))}${
  day === today ? ' <span class="chip b">today</span>' : ''}</h2>
        <div class="calrows">${map.get(day).map(row).join('')}</div>
      </section>`).join('')
    : `<div class="empty"><p>Nothing scheduled in the next six weeks that matches.</p></div>`);
  $('calList').hidden = false;
  $('calGrid').hidden = true;
}

// ------------------------------------------------------------- one day ----

function openDay(day) {
  const here = (byDay(shown()).get(day) || []);
  if (!here.length) return;
  openSheet(`<div class="eyebrow">${esc(plural(here.length, 'thing'))} on</div>
    <h3>${esc(fmtDate(`${day}T12:00:00Z`))}</h3>
    <div class="calrows">${here.map(row).join('')}</div>
    <div class="sheet-actions">
      ${CAN_EDIT ? `<button class="btn ghost" data-addon="${esc(day)}">Add something</button>` : ''}
      <button class="btn blue" id="dayClose">Close</button>
    </div>`);
  document.getElementById('dayClose').onclick = closeSheet;
}

// -------------------------------------------------------- adding things ----
//
// The three kinds the calendar owns. Everything else on this grid is a
// reflection of work done elsewhere, and editing a reflection is how two
// screens start disagreeing.

const timeOptions = (sel) => {
  let out = '<option value="">—</option>';
  for (let m = 0; m < 24 * 60; m += 15) {
    const v = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    out += `<option value="${v}"${v === sel ? ' selected' : ''}>${
      fmtTime(`2000-01-01T${v}:00`)}</option>`;
  }
  return out;
};

async function pickers() {
  if (SITES.length && PEOPLE.length) return;
  const [sites, people] = await Promise.all([
    api.get('/api/sites?fields=list&limit=all').catch(() => api.get('/api/sites?limit=all')),
    api.get('/api/calendar/people').catch(() => ({ people: [] })),
  ]);
  SITES = (sites.sites || sites || []).map((s) => ({ id: s.id, name: s.name }))
    .sort((a, b) => String(a.name).localeCompare(b.name));
  PEOPLE = people.people || [];
}

function openEntry(entry, day) {
  const e = entry || {};
  const isNew = !e.id;
  openSheet(`<div class="eyebrow">${isNew ? 'New entry' : 'Entry'}</div>
    <h3>${isNew ? 'Put something on the calendar' : esc(e.title || '')}</h3>
    <div class="fgrid">
      <label class="f"><span class="eyebrow">What is it</span>
        <input id="enTitle" maxlength="200" placeholder="Staff meeting"
          value="${esc(e.title || '')}"></label>
      <label class="f"><span class="eyebrow">Kind</span>
        <select id="enKind">
          ${KINDS.filter((k) => k.mine).map((k) =>
    `<option value="${k.id}"${(e.kind || 'meeting') === k.id ? ' selected' : ''}>${
      esc(KIND_WORD[k.id])}</option>`).join('')}
        </select></label>
      <label class="f"><span class="eyebrow">Date</span>
        <input id="enDay" type="date" value="${esc(e.day || day || todayBiz())}"></label>
      <label class="f"><span class="eyebrow">Starts</span>
        <select id="enFrom">${timeOptions(e.at || '')}</select></label>
      <label class="f"><span class="eyebrow">Ends</span>
        <select id="enTo">${timeOptions(e.until || '')}</select></label>
      <label class="f"><span class="eyebrow">${T.Office} <small>optional</small></span>
        <select id="enSite"><option value="">—</option>${SITES.map((s) =>
    `<option value="${s.id}"${String(e.site_id) === String(s.id) ? ' selected' : ''}>${
      esc(tidyName(s.name))}</option>`).join('')}</select></label>
      <label class="f"><span class="eyebrow">Who it is for <small>optional</small></span>
        <select id="enWho"><option value="">Everyone</option>${PEOPLE.map((u) =>
    `<option value="${u.id}"${String(e.who_id) === String(u.id) ? ' selected' : ''}>${
      esc(tidyName(u.name))}</option>`).join('')}</select></label>
    </div>
    <label class="f"><span class="eyebrow">Note <small>optional</small></span>
      <textarea id="enNote" rows="2" maxlength="2000">${esc(e.note || '')}</textarea></label>
    <p class="footnote" id="enMsg">Leave the times empty for something that takes all day.</p>
    <div class="sheet-actions">
      ${isNew ? '' : '<button class="btn ghost danger" id="enDelete">Delete</button>'}
      <button class="btn ghost" id="enCancel">Cancel</button>
      <button class="btn blue" id="enSave">${isNew ? 'Add it' : 'Save'}</button>
    </div>`);

  const msg = document.getElementById('enMsg');
  document.getElementById('enCancel').onclick = closeSheet;

  document.getElementById('enSave').onclick = async () => {
    const body = {
      kind: document.getElementById('enKind').value,
      title: document.getElementById('enTitle').value,
      day: document.getElementById('enDay').value,
      start_time: document.getElementById('enFrom').value,
      end_time: document.getElementById('enTo').value,
      site_id: document.getElementById('enSite').value || null,
      for_user_id: document.getElementById('enWho').value || null,
      note: document.getElementById('enNote').value,
    };
    try {
      if (isNew) await api.post('/api/calendar/entries', body);
      else await api.patch(`/api/calendar/entries/${e.id}`, body);
      closeSheet();
      await load();
      toast(isNew ? 'Added to the calendar' : 'Saved');
    } catch (err) { setText(msg, err.message); msg.className = 'footnote err'; }
  };

  if (!isNew) {
    document.getElementById('enDelete').onclick = async () => {
      // One sentence saying what happens, which is all a reversible delete of
      // one line needs — it is not a route, and nothing hangs off it.
      if (!window.confirm(`Take "${e.title}" off the calendar?`)) return;
      try {
        await api.del(`/api/calendar/entries/${e.id}`);
        closeSheet();
        await load();
        toast('Taken off the calendar');
      } catch (err) { setText(msg, err.message); msg.className = 'footnote err'; }
    };
  }
}

async function addOn(day) {
  if (!CAN_EDIT) return;
  await pickers();
  openEntry(null, day);
}

async function editEntry(id) {
  const e = EVENTS.find((x) => String(x.entry_id) === String(id));
  if (!e) return;
  if (!CAN_EDIT) return openDay(e.day);
  await pickers();
  openEntry({ ...e, id: e.entry_id }, e.day);
}

// ------------------------------------------------------------- chrome ----

function drawFilters() {
  const n = OFF.size + (WHO ? 1 : 0);
  const badge = $('cfN2');
  if (badge) {
    setText(badge, n ? ` · ${n}` : '');
    badge.className = n ? 'chip b' : '';
  }
  setHTML($('calKinds'), KINDS.map((k) => {
    const n = EVENTS.filter((e) => e.kind === k.id).length;
    return `<button class="fchip calkind k-${k.id}${OFF.has(k.id) ? '' : ' on'}"
      data-kind="${k.id}" title="${esc(k.hint)}" aria-pressed="${!OFF.has(k.id)}">
      <span class="dot"></span>${esc(k.label)}${n ? ` <span class="n">${n}</span>` : ''}</button>`;
  }).join(''));

  // Everyone who appears in what came back, so the list is the people with
  // something on rather than every account that has ever existed.
  const people = new Map();
  for (const e of EVENTS) if (e.who) people.set(String(e.who_id || e.who), e.who);
  const keep = WHO;
  setHTML($('calWho'), '<option value="">Everyone</option>'
    + [...people.entries()].sort((a, b) => a[1].localeCompare(b[1]))
      .map(([id, name]) => `<option value="${esc(id)}">${esc(tidyName(name))}</option>`).join(''));
  if (keep && [...$('calWho').options].some((o) => o.value === keep)) $('calWho').value = keep;
  else WHO = '';
}

function draw() {
  setText($('calTitle'), VIEW === 'list' ? 'What is coming'
    : VIEW === 'day' ? fmtDate(ANCHOR)
      : VIEW === 'week' ? `Week of ${fmtDate(addDays(ANCHOR, -dow(ANCHOR)))}`
        : monthName(MONTH));
  drawFilters();
  const list = shown();
  const hiddenN = EVENTS.length - list.length;
  setText($('calSub'), list.length
    ? `${plural(list.length, 'thing')} scheduled${hiddenN ? ` · ${hiddenN} filtered out` : ''}`
    : (EVENTS.length ? 'Everything is filtered out' : 'Nothing scheduled'));
  if (VIEW === 'list') drawList();
  else if (VIEW === 'day' || VIEW === 'week') drawSpan();
  else drawMonth();
  setText($('calFoot'), PICKING
    ? 'Pick the days you want, then say what to put on them.'
    : 'Tap anything to open the screen it lives on. '
      + 'Nothing here is edited from this page.');
  $('calPrev').hidden = VIEW === 'list';
  $('calNext').hidden = VIEW === 'list';
  drawPickBar();
}

function savePrefs() {
  try { localStorage.setItem(PREFS_KEY, [...OFF].join(',')); } catch (e) { /* private mode */ }
}

function readPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (raw) OFF = new Set(raw.split(',').filter(Boolean));
  } catch (e) { /* private mode: everything is on, which is the honest default */ }
}

(async function init() {
  if (!requireDom(['calGrid', 'calTitle'])) return;
  // boot() is what draws the header and the nav. Without it the page works
  // and has no way back to anywhere, which is how this one shipped.
  if (!await boot()) return;
  readPrefs();
  CAN_EDIT = can('plan:write');
  MONTH = `${todayBiz().slice(0, 7)}-01`;
  // The day a week or day view is centred on. Left null it made addDays(null)
  // the first thing the week view did, which draws nothing and says nothing
  // about why.
  ANCHOR = todayBiz();

  const addBtn = $('calAdd');
  if (addBtn) {
    addBtn.hidden = !CAN_EDIT;
    addBtn.addEventListener('click', () => addOn(todayBiz()));
  }

  // The arrows move whatever the view is showing: a month, a week, or a day.
  // Stepping a month while looking at a week was the obvious first version
  // and it is useless — the week you are looking at is not on screen after it.
  const step = (by) => {
    if (VIEW === 'day') ANCHOR = addDays(ANCHOR, by);
    else if (VIEW === 'week') ANCHOR = addDays(ANCHOR, by * 7);
    else MONTH = addMonths(MONTH, by);
    load();
  };
  $('calPrev').addEventListener('click', () => step(-1));
  $('calNext').addEventListener('click', () => step(1));
  $('calToday').addEventListener('click', () => {
    ANCHOR = todayBiz();
    MONTH = `${todayBiz().slice(0, 7)}-01`;
    load();
  });

  // Turning six chips off one at a time to look at one kind of thing is six
  // taps and a mistake. Clear them all, then switch back on what you came for.
  $('calClear').addEventListener('click', () => {
    const allOff = KINDS.every((k) => OFF.has(k.id));
    OFF.clear();
    if (!allOff) for (const k of KINDS) OFF.add(k.id);
    savePrefs();
    draw();
  });

  $('calKinds').addEventListener('click', (e) => {
    const b = e.target.closest('[data-kind]');
    if (!b) return;
    const k = b.dataset.kind;
    if (OFF.has(k)) OFF.delete(k); else OFF.add(k);
    savePrefs();
    draw();
  });

  $('calWho').addEventListener('change', () => { WHO = $('calWho').value; draw(); });

  // On a phone the whole filter row lives in a sheet. Moved, not copied —
  // there is never a second set of chips to keep in step with the first.
  const fb = $('btnCalFilters');
  if (fb) fb.addEventListener('click', () => {
    const slot = $('calFilterSlot');
    openSheet(`<h3>What to show</h3>
      <p class="sub">Switch off the kinds you are not working on today.</p>
      <div id="calFilterHome"></div>
      <div class="sheet-actions">
        <button class="btn ghost" id="cfAll">Show everything</button>
        <button class="btn blue" id="cfDone2">Done</button>
      </div>`);
    const home = document.getElementById('calFilterHome');
    const row = $('calFilters');
    home.appendChild(row);
    const putBack = () => slot.appendChild(row);
    document.getElementById('cfDone2').onclick = () => { putBack(); closeSheet(); };
    document.getElementById('cfAll').onclick = () => {
      OFF = new Set(); WHO = ''; savePrefs(); draw();
    };
    const scrim = document.getElementById('scrim');
    if (scrim) scrim.addEventListener('click', function back(ev) {
      if (ev.target !== scrim) return;
      scrim.removeEventListener('click', back);
      putBack();
    });
  });

  // The same segmented control every other second-level switch uses, so it
  // falls back to a dropdown at the width where two labels stop fitting.
  $('calViews').addEventListener('click', (e) => {
    const b = e.target.closest('[data-view]');
    if (!b) return;
    VIEW = b.dataset.view;
    [...$('calViews').children].forEach((x) =>
      x.setAttribute('aria-current', String(x === b)));
    const sel = $('calViews').previousElementSibling;
    if (sel && sel.classList && sel.classList.contains('segsel')) segsync($('calViews'), sel);
    load();
  });

  // One listener for the page: a chip opens what it points at, a day opens
  // everything on it. Delegated because the grid is rewritten on every draw.
  document.addEventListener('click', (e) => {
    const entry = e.target.closest('[data-entry]');
    if (entry) { editEntry(entry.dataset.entry); return; }
    const ev = e.target.closest('[data-ev]');
    if (ev && ev.dataset.ev && ev.dataset.ev !== 'null') { location.href = ev.dataset.ev; return; }
    const add = e.target.closest('[data-addon]');
    if (add) { closeSheet(); addOn(add.dataset.addon); return; }
    const day = e.target.closest('.calday');
    if (!day) return;
    // A day with something on it opens what is on it. An empty one is an
    // invitation to put something there, for whoever is allowed to.
    if (day.classList.contains('has-events')) openDay(day.dataset.day);
    else if (CAN_EDIT) addOn(day.dataset.day);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const day = e.target.closest && e.target.closest('.calday');
    if (!day) return;
    e.preventDefault();
    if (day.classList.contains('has-events')) openDay(day.dataset.day);
    else if (CAN_EDIT) addOn(day.dataset.day);
  });

  // Crossing the width where chips become bars changes how many fit, so the
  // grid is drawn again rather than left with a count that is now wrong.
  let wide = window.innerWidth > 760;
  let resizeT;
  window.addEventListener('resize', () => {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => {
      const nowWide = window.innerWidth > 760;
      if (nowWide !== wide) { wide = nowWide; draw(); }
    }, 150);
  });

  await load();
  // Half a minute. Nothing on this grid changes second to second — a route
  // built now matters this afternoon, not in five seconds — and the month is
  // six weeks of rows to redraw.
  live(load, { every: 30000 });
})().catch((e) => toast(e.message));
