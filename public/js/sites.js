// SITES holds only what has been paged down so far; MATCHED is how many the
// server says match the filters, which is what "Show more — 412 left" counts.
const PAGE = 60;
let SITES = [], MATCHED = 0, OUTCOMES = {}, THERAPIES = [];

// Set once from the address bar, for the dashboard's six stage counts, which
// link straight to the practices behind them. Cleared the first time anybody
// touches a filter: changing a filter is a new question, and a stage left
// silently applied underneath it is the kind of thing that has people
// insisting the list is broken.
let STAGE_FILTER = (new URLSearchParams(location.search).get('stage') || '').trim();

// "4 IG · 2 TPN", biggest line first
function mixSummary(s) {
  const mix = s.therapy_mix || {};
  const parts = Object.entries(mix)
    .filter(([, m]) => Number((m || {}).providers || 0) > 0)
    .sort((a, b) => Number(b[1].providers) - Number(a[1].providers))
    .map(([code, m]) => `${m.providers} ${shortLine(code)}`);
  if (parts.length) return parts.join(' · ');
  // No line we serve. Say how big the practice is, not "0 IG of 0".
  return s.n_providers
    ? `${s.n_providers} ${T.contact}${s.n_providers === 1 ? '' : 's'}, none on our lines`
    : `no ${T.contacts} on file`;
}

function filterParams() {
  const p = new URLSearchParams();
  for (const [id, key] of [['q','q'],['fZone','zone'],['fCluster','cluster'],
                           ['fCity','city'],['fVisited','visited'],
                           ['fSpec','specialty'],
                           ['fOpp','opportunity'],['fTier','tier'],['fSort','sort'],
                           ['fTherapy','therapy']]) {
    const v = document.getElementById(id).value;
    if (v) p.set(key, v);
  }
  // Carried through from the address bar rather than from a control: the
  // dashboard links here with ?stage=2, and there is no stage picker on this
  // screen to read it back off. Dropping it on the first filter change is
  // deliberate — changing a filter is the user starting a new question.
  if (STAGE_FILTER) p.set('stage', STAGE_FILTER);
  // Only the columns a row shows. The full record carries the pitch, the
  // specialty breakdown, the intel notes and thirty-odd mostly-null fields
  // that nothing here reads — and the sheet fetches the whole practice by id
  // when somebody actually opens one. See LIST_FIELDS in src/routes/api.js.
  p.set('fields', 'list');
  return p;
}

// The next page, appended. The server holds the whole book; this only ever
// carries down what the screen is about to show.
async function loadMore() {
  const p = filterParams();
  p.set('offset', String(SITES.length));
  p.set('limit', String(PAGE));
  const r = await api.get('/api/sites?' + p.toString());
  SITES = SITES.concat(r.sites);
  MATCHED = r.count;
  render();
}

// `keep` means this is the thirty-second refresh rather than somebody asking
// for the list again.
//
// Without it the refresh asked for one page from offset zero and assigned the
// answer over SITES — so a reader who had pressed "Show more" three times and
// was looking at 240 rows had 180 of them taken away, mid-read, every thirty
// seconds. It looked like the page resetting itself, which is exactly what it
// was.
//
// How far down the list somebody has read is state, and it lived only in the
// length of the array the last fetch happened to return. So a refresh asks
// for as much as is already on screen. Capped at the server's own maximum,
// because asking for more than it will give makes the reply shorter than the
// list and loses rows a different way.
const SERVER_MAX = 500;

