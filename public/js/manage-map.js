// The map page, and only the map page.
//
// This used to live in manage.js, which one script served for all four of a
// manager's pages — Assign, Map, Review and Manage. That cost more than it
// saved. Every binding in there has to tolerate its element being on another
// page, and twice in two days a piece of map setup ran on a page with no map
// and threw, which kills every control registered after it: once it blanked
// the map panel outright.
//
// The map turned out to be the clean seam. These 900 lines call nothing in
// the rest of manage.js, and the rest of manage.js called nothing in here
// except the handlers at the bottom of this file. So map.html loads this
// instead of manage.js, not alongside it: the map page no longer ships the
// 200KB of Assign, Review and Manage it never ran, and the other three pages
// no longer ship a map they never draw.
//
// Leaflet is loaded by map.html alone, so nothing else here needs it either.

// ------------------------------------------------------------------- map ---
//
// Map and Live used to be two tabs asking the same question from opposite
// ends — where is everyone, and where should they be — so they are one view
// now, with the reps down the side and whoever you pick drawn on the map.
//
// The old map coloured 240 pins on a five-band gradient and offered four more
// colour schemes in a dropdown, which meant every pin was shouting and none
// of them said what to do. This one starts on Today: the reps, their routes,
// and nothing else. The other modes answer one question each.

let MAP = null, MAP_LAYERS = null, MAP_SITES = [], MAP_CFG = null, mapLiveTimer = null;
let MAP_MODE = 'routing';
let MAP_FOCUS = null;          // rep user_id whose route is drawn
let MAP_DAYS = [];
let LIVE_ROWS = [];

// Routing is a timeline, so the map needs a date of its own: which day is
// being looked at, and the clusters with how much of each has been covered.
let MAP_DAY = null;            // YYYY-MM-DD, the day the timeline is on
let MAP_CLUSTERS = [];         // [{ id, label, lat, lng, radius_mi, site_ids, state }]
let MAP_CLUSTER_PEOPLE = [];   // who a cluster can be handed to
let MAP_RANKED = 0;            // how many clusters have a hand-set rank
// Fit the territory once, on the first draw. Refitting on every repaint would
// yank the view back every time somebody stepped a day or switched mode,
// undoing whatever they had just panned to.
let MAP_FITTED = false;
let MAP_WATCHED = false;

// How far back counts as "covered" when colouring a cluster. A month is the
// shortest window in which a tier A practice is expected round twice and a
// tier C one once, so a cluster that is green over thirty days has genuinely
// been worked rather than clipped at one end.
const CLUSTER_WINDOW_DAYS = 30;

// Green: everything in it has been seen inside the window. Amber: some of it.
// Red: none. Deliberately the same three a rep reads on their own stops.
const CLUSTER_COLOUR = { green: '#0B6E55', yellow: '#8A6A0A', red: '#C8203F', none: '#A6ADA2' };

// Three colours, each an instruction. Green: a caller says they will see a
// rep. Red: past its cadence. Grey: nothing to do here today.
const PIN = { lead: '#0B6E55', due: '#C8203F', quiet: '#A6ADA2', maybe: '#8A6A0A' };

const pinKind = (s) =>
  s.lead === 'lead' ? 'lead' : s.lead === 'maybe' ? 'maybe' : s.overdue ? 'due' : 'quiet';

const LIVE_FRESH_SECONDS = 300;

// The three states a rep's marker can be in, and the colour of each.
//
// Idle used to be #8A9187, which carried white initials at 3.2:1 — a pair of
// letters you could see were there and could not read. It is the same grey,
// darkened until the initials inside it are legible; nothing else about the
// marker changes.
function liveState(r, day) {
  // A finished day is not idleness. A rep who has done all five stops and is
  // driving home read "idle" and then "on the move" depending on whether
  // their phone had pinged lately, which told the manager nothing and looked
  // like somebody slacking in a car park.
  if (day && day.stops > 0 && day.done >= day.stops) {
    return { key: 'done', colour: '#0B6552', label: 'done, heading back' };
  }
  if (r.live_encounter_id != null) return { key: 'encounter', colour: '#0B6552', label: 'in an encounter' };
  if (r.age_seconds > LIVE_FRESH_SECONDS) return { key: 'idle', colour: '#5F6763', label: 'idle' };
  return { key: 'moving', colour: '#1F4FD8', label: 'on the move' };
}

// How long ago, for a person rather than a stopwatch. "9946 min ago" is a
// week, and nobody reads it as a week.
function agoBrief(seconds) {
  const m = Math.round(Number(seconds || 0) / 60);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} ${h === 1 ? 'hour' : 'hours'} ago`;
  return 'earlier today';
}

function initials(name) {
  return String(name || '?').trim().split(/\s+/).slice(0, 2)
    .map((w) => w[0]).join('').toUpperCase() || '?';
}

// The badge in the corner of the map.
//
// Two different things want to speak there — no map background, and no
// position for the pharmacy — and they are both true at once on a fresh
// install. Written as one paragraph the second overwrote the first, so
// whichever happened to be set last was the only one the manager ever saw,
// and the other problem was invisible. Keyed, so each says its piece once
// and both are there.
const MAP_NOTICES = new Map();

function mapNotice(key, html) {
  const el = document.getElementById('mapWarn');
  if (!el) return;
  if (html) MAP_NOTICES.set(key, html); else MAP_NOTICES.delete(key);
  el.hidden = MAP_NOTICES.size === 0;
  setHTML(el, [...MAP_NOTICES.values()].map((h) => `<span>${h}</span>`).join(''));
}

// What to put in front of a person when a request did not arrive.
//
// "Failed to fetch" and "NetworkError when attempting to fetch resource" are
// the browser talking to a programmer. Neither says the one thing worth
// knowing, which is that nothing is wrong with the app or the data.
function mapWhy(msg) {
  const m = String(msg || '');
  if (!m || /fetch|network|load failed/i.test(m)) {
    return 'Could not reach the server. The connection may have dropped.';
  }
  return m;
}

// When the map cannot be drawn at all.
//
// Everything that reaches this screen used to go to a toast: the config
// request failing, the site list failing, Leaflet itself not having loaded.
// So a manager on a bad connection got "Cannot read properties of null
// (reading 'lat')" sliding past the bottom of an empty grey rectangle, and
// nothing to do about it but reload the whole page and lose the day they had
// picked. Say what happened, over the map, with the one button that helps.
function mapFailed(why) {
  const wrap = document.querySelector('#v-map .mapwrap');
  if (!wrap) return;
  let el = document.getElementById('mapDown');
  if (!el) {
    el = document.createElement('div');
    el.id = 'mapDown';
    el.className = 'mapdown';
    wrap.appendChild(el);
  }
  el.hidden = false;
  setHTML(el, `<p><strong>Map didn't load.</strong></p><p>${esc(mapWhy(why))}</p>`
    + '<button class="btn ghost" type="button" id="mapRetry">Try again</button>');
  // onclick, not addEventListener: setHTML skips a redraw whose markup has not
  // changed, so two failures with the same message leave the same button node
  // in place — and a second listener on it would fire two retries per press.
  const btn = document.getElementById('mapRetry');
  if (btn) {
    btn.onclick = () => {
      setHTML(el, '<p>Retrying…</p>');
      loadMap().catch((e) => mapFailed(e.message));
    };
  }
}

