// Stamp every stylesheet and script with a hash of its own contents.
//
// Why this exists: the browser cached app.css for an hour and the HTML asked
// for it by a name that never changes, so after a deploy a phone could run the
// new calls.js against the old app.css. The page was not broken — it was two
// halves of two different versions, which looks exactly like a half-finished
// screen: chips with no pill, keyboard hints as loose digits, a form that
// opens without hiding the buttons behind it.
//
// Fingerprinting removes the possibility rather than shortening the window. A
// changed file is a changed URL, so it can never be answered from cache, and
// an unchanged file keeps its URL and is never fetched twice. The HTML itself
// is the only thing that must not be cached, and it is small.
//
// No build step: the hashes are computed once at boot, and the HTML is
// rewritten and held in memory. In development nothing is cached at all, so an
// edit shows up on reload.

const fs = require('fs');
const path = require('path');
const { todayIn, timeIn } = require('./clock');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', 'public');
const PROD = process.env.NODE_ENV === 'production';

// public/css/app.css  ->  { '/static/css/app.css': 'a1b2c3d4' }
const stamps = new Map();

function hashDir(dir, urlPrefix) {
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { return; }
  for (const name of names) {
    const full = path.join(dir, name);
    if (!fs.statSync(full).isFile()) continue;
    const h = crypto.createHash('sha1').update(fs.readFileSync(full)).digest('hex').slice(0, 10);
    stamps.set(`${urlPrefix}/${name}`, h);
  }
}

// One id for the whole front end, derived from every file's hash. It rides on
// the page as a <meta> and on every API response as a header, so a page can
// tell that the server has moved on without it. See BUILD below.
let BUILD = '';

// Which commit is actually running, which the hash above cannot tell you.
//
// BUILD is a hash of the CSS and JS, so it only moves when those files move. A
// deploy that changes a migration, a route, package.json or a test leaves it
// identical — and then "is the latest build live?" has no answer on the
// screen, which is exactly the question somebody asks after a failed deploy.
//
// Render sets RENDER_GIT_COMMIT on every build. Empty when running locally,
// where the question does not arise.
const COMMIT = (process.env.RENDER_GIT_COMMIT || '').slice(0, 7);
// When this process started. A deploy restarts it, so this is when the running
// code arrived — the other half of the same question.
const STARTED = new Date().toISOString();

function build() {
  stamps.clear();
  hashDir(path.join(ROOT, 'css'), '/static/css');
  hashDir(path.join(ROOT, 'js'), '/static/js');
  // vendor is version-pinned by filename already, and immutable for a year
  BUILD = crypto.createHash('sha1')
    .update([...stamps.entries()].sort().join('|'))
    .digest('hex').slice(0, 10);
  cache.clear();
}

// Optional files an add-on wants on every page.
//
// Generic on purpose: this knows nothing about what is being added or why,
// only that something asked for a stylesheet or a script. A feature that is
// switched off never calls extra(), so nothing is served and no page
// mentions it. Deleting such a feature means deleting its call, and this
// list goes back to being empty.
//
// Registered before the first page is rendered — at mount time — because in
// production a rendered page is cached.
const extras = [];
function extra(url) {
  if (typeof url === 'string' && url.startsWith('/static/') && !extras.includes(url)) {
    extras.push(url);
    cache.clear();
  }
}
function extraTags() {
  return extras.map((url) => {
    const h = stamps.get(url);
    const href = h ? `${url}?v=${h}` : url;
    return url.endsWith('.css')
      ? `<link rel="stylesheet" href="${href}">`
      : `<script src="${href}" defer></script>`;
  }).join('');
}

// Rewrite the href/src of anything we have a hash for. Deliberately literal:
// it only touches paths that exist on disk, so a typo in a page stays a 404
// instead of being silently stamped.
function stamp(html) {
  return html
    .replace(/(href|src)="(\/static\/(?:css|js)\/[^"?]+)"/g,
      (whole, attr, url) => {
        const h = stamps.get(url);
        return h ? `${attr}="${url}?v=${h}"` : whole;
      })
    .replace(/<head>/i, `<head><meta name="build" content="${BUILD}">`
      + (COMMIT ? `<meta name="commit" content="${COMMIT}">` : '')
      + `<meta name="started" content="${STARTED}">`
      // The account's words and product lines, before any page script runs.
      + '<script src="/api/account.js"></script>')
    .replace(/<\/body>/i, `${extraTags()}</body>`);
}

const cache = new Map();
build();   // after `cache` exists, since build() clears it

function render(file) {
  if (PROD && cache.has(file)) return cache.get(file);
  const html = stamp(fs.readFileSync(path.join(ROOT, file), 'utf8'));
  if (PROD) cache.set(file, html);
  return html;
}

// Pages are never stored. "no-cache" permits a browser to keep a copy and
// revalidate, and that is the loophole that bit: Safari held an old calls.html
// whose script tag had no ?v= on it, asked for /static/js/calls.js plain, and
// got the new file. New JavaScript, old markup, and a page that dies on the
// first element that was not there yet.
//
// "no-store" forbids keeping it at all. The three headers together cover
// browsers and proxies that predate it.
function send(res, file, status = 200) {
  res.status(status)
    .set('Cache-Control', 'no-store, no-cache, must-revalidate')
    .set('Pragma', 'no-cache')
    .set('Expires', '0')
    .set('X-Build', BUILD)
    .type('html')
    .send(render(file));
}

// Every response carries the build id, so an open page can notice mid-session
// that the server has been deployed over and reload itself once.
//
// And the business date, for the same reason the map already asks the server
// for it: the browser's idea of today is its own clock. A laptop left on UTC
// rolls over to tomorrow at 7pm Eastern, so "who is out today" looked for
// tomorrow's routes, found none, and told a manager nobody was out while two
// reps were in the field. The phone beside it, on Eastern time, was right.
// Nothing in this app should work out the business day for itself.
// The hour goes with the date, for exactly the same reason. A caller picking
// "after lunch" needs to know what time it is where the pharmacy is, not what
// time it is on the laptop — and a laptop left on UTC thinks lunch finished
// five hours ago.
const header = (req, res, next) => {
  res.set('X-Build', BUILD);
  res.set('X-Today', todayIn());
  res.set('X-Now', timeIn());
  next();
};

// A request carrying ?v= is asking for one exact version of a file, so it can
// be kept forever. Without one it is someone's bookmark or an old page, and an
// hour is as long as that is safe.
function setHeaders(res, filePath) {
  if (!PROD) return;
  const q = res.req && res.req.query && res.req.query.v;
  const known = stamps.get('/static/' + path.relative(ROOT, filePath).split(path.sep).join('/'));
  res.set('Cache-Control', q && q === known
    ? 'public, max-age=31536000, immutable'
    : 'public, max-age=3600');
}

module.exports = {
  get COMMIT() { return COMMIT; },
  get STARTED() { return STARTED; },
  send, stamp, setHeaders, stamps, build, header, extra,
  get BUILD() { return BUILD; },
};