// Adding a practice by hand.
//
// Six fields and nothing else. The tier, the cadence, the zone and the
// prescriber mix are all worked out or borrowed — asking somebody to choose a
// tier for a practice nobody has visited is asking them to guess, and the
// guess then looks like a fact on every screen. The sheet that opens after
// this is where the rest gets filled in once there is something to fill in.
//
// The address is the one field that matters beyond the name: it is what tells
// two practices apart, and the server refuses without it.
function addSiteSheet() {
  openSheet(`<div class="eyebrow">New ${T.office}</div>
    <h3>Add ${T.a_office}</h3>
    <p class="sub">For ${T.a_office} that is not in the workbook — somebody you heard
      about, or one that opened since the last import.</p>
    <label class="f"><span class="eyebrow">${T.Office} name</span>
      <input id="nsName" maxlength="120" placeholder="Sample City Rheumatology"></label>
    <label class="f"><span class="eyebrow">Street and suite</span>
      <input id="nsAddr" maxlength="160" placeholder="4750 E Galbraith Rd Suite 102"></label>
    <div class="frow">
      <label class="f" style="flex:3 1 120px"><span class="eyebrow">Town</span>
        <input id="nsCity" maxlength="80" placeholder="Cincinnati"></label>
      <label class="f" style="flex:0 0 62px"><span class="eyebrow">State</span>
        <input id="nsState" maxlength="2" value="OH"></label>
      <label class="f" style="flex:1 1 90px"><span class="eyebrow">ZIP</span>
        <input id="nsZip" maxlength="10" inputmode="numeric" placeholder="45236"></label>
    </div>
    <label class="f"><span class="eyebrow">Phone (optional)</span>
      <input id="nsPhone" maxlength="40" placeholder="(513) 555-0123"></label>
    <p class="footnote">The address gets looked up so a route can reach it. If it is
      already on the list this opens that ${T.office} instead of adding a second one.</p>
    <div class="sheet-actions">
      <button class="btn ghost" id="nsCancel">Cancel</button>
      <button class="btn blue" id="nsSave">Add it</button>
    </div>`);
  document.getElementById('nsCancel').onclick = closeSheet;
  const nameEl = document.getElementById('nsName');
  if (nameEl) nameEl.focus();

  document.getElementById('nsSave').onclick = async (e) => {
    const v = (id) => (document.getElementById(id).value || '').trim();
    if (!v('nsName')) { toast(`Give the ${T.office} a name.`); return; }
    if (!v('nsAddr')) { toast('Give it a street address — it is what tells two apart.'); return; }
    e.target.disabled = true;
    try {
      const r = await api.post('/api/sites', {
        name: v('nsName'),
        addr: v('nsAddr'),
        city: v('nsCity'),
        state: v('nsState'),
        zip: v('nsZip'),
        phone: v('nsPhone'),
      });
      closeSheet();
      toast(r.message);
      // Either way the useful next move is the same: the practice is open and
      // the rest of it can be filled in, or the duplicate is in front of them
      // so they can see it really is the same place.
      await reload(true, { keep: true }).catch(() => {});
      await openSite(r.id);
    } catch (err) {
      toast(err.message);
      e.target.disabled = false;
    }
  };
}

async function reload(reset, { keep = false } = {}) {
  const p = filterParams();
  const want = keep ? Math.min(SERVER_MAX, Math.max(PAGE, SITES.length)) : PAGE;
  p.set('limit', String(want));
  if (reset) p.set('offset', '0');
  const r = await api.get('/api/sites?' + p.toString());
  SITES = r.sites;
  MATCHED = r.count;
  if (r.facets && r.facets.specialties) fillSpecialties(r.facets.specialties);
  if (r.facets && r.facets.cities) fillCities(r.facets.cities);
  // One clause per line that actually has prescribers in this result, so the
  // header grows a TPN clause the day the TPN book is imported and never
  // claims a line that is empty.
  const t = r.totals || {};
  const byLine = (t.by_therapy || []).map((x) => `${x.providers} ${x.label}`).join(' · ');
  setText(document.getElementById('sub'), [
    `${r.count} of ${countOf(r.total, 'office')}`,
    byLine || `no ${T.contacts} on the lines you serve`,
    `${t.providers} ${T.contacts} in all`,
    `${t.with_splitters} with splitters`,
    `${t.due} due a visit`,
  ].join(' · '));
  showStageNote();
  render();
}

// Why this list is shorter than it usually is.
//
// Somebody arriving from the dashboard's "12 at Qualified" has a filter
// applied that no control on this screen shows, which without a line saying
// so reads as a list that has lost most of its practices.
const STAGE_WORDS = ['Unknown', 'Contact named', 'Qualified',
  'Engaged', `First ${T.referral}`, `Repeat ${T.referrals}`];

