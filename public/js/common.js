// Shared helpers. No build step and no external packages: every asset is served
// from this origin, so a blocked CDN can never break the app.

// ---- this account's words ------------------------------------------------
//
// /api/account.js runs before this file and leaves window.RB_ACCOUNT: the
// company's name, the words it uses for what the app tracks (one business
// visits practices and talks to prescribers; another visits stores and talks
// to buyers), and its product lines. Screens say ${T.office} rather than
// naming either. The fallbacks are the defaults, for a page loaded without it.
const ACCOUNT = window.RB_ACCOUNT || {};
const T = Object.assign({
  office: 'office', offices: 'offices', Office: 'Office', Offices: 'Offices',
  contact: 'contact', contacts: 'contacts', Contact: 'Contact', Contacts: 'Contacts',
  referral: 'referral', referrals: 'referrals', Referral: 'Referral', Referrals: 'Referrals',
  product: 'product line', products: 'product lines', Product: 'Product line', Products: 'Product lines',
  a_office: 'an office', A_office: 'An office', a_contact: 'a contact', A_contact: 'A contact',
  a_referral: 'a referral', A_referral: 'A referral', a_product: 'a product line', A_product: 'A product line',
}, ACCOUNT.words || {});
const COMPANY = Object.assign({ name: 'Route Board', short: '' }, ACCOUNT.company || {});
COMPANY.short = COMPANY.short || COMPANY.name;

/** "1 office", "3 offices" — a count in this account's word. */
function countOf(n, key) {
  const one = T[key] || key;
  const many = T[`${key}s`] || `${one}s`;
  return `${n} ${Number(n) === 1 ? one : many}`;
}

/** Fill {office}, {Contacts} and the like in wording a manager wrote. */
function withTerms(text) {
  return String(text == null ? '' : text).replace(/\{([A-Za-z]+)\}/g,
    (whole, k) => (Object.prototype.hasOwnProperty.call(T, k) ? T[k] : whole));
}

// Static words in the HTML are marked <span data-t="offices">offices</span>,
// and attributes with data-t-placeholder / data-t-title / data-t-aria-label
// holding the same kind of {template}. Swapped once the page has parsed.
function applyTerms(root) {
  const r = root || document;
  r.querySelectorAll('[data-t]').forEach((el) => {
    const k = el.getAttribute('data-t');
    if (Object.prototype.hasOwnProperty.call(T, k)) el.textContent = T[k];
  });
  r.querySelectorAll('[data-t-text]').forEach((el) => {
    el.textContent = withTerms(el.getAttribute('data-t-text'));
  });
  for (const attr of ['placeholder', 'title', 'aria-label']) {
    r.querySelectorAll(`[data-t-${attr}]`).forEach((el) => {
      el.setAttribute(attr, withTerms(el.getAttribute(`data-t-${attr}`)));
    });
  }
  if (r === document && document.title) document.title = withTerms(document.title);
  if (r === document) {
    const c = document.getElementById('companyName');
    if (c && ACCOUNT.company && ACCOUNT.company.name) c.textContent = ACCOUNT.company.name;
  }
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => applyTerms());
} else {
  applyTerms();
}

// The product lines, by their internal code. Spelled out on screens — the
// code is a key, not a word anybody says.
const LINES = Array.isArray(ACCOUNT.lines) ? ACCOUNT.lines : [];
const lineOf = (c) => LINES.find((l) => l.code === c) || null;
/** The full name: "Immunology". */
const lineName = (c) => (lineOf(c) || {}).name || c;
/** The word for a sentence: "immunology". */
const lineWord = (c) => (lineOf(c) || {}).label || lineName(c);
/** Short enough for a table cell on a phone. */
const lineShort = (c) => (lineOf(c) || {}).abbr || lineWord(c);

// The debrief's and the qualifying questions' wording, as a manager set it,
// with {office} and friends filled in. dw('questions', 'met_who').
const DEBRIEF = ACCOUNT.debrief || {};
function dw(group, key, fallback) {
  const g = DEBRIEF[group] || {};
  return withTerms(g[key] != null ? g[key] : (fallback != null ? fallback : key));
}

// A page that is older than the server it is talking to.
//
// Fingerprinted asset URLs stop a stale stylesheet or script pairing with a
// fresh one, but the HTML that names them is itself the bootstrap, and a
// browser that holds on to an old copy will ask for the scripts by their old
// unversioned names and get the new ones. The result is new code running
// against markup that predates it, which fails at whichever element was added
// most recently — a dead page with a stack trace in it.
//
// Every response carries the build id. When it stops matching the one this
// page was served with, the page is out of date: reload it, once. The guard is
// per-build, so a genuine bug can never turn this into a reload loop.
const BUILD = (document.querySelector('meta[name="build"]') || {}).content || '';

// The last few failure references this browser has seen.
//
// A reference is only useful if somebody can quote it, and the moment it
// appears is a toast that slides away while the person is still reading the
// screen that broke. Kept per-tab so the Help page can hand them over when
// somebody rings for help, and kept short because an old reference leads to an
// old failure nobody is asking about.
const REFS = [];
function rememberRef(ref) {
  if (!ref || REFS.includes(ref)) return;
  REFS.unshift(ref);
  REFS.length = Math.min(REFS.length, 5);
  try { sessionStorage.setItem('rb.refs', JSON.stringify(REFS)); } catch (e) { /* private mode */ }
}
function recentRefs() {
  if (REFS.length) return REFS.slice();
  try { return JSON.parse(sessionStorage.getItem('rb.refs') || '[]'); } catch (e) { return []; }
}

function checkBuild(res) {
  noteServerToday(res.headers.get('X-Today'));
  noteServerNow(res.headers.get('X-Now'));
  return checkBuildValue(res.headers.get('X-Build'));
}

// Split out from the header so the XHR upload path can share it — fetch and
// XMLHttpRequest read response headers differently, and a stale page must be
// caught on both or the upload path becomes the one way to run old code.
function checkBuildValue(serverBuild) {
  if (!BUILD || !serverBuild || serverBuild === BUILD) return false;
  const key = 'rb.reloaded.' + serverBuild;
  try {
    if (sessionStorage.getItem(key)) return false;   // already tried; let it be
    sessionStorage.setItem(key, '1');
  } catch (e) { /* private mode: one reload is still better than a dead page */ }
  reloadFresh(serverBuild);
  return true;
}

// Reloading in a way the browser cannot answer from its own cache.
//
// location.reload() is not enough, and Safari is why. The pages are sent
// no-store, which is meant to settle it — but Safari will still hand a reload
// the copy it already has, and then the page comes back exactly as stale as it
// was. The build check above has already written its one-shot guard by then,
// so it does not try again: the tab is stuck on the old version until somebody
// knows to hold shift while they reload, which nobody does. A rep on an iPhone
// would simply keep using last week's app.
//
// A URL the cache has never seen cannot be served from the cache, so the
// reload carries the build it is going to. The parameter is taken straight
// back out of the address bar once the fresh page is running, below, so
// nobody ever sees it and no link anybody copies carries it.
function reloadFresh(serverBuild) {
  try {
    const u = new URL(location.href);
    u.searchParams.set('_b', serverBuild);
    location.replace(u.toString());
  } catch (e) {
    location.reload();
  }
}

// Take the cache-buster off the address bar. Nothing reads it — it exists only
// to make the URL different from the one in the cache — so it goes as soon as
// the page it forced is running, before anything else can copy the URL or
// store it as a start page.
(function stripBuildParam() {
  try {
    const u = new URL(location.href);
    if (!u.searchParams.has('_b')) return;
    u.searchParams.delete('_b');
    const clean = u.pathname + (u.searchParams.toString() ? `?${u.searchParams}` : '') + u.hash;
    history.replaceState(null, '', clean);
  } catch (e) { /* an address bar we cannot tidy is not worth failing over */ }
}());

// The last line of defence, for the case where the reload above has already
// been tried and the page is still old: say so in words the user can act on,
// instead of letting the script die on the first element it cannot find.
function requireDom(ids) {
  const missing = ids.filter((id) => !document.getElementById(id));
  if (!missing.length) return true;
  const main = document.querySelector('main') || document.body;
  setHTML(main, `<div class="empty"><p>This page is out of date — your browser
    is holding an old copy of it.</p><button class="btn blue" id="rbHard">Reload
    the page</button></div>`);
  const b = document.getElementById('rbHard');
  if (b) b.onclick = () => { location.href = location.pathname + '?r=' + Date.now(); };
  console.error('Stale page: missing elements', missing.join(', '));
  return false;
}

// --- reporting errors back ---------------------------------------------------
//
// A page whose JavaScript throws leaves no trace: the screen stops responding
// and nothing is logged anywhere, because it happened in the browser. So the
// page reports its own errors, gets a reference back, and shows it — the same
// reference a server failure gives, so whatever goes wrong there is always one
// short code to quote rather than a description of what the screen looked like.
//
// Capped at three per page load. A throw inside a render or a scroll handler
// fires continuously, and a page that reports every one of them is a page
// hammering the server while covered in toasts.
let REPORTED = 0;
const REPORT_MAX = 3;

function reportError(kind, info) {
  if (REPORTED >= REPORT_MAX) return;
  REPORTED += 1;
  const payload = {
    kind,
    message: String(info.message || info.reason || 'Unknown error'),
    stack: info.stack || null,
    source: info.source || null,
    line: info.line || null,
    col: info.col || null,
    page: location.pathname,
    build: BUILD,
  };
  // Raw fetch, not the api helper: that one throws on failure and bounces on a
  // 401, either of which would turn one broken page into a loop through here.
  fetch('/api/_diag/client-error', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(payload),
  }).then((r) => r.ok ? r.json() : null)
    .then((r) => {
      if (r && r.ref) { rememberRef(r.ref); toast('Something broke on this page — ref ' + r.ref); }
    })
    .catch(() => { /* nothing useful left to do from in here */ });
}

window.addEventListener('error', (e) => {
  // A failed image or script load is also an 'error' event, with no message on
  // it. Those are an asset problem, which the build check above already covers.
  if (!e.message && !e.error) return;
  reportError('error', {
    message: e.message,
    stack: e.error && e.error.stack,
    source: e.filename,
    line: e.lineno,
    col: e.colno,
  });
});

window.addEventListener('unhandledrejection', (e) => {
  const r = e.reason;
  reportError('unhandledrejection', {
    message: (r && r.message) || String(r),
    stack: r && r.stack,
  });
});

// Today, where the person is standing — not in UTC.
//
// `new Date().toISOString().slice(0,10)` is the obvious one-liner and it is
// wrong for a third of the working day: at 8pm in Ohio it is already tomorrow
// in UTC, so every date box seeded that way offered the wrong day all evening.
// 'en-CA' is the locale that formats as YYYY-MM-DD, which is what a date input
// wants.
const todayLocal = (d) => (d || new Date()).toLocaleDateString('en-CA');

// …but the machine's own clock is still only a guess at the business day, and
// a wrong one on any laptop left on UTC: after 7pm Eastern it is already
// tomorrow there. That is not a hypothetical — the dashboard told a manager
// "nobody is out today" one evening while two reps were out, because it had
// asked for tomorrow's routes.
//
// So the server stamps the business date on every response it sends, and this
// is the one every screen asks. Before the first response has come back there
// is nothing to go on but the machine, which is right for most of the day and
// is replaced the moment anything is fetched.
let SERVER_TODAY = null;
const noteServerToday = (v) => { if (v && /^\d{4}-\d{2}-\d{2}$/.test(v)) SERVER_TODAY = v; };
const todayBiz = () => SERVER_TODAY || todayLocal();

// The next day anybody is likely to drive.
//
// Tomorrow, unless tomorrow is the weekend, in which case Monday. Used as the
// default when handing a practice to somebody: today is usually already
// planned and half driven, and a date box defaulting to a day that cannot be
// changed is a date box everybody has to change.
function nextWorkingDay(from = todayBiz()) {
  const [y, m, d] = String(from).split('-').map(Number);
  const at = new Date(y, m - 1, d);
  do { at.setDate(at.getDate() + 1); } while (at.getDay() === 0 || at.getDay() === 6);
  const p = (n) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}`;
}

// And the hour, for the same reason. A caller choosing "after lunch" is
// asking about the clock on the pharmacy's wall; a laptop left on UTC thinks
// lunch finished five hours ago. Stamped on every response, so it is at worst
// as old as the last request — seconds, on a screen that refreshes every five.
let SERVER_NOW = null;
let SERVER_NOW_AT = 0;
const noteServerNow = (v) => {
  if (v && /^\d{2}:\d{2}$/.test(v)) { SERVER_NOW = v; SERVER_NOW_AT = Date.now(); }
};

/** "HH:MM" on the pharmacy's clock, carried forward since the last response. */
function timeBiz() {
  if (!SERVER_NOW) {
    const t = new Date();
    return `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
  }
  const [h, m] = SERVER_NOW.split(':').map(Number);
  const mins = h * 60 + m + Math.floor((Date.now() - SERVER_NOW_AT) / 60000);
  const wrapped = ((mins % 1440) + 1440) % 1440;
  return `${String(Math.floor(wrapped / 60)).padStart(2, '0')}:${String(wrapped % 60).padStart(2, '0')}`;
}

// --- the loading bar --------------------------------------------------------
//
// A thin line across the top of the page whenever the app is waiting on the
// network. It exists because the rep is on a phone on mobile data and a screen
// that has not changed yet is indistinguishable from one that is broken.
//
// Three decisions worth stating:
//
// It waits 150ms before showing. Most requests here finish in under 50ms, and
// a bar that flashes on every tap is worse than no bar — it reads as the app
// twitching rather than working.
//
// With nothing to measure it creeps toward 90% and stops. It never reaches the
// end on its own, because a bar that sits full while you are still waiting is
// a lie, and one that jumps to the end and back is worse.
//
// Where there is something real to measure — a file going up — it shows the
// actual percentage, then drops back to creeping once the bytes have landed
// and the server starts working. On a spreadsheet import those are two very
// different waits: a second of upload, then ten seconds of parsing.
const SHOW_AFTER_MS = 150;
let LOAD_N = 0;            // requests in flight
let LOAD_PCT = 0;
let LOAD_REAL = false;     // we have a true percentage, so stop creeping
let LOAD_CEIL = 90;        // where the creep gives up and waits
let loadShowT = null, loadCreepT = null, loadHideT = null;

function loadEl() {
  let el = document.getElementById('loadbar');
  if (!el) {
    el = document.createElement('div');
    el.id = 'loadbar';
    el.className = 'loadbar';
    el.setAttribute('role', 'progressbar');
    el.setAttribute('aria-label', 'Loading');
    setHTML(el, '<i></i>');
    document.body.appendChild(el);
  }
  return el;
}

function loadPaint() {
  const el = loadEl();
  el.firstChild.style.width = LOAD_PCT + '%';
  el.setAttribute('aria-valuenow', Math.round(LOAD_PCT));
}

function loadShow() {
  clearTimeout(loadHideT);
  const el = loadEl();
  el.classList.add('on');
  loadPaint();
  clearInterval(loadCreepT);
  loadCreepT = setInterval(() => {
    if (LOAD_REAL) return;
    // asymptotic: fast at first, never reaching the ceiling
    LOAD_PCT += (LOAD_CEIL - LOAD_PCT) * 0.12;
    loadPaint();
  }, 180);
}

function loadStart() {
  LOAD_N += 1;
  if (LOAD_N > 1) return;
  LOAD_PCT = 0;
  LOAD_REAL = false;
  LOAD_CEIL = 90;
  clearTimeout(loadShowT);
  loadShowT = setTimeout(loadShow, SHOW_AFTER_MS);
}

// A real percentage, for something whose size we know.
function loadSet(pct) {
  LOAD_REAL = true;
  LOAD_PCT = Math.max(LOAD_PCT, Math.min(99, Number(pct) || 0));
  clearTimeout(loadShowT);
  if (!loadEl().classList.contains('on')) loadShow();
  else loadPaint();
}

