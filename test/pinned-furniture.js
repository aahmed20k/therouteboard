// Nothing pinned to the screen may be zoomed.
//
// The app lets a person set their own text size, and it does it with `zoom`,
// which scales text, padding and tap targets together the way a reader means
// it. Zoom has two traps, and this app has fallen into both.
//
//   Zooming an ANCESTOR of a pinned thing makes that ancestor the containing
//   block for it, so `bottom:0` stops meaning the bottom of the screen. That
//   was found first and fixed by never zooming <body>.
//
//   Zooming the pinned thing ITSELF resolves its offsets in its own scaled
//   coordinate space, so the bar comes to rest short of the bottom — by a gap
//   that depends on the zoom and on how tall the screen is, which is why it
//   looked like it only happened on some pages and some phones. Chrome papers
//   over it; WebKit does not, which is why it showed up on an iPhone and not
//   in this suite.
//
// Neither trap can be caught by measuring in Chrome, so this does not try.
// It reads the stylesheet and asserts the rule: an element that is pinned is
// not in a zoom selector, and neither is any ancestor of one.
//
//   node test/pinned-furniture.js

const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(56)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(56)} ${extra}`); fail++; };
const yes = (m, cond, extra = '') => (cond ? ok(m, extra) : bad(m, extra));

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'app.css'), 'utf8');

// Strip comments, so a selector written out in a note does not count as a rule.
const code = css.replace(/\/\*[\s\S]*?\*\//g, '');

// ---- which selectors the stylesheet pins to the screen -------------------
//
// Found rather than listed: a bar added next year is caught by this without
// anybody remembering to add it here.
const pinned = new Set();
for (const m of code.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
  const body = m[2];
  if (!/position\s*:\s*(fixed|sticky)/.test(body)) continue;
  for (const sel of m[1].split(',')) {
    const s = sel.trim().replace(/\s*>\s*/g, ' > ');
    if (s) pinned.add(s);
  }
}
yes('the stylesheet pins things to the screen', pinned.size > 0, `${pinned.size} selectors`);

// The last simple piece of a selector — ".tabbar" out of
// "@media … .tabbar", "header.top" out of "html[x] header.top".
const leaf = (sel) => sel.trim().split(/\s+/).pop();
const pinnedLeaves = new Set([...pinned].map(leaf));

// ---- which selectors get a zoom ------------------------------------------
const zoomed = new Set();
for (const m of code.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
  if (!/(^|[;{\s])zoom\s*:/.test(m[2])) continue;
  for (const sel of m[1].split(',')) {
    const s = sel.trim();
    if (s) zoomed.add(s);
  }
}
yes('and it zooms things for the text-size setting', zoomed.size > 0,
  `${zoomed.size} selectors`);

// ---- the rule -------------------------------------------------------------
const offenders = [];
for (const z of zoomed) {
  const l = leaf(z);
  // "> *" means the children are zoomed, not the pinned box. That is the fix,
  // not the bug.
  if (l === '*') continue;
  if (pinnedLeaves.has(l)) offenders.push(z);
}
yes('nothing pinned to the screen is zoomed', offenders.length === 0,
  offenders.join(', ') || 'none');

// <body> is the ancestor of every pinned thing in the app, so it is the one
// that breaks all of them at once.
const bodyZoomed = [...zoomed].some((z) => /(^|\s)body$/.test(leaf(z)) || leaf(z) === 'body');
yes('and <body> is not zoomed either', !bodyZoomed);

// ---- the bar is still scalable, just not by zooming the bar --------------
//
// Worth asserting, because the cheap way to pass the test above is to drop
// the feature: a person who asks for large text should still get a bigger
// bottom bar.
yes('the bar\'s contents are still scaled',
  [...zoomed].some((z) => /\.tabbar\s*>\s*\*/.test(z)),
  [...zoomed].filter((z) => /tabbar/.test(z)).join(', '));
yes('and the header\'s',
  [...zoomed].some((z) => /\.top-in/.test(z)));

// ---- and the bar is anchored to the screen, not to the page --------------
yes('the bottom bar is pinned at all',
  [...pinned].some((p) => /\.tabbar$/.test(p)),
  [...pinned].filter((p) => /tabbar/.test(p)).join(' | '));

// ---- the browser has to be made to lay them out again ---------------------
//
// One tester's phone shows the page at 85% (window 518x1125, screen 440x956 —
// iOS's per-site page zoom). At the first paint of a home-screen app the
// layout happens and then the zoom is applied, and anything already placed
// against `bottom:0` can be left where the old bottom was.
//
// On a page that scrolls, the first touch puts it right before anybody
// notices. On the map and the message list it never does, because neither
// page scrolls — their documents are exactly one window tall. That is why he
// saw it there and nowhere else, and why dragging the page, which rubber-
// bands and forces a re-layout, was the only thing that fixed it.
//
// Reading a geometry property does not do it: the browser hands back the
// stale number happily. The element's own style has to change.
const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'common.js'), 'utf8');

yes('there is something that re-lays-out the pinned things',
  /function settlePinned\(/.test(js));
yes('and it changes a style rather than only reading geometry',
  /function settlePinned\(\)\s*\{[\s\S]*?style\.bottom\s*=/.test(js));

// Not measured and corrected. Anchored from the top.
//
// Three corrections went in off three readings of where the browser thinks
// the bottom of the screen is, and all three were wrong — one fixed the map
// and pushed the dashboard off the bottom, the next fixed the dashboard and
// left the map high. The number is not trustworthy and arithmetic on it is
// not either, so nothing pinned to the bottom of the screen is positioned
// from the bottom any more. The header, pinned to the top, has been right in
// every reading including the frame-by-frame one; top is what gets used.
yes('the pinned things are positioned from the top',
  /function anchorFromTop\(/.test(js)
  && /style\.top\s*=/.test(js)
  && /style\.bottom\s*=\s*'auto'/.test(js));
// Against the screen, not the window. His Health readout caught the window
// itself reporting 1052 on the map and 1125 on the dashboard — the viewport
// is the thing that goes wrong, so every check that asked the window whether
// it was wrong came back no, and the fix that trusted it put the bar at the
// bottom of a viewport already 73 short.
yes('the height comes from the screen, not the window',
  /function screenViewport\(/.test(js)
  && /function trueViewport\(/.test(js)
  && /trueViewport\(\)\s*-\s*landed/.test(js));
yes('a screen smaller than the window is ignored',
  /over\s*>\s*0\s*&&\s*over\s*<\s*200/.test(js));
yes('and the element own height is measured, not assumed',
  /getBoundingClientRect\(\)[\s\S]{0,120}height/.test(js));
// No gap is read and none is remembered. getComputedStyle hands back
// `calc(60px + env(...))` rather than a number for these, parseFloat gives
// NaN, and the fallback of zero brought the map sheet down on top of the bar.
// Letting them go back to their CSS position and moving them keeps whatever
// offsets the stylesheet gave them, because it never takes them apart.
yes('no gap is read off the stylesheet',
  !/getComputedStyle\([^)]*\)\.bottom/.test(js));
// Released, THEN measured, every pass — the thing that makes it self-healing.
// The collapse is transient: his readout showed the dashboard 73 out while
// window, probe and screen all read 1125, which cannot hold at one instant.
// A pass that measured once and left a fixed top behind would freeze whichever
// answer it happened to catch, and on a page that recovers that is the wrong
// one for the rest of the session.
const settleBody = (js.split('function settlePinned()')[1] || '').split('\n}\n')[0];
yes('they are released before anything is measured',
  settleBody.indexOf("style.top = ''") > -1
  && settleBody.indexOf('bottomDrift(') > settleBody.indexOf("style.top = ''"));
yes('and a settled page is left on its stylesheet',
  /seen\s*>\s*0\s*\)\s*\{\s*anchorFromTop/.test(js));
yes('with the first seconds watched, not sampled twice',
  /function watchEarly\(/.test(js) && /setInterval/.test(js));

// `bottom:auto` with no usable `top` drops a fixed element at its static
// position — for the map sheet, the top of the page in document order. The
// observer used to reach the placing with no offset at all, so top came out
// NaN, the browser threw it away, and bottom:auto landed the sheet up there.
yes('nothing is placed without a real offset',
  /if \(!Number\.isFinite\(off\) \|\| off <= 0\) return;/.test(js));
yes('and the observer goes through the settle, not the placing',
  /ResizeObserver\([\s\S]{0,400}settlePinned\(\)/.test(js)
  && !/ResizeObserver\([\s\S]{0,200}anchorFromTop\(\)/.test(js));
yes('and moved by the one number that is wrong',
  /style\.top = `\$\{Math\.round\(r\.top \+ off\)\}px`/.test(js));
yes('and it is re-done when one of them changes height',
  /ResizeObserver/.test(js) && /function watchPinned\(/.test(js));
yes('the drift is still measured, for the Health screen to report',
  /function bottomDrift\(/.test(js) && /function worstDrift\(/.test(js));
yes('a negative drift is ignored — that is the keyboard',
  /drift\s*>\s*3/.test(js));
yes('and it is only ever applied in an installed app on a touch screen',
  /function driftApplies\(/.test(js) && /ontouchstart/.test(js));
yes('it runs on the frame after the first paint',
  /requestAnimationFrame\([\s\S]{0,80}settlePinned/.test(js));
yes('again a moment later, for a phone that takes its time',
  /setTimeout\(settlePinned/.test(js));
yes('and when the visible area changes',
  /visualViewport[\s\S]{0,200}addEventListener\('resize'/.test(js));
yes('and when a home-screen app is resumed',
  /addEventListener\('pageshow'/.test(js));

console.log(`\npassed ${pass}   failed ${fail}`);
process.exit(fail ? 1 : 0);