function mapUp() {
  const el = document.getElementById('mapDown');
  if (el) el.hidden = true;
}

// A sane centre when the pharmacy has none.
//
// The coordinates are protected on the way in — a save cannot clear them —
// but a hand-edited settings row or a database the seed never ran against
// leaves them missing, and then the map threw before it drew anything. The
// practices know where they are, so use the middle of them, and say that the
// pharmacy is the thing that is missing.
function mapCentre(base) {
  if (base && Number.isFinite(Number(base.lat)) && Number.isFinite(Number(base.lng))) {
    return { lat: Number(base.lat), lng: Number(base.lng), placed: true };
  }
  const pts = MAP_SITES.filter((s) => s.lat != null && s.lng != null);
  if (!pts.length) return { lat: 39.3402, lng: -84.3998, placed: false };
  return {
    lat: pts.reduce((a, s) => a + Number(s.lat), 0) / pts.length,
    lng: pts.reduce((a, s) => a + Number(s.lng), 0) / pts.length,
    placed: false,
  };
}

async function loadMap() {
  // Leaflet is served from this app, not a CDN, so this is not a third party
  // being down — it is a half-loaded page, which happens on a flaky phone
  // connection and during the few seconds a deploy is swapping files.
  if (typeof L === 'undefined' || !L.map) {
    mapFailed('The map library did not finish loading. Reload the page.');
    return;
  }
  if (!MAP_CFG) MAP_CFG = await api.get('/api/map/config');
  if (!MAP_SITES.length) MAP_SITES = await api.get('/api/map/sites');
  mapUp();

  const centre = mapCentre(MAP_CFG.base);
  const base = MAP_CFG.base || {};
  if (!MAP) {
    // Pins stay on the SVG renderer. preferCanvas would collapse three
    // thousand pin nodes into one canvas, which sounds like the obvious win at
    // statewide volume — but the full field is already opt-in behind "Every
    // site" rather than drawn on every page load, and switching renderers
    // costs the one test that checks every pin really drew. Worth revisiting
    // with a measurement if the map itself ever becomes the complaint.
    MAP = L.map('map', { scrollWheelZoom: true, zoomControl: true })
      .setView([centre.lat, centre.lng], 10);
    const tiles = L.tileLayer(MAP_CFG.tile_url, {
      maxZoom: MAP_CFG.max_zoom, attribution: MAP_CFG.attribution,
    }).addTo(MAP);
    // Without a provider of our own the picture comes from OpenStreetMap's
    // volunteers, who block apps that lean on them. What that looks like is a
    // grid of black-and-yellow "Access blocked" squares and no explanation
    // anywhere — the pins and routes are all still there underneath, drawn by
    // this app, but the map reads as broken. Say what it is and where to fix
    // it, once, above the map.
    if (MAP_CFG.using_fallback) {
      let warned = false;
      tiles.on('tileerror', () => {
        if (warned) return;
        warned = true;
        // A badge in the corner of the map, not a paragraph above it. The
        // pins and the routes are all still correct — the only thing missing
        // is the picture underneath them, and a four-line explanation of that
        // pushing the map down the screen is worse than the missing picture.
        // The full story lives once, under Manage → Data.
        mapNotice('tiles', 'No map background — the pins are still right. '
          + (ME && ME.can && ME.can.includes('settings:write')
            ? '<a href="/manage?view=data">Set a map provider</a>'
            : 'Ask a manager to set a map provider.'));
      });
    }
    MAP_LAYERS = {
      // Under the pins, deliberately: a circle is the shape of a group and a
      // pin is a practice, and a group drawn over its own members hides them.
      clusters: L.layerGroup().addTo(MAP),
      sites: L.layerGroup().addTo(MAP),
      route: L.layerGroup().addTo(MAP),
      trail: L.layerGroup().addTo(MAP),
      live: L.layerGroup().addTo(MAP),
    };
    // the pharmacy itself — only if we know where it is. A black square in
    // the Atlantic is worse than no square.
    if (centre.placed) {
      L.marker([centre.lat, centre.lng], {
        icon: L.divIcon({
          className: '', iconSize: [18, 18],
          html: '<div style="width:16px;height:16px;border-radius:3px;background:#15171B;' +
                'border:2px solid #fff;box-shadow:0 0 0 1px rgba(0,0,0,.3)"></div>',
        }),
      }).addTo(MAP).bindPopup(
        `<div class="pin-pop"><h4>${esc(base.name || 'Home base')}</h4>`
        + `<p>${esc(base.addr || '')}</p></div>`
      );
    } else {
      mapNotice('base', "The home base's position isn't set, so the map is centred "
        + `on the ${T.offices} and route distances are wrong. `
        + (ME && ME.can && ME.can.includes('settings:write')
          ? '<a href="/manage?view=data">Set it under Data</a>'
          : 'Ask a manager to set it under Data.'));
    }
  }

  MAP_DAYS = await api.get('/api/days');
  await refreshLive();

  // Open on the obvious thing. One rep out, or one route today, and that is
  // what the manager came to look at — making them click a card first is a
  // step that has only one possible answer.
  if (MAP_FOCUS == null) {
    const out = LIVE_ROWS.filter((r) => r.lat != null);
    const todays = MAP_DAYS.filter((d) => String(d.plan_date).slice(0, 10) === MAP_CFG.today);
    if (out.length === 1) MAP_FOCUS = out[0].user_id;
    else if (!out.length && todays.length === 1) MAP_FOCUS = todays[0].user_id;
    if (MAP_FOCUS != null) paintPanel();
  }

  // The clusters and the day being looked at. Fetched once per map load
  // rather than per repaint — switching day re-runs this, switching mode
  // only repaints.
  if (!MAP_CLUSTERS.length) await loadClusters();
  paintTimeline();
  paintClusters();
  paintPins();
  // Open on the whole territory, not on whichever handful of pins happens to
  // be showing. The map used to open at a fixed zoom 10 over the pharmacy,
  // which with clusters drawn meant most of them were off the side of the
  // screen or a pixel and a half wide. A route being focused overrides this
  // further down — that is a deliberate zoom in.
  sizeMapToScreen();
  if (!MAP_WATCHED) { watchMapTop(); MAP_WATCHED = true; }
  if (!MAP_FITTED) { fitTerritory(); MAP_FITTED = true; }
  await paintFocusRoute();
  // Leaflet needs a nudge when its container was hidden at creation time
  setTimeout(() => MAP.invalidateSize(), 60);
}

