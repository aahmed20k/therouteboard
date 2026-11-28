// Photographs of a practice: the front of the building, and a business card.
//
// Two halves to this. The first is the part that decides whether a file is a
// picture at all, which is pure and testable on its own — and which must not
// believe what the upload says about itself, because the content type on a
// multipart form is whatever the sender typed. The second is the endpoints:
// who may add one, who may delete one, and whether the bytes come back
// exactly as they went in.
//
//   node test/photos.js

// photos.js reaches the database for the add/list half, so the environment
// has to be loaded the same way the server loads it.
require('dotenv').config();
const photos = require('../src/photos');

const BASE = process.env.BASE || 'http://localhost:3000';
const PW = process.env.PW || 'localtestpassword1';

let pass = 0, fail = 0;
const ok = (l, extra = '') => (pass++, console.log(`ok    ${l.padEnd(56)} ${extra}`));
const bad = (l, extra = '') => (fail++, console.log(`FAIL  ${l.padEnd(56)} ${extra}`));
const yes = (l, cond, extra = '') => (cond ? ok(l, extra) : bad(l, extra));
const eq = (l, got, want) =>
  (String(got) === String(want) ? ok(l, got) : bad(l, `got ${got} want ${want}`));

// A real 20x10 JPEG and a real 20x10 PNG, as bytes rather than as a library.
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwg'
  + 'JC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAAKABQBAREA/8QAHwAAAQUBAQEBAQEAAAAA'
  + 'AAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEI'
  + 'I0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1'
  + 'dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi'
  + '4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/APn+iiigD//Z', 'base64');
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABQAAAAKCAYAAAC0VX7mAAAAHUlEQVQ4y2NgGAWjYBSMglEwCkbBKBgF'
  + 'o2AUDFUAAAgAAAHgFQ9qAAAAAElFTkSuQmCC', 'base64');

console.log('=== is this actually a picture? ===');
{
  eq('a JPEG is recognised by its first bytes', photos.sniff(JPEG), 'image/jpeg');
  eq('and a PNG', photos.sniff(PNG), 'image/png');
  // This is the one that matters. A text file named .jpg, sent with a content
  // type of image/jpeg, is indistinguishable from a photograph unless
  // somebody looks at the bytes.
  yes('a text file is not, whatever it claims to be',
    photos.sniff(Buffer.from('not a picture, honestly')) === null);
  yes('nor is an empty file', photos.sniff(Buffer.alloc(0)) === null);
  yes('nor a few stray bytes', photos.sniff(Buffer.from([0xFF, 0xD8])) === null);

  const j = photos.check(JPEG);
  eq('a JPEG passes the check', j.mime, 'image/jpeg');
  eq('  and its width is read from the header', j.width, 20);
  eq('  and its height', j.height, 10);
  const p = photos.check(PNG);
  eq('a PNG passes too', p.mime, 'image/png');
  eq('  with its size', `${p.width}x${p.height}`, '20x10');

  yes('nothing at all is refused', !!photos.check(Buffer.alloc(0)).error);
  yes('a text file is refused', !!photos.check(Buffer.from('hello')).error);
  const huge = photos.check(Buffer.concat([JPEG, Buffer.alloc(photos.MAX_BYTES)]));
  yes('and one too big to have been shrunk', !!huge.error, huge.error);
  yes('  with a message that says what should have happened',
    /shrunk/.test(huge.error || ''));
}