// The bytes are up; whatever happens next has no measurable size.
//
// The bar must not go backwards here. The upload finishes around 99% and the
// server then takes ten seconds to read the file, so the obvious move —
// dropping back to the creep's usual ceiling to leave room — would show the
// bar sliding from 99 to 90 at the exact moment the user is wondering whether
// anything is wrong. Instead the ceiling is raised above where the upload
// left off, and the creep carries on from there.
function loadUnknown() {
  LOAD_REAL = false;
  LOAD_CEIL = Math.max(LOAD_CEIL, Math.min(99, LOAD_PCT + 3));
}

function loadDone() {
  LOAD_N = Math.max(0, LOAD_N - 1);
  if (LOAD_N > 0) return;
  clearTimeout(loadShowT);
  clearInterval(loadCreepT);
  const el = document.getElementById('loadbar');
  if (!el || !el.classList.contains('on')) return;   // never showed; nothing to finish
  LOAD_PCT = 100;
  loadPaint();
  loadHideT = setTimeout(() => {
    el.classList.remove('on');
    LOAD_PCT = 0;
    loadPaint();
  }, 260);
}

const api = {
  async req(method, url, body, isForm) {
    const opts = { method, headers: {}, credentials: 'same-origin' };
    if (body !== undefined && body !== null) {
      if (isForm) opts.body = body;
      else { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    }
    // Read once, at the start, so the same answer ends the request that began
    // it — a tick that overlaps a click cannot leave the bar running.
    const quiet = QUIET > 0;
    if (!quiet) loadStart();
    let res;
    try { res = await fetch(url, opts); } catch (e) { if (!quiet) loadDone(); throw e; }
    if (!quiet) loadDone();
    if (checkBuild(res)) return new Promise(() => {});   // reloading; never settle
    // A 401 normally means the session went away, so bounce to the login page.
    // But signing in with the wrong password is also a 401, and bouncing there
    // reloads the page and swallows the reason — the user sees the fields blank
    // out and no explanation. On the sign-in and invite calls, hand the error
    // back so the page can say what happened.
    const SELF_AUTH = ['/api/login', '/api/invite/accept'];
    const bounce = !SELF_AUTH.some((p) => url.split('?')[0] === p);
    if (res.status === 401 && bounce) {
      location.href = '/login?next=' + encodeURIComponent(location.pathname);
      return null;
    }
    let data = null;
    const text = await res.text();
    if (text) { try { data = JSON.parse(text); } catch { data = { error: text }; } }
    if (!res.ok) {
      // The reference comes back on any 500, and every screen already shows
      // this message in a toast or an error box. Appending it here means the
      // code reaches the user everywhere, without touching each caller.
      const base = (data && data.error) || `Request failed (${res.status})`;
      const e = new Error(data && data.ref ? `${base} (ref ${data.ref})` : base);
      if (data && data.ref) { e.ref = data.ref; rememberRef(data.ref); }
      // Carry the rest of the refusal, not just its sentence. A server that
      // says "this needs confirming, and here is why" was telling the screen
      // something it could act on, and all of it was being thrown away except
      // the one line shown in a toast.
      e.status = res.status;
      if (data && typeof data === 'object') Object.assign(e, data, { message: e.message });
      throw e;
    }
    return data;
  },
  get(u) { return this.req('GET', u); },
  post(u, b) { return this.req('POST', u, b); },
  patch(u, b) { return this.req('PATCH', u, b); },
  put(u, b) { return this.req('PUT', u, b); },
  del(u) { return this.req('DELETE', u); },

  // Uploads go through XMLHttpRequest rather than fetch, for one reason:
  // fetch cannot report how much of a request body has been sent. A
  // spreadsheet is the only thing this app sends that is big enough to wait
  // on, and it is also the thing people are most anxious about — so it is the
  // one place the bar shows a real number instead of a guess.
  //
  // Everything else here mirrors req() deliberately: the same build check, the
  // same 401 bounce, the same error reference. Two code paths that answer
  // differently to a dead session would be a bug waiting to happen.
  form(url, fd, onPhase) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', url, true);
      xhr.withCredentials = true;
      loadStart();
      let settled = false;
      const finish = (fn, arg) => { if (settled) return; settled = true; loadDone(); fn(arg); };

      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) loadSet((e.loaded / e.total) * 100);
      };
      // The bytes have landed. Everything after this is the server reading the
      // file, which has no size to measure and on a statewide book is by far
      // the longer half of the wait.
      xhr.upload.onload = () => {
        loadUnknown();
        if (onPhase) onPhase('reading');
      };

      xhr.onload = () => {
        const build = xhr.getResponseHeader('X-Build');
        if (checkBuildValue(build)) { settled = true; return; }  // reloading; never settle
        if (xhr.status === 401) {
          location.href = '/login?next=' + encodeURIComponent(location.pathname);
          settled = true;
          return;
        }
        let data = null;
        const text = xhr.responseText;
        if (text) { try { data = JSON.parse(text); } catch { data = { error: text }; } }
        if (xhr.status < 200 || xhr.status >= 300) {
          const base = (data && data.error) || `Upload failed (${xhr.status})`;
          const err = new Error(data && data.ref ? `${base} (ref ${data.ref})` : base);
          if (data && data.ref) { err.ref = data.ref; rememberRef(data.ref); }
          err.data = data;
          return finish(reject, err);
        }
        finish(resolve, data);
      };
      xhr.onerror = () => finish(reject,
        new Error('The upload did not reach the server. Check your connection and try again.'));
      xhr.onabort = () => finish(reject, new Error('The upload was canceled.'));
      xhr.send(fd);
    });
  },
};

const esc = (s) => String(s == null ? '' : s)
  .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * Put markup in an element, unless it is already there.
 *
 * Every screen redraws itself every five seconds, and nearly every redraw
 * produces markup identical to what is already on the page — on the intake
 * screen, measured, twelve rebuilds in two ticks and twelve of them byte for
 * byte the same. `el.innerHTML = html` does not notice that. It tears the
 * whole subtree down and builds it again regardless, and the cost of that is
 * not theoretical:
 *
 *   * the screen flickers, because the browser paints the gap;
 *   * anything the person had selected is deselected mid-sentence;
 *   * focus leaves an input, so a half-typed note loses its cursor;
 *   * every CSS transition inside restarts, so chips re-animate on a page
 *     where nothing happened;
 *   * an <img> is re-attached and re-decoded, which is a layout pass.
 *
 * Comparing strings first costs a few microseconds against markup that is
 * already in memory, and turns the overwhelming majority of redraws into
 * nothing at all. The one case it cannot help is markup that genuinely
 * changed — and that one has to repaint, because it is new information.
 *
 * @returns true when the element was actually rebuilt
 */
function setHTML(el, html) {
  if (!el) return false;
  const next = html == null ? '' : String(html);
  // Two things have to match before a redraw can be skipped: the markup asked
  // for must be what was asked for last time, and the element must still hold
  // what that produced.
  //
  // The second check is what makes this safe to use anywhere, and it is not
  // an optimisation — plenty of the app changes a rendered subtree by hand
  // and relies on the next render to put it back. Ticking two follow-ups
  // unhides the "2 picked" bar and writes a count into it; what clears that
  // bar after they are assigned is the redraw finding the element no longer
  // matching and rebuilding it. Without the check the redraw is skipped,
  // because the markup it would write has not changed, and the bar stays on
  // screen with the boxes still ticked.
  //
  // The cost is that anything else which alters the subtree invalidates the
  // skip, and one of those was the tick's own restoring of an open
  // <details>: it adds an `open` attribute, so the next tick rebuilt the
  // container, which closed the foldout, which the restore reopened, once
  // every five seconds for ever. That is fixed where it belongs, by
  // re-baselining after the restore — see reopenDetails — rather than by
  // taking the guard away from everything else.
  //
  // Reading innerHTML serialises the subtree, which is cheap; it neither
  // lays out nor paints, and it is a fraction of the cost of throwing the
  // nodes away and parsing them again.
  if (el.__html === next && el.innerHTML === el.__norm) return false;
  /* the one place in the app that assigns innerHTML directly */
  el.innerHTML = next;
  el.__html = next;
  el.__norm = el.innerHTML;   // what the parser made of it, to compare next time
  return true;
}

/**
 * "I changed this subtree on purpose — take it as the new baseline."
 *
 * setHTML rebuilds whenever the element no longer holds what it last put
 * there, which is what keeps it safe. But some renders are finished *after*
 * the markup goes in: the dashboard's charts cannot be drawn until the figure
 * is in the page and has a width to measure, so sizeCharts() fills them in
 * afterwards. Without this the element would differ from its baseline for
 * ever and every tick would rebuild the whole dashboard to no purpose.
 *
 * The same applies to anything the refresh itself puts back, such as a
 * reader's open <details>: deliberate, and not a reason to rebuild.
 */
function markHTML(el) {
  if (el) el.__norm = el.innerHTML;
}

// Re-baseline every rendered ancestor of a node the app has just altered on
// purpose, so the change does not read as damage on the next tick.
function markHTMLUp(node) {
  for (let el = node; el && el !== document.body; el = el.parentElement) {
    if (typeof el.__html === 'string') markHTML(el);
  }
}

/** The same thing for a single run of text. */
function setText(el, text) {
  if (!el) return false;
  const next = text == null ? '' : String(text);
  if (el.textContent === next) return false;
  /* the one place in the app that assigns textContent directly */
  el.textContent = next;
  return true;
}

// Bind a handler to an element that may not be on this page.
//
// Several of the page scripts are shared by more than one page, so an id they
// bind is often absent. addEventListener on null throws, and a throw partway
// through a page's setup leaves every control registered after it dead with
// nothing on screen to say so — a page that looks fine and does nothing. The
// whole job of these three is that a missing id is survivable.
//
// They live here rather than in one page script because manage.js and
// manage-map.js both need them and are never loaded together, so a copy in
// each would be two copies that can drift.
const $id = (id) => document.getElementById(id);
const onId = (id, ev, fn) => { const el = $id(id); if (el) el.addEventListener(ev, fn); return el; };
const clickId = (id, fn) => onId(id, 'click', fn);

// A practice name that is not shouting.
//
// Most of the list came out of a billing extract, where names are stored in
// capitals: "AMERICAN ARTHRITIS AND RHEUMATOLOGY ASSOCIATES OH LLC". Fifty
// characters of capitals is the loudest thing on any screen it appears on,
// it reads slower than sentence case, and it wraps to three lines on a phone.
//
// Display only — the stored name is untouched, and a name that is already
// mixed case is left exactly as it was typed, because that one somebody
// confirmed by hand.
const NAME_UPPER = new Set(['LLC', 'LLP', 'PLLC', 'LP', 'INC', 'LTD', 'CO', 'PC', 'PA',
  'MD', 'DO', 'DDS', 'NP', 'PHD', 'DBA', 'USA', 'OH', 'KY', 'IN', 'UC', 'IG', 'TPN',
  'IV', 'ENT', 'GI', 'ICU', 'ER', 'II', 'III', 'NPI', 'PT', 'OT']);
const NAME_LOWER = new Set(['and', 'of', 'the', 'for', 'at', 'in', 'on', 'to', 'a', 'an', 'or']);
function tidyName(s) {
  const raw = String(s == null ? '' : s).trim();
  const letters = raw.replace(/[^A-Za-z]/g, '');
  if (letters.length < 4 || letters !== letters.toUpperCase()) return raw;
  let first = true;
  return raw.replace(/\S+/g, (word) => {
    const bare = word.replace(/[^A-Za-z.]/g, '').replace(/\./g, '');
    const was = first; first = false;
    if (NAME_UPPER.has(bare.toUpperCase())) return word.toUpperCase();
    const low = word.toLowerCase();
    if (!was && NAME_LOWER.has(bare.toLowerCase())) return low;
    return low.charAt(0).toUpperCase() + low.slice(1);
  });
}

const fmtPhone = (p) => {
  const d = String(p == null ? '' : p).replace(/\D/g, '');
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : String(p || '');
};

// Distance from the recorded address to where the rep actually stood. Feet up
// close, where the question is "were they at the door", then miles — the rest
// of the app talks in miles, and a stray kilometre reading just looks wrong.
const fmtDist = (m) => {
  const metres = Number(m);
  if (!Number.isFinite(metres)) return '';
  const feet = metres * 3.28084;
  if (feet < 1000) return Math.round(feet) + ' ft';
  return (metres / 1609.34).toFixed(1) + ' mi';
};

// Dates the way somebody says them out loud, never the way they are stored.
//
// "Wed, Nov 11" rather than "Nov 11" or "2026-11-11": the weekday is the part
// a rep or a caller actually plans around — "the eleventh" means nothing until
// you know it is a Wednesday — and it costs four characters. An ISO date on
// screen is a database leaking into the room.
// A plain YYYY-MM-DD is a DAY, not an instant, and it has to be read as one.
//
// new Date('2026-11-12') parses as midnight UTC and then renders in the
// viewer's own zone — so everywhere west of Greenwich, which is all of this
// territory, every date-only value displayed as the day before. A route
// planned for Thursday read "Wed, Nov 11" on the screen above it. Nothing
// errored and the underlying date was right, which is what made it survive:
// the only symptom was a date that was quietly wrong by one.
//
// Anything with a time in it already carries its own offset and is left alone.
const asLocalDay = (d) => {
  const s = String(d);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(d);
};

const fmtDate = (d) => (d
  ? asLocalDay(d).toLocaleDateString(undefined,
    { weekday: 'short', month: 'short', day: 'numeric' })
  : '—');
// Same, with the clock, and in lower case: "10:00 am", not "10:00 AM", which
// shouts in the middle of a sentence.
const fmtTime = (d) => (d
  ? new Date(d).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    .replace(/\s?([AP])M$/i, (m, c) => ` ${c.toLowerCase()}m`)
  : '—');
const fmtDateTime = (d) => (d ? `${fmtDate(d)} · ${fmtTime(d)}` : '—');

/**
 * When a call back is owed, written the way a caller would say it.
 *
 * A call back can carry an hour as well as a day — "after lunch" is half past
 * one, not Tuesday — so the two have to be shown together or the hour is
 * invisible everywhere except the queue that enforces it. Rows from before
 * call backs had hours fall back to the date alone.
 */
function fmtCallback(on, at) {
  if (!on && !at) return null;
  if (!at) return fmtDate(on);
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return fmtDate(on);
  return `${fmtDate(at)} at ${fmtTime(at)}`;
}
// "Nov 2026" for a month, never "2026-11".
const fmtMonth = (ym) => {
  if (!ym) return '—';
  const [y, m] = String(ym).split('-').map(Number);
  if (!y || !m) return String(ym);
  return new Date(y, m - 1, 1)
    .toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
};
// "1 minute", "2 minutes". A count and its noun in one place, because the
// alternative is a plural bug per call site — and there was one, on the
// debrief, reading "1 minutes inside".
const plural = (n, one, many) => `${n} ${Number(n) === 1 ? one : (many || `${one}s`)}`;

// Through asLocalDay for the same reason as fmtDate: a bare YYYY-MM-DD read
// as UTC midnight is most of a day out before the arithmetic even starts.
const daysSince = (d) => (d
  ? Math.round((Date.now() - asLocalDay(d).getTime()) / 86400000) : null);

// Time the way a person says it in a list of messages: the clock for today,
// the weekday for this week, the date after that.
const fmtClock = (d) => fmtTime(d);