// ---- who is out right now -------------------------------------------------

async function refreshLive() {
  try { LIVE_ROWS = await api.get('/api/positions') || []; } catch (e) { LIVE_ROWS = []; }
  paintLive();
  paintPanel();
  paintMapSub();
}

function paintMapSub() {
  const shown = visibleSites().length;
  const out = LIVE_ROWS.filter((r) => r.lat != null).length;
  const leads = MAP_SITES.filter((s) => s.lead === 'lead').length;
  // How much of the territory the circles are saying has been worked. This is
  // the sentence the clusters exist to make possible: two hundred individual
  // pins all look like coverage, a count of patches does not.
  // Clusters are drawn in both modes, so the coverage clause belongs in both.
  // The pin count does not: routing shows only what somebody is acting on, so
  // counting those pins says little, while on every-site it is the whole
  // point. One clause each: who is out, how much of the map has been worked,
  // and — outside routing — how much there is.
  const cover = MAP_CLUSTERS.length
    ? `${MAP_CLUSTERS.filter((c) => c.state === 'green').length}/${
      MAP_CLUSTERS.length} clusters covered` : null;
  setText(document.getElementById('mapSub'), [
    out ? `${out} rep${out === 1 ? '' : 's'} out` : 'nobody out',
    cover,
    MAP_MODE === 'routing' ? null : `${shown} site${shown === 1 ? '' : 's'}`,
    leads ? `${leads} worth a visit` : null,
  ].filter(Boolean).join(' · '));
}

// A locator ring like a phone's map: a filled dot inside a soft halo that
// breathes while the fix is fresh, and stops when it goes stale. That one
// difference tells you whether you are looking at someone or at where
// someone was twenty minutes ago.
function paintLive() {
  if (!MAP || !MAP_LAYERS) return;
  MAP_LAYERS.live.clearLayers();

  for (const r of LIVE_ROWS.filter((x) => x.lat != null && x.lng != null)) {
    const st = liveState(r);
    const stale = st.key === 'idle';

    if (r.heading_to_lat != null && r.heading_to_lng != null && !stale) {
      L.polyline([[r.lat, r.lng], [r.heading_to_lat, r.heading_to_lng]], {
        color: st.colour, weight: 2, opacity: 0.45, dashArray: '4,6',
      }).addTo(MAP_LAYERS.live);
    }

    const where = r.live_encounter_id != null
      ? `<p><b style="font-weight:550">Inside:</b> ${esc(tidyName(r.live_site_name || ''))} —
         ${plural(Math.round((r.live_elapsed_seconds || 0) / 60), 'min')} so far</p>`
      : r.heading_to_name
        ? `<p><b style="font-weight:550">Heading to:</b> ${esc(tidyName(r.heading_to_name))}${
            r.eta_minutes != null
              ? ` — ${r.eta_minutes} min, ${Number(r.distance_mi).toFixed(1)} mi out` : ''}</p>`
        : '';
    const seen = stale
      ? `last seen ${Math.round(r.age_seconds / 60)} min ago`
      : `updated ${r.age_seconds}s ago`;

    L.marker([r.lat, r.lng], {
      zIndexOffset: 1000,   // always above the site pins
      icon: L.divIcon({
        className: '',
        iconSize: [52, 52],
        iconAnchor: [26, 26],
        html: `<div class="reploc ${stale ? 'is-stale' : ''}"
                    style="--loc:${st.colour}">
                 <span class="reploc-ring"></span>
                 <span class="reploc-dot">${esc(initials(r.rep_name))}</span>
               </div>`,
      }),
    }).addTo(MAP_LAYERS.live).bindPopup(
      `<div class="pin-pop"><h4>${esc(r.rep_name)}</h4>
       <p>${st.label} · ${seen}</p>${where}</div>`
    );
  }
}

// ---- the side panel: who is out, and whose day to draw --------------------

// On a phone the side panel is a sheet from the bottom of the map, shut to a
// single line. Tapping the top of it opens it. Nothing to do on a desk, where
// it is a column and always open.
function mapSheet() {
  const el = document.getElementById('mapPanel');
  if (!el) return;
  const narrow = window.matchMedia('(max-width:760px)').matches;
  if (!narrow) { el.classList.remove('shut'); return; }
  if (!el.querySelector('.mapsheet-toggle')) {
    const b = document.createElement('button');
    b.className = 'mapsheet-toggle';
    b.setAttribute('aria-label', 'Show or hide the rep list');
    b.addEventListener('click', () => el.classList.toggle('shut'));
    el.insertBefore(b, el.firstChild);
  }
  if (!el.dataset.set) { el.classList.add('shut'); el.dataset.set = '1'; }
}
window.addEventListener('resize', () => mapSheet());

