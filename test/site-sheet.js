// The practice sheet, opened from more than one screen.
//
// The sheet used to live inside sites.js and belong to the Sites list. Tapping
// a practice's name in a conversation took you to the Sites tab instead, where
// you had to find the practice again and had lost the conversation you were
// reading — and the reason you tapped it was almost always to check something
// said in that conversation.
//
// What kept it there was four calls to reload(), the list's own refresh.
// Through them the sheet reached the filters, the paging and the rendering:
// thirty-six of that file's forty declarations, to redraw a list after a
// correction. It now dispatches `site:changed` and lets the page decide.
//
// So the two things worth pinning down are that the sheet still works where it
// always did, and that it works somewhere with no list at all — because the
// failure mode of the old arrangement was not an error, it was a page that
// quietly did nothing.
//
//   node test/site-sheet.js
//
// Needs the server on :3000 and a seeded database.

const { chromium } = require('playwright');
const { execFileSync } = require('child_process');

const DB = process.env.TESTDB || 'routeboard';
const psql = (sql) => execFileSync('psql',
  ['-h', '127.0.0.1', '-p', '5433', '-U', 'postgres', '-d', DB, '-tAc', sql],
  { encoding: 'utf8' }).trim();

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';

let pass = 0; let fail = 0;
const ok = (m, x = '') => { console.log(`ok    ${m.padEnd(56)} ${x}`); pass += 1; };
const bad = (m, x = '') => { console.log(`FAIL  ${m.padEnd(56)} ${x}`); fail += 1; };
const yes = (m, c, x = '') => (c ? ok(m, x) : bad(m, x));

async function signIn(page, email) {
  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  await page.fill('#email', email);
  await page.fill('#pw', PW);
  await page.click('#go');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
}

async function run() {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));

  await signIn(page, 'manager@example.test');

  // ------------------------------------------------- where it always was ---
  console.log('\n=== the Sites list still opens it ===');

  await page.goto(`${BASE}/sites`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.arow', { timeout: 15000 });
  const rows = await page.locator('.arow').count();
  yes('the list renders', rows > 0, `${rows} rows`);

  await page.locator('.arow').first().click();
  await page.waitForSelector('#sheet [data-sheetsite]', { timeout: 8000 });
  ok('tapping a practice opens the sheet');
  yes('with the practice on it',
    !!(await page.locator('#sheet h3').first().textContent().catch(() => null)));
  yes('and the fields are editable',
    (await page.locator('#sheet input').count()) > 0,
    `${await page.locator('#sheet input').count()} fields`);

  // The correction path, end to end, because it is the one that used to reach
  // into the list and now goes through the event instead.
  const siteId = Number(await page.locator('#sheet [data-sheetsite]').getAttribute('data-sheetsite'));
  // The correction fields are folded away — most visits to this sheet are to
  // read it, and the people who need these are the ones who have just found
  // the name on the door is not the name here.
  await page.click('#sheet details.foldout summary').catch(() => {});
  await page.waitForTimeout(400);
  const before = await page.inputValue('#dPhone').catch(() => null);
  if (before !== null) {
    const heard = page.evaluate(() => new Promise((res) => {
      document.addEventListener('site:changed', (e) => res(e.detail && e.detail.id), { once: true });
      setTimeout(() => res(null), 10000);
    }));
    await page.fill('#dPhone', '(513) 555-0199');
    await page.click('#dSave');
    const told = await heard;
    yes('saving a correction announces it', Number(told) === siteId, `id ${told}`);
    await page.waitForTimeout(1500);
    // Put it back, so the next suite sees what it expects.
    await page.evaluate(async ([id, phone]) => {
      await fetch(`/api/sites/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone }),
      });
    }, [siteId, before]);
  } else {
    ok('(no phone field on this practice — correction path skipped)');
  }

  // ------------------------------------------------- somewhere with no list -
  console.log('\n=== a conversation opens it in place ===');

  const conv = await page.evaluate(async () => {
    const list = await (await fetch('/api/sites?limit=1&fields=list')).json();
    const id = ((list.sites || [])[0] || {}).id;
    const r = await (await fetch(`/api/chat/site/${id}`)).json();
    const cid = (r.conversation || {}).id;
    // A conversation nobody has said anything in is not in the list yet.
    await fetch(`/api/chat/${cid}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Is this address right?' }),
    });
    return { cid, siteId: id };
  });
  yes('a conversation about a practice exists', !!conv.cid, `#${conv.cid}`);

  await page.goto(`${BASE}/chat`, { waitUntil: 'networkidle' });
  await page.waitForSelector(`[data-open="${conv.cid}"]`, { timeout: 12000 });
  await page.click(`[data-open="${conv.cid}"]`);
  await page.waitForSelector('#tOpen:not([hidden])', { timeout: 8000 });
  ok('and it offers the practice');

  await page.click('#tOpen');
  await page.waitForSelector('#sheet [data-sheetsite]', { timeout: 8000 });
  ok('which opens the sheet');

  // The whole point: it opens here, not somewhere else.
  const where = new URL(page.url()).pathname;
  yes('without leaving the conversation', where === '/chat', where);
  yes('and it is the right practice',
    Number(await page.locator('#sheet [data-sheetsite]').getAttribute('data-sheetsite'))
      === Number(conv.siteId));
  yes('and it is the real sheet, not a summary',
    (await page.locator('#sheet input').count()) > 0,
    `${await page.locator('#sheet input').count()} fields`);
  yes('with the prescriber list on it',
    (await page.locator('#sheet [data-pedit], #sheet [data-pacts]').count()) > 0);

  // Closing it puts the conversation back rather than leaving a blank page.
  await page.keyboard.press('Escape');
  await page.waitForTimeout(800);
  yes('closing it returns to the thread',
    (await page.locator('#tOpen').count()) > 0
      && (await page.locator('#sheet [data-sheetsite]').count()) === 0);

  yes('no console errors anywhere in this', errors.length === 0,
    errors.slice(0, 2).join(' | '));

  // Clear up the conversation this suite made.
  //
  // It has to post a message to it — a thread nobody has said anything in is
  // not in the list, so there would be nothing to click. That message makes
  // it a live unread thread for everybody, which becomes another suite's
  // problem two minutes later: "a thread nobody has used is left out" and
  // "it stops being unread once read" both failed on it the first time this
  // suite ran. The app has no delete for a conversation, and should not grow
  // one for the sake of a test, so this goes through the database.
  psql(`DELETE FROM message_reads WHERE conversation_id = ${conv.cid};
        DELETE FROM messages WHERE conversation_id = ${conv.cid};
        DELETE FROM conversation_people WHERE conversation_id = ${conv.cid};
        DELETE FROM conversations WHERE id = ${conv.cid};`);

  await browser.close();
  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
}

run().catch((e) => { console.error(e); process.exit(1); });