function fmtWhen(d) {
  if (!d) return '';
  const t = new Date(d);
  const mins = Math.round((Date.now() - t.getTime()) / 60000);
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m`;
  if (new Date().toDateString() === t.toDateString()) return fmtClock(t);
  if (mins < 60 * 24 * 6) return t.toLocaleDateString(undefined, { weekday: 'short' });
  return fmtDate(t);
}

function fmtDayLabel(d) {
  const t = asLocalDay(d);
  const today = new Date();
  const yest = new Date(Date.now() - 86400000);
  if (t.toDateString() === today.toDateString()) return 'Today';
  if (t.toDateString() === yest.toDateString()) return 'Yesterday';
  return t.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
}

// "6h 20m" — minutes alone stop being readable somewhere around ninety.
function hoursMins(min) {
  const m = Math.max(0, Math.round(Number(min) || 0));
  if (!m) return '—';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60), r = m % 60;
  return r ? `${h}h ${r}m` : `${h}h`;
}

// The same thing, rounded to the nearest five minutes.
//
// Drive time is an estimate — straight-line distance with a detour factor and a
// speed that varies with the length of the trip; see src/scoring.js. "1h 34m"
// claims a precision the number does not have, and a rep who finds it takes an
// hour and three quarters concludes the app is wrong rather than approximate.
// Rounded to five and said with "about", it is honest and just as useful.
function aboutDrive(min) {
  const m = Math.max(0, Math.round(Number(min) || 0));
  if (!m) return '—';
  return hoursMins(m < 5 ? 5 : Math.round(m / 5) * 5);
}

// Where a practice's infusion business currently goes. Two forms: a couple of
// words for a chip, and a readable phrase for a sentence. "VS RIVAL" in small
// capitals told nobody anything.
const CAT_SHORT = { rival: 'competitor', hospital: 'hospital site', practice: 'in-office', unknown: 'unknown' };
const CAT_LONG = {
  rival: 'sends to a competitor',
  hospital: 'sends to a hospital site',
  practice: 'does it in its own office',
  unknown: 'nobody has established where it goes',
};
const catShort = (c) => CAT_SHORT[c] || c;
const catLong = (c) => CAT_LONG[c] || CAT_SHORT[c] || c;

// ---- therapy lines --------------------------------------------------------
//
// Every screen used to say "IG" because IG was the only book imported, and a
// site with nobody on it read "0 IG prescribers of 0" — a line about a therapy
// that has nothing to do with the practice, and a count of nothing.
//
// These read the site's own mix instead. A practice with prescribers on two
// lines says both; one line says one; none says nothing at all, and the
// caller gets the plain prescriber count or no chip rather than a zero.
// Spelled out, never the code it is stored under. "ig" on a screen is a
// column name; the people reading these screens say "immunoglobulin".
const therapyLabel = (c) => lineName(c);

// Green at the top of the list to red at the bottom. Interpolated rather
// than banded so the ramp still reads when the list is five long or forty,
// and computed in one place so the swatch here and the ring on the map are
// the same colour by construction.
function rankColour(pos, total) {
  if (pos == null || !total) return '#A6ADA2';
  if (total === 1) return '#0B6E55';
  const t = (pos - 1) / (total - 1);          // 0 at the top, 1 at the bottom
  const stops = [[11, 110, 85], [138, 106, 10], [200, 32, 63]];  // green, amber, red
  const seg = t < 0.5 ? 0 : 1;
  const k = t < 0.5 ? t * 2 : (t - 0.5) * 2;
  const a = stops[seg]; const b = stops[seg + 1];
  const mix = a.map((v, i) => Math.round(v + (b[i] - v) * k));
  return `rgb(${mix.join(',')})`;
}


// Short enough to sit in a table cell on a phone.
const lineAbbr = (c) => lineShort(c);

// ---- where each of a prescriber's lines goes ------------------------------
//
// One renderer, used by the practice sheet and by the rep's stop sheet, for
// the same reason openQuestions lives here: two copies of this drifted apart
// once already and the rep ended up reading something different from the
// manager about the same prescriber.
//
// What it replaces: both screens drew a single arrow from providers
// .sends_to_org, which is the rollup across every line and takes the largest
// share. The largest share is nearly always the in-house or hospital line, so
// the competitor line — the only one that can be won — was the one hidden.
// Dr Example sends his IG to Rival Golf and the rest to Example Medical Center, and
// both screens said UC. The per-line destinations were already in the data.
//
// opts.editable adds the Change buttons; the rep's sheet passes it too,
// because the rep standing at the desk is who gets told.
function providerLines(p, opts = {}) {
  const lines = p.therapies || [];
  if (!lines.length) return '';
  return `<ul class="lines">${lines.map((t) => {
    const share = t.send_share == null ? null : Math.max(0, Math.min(1, Number(t.send_share)));
    const named = Math.round((share == null ? 0 : share) * 100);
    const cat = t.org_category || 'unknown';
    const orgText = t.sends_to_org || 'not known';
    const org = esc(orgText);
    // Does the name fit inside the filled part? "UNIVERSITY OF CINCINNATI
    // MEDICAL CENTER, LLC" at 55% does not, and a clipped name reads as a
    // different organisation. Estimated from the narrowest place this is
    // drawn (the sheet, about 500px) at roughly 6.4px a character; when it
    // does not fit the label moves under the bar, whole.
    const label = `${orgText} ${named}%`;
    // The bar is as wide as the sheet, which is the viewport on a phone and
    // about 500px on a desk. Guessing 500 everywhere clipped "RIVAL GOLF,
    // INC." to "RIVAL GOLF, INC. …" on a 390px screen.
    const box = Math.max(240, Math.min(500,
      (typeof window !== 'undefined' ? window.innerWidth : 500) - 90));
    const roomy = named >= 22 && (named / 100) * box - 18 >= label.length * 6.4;

    // The bar is the point. The filled part is what we know goes to the named
    // place; the empty part is the share the file does not account for, which
    // is usually where the opening is. No share at all means no bar: an empty
    // track would read as "none of it", which is not what null means.
    const bar = share == null ? '' : `<div class="track" role="img"
        aria-label="${esc(org)} ${named}%, ${100 - named}% not stated">
        <span class="seg ${esc(cat)}" style="width:${named}%">${
          roomy ? `${org} ${named}%` : ''}</span>
        ${named < 100 ? `<span class="seg rest" style="width:${100 - named}%">${
          100 - named}% not stated</span>` : ''}
      </div>${roomy ? '' : `<div class="under">${org} · ${named}%</div>`}`;

    return `<li${cat === 'rival' ? ' class="rival"' : ''}>
      <div class="hd">
        <span class="tag">${esc(lineAbbr(t.code))}</span>
        ${t.claims ? `<span class="vol">${Number(t.claims).toLocaleString('en-US')} claims</span>`
                   : '<span class="vol none">no volume on file</span>'}
        ${t.set_by_hand ? `<span class="byhand" title="${esc(
            (t.set_by_name ? t.set_by_name + ' · ' : '') + (t.set_at ? fmtDate(t.set_at) : ''))
          }">by hand</span>` : ''}
        ${opts.editable
          ? `<button class="link sm chg" data-ledit="${p.id}:${esc(t.code)}">Change</button>` : ''}
      </div>
      ${bar || `<div class="under plain">${org}</div>`}
      ${t.note ? `<div class="lnote">${esc(t.note)}</div>` : ''}
    </li>`;
  }).join('')}</ul>`;
}

// Correcting one line, or adding one the file never had.
//
// The form is built where the button is rather than rendered with the card,
// because a prescriber on four lines would otherwise carry four hidden forms
// and a practice with thirty prescribers would carry a hundred. It fetches
// the current values so that two people editing the same practice do not
// overwrite each other with whatever was on screen when they opened it.
async function openLineForm(btn, providerId, code) {
  const li = btn.closest('li');
  const already = li.parentNode.querySelector('.lineform');
  if (already) already.remove();

  let got;
  try {
    got = await api.get(`/api/providers/${providerId}/lines`);
  } catch (err) { return toast(err.message); }

  const adding = code === '+';
  const line = adding ? null : (got.lines || []).find((l) => l.code === code);
  if (!adding && !line) return toast(`That line is no longer on this ${T.contact}.`);

  const pct = line && line.send_share != null
    ? String(Math.round(Number(line.send_share) * 100)) : '';
  const pick = adding
    ? `<label class="f"><span class="eyebrow">Line</span>
        <select class="pick" style="min-height:36px">
          <option value="">Pick one…</option>
          ${(got.can_add || []).map((t) =>
            `<option value="${esc(t.code)}">${esc(t.name)}</option>`).join('')}
        </select></label>`
    : '';

  const form = document.createElement('div');
  form.className = 'lineform';
  form.innerHTML = `
    <div class="eyebrow">${adding ? 'Add a line' : 'Where their ' + esc(lineAbbr(code)) + ' goes'}</div>
    <div class="prow" style="margin-top:6px">
      ${pick}
      <label class="f" style="flex:1 1 220px"><span class="eyebrow">Goes to</span>
        <input class="org" maxlength="160" placeholder="Rival Bravo Health, in-house, Example Hospital…"
          value="${esc((line && line.sends_to_org) || '')}"></label>
      <label class="f"><span class="eyebrow">How much</span>
        <input class="pct" inputmode="numeric" maxlength="3" placeholder="%" value="${esc(pct)}"></label>
    </div>
    <div class="prow" style="margin-top:6px">
      <input class="note" maxlength="400" placeholder="What you were told — &quot;moving to Rival Bravo in January&quot;"
        value="${esc((line && line.note) || '')}">
    </div>
    <p class="meta" style="margin:6px 0 0">
      Leave the share blank if you don't know how much. Volumes come from the
      file and aren't editable here. This outranks the next import.
    </p>
    <div class="prow" style="margin-top:8px">
      <button class="btn blue sm" data-lsave="${esc(providerId)}:${esc(code)}">Save</button>
      <button class="link sm" data-lcancel="1">Cancel</button>
    </div>`;
  li.insertAdjacentElement('afterend', form);
  const first = form.querySelector(adding ? '.pick' : '.org');
  if (first) first.focus();
}


// Whichever screen is showing prescribers registers how to redraw itself
// after a line is saved. The practice sheet reopens the sheet; the rep's stop
// sheet reloads the stop. Without this the form would save and the row behind
// it would still show the old destination.
let LINES_REFRESH = null;
function onLinesChanged(fn) { LINES_REFRESH = fn; }

document.addEventListener('click', async (e) => {
  const t = (attr) => e.target.closest(`[${attr}]`);

  const led = t('data-ledit');
  if (led) {
    const [pid, code] = led.dataset.ledit.split(':');
    return openLineForm(led, pid, code);
  }
  const ladd = t('data-ladd');
  if (ladd) return openLineForm(ladd, ladd.dataset.ladd, '+');

  const lcancel = t('data-lcancel');
  if (lcancel) {
    const f = lcancel.closest('.lineform');
    if (f) f.remove();
    return;
  }

  const lsave = t('data-lsave');
  if (!lsave) return;
  const f = lsave.closest('.lineform');
  const [pid, code] = lsave.dataset.lsave.split(':');
  const body = {
    sends_to_org: f.querySelector('.org').value.trim(),
    send_share: f.querySelector('.pct').value.trim(),
    note: f.querySelector('.note').value.trim(),
  };
  lsave.disabled = true;
  try {
    if (code === '+') {
      body.code = f.querySelector('.pick').value;
      if (!body.code) { toast('Pick a line first.'); lsave.disabled = false; return; }
      await api.post(`/api/providers/${pid}/lines`, body);
    } else {
      await api.patch(`/api/providers/${pid}/lines/${encodeURIComponent(code)}`, body);
    }
    f.remove();
    if (LINES_REFRESH) await LINES_REFRESH();
    toast('Saved');
  } catch (err) { toast(err.message); lsave.disabled = false; }
});

// The product line on a referral is typed by whoever logged it, so it may be
// a code, a name or an abbreviation. Anything that matches a line — its code,
// name, word or short form — is shown as the line's name; anything else is
// left as typed. What was typed is never changed in the database.
function spellTherapy(v) {
  const raw = String(v == null ? '' : v).trim();
  if (!raw) return '';
  const k = raw.toLowerCase();
  const hit = LINES.find((l) => [l.code, l.name, l.label, l.abbr]
    .some((x) => String(x || '').toLowerCase() === k));
  return hit ? hit.name : raw;
}

// [{code, label, providers, split}], biggest line first; [] when none.
function therapyLines(site) {
  const mix = (site && site.therapy_mix) || {};
  return Object.entries(mix)
    .map(([code, m]) => ({
      code,
      label: therapyLabel(code),
      providers: Number((m && m.providers) || 0),
      split: Number((m && m.split) || 0),
    }))
    .filter((t) => t.providers > 0)
    .sort((a, b) => b.providers - a.providers);
}

const therapyProviders = (site) => therapyLines(site).reduce((a, t) => a + t.providers, 0);
const therapySplit = (site) => therapyLines(site).reduce((a, t) => a + t.split, 0);

// "4 IG · 2 TPN" — or nothing. Never "0 of 0".
function therapyText(site) {
  return therapyLines(site).map((t) => `${t.providers} ${t.label}`).join(' · ');
}

// Stat tiles for a site sheet: one per line we serve, plus how many of those
// prescribers already split their business. A practice on none of our lines
// gets the roster count and nothing about a therapy it does not prescribe.
function therapyTiles(site) {
  const lines = therapyLines(site);
  const total = Number((site && site.n_providers) || 0);
  if (!lines.length) {
    return `<div><b>${total}</b><span class="eyebrow">${T.contacts}</span></div>
      <div><b>0</b><span class="eyebrow">on our lines</span></div>`;
  }
  const tiles = lines.slice(0, 2).map((t) =>
    `<div><b>${t.providers}</b><span class="eyebrow">${esc(t.label)}</span></div>`);
  const split = lines.reduce((a, t) => a + t.split, 0);
  tiles.push(`<div><b>${split}</b><span class="eyebrow">already splitting</span></div>`);
  return tiles.join('');
}

// "Splitting" is the word the claims data uses and it means nothing to anybody
// standing outside a practice, so the number never appears without it being
// said once, in a sentence, under the tiles. A tooltip would not do: this is
// read on a phone in a parking lot.
function splitNote(site) {
  const lines = therapyLines(site);
  const split = lines.reduce((a, t) => a + t.split, 0);
  if (!split) return '';
  return `<p class="footnote" style="margin:-6px 0 12px">
    <b>Already splitting</b> means ${split} ${T.contact}${split === 1 ? '' : 's'} here
    already send${split === 1 ? 's' : ''} part of their business out to somebody
    else — so they are used to referring, and that business is the winnable kind.</p>`;
}

// One chip per line we serve, then the total roster so the size of the
// practice is still visible. A practice on none of our lines says so once
// rather than showing a zero for a line it has nothing to do with.
function therapyChips(site) {
  const lines = therapyLines(site);
  const total = Number((site && site.n_providers) || 0);
  if (!lines.length) {
    return total
      ? `<span class="chip">${total} ${T.contact}${total === 1 ? '' : 's'}</span>
         <span class="chip">none on our lines</span>`
      : '';
  }
  const chips = lines.map((t) =>
    `<span class="chip open">${t.providers} ${esc(t.label)}</span>`);
  if (total > therapyProviders(site)) {
    chips.push(`<span class="chip">${total} ${T.contact}${total === 1 ? '' : 's'} in all</span>`);
  }
  return chips.join('');
}

// A programmer's error, written for a programmer.
//
// "undefined is not an object (evaluating 't.base.lat')" told a manager
// nothing except that something is broken, which the blank panel behind it
// had already said. These reach the toast because a catch somewhere does
// toast(e.message) and cannot tell a message meant for a person ("That
// practice has no phone number") from a runtime fault. The shape is
// recognisable, so it is caught in the one place every message passes
// through rather than at each of the forty catches.
const PROGRAMMER_ERROR =
  /\b(undefined|null) is not an? (object|function)|is not a function\b|^Cannot read |^Cannot access |\bof (undefined|null)\b|^NetworkError|^Unexpected token|\bis not defined\b/i;

function toast(msg) {
  let t = document.getElementById('toast');
  if (!t) {
    t = document.createElement('div');
    t.id = 'toast'; t.className = 'toast'; t.hidden = true;
    document.body.appendChild(t);
  }
  let text = msg == null ? '' : String(msg);
  if (PROGRAMMER_ERROR.test(text)) {
    // The real one still goes to the error log, where it is useful.
    try { reportError('toast', { message: text }); } catch (e) { /* never twice */ }
    text = 'Something did not load. Trying again.';
  }
  setText(t, text); t.hidden = false;
  clearTimeout(t._t);
  t._t = setTimeout(() => { t.hidden = true; }, 3000);
}

// --- modal sheet ------------------------------------------------------------
function ensureScrim() {
  let scrim = document.getElementById('scrim');
  if (!scrim) {
    scrim = document.createElement('div');
    scrim.id = 'scrim'; scrim.className = 'scrim'; scrim.hidden = true;
    setHTML(scrim, '<div class="sheet" id="sheet" role="dialog" aria-modal="true"></div>');
    document.body.appendChild(scrim);
    // Tapping the dark area closes the sheet — but only when the tap both
    // started and ended there. Selecting the text in a field and letting go
    // a few pixels outside the sheet produces a click whose target is the
    // scrim, so highlighting the number of stops closed the whole thing and
    // threw away what you had typed.
    let downOnScrim = false;
    scrim.addEventListener('pointerdown', (e) => { downOnScrim = e.target === scrim; });
    scrim.addEventListener('click', (e) => {
      if (e.target === scrim && downOnScrim) closeSheet();
      downOnScrim = false;
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !scrim.hidden) closeSheet();
    });
  }
  return scrim;
}
function openSheet(html) {
  const scrim = ensureScrim();
  const sheet = document.getElementById('sheet');
  setHTML(sheet, html);
  scrim.hidden = false;
  const first = sheet.querySelector('select,input,textarea,button');
  if (first) first.focus();
}
function closeSheet() {
  const scrim = document.getElementById('scrim');
  if (scrim) { scrim.hidden = true; setHTML(document.getElementById('sheet'), ''); }
}

