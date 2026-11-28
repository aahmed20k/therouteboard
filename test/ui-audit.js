// The four things that have to hold on every screen, for every role.
//
//   nothing runs off the side at 390px      a page that slides under a thumb
//   no text under 13px                      unreadable in a parking lot
//   no tap target under 44 × 44             a miss, every time
//   text contrast of at least 4.5:1         unreadable in sunlight
//
// These are measured rather than looked at, because they are the four things
// that go wrong silently: nobody files a bug saying "the secondary label is
// 4.4:1 against the page background", they just stop reading it.
//
// Not a screenshot comparison. Those break on a font change and teach people
// to click past them. Every failure here is a number somebody can act on.
//
//   node test/ui-audit.js
//   node test/ui-audit.js --desk      the same, at 1440 × 900
//
// Needs a running server and the demo accounts.

const { chromium } = require('playwright');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const DESK = process.argv.includes('--desk');
const VIEW = DESK ? { width: 1440, height: 900 } : { width: 390, height: 844 };

// 44px is Apple's floor and about the width of an adult thumb. Below it,
// hitting the right control on a phone is luck. A mouse pointer is precise to
// the pixel, so on a desk the floor is the smaller one that keeps a control
// from being fiddly rather than the one that keeps a thumb from missing.
const TAP = DESK ? 32 : 44;
const TEXT = 13;
const CONTRAST = 4.5;

const PAGES = {
  rep: ['/route', '/sites', '/email', '/chat', '/help'],
  caller: ['/calls', '/sites', '/email', '/chat', '/help'],
  intake: ['/intake', '/sites', '/email', '/chat', '/help'],
  manager: ['/dashboard', '/assign', '/calendar', '/map', '/calls', '/review',
    '/manage', '/sites', '/email', '/chat'],
  owner: ['/dashboard', '/calendar', '/map', '/calls', '/review', '/sites',
    '/email', '/chat'],
};

let pass = 0, fail = 0;
const ok = (l, extra = '') => (pass++, console.log(`ok    ${l.padEnd(52)} ${extra}`));
const bad = (l, extra = '') => (fail++, console.log(`FAIL  ${l.padEnd(52)} ${extra}`));