function paintPanel() {
  const el = document.getElementById('mapPanel');
  if (!el) return;
  const today = (MAP_CFG && MAP_CFG.today) || todayBiz();
  const todays = MAP_DAYS.filter((d) => String(d.plan_date).slice(0, 10) === today);
  const liveBy = new Map(LIVE_ROWS.map((r) => [r.user_id, r]));

  // every rep with a route today, plus anyone out who has no route
  const rows = [...todays.map((d) => ({ day: d, live: liveBy.get(d.user_id) || null })),
    ...LIVE_ROWS.filter((r) => !todays.some((d) => d.user_id === r.user_id))
      .map((r) => ({ day: null, live: r }))];

  const card = ({ day, live }) => {
    const id = day ? day.user_id : live.user_id;
    const name = day ? day.rep_name : live.rep_name;
    const st = live ? liveState(live, day) : null;
    const on = MAP_FOCUS === id;
    return `<button class="repcard ${on ? 'on' : ''}" data-focus="${id}">
      <span class="repcard-top">
        <span class="repdot" style="background:${st ? st.colour : '#C6CCC2'}"></span>
        <strong>${esc(name)}</strong>
        ${day ? `<span class="chip">${day.done}/${day.stops}</span>` : ''}
      </span>
      <span class="repcard-sub">${
        st ? esc(st.label) + (st.key === 'idle' ? ` · ${agoBrief(live.age_seconds)}` : '')
          : day ? 'route built, not started' : 'no route today'}</span>
      ${live && live.heading_to_name && st && st.key !== 'done'
        ? `<span class="repcard-sub">→ ${esc(live.heading_to_name)}${
            live.eta_minutes != null ? ` · ${live.eta_minutes} min out` : ''}</span>` : ''}
    </button>`;
  };

  // Days either side of today, nearest first. The list used to be sorted by
  // date descending and cut to eight, so a schedule committed a month out put
  // December at the top and buried yesterday — which is the day a manager
  // actually wants to look at. A day that has not happened reads "planned"
  // rather than "0/7", because nought of seven done is not a result.
  const dayKey = (d) => String(d.plan_date).slice(0, 10);
  const otherDays = MAP_DAYS
    .filter((d) => dayKey(d) !== today)
    .map((d) => ({ ...d, ahead: dayKey(d) > today }))
    .sort((a, b) => (a.ahead - b.ahead)
      || (a.ahead ? dayKey(a).localeCompare(dayKey(b)) : dayKey(b).localeCompare(dayKey(a))))
    .slice(0, 8);

  setHTML(el, `
    <div class="eyebrow">Today</div>
    ${rows.length ? rows.map(card).join('')
      : `<p class="sub" style="padding:4px 0 10px">Nobody is out today.
         Assign a route from the Routes tab.</p>`}
    ${MAP_FOCUS ? '<button class="link" id="mapClear">Clear the route from the map</button>' : ''}
    ${otherDays.length ? `<div class="eyebrow" style="margin-top:14px">Another day</div>
      <select id="mapDay" class="panel-select">
        <option value="">Pick a day…</option>
        ${otherDays.map((d) => `<option value="${d.user_id}|${dayKey(d)}">${
          dayKey(d)} · ${esc(d.rep_name)} · ${
          d.ahead ? `planned, ${d.stops} stop${d.stops === 1 ? '' : 's'}`
                  : `${d.done}/${d.stops}`}</option>`).join('')}
      </select>` : ''}
    <p class="footnote">A position only exists while a rep has their route open.
      An empty list means nobody is out, not that tracking is broken.</p>`);
  mapSheet();
}

// ---- clusters -------------------------------------------------------------
//
// A circle round each group of practices that would be driven together, filled
// by how much of it has been covered in the last month. The point is that a
// manager can see at a glance which patches of the territory are being worked
// and which are not, which a field of individual pins cannot show: two hundred
// dots all look like coverage.
//
// A circle is clickable, and what it offers is the one decision the map is
// good for — hand this whole patch to somebody.

async function loadClusters() {
  const since = new Date(Date.now() - CLUSTER_WINDOW_DAYS * 86400000)
    .toISOString().slice(0, 10);
  const r = await api.get(`/api/clusters?since=${since}`).catch(() => null);
  if (!r) { MAP_CLUSTERS = []; return; }
  MAP_CLUSTERS = r.clusters || [];
  // The ramp runs across the ranked ones only, so it spreads the full green
  // to red whether five are ranked or forty.
  MAP_RANKED = MAP_CLUSTERS.filter((c) => c.rank != null).length;
  // Only a manager can hand work out, and only a manager may read the user
  // list — so an owner never asks for it and never sees a 403 in the console.
  if (can('plan:write') && !MAP_CLUSTER_PEOPLE.length) {
    MAP_CLUSTER_PEOPLE = (await api.get('/api/users').catch(() => []))
      .filter((u) => u.active && ['rep', 'manager'].includes(u.role));
  }
}

/**
 * Tell the stylesheet where the map actually starts.
 *
 * On a phone the map is sized to fill what is left of the screen, and what is
 * left depends on whether the title, the mode pills or the day timeline wrap —
 * which a fixed number in CSS cannot know. Guessing made the map taller than
 * the viewport, so the page scrolled and the bottom sheet appeared to sit over
 * a map you had to scroll to find.
 */
// The map's height is CSS now — a flex column that fills the screen — so
// there is nothing to compute here. What is left is telling Leaflet its box
// changed, which it cannot work out for itself.
function sizeMapToScreen() {
  if (MAP) setTimeout(() => MAP.invalidateSize(), 60);
}
window.addEventListener('resize', sizeMapToScreen);
// The day strip appears after the map is built and the subtitle wraps to two
// lines on a narrow phone. Both change the map's height, and a Leaflet map
// that is not told goes grey down one edge.
function watchMapTop() {
  if (typeof ResizeObserver !== 'function') return;
  const wrap = document.querySelector('.mapwrap');
  if (!wrap) return;
  new ResizeObserver(() => sizeMapToScreen()).observe(wrap);
}

/** The whole territory in view, which is what the map opens on. */
function fitTerritory() {
  if (!MAP || !MAP_CLUSTERS.length) return;
  const pts = MAP_CLUSTERS
    .filter((c) => c.lat != null && c.lng != null)
    .map((c) => [c.lat, c.lng]);
  if (pts.length > 1) MAP.fitBounds(L.latLngBounds(pts).pad(0.12));
}


