// The Health tab, driven the way a manager drives it.
//
// The diagnostics themselves are tested in test/diagnostics.sh, against the
// API. This is the other half, and the half that was missing first time round:
// all three were built as raw JSON at /api/_diag/..., which is fine for
// whoever is fixing the app and no use at all to whoever is running it. The
// person who needs to know something broke is a manager at a desk, and asking
// them to type an endpoint into an address bar is not telling them.
//
// So what is under test here is specifically the translation. A code they can
// read and quote. "Sites list", not "GET /api/sites". A plain sentence about
// what happened, with the stack trace underneath it in a box that says they
// are not expected to read it.
//
//   node test/health-tab.js

require('dotenv').config();
const { chromium } = require('playwright');
const db = require('../src/db');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';
let PASS = 0, FAIL = 0;

const ok = (l, x = '') => (PASS++, console.log(`ok    ${l.padEnd(56)} ${x}`));
const bad = (l, x = '') => (FAIL++, console.log(`FAIL  ${l.padEnd(56)} ${x}`));
const is = (l, want, got) => (String(want) === String(got) ? ok(l, got) : bad(l, `got "${got}" want "${want}"`));
const yes = (l, cond, x = '') => (cond ? ok(l, x) : bad(l, x));

async function signIn(page, email) {
  await page.goto(`${BASE}/login`);
  await page.fill('#email', email);
  await page.fill('#pw', PW);
  await Promise.all([page.waitForURL(/dashboard|manage|route|calls|intake/), page.click('#go')]);
}

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1200, height: 1100 } });
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));

  await signIn(page, 'manager@example.test');

  // Load two real screens so the cost table has something true in it.
  await page.goto(`${BASE}/sites`);
  await page.waitForTimeout(600);
  await page.goto(`${BASE}/dashboard`);
  await page.waitForTimeout(600);

  console.log('=== the tab opens and says something either way ===');
  await page.goto(`${BASE}/manage`);
  const tab = page.locator('nav.tabs button[data-view="health"]');
  is('a manager has a Health tab', 1, await tab.count());
  await tab.click();
  await page.waitForSelector('#healthErrors table, #healthErrors .empty', { timeout: 15000 });
  await page.waitForSelector('#healthRequests table, #healthRequests .empty', { timeout: 15000 });
  const before = (await page.textContent('#healthErrors')).replace(/\s+/g, ' ').trim();
  yes('it reports on failures without being asked', before.length > 0, before.slice(0, 48));

  console.log('\n=== the button proves the chain, so he never types a URL ===');
  await page.click('#btnHealthTest');
  await page.waitForFunction(
    () => /Working|failed|no code/.test(document.getElementById('healthTestNote').textContent),
    null, { timeout: 15000 }
  );
  const note = (await page.textContent('#healthTestNote')).trim();
  yes('pressing it reports back in words', /^Working\./.test(note), note.slice(0, 60));
  const REF = (note.match(/\b([23456789ABCDEFGHJKMNPQRSTUVWXYZ]{6})\b/) || [])[1];
  yes('and quotes a code he can pass on', !!REF, REF || note);

  console.log('\n=== and the code is in the list, not just in the message ===');
  // Wait for THIS code, not for any row at all.
  //
  // Waiting on `[data-errref]` is already satisfied the moment the table has a
  // single row in it, so on a database with any error history this read the
  // table as it stood BEFORE the self-test and failed with three perfectly
  // real codes that were simply older. An empty error log hid it, which is
  // most of the time and never when you want it to be.
  await page.waitForFunction(
    (ref) => [...document.querySelectorAll('#healthErrors [data-errref]')]
      .some((x) => x.dataset.errref === ref),
    REF, { timeout: 10000 },
  ).catch(() => {});
  const codes = await page.$$eval('#healthErrors [data-errref]', (b) => b.map((x) => x.dataset.errref));
  yes('the failure appears in the table', codes.includes(REF), codes.slice(0, 3).join(', '));

  const row = await page.$$eval('#healthErrors tbody tr', (trs) =>
    [...trs[0].querySelectorAll('td')].map((td) => td.textContent.replace(/\s+/g, ' ').trim()));
  yes('with a plain sentence, not a stack trace',
    /Nothing is wrong|deliberate test/i.test(row[2]), row[2].slice(0, 56));
  yes('and who was using it', /Dana Manager/.test(row[4]), row[4]);

  console.log('\n=== opening one separates what he needs from what I need ===');
  await page.click(`#healthErrors [data-errref="${REF}"]`);
  await page.waitForSelector('#sheet textarea', { timeout: 8000 });
  const sheet = await page.evaluate(() => ({
    heading: document.querySelector('#sheet h3').textContent.trim(),
    facts: [...document.querySelectorAll('#sheet .roster li')]
      .map((li) => li.textContent.replace(/\s+/g, ' ').trim()).join(' || '),
    label: (document.querySelector('#sheet .card .eyebrow') || {}).textContent || '',
    disclaimer: (document.querySelector('#sheet .card .footnote') || {}).textContent || '',
    copyBox: document.querySelector('#sheet textarea').value,
  }));
  yes('the heading is a sentence, not an error class',
    !/Error:|at \//.test(sheet.heading), sheet.heading.slice(0, 48));
  yes('when, where and who are spelled out',
    /When/.test(sheet.facts) && /Where/.test(sheet.facts) && /Who/.test(sheet.facts));
  yes('the technical part is labelled as somebody else\'s job',
    /fixing it/i.test(sheet.label), sheet.label.trim());
  yes('and says so plainly',
    /not expected to read/i.test(sheet.disclaimer), sheet.disclaimer.trim().slice(0, 50));
  yes('the copy box holds the real stack trace',
    /at .*diag\.js/.test(sheet.copyBox), String(sheet.copyBox.split('\n')[2] || '').trim().slice(0, 50));
  yes('and the code itself, to quote', sheet.disclaimer.includes(REF));

  await page.click('#sheet [data-close]');
  await page.waitForFunction(() => document.getElementById('scrim').hidden, null, { timeout: 3000 });
  ok('and it closes again');

  console.log('\n=== the cost table is in his words, not the router\'s ===');
  const cost = await page.$$eval('#healthRequests tbody tr', (trs) => trs.map((tr) =>
    [...tr.querySelectorAll('td')].map((td) => td.textContent.replace(/\s+/g, ' ').trim())));
  yes('every screen that was loaded is listed', cost.length > 3, `${cost.length} rows`);
  const names = cost.map((c) => c[0]);
  yes('named for what it is', names.some((n) => /^Sites list/.test(n)), names[0]);
  // The bar is the rows he will actually look at. A brand new endpoint showing
  // up unlabelled at the bottom is not worth failing a build over; one of the
  // busiest ten reading "GET /api/..." means a label was forgotten.
  const rawTop = names.slice(0, 10).filter((n) => /^(GET|POST|PUT|PATCH|DELETE) /.test(n));
  yes('rather than as an address', rawTop.length === 0, rawTop.join(', ') || 'none raw');
  yes('with a size against each', cost.every((c) => /KB/.test(c[3])), cost[0][3]);
  yes('and a wait', cost.every((c) => /ms|s$/.test(c[2])), cost[0][2]);

  console.log('\n=== and it is not a tab for everyone ===');
  const rep = await browser.newPage();
  await signIn(rep, 'rep@example.test');
  // A signed-in rep is refused rather than redirected, so the address bar
  // still reads /manage. What matters is that no page came back with it.
  const refused = await rep.goto(`${BASE}/manage`).catch(() => null);
  is('a rep asking for Manage is refused', 403, refused ? refused.status() : 'no response');
  is('and gets no tabs to click', 0, await rep.locator('nav.tabs button[data-view]').count());
  await rep.close();

  console.log('\n=== saying no is not the same as breaking ===');
  // The refusal just above is the app working correctly. Marking it as a
  // failure puts a red chip beside a healthy screen, and a warning that fires
  // on nothing teaches whoever reads this page to stop reading it.
  await page.click('#btnHealthRefresh');
  await page.waitForTimeout(400);
  const flagged = await page.$$eval('#healthRequests tbody tr', (trs) => trs
    .filter((tr) => /failed/.test(tr.textContent))
    .map((tr) => tr.querySelector('td').textContent.replace(/\s+/g, ' ').trim()));
  yes('a refused request is not counted as a failure',
    !flagged.some((n) => /Manage page/.test(n)), flagged.join(', ') || 'nothing flagged');

  console.log('\n=== and whether alerts are reaching phones ===');
  // Counts only. Whether alerts work is a manager's business; whose phone has
  // them switched on is not, and there is no endpoint that would say.
  await page.waitForSelector('#healthPush');
  const pushCard = (await page.textContent('#healthPush')).replace(/\s+/g, ' ').trim();
  yes('the Health tab says whether alerts are set up',
    /switched off on this server|device|Nobody has switched alerts on/i.test(pushCard),
    pushCard.slice(0, 70));
  yes('and never names a person or a device',
    !/@|endpoint|fcm\.googleapis/i.test(pushCard), 'counts only');

  yes('nothing threw while doing any of that',
    pageErrors.length === 0, pageErrors.join(' | ') || 'clean');

  await browser.close();

  // Put the log back the way it was found: these failures were this test's
  // doing, and leaving them behind would make the next person reading the
  // Health tab think something real had happened.
  const r = await db.query("DELETE FROM error_log WHERE message LIKE '%selftest%'");
  console.log(`\n(cleaned up ${r.rowCount} test failure${r.rowCount === 1 ? '' : 's'})`);
  await db.pool.end();

  console.log('──────────────────────────────');
  
// ---- which commit is running ------------------------------------------
//
// Build is a hash of the CSS and JS, so a deploy that changed a migration, a
// route or a test leaves it identical. After a failed deploy that is exactly
// the question being asked — is the latest one live? — and the hash cannot
// answer it. The commit can, and /healthz carries it so it can be checked
// with curl, without signing in, which is the state you are in when a deploy
// has just gone wrong.
{
  const r = await fetch(`${BASE}/healthz`);
  const h = await r.json();
  yes('healthz says which commit is running', 'commit' in h, JSON.stringify(h).slice(0, 90));
  yes('  and when the process started',
    !!h.started && !Number.isNaN(Date.parse(h.started)), String(h.started));
  yes('  and the asset build beside it', !!h.build, String(h.build));

  const page = await fetch(`${BASE}/login`).then((x) => x.text());
  yes('a page carries the same three',
    /<meta name="build"/.test(page) && /<meta name="started"/.test(page));
}

console.log(`passed ${PASS}   failed ${FAIL}`);
  process.exit(FAIL ? 1 : 0);
})().catch(async (e) => {
  console.error('FAIL  the suite itself fell over:', e.message);
  try { await db.pool.end(); } catch (x) { /* already closed */ }
  process.exit(1);
});