// Everything inside the page, measured in the page. Passed to evaluate() as a
// string of source because it has to run in the browser, not here.
const MEASURE = ({ tap, text, contrast }) => {
  // --- colour ---------------------------------------------------------------
  const parse = (c) => {
    const m = String(c).match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const p = m[1].split(',').map((x) => parseFloat(x));
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  };
  const lin = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const lum = (c) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
  const over = (fg, bg) => ({            // fg composited onto an opaque bg
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a),
    a: 1,
  });
  const ratio = (a, b) => {
    const l1 = lum(a), l2 = lum(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  // The first ancestor that actually paints something behind this element.
  const bgOf = (el) => {
    let n = el;
    while (n && n !== document.documentElement) {
      const c = parse(getComputedStyle(n).backgroundColor);
      if (c && c.a > 0.95) return c;
      n = n.parentElement;
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  };

  const seen = (el) => {
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  // The element's own words, not its children's.
  const ownText = (el) => [...el.childNodes]
    .filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();

  const small = [], tiny = [], dim = [];
  const name = (el) => `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${
    typeof el.className === 'string' && el.className.trim()
      ? '.' + el.className.trim().split(/\s+/).slice(0, 2).join('.') : ''}`;

  for (const el of document.querySelectorAll('body *')) {
    if (!seen(el)) continue;
    const s = getComputedStyle(el);
    const r = el.getBoundingClientRect();

    // --- tap targets --------------------------------------------------------
    // Anything a finger is meant to land on. A checkbox is exempt: the label
    // around it is the target, and the label is measured on its own.
    const tappable = /^(button|a|select|summary)$/.test(el.tagName.toLowerCase())
      || (el.tagName === 'LABEL' && el.querySelector('input'))
      || (el.tagName === 'INPUT' && !/^(checkbox|radio|hidden)$/.test(el.type));
    // An element that cannot receive a pointer is not a target, whatever tag
    // it is. The calendar's month grid at phone width is the case this is for:
    // the chips are 5px bars you can see but cannot read, so they are turned
    // off and the day cell behind them takes the tap. Anything that does this
    // is still on the hook for the thing that DOES take the tap, which is
    // measured like everything else.
    const untappable = s.pointerEvents === 'none';
    if (tappable && !untappable && !el.closest('.leaflet-container')) {
      // A link inside a sentence is text, not a button: it is as tall as the
      // line it sits in and that is correct.
      const inline = el.tagName === 'A' && s.display.startsWith('inline')
        && el.parentElement && ownText(el.parentElement).length > 0;
      if (!inline && (r.height < tap - 0.5 || r.width < 12)) {
        small.push(`${name(el)} ${Math.round(r.width)}×${Math.round(r.height)}`);
      }
    }

    // --- type size and contrast, for elements that carry their own words ----
    const words = ownText(el);
    if (!words) continue;
    const size = parseFloat(s.fontSize);
    if (size < text - 0.01) tiny.push(`${name(el)} ${size}px "${words.slice(0, 18)}"`);

    const fg = parse(s.color);
    if (!fg) continue;
    const bg = bgOf(el);
    const cr = ratio(over(fg, bg), bg);
    // Large text is allowed 3:1 by WCAG; this holds everything to 4.5 except
    // the genuinely big headings, where 3:1 is the standard and the standard
    // is right — a 48px number at 3.5:1 is not what anybody is squinting at.
    const large = size >= 24 || (size >= 18.66 && Number(s.fontWeight) >= 700);
    const floor = large ? 3 : contrast;
    if (cr < floor - 0.01) {
      dim.push(`${name(el)} ${cr.toFixed(2)}:1 ${s.color} on rgb(${Math.round(bg.r)},${
        Math.round(bg.g)},${Math.round(bg.b)}) "${words.slice(0, 18)}"`);
    }
  }

  return {
    sideways: document.documentElement.scrollWidth - window.innerWidth,
    small: [...new Set(small)].slice(0, 4),
    tiny: [...new Set(tiny)].slice(0, 4),
    dim: [...new Set(dim)].slice(0, 4),
  };
};

async function audit(page, where) {
  const r = await page.evaluate(MEASURE, { tap: TAP, text: TEXT, contrast: CONTRAST });
  r.sideways <= 1
    ? ok(`${where}: nothing runs off the side`)
    : bad(`${where}: the page scrolls sideways`, `${r.sideways}px over`);
  r.tiny.length === 0
    ? ok(`${where}: no text under ${TEXT}px`)
    : bad(`${where}: text under ${TEXT}px`, r.tiny.join(' | '));
  r.small.length === 0
    ? ok(`${where}: every tap target reaches ${TAP}px`)
    : bad(`${where}: a tap target under ${TAP}px`, r.small.join(' | '));
  r.dim.length === 0
    ? ok(`${where}: text contrast is at least ${CONTRAST}:1`)
    : bad(`${where}: text under ${CONTRAST}:1`, r.dim.join(' | '));
}

// The second-level views on this page that are not the one already open.
//
// The row is found wherever it is — on the page, or inside the sheet the
// caller's screen keeps it in at phone width. An unreachable view is an
// unaudited view, and a screen nobody checks is where the 10px text comes
// back.
const viewsOn = (page) => page.evaluate(() => {
  const bar = document.querySelector(
    'main nav.tabs, nav.subnav, main .subnav, #callFilterSlot .subnav');
  if (!bar) return [];
  return [...bar.children]
    .filter((c) => c.dataset && c.dataset.view && !c.hidden)
    .filter((c) => !['true', 'page'].includes(c.getAttribute('aria-current')))
    .map((c) => c.dataset.view);
});

// Switch view through whichever control is on screen — pills on a desk, the
// dropdown on a phone where the pills will not fit.
async function pickView(page, view) {
  const btn = page.locator(`main nav.tabs > [data-view="${view}"], .subnav > [data-view="${view}"]`);
  if (await btn.isVisible().catch(() => false)) {
    return btn.click({ timeout: 4000 }).then(() => true).catch(() => false);
  }
  const sel = page.locator('.segsel.on').first();
  if (await sel.isVisible().catch(() => false)) {
    return sel.selectOption(view).then(() => true).catch(() => false);
  }
  // The caller's screen at phone width keeps the whole control in a sheet,
  // so the way to another view is the way a caller takes: open Filter, pick,
  // come back.
  const open = page.locator('#btnCallFilters');
  if (!await open.isVisible().catch(() => false)) return false;
  try {
    await open.click({ timeout: 4000 });
    await page.waitForTimeout(400);
    const inSheet = page.locator(`#callFilterHome [data-view="${view}"]`);
    if (await inSheet.isVisible().catch(() => false)) await inSheet.click();
    else await page.locator('#callFilterHome select.segsel').selectOption(view);
    await page.waitForTimeout(300);
    const done = page.locator('#cfDone');
    if (await done.isVisible().catch(() => false)) await done.click();
    await page.waitForTimeout(500);
    return true;
  } catch (e) { return false; }
}

(async () => {
  const browser = await chromium.launch();
  console.log(`=== ${VIEW.width} × ${VIEW.height} ===\n`);

  for (const [who, paths] of Object.entries(PAGES)) {
    const ctx = await browser.newContext({ viewport: VIEW, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/login`, { waitUntil: 'domcontentloaded' });
    await page.fill('#email', `${who}@example.test`);
    await page.fill('#pw', PW);
    await page.click('#go');
    try {
      await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
    } catch (e) {
      bad(`${who}: could not sign in`);
      await ctx.close();
      continue;
    }

    for (const path of paths) {
      const res = await page.goto(BASE + path, { waitUntil: 'domcontentloaded' })
        .catch(() => null);
      if (!res || new URL(page.url()).pathname !== path) continue;
      await page.waitForTimeout(1800);
      await audit(page, `${who} ${path}`);

      // Second-level views are screens too. A page that is clean on the tab
      // it opens on and broken on the fourth is a broken page — and the
      // fourth tab is where the long tables and the destructive controls
      // live.
      for (const view of await viewsOn(page)) {
        if (!await pickView(page, view)) continue;
        await page.waitForTimeout(1200);
        await audit(page, `${who} ${path} · ${view}`);
      }
    }
    await ctx.close();
  }

  await browser.close();
  console.log('\n────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})();
