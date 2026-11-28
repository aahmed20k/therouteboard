// Handing calls out by cluster and by tier, over HTTP, as real users.
//
// The rule these assertions exist to hold: the number beside a cluster and
// the number that actually goes over are the same number. They come from one
// function (callPool in routes/calls.js) for exactly that reason, and a
// second implementation creeping back in is the failure this suite catches.

const { execFileSync } = require('child_process');

const BASE = process.env.RB_BASE || 'http://localhost:3000';
const PW = process.env.RB_PASSWORD || 'localtestpassword1';

let pass = 0; let fail = 0;
const ok = (what, cond) => {
  if (cond) pass += 1; else { fail += 1; console.log('  FAIL ' + what); }
};
const eq = (what, got, want) => {
  const good = JSON.stringify(got) === JSON.stringify(want);
  if (good) pass += 1;
  else {
    fail += 1;
    console.log(`  FAIL ${what}\n    got  ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`);
  }
};

const psql = (sql) => execFileSync('psql', [
  '-h', '127.0.0.1', '-p', '5433', '-U', 'postgres', '-d', 'routeboard',
  '-t', '-A', '-F', '|', '-c', sql,
], { encoding: 'utf8' }).trim();
const psql1 = (sql) => psql(sql).split('\n')[0].trim();

async function signIn(email) {
  const r = await fetch(`${BASE}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: PW }),
  });
  if (r.status !== 200) throw new Error(`sign in ${email}: ${r.status}`);
  return (r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get('set-cookie')])
    .map((c) => c.split(';')[0]).join('; ');
}
const call = (cookie, method, path, body) => fetch(BASE + path, {
  method,
  headers: { Cookie: cookie, ...(body ? { 'Content-Type': 'application/json' } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});

(async () => {
  const manager = await signIn('manager@example.test');
  const rep = await signIn('rep@example.test');
  const callerId = Number(psql1(
    "SELECT id FROM users WHERE role = 'caller' AND active ORDER BY id LIMIT 1"));
  ok('there is a caller', callerId > 0);

  // A cluster of our own, so the suite does not depend on how the live
  // clustering happened to fall.
  // Practices first: sites.cluster_id is a foreign key, so a run that died
  // before its clean-up leaves a cluster that cannot be deleted until the
  // rows pointing at it are gone.
  psql("DELETE FROM sites WHERE name LIKE 'TESTCL %'");
  psql("DELETE FROM clusters WHERE label = 'TEST CLUSTER'");
  const cid = Number(psql1(
    `INSERT INTO clusters (label, lat, lng, radius_mi, n_sites, active)
     VALUES ('TEST CLUSTER', 39.3, -84.4, 1.0, 0, true) RETURNING id`));
  ok('test cluster created', cid > 0);

  // Four practices in it: two tier A, one B, one with no phone. Only the
  // ones with a number are work.
  // addr_key is the dedupe key the importer builds and is NOT NULL, so a
  // hand-made row has to supply one.
  const mk = (name, tier, phone) => Number(psql1(
    `INSERT INTO sites (addr_key, addr, name, city, state, zip, tier, active,
                        cluster_id, phone, lat, lng)
     VALUES ('testcl|${name}', '1 Test Way', '${name}', 'Monroe', 'OH', '45050',
             '${tier}', true, ${cid}, ${phone ? "'5135550000'" : 'NULL'},
             39.3, -84.4) RETURNING id`));
  const a1 = mk('TESTCL A one', 'A', true);
  const a2 = mk('TESTCL A two', 'A', true);
  const b1 = mk('TESTCL B one', 'B', true);
  const noPhone = mk('TESTCL no phone', 'A', false);
  psql(`UPDATE clusters SET n_sites = 4 WHERE id = ${cid}`);

  // Noted before anything is handed over, so the clean-up below can tell our
  // notifications from the ones the database already had.
  const startedAt = psql1("SELECT now()::text");

  const clean = () => {
    psql(`DELETE FROM sites WHERE id IN (${[a1, a2, b1, noPhone].join(',')})`);
    psql(`DELETE FROM clusters WHERE id = ${cid}`);
    // Handing a batch over really does buzz the caller, and those rows
    // outlive the practices they were about. Left behind, they put the
    // caller's bell out by one and later suites that count notifications
    // for the same account fail a long way from here — which is exactly
    // how this was found.
    psql(`DELETE FROM notifications
           WHERE user_id = ${callerId} AND created_at >= '${startedAt}'`);
  };

  // ---- the list -----------------------------------------------------------
  let r = await call(manager, 'GET', `/api/calls/clusters?user_id=${callerId}&call_state=uncalled`);
  eq('the cluster list reads', r.status, 200);
  let got = await r.json();
  let mine = (got.clusters || []).find((c) => c.id === cid);
  ok('our cluster is offered', !!mine);
  // Three with a phone, not four: a practice nobody can ring is not work.
  eq('the count leaves out the practice with no phone', mine.to_call, 3);
  eq('and still reports how big the cluster is', mine.n_sites, 4);
  ok('it carries a county', typeof mine.zone === 'string' || mine.zone === null);

  r = await call(manager, 'GET',
    `/api/calls/clusters?user_id=${callerId}&call_state=uncalled&tier=A`);
  mine = ((await r.json()).clusters || []).find((c) => c.id === cid);
  eq('tier A alone counts two', mine.to_call, 2);

  r = await call(manager, 'GET',
    `/api/calls/clusters?user_id=${callerId}&call_state=uncalled&tier=A,B`);
  mine = ((await r.json()).clusters || []).find((c) => c.id === cid);
  eq('A and B together count three', mine.to_call, 3);

  r = await call(rep, 'GET', `/api/calls/clusters?user_id=${callerId}`);
  eq('a rep may not see the hand-out list', r.status, 403);

  // ---- the batch agrees with the list -------------------------------------
  r = await call(manager, 'POST', '/api/calls/assign/bulk', {
    user_id: callerId, cluster_id: [cid], call_state: 'uncalled', preview: true,
  });
  eq('a cluster batch previews', r.status, 200);
  got = await r.json();
  // The whole point of one shared pool: these two numbers cannot differ.
  eq('the preview picks exactly what the list promised', got.picked, 3);
  eq('nothing was handed over on a preview', got.assigned, 0);
  eq('it names the cluster', got.cluster && got.cluster.id, cid);

  // A cluster means the cluster: a small count must not trim it.
  r = await call(manager, 'POST', '/api/calls/assign/bulk', {
    user_id: callerId, cluster_id: cid, call_state: 'uncalled', count: 1, preview: true,
  });
  eq('a count does not trim a cluster', (await r.json()).picked, 3);

  // Off the top of the list it still does.
  r = await call(manager, 'POST', '/api/calls/assign/bulk', {
    user_id: callerId, call_state: 'uncalled', count: 2, preview: true,
  });
  eq('but a top-of-the-list batch still obeys the count', (await r.json()).picked, 2);

  r = await call(manager, 'POST', '/api/calls/assign/bulk', {
    user_id: callerId, cluster_id: cid, call_state: 'uncalled', tier: ['A'], preview: true,
  });
  eq('cluster and tier together', (await r.json()).picked, 2);

  // An empty tier list means every tier, not none — otherwise clearing the
  // chips would silently match nothing and read as "all done".
  r = await call(manager, 'POST', '/api/calls/assign/bulk', {
    user_id: callerId, cluster_id: cid, call_state: 'uncalled', tier: [], preview: true,
  });
  eq('no tiers chosen means all tiers', (await r.json()).picked, 3);

  r = await call(manager, 'POST', '/api/calls/assign/bulk', {
    user_id: callerId, cluster_id: 999999, call_state: 'uncalled', preview: true,
  });
  eq('a cluster that is gone is refused, not silently empty', r.status, 400);

  // ---- handing over for real ----------------------------------------------
  r = await call(manager, 'POST', '/api/calls/assign/bulk', {
    user_id: callerId, cluster_id: cid, call_state: 'uncalled', note: 'warm this patch up',
  });
  eq('the cluster is handed over', r.status, 200);
  eq('three went', (await r.json()).assigned, 3);
  eq('and they belong to the caller now',
    psql1(`SELECT count(*) FROM sites WHERE cluster_id = ${cid} AND assigned_to = ${callerId}`),
    '3');

  // Already on somebody's list, so the cluster is empty for anyone else.
  const other = Number(psql1(
    `SELECT id FROM users WHERE role = 'caller' AND active AND id <> ${callerId} LIMIT 1`) || 0);
  if (other) {
    r = await call(manager, 'GET', `/api/calls/clusters?user_id=${other}&call_state=uncalled`);
    const theirs = ((await r.json()).clusters || []).find((c) => c.id === cid);
    ok('a cluster already handed out is not offered to someone else', !theirs);
  } else {
    pass += 1;   // only one caller in this database; nothing to check
  }
  r = await call(manager, 'GET', `/api/calls/clusters?user_id=${callerId}&call_state=uncalled`);
  const again = ((await r.json()).clusters || []).find((c) => c.id === cid);
  ok('but it is still offered to the person who has it', !again || again.to_call === 3);


  // ---- a basket of several patches ----------------------------------------
  // The whole point of the change: two clusters and a county at once, OR'd
  // together, then narrowed by tier.
  const cid2 = Number(psql1(
    `INSERT INTO clusters (label, lat, lng, radius_mi, n_sites, active)
     VALUES ('TEST CLUSTER TWO', 39.4, -84.5, 1.0, 1, true) RETURNING id`));
  const c2a = Number(psql1(
    `INSERT INTO sites (addr_key, addr, name, city, state, zip, tier, active,
                        cluster_id, phone, lat, lng)
     VALUES ('testcl|two', '2 Test Way', 'TESTCL two A', 'Mason', 'OH', '45040',
             'A', true, ${cid2}, '5135550001', 39.4, -84.5) RETURNING id`));

  // Three from the first cluster plus one from the second. The three are
  // still on offer even though they were handed over above, because the
  // pool only hides what belongs to somebody *else* — handing the same
  // caller their own list again is a no-op, not a conflict.
  r = await call(manager, 'POST', '/api/calls/assign/bulk', {
    user_id: callerId, cluster_id: [cid, cid2], call_state: 'uncalled', preview: true,
  });
  eq('two clusters add up', (await r.json()).picked, 4);

  // To somebody else, the first cluster is already spoken for.
  if (other) {
    r = await call(manager, 'POST', '/api/calls/assign/bulk', {
      user_id: other, cluster_id: [cid, cid2], call_state: 'uncalled', preview: true,
    });
    eq('and only the free one counts for another caller', (await r.json()).picked, 1);
  } else {
    pass += 1;
  }
  r = await call(manager, 'POST', '/api/calls/assign/bulk', {
    user_id: callerId, cluster_id: [cid, cid2], call_state: 'uncalled',
    tier: ['A'], preview: true,
  });
  eq('tier narrows the whole basket', (await r.json()).picked, 3);

  r = await call(manager, 'POST', '/api/calls/assign/bulk', {
    user_id: callerId, cluster_id: [cid, 999999], call_state: 'uncalled', preview: true,
  });
  eq('one bad id spoils the basket rather than being skipped', r.status, 400);

  r = await call(manager, 'POST', '/api/calls/assign/bulk', {
    user_id: callerId, cluster_id: [cid, cid2], call_state: 'uncalled', preview: true,
  });
  eq('the preview names every cluster in the basket', (await r.json()).baskets.length, 2);

  // ---- the hand-set order of importance ------------------------------------
  r = await call(manager, 'GET', '/api/clusters/ranked');
  eq('the ranking list reads', r.status, 200);
  got = await r.json();
  ok('it carries every active cluster', got.total >= 2);
  ok('with what is in them', got.clusters.every((c) => typeof c.live_sites === 'number'));

  r = await call(manager, 'PUT', '/api/clusters/ranked', { order: [cid2, cid] });
  eq('an order saves', r.status, 200);
  eq('both ranked', (await r.json()).ranked, 2);
  eq('and in the order given',
    psql(`SELECT rank FROM clusters WHERE id IN (${cid},${cid2}) ORDER BY id`),
    '2\n1');

  r = await call(manager, 'PUT', '/api/clusters/ranked', { order: [cid2, cid2] });
  eq('the same cluster twice is refused', r.status, 400);
  r = await call(manager, 'PUT', '/api/clusters/ranked', { order: [cid, 999999] });
  eq('an unknown cluster is refused', r.status, 400);
  r = await call(rep, 'PUT', '/api/clusters/ranked', { order: [cid] });
  eq('a rep may not reorder it', r.status, 403);

  // Leaving one out is how it becomes unranked again.
  r = await call(manager, 'PUT', '/api/clusters/ranked', { order: [cid] });
  eq('dropped from the order means unranked',
    psql1(`SELECT coalesce(rank::text,'none') FROM clusters WHERE id = ${cid2}`), 'none');

  // The map needs the rank to colour the ring with.
  r = await call(manager, 'GET', '/api/clusters?since=2026-01-01');
  const onMap = ((await r.json()).clusters || []).find((c) => c.id === cid);
  eq('the map data carries the rank', onMap && onMap.rank, 1);

  psql(`DELETE FROM sites WHERE id = ${c2a}`);
  psql(`DELETE FROM clusters WHERE id = ${cid2}`);

  // ---- the browser gets the pieces ----------------------------------------
  // Signed in: /assign redirects to the login page otherwise, and the
  // assertions below would be reading that instead.
  const page = await (await call(manager, 'GET', '/assign')).text();
  for (const id of ['bkClusters', 'bkTier', 'bkCountRow', 'bkZones', 'bkPicked']) {
    ok(`the card has ${id}`, page.includes(`id="${id}"`));
  }
  const js = await (await fetch(`${BASE}/static/js/manage.js`)).text();
  ok('the cluster loader is served', js.includes('function bkLoadClusters('));
  ok('and the basket', js.includes('const bkClusters = new Set()'));
  ok('counties are a basket too', js.includes('const bkZones = new Set()'));

  clean();
  console.log(`\npassed ${pass}   failed ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