// --- downloads --------------------------------------------------------------
//
// A plain <a href> hands the file to the browser and tells the page nothing,
// so an export looked identical to a dead button until the browser's own
// download shelf appeared. Fetching it instead means the bar runs for exactly
// as long as the wait, and a failure can say so rather than opening a tab with
// an error page in it.
//
// The server names the file in Content-Disposition; that name is used as-is.
document.addEventListener('click', async (e) => {
  const a = e.target.closest('a[href^="/api/export/"], a[data-download]');
  if (!a || a.dataset.busy) return;
  e.preventDefault();
  a.dataset.busy = '1';
  const label = a.textContent;
  loadStart();
  try {
    const res = await fetch(a.getAttribute('href'), { credentials: 'same-origin' });
    if (res.status === 401) { location.href = '/login'; return; }
    if (!res.ok) throw new Error(`The export failed (${res.status}).`);

    const cd = res.headers.get('Content-Disposition') || '';
    const m = cd.match(/filename="?([^"]+)"?/);
    const name = m ? m[1] : (a.getAttribute('href').split('/').pop() || 'download');

    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    // Give the browser a moment to start reading it before taking it away.
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  } catch (err) {
    toast(err.message || 'The download failed.');
  } finally {
    loadDone();
    setText(a, label);
    delete a.dataset.busy;
  }
});

// Markup built as a string can't carry onclick="..." — the Content-Security
// Policy blocks inline handlers, so those buttons silently do nothing. One
// delegated listener covers every sheet on every page instead.
document.addEventListener('click', (e) => {
  const closer = e.target.closest('[data-close]');
  if (closer) { e.preventDefault(); closeSheet(); return; }
  const pick = e.target.closest('[data-select-all]');
  if (pick && typeof pick.select === 'function') pick.select();
});

// --- chrome -----------------------------------------------------------------
// Reading order, not build order: the question each role opens the app to
// answer comes first. A manager sees Dashboard, Manage, Calls, Referrals,
// Sites; a rep sees My route then Sites; a caller sees Calls then Sites.
// "My route" sits third so it leads for the only people who have it.
// Named for the job, not the data. A manager reads this left to right as the
// shape of their week: how is it going, who is doing what, where are they,
// what did the phones do, what came of it — then the list, then the settings.
const NAV = [
  { href: '/dashboard', label: 'Dashboard', perm: 'dashboard', icon: 'dashboard' },
  // plan:read:all as well as plan:write, so an owner gets the tab. They can
  // read the whole screen and change nothing on it: every control that
  // writes is marked .rw and hidden for them, and every endpoint behind
  // those controls refuses them anyway.
  { href: '/assign', label: 'Assign', perm: ['plan:write', 'plan:read:all'], icon: 'assign' },
  // Everything already scheduled, on one grid. Next to Assign because that is
  // where the scheduling is done and this is where you look before doing it.
  { href: '/calendar', label: 'Calendar', perm: 'plan:read:all', icon: 'calendar' },
  { href: '/map', label: 'Map', perm: 'plan:read:all', icon: 'map' },
  // Everybody's own work is called Queue, whatever shape it takes: a rep's is
  // a route, a caller's is a list of numbers, intake's is referrals to log.
  // They were "My route", "Calls" and "Referrals" — three names for the same
  // place in the day, which meant nobody could be told "it's on your queue"
  // and have it mean anything.
  { href: '/route', label: 'Queue', perm: 'plan:read:own', icon: 'route' },
  // calls:write, not calls:read:all. A manager and an owner used to get this
  // tab in order to watch the phones; that is a review question and it lives
  // in Review now, by day and by person. Leaving the tab up gave two people a
  // queue they are not meant to work, which is how the same practice gets rung
  // twice in a morning.
  { href: '/calls', label: 'Queue', perm: 'calls:write', icon: 'calls' },
  { href: '/review', label: 'Review', perm: 'visits:read:all', icon: 'review' },
  // Whoever does intake has this as their one screen. A manager reaches the
  // same thing inside Review, under "what came of it", where the analysis is
  // — so they get one tab for referrals rather than two.
  { href: '/intake', label: 'Queue', perm: 'referrals:write', unless: 'visits:read:all', icon: 'intake' },
  { href: '/sites', label: T.Offices, perm: 'sites:read', icon: 'sites' },
  // The first email to a practice nobody has been to yet. Next to Sites
  // because it is the same list, approached from the other end.
  { href: '/email', label: 'Email', perm: 'sites:read', icon: 'email' },
  // Messages is deliberately NOT here. It is not a place in the week like the
  // rest of these — it is somebody waiting on an answer, which can happen
  // while you are on any of them. It lives as an icon next to the bell, where
  // a count belongs and where it does not cost a tab's width on a phone.
  { href: '/manage', label: 'Manage', perm: ['users:manage', 'plan:read:all'], icon: 'manage' },
  // A manager and an owner have the Health tab under Manage, which is this and
  // a great deal more, so they get no second place to look. Everybody else
  // gets somewhere to go when the screen does something they did not expect.
  { href: '/help', label: 'Help', perm: 'help', icon: 'help' },
];

// Two icons, drawn rather than typed. An emoji bell renders as a different
// picture on every platform and a text glyph reads as a typo; a stroked path
// is the same shape everywhere and takes the colour of whatever it sits in.
const ICON = {
  bell: '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" focusable="false">'
    + '<path d="M18 9.2a6 6 0 1 0-12 0c0 4.6-2 5.9-2 5.9h16s-2-1.3-2-5.9Z" fill="none" '
    + 'stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/>'
    + '<path d="M13.8 18.4a2.1 2.1 0 0 1-3.6 0" fill="none" stroke="currentColor" '
    + 'stroke-width="1.7" stroke-linecap="round"/></svg>',
  msg: '<svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true" focusable="false">'
    + '<path d="M20.5 11.6c0 4.2-3.8 7.6-8.5 7.6a9.9 9.9 0 0 1-2.6-.35L4.4 20.4l1.3-3.5'
    + 'A7.3 7.3 0 0 1 3.5 11.6C3.5 7.4 7.3 4 12 4s8.5 3.4 8.5 7.6Z" fill="none" '
    + 'stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>',
};

// One icon per place in the app, for the bar across the bottom of a phone. A
// label alone in a 78px column has to be read; an icon above it is recognised,
// which is the difference between glancing at the bottom of the screen and
// stopping to look at it.
//
// Drawn rather than typed, for the same reason as the two above: an emoji is a
// different picture on every platform, and a text glyph reads as a typo.
const NAVICON = (() => {
  const s = (d) => '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" '
    + 'stroke="currentColor" stroke-width="1.7" stroke-linecap="round" '
    + `stroke-linejoin="round" aria-hidden="true" focusable="false">${d}</svg>`;
  return {
    dashboard: s('<path d="M4 19V11m5 8V5m5 14v-6m5 6V8"/>'),
    assign: s('<path d="M8 4h8v3H8zM6 7h12v13H6z"/><path d="M9.2 13.4l1.8 1.8 3.8-3.8"/>'),
    calendar: s('<rect x="4" y="5.5" width="16" height="14" rx="2"/>'
      + '<path d="M4 10h16M9 3.5v4M15 3.5v4"/>'
      + '<path d="M8 13.5h1.6M11.2 13.5h1.6M14.4 13.5H16M8 16.6h1.6M11.2 16.6h1.6"/>'),
    map: s('<path d="M12 21s6.2-6 6.2-10.4A6.2 6.2 0 0 0 5.8 10.6C5.8 15 12 21 12 21Z"/>'
      + '<circle cx="12" cy="10.4" r="2.2"/>'),
    route: s('<path d="M7 20V8.5a2.5 2.5 0 0 1 2.5-2.5h5A2.5 2.5 0 0 1 17 8.5"/>'
      + '<circle cx="7" cy="20" r="1.6"/><circle cx="17" cy="4" r="1.6"/>'
      + '<path d="M17 6v1"/>'),
    calls: s('<path d="M6.3 4h3l1.4 3.6-2 1.4a10.6 10.6 0 0 0 5.9 5.9l1.4-2L19.6 14v3a2 2 0 0 '
      + '1-2.2 2A14.4 14.4 0 0 1 4.3 6.2 2 2 0 0 1 6.3 4Z"/>'),
    review: s('<circle cx="11" cy="11" r="6"/><path d="M15.4 15.4L20 20"/>'),
    intake: s('<path d="M4 14l2.4-8h11.2L20 14M4 14v4.5A1.5 1.5 0 0 0 5.5 20h13A1.5 1.5 0 0 0 '
      + '20 18.5V14M4 14h4l1 2h6l1-2h4"/>'),
    sites: s('<path d="M5 20V6.5L12 4l7 2.5V20"/><path d="M9.5 20v-4.5h5V20"/>'
      + '<path d="M9.5 9h1.2M13.3 9h1.2M9.5 12h1.2M13.3 12h1.2"/>'),
    email: s('<path d="M4 7h16v10H4z"/><path d="M4.6 7.6 12 13l7.4-5.4"/>'),
    manage: s('<circle cx="12" cy="12" r="2.6"/><path d="M12 4v2.2M12 17.8V20M4 12h2.2'
      + 'M17.8 12H20M6.3 6.3l1.6 1.6M16.1 16.1l1.6 1.6M17.7 6.3l-1.6 1.6M7.9 16.1l-1.6 1.6"/>'),
    help: s('<circle cx="12" cy="12" r="8"/><path d="M9.8 9.4a2.3 2.3 0 1 1 3.4 2.1c-.8.5-1.2 '
      + '1-1.2 1.9"/><path d="M12 16.6h.01"/>'),
    more: s('<circle cx="5.5" cy="12" r="1.4"/><circle cx="12" cy="12" r="1.4"/>'
      + '<circle cx="18.5" cy="12" r="1.4"/>'),
  };
})();

// Two letters standing in for a name, for the phone header where the full
// "Sarah Whitfield · manager" ran off the side of the screen.
// What a role is called when a person reads it.
//
// The header used to print the column value, so it read "Dana Manager ·
// manager" — lower case, in a line of properly capitalised words, which looks
// like something half-finished rather than a design choice. The roles are
// also not quite what their column values say: "intake" is the person who
// takes referrals in, and "owner" is read-only everywhere, which no label can
// carry on its own, but at least it can be spelled like a word.
const ROLE_LABELS = {
  manager: 'Manager',
  rep: 'Field rep',
  caller: 'Caller',
  intake: 'Intake',
  owner: 'Owner',
};

function roleLabel(role) {
  if (!role) return '';
  return ROLE_LABELS[role] || (String(role).charAt(0).toUpperCase() + String(role).slice(1));
}

function initialsOf(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  const two = parts.length > 1 ? parts[0][0] + parts[parts.length - 1][0] : parts[0].slice(0, 2);
  return two.toUpperCase();
}

// The header's real height, published as a CSS variable. Anything that has to
// fill the rest of the screen — the message thread — measures from this rather
// than from a number typed into the stylesheet, which was wrong the moment the
// header changed or a phone added a notch.
function sizeHeader() {
  const h = document.querySelector('header.top');
  if (h) document.documentElement.style.setProperty('--top-h', `${Math.round(h.getBoundingClientRect().height)}px`);
}
window.addEventListener('resize', sizeHeader);
window.addEventListener('orientationchange', sizeHeader);

// Re-measuring when iOS changes its mind about how big the window is.
//
// A page added to an iPhone's home screen is launched in a frame whose size
// iOS decides, and it does not always get it right at first paint: the window
// comes up shorter than the screen and the safe-area insets come back as
// zero, so everything pinned to the bottom sits short of the bottom with a
// band of nothing underneath. The first scroll makes iOS re-measure and it
// snaps into place, which is why dragging the page fixes it and why it only
// ever looks wrong when a screen first opens.
//
// `resize` alone does not catch it. The window's own size never changes — it
// is the visual viewport that does, and that has its own event. `pageshow`
// covers the other half: a home-screen app resumed from the background is
// not a fresh load and fires nothing else.
//
// This cannot move a bar that iOS has pinned to the bottom of a window it is
// drawing too short — only iOS can do that, and the scroll is what asks it
// to. What it does fix is everything measured in JavaScript off those
// numbers: the header height the body reserves, the map's own height, the
// message thread. Those were being computed once, from the wrong figures,
// and kept.
// Making the browser lay the pinned things out again.
//
// On one tester's phone the window is 518x1125 while the screen is 440x956 —
// the page is being shown at 85%, which is iOS's per-site page zoom. At the
// first paint of a home-screen app the layout happens, and then the zoom is
// applied and the window becomes a different size. Anything already placed
// against `bottom:0` can be left where the old bottom was: his bar sat 74
// page units short of it, with the page's own background showing underneath,
// until the first scroll made WebKit lay it out again. Which is exactly what
// "you can drag it down and it fixes it" describes.
//
// Reading a geometry property is not enough — the browser will happily hand
// back the stale number. The element's own style has to change for it to be
// laid out again, so `bottom` is set a hair off and put straight back. It is
// one frame, it moves nothing visible, and it costs two elements.
// How far above the real bottom of the screen the browser thinks "bottom" is.
//
// A frame-by-frame reading of the recording says the bar is not the thing
// going wrong. On the map, the bar AND the bottom sheet both sit 62 screen
// pixels high, together, while the header — pinned to the top — does not move
// at all. One wrong number, not two bugs: the bottom of the box that
// everything pinned to the bottom is measured against.
//
// So it is measured rather than assumed. A one-pixel box is pinned at
// `bottom:0`, asked where it landed, and compared with where the bottom
// actually is. Zero on every browser that has this right, which is all of
// them except an iPhone running a home-screen app at a page zoom other than
// 100%.
//
// Two references, because the broken one cannot be trusted to report itself.
// The visible area is the better answer when the browser gives one. The
// screen is the fallback: its size is in device terms, so it is converted
// through the ratio the page is being drawn at, which is exactly what page
// zoom changes.
function bottomDrift() {
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;bottom:0;left:0;width:1px;height:1px;'
    + 'visibility:hidden;pointer-events:none';
  document.body.appendChild(probe);
  const landed = probe.getBoundingClientRect().bottom;
  probe.remove();

  // His phone, with the bar in the wrong place:
  //
  //   pinned to bottom lands at  1125
  //   bottom according to        window 1125 · document 1052
  //                              visible 1125 · screen 1125
  //
  // Four of the five agree and one does not. `documentElement.clientHeight`
  // — the layout viewport — is 73 short, and 73 at the 85% the page is drawn
  // at is the 62 screen pixels measured off the recording. It is the same
  // number from a completely different direction, which is what makes it the
  // answer rather than another theory.
  //
  // What iOS is doing: the document gets a viewport that leaves out the top
  // inset, while the window and the visible area include it. Anything pinned
  // to the bottom lands on the document's bottom instead of the window's, and
  // sits the height of the status bar too high.
  //
  // So the document is what to compare against, not the probe. The probe only
  // reports the fault once it has already happened — this is wrong from the
  // first frame, before anything has been painted, which is the whole
  // difference between fixing it and watching it.
  // Only where the probe landed. Nothing else.
  //
  // The reading that named this — documentElement.clientHeight at 1052 while
  // everything else said 1125 — was taken on a screen where the bar was
  // CORRECT. So 73 short is simply what that number is on his phone, all the
  // time, and treating it as the symptom meant the correction fired on every
  // page and pushed the bar off the bottom of the ones that were fine.
  //
  // The probe is the only thing here that distinguishes the two states: it
  // lands at 1125 when the bar is right and 1052 when it is wrong. That is
  // what a measurement has to do to be worth acting on, and it is the test
  // the clientHeight reading failed.
  // Against the screen, not against the window. The window is the thing that
  // is wrong, so asking it whether it is wrong always came back no.
  const drift = Math.round(trueViewport() - landed);
  LAST_LANDED = Math.round(landed);

  // A pixel or two is rounding. More than a bar's worth is something this has
  // not understood, and guessing at it would be worse than leaving it alone.
  // A negative drift is the keyboard, which shrinks the visible area while
  // pinned things stay where they were, and is not this.
  return drift > 3 && drift < 200 ? drift : 0;
}

