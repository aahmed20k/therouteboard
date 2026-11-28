// Every screen, at the size it will actually be used.
//
// Most of this app is read on a phone in a parking lot, and the ways a page goes
// wrong there are not the ways it goes wrong on a desk. They are also
// invisible to every other test in this suite, because a 1280px browser never
// sees them:
//
//   the page slides sideways under a thumb        a table wider than the screen
//   the keyboard zooms the whole page in          an input under 16px on iOS
//   the chrome eats the screen                    a header that never changes
//   the button is too small to hit                anything under about 36px
//
// So: load every page as every role at 390 × 844 and measure. No screenshots
// to compare — those break on a font change and teach people to ignore them.
// These are the four things that make an app feel broken in the hand.

const { chromium } = require('playwright');
const { Client } = require('pg');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
const PHONE = { width: 390, height: 844 };

// A second width, because 390 is not the only phone and was not the one that
// found the bug.
//
// A date field overflowing its row was reported from a phone reporting a
// 518px window: display zoom makes the CSS viewport wider than the 440pt
// screen. At 390 the layouts that broke are already single-column, so every
// assertion here passed on a page that was visibly broken on the device. 518
// is where two columns still fit and the squeeze happens.
const WIDE_PHONE = { width: 518, height: 1125 };

// And the narrowest screen anyone still arrives on: the first iPhone SE, and
// any current phone with Display Zoom set to larger text, which narrows the
// CSS viewport the same way a zoomed-out phone widens it. The dashboard used
// to scroll sideways here, because the two 30-day charts had a hard 330px
// grid minimum in a box about 304px wide.
const SMALL_PHONE = { width: 320, height: 568 };

// The header is brand, bell, who you are and a row of tabs. Two lines of
// chrome is reasonable; three is a page you have to scroll before you can
// read anything.
const HEADER_MAX = 100;

const PAGES = {
  rep: ['/route', '/sites', '/email', '/chat', '/help'],
  manager: ['/dashboard', '/assign', '/map', '/calls', '/review', '/manage',
    '/sites', '/email', '/chat'],
  caller: ['/calls', '/calls?view=confirm', '/sites', '/email', '/chat', '/help'],
  intake: ['/intake', '/sites', '/email', '/chat', '/help'],
};

let pass = 0, fail = 0;
const ok = (l, extra = '') => (pass++, console.log(`ok    ${l.padEnd(50)} ${extra}`));
const bad = (l, extra = '') => (fail++, console.log(`FAIL  ${l.padEnd(50)} ${extra}`));