// Who the practices in a cluster belong to.
//
// A cluster is not assigned to anybody in its own right — the practices are,
// one at a time, and a cluster is just a shape drawn round them. So the
// honest answer is whatever the members say, and when they disagree the
// popup says so rather than picking a winner. A split cluster is usually a
// mistake worth seeing: the whole point of grouping them is that one person
// drives them together.
function clusterOwners(sites) {
  const by = new Map();
  for (const s of sites) {
    const name = s.assigned_name || null;
    by.set(name, (by.get(name) || 0) + 1);
  }
  const named = [...by.entries()].filter(([n]) => n)
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]));
  const loose = by.get(null) || 0;
  if (!named.length) return 'Nobody is assigned to these yet';
  if (named.length === 1 && !loose) return `All assigned to ${esc(named[0][0])}`;
  return `Assigned to ${named.map(([n, c]) => `${esc(n)} (${c})`).join(', ')}`
    + (loose ? `, ${loose} to nobody` : '');
}

// How long since somebody was in the door, in the fewest words that are true.
function lastSeen(site) {
  if (!site.last_visit_at) return 'never visited';
  const days = Math.floor((Date.now() - new Date(site.last_visit_at).getTime()) / 86400000);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  return `${days}d ago`;
}

// The practices in a cluster, overdue first.
//
// Overdue first because the list is read in the car: the reason to open a
// cluster is to decide where to go, and a name that is due is worth more at
// the top than alphabetical order is anywhere.
function clusterList(sites) {
  if (!sites.length) return `<p class="sub">No ${T.offices} in this group.</p>`;
  const sorted = [...sites].sort((a, b) =>
    (Number(!!b.overdue) - Number(!!a.overdue))
    || String(a.name || '').localeCompare(String(b.name || '')));
  return `<ul class="clu-list">${sorted.map((s) => `<li${s.overdue ? ' class="due"' : ''}>
      <span class="clu-name">${esc(s.name)}</span>
      <span class="clu-meta">${esc(s.city || '')}${s.city ? ' · ' : ''}${lastSeen(s)}</span>
    </li>`).join('')}</ul>`;
}

// The key, built from the same constants the map paints with so the two
// cannot disagree. The rank row reads off the live ranked count, because the
// ramp is relative: with three clusters ranked, #3 is full red; with twenty,
// #3 is still green. A fixed legend would be wrong half the time.
function keyHtml() {
  const sw = (colour, ring) => `<span class="kw" style="${ring
    ? `border:3px solid ${colour}` : `background:${colour}`}"></span>`;
  const row = (mark, name, what) =>
    `<div class="kr">${mark}<b>${name}</b><span>${what}</span></div>`;

  const rank = MAP_RANKED >= 2
    ? [row(sw(rankColour(1, MAP_RANKED), true), 'Top of the order', 'rank 1'),
      ...(MAP_RANKED >= 3 ? [row(sw(rankColour(Math.ceil(MAP_RANKED / 2), MAP_RANKED), true),
        'Middle', `rank ${Math.ceil(MAP_RANKED / 2)}`)] : []),
      row(sw(rankColour(MAP_RANKED, MAP_RANKED), true), 'Bottom of the order',
        `rank ${MAP_RANKED} — last of ${MAP_RANKED} ranked, not necessarily bad`)].join('')
    : `<div class="kr"><span class="kw" style="border:1.5px solid ${
      CLUSTER_COLOUR.none}"></span><b>Not ranked yet</b><span>rank the clusters in
      Sites &gt; Clusters and the rings run green to red</span></div>`;

  return `
    <div class="sheet-head">
      <h3>What the colours mean</h3>
      <button class="sheet-x" id="keyX" type="button" aria-label="Close">&times;</button>
    </div>
    <div class="mapkey-body">
    <p class="keyhead">Circle outline — how much the patch matters</p>
    ${rank}
    ${row(sw(CLUSTER_COLOUR.none, true), 'Grey', 'unranked')}
    <p class="keyhead">Circle fill — whether a rep has been, on the day shown</p>
    ${row(sw(CLUSTER_COLOUR.green), 'Green', `every ${T.office} visited`)}
    ${row(sw(CLUSTER_COLOUR.yellow), 'Amber', 'some visited')}
    ${row(sw(CLUSTER_COLOUR.red), 'Red', 'none visited')}
    <p class="keyhead">Pins — one ${T.office}</p>
    ${row(sw(PIN.lead), 'Prospect', 'a caller says they will see a rep')}
    ${row(sw(PIN.maybe), 'Maybe', 'a soft yes')}
    ${row(sw(PIN.due), 'Due', 'past its cadence')}
    ${row(sw(PIN.quiet), 'Quiet', 'nothing to do here today')}
    <p class="keyhead">Rep markers</p>
    ${row(sw('#1F4FD8'), 'On the move', 'pinged in the last 5 minutes')}
    ${row(sw('#0B6552'), 'In an encounter', 'also: done, heading back')}
    ${row(sw('#5F6763'), 'Idle', 'no ping for over 5 minutes')}
    </div>`;
}

function openKey() {
  openSheet(keyHtml());
  const x = document.getElementById('keyX');
  if (x) x.onclick = closeSheet;
}