function showStageNote() {
  const existing = document.getElementById('stageNote');
  if (!STAGE_FILTER) { if (existing) existing.remove(); return; }
  const what = STAGE_FILTER === 'held'
    ? `parked ${T.offices}` : `${T.offices} at ${STAGE_WORDS[Number(STAGE_FILTER)] || STAGE_FILTER}`;
  const html = `Showing ${esc(what)} only. <button class="link" id="stageClear">Show all</button>`;
  if (existing) { setHTML(existing, html); } else {
    const sub = document.getElementById('sub');
    const el = document.createElement('div');
    el.className = 'note';
    el.id = 'stageNote';
    sub.insertAdjacentElement('afterend', el);
    setHTML(el, html);
  }
  const clear = document.getElementById('stageClear');
  if (clear) {
    clear.onclick = () => {
      STAGE_FILTER = '';
      const n = document.getElementById('stageNote');
      if (n) n.remove();
      reload(true);
    };
  }
}

// Where this practice stands, as one chip.
//
// The two coloured edges used to need a key floating above the search box —
// a green bar reading "Worth a visit — somebody on a call or a visit said
// they have a patient for us", which is a sentence nobody reads and which
// moved the list further down the screen every time it appeared. The chip
// says it instead, and carries the sentence as its tooltip.
function statusChip(s) {
  if (s.lead === 'lead') {
    return `<span class="chip lead-lead" title="Somebody on a call or a visit said they
      have a patient for us">Worth a visit</span>`;
  }
  if (s.lead === 'maybe') {
    return '<span class="chip lead-maybe" title="Interest, nothing to send yet">Warm</span>';
  }
  if (s.do_not_call) return '<span class="chip over">Asked not to be called</span>';
  if (s.visit_policy === 'no_reps') return '<span class="chip over">Does not see reps</span>';
  // Never visited is checked first. isOverdue() counts a practice nobody has
  // been to as overdue, which is right for the routing and wrong on a row:
  // every A-tier practice read "Past cadence · never visited", which is one
  // fact said twice in words that do not mean anything to the person reading
  // them. "Past cadence" is gone as a phrase — the cadence is the app's
  // business, "due a visit" is the reader's.
  if (!s.last_visit_at) return '<span class="chip">Never visited</span>';
  if (s.overdue) return '<span class="chip warn">Due a visit</span>';
  return '<span class="chip done">Current</span>';
}

// Where it is, said once. "Mason · Mason" is what you get when
// a practice's city and its zone have the same name, which is most of them.
function areaOf(s) {
  const city = (s.city || '').trim();
  const zone = (s.zone || '').trim();
  if (city && zone && city.toLowerCase() === zone.toLowerCase()) return city;
  return [city, zone || 'Unzoned'].filter(Boolean).join(' · ');
}