// Where the drift is applied, and where it is not.
//
// Only an installed home-screen app on a touch screen. That is the only place
// this has ever been seen, it is the only place the reference above has been
// reasoned through properly, and a correction that fires anywhere else is a
// bar pushed off the bottom of a screen that was fine.
function driftApplies() {
  // It used to require an installed home-screen app as well. That was one
  // more thing that could be quietly false while everything looked like it
  // should be working, and after four rounds of this there is no appetite for
  // another. A touch screen is enough: on one that has `bottom:0` right, the
  // top this works out is the same place `bottom:0` already puts it.
  return 'ontouchstart' in window;
}

// Where the probe last landed, kept for the record below.
let LAST_LANDED = 0;

// What each screen saw, written down where another screen can read it.
//
// This is the hole that made this take five rounds. The drift is a per-screen
// number and the readout that reports it lives on the Health screen — so
// walking to Health to read what the Map saw leaves the Map, and the only
// screens ever measured were the ones that were working. Every reading this
// was reasoned from was taken on a healthy page.
//
// So each screen writes down what it saw, and Health reads the lot back. No
// patient data, no ids: four numbers and a path. sessionStorage, so it is
// gone when the app is closed.
function recordDrift(seen, anchored) {
  try {
    const all = JSON.parse(sessionStorage.getItem('rb.bar') || '{}');
    const was = all[location.pathname];
    if (was && was.now === seen && was.landed === LAST_LANDED) return;
    all[location.pathname] = {
      worst: Math.max(seen, was ? was.worst : 0),
      now: seen,
      landed: LAST_LANDED,
      win: window.innerHeight,
      scr: screenViewport(),
      doc: document.documentElement.scrollHeight,
      anchored: anchored ? 1 : 0,
      at: new Date().toTimeString().slice(0, 5),
    };
    sessionStorage.setItem('rb.bar', JSON.stringify(all));
  } catch (e) { /* private mode, a full quota — not worth a failure */ }
}

// Read by the Health screen.
function barReport() {
  try { return JSON.parse(sessionStorage.getItem('rb.bar') || '{}'); }
  catch (e) { return {}; }
}

// The worst drift seen since the page opened, for the Health screen to show.
// Kept whether or not it was corrected: the number is the evidence, and it
// is gone by the time anybody navigates anywhere to look at it.
let WORST_DRIFT = 0;
// Read by the Health screen. Lives here because here is where it is measured.
function worstDrift() { return WORST_DRIFT; }

// Every number that claims to know where the bottom of the screen is, and
// where something pinned to it actually landed.
//
// One of them is lying when this goes wrong, and which one decides the fix.
// Reported rather than reasoned about, because two rounds of reasoning about
// it from a photograph produced two wrong answers.
function bottomRefs() {
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;bottom:0;left:0;width:1px;height:1px;'
    + 'visibility:hidden;pointer-events:none';
  document.body.appendChild(probe);
  const landed = Math.round(probe.getBoundingClientRect().bottom);
  probe.remove();
  const scr = window.screen || {};
  return {
    landed,
    inner: window.innerHeight,
    client: document.documentElement.clientHeight,
    visual: window.visualViewport ? Math.round(window.visualViewport.height) : null,
    fromScreen: scr.width && window.innerWidth
      ? Math.round(scr.height * (window.innerWidth / scr.width)) : null,
  };
}

// Doing with code what his finger does.
//
// Forcing the element to be laid out again is not enough and never was: it is
// recomputed inside the same wrong box, so it comes back to the same wrong
// place. What his drag does is make iOS reconcile the viewport itself, and
// that is a scroll — which is why the two screens it happens on are the two
// that cannot scroll, and why one drag fixes it for the rest of the session.
//
// So: scroll by a pixel and back. On a page that already scrolls that is all
// it takes. On the map and the message list, whose documents are exactly one
// window tall, there is nowhere to scroll to — so the page is given two
// pixels of room, moved one, and put back on the next frame. It is one pixel
// for one frame, and it is the only thing that has been observed to work.
//
// Only in an installed app on a touch screen, like the offset: nothing else
// has this problem and a scroll nobody asked for is not free.
function kickViewport() {
  if (!driftApplies()) return;
  const doc = document.documentElement;
  if (doc.scrollHeight > window.innerHeight + 1) {
    window.scrollBy(0, 1);
    window.scrollBy(0, -1);
    return;
  }
  // The height it is short OF, not the short one. Giving the page two pixels
  // more than the viewport it already believes in is a scroll inside the same
  // wrong box, which is why this never did anything.
  const was = document.body.style.minHeight;
  document.body.style.minHeight = `${trueViewport() + 2}px`;
  window.scrollTo(0, 1);
  requestAnimationFrame(() => {
    window.scrollTo(0, 0);
    document.body.style.minHeight = was;
  });
}

// Put the pinned things back where they belong, and make the browser lay them
// out again either way.
//
// The nudge alone is worth keeping: on a page that scrolls, a touch fixes
// this by itself, and the nudge is the same thing without the touch. The
// offset is for the two screens where no touch ever comes, because neither
// scrolls — which is why he saw it on the map and the message list and
// nowhere else.
// Everything anchored to the bottom of the screen, which on the map is the
// bar and the sheet above it — both were out by the same 62 pixels, which is
// how it was obvious they share one cause. `.pinned-bottom` is the opt-in for
// anything else, including features that live outside core and cannot be
// named here.
const BOTTOMED = '.tabbar, .mappanel, .stickyact, .toast, .undobar, .pinned-bottom';

// How tall the screen really is, worked out from the screen rather than asked
// for.
//
// His Health readout is what named this, and it took writing the numbers down
// on the screen that was wrong to see it:
//
//   Dashboard   landed 1125 of 1125
//   Map         landed 1052 of 1052
//
// `window.innerHeight` is 1052 on the map. Not the probe, not the document —
// the window. The viewport itself is reported 73 short, the probe agrees with
// it because they are both wrong together, and every drift check read zero
// for that reason. The previous fix then placed the bar at the bottom of a
// viewport that was already 73 short, which is an exact reproduction of the
// bug rather than a fix for it.
//
// `screen` does not collapse. It is in device points — 440 x 956 on his
// phone, the same on every screen of the app and unaffected by page zoom —
// and `innerWidth / screen width` is the zoom the page is drawn at. Width is
// not what goes wrong here, so that ratio is sound, and 956 x 1.1773 is the
// 1125 that four of his five references agreed on all along.
//
// Orientation is read off the window rather than the screen, because iOS
// reports `screen` in portrait terms whichever way the phone is held.
function screenViewport() {
  const s = window.screen || {};
  if (!s.width || !s.height || !window.innerWidth) return 0;
  const portrait = window.innerWidth <= window.innerHeight;
  const across = portrait ? Math.min(s.width, s.height) : Math.max(s.width, s.height);
  const down = portrait ? Math.max(s.width, s.height) : Math.min(s.width, s.height);
  return Math.round(down * (window.innerWidth / across));
}

// The height to put the bar against: the window, unless the screen says the
// window is short of it by a believable amount.
//
// Equal on every screen that is behaving — 1125 and 1125 on his dashboard —
// so this changes nothing there. A screen reading SMALLER than the window is
// the keyboard or something this has not understood, and is ignored: the bar
// stays where `bottom:0` would have put it. More than a bar's worth apart is
// not this bug either.
function trueViewport() {
  const win = window.innerHeight;
  const scr = screenViewport();
  const over = scr - win;
  return over > 0 && over < 200 ? scr : win;
}


// Stop asking the browser where the bottom of the screen is.
//
// Three corrections went in on the back of three different readings of that
// number and all three were wrong, in both directions: measuring the fault
// and subtracting it fixed the map and pushed the dashboard off the bottom,
// and measuring it the other way fixed the dashboard and left the map high.
// The number cannot be trusted and no arithmetic on it is going to be.
//
// What has been true in every single reading, including the frame-by-frame
// one off the recording, is that the header does not move. Pinned to the top
// is right on this phone. Pinned to the bottom is not. So the bottom stops
// being used: each of these is given a `top` instead, worked out from the
// window height and its own height, and `bottom:auto` so the broken anchor is
// out of the picture altogether.
//
// This does not detect the fault and does not need to. It puts the bar in the
// right place whether or not the fault is happening, which is why it is the
// end of this rather than a fourth attempt at it.
//
// `innerHeight` and not the visible area: in an installed app it does not
// shrink when the keyboard comes up, so the bar stays at the bottom of the
// screen behind the keyboard, exactly where `bottom:0` puts it on a browser
// that has this right. Nothing about the keyboard changes.
function anchorFromTop(off) {
  // Nothing is touched without a real number to move it by. `bottom:auto`
  // with no usable `top` drops a fixed element at its static position, and
  // leaving that reachable by accident is what put the sheet at the top of
  // the screen.
  if (!Number.isFinite(off) || off <= 0) return;
  // No gap is read and none is remembered. getComputedStyle hands back
  // `calc(60px + env(...))` rather than a number for these, parseFloat gives
  // NaN, and a fallback of zero brought the map sheet down on top of the bar.
  // They are released by the caller, measured where the stylesheet put them,
  // and moved down by the one number that is wrong.
  for (const el of document.querySelectorAll(BOTTOMED)) {
    const r = el.getBoundingClientRect();
    if (!r.height) continue;            // hidden; it gets one when it is shown
    el.style.top = `${Math.round(r.top + off)}px`;
    el.style.bottom = 'auto';
  }
}

// A `top` worked out from a height is wrong the moment the height changes —
// the map sheet opens and shuts, a toast arrives, the undo bar comes and
// goes. So each pinned thing is watched and re-anchored when its own box
// changes, which also catches the ones that were hidden at the first pass and
// had no height to measure. Re-registering on every settle picks up anything
// the page built after this file ran; observing the same element twice is a
// no-op, and `top` is not a size, so nothing here feeds itself.
// Through settlePinned, never straight into the placing.
//
// It used to call anchorFromTop() with no argument. The offset was undefined,
// `r.top + undefined` is NaN, and `top:NaNpx` is invalid so the browser threw
// it away — but the next line still set `bottom:auto`. A fixed element with
// top and bottom both auto falls back to its STATIC position, which for the
// map sheet is up at the top of the page in document order. That is the sheet
// that "sometimes glitches and goes up top".
//
// Calling settlePinned instead also fixes the quieter half of it: the placing
// assumes everything has just been released, and the observer was not doing
// that, so each firing moved things on top of the last one. A frame of
// debounce because settling changes layout, and nothing here should be able
// to chase its own tail.
let RO_QUEUED = false;
const PINNED_RO = window.ResizeObserver
  ? new ResizeObserver(() => {
    if (!driftApplies() || RO_QUEUED) return;
    RO_QUEUED = true;
    requestAnimationFrame(() => { RO_QUEUED = false; settlePinned(); });
  })
  : null;
function watchPinned() {
  if (!PINNED_RO) return;
  for (const el of document.querySelectorAll(BOTTOMED)) PINNED_RO.observe(el);
}

function settlePinned() {
  const touch = driftApplies();

  // Back to the stylesheet before measuring anything.
  //
  // This is what makes it self-healing, and its absence is what made the
  // last two attempts stick. The collapse is TRANSIENT: his readout showed
  // the dashboard 73 out while window, probe and screen all said 1125, which
  // cannot be true at one instant — so it was true at an earlier one. Every
  // page opens with the viewport short and most recover; the two that never
  // scroll are the two that do not.
  //
  // A pass that measured once and left a fixed `top` behind therefore had a
  // one-in-two chance of freezing the wrong answer: correct it during the
  // collapse, never look again, and the bar is 73 too low for the rest of the
  // session. Releasing first means every pass re-decides from scratch, and a
  // page that has recovered simply gets its stylesheet back.
  if (touch) {
    for (const el of document.querySelectorAll(BOTTOMED)) {
      el.style.top = '';
      el.style.bottom = '';
    }
    void document.body.offsetHeight;
  }

  const seen = bottomDrift();
  if (seen > WORST_DRIFT) WORST_DRIFT = seen;

  // Give the page the rest of the screen, first.
  //
  // The screenshot showed what no number here could: the bar's top border
  // landed at 1033, exactly where the correction put it, and only its first
  // 21 pixels were painted. Below 1054 there was bare page background. The
  // bar was positioned correctly and then clipped.
  //
  // Because the document is 1054 tall. The map sizes itself to the viewport
  // it is told about, nothing else on the page is longer, html and body carry
  // no minimum — so the page genuinely ends at 1054 and the last 71 pixels of
  // the screen are not part of it. Nothing can be drawn there, which is why
  // four rounds of moving the bar into that strip changed the readout and
  // never the screen.
  //
  // It is also exactly what his finger did. Dragging the bottom made the page
  // extend, iOS reconciled the viewport, and it stuck for the session. This
  // is that, without the finger: the document is told to be as tall as the
  // screen really is, and the next pass a tenth of a second later re-measures
  // from scratch. If the viewport comes back — which is what a page that can
  // scroll does — the drift is zero and nothing is moved at all.
  if (touch && seen > 0) {
    const want = `${trueViewport()}px`;
    if (document.documentElement.style.minHeight !== want) {
      document.documentElement.style.minHeight = want;
      void document.body.offsetHeight;
    }
  }

  if (touch && seen > 0) { anchorFromTop(seen); watchPinned(); }
  recordDrift(seen, touch);

  for (const el of document.querySelectorAll('header.top')) {
    const was = el.style.bottom;
    el.style.bottom = '-0.01px';
    void el.offsetHeight;            // forces the layout, which is the point
    el.style.bottom = was;
  }
  sizeHeader();
  kickViewport();
}

// Keep looking for the first few seconds.
//
// The moment the viewport settles is not announced, and on his phone it does
// not always announce itself with a resize either. Three events and two fixed
// delays were not enough to catch both the collapse and the recovery, so the
// first three seconds are simply watched. Each pass is a one-pixel probe and
// a release, it stops on its own, and on a page where nothing is wrong every
// pass is a no-op.
function watchEarly() {
  if (!driftApplies()) return;
  let n = 0;
  const t = setInterval(() => {
    settlePinned();
    if (++n >= 30) clearInterval(t);
  }, 100);
}

function remeasure() {
  settlePinned();
  window.dispatchEvent(new Event('resize'));
}

// Three times, because the moment the zoom settles is not announced.
//
// `visualViewport`'s resize is the event for it and it is the one to trust —
// but on a home-screen launch it can fire before this file has run, and then
// there is nothing left to listen for. So there are also two unconditional
// passes: one on the frame after the first paint, and one a third of a second
// later for the case where iOS takes its time. Both are no-ops when nothing
// was wrong, which is the usual case and every other browser.
// Before any of that, and before the first paint: give the page the screen.
//
// Extending the document after measuring a collapse is a tenth of a second
// too late — the bar is already drawn in the wrong place and the sheet is
// already over it, which is what "it still covers it when first opening"
// describes. Nothing has to go wrong for this to be right: a page on a phone
// should be at least as tall as the phone. Doing it here means the viewport
// has no short page to collapse around in the first place.
//
// Guarded, because a screen height wildly unlike the window is a device this
// has not been reasoned about — a tablet in split view, a desktop with a
// touch screen — and a page taller than its window is a scrollbar nobody
// asked for.
(function giveThePageTheScreen() {
  if (!driftApplies()) return;
  const h = screenViewport();
  if (h > 0 && h < window.innerHeight * 1.3) {
    document.documentElement.style.minHeight = `${h}px`;
  }
}());