(async () => {
  const login = async (email) => {
    const r = await fetch(`${BASE}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: PW }),
    });
    return r.headers.get('set-cookie').split(';')[0];
  };
  const mgr = await login('manager@example.test');
  const rep = await login('rep@example.test');
  const caller = await login('caller@example.test');
  const get = (path, c) => fetch(BASE + path, { headers: { cookie: c } });
  const json = async (r) => { try { return await r.json(); } catch (e) { return {}; } };

  const sites = await json(await get('/api/sites?limit=1', mgr));
  const siteId = sites.sites[0].id;

  const send = async (c, kind, buf, type, caption) => {
    const fd = new FormData();
    fd.append('photo', new Blob([buf], { type }), 'photo.jpg');
    fd.append('kind', kind);
    if (caption !== undefined) fd.append('caption', caption);
    const r = await fetch(`${BASE}/api/sites/${siteId}/photos`, {
      method: 'POST', headers: { cookie: c }, body: fd,
    });
    return { status: r.status, body: await json(r) };
  };

  // ---- who may put a picture on a practice ------------------------------
  //
  // This endpoint had no permission check at all. Anybody with an account
  // could upload to any practice in the list — including the owner, who is
  // read-only on every other screen, and intake, who never goes near one.
  // The gate is contacts:write, so the people who are at practices or ring
  // them can add a picture and the two desk roles cannot.
  {
    const owner = await login('owner@example.test');
    const intake = await login('intake@example.test');

    const o = await send(owner, 'building', JPEG, 'image/jpeg');
    eq('the owner cannot upload a photo', o.status, 403);
    const i = await send(intake, 'building', JPEG, 'image/jpeg');
    eq('nor can intake', i.status, 403);

    // And the refusal happens before the bytes are read, which is why the
    // permission sits in front of the upload middleware rather than inside
    // the handler.
    yes('the refusal names the permission, not the file',
      !/picture|photo/i.test((o.body || {}).error || ''), (o.body || {}).error);

    const r = await send(rep, 'building', JPEG, 'image/jpeg');
    eq('a rep standing outside it still can', r.status, 201);
    if (r.body && r.body.photo) {
      await fetch(`${BASE}/api/photos/${r.body.photo.id}`,
        { method: 'DELETE', headers: { cookie: rep } });
    }
  }

  // Clear anything a previous run left behind.
  for (const p of (await json(await get(`/api/sites/${siteId}/photos`, mgr))).photos || []) {
    await fetch(`${BASE}/api/photos/${p.id}`, { method: 'DELETE', headers: { cookie: mgr } });
  }

  console.log('\n=== anybody out there with a phone can add one ===');
  {
    // The person standing outside the building is the rep, not the manager,
    // so this is deliberately not a managers-only action.
    const r = await send(rep, 'building', JPEG, 'image/jpeg', 'Entrance is round the back');
    eq('a rep can add the building', r.status, 201);
    eq('  stored as a JPEG', r.body.photo.mime, 'image/jpeg');
    eq('  with its size recorded', `${r.body.photo.width}x${r.body.photo.height}`, '20x10');
    eq('  and the caption kept', r.body.photo.caption, 'Entrance is round the back');

    const c = await send(caller, 'card', PNG, 'image/png');
    eq('a caller can add a card', c.status, 201);
    eq('  stored as a PNG', c.body.photo.mime, 'image/png');

    const list = await json(await get(`/api/sites/${siteId}/photos`, rep));
    eq('both are on the practice', list.photos.length, 2);
    yes('  and neither answer carries the bytes with it',
      list.photos.every((p) => p.bytes === undefined),
      'a list that shipped every image would be megabytes');
  }

  console.log('\n=== the bytes come back as they went in ===');
  {
    const list = await json(await get(`/api/sites/${siteId}/photos`, mgr));
    const building = list.photos.find((p) => p.kind === 'building');
    const r = await get(`/api/photos/${building.id}`, mgr);
    eq('the picture is served', r.status, 200);
    eq('  as the type it really is', r.headers.get('content-type'), 'image/jpeg');
    const back = Buffer.from(await r.arrayBuffer());
    yes('  byte for byte', back.equals(JPEG), `${back.length} bytes`);
    yes('  kept privately rather than by any cache in between',
      /private/.test(r.headers.get('cache-control') || ''), r.headers.get('cache-control'));

    const out = await fetch(`${BASE}/api/photos/${building.id}`);
    eq('signed out, it is not served at all', out.status, 401);
  }

  console.log('\n=== what will not be accepted ===');
  {
    let r = await send(mgr, 'building', Buffer.from('this is not a picture'), 'image/jpeg');
    eq('a text file calling itself a JPEG', r.status, 400);
    yes('  and it says what it wanted', /JPEG, PNG or WebP/.test(r.body.error || ''));
    r = await send(mgr, 'banana', JPEG, 'image/jpeg');
    eq('a kind that is not a kind', r.status, 400);
    r = await send(mgr, 'building', JPEG, 'image/jpeg', 'DOB 04/11/1974');
    eq('a caption with a date of birth in it', r.status, 400);
    yes('  and it says why', /No patient details/.test(r.body.error || ''));
    r = await send(mgr, 'building', JPEG, 'image/jpeg', 'SSN 123-45-6789');
    eq('a caption with a social security number', r.status, 400);

    const ghost = await fetch(`${BASE}/api/sites/99999999/photos`, {
      method: 'POST', headers: { cookie: mgr }, body: new FormData(),
    });
    eq('a practice that does not exist', ghost.status, 404);
    eq('a picture that does not exist', (await get('/api/photos/99999999', mgr)).status, 404);
  }

  console.log('\n=== how many, and who may remove them ===');
  {
    const before = (await json(await get(`/api/sites/${siteId}/photos`, mgr))).photos.length;
    for (let i = before; i < photos.MAX_PER_SITE; i++) {
      await send(mgr, 'building', JPEG, 'image/jpeg');
    }
    const r = await send(mgr, 'building', JPEG, 'image/jpeg');
    eq(`a ${photos.MAX_PER_SITE + 1}th picture is refused`, r.status, 400);
    yes('  and says to delete one first', /Delete one/.test(r.body.error || ''));

    const list = await json(await get(`/api/sites/${siteId}/photos`, mgr));
    const theirs = list.photos.find((p) => p.taken_by_name === 'Sam Rep');
    const notTheirs = list.photos.find((p) => p.taken_by_name !== 'Nora Caller');
    if (theirs) {
      const no = await fetch(`${BASE}/api/photos/${theirs.id}`,
        { method: 'DELETE', headers: { cookie: caller } });
      eq("a caller cannot delete the rep's picture", no.status, 403);
      const own = await fetch(`${BASE}/api/photos/${theirs.id}`,
        { method: 'DELETE', headers: { cookie: rep } });
      eq('  but the rep can delete their own', own.status, 200);
    }
    if (notTheirs) {
      const boss = await fetch(`${BASE}/api/photos/${notTheirs.id}`,
        { method: 'DELETE', headers: { cookie: mgr } });
      eq("and a manager can delete anybody's", boss.status, 200);
    }
  }

  // tidy up after ourselves
  for (const p of (await json(await get(`/api/sites/${siteId}/photos`, mgr))).photos || []) {
    await fetch(`${BASE}/api/photos/${p.id}`, { method: 'DELETE', headers: { cookie: mgr } });
  }
  const left = (await json(await get(`/api/sites/${siteId}/photos`, mgr))).photos.length;
  eq('and the practice is left as it was found', left, 0);

  console.log('\n=== the person who can actually take one ===');
  {
    // The rep standing outside the building is the only person who can take
    // either of these, and they are on their route screen, not the practice
    // list. The panel was on Sites alone to begin with, which meant leaving
    // the route and searching for the practice by name — so this checks the
    // route screen carries it too.
    const { chromium } = require('playwright');
    const { Client } = require('pg');
    const db = new Client({ host: '127.0.0.1', port: 5433, user: 'postgres', database: 'routeboard' });
    await db.connect();
    const rep = (await db.query("SELECT id FROM users WHERE email='rep@example.test'")).rows[0].id;
    const biz = (await db.query(
      "SELECT to_char(now() AT TIME ZONE 'America/New_York','YYYY-MM-DD') d")).rows[0].d;
    await db.query('DELETE FROM day_plans WHERE user_id = $1 AND plan_date = $2', [rep, biz]);
    const plan = (await db.query(
      'INSERT INTO day_plans (user_id, plan_date, created_by) VALUES ($1,$2,$1) RETURNING id',
      [rep, biz])).rows[0].id;
    await db.query('INSERT INTO plan_stops (plan_id, site_id, seq) VALUES ($1,$2,1)', [plan, siteId]);

    const browser = await chromium.launch();
    const page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(`${BASE}/login`);
    await page.fill('#email', 'rep@example.test');
    await page.fill('#pw', PW);
    await Promise.all([page.waitForURL(/\/(route|sites)/), page.click('#go')]);
    await page.goto(`${BASE}/route`);
    await page.waitForTimeout(2000);
    const opener = page.locator('[data-open]').first();
    yes('the route screen offers the practice card', await page.locator('[data-open]').count() > 0);
    await opener.click();
    await page.waitForSelector('#sitePhotos', { timeout: 15000 });
    await page.waitForTimeout(1200);
    eq('  and the card carries the photo panel',
      await page.locator('[data-addphoto]').count(), 2);
    yes('  with no errors on the way', errors.length === 0, errors.slice(0, 2).join(' | '));
    await browser.close();
    await db.query('DELETE FROM site_photos WHERE site_id = $1', [siteId]);
    await db.query('DELETE FROM day_plans WHERE id = $1', [plan]);
    await db.end();
  }

  console.log('\n────────────────────────────────');
  console.log(`passed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})();