(async () => {
  // Screens with nothing on them prove nothing about layout. The confirming
  // list in particular only has rows when there is something booked for
  // tomorrow, and an empty list looked perfect while the real thing was
  // drawing three buttons over the practice name.
  const db = new Client({ host: '127.0.0.1', port: 5433, user: 'postgres', database: 'routeboard' });
  await db.connect();
  const seeded = { calls: (await db.query('SELECT COALESCE(max(id),0) n FROM calls')).rows[0].n };
  const caller = (await db.query("SELECT id FROM users WHERE role='caller' LIMIT 1")).rows[0].id;
  const site = (await db.query(
    'SELECT id FROM sites WHERE active AND phone IS NOT NULL ORDER BY id LIMIT 1')).rows[0];
  const biz = (await db.query(
    "SELECT to_char(now() AT TIME ZONE 'America/New_York','YYYY-MM-DD') d")).rows[0].d;
  const tom = new Date(Date.parse(`${biz}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);
  await db.query(
    `INSERT INTO calls (site_id, user_id, outcome, appointment_at, spoke_with)
     VALUES ($1,$2,'reached', (($3)::date + time '09:30') AT TIME ZONE 'America/New_York', 'Dana')`,
    [site.id, caller, tom]
  );

  const browser = await chromium.launch();
  for (const [who, paths] of Object.entries(PAGES)) {
    const ctx = await browser.newContext({ viewport: PHONE, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/login`);
    await page.fill('#email', `${who}@example.test`);
    await page.fill('#pw', PW);
    await Promise.all([
      page.waitForURL(/\/(route|sites|dashboard|calls|intake|assign)/),
      page.click('#go'),
    ]);

    for (const path of paths) {
      await page.goto(BASE + path);
      // A view picked by the query string is chosen after boot, so give the
      // tab a moment to actually switch before measuring it.
      if (path.includes('view=')) {
        const view = path.split('view=')[1];
        await page.click(`.subnav .link[data-view="${view}"]`).catch(() => {});
      }
      await page.waitForTimeout(1400);
      const r = await page.evaluate(() => {
        const header = document.querySelector('header.top');
        const small = [];
        for (const el of document.querySelectorAll('main button.btn, main a.btn, nav.tabs a')) {
          const b = el.getBoundingClientRect();
          if (b.height > 0 && b.height < 34) {
            small.push(`${(el.textContent || '').trim().slice(0, 16)} ${Math.round(b.height)}px`);
          }
        }
        const tiny = [];
        for (const el of document.querySelectorAll('input, select, textarea')) {
          const b = el.getBoundingClientRect();
          if (b.height === 0) continue;                 // not on screen
          if (el.type === 'checkbox' || el.type === 'radio') continue;
          const size = parseFloat(getComputedStyle(el).fontSize);
          if (size < 16) tiny.push(`${el.id || el.tagName} ${size}px`);
        }
        // A name squeezed into a column one word wide.
        //
        // This is what a phone layout failure actually looks like here, and
        // nothing else in this file would see it: the page does not scroll
        // sideways, the text is big enough, the buttons are big enough. The
        // name is simply in a 90px column next to three buttons, wrapping one
        // word per line, and the row is unreadable.
        const overlaps = [];
        for (const row of document.querySelectorAll('.qrow, .arow, .vrow')) {
          const name = row.querySelector(':scope > .nm');
          const right = row.querySelector(':scope > .tel');
          if (!name || !right) continue;
          const rowW = row.getBoundingClientRect().width;
          const nameW = name.getBoundingClientRect().width;
          if (!rowW || !nameW) continue;
          const strong = name.querySelector('strong');
          const line = strong
            ? parseFloat(getComputedStyle(strong).lineHeight) || 18 : 18;
          const lines = strong
            ? Math.round(strong.getBoundingClientRect().height / line) : 1;
          // Half the row to itself is generous; under a third with the text
          // wrapping three deep is a column nobody can read.
          if (nameW < rowW * 0.34 && lines >= 3) {
            overlaps.push(`${(row.className || 'row')} name ${Math.round(nameW)}px / `
              + `${lines} lines`);
          }
        }
        // Date fields get the row to themselves on a phone.
        //
        // Checked by the geometry rather than by looking for an overflow,
        // because the overflow this guards against only happens in iOS
        // Safari: it renders <input type="date"> at an intrinsic width wide
        // enough for a formatted date plus the picker, and a flex or grid
        // item will not shrink below its content. A headless browser draws
        // them narrow and never reproduces it — so a test that waits for the
        // page to run off the side passes whether the rule is there or not,
        // which is how this shipped overflowing in the first place.
        //
        // What is checkable anywhere is that the field is on its own line.
        // Only the full-width fields — label.f — which stretch to fill their
        // share of a row and so can be squeezed below what the control needs.
        // A small inline picker sized to its own content, like the From/To
        // pair over the booked list, sits in a wrapping row and wraps instead
        // of overflowing; giving each of those a line of its own would be
        // worse, not better.
        const crowded = [];
        for (const d of document.querySelectorAll('.f > input[type="date"]')) {
          const lab = d.closest('label');
          const box = lab && lab.parentElement;
          if (!lab || !box) continue;
          const siblings = [...box.children].filter((c) => {
            const b = c.getBoundingClientRect();
            return c !== lab && b.width > 0 && b.height > 0;
          });
          const mine = lab.getBoundingClientRect();
          const beside = siblings.some((c) => {
            const b = c.getBoundingClientRect();
            return b.top < mine.bottom - 4 && b.bottom > mine.top + 4;
          });
          if (beside) crowded.push(d.id || '(unnamed date field)');
        }

        return {
          crowded: [...new Set(crowded)].slice(0, 3),
          header: header ? Math.round(header.getBoundingClientRect().height) : 0,
          sideways: document.documentElement.scrollWidth - window.innerWidth,
          small: [...new Set(small)].slice(0, 3),
          tiny: [...new Set(tiny)].slice(0, 3),
          overlaps: [...new Set(overlaps)].slice(0, 3),
        };
      });

      const where = `${who} ${path}`;
      r.sideways <= 1
        ? ok(`${where}: nothing runs off the side`)
        : bad(`${where}: the page scrolls sideways`, `${r.sideways}px over`);
      r.crowded.length === 0
        ? ok(`${where}: date fields have the row to themselves`)
        : bad(`${where}: a date field shares its row`, r.crowded.join(', '));
      r.header <= HEADER_MAX
        ? ok(`${where}: the header stays out of the way`, `${r.header}px`)
        : bad(`${where}: the header eats the screen`, `${r.header}px`);
      r.tiny.length === 0
        ? ok(`${where}: typing will not zoom the page`)
        : bad(`${where}: a field under 16px`, r.tiny.join(', '));
      r.small.length === 0
        ? ok(`${where}: buttons are big enough to hit`)
        : bad(`${where}: something is too small to tap`, r.small.join(', '));
      r.overlaps.length === 0
        ? ok(`${where}: no row is squeezed into a column`)
        : bad(`${where}: a row's name is squeezed`, r.overlaps.join(', '));

      // The fields above are only the ones on the page at rest. Most typing
      // in this app happens in a sheet, and a sheet that is shut measures
      // nothing — which is how a form that zoomed the page on every tap went
      // unnoticed by a test that said every field was fine. Open the one
      // sheet every role has and measure what is inside it.
      const sheet = await page.evaluate(async () => {
        const b = document.getElementById('btnPrefs');
        if (!b) return null;
        b.click();
        await new Promise((go) => setTimeout(go, 400));
        const small = [];
        for (const el of document.querySelectorAll('.sheet input, .sheet select, .sheet textarea')) {
          if (el.type === 'checkbox' || el.type === 'radio') continue;
          if (!el.getBoundingClientRect().height) continue;
          const size = parseFloat(getComputedStyle(el).fontSize);
          if (size < 16) small.push(`${el.id || el.tagName} ${size}px`);
        }
        const n = document.querySelectorAll('.sheet input, .sheet select, .sheet textarea').length;
        const close = document.querySelector('.sheet [data-close]');
        if (close) close.click();
        return { small: [...new Set(small)].slice(0, 3), n };
      });
      if (sheet && sheet.n) {
        sheet.small.length === 0
          ? ok(`${where}: a sheet will not zoom the page either`, `${sheet.n} fields`)
          : bad(`${where}: a sheet field under 16px`, sheet.small.join(', '));
      }
    }
    await ctx.close();
  }

  // The same date-field check on the wider phone. See WIDE_PHONE: this is the
  // width where two columns still fit, so it is the width where a date field
  // can be squeezed. At 390 these layouts are single-column already and the
  // check cannot fail however broken the rule is.
  {
    const ctx = await browser.newContext({ viewport: WIDE_PHONE, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/login`);
    await page.fill('#email', 'manager@example.test');
    await page.fill('#pw', PW);
    await Promise.all([
      page.waitForURL(/\/(route|sites|dashboard|calls|intake|assign)/),
      page.click('#go'),
    ]);
    for (const path of ['/assign', '/calendar', '/review']) {
      await page.goto(`${BASE}${path}`, { waitUntil: 'networkidle' });
      await page.waitForTimeout(1500);
      const crowded = await page.evaluate(() => {
        const out = [];
        for (const d of document.querySelectorAll('.f > input[type="date"]')) {
          const lab = d.closest('label');
          const box = lab && lab.parentElement;
          if (!lab || !box) continue;
          const mine = lab.getBoundingClientRect();
          const beside = [...box.children].some((c) => {
            if (c === lab) return false;
            const b = c.getBoundingClientRect();
            return b.width > 0 && b.height > 0
              && b.top < mine.bottom - 4 && b.bottom > mine.top + 4;
          });
          if (beside) out.push(d.id || '(unnamed date field)');
        }
        return [...new Set(out)];
      });
      crowded.length === 0
        ? ok(`manager ${path} at ${WIDE_PHONE.width}px: date fields have the row to themselves`)
        : bad(`manager ${path} at ${WIDE_PHONE.width}px: a date field shares its row`,
          crowded.join(', '));
    }
    await ctx.close();
  }

  // Nothing may run off the side on the narrowest screen either.
  {
    const ctx = await browser.newContext({ viewport: SMALL_PHONE, deviceScaleFactor: 1 });
    const page = await ctx.newPage();
    await page.goto(`${BASE}/login`);
    await page.fill('#email', 'manager@example.test');
    await page.fill('#pw', PW);
    await Promise.all([
      page.waitForURL(/\/(route|sites|dashboard|calls|intake|assign)/),
      page.click('#go'),
    ]);
    for (const path of ['/dashboard', '/assign', '/sites', '/map', '/calendar', '/review']) {
      await page.goto(`${BASE}${path}`, { waitUntil: 'networkidle' });
      await page.waitForTimeout(1500);
      const over = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth
      );
      over <= 1
        ? ok(`manager ${path} at ${SMALL_PHONE.width}px: nothing runs off the side`)
        : bad(`manager ${path} at ${SMALL_PHONE.width}px: the page scrolls sideways`,
          `${over}px over`);
    }
    await ctx.close();
  }

  await browser.close();
  await db.query('DELETE FROM calls WHERE id > $1', [seeded.calls]);
  await db.end();

  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})();