requestAnimationFrame(() => requestAnimationFrame(settlePinned));
setTimeout(settlePinned, 350);
watchEarly();
window.addEventListener('load', settlePinned);
window.addEventListener('pageshow', remeasure);
window.addEventListener('orientationchange', settlePinned);
window.addEventListener('resize', settlePinned);
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', remeasure);
}


// ------------------------------------------------- the bar on a phone ------
//
// The same places as the header's tabs, moved to the bottom of the screen
// where a thumb already is, with an icon over each label. At most five, which
// is as many as fit at 390px without the labels being cut in half — and a
// manager has nine, so the fifth is "More" and holds the rest.
//
// Which four show is NAV order, which is already the order of a working day:
// a manager gets how is it going, who is doing what, where are they, what did
// the phones do. Review, Sites, Email and Manage are desk work and sit behind
// More. The one exception is the page you are actually on: if it lives under
// More it is promoted into the last slot, so the bar never shows nothing
// current while you are standing on one of its pages.
function buildTabBar(items) {
  let bar = document.querySelector('nav.tabbar');
  if (!bar) {
    bar = document.createElement('nav');
    bar.className = 'tabbar';
    bar.setAttribute('aria-label', 'Sections');
    document.body.appendChild(bar);
  }
  const here = location.pathname;
  let show = items.slice(0, 5);
  let rest = [];
  if (items.length > 5) {
    show = items.slice(0, 4);
    rest = items.slice(4);
    const i = rest.findIndex((n) => n.href === here);
    if (i >= 0) {
      const promoted = rest.splice(i, 1)[0];
      rest.unshift(show[3]);
      show[3] = promoted;
    }
  }
  const item = (n) => `<a href="${n.href}"${n.href === here ? ' aria-current="page"' : ''}>${
    NAVICON[n.icon] || NAVICON.more}<span>${esc(n.label)}</span></a>`;
  setHTML(bar, show.map(item).join('')
    + (rest.length ? `<button id="btnMore" aria-label="More sections">${NAVICON.more}
      <span>More</span></button>` : ''));
  if (rest.length) {
    document.getElementById('btnMore').onclick = () => {
      openSheet(`<h3>More</h3>
        <div class="alist">${rest.map((n) => `<a class="arow" href="${n.href}">
          <span class="nm"><strong>${esc(n.label)}</strong></span></a>`).join('')}</div>
        <div class="sheet-actions"><button class="btn ghost" data-close>Close</button></div>`);
    };
  }
}

// The one thing a page is for, within reach of a thumb.
//
// A page's primary action lives top right on a desk, which is where the eye
// finishes reading the title. On a phone that is the one place it is useless:
// by the time somebody has read the screen they have scrolled past it. So on
// a phone a copy of it is pinned above the tab bar — a copy, so every screen
// keeps one button with one handler and nothing has to be wired twice.
// The button itself is moved, not copied. A second button wired to the first
// is two things to keep in step and two things for anything else on the page
// to find; this way there is exactly one "Log a referral" on screen, in the
// place that screen width makes it most reachable.
function stickyPrimary(id) {
  const btn = document.getElementById(id);
  if (!btn || btn.dataset.sticky) return;
  btn.dataset.sticky = '1';
  const home = document.createComment('sticky-home');
  btn.parentNode.insertBefore(home, btn);
  const bar = document.createElement('div');
  bar.className = 'stickyact';
  document.body.appendChild(bar);

  const place = () => {
    const narrow = window.matchMedia('(max-width:760px)').matches;
    if (narrow) {
      if (btn.parentNode !== bar) bar.appendChild(btn);
    } else if (btn.parentNode === bar) {
      home.parentNode.insertBefore(btn, home);
    }
    bar.hidden = !narrow;
    document.body.classList.toggle('has-stickyact', narrow);
  };
  place();
  window.addEventListener('resize', place);
  window.addEventListener('orientationchange', place);
}

// ------------------------------------------- second-level tabs -------------
//
// Assign, Map, Review, Calls and Manage each had their own row of view
// buttons; they are one segmented control now (see app.css). This is the part
// that cannot be done in CSS: when the pills genuinely will not fit on a
// phone, the row becomes a dropdown rather than wrapping onto three lines or
// clipping the last label — which is what used to happen to the caller's
// "Confirming tomorrow".
//
// The buttons stay in the DOM and stay the thing that is clicked; the select
// just finds the right one and clicks it. That keeps every screen's own view
// handling untouched.
// Which attribute a row of tabs uses to say what it switches to. The second-
// level tabs use data-view; the Data pane's list uses data-data. One function
// handles both, because the problem they have is the same one: more labels
// than a 390px screen has room for.
const segKey = (el) => (el && el.dataset && (el.dataset.view || el.dataset.data)) || '';

function segmentize() {
  for (const bar of document.querySelectorAll(
    'main nav.tabs, nav.subnav, main .subnav, .datanav')) {
    const items = () => [...bar.children].filter((c) => segKey(c) && !c.hidden);
    if (items().length < 2) continue;

    let sel = bar.previousElementSibling;
    if (!sel || !sel.classList.contains('segsel')) {
      sel = document.createElement('select');
      sel.className = 'segsel';
      sel.setAttribute('aria-label', 'Which view');
      bar.parentNode.insertBefore(sel, bar);
      sel.addEventListener('change', () => {
        const b = [...bar.children].find((c) => segKey(c) === sel.value);
        if (b) b.click();
      });
      // A view can also change from somewhere other than this control — a
      // query string, a link, a keyboard shortcut — so the dropdown re-reads
      // which button is current rather than trusting its own last value.
      bar.addEventListener('click', () => setTimeout(() => segsync(bar, sel), 0));
    }
    segsync(bar, sel);

    // Measure with the pills visible, or they measure zero and the row can
    // never come back when the screen is turned sideways.
    bar.classList.remove('as-select');
    const list = items();
    const need = list.reduce((a, b) => a + b.getBoundingClientRect().width, 0) + 8 * (list.length - 1);
    const narrow = window.matchMedia('(max-width:760px)').matches;
    const over = need > bar.clientWidth - 2;
    sel.classList.toggle('on', narrow && over);
    bar.classList.toggle('as-select', narrow && over);
  }
}
function segsync(bar, sel) {
  const list = [...bar.children].filter((c) => segKey(c) && !c.hidden);
  // aria-current="false" is how the tab rows mark the ones that are NOT
  // current, so the attribute being present means nothing on its own.
  const on = (b) => ['true', 'page'].includes(b.getAttribute('aria-current'));
  setHTML(sel, list.map((b) => `<option value="${esc(segKey(b))}"${
    on(b) ? ' selected' : ''}>${esc((b.textContent || '').trim())}</option>`).join(''));
}
window.addEventListener('resize', () => segmentize());
window.addEventListener('orientationchange', () => segmentize());

let ME = null;
let PREFS = {};

// Density and text size are set on <html> before the body paints, so the page
// does not visibly resize a moment after it loads.
function applyPrefs(p) {
  PREFS = p || {};
  const el = document.documentElement;
  el.dataset.density = PREFS.density || 'comfortable';
  el.dataset.text = PREFS.text || 'normal';
  // The text size changes the header's height, and the body reserves that
  // height so nothing starts underneath it. That measurement was taken once
  // at boot and on resize — neither of which happens when somebody picks a
  // text size — so a person on large text had the first few millimetres of
  // every page sliding under the header, and one on small text had a strip of
  // nothing above every page. A setting whose whole purpose is legibility.
  //
  // After a frame, because the new size has to be laid out before it can be
  // measured.
  requestAnimationFrame(sizeHeader);
}

// ------------------------------------------------- follow-ups on a queue ---
//
// Everything this person owes somebody else, at the top of whatever their own
// screen is. A rep's queue is a route, a caller's is a list of numbers and
// intake's is referrals to log — but a promise made on the phone, a revisit
// date written at a door and a referral to chase are all the same kind of
// thing, and before this they each lived only on the screen that created them.
//
// Nothing is ticked off here. An item leaves on its own when the call is
// logged or the visit happens; see src/followups.js for why there is no table
// of items and no second place to mark one done.
//
// A failure is silent on purpose. This sits above somebody's actual work, and
// a red error where the strip should be would make a caller think their queue
// was broken when it is only this that could not load.
document.addEventListener('click', (e) => {
  const b = e.target.closest('.fudone');
  if (!b) return;
  e.preventDefault();
  b.disabled = true;
  api.post(`/api/leads/task/${Number(b.dataset.task)}/done`, {})
    .then(() => {
      const host = b.closest('[id]');
      return mountFollowups(host ? host.id : 'myFollowups');
    })
    .catch((err) => { toast(err.message); b.disabled = false; });
});

async function mountFollowups(where) {
  const host = typeof where === 'string' ? document.getElementById(where) : where;
  if (!host) return;
  let r = null;
  try { r = await api.get('/api/followups'); } catch (e) { return; }
  if (!r || !r.total) { host.hidden = true; setHTML(host, ''); return; }

  const kinds = r.kinds || {};
  const rows = r.items.slice(0, 6).map((i) => {
    const late = i.overdue_days > 0;
    // Something asked of you by name can be finished by you. Everything
    // else on this strip leaves on its own when the call is logged or the
    // visit happens, so only a handed task gets a button — and it is a
    // button rather than part of the link, so tapping the row still opens
    // the practice.
    const done = i.kind === 'task' && i.ref_id
      ? `<button class="btn ghost sm fudone" data-task="${i.ref_id}">Done</button>` : '';
    return `<div class="furow-wrap">
      <a class="furow" href="${esc(i.link)}">
      <span class="chip ${late ? (i.overdue_days >= 14 ? 'over' : 'warn') : ''}">${
  late ? plural(i.overdue_days, 'day') : (i.due_on ? 'due' : 'open')}</span>
      <span class="nm"><strong>${esc(i.name)}</strong><small>${esc(i.why)}</small></span>
      <span class="eyebrow">${esc((kinds[i.kind] || {}).label || i.kind)}</span>
    </a>${done}</div>`;
  }).join('');

  host.hidden = false;
  setHTML(host, `<div class="fustrip${r.overdue ? ' is-late' : ''}">
    <h3>Your follow ups — ${r.total}${r.overdue ? ` · ${r.overdue} overdue` : ''}</h3>
    ${rows}
    ${r.total > 6 ? `<p class="footnote">${r.total - 6} more.</p>` : ''}
  </div>`);
}

async function boot() {
  const me = await api.get('/api/me');
  if (!me) return null;
  ME = me;
  markReadOnly();
  applyPrefs(me.prefs);
  const base = await api.get('/api/settings/base');

  const header = document.querySelector('header.top .wrap');
  if (header) {
    // A hidden tab is hidden, not forbidden: the page still opens if you have
    // its link, because hiding it is a tidiness choice and not a permission.
    const hidden = new Set(PREFS.hidden_tabs || []);
    const mine = NAV
      // A tab can name more than one permission — any of them opens it.
      // Assign and Manage do, so an owner gets both as reads.
      .filter((n) => (Array.isArray(n.perm) ? n.perm : [n.perm])
        .some((p) => me.can.includes(p)))
      // "unless" is how one screen can be somebody's whole job and a tab
      // inside somebody else's page: see Referrals above.
      .filter((n) => !n.unless || !me.can.includes(n.unless) || location.pathname === n.href)
      .filter((n) => !hidden.has(n.href) || location.pathname === n.href);
    const links = mine
      .map((n) => `<a href="${n.href}"${location.pathname === n.href ? ' aria-current="page"' : ''}>${n.label}${
        n.badge ? `<span class="tabn" id="tabn-${n.badge}" hidden></span>` : ''}</a>`)
      .join('');
    setHTML(header, `
      <div class="top-in">
        <h1 class="brand">Route<span>·</span>Board<small>2.0</small></h1>
        <!-- The name, not the address. Everybody using this works there, and
             the street was taking the width that the pharmacy's own name and
             the page's controls needed. It is still on the Data screen, where
             somebody might change it, and still on the intro email, where the
             reader does not know it. -->
        <span class="basename">${esc(base.name)}</span>
        <div class="top-right">
          ${me.can.includes('chat') ? `<a class="hbtn" id="btnMsgs" href="/chat"
            title="Messages" aria-label="Messages"${
  location.pathname === '/chat' ? ' aria-current="page"' : ''}>${ICON.msg}
            <span class="hbtn-n" id="msgN" hidden></span></a>` : ''}
          <button class="hbtn" id="btnBell" title="What has been handed to you"
            aria-label="Notifications">${ICON.bell}
            <span class="hbtn-n" id="bellN" hidden></span>
          </button>
          <button class="whoami" id="btnPrefs" title="Your settings"
            aria-label="Your settings">
            <span class="wname">${esc(me.user.name)} · ${esc(roleLabel(me.user.role))}</span>
            <span class="winit" aria-hidden="true">${esc(initialsOf(me.user.name))}</span>
          </button>
          <button class="btn ghost sm" id="btnLogout">Sign out</button>
        </div>
      </div>
      <nav class="tabs">${links}</nav>`);
    buildTabBar(mine);
    segmentize();
    sizeHeader();
    document.getElementById('btnLogout').onclick = async () => {
      await api.post('/api/logout', {});
      location.href = '/login';
    };
    document.getElementById('btnPrefs').onclick = openPrefs;
    document.getElementById('btnBell').onclick = openNotices;
    // The bell is for work handed to you; the message badge is somebody
    // waiting on an answer. Two different things, two badges, one request.
    refreshBadges().catch(() => {});
    // If this browser already has permission, re-register the subscription now.
    // Not to ask for anything — permission is only ever requested on a tap —
    // but because browsers rotate a subscription on their own schedule, and a
    // rotation nobody notices is a phone that has quietly stopped buzzing. The
    // only reliable moment to catch it is a page load.
    pushSync().catch(() => {});
    // The bell and the message count ride the same heartbeat as the page
    // itself — see live() below.
    // On the heartbeat, but not on every beat of it.
    //
    // The tick is five seconds because two people working the same list have
    // to see each other's work as it happens. A badge does not: anything
    // urgent enough to need five-second freshness buzzes the phone, and
    // polling two counts twelve times a minute per open tab is most of the
    // request log for numbers that change a few times a day.
    let beat = 0;
    onTick(() => {
      beat += 1;
      if (beat % BADGE_EVERY) return Promise.resolve();
      return refreshBadges();
    });
  }
  return { me, base };
}

// ------------------------------------------------ photographs of a practice ---
//
// Two things worth having a picture of, and both are answers to a question a
// rep asks out loud: which of these doors is it, and who do I ask for. The
// building shot saves somebody circling a business park; the card means the
// coordinator's name and direct line are not in one person's wallet.
//
// The shrinking below is the part that matters. A photograph straight off a
// phone is three to five megabytes, and a hundred of those is a slow screen
// and a database nobody wants to back up. Re-drawing it at 1600px on the long
// edge and encoding it as a reasonable JPEG brings it to roughly two hundred
// kilobytes with no visible difference on a screen this size — and it happens
// before the upload, so the slow part of a phone connection never carries the
// full-size file at all.

const PHOTO_KINDS = { building: 'Front of the building', card: 'Business card' };
const PHOTO_MAX_EDGE = 1600;

// Get at the pixels without going through a URL.
//
// The obvious way is URL.createObjectURL and an <img>, and it does not work
// here: the page's content security policy allows images from this origin,
// from data: and from https:, and a blob: URL is none of those, so the browser
// refuses to load it and the only clue is a console line. createImageBitmap
// takes the file itself and needs no URL at all. The fallback is a data: URL,
// which the policy does allow — slower and heavier, but it works everywhere.
async function decodeImage(file) {
  if (window.createImageBitmap) {
    try { return await createImageBitmap(file); } catch (e) { /* fall through */ }
  }
  const dataUrl = await new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.onerror = () => reject(new Error('That file could not be read.'));
    fr.readAsDataURL(file);
  });
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('That file is not a picture.'));
    img.src = dataUrl;
  });
}

