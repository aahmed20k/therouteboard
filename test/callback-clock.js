// "Call back in an hour", late in the evening.
//
// The preset buttons work out a time with clockIn(), which wraps the clock at
// midnight and says nothing about having done it, and then paired that time
// with today's date. So at half eleven at night "in an hour" came back as
// 00:30 today — eleven hours in the past. The server refused it, correctly,
// and the caller saw an error that did not mention the clock.
//
// It is not a hypothetical hour: the day-before run and anyone catching up in
// the evening both reach it, and so does the test suite, which is how it was
// found.
//
// The pharmacy's clock is stamped on every response and carried forward by
// timeBiz(), so this stubs that rather than waiting until eleven: set the
// hour, ask the preset what it means, check the answer is in the future.
//
//   node test/callback-clock.js

const { chromium } = require('playwright');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';

let pass = 0, fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(52)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(52)} ${extra}`); fail++; };
const eqq = (m, got, want) =>
  (String(got) === String(want) ? ok(m, got) : bad(m, `got "${got}" want "${want}"`));

// Is {on, at} later than the stubbed now?
const future = (now, w, today, tomorrow) =>
  (w.on === tomorrow) || (w.on === today && w.at > now);

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 390, height: 900 } });
  const page = await ctx.newPage();
  page.__errors = [];
  page.on('pageerror', (e) => page.__errors.push(String(e)));

  await page.goto(`${BASE}/login`, { waitUntil: 'networkidle' });
  await page.fill('#email', 'caller@example.test');
  await page.fill('#pw', PW);
  await page.click('#go');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15000 });
  await page.goto(`${BASE}/calls`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(1500);

  const ask = (now, key) => page.evaluate(([n, k]) => {
    noteServerNow(n);
    return presetWhen(k);
  }, [now, key]);

  const today = await page.evaluate(() => todayBiz());
  const tomorrow = await page.evaluate(() => dayFromToday(1));

  // ---- the hour that rolls over -----------------------------------------
  for (const now of ['23:05', '23:30', '23:59', '00:05']) {
    const w = await ask(now, 'hour');
    future(now, w, today, tomorrow)
      ? ok(`"in an hour" at ${now} is still in the future`, `${w.on} ${w.at}`)
      : bad(`"in an hour" at ${now} books the past`, `${w.on} ${w.at}`);
  }
  {
    const w = await ask('23:30', 'hour');
    eqq('and it is tomorrow, not today', w.on, tomorrow);
    eqq('at the quarter-hour after the wrap', w.at, '00:30');
  }

  // ---- the same for the lunch button -------------------------------------
  for (const now of ['23:15', '23:50']) {
    const w = await ask(now, 'lunch');
    future(now, w, today, tomorrow)
      ? ok(`"closed for lunch" at ${now} is in the future`, `${w.on} ${w.at}`)
      : bad(`"closed for lunch" at ${now} books the past`, `${w.on} ${w.at}`);
  }

  // ---- and the ordinary daytime answers are untouched --------------------
  {
    const w = await ask('11:20', 'lunch');
    eqq('before lunch, lunch means half one today', `${w.on === today} ${w.at}`, 'true 13:30');
  }
  {
    const w = await ask('14:40', 'lunch');
    eqq('after it, an hour from now, still today', `${w.on === today} ${w.at}`, 'true 15:45');
  }
  {
    const w = await ask('09:10', 'hour');
    eqq('an hour from nine ten is ten fifteen today', `${w.on === today} ${w.at}`, 'true 10:15');
  }
  {
    const w = await ask('16:00', 'tomorrow');
    eqq('"tomorrow morning" is unaffected', w.on, tomorrow);
  }

  ok('no console errors', page.__errors.slice(0, 2).join(' | '));
  if (page.__errors.length) { fail++; pass--; }

  await browser.close();
  console.log('────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