function render() {
  const el = document.getElementById('list');
  renderFilterChips();
  if (!SITES.length) {
    setHTML(el, '<div class="empty"><p>Nothing matches that.</p>'
      + '<button class="btn ghost" id="clearAll">Clear the filters</button></div>');
    const c = document.getElementById('clearAll');
    if (c) c.onclick = clearFilters;
    return;
  }

  // A rank, not the raw score. 816 and 529 are real numbers out of the scorer
  // and they mean nothing to anybody reading them: not out of a hundred, not
  // comparable week to week, and the only thing they say — that one is above
  // another — is what the ordering already says. A rank says it in a word.
  const ranked = document.getElementById('fSort').value === ''
    || document.getElementById('fSort').value === 'score';

  setHTML(el, SITES.map((s, i) => {
    const d = daysSince(s.last_visit_at);
    const mark = s.lead === 'lead' ? ' is-lead' : s.lead === 'maybe' ? ' is-maybe' : '';
    return `<button class="arow${mark}" data-open="${s.id}">
      <span class="chip ${s.tier.toLowerCase()}" title="Tier ${s.tier}">${s.tier}</span>
      <span class="nm"><strong>${esc(tidyName(s.name))}</strong>
        <small>${[
    esc(areaOf(s)),
    esc(mixSummary(s)),
    therapySplit(s) ? `${therapySplit(s)} splitting` : null,
    catShort(s.dom_category),
  ].filter(Boolean).join(' · ')}</small></span>
      <span class="sstat">${statusChip(s)}
        <small>${d == null ? '' : `visited ${plural(d, 'day')} ago`}</small></span>
      ${ranked ? `<span class="rank"><b>#${i + 1}</b><small>priority</small></span>` : ''}
    </button>`;
  }).join('') + (MATCHED > SITES.length
    ? `<button class="more" id="more">Show more — ${MATCHED - SITES.length} left</button>` : ''));
  const m = document.getElementById('more');
  if (m) {
    m.onclick = async () => {
      m.disabled = true;
      setText(m, 'Loading…');
      try { await loadMore(); } catch (e) { m.disabled = false; toast(e.message); }
    };
  }
}

// ----------------------------------------------------------- the filters ---
//
// All six are still here and still do what they did; they are behind one
// button, and what they are set to is said in chips you can take off one at a
// time rather than by reading six dropdowns to find the one that is not on
// "All".
const FILTER_IDS = ['fZone', 'fCluster', 'fCity', 'fVisited', 'fSpec', 'fTherapy', 'fOpp', 'fTier', 'fSort'];
const DEFAULT_SORT = 'score';

function activeFilters() {
  const out = [];
  for (const id of FILTER_IDS) {
    const el = document.getElementById(id);
    if (!el || !el.value) continue;
    if (id === 'fSort' && el.value === DEFAULT_SORT) continue;
    const label = el.options[el.selectedIndex].textContent.trim();
    out.push({ id, label });
  }
  return out;
}

function renderFilterChips() {
  const box = document.getElementById('filterChips');
  const n = document.getElementById('fN');
  if (!box) return;
  const on = activeFilters();
  if (n) setText(n, on.length ? ` · ${on.length}` : '');
  setHTML(box, on.map((f) => `<button class="fchip" data-unfilter="${f.id}">
    ${esc(f.label)}<span aria-hidden="true">×</span></button>`).join('')
    + (on.length > 1 ? '<button class="link" data-unfilter="all">Clear all</button>' : ''));
}

function clearFilters() {
  for (const id of FILTER_IDS) {
    const el = document.getElementById(id);
    if (el) el.value = id === 'fSort' ? DEFAULT_SORT : '';
  }
  reload(true);
}

// The panel lives in the page on a desk and in a sheet on a phone. It is the
// same six <select> elements moved, not a second copy of them, so whatever is
// chosen is chosen in both places and nothing has to be kept in step.
function openFilters() {
  const panel = document.getElementById('filterPanel');
  const slot = document.getElementById('filterSlot');
  if (!panel || !slot) return;
  openSheet(`<h3>Filters</h3>
    <p class="sub">Everything here narrows the list. Search is outside, where it is quicker
      to reach.</p>
    <div id="filterHome"></div>
    <div class="sheet-actions">
      <button class="btn ghost" id="fClear">Clear all</button>
      <button class="btn blue" id="fDone">Show the list</button>
    </div>`);
  document.getElementById('filterHome').appendChild(panel);
  const home = () => { slot.appendChild(panel); closeSheet(); };
  document.getElementById('fDone').onclick = home;
  document.getElementById('fClear').onclick = () => { clearFilters(); home(); };
  // Closing the sheet any other way — the scrim, Escape — must put the panel
  // back too, or the next render finds six missing dropdowns.
  const scrim = document.getElementById('scrim');
  if (scrim) {
    scrim.addEventListener('click', function putBack(e) {
      if (e.target !== scrim) return;
      scrim.removeEventListener('click', putBack);
      slot.appendChild(panel);
    });
  }
}

document.addEventListener('click', (e) => {
  const un = e.target.closest('[data-unfilter]');
  if (!un) return;
  if (un.dataset.unfilter === 'all') return clearFilters();
  const el = document.getElementById(un.dataset.unfilter);
  if (el) { el.value = un.dataset.unfilter === 'fSort' ? DEFAULT_SORT : ''; reload(true); }
});

/** Reopen the practice sheet after a correction, so every row re-reads. */

document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-open]');
  if (t) openSite(Number(t.dataset.open));
});

// Filled from the first page's facets, and left alone afterwards so the
// rep's current choice survives a reload.
function fillSpecialties(list) {
  const el = document.getElementById('fSpec');
  if (el.dataset.filled === String(list.length)) return;
  const keep = el.value;
  setHTML(el, '<option value="">All specialties</option>' +
    list.map((x) => `<option>${esc(x)}</option>`).join(''));
  el.value = keep;
  el.dataset.filled = String(list.length);
}

// Towns, biggest first, with how many practices are in each.
//
// Biggest first rather than alphabetical because the question behind this
// filter is almost always "show me the town I am working today", and three
// towns hold most of the book. Keeps the current choice across a refill for
// the same reason the specialties do: an option must not move under somebody
// who has just used it.
function fillCities(list) {
  const el = document.getElementById('fCity');
  if (!el || el.dataset.filled === String(list.length)) return;
  const keep = el.value;
  setHTML(el, '<option value="">All towns</option>' +
    list.map((c) => `<option value="${esc(c.name)}">${esc(c.name)} (${c.n})</option>`).join(''));
  el.value = keep;
  el.dataset.filled = String(list.length);
}

(async function init() {
  if (!await boot()) return;
  OUTCOMES = await api.get('/api/outcomes');
  const [zones, therapies, clusters] = await Promise.all([
    api.get('/api/zones'), api.get('/api/therapies'),
    // A database that has never had a cluster rebuild simply shows no
    // clusters in the list; it is not an error and must not stop the page.
    api.get('/api/clusters').catch(() => ({ clusters: [] })),
  ]);
  setHTML(document.getElementById('fZone'), '<option value="">All zones</option>' +
    zones.map((z) => `<option>${esc(z.name)}</option>`).join(''));
  const cl = (clusters && clusters.clusters) || [];
  setHTML(document.getElementById('fCluster'), '<option value="">All clusters</option>' +
    // The code first, because that is what tells two Cincinnati clusters
    // apart at a glance in a list of forty-five. The town stays after it:
    // the code is a handle, not a replacement for knowing where you are.
    cl.map((c) => `<option value="${c.id}">${c.code ? `${esc(c.code)} · ` : ''}${
  esc(c.label)} (${c.n_sites})</option>`).join(''));
  THERAPIES = therapies;
  setHTML(document.getElementById('fTherapy'), `<option value="">Any ${T.product}</option>` +
    THERAPIES.filter((t) => t.providers > 0)
      .map((t) => `<option value="${esc(t.code)}">${esc(t.name)} (${t.sites})</option>`).join(''));
  ['q', ...FILTER_IDS].forEach((id) =>
    document.getElementById(id).addEventListener('input', () => {
      // A stage carried in from the dashboard is dropped as soon as anybody
      // filters by hand. Leaving it applied invisibly underneath a filter
      // nobody can see is how a list gets a reputation for being wrong.
      if (STAGE_FILTER) {
        STAGE_FILTER = '';
        const note = document.getElementById('stageNote');
        if (note) note.remove();
      }
      reload(true);
    }));
  document.getElementById('btnFilters').onclick = openFilters;
  // The specialty list arrives with the first page, as a facet. It used to be
  // distilled from a second, complete copy of the site list that was thrown
  // away immediately afterwards.
  await reload(true);

  // Arriving from somewhere that already knows which practice it means — the
  // calendar links straight at one, and so does anything else that names a
  // site. openSite fetches by id, so it works whether or not that practice is
  // in the list the filters happen to be showing.
  const want = new URLSearchParams(location.search).get('open');
  if (want && /^\d+$/.test(want)) {
    // Used, so it comes out of the address bar: closing the sheet and
    // reloading should leave you on the list, not open it again.
    history.replaceState(null, '', location.pathname);
    openSite(Number(want)).catch((e) => toast(e.message));
  }

  // Adding a practice. Only for people who can edit them; a rep seeing the
  // button and getting a 403 is worse than not seeing it.
  const add = document.getElementById('btnAddSite');
  if (add && can('sites:write')) {
    add.hidden = false;
    add.onclick = () => addSiteSheet();
  }

  // The practice sheet lives in site-sheet.js now and does not know this list
  // exists. When a correction lands it says so and this listens; a page with
  // no list on it — Chat, say — hears the same event and ignores it.
  document.addEventListener('site:changed', () => {
    reload(true, { keep: true }).catch(() => {});
  });

  // The list reflects calls and visits logged by other people — the coloured
  // edges, the days-since counts, the priority order — so it refreshes itself
  // rather than going stale under somebody deciding where to drive.
  // The whole site list is the heaviest payload in the app and the slowest
  // thing to change: a practice is added or edited a few times a week.
  // Refresh without shortening the list under the reader.
  live(() => reload(true, { keep: true }), { every: 30000 });
})().catch((e) => {
  setHTML(document.getElementById('sub'), '<div class="err">' + esc(e.message) + '</div>');
});

// ---- which patches matter, in order --------------------------------------
//
// Set by hand, because nothing in the data settles it. The map's existing
// green-to-red is coverage — how much of a cluster a rep has got round —
// which answers "have we been" and not "does it matter".
//
// Most clusters stay unranked and that is deliberate: ranking forty to get a
// colour on the map would be a chore and everything after the first handful
// would be noise. Unranked draws grey and sorts last.

let CL_ALL = [];        // every cluster, as the server last sent it
let CL_ORDER = [];      // the ids currently in the ranked list, in order
let CL_SAVED = [];      // what the server has, to tell dirty from clean

// rankColour lives in common.js: the swatch here and the ring on the map
// have to be the same colour by construction, not by coincidence.

function clRow(c, pos, total) {
  const colour = rankColour(pos, total);
  const facts = [
    `${c.live_sites} ${c.live_sites === 1 ? 'practice' : 'practices'}`,
    c.a_sites ? `${c.a_sites} tier A` : null,
    c.last_visit_at ? `seen ${fmtDate(c.last_visit_at)}` : 'never visited',
  ].filter(Boolean).join(' · ');
  return `<li draggable="true" data-cid="${c.id}">
    <span class="grip" aria-hidden="true">⠿</span>
    <span class="pos">${pos == null ? '—' : pos}</span>
    <span class="swatch" style="color:${colour};background:${colour}"></span>
    <span class="nm">${esc(c.label)}</span>
    <span class="facts">${esc(facts)}</span>
    ${c.rank_note ? `<span class="note">${esc(c.rank_note)}</span>` : ''}
    <button class="mv" type="button" data-clup="${c.id}"
      aria-label="${pos == null
    ? `Add ${esc(c.label)} to the order`
    : `Move ${esc(c.label)} up`}"${pos === 1 ? ' disabled' : ''}>↑</button>
    <button class="mv" type="button" data-cldn="${c.id}"
      aria-label="Move ${esc(c.label)} down"${pos === total || pos == null ? ' disabled' : ''}>↓</button>
  </li>`;
}

function clPaint() {
  const byId = new Map(CL_ALL.map((c) => [c.id, c]));
  const ranked = CL_ORDER.map((id) => byId.get(id)).filter(Boolean);
  const rest = CL_ALL.filter((c) => !CL_ORDER.includes(c.id));

  setHTML(document.getElementById('clRanked'),
    ranked.length
      ? ranked.map((c, i) => clRow(c, i + 1, ranked.length)).join('')
      : '<li style="color:var(--muted);font-style:italic">Nothing ranked yet. Press ↑ on any cluster below to add it, or drag it up.</li>');
  setHTML(document.getElementById('clRest'),
    rest.length ? rest.map((c) => clRow(c, null, ranked.length)).join('')
      : '<li style="color:var(--muted);font-style:italic">Every cluster is ranked.</li>');

  const dirty = JSON.stringify(CL_ORDER) !== JSON.stringify(CL_SAVED);
  document.getElementById('clSave').disabled = !dirty;
  document.getElementById('clReset').disabled = !dirty;
  setText(document.getElementById('clRankSub'),
    `${CL_ALL.length} clusters · ${ranked.length} ranked${dirty ? ' · unsaved' : ''}`);
}

async function clLoad() {
  let r;
  try {
    r = await api.get('/api/clusters/ranked');
  } catch (err) {
    setText(document.getElementById('clRankSub'), err.message);
    return;
  }
  CL_ALL = r.clusters || [];
  CL_SAVED = CL_ALL.filter((c) => c.rank != null)
    .sort((a, b) => a.rank - b.rank).map((c) => c.id);
  CL_ORDER = [...CL_SAVED];
  clPaint();
}

function clMove(id, delta) {
  const i = CL_ORDER.indexOf(id);
  if (i === -1) {
    // Coming up out of the unranked list: joins at the bottom of the order.
    if (delta < 0) { CL_ORDER.push(id); clPaint(); }
    return;
  }
  const j = i + delta;
  if (j < 0) return;
  if (j >= CL_ORDER.length) {
    // Dropping off the bottom means unranked again, which is how a cluster
    // leaves the list without a separate control for it.
    CL_ORDER.splice(i, 1);
  } else {
    CL_ORDER.splice(j, 0, CL_ORDER.splice(i, 1)[0]);
  }
  clPaint();
}

// Dragging, with the buttons above as the way that works without a mouse.
// A list of forty rows is painful to drag end to end, so most of the work
// is expected to be the arrows and the fact that nearly everything can stay
// unranked.
let CL_DRAG = null;

function clWire() {
  const panel = document.getElementById('sv-clusters');
  if (!panel) return;

  panel.addEventListener('click', async (e) => {
    const up = e.target.closest('[data-clup]');
    if (up) return clMove(Number(up.dataset.clup), -1);
    const dn = e.target.closest('[data-cldn]');
    if (dn) return clMove(Number(dn.dataset.cldn), 1);

    if (e.target.closest('#clReset')) { CL_ORDER = [...CL_SAVED]; return clPaint(); }

    if (e.target.closest('#clSave')) {
      const btn = document.getElementById('clSave');
      btn.disabled = true;
      try {
        await api.put('/api/clusters/ranked', { order: CL_ORDER });
        CL_SAVED = [...CL_ORDER];
        toast('Order saved');
        clPaint();
      } catch (err) { toast(err.message); btn.disabled = false; }
    }
  });

  panel.addEventListener('dragstart', (e) => {
    const li = e.target.closest('li[data-cid]');
    if (!li) return;
    CL_DRAG = Number(li.dataset.cid);
    li.classList.add('dragging');
    e.dataTransfer.effectAllowed = 'move';
    // Firefox will not start a drag without something on the transfer.
    try { e.dataTransfer.setData('text/plain', String(CL_DRAG)); } catch (_) { /* ignore */ }
  });
  panel.addEventListener('dragend', () => {
    CL_DRAG = null;
    for (const el of panel.querySelectorAll('.dragging,.over')) {
      el.classList.remove('dragging', 'over');
    }
  });
  panel.addEventListener('dragover', (e) => {
    const li = e.target.closest('li[data-cid]');
    if (!li || CL_DRAG == null) return;
    e.preventDefault();
    for (const el of panel.querySelectorAll('.over')) el.classList.remove('over');
    li.classList.add('over');
  });
  panel.addEventListener('drop', (e) => {
    const li = e.target.closest('li[data-cid]');
    if (!li || CL_DRAG == null) return;
    e.preventDefault();
    const onto = Number(li.dataset.cid);
    if (onto === CL_DRAG) return;
    const from = CL_ORDER.indexOf(CL_DRAG);
    if (from !== -1) CL_ORDER.splice(from, 1);
    const at = CL_ORDER.indexOf(onto);
    // Dropped on something unranked: both end up unranked, which means the
    // dragged one simply leaves the order.
    if (at === -1) { clPaint(); return; }
    CL_ORDER.splice(at, 0, CL_DRAG);
    clPaint();
  });
}

// The two ways of looking at the book.
function sitesView(which) {
  const tabs = document.getElementById('sitesView');
  if (!tabs) return;
  for (const b of tabs.querySelectorAll('[data-sview]')) {
    if (b.dataset.sview === which) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  document.getElementById('sv-list').hidden = which !== 'list';
  document.getElementById('sv-clusters').hidden = which !== 'clusters';
  if (which === 'clusters' && !CL_ALL.length) clLoad();
}

document.addEventListener('DOMContentLoaded', () => {
  const tabs = document.getElementById('sitesView');
  if (!tabs) return;
  tabs.addEventListener('click', (e) => {
    const b = e.target.closest('[data-sview]');
    if (b) sitesView(b.dataset.sview);
  });
  clWire();
});