async function shrinkImage(file) {
  const img = await decodeImage(file);
  const scale = Math.min(1, PHOTO_MAX_EDGE / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * scale));
  const h = Math.max(1, Math.round(img.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  canvas.getContext('2d').drawImage(img, 0, 0, w, h);
  if (img.close) img.close();
  return new Promise((resolve) => {
    // A canvas that refuses to encode — some browsers, some formats — falls
    // back to sending the original rather than failing outright.
    canvas.toBlob((blob) => resolve(blob || file), 'image/jpeg', 0.82);
  });
}

async function loadPhotos(siteId) {
  const box = document.getElementById('sitePhotos');
  if (!box || Number(box.dataset.site) !== Number(siteId)) return;
  let list = [];
  try {
    list = (await api.get(`/api/sites/${siteId}/photos`)).photos || [];
  } catch (e) { setHTML(box, '<p class="sub">Could not load the photos.</p>'); return; }

  setHTML(box, `
    ${list.length ? `<div class="shots">${list.map((p) => `
      <figure class="shot">
        <a href="/api/photos/${p.id}" target="_blank" rel="noopener">
          <img src="/api/photos/${p.id}" alt="${esc(PHOTO_KINDS[p.kind] || p.kind)}" loading="lazy">
        </a>
        <figcaption>
          <span>${esc(PHOTO_KINDS[p.kind] || p.kind)}${p.caption ? ` — ${esc(p.caption)}` : ''}</span>
          <button class="link" data-rmphoto="${p.id}">remove</button>
        </figcaption>
      </figure>`).join('')}</div>`
    : '<p class="sub" style="margin:6px 0">No pictures yet. The front of the building saves '
      + 'the next person circling the parking lot; a card keeps the coordinator\'s name out of '
      + 'somebody\'s wallet.</p>'}
    <div class="shotadd">
      <label class="btn ghost sm">Add the building
        <input type="file" accept="image/*" capture="environment" hidden
          data-addphoto="building" data-site="${siteId}"></label>
      <label class="btn ghost sm">Add a card
        <input type="file" accept="image/*" capture="environment" hidden
          data-addphoto="card" data-site="${siteId}"></label>
      <span class="footnote" id="shotNote">Nobody in the shot, and nothing with a patient on it.</span>
    </div>`);
}

document.addEventListener('change', async (e) => {
  const input = e.target.closest('[data-addphoto]');
  if (!input || !input.files || !input.files[0]) return;
  const siteId = Number(input.dataset.site);
  const note = document.getElementById('shotNote');
  const say = (m) => { if (note) setText(note, m); };
  say('Preparing the picture…');
  try {
    const small = await shrinkImage(input.files[0]);
    const fd = new FormData();
    fd.append('photo', small, 'photo.jpg');
    fd.append('kind', input.dataset.addphoto);
    say('Uploading…');
    await api.form(`/api/sites/${siteId}/photos`, fd);
    await loadPhotos(siteId);
    toast('Picture added');
  } catch (err) {
    say(err.message || 'That did not upload.');
  }
  input.value = '';
});

document.addEventListener('click', async (e) => {
  const rm = e.target.closest('[data-rmphoto]');
  if (!rm) return;
  const box = document.getElementById('sitePhotos');
  rm.disabled = true;
  try {
    await api.del(`/api/photos/${Number(rm.dataset.rmphoto)}`);
    await loadPhotos(Number(box.dataset.site));
  } catch (err) { toast(err.message); rm.disabled = false; }
});

// --- keeping the screen current ---------------------------------------------
//
// Everything in this app is somebody else's work arriving: a manager adds two
// stops to a route, a caller logs the practice a rep is about to walk into, a
// referral lands while the manager is looking at the dashboard. Before this,
// the only way to see any of it was to pull down and reload — which means the
// screen in front of you is right for about as long as you have been looking
// at it.
//
// So every screen refreshes itself. The rules are the ones that decide
// whether that feels like a live app or like a page that keeps moving under
// your hands:
//
//   not while hidden        a phone in a pocket polls nothing. The tick is
//                           skipped outright when the tab is not visible, and
//                           fires once the moment it comes back — which is
//                           the moment that actually matters, because it is
//                           when somebody is about to read it.
//   not while typing        a refresh that redraws the form somebody is
//                           filling in is worse than a stale page. Any open
//                           sheet or focused field skips the tick.
//   never stacked           a slow response does not queue up behind itself.
//   never load-bearing      a failed refresh is silent; the page keeps what
//                           it had.
//
// Five seconds. Two people working the same list need to see each other's
// work as it happens, not half a minute later — a caller who rings a practice
// the rep is standing outside of has already wasted the call.
//
// It costs about 5,800 requests across an eight-hour day per open screen,
// which sounds like a lot and is not: each one is a small JSON read against a
// warm query, and the browser skips every tick while the tab is in the
// background or somebody is typing. If it ever does become a load, this is
// the one number to raise.
const TICK_MS = 5000;
// How many ticks between badge refreshes. Six, so half a minute — the same
// cadence the manager screens redraw at.
const BADGE_EVERY = 6;
const TICKS = [];
let ticking = false;

// A refresh nobody asked for should not announce itself. The loading bar is
// there to say "your click is being worked on"; drawing it every few seconds
// on its own turns it into a flicker at the top of the screen that means
// nothing. Requests made during a tick are silent — a human-initiated one
// still lights it.
let QUIET = 0;

function onTick(fn) { if (typeof fn === 'function') TICKS.push(fn); }

function typingNow() {
  const el = document.activeElement;
  if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return true;
  const scrim = document.getElementById('scrim');
  if (scrim && !scrim.hidden) return true;             // a sheet is open
  const detail = document.getElementById('detail');
  if (detail && !detail.hidden) return true;           // the caller's form
  return false;
}

// A refresh redraws whole sections of the page. While the new content is
// being written the page is briefly shorter than it was, and the browser does
// the only thing it can with a scroll position past the end of a short page:
// it moves you to the top. Every five seconds. Reading the bottom of a list
// became impossible.
//
// The same redraw closes anything the reader had opened, because a <details>
// that has just been written is a <details> that was never opened.
//
// So a tick remembers where the reader was and what they had open, and puts
// both back — unless they moved themselves while it was working, in which
// case where they are now is where they want to be and nothing touches it.
function keyFor(d, seen) {
  const s = d.querySelector('summary');
  const base = d.id ? `#${d.id}`
    : `${(s ? s.textContent : '').trim().slice(0, 60)}|${d.className || ''}`;
  const n = (seen.get(base) || 0) + 1;
  seen.set(base, n);
  return `${base}#${n}`;
}

const openDetails = () => {
  const seen = new Map();
  const open = new Set();
  for (const d of document.querySelectorAll('details')) {
    const k = keyFor(d, seen);
    if (d.open) open.add(k);
  }
  return open;
};

const reopenDetails = (open) => {
  if (!open.size) return;
  const seen = new Map();
  for (const d of document.querySelectorAll('details')) {
    if (open.has(keyFor(d, seen)) && !d.open) {
      d.open = true;
      // Putting the foldout back is the app's own deliberate change, so the
      // containers above it are told their new contents are correct. Without
      // this the next tick sees a subtree that no longer matches what was
      // rendered, rebuilds it, closes the foldout, and this line reopens it —
      // once per tick, for ever, which is what "it closes and opens again on
      // every refresh" was.
      markHTMLUp(d);
    }
  }
};

async function runTicks({ force = false } = {}) {
  if (ticking || document.hidden) return;
  if (!force && typingNow()) return;
  ticking = true;
  QUIET += 1;

  const y = window.scrollY;
  const wasOpen = openDetails();

  // Listening for the scroll event would not work: when the page shortens
  // mid-redraw the browser scrolls the page itself and fires exactly the same
  // event, so the tick would read its own damage as the reader moving and
  // leave them at the top. These are the things only a person does.
  let moved = false;
  const note = () => { moved = true; };
  const MOVES = ['wheel', 'touchstart', 'touchmove', 'pointerdown', 'keydown'];
  MOVES.forEach((t) => window.addEventListener(t, note, { passive: true }));

  try {
    for (const fn of TICKS) {
      try { await fn(); } catch (e) { /* a stale screen beats a broken one */ }
    }
  } finally {
    MOVES.forEach((t) => window.removeEventListener(t, note));
    reopenDetails(wasOpen);
    // reopenDetails can make the page taller again, so the scroll goes back
    // after it, not before.
    if (!moved && window.scrollY !== y) window.scrollTo(0, y);
    QUIET -= 1;
    ticking = false;
  }
}

/**
 * Register this screen's own refresh. Call it once, with the function that
 * reloads what the page is showing.
 */
function live(fn, { every } = {}) {
  // Five seconds is right for a screen two people are working at once — a
  // caller and a rep on the same practice. It is wrong for a screen that
  // shows the shape of a month: nothing on it changes between one glance and
  // the next, and redrawing six weeks of rows every five seconds costs more
  // than it tells anybody. A screen that knows better says so.
  if (!every || every <= TICK_MS) {
    onTick(fn);
    return fn;
  }
  let last = 0;
  onTick(async () => {
    const now = Date.now();
    if (now - last < every) return;
    last = now;
    await fn();
  });
  return fn;
}

// Opening or closing a foldout is a deliberate change to a rendered subtree,
// whoever does it. The tick re-baselines the ones it restores itself; this
// covers the reader opening one by hand, which otherwise costs a rebuild on
// the next tick — the foldout shuts in front of them a moment after they
// opened it, and only settles once the restore has run.
document.addEventListener('toggle', (e) => {
  if (e.target && e.target.tagName === 'DETAILS') markHTMLUp(e.target);
}, true);

setInterval(() => runTicks(), TICK_MS);
// Coming back to the app is the one moment worth refreshing immediately: the
// phone has been in a pocket and everything on screen is as old as the walk
// from the car.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) runTicks({ force: true });
});
window.addEventListener('focus', () => runTicks());
window.addEventListener('online', () => runTicks({ force: true }));
// Safari, and iOS especially, can put a whole page to one side when you
// navigate away and hand it back later untouched — no reload, no scripts
// re-run, every timer frozen where it stopped. A page restored that way is as
// old as whenever it was last looked at, which on a phone that gets switched
// between apps all day can be hours. Nothing above catches it, because from
// the page's point of view nothing happened. This does: the first thing a
// restored page does is ask the server what is going on, which also settles
// whether it is still the current build.
window.addEventListener('pageshow', (e) => { if (e.persisted) runTicks({ force: true }); });

// --- what has been handed to you --------------------------------------------
//
// A manager builds a rep's route or gives a caller a list of practices, and
// before this nothing told them. They found out by opening the app and
// noticing, which on a day they did not open it early meant not finding out.

let NOTICES = [];

// The two badges in the header, from one request.
//
// They used to be two, on the same heartbeat, which is four requests a minute
// to put two small numbers on a screen — and the bell's request fetched the
// twenty most recent notices in full every time, to show a count. The items
// are only wanted when somebody opens the bell, and openNotices fetches them
// then anyway.
async function refreshBadges() {
  const bell = document.getElementById('bellN');
  const msg = document.getElementById('msgN');
  if (!bell && !msg) return;
  const r = await api.get('/api/pulse');

  if (bell) {
    bell.hidden = !r.notifications;
    setText(bell, r.notifications > 9 ? '9+' : String(r.notifications));
    const b = document.getElementById('btnBell');
    if (b) b.classList.toggle('on', !!r.notifications);
  }
  if (msg) {
    msg.hidden = !r.messages;
    // Empty rather than "0" when there is nothing: a hidden element still
    // carries its text, and an icon that reads "Messages0" to a screen reader
    // is worse than no badge.
    setText(msg, r.messages ? (r.messages > 9 ? '9+' : String(r.messages)) : '');
    const b = document.getElementById('btnMsgs');
    if (b) b.classList.toggle('on', !!r.messages);
  }
}

// The notices themselves, which only the bell sheet needs.
async function loadNotices() {
  const r = await api.get('/api/notifications?limit=20');
  NOTICES = r.items || [];
  await refreshBadges().catch(() => {});
}

// Kept as a name because several screens call it after sending a message.
// Both badges come from one request now; see refreshBadges above.
function refreshChatBadge() {
  return refreshBadges().catch(() => {});
}

function noticeLine(x) {
  return `<li class="${x.read_at ? '' : 'rel'}">
    <b>${esc(x.title)}</b>
    ${x.body ? `<small>${esc(x.body)}</small>` : ''}
    <small>${x.actor_name ? esc(x.actor_name) + ' · ' : ''}${fmtDateTime(x.created_at)}</small>
    ${x.link ? `<a href="${esc(x.link)}">Open</a>` : ''}
  </li>`;
}

async function openNotices() {
  await loadNotices().catch(() => {});
  openSheet(`
    <h3>Handed to you</h3>
    <div id="alertRow" class="alertrow"></div>
    ${NOTICES.length
      ? `<ul class="roster">${NOTICES.map(noticeLine).join('')}</ul>`
      : `<div class="empty"><p>Nothing yet. When a manager builds you a route or
         hands you ${T.offices} to call, it shows up here.</p></div>`}
    <div class="sheet-actions">
      ${NOTICES.some((x) => !x.read_at)
        ? '<button class="btn ghost" id="noticeRead">Mark all read</button>' : ''}
      <button class="btn blue" data-close>Close</button>
    </div>`);
  const b = document.getElementById('noticeRead');
  if (b) b.onclick = async () => {
    try { await api.post('/api/notifications/read', {}); } catch (e) { /* best effort */ }
    await refreshBadges().catch(() => {});
    closeSheet();
  };
  paintAlertRow();
}

// --- alerts that reach a closed phone ---------------------------------------
//
// The bell above only works once somebody opens the app. This is the part that
// buzzes a phone that is in a pocket: a service worker (/sw.js) registered with
// the browser, a subscription posted to the server, and the server pushing
// through Google's or Apple's push service. See src/push.js.
//
// Everything here is best-effort and everything degrades to the bell. A
// browser that cannot do it, a person who says no, a server with no keys set
// up: all of those end with the bell still working and a line of text saying
// why the buzzing does not.
//
// Permission is only ever asked for on a tap. Browsers penalise a site that
// asks on load — Chrome silently refuses it outright after a few dismissals,
// and Firefox blocks it until the user clicks something — so the only call to
// requestPermission() in this file sits inside a click handler.

const PUSH_OK = 'serviceWorker' in navigator && 'PushManager' in window
  && 'Notification' in window;

// iOS is the one platform where "your browser cannot do this" is wrong advice.
// Safari can, from 16.4, but only once the app has been added to the home
// screen — so the fix is an install, not a different browser, and the message
// has to say so.
const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const INSTALLED = window.navigator.standalone === true
  || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);

let PUSH_CFG = null;   // { key, configured } from the server, fetched once

async function pushConfig() {
  if (PUSH_CFG) return PUSH_CFG;
  PUSH_CFG = await api.get('/api/push/key').catch(() => ({ configured: false }));
  return PUSH_CFG;
}

// applicationServerKey wants bytes. Chrome accepts the base64url string, Safari
// has not always, and the conversion is six lines.
function keyBytes(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
  return out;
}

async function swReady() {
  // Registering is idempotent: the browser compares the bytes of /sw.js with
  // the copy it holds and only does anything if they differ.
  const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  // register() resolves before the worker is usable on a first visit, and
  // subscribing against a worker that is still installing throws.
  return navigator.serviceWorker.ready.then(() => reg);
}

/**
 * Hand the browser's subscription to the server.
 *
 * Called on every page load once alerts are on, not only when they are
 * switched on, because browsers rotate a subscription on their own schedule.
 * The server's upsert makes the no-change case free.
 */
async function pushSync() {
  if (!PUSH_OK || Notification.permission !== 'granted') return false;
  const cfg = await pushConfig();
  if (!cfg.configured || !cfg.key) return false;
  const reg = await swReady();
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      // Required, and a promise rather than a setting: every push this app
      // sends results in a visible notification. /sw.js keeps that promise.
      userVisibleOnly: true,
      applicationServerKey: keyBytes(cfg.key),
    });
  }
  await api.post('/api/push/subscribe', {
    subscription: sub.toJSON(),
    // So somebody with alerts on a phone and a laptop can tell which is which
    // when turning one off. Deliberately coarse — the full user agent string
    // is a fingerprint and tells them nothing they do not know.
    label: deviceLabel(),
  });
  return true;
}