function paintClusters() {
  if (!MAP_LAYERS || !MAP_LAYERS.clusters) return;
  MAP_LAYERS.clusters.clearLayers();
  // Drawn in both modes. The circles answer "which patches matter and which
  // have been worked", and that question does not stop being worth asking
  // because you are looking at every pin — seeing the whole field inside the
  // ranked rings is the point of asking for them here.
  if (!MAP_CLUSTERS.length) return;

  const assignable = can('plan:write') && MAP_CLUSTER_PEOPLE.length;
  for (const c of MAP_CLUSTERS) {
    if (c.lat == null || c.lng == null) continue;
    // Two questions, one circle. The ring says whether this patch matters —
    // the hand-set order from Sites > Clusters, green at the top of that
    // list to red at the bottom, grey when nobody has ranked it. The fill
    // stays what it always was: how much of the cluster a rep has got round
    // this cycle. Overloading the ring and losing coverage would have traded
    // one signal for another; this keeps both.
    const coverage = CLUSTER_COLOUR[c.state] || CLUSTER_COLOUR.none;
    const ring = c.rank != null ? rankColour(c.rank, MAP_RANKED) : CLUSTER_COLOUR.none;
    // A cluster of one has no radius, so give it enough to be a target rather
    // than an invisible ring round a single pin.
    const metres = Math.max(Number(c.radius_mi) || 0, 0.25) * 1609.34;
    const circle = L.circle([c.lat, c.lng], {
      radius: metres,
      color: ring,
      // A ranked cluster draws a heavier ring: at 1.5px the ramp between
      // neighbouring ranks is too thin a line to read against the map.
      weight: c.rank != null ? 3 : 1.5,
      opacity: 0.9,
      fillColor: coverage,
      fillOpacity: 0.10,
      dashArray: c.state === 'green' ? null : '4,4',
      // Named, so a thing counting cluster circles can count cluster circles.
      // The map draws other vectors — routes, rep positions — and a test that
      // counted every shape on it failed whenever a suite that ran earlier
      // left one behind, which looked like this feature breaking and was not.
      className: 'clu-circle',
    }).addTo(MAP_LAYERS.clusters);

    const pick = assignable
      ? `<label class="pin-assign"><span>Give this cluster to</span>
          <select data-cluster-to="${c.id}">
            <option value="">nobody yet</option>
            ${MAP_CLUSTER_PEOPLE.map((u) =>
    `<option value="${u.id}">${esc(u.name)}</option>`).join('')}
          </select></label>`
      : '';
    // The members, by id, out of the list the map already has. No request:
    // opening a circle should not wait on the network, least of all on a
    // phone in a car park.
    const ids = new Set(c.site_ids || []);
    const mine = MAP_SITES.filter((s) => ids.has(s.id));

    circle.bindPopup(`<div class="pin-pop clu-pop"><h4>${esc(c.label)}</h4>
      ${c.rank != null
    ? `<p class="clu-rank"><b>#${c.rank} of ${MAP_RANKED}</b> by importance${
      c.rank_note ? ` — ${esc(c.rank_note)}` : ''}</p>`
    : '<p class="clu-rank">Not ranked</p>'}
      <p>${countOf(c.total || c.n_sites || 0, 'office')} · ${c.done || 0} visited in the
         last ${CLUSTER_WINDOW_DAYS} days</p>
      <p class="clu-who">${clusterOwners(mine)}</p>
      ${clusterList(mine)}
      ${pick}</div>`, { maxHeight: 320, minWidth: 240 });
  }
}

/** Hand every practice in a cluster to one person, on the day being shown. */
async function assignCluster(clusterId, userId) {
  const c = MAP_CLUSTERS.find((x) => String(x.id) === String(clusterId));
  if (!c || !c.site_ids || !c.site_ids.length) { toast('That cluster is empty.'); return; }
  const who = MAP_CLUSTER_PEOPLE.find((u) => String(u.id) === String(userId));
  if (!who) return;
  if (!confirm(`Put all ${c.site_ids.length} ${T.offices} in ${c.label} on ${who.name}'s`
    + ` route for ${fmtDate(MAP_DAY)}?`)) return;
  try {
    const r = await api.post('/api/plan/by-sites', {
      user_id: Number(userId),
      date: MAP_DAY,
      site_ids: c.site_ids,
      append: true,
    });
    toast(r.skipped
      ? `${r.added} of ${c.label} given to ${who.name} — ${r.skipped} cannot be visited`
      : `${c.label} given to ${who.name}`);
    MAP.closePopup();
    await loadMap();
  } catch (e) { toast(e.message); }
}

document.addEventListener('change', (e) => {
  const sel = e.target.closest('[data-cluster-to]');
  if (!sel || !sel.value) return;
  assignCluster(sel.dataset.clusterTo, sel.value);
});

// ---- the day timeline -----------------------------------------------------
//
// Routing shows a day, and which day is a choice. The old mode was called
// "Today" and could only ever be today, so "is Thursday covered" — the one
// question a manager asks of a map — had no answer on it.
const MAP_TIMELINE_DAYS = 14;

function paintTimeline() {
  const bar = document.getElementById('mapTime');
  if (!bar) return;
  // Shown in both modes. It used to be routing-only, which was right while
  // the circles were too: the day drives the coverage fill, so now that the
  // circles are drawn over every-site as well, hiding the day control there
  // would colour them from a date nobody could see or change.
  bar.hidden = false;
  const today = (MAP_CFG && MAP_CFG.today) || todayBiz();
  if (!MAP_DAY) MAP_DAY = today;
  // A week behind and a week ahead of whatever is selected, so stepping off
  // either end keeps working without a date picker.
  const start = new Date(Date.parse(`${MAP_DAY}T12:00:00Z`)
    - Math.floor(MAP_TIMELINE_DAYS / 2) * 86400000);
  const days = [];
  for (let i = 0; i < MAP_TIMELINE_DAYS; i++) {
    const d = new Date(start.getTime() + i * 86400000).toISOString().slice(0, 10);
    days.push(d);
  }
  const dow = (d) => new Date(`${d}T12:00:00Z`)
    .toLocaleDateString(undefined, { weekday: 'short', timeZone: 'UTC' });
  const dom = (d) => Number(d.slice(8, 10));
  setHTML(document.getElementById('mtDays'), days.map((d) => `
    <button class="tday${d === MAP_DAY ? ' on' : ''}${d === today ? ' today' : ''}"
      data-day="${d}" aria-current="${d === MAP_DAY}">
      <span class="dw">${esc(dow(d))}</span><span class="dn">${dom(d)}</span></button>`).join(''));
  // And scrolled to, not merely present.
  //
  // The selected day is in the middle of the strip in the markup, which is
  // enough on a desktop where the whole fortnight fits. On a phone the strip
  // is a horizontal scroller that starts at its left edge — so it opened on
  // a week last Friday with today off the right-hand side, and the first
  // thing a rep had to do was scroll sideways to find the day they were
  // standing in.
  const strip = document.getElementById('mtDays');
  const sel = strip && strip.querySelector('.tday.on');
  if (strip && sel && strip.scrollWidth > strip.clientWidth) {
    // Centred where there is room on both sides, and clamped at the ends so
    // the first or last day does not sit against the edge of the screen.
    strip.scrollLeft = Math.max(0, Math.min(
      strip.scrollWidth - strip.clientWidth,
      sel.offsetLeft - (strip.clientWidth - sel.offsetWidth) / 2,
    ));
  }
  sizeMapToScreen();          // the strip has just changed the height above the map
}

