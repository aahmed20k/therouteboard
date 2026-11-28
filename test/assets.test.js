// A deploy must never pair new JavaScript with yesterday's stylesheet.
//
// That is what went wrong on the caller's screen: the HTML asked for
// /static/css/app.css by a name that never changes, the browser had an
// hour-old copy, and the new dialer rendered against the old rules — chips
// with no pill, keyboard hints as loose digits, a form that opened without
// hiding the buttons it replaced. It looked like unfinished work. It was two
// versions of finished work.
//
//   node test/assets.test.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');

let PASS = 0, FAIL = 0;
const t = (label, fn) => {
  try { fn(); PASS++; console.log(`ok    ${label}`); }
  catch (e) { FAIL++; console.log(`FAIL  ${label}\n      ${e.message}`); }
};

process.env.NODE_ENV = 'production';
const assets = require('../src/assets');
const CSS = path.join(__dirname, '..', 'public', 'css', 'app.css');

t('every stylesheet and script gets a stamp', () => {
  assert.ok(assets.stamps.get('/static/css/app.css'), 'app.css has no hash');
  assert.ok(assets.stamps.get('/static/js/calls.js'), 'calls.js has no hash');
});

t('the stamp is the hash of the file, not the time it booted', () => {
  const before = assets.stamps.get('/static/css/app.css');
  assets.build();
  assert.strictEqual(assets.stamps.get('/static/css/app.css'), before);
});

t('changing a file changes its URL', () => {
  const original = fs.readFileSync(CSS);
  const before = assets.stamps.get('/static/css/app.css');
  try {
    fs.writeFileSync(CSS, original + '\n/* touched by the test */\n');
    assets.build();
    assert.notStrictEqual(assets.stamps.get('/static/css/app.css'), before);
  } finally {
    fs.writeFileSync(CSS, original);
    assets.build();
  }
  assert.strictEqual(assets.stamps.get('/static/css/app.css'), before,
    'the hash did not come back when the file did');
});

t('the pages ask for the stamped URL', () => {
  for (const f of fs.readdirSync(path.join(__dirname, '..', 'public'))) {
    if (!f.endsWith('.html')) continue;
    const html = assets.stamp(fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8'));
    for (const m of html.matchAll(/(?:href|src)="(\/static\/(?:css|js)\/[^"]+)"/g)) {
      assert.ok(/\?v=[a-f0-9]{10}$/.test(m[1]), `${f} asks for ${m[1]} unstamped`);
    }
  }
});

t('a path that is not on disk is left alone, not stamped into a 404', () => {
  const out = assets.stamp('<script src="/static/js/nope.js"></script>');
  assert.ok(!out.includes('?v='), out);
});

t('vendor files are untouched — they are pinned by filename', () => {
  const out = assets.stamp('<script src="/static/vendor/leaflet-1.9.4.js"></script>');
  assert.ok(!out.includes('?v='), out);
});

// The headers are the other half: a stamped URL may be kept forever, an
// unstamped one may not, or the whole exercise buys nothing.
function headers(url, filePath) {
  const set = {};
  const res = { req: { query: url }, set: (k, v) => { set[k] = v; } };
  assets.setHeaders(res, filePath);
  return set['Cache-Control'];
}

t('a correctly stamped request may be cached forever', () => {
  const v = assets.stamps.get('/static/css/app.css');
  assert.match(headers({ v }, CSS), /immutable/);
});

t('an unstamped request may not', () => {
  const h = headers({}, CSS);
  assert.ok(!/immutable/.test(h), h);
  assert.match(h, /max-age=3600/);
});

t('a stale stamp may not either', () => {
  const h = headers({ v: '0000000000' }, CSS);
  assert.ok(!/immutable/.test(h), h);
});

// The HTML is the bootstrap: it names the asset URLs, so it is the one file a
// fingerprint cannot protect. A browser that kept an old copy asks for the
// scripts by their old plain names and gets the new ones — new code, old
// markup. Two things stop that: the page may not be stored at all, and every
// response says which build it came from.
function sent(file) {
  const out = { status: 200, headers: {}, body: '' };
  const res = {
    status(s) { out.status = s; return this; },
    set(k, v) { out.headers[k.toLowerCase()] = v; return this; },
    type() { return this; },
    send(b) { out.body = b; return this; },
  };
  assets.send(res, file);
  return out;
}

t('a page may not be stored, not merely revalidated', () => {
  const h = sent('login.html').headers['cache-control'];
  assert.match(h, /no-store/);
});

t('and it names the build it was served from', () => {
  const page = sent('calls.html');
  assert.match(page.body, /<meta name="build" content="[a-f0-9]{10}">/);
  assert.strictEqual(page.headers['x-build'], assets.BUILD);
});

t('the build id follows the files, so a deploy changes it', () => {
  const original = fs.readFileSync(CSS);
  const before = assets.BUILD;
  try {
    fs.writeFileSync(CSS, original + '\n/* touched */\n');
    assets.build();
    assert.notStrictEqual(assets.BUILD, before);
  } finally {
    fs.writeFileSync(CSS, original);
    assets.build();
  }
  assert.strictEqual(assets.BUILD, before);
});

t('rebuilding drops the rendered-page cache, or a deploy serves the old HTML', () => {
  const original = fs.readFileSync(CSS);
  const first = sent('calls.html').body;
  try {
    fs.writeFileSync(CSS, original + '\n/* touched */\n');
    assets.build();
    assert.notStrictEqual(sent('calls.html').body, first);
  } finally {
    fs.writeFileSync(CSS, original);
    assets.build();
  }
});

t('the page asks for what the stale-page guard needs', () => {
  // calls.js refuses to run against markup missing any of these, rather than
  // dying on whichever one was added most recently.
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'calls.js'), 'utf8');
  const m = js.match(/requireDom\(\[([^\]]+)\]\)/);
  assert.ok(m, 'calls.js no longer guards its DOM');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'calls.html'), 'utf8');
  for (const id of m[1].match(/'([^']+)'/g).map((s) => s.slice(1, -1))) {
    assert.ok(html.includes(`id="${id}"`), `calls.html has no #${id}`);
  }
});

console.log(`\n────────────────────────────────\npassed ${PASS}   failed ${FAIL}`);
process.exit(FAIL ? 1 : 0);