function deviceLabel() {
  const ua = navigator.userAgent;
  const kind = IS_IOS ? 'iPhone or iPad'
    : /Android/.test(ua) ? 'Android phone'
      : /Macintosh/.test(ua) ? 'Mac'
        : /Windows/.test(ua) ? 'Windows PC' : 'Computer';
  const browser = /EdgA?\//.test(ua) ? 'Edge'
    : /OPR\//.test(ua) ? 'Opera'
      : /Firefox\//.test(ua) ? 'Firefox'
        : /Chrome\//.test(ua) ? 'Chrome'
          : /Safari\//.test(ua) ? 'Safari' : 'browser';
  return `${kind} · ${browser}`;
}

async function pushOff() {
  if (!PUSH_OK) return;
  try {
    const reg = await navigator.serviceWorker.getRegistration('/');
    const sub = reg && await reg.pushManager.getSubscription();
    if (sub) {
      // Tell the server before unsubscribing: once the browser has dropped it
      // the endpoint is gone from this page and the row would sit on the
      // server failing until a push service got round to answering 410.
      await api.post('/api/push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
      await sub.unsubscribe();
    }
  } catch (e) { /* best effort; the row expires on its own either way */ }
}

// What state are we in, and what is the one thing the person can do about it?
async function alertState() {
  if (!PUSH_OK) {
    return IS_IOS && !INSTALLED
      ? { how: 'install', text: 'Add Route Board to your home screen to get alerts on this iPhone. Share button, then "Add to Home Screen" — then open it from the icon.' }
      : { how: 'no', text: 'This browser cannot send alerts. The bell above still works whenever you open the app.' };
  }
  const cfg = await pushConfig();
  if (!cfg.configured) {
    return { how: 'unset', text: 'Alerts to your phone are not set up on this server yet.' };
  }
  if (Notification.permission === 'denied') {
    return { how: 'blocked', text: 'Alerts are blocked for this site in your browser settings. Undo it there — on a phone, the padlock or "aA" next to the address, then Notifications.' };
  }
  if (Notification.permission === 'granted') {
    let sub = null;
    try {
      const reg = await navigator.serviceWorker.getRegistration('/');
      sub = reg && await reg.pushManager.getSubscription();
    } catch (e) { /* treat as not subscribed */ }
    return sub
      ? { how: 'on', text: `Alerts are on for this device (${deviceLabel()}).` }
      : { how: 'ask', text: 'Alerts are allowed but not switched on for this device.' };
  }
  return { how: 'ask', text: 'Get a notification on this device when a route or calls are assigned to you, even with the app closed.' };
}

async function paintAlertRow(id = 'alertRow') {
  const el = document.getElementById(id);
  if (!el) return;
  const s = await alertState();
  const btn = {
    ask: '<button class="btn blue sm" id="alertOn">Turn on alerts</button>',
    on: '<button class="btn ghost sm" id="alertTest">Send a test</button>'
      + '<button class="btn ghost sm" id="alertOff">Turn off</button>',
  }[s.how] || '';
  setHTML(el, `<p>${esc(s.text)}</p>${btn ? `<div class="alertrow-b">${btn}</div>` : ''}`);

  const on = document.getElementById('alertOn');
  if (on) on.onclick = async () => {
    on.disabled = true;
    setText(on, 'Asking…');
    try {
      // Inside the click, never outside it. See the note above.
      const p = await Notification.requestPermission();
      if (p !== 'granted') return paintAlertRow(id);
      await pushSync();
    } catch (e) {
      setHTML(el, `<p>Could not switch alerts on: ${esc(e.message)}</p>`);
      return undefined;
    }
    return paintAlertRow(id);
  };

  const off = document.getElementById('alertOff');
  if (off) off.onclick = async () => {
    off.disabled = true;
    await pushOff();
    return paintAlertRow(id);
  };

  const test = document.getElementById('alertTest');
  if (test) test.onclick = async () => {
    test.disabled = true;
    setText(test, 'Sending…');
    try {
      const r = await api.post('/api/push/test', {});
      setText(test, r.sent ? 'Sent — look at your screen' : 'Nothing went out');
      // A test that reached nothing means the subscription this page thinks it
      // has is not one the server holds. Re-reading the state says so rather
      // than leaving a dead "Send a test" button that looks like it worked.
      if (!r.sent) setTimeout(() => paintAlertRow(id), 1500);
    } catch (e) {
      setText(test, 'Could not send');
    }
  };
}

// ---- your settings --------------------------------------------------------
// Behind your own name in the header, because that is whose settings they are.
function openPrefs() {
  const p = { ...PREFS };
  const opts = (ME.pref_options || {});
  const mine = NAV.filter((n) => ME.can.includes(n.perm));
  const pick = (key, label, note) => `
    <label class="f"><span class="eyebrow">${label}</span>
      <select id="pf_${key}">${(opts[key] || []).map((o) =>
        `<option value="${esc(o.value)}"${p[key] === o.value ? ' selected' : ''}>${esc(o.label)}</option>`
      ).join('')}</select></label>
    ${note ? `<p class="footnote" style="margin:-6px 0 12px">${note}</p>` : ''}`;

  const hidden = new Set(p.hidden_tabs || []);
  openSheet(`
    <h3>Your settings</h3>
    <p class="sub">Yours alone — they follow you to any device you sign in on,
      and change nothing for anyone else.</p>
    ${pick('start', 'Open on', 'Where you land when you sign in.')}
    ${pick('density', 'Spacing')}
    ${pick('text', 'Text size')}
    <span class="eyebrow">Tabs to show</span>
    <div class="tabpick" id="pfTabs">${mine.map((n) => `
      <label class="${hidden.has(n.href) ? '' : 'on'}" data-tab="${n.href}">
        <input type="checkbox" value="${n.href}"${hidden.has(n.href) ? '' : ' checked'}>
        ${esc(n.label)}</label>`).join('')}</div>
    <p class="footnote">Hiding a tab only takes it off your header. The page
      still works if you have the link, and the page you open on is never hidden.</p>
    <div class="sheet-actions">
      <button class="btn ghost" data-close>Cancel</button>
      <button class="btn blue" id="pfSave">Save</button>
    </div>
    <!-- Your own name is the menu: the settings above, then the two things
         that belong behind a name rather than in front of the work. On a
         phone the header has no room for a Sign out button at all, and here
         nobody presses it by accident on a bumpy road. -->
    <p class="footnote" style="display:flex;gap:18px;justify-content:center;margin-top:20px">
      ${ME.can.includes('help') ? '<a href="/help">Help</a>' : ''}
      <button class="link" id="pfOut">Sign out of Route Board</button></p>`);

  document.getElementById('pfOut').onclick = async () => {
    await api.post('/api/logout', {});
    location.href = '/login';
  };
  document.getElementById('pfTabs').addEventListener('change', (e) => {
    const l = e.target.closest('label');
    if (l) l.classList.toggle('on', e.target.checked);
  });
  document.getElementById('pfSave').onclick = async () => {
    const body = {
      start: document.getElementById('pf_start').value,
      density: document.getElementById('pf_density').value,
      text: document.getElementById('pf_text').value,
      hidden_tabs: [...document.querySelectorAll('#pfTabs input:not(:checked)')].map((b) => b.value),
    };
    try {
      const r = await api.put('/api/me/prefs', body);
      applyPrefs(r.prefs);
      location.reload();
    } catch (e) { toast(e.message); }
  };
}

const can = (perm) => !!(ME && ME.can.includes(perm));

// Somebody who can look but not touch.
//
// An owner reads every manager screen and can change nothing: every write
// endpoint already refuses them, so the only question is what they are
// shown. A button that 403s when pressed is worse than no button — it reads
// as the app being broken rather than as a boundary.
//
// Worked out from the permissions rather than the role name, so it stays
// true if the roles table ever changes, and applied as one flag on <body>
// so a control can hide itself in CSS instead of every screen testing for
// it. Note that this is presentation only: nothing here is a security
// boundary, which lives on the server and stays exactly where it was.
const WRITE_PERMS = ['plan:write', 'sites:write', 'visits:write', 'contacts:write',
  'referrals:write', 'calls:write', 'intel:write', 'settings:write',
  'users:manage', 'import', 'calls:assign', 'data:reset'];

const readOnly = () => !!ME && !WRITE_PERMS.some((p) => ME.can.includes(p));

function markReadOnly() {
  if (!document.body) return;
  document.body.classList.toggle('is-readonly', readOnly());
}

// ------------------------------------------------- extension points ------
//
// Somewhere for an optional feature to put something, without any page
// having to know that feature exists.
//
// A slot is a named place in a screen. A page declares its slots and renders
// whatever has been registered into them; with nothing registered a slot
// renders nothing and takes up no room, which is the state every page is in
// unless an add-on's script has been served. That script is only served when
// the add-on is switched on — see assets.extra() on the server side.
//
// This is generic and stays whatever is added or removed. It is also
// deliberately tiny: a slot takes a function, calls it with whatever context
// the page has to hand, and puts the string it returns on the page. No
// lifecycle, no ordering guarantees beyond registration order, nothing to
// learn.
const RB = window.RB || (window.RB = {});
RB.ext = (() => {
  const slots = new Map();

  /** Put something in a named slot. Called by an add-on's own script. */
  function register(slot, fn) {
    if (typeof fn !== 'function') return;
    if (!slots.has(slot)) slots.set(slot, []);
    slots.get(slot).push(fn);
  }

  /**
   * Render a slot's contents.
   *
   * Returns a string, empty when nothing is registered. An add-on that
   * throws gets logged and skipped: a broken extra must not take the screen
   * it is sitting on down with it.
   */
  function render(slot, ctx) {
    const fns = slots.get(slot);
    if (!fns || !fns.length) return '';
    const out = [];
    for (const fn of fns) {
      try {
        const html = fn(ctx || {});
        if (typeof html === 'string' && html) out.push(html);
      } catch (e) {
        console.error(`[ext] ${slot} failed:`, e.message);
      }
    }
    return out.join('');
  }

  /**
   * Render into an element, and tell the caller whether anything appeared.
   * Pages use this for a slot that has a wrapper worth hiding when empty.
   */
  function into(el, slot, ctx) {
    const node = typeof el === 'string' ? document.getElementById(el) : el;
    if (!node) return false;
    const html = render(slot, ctx);
    node.innerHTML = html;
    node.hidden = !html;
    return !!html;
  }

  const has = (slot) => !!(slots.get(slot) || []).length;

  /**
   * Run a slot's functions for their effect rather than their output.
   *
   * Some add-ons need to fill a container after it is in the page — with
   * something fetched, or measured — which a function returning a string
   * cannot do. The same isolation applies: one that throws or rejects is
   * logged and skipped, and never takes the screen down with it.
   */
  function run(slot, ctx) {
    for (const fn of slots.get(slot) || []) {
      try {
        const out = fn(ctx || {});
        if (out && typeof out.catch === 'function') {
          out.catch((e) => console.error(`[ext] ${slot} failed:`, e.message));
        }
      } catch (e) {
        console.error(`[ext] ${slot} failed:`, e.message);
      }
    }
  }

  return { register, render, into, has, run };
})();

// --- the four questions -----------------------------------------------------
//
// Here rather than in site-sheet.js because two screens need it: the
// practice sheet, and the rep's debrief — and route.html does not load
// site-sheet.js. A rep who has just asked these at the desk should not have
// to leave a half-written debrief to record the answers.
//
// Original header follows.
// --- the four questions -----------------------------------------------------

function openQuestions(s, opts = {}) {
  // Question three is a confirmation, not an answer. We already bought who
  // they send to — the import fills it and this sheet draws it above
  // — so asking a rep to type it from memory is asking them to re-key
  // purchased data against the version on their own screen.
  const holders = (s.top_orgs || []).slice(0, 3).map((o) => o.org).join(', ');
  const pick = (id, cur, list) => `<div class="f" data-choice="${id}">
      <input type="hidden" id="q_${id}" value="${esc(cur || '')}">
      <div class="outs triple" role="group">${list.map((o) =>
    `<button type="button" class="out${cur === o.v ? ' on' : ''}" data-pick="${esc(o.v)}">
          <span>${esc(o.l)}</span></button>`).join('')}</div></div>`;

  openSheet(`<div id="qForm">
    <div class="eyebrow">${esc(s.name)}</div>
    <h3>The four questions</h3>
    <p class="sub">Answering all four moves the ${T.office} to Qualified.
      Save what you got and leave the rest.</p>

    <div class="f"><span class="eyebrow">${esc(dw('qualify', 'in_house', 'Do they do this in-house?'))}</span></div>
    ${pick('in_house', s.qual_in_house, [
    { v: 'none', l: 'No' }, { v: 'some', l: 'Some' }, { v: 'all', l: 'Everything' }])}
    <label class="f"><span class="eyebrow">${esc(dw('qualify', 'in_house_detail', 'Which products'))}</span>
      <input id="qDrugs" value="${esc(s.qual_in_house_drugs || '')}"
        placeholder="e.g. product names"></label>

    <label class="f"><span class="eyebrow">${esc(dw('qualify', 'wait', 'How far out are they booked?'))}</span>
      <input id="qChair" value="${esc(s.qual_chair_wait || '')}"
        placeholder="In their words — e.g. about 3 weeks"></label>

    <div class="f"><span class="eyebrow">${esc(dw('qualify', 'sends_to', 'Who do they send to now?'))}</span>
      <p class="footnote" style="margin:2px 0 0">${holders
    ? `We have: ${esc(holders)}. Is that right?`
    : 'We have nothing on record. Ask, and put it in the note.'}</p></div>
    ${pick('sends_to', s.qual_sends_to, [
    { v: 'right', l: 'Right' }, { v: 'partly', l: 'Partly' }, { v: 'wrong', l: 'Wrong' }])}
    <label class="f"><span class="eyebrow">What they actually said</span>
      <input id="qSendNote" value="${esc(s.qual_sends_to_note || '')}"
        placeholder="Only if it is not what we have"></label>

    <label class="f"><span class="eyebrow">${esc(dw('qualify', 'forced_out', 'Does anything force them to send it out?'))}</span>
      <input id="qForced" value="${esc(s.qual_forced_out || '')}"
        placeholder="e.g. a contract, an insurer"></label>

    <div id="qErr"></div>
    <div class="sheetfoot">
      <button class="btn blue" id="qSave">Save</button>
      <button class="link" id="qCancel">Cancel</button>
    </div></div>`);

  const form = document.getElementById('qForm');
  form.addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-pick]');
    if (!b) return;
    const box = b.closest('[data-choice]');
    if (!box) return;
    box.querySelector('input[type=hidden]').value = b.dataset.pick;
    for (const x of box.querySelectorAll('.out')) x.classList.toggle('on', x === b);
  });

  // Where to land afterwards belongs to whoever opened this. The practice
  // sheet reopens the practice; the debrief reopens itself. common.js knows
  // about neither, so with no callback it just closes.
  document.getElementById('qCancel').onclick = () =>
    (opts.onDone ? opts.onDone() : closeSheet());
  document.getElementById('qSave').onclick = async (ev) => {
    ev.target.disabled = true;
    setHTML(document.getElementById('qErr'), '');
    try {
      const r = await api.patch(`/api/sites/${s.id}/questions`, {
        qual_in_house: document.getElementById('q_in_house').value || null,
        qual_in_house_drugs: document.getElementById('qDrugs').value.trim() || null,
        qual_chair_wait: document.getElementById('qChair').value.trim() || null,
        qual_sends_to: document.getElementById('q_sends_to').value || null,
        qual_sends_to_note: document.getElementById('qSendNote').value.trim() || null,
        qual_forced_out: document.getElementById('qForced').value.trim() || null,
      });
      toast(r.moved ? `Moved to ${r.moved.label}`
        : r.missing.length ? `Saved — still need ${r.missing.length} of 4` : 'Saved');
      document.dispatchEvent(new CustomEvent('site:changed', { detail: { id: s.id } }));
      if (opts.onDone) return opts.onDone(r);
      closeSheet();
      return null;
    } catch (err) {
      setHTML(document.getElementById('qErr'), `<div class="err">${esc(err.message)}</div>`);
      ev.target.disabled = false;
      return null;
    }
  };
}