function stepDay(by) {
  MAP_DAY = new Date(Date.parse(`${MAP_DAY}T12:00:00Z`) + by * 86400000)
    .toISOString().slice(0, 10);
  paintTimeline();
  loadMap().catch((e) => mapFailed(e.message));
}

// ---- the pins -------------------------------------------------------------

function visibleSites() {
  if (MAP_MODE === 'all') return MAP_SITES;
  // Routing: what somebody is doing something about on the day being looked
  // at — the stops on that day's routes, plus the practices a caller has said
  // are worth the trip and which nobody has picked up yet.
  const onRoute = new Set(ROUTE_SITE_IDS);
  return MAP_SITES.filter((s) => s.lead === 'lead' || s.lead === 'maybe' || onRoute.has(s.id));
}

let ROUTE_SITE_IDS = [];

function paintPins() {
  MAP_LAYERS.sites.clearLayers();
  const sites = visibleSites();
  for (const s of sites) {
    const kind = pinKind(s);
    const approx = s.geo_source === 'zip_centroid';
    const np = therapyProviders(s) || Number(s.n_providers || 0);
    const r = kind === 'lead' ? 9 : np >= 8 ? 8 : np >= 3 ? 6 : 5;
    L.circleMarker([s.lat, s.lng], {
      radius: r,
      color: kind === 'quiet' ? '#fff' : '#fff',
      weight: kind === 'lead' ? 2.5 : 1.5,
      fillColor: PIN[kind],
      fillOpacity: kind === 'quiet' ? 0.5 : approx ? 0.6 : 0.95,
      dashArray: approx ? '2,2' : null,
    }).addTo(MAP_LAYERS.sites).bindPopup(
      `<div class="pin-pop"><h4>${esc(tidyName(s.name))}</h4>
       <p>${esc(s.addr)}, ${esc(s.city || '')} ${esc(s.zip || '')}</p>
       <div class="pop-tags">
         <span class="chip ${s.tier.toLowerCase()}">Tier ${s.tier}</span>
         ${therapyChips(s)}
         ${s.lead === 'lead' ? '<span class="chip lead-lead">worth a visit</span>' : ''}
         ${s.lead === 'maybe' ? '<span class="chip lead-maybe">warm</span>' : ''}
         ${s.overdue ? '<span class="chip over">due a visit</span>' : ''}
         ${approx ? '<span class="chip warn">approx. location</span>' : ''}
       </div>
       <p style="margin-top:6px">Tier ${esc(s.tier || '—')} ·
         ${s.last_visit_at ? 'last visit ' + fmtDate(s.last_visit_at) : 'never visited'}</p>
       <button class="btn ghost sm" data-site-history="${s.id}">Full history</button></div>`
    );
  }
  paintMapSub();

  const approx = sites.filter((x) => x.geo_source === 'zip_centroid').length;
  setText(document.getElementById('mapNote'), approx
    ? `${approx} of these sit at the centre of their ZIP code rather than the street, so `
      + 'their pin can be off by a mile and several share one spot. Fix them under '
      + 'Provider list → Site coordinates.'
    : '');
}

// ---- the route being driven ----------------------------------------------

async function paintFocusRoute(explicitDate) {
  MAP_LAYERS.route.clearLayers();
  MAP_LAYERS.trail.clearLayers();
  ROUTE_SITE_IDS = [];

  if (MAP_FOCUS == null) { paintPins(); return; }
  const date = explicitDate || (MAP_CFG && MAP_CFG.today)
    || todayBiz();

  let t;
  try { t = await api.get(`/api/timeline?user_id=${MAP_FOCUS}&date=${date}`); }
  catch (e) { paintPins(); return; }

  // A caller's day has no stops, no trail and nowhere to drive. The endpoint
  // says so in `kind`; drawing it as a route is how the map ended up reading
  // a base that was never sent.
  if (t && t.kind && t.kind !== 'route') { paintPins(); return; }

  // the whole day as planned, not only the stops already reached: a manager
  // watching at 10am wants to see where the rep is going next
  const stops = (t.stops || []).filter((s) => s.lat != null);
  ROUTE_SITE_IDS = stops.map((s) => s.site_id || s.id).filter(Boolean);

  // The driven path only earns its clutter when you are reviewing a day that
  // is over. While a rep is out, the pulsing marker already says where they
  // are, and the trail just crosses the route lines.
  const reviewing = date !== (MAP_CFG && MAP_CFG.today);
  if (reviewing && t.trail && t.trail.length > 1) {
    L.polyline(t.trail.map((p) => [p.lat, p.lng]), {
      color: '#1F4FD8', weight: 3, opacity: 0.45, dashArray: '1,6', lineCap: 'round',
    }).addTo(MAP_LAYERS.trail);
  }

  // Where the day starts and ends. The timeline sends it, but not always:
  // a caller's day comes back as a different shape (kind 'calls') with no
  // base at all, and reading through it was the "undefined is not an object"
  // error on the map. The map already knows where the pharmacy is — it
  // centred itself on it — so fall back to that, and if even that is missing
  // draw the stops without the legs home rather than nothing.
  const home = (t.base && t.base.lat != null && t.base.lng != null) ? t.base
    : ((MAP_CFG && MAP_CFG.base && MAP_CFG.base.lat != null) ? MAP_CFG.base : null);

  // Declared out here, not inside the `if`, because the fit at the bottom of
  // this function reads it too. As a `const` inside the block it was gone by
  // then, so paintFocusRoute threw ReferenceError on its last line EVERY
  // time — and loadMap catches that and raises the "Map didn't load" sheet,
  // which covers the map and swallows every click underneath it. Opening a
  // rep's route from the map took the whole screen down with it.
  // Where the day actually began, if the phone said so. A rep setting off
  // from home in Dayton is not making a round trip out of the home base, and
  // drawing it as one was why a first leg could look wrong with nothing on
  // the map to explain it.
  //
  // And it does not come back. The route ends at the last stop — the rep
  // drives home from there, which is their own time and not a leg of the
  // day. Drawing the line back to the pharmacy put a drive on the map that
  // nobody made, and made every day look twenty miles longer than it was.
  const began = (t.start && t.start.lat != null && t.start.lng != null)
    ? t.start : home;

  const pts = stops.length
    ? (began
      ? [[began.lat, began.lng], ...stops.map((s) => [s.lat, s.lng])]
      : stops.map((s) => [s.lat, s.lng]))
    : [];
  if (pts.length > 1) {
    L.polyline(pts, { color: '#15171B', weight: 2, opacity: 0.3 }).addTo(MAP_LAYERS.route);
  }

  // A marker for it, but only when it is somewhere other than the pharmacy —
  // a pin on top of a pin says nothing and hides the one underneath.
  if (t.start && t.start.lat != null && home
      && Math.abs(t.start.lat - home.lat) + Math.abs(t.start.lng - home.lng) > 0.002) {
    L.marker([t.start.lat, t.start.lng], {
      icon: L.divIcon({
        className: '', iconSize: [26, 26], iconAnchor: [13, 13],
        html: '<span class="startpin" title="Where the route started">▲</span>',
      }),
      zIndexOffset: 400,
    }).addTo(MAP_LAYERS.route)
      .bindPopup(`<div class="pin-pop"><h4>Started here</h4>
        <p>${t.start.at ? esc(fmtDateTime(t.start.at)) : 'time not recorded'}${
  t.start.source === 'manual' ? ' · entered by hand' : ' · from the phone'}</p>
        <p class="sub">The route is measured from here rather than from the
           home base, and ends at the last stop.</p></div>`);
  }

  // And where they were when they called it a day, if the phone knew.
  //
  // Worth a pin of its own rather than a line in the summary: a finishing
  // position a long way from the last stop is the thing you would want to
  // ask about, and it is invisible in a list of times.
  if (t.ended && t.ended.lat != null && t.ended.lng != null) {
    L.marker([t.ended.lat, t.ended.lng], {
      icon: L.divIcon({
        className: '', iconSize: [26, 26], iconAnchor: [13, 13],
        html: '<span class="endpin" title="Where the day ended">\u25A0</span>',
      }),
      zIndexOffset: 400,
    }).addTo(MAP_LAYERS.route)
      .bindPopup(`<div class="pin-pop"><h4>Ended the day here</h4>
        <p>${esc(fmtDateTime(t.ended.at))}</p></div>`);
  }

  const arrivedAt = new Map((t.events || [])
    .filter((e) => e.type === 'arrive').map((e) => [e.site_name, e]));

  stops.forEach((s, i) => {
    const ev = arrivedAt.get(s.name);
    const done = s.status === 'done' || !!ev;
    L.marker([s.lat, s.lng], {
      icon: L.divIcon({
        className: '', iconSize: [26, 26], iconAnchor: [13, 13],
        html: `<div class="stopnum ${done ? 'is-done' : ''}">${done ? '✓' : i + 1}</div>`,
      }),
    }).addTo(MAP_LAYERS.route).bindPopup(
      `<div class="pin-pop"><h4>${i + 1}. ${esc(tidyName(s.name))}</h4>
       <p>${done
        ? (ev ? 'Arrived ' + new Date(ev.at).toLocaleTimeString(undefined,
            { hour: 'numeric', minute: '2-digit' }) : 'Done')
        : s.status === 'skipped' ? 'Skipped' : 'Still to come'}</p></div>`
    );
  });

  paintPins();
  if (pts.length > 2) MAP.fitBounds(L.latLngBounds(pts).pad(0.18));
}

// --------------------------------------------------------------- startup ---
//
// map.html has one view and no tab nav, so there is no tab to press and
// nothing to dispatch: the page opens on the map by definition. manage.js
// reaches its views through runView(); here the whole page is the view, so
// this loads it directly.

(async function initMap() {
  if (!await boot()) return;

  // An empty place for an optional feature to add a map layer. Renders
  // nothing unless an add-on has registered into it; see RB.ext in common.js.
  RB.ext.into('ext-map-layers', 'map.layers', { page: 'map' });

  onId('mapKeyBtn', 'click', openKey);

  // the two modes, the day timeline and the rep cards all live inside the map
  onId('mapModes', 'click', (e) => {
    const b = e.target.closest('button[data-mode]');
    if (!b) return;
    MAP_MODE = b.dataset.mode;
    for (const x of document.querySelectorAll('#mapModes button')) {
      if (x === b) x.setAttribute('aria-current', 'page'); else x.removeAttribute('aria-current');
    }
    paintTimeline();
    paintClusters();
    paintPins();
  });
  onId('mtDays', 'click', (e) => {
    const b = e.target.closest('[data-day]');
    if (!b || b.dataset.day === MAP_DAY) return;
    MAP_DAY = b.dataset.day;
    paintTimeline();
    loadMap().catch((err) => mapFailed(err.message));
  });

  onId('mtPrev', 'click', () => stepDay(-7));
  onId('mtNext', 'click', () => stepDay(7));
  onId('mapPanel', 'click', (e) => {
    const f = e.target.closest('[data-focus]');
    if (f) {
      const id = Number(f.dataset.focus);
      MAP_FOCUS = MAP_FOCUS === id ? null : id;      // tapping again clears it
      paintPanel();
      paintFocusRoute().catch((err) => toast(err.message));
      return;
    }
    if (e.target.closest('#mapClear')) {
      MAP_FOCUS = null; paintPanel(); paintFocusRoute().catch(() => {});
      // Give the territory back. Focusing a route zooms to that route; taking
      // it off and leaving the view where the route happened to be is not
      // "clear", it is a map of nothing in particular.
      fitTerritory();
    }
  });
  onId('mapPanel', 'change', (e) => {
    const sel = e.target.closest('#mapDay');
    if (!sel || !sel.value) return;
    const [userId, date] = sel.value.split('|');
    MAP_FOCUS = Number(userId);
    paintPanel();
    paintFocusRoute(date).catch((err) => toast(err.message));
  });

  await loadMap().catch((e) => mapFailed(e.message));
  // positions, not just the markers: the side panel has to move too
  mapLiveTimer = setInterval(() => refreshLive().catch(() => {}), 20000);
})().catch((e) => toast(e.message));

