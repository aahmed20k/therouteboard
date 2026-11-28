// What a cluster says when you open it on the map.
//
// Before this, a circle gave you a count and a dropdown: "7 practices" and
// "give this cluster to". That is enough to hand the work out and not enough
// to decide whether you want to — which seven, who has them already, and
// which of them is overdue.
//
// So the popup lists its members and says who they belong to. Both come out
// of the site list the map has already loaded, so opening a circle costs
// nothing and works with no signal, which is the state a phone is in when
// somebody is standing in a car park looking at it.
//
// The two interesting pieces are pure, so they are run here rather than
// grepped for: who owns a cluster when the members disagree, and the order
// the list comes out in.
//
//   node test/cluster-popup.js

const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
const ok = (m, extra = '') => { console.log(`ok    ${m.padEnd(58)} ${extra}`); pass++; };
const bad = (m, extra = '') => { console.log(`FAIL  ${m.padEnd(58)} ${extra}`); fail++; };
const yes = (m, cond, extra = '') => (cond ? ok(m, extra) : bad(m, extra));
const is = (m, got, want) => yes(m, got === want, got === want ? '' : `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);

const root = path.join(__dirname, '..');
// The map moved out of manage.js into its own file, loaded by map.html alone.
// Everything this suite reads — the three helpers and their call sites — is
// map code, so it all came along; nothing here reads manage.js any more.
const js = fs.readFileSync(path.join(root, 'public', 'js', 'manage-map.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public', 'css', 'app.css'), 'utf8');
const srv = fs.readFileSync(path.join(root, 'src', 'routes', 'manager.js'), 'utf8');

// ---- lift the pure helpers out of the browser file ------------------------
//
// manage-map.js is a script, not a module, so the three functions under test are
// cut out by name and evaluated with the one helper they lean on. Brittle to
// a rename and loud about it, which beats asserting on a regex that a feature
// "looks present" while the logic behind it is wrong.
function lift(name) {
  const at = js.indexOf(`function ${name}(`);
  if (at < 0) throw new Error(`${name} is gone from manage-map.js`);
  const end = js.indexOf('\n}\n', at);
  return js.slice(at, end + 2);
}

let clusterOwners, lastSeen, clusterList;
try {
  // eslint-disable-next-line no-new-func
  ({ clusterOwners, lastSeen, clusterList } = new Function(`
    const esc = (s) => String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    // The account's words, as common.js would provide them.
    const T = { office: 'office', offices: 'offices', Office: 'Office', Offices: 'Offices',
      contact: 'contact', contacts: 'contacts', a_office: 'an office' };
    const countOf = (n, k) => \`\${n} \${Number(n) === 1 ? T[k] : T[k + 's']}\`;
    ${lift('clusterOwners')}
    ${lift('lastSeen')}
    ${lift('clusterList')}
    return { clusterOwners, lastSeen, clusterList };
  `)());
  ok('the helpers lift out of manage-map.js');
} catch (e) {
  bad('the helpers lift out of manage-map.js', e.message);
}

if (clusterOwners) {
  // ---- who a cluster belongs to ------------------------------------------
  //
  // Nobody is assigned a cluster. People are assigned practices, one at a
  // time, and a cluster is a shape drawn round some of them — so the answer
  // has to be read off the members, and when they disagree saying so is the
  // point. A split cluster is usually a mistake: the whole reason to group
  // them is that one person drives them together.
  is('one owner reads as one owner',
    clusterOwners([{ assigned_name: 'Dana' }, { assigned_name: 'Dana' }]),
    'All assigned to Dana');

  is('nobody assigned says so plainly',
    clusterOwners([{}, { assigned_name: null }]),
    'Nobody is assigned to these yet');

  is('a split cluster names both, biggest share first',
    clusterOwners([
      { assigned_name: 'Rae' }, { assigned_name: 'Dana' }, { assigned_name: 'Dana' },
    ]),
    'Assigned to Dana (2), Rae (1)');

  is('and counts the ones belonging to nobody',
    clusterOwners([{ assigned_name: 'Dana' }, {}, {}]),
    'Assigned to Dana (1), 2 to nobody');

  yes('a name with markup in it is escaped',
    clusterOwners([{ assigned_name: '<img src=x>' }]).includes('&lt;img'));

  // Ties break on the name so the same cluster reads the same way twice.
  is('an even split is ordered by name, not by chance',
    clusterOwners([{ assigned_name: 'Rae' }, { assigned_name: 'Dana' }]),
    'Assigned to Dana (1), Rae (1)');
}

if (lastSeen) {
  // ---- how long since anybody was in the door ----------------------------
  const day = 86400000;
  is('never visited', lastSeen({}), 'never visited');
  is('today', lastSeen({ last_visit_at: new Date().toISOString() }), 'today');
  is('yesterday',
    lastSeen({ last_visit_at: new Date(Date.now() - day * 1.2).toISOString() }),
    'yesterday');
  is('and days after that',
    lastSeen({ last_visit_at: new Date(Date.now() - day * 41).toISOString() }),
    '41d ago');
}

if (clusterList) {
  // ---- the order it comes out in -----------------------------------------
  //
  // Overdue first, because the list is read in a car. The reason to open a
  // cluster is to decide where to go next, and a practice that is due is
  // worth more at the top than alphabetical order is anywhere.
  const html = clusterList([
    { id: 1, name: 'Avon Family', city: 'Mason' },
    { id: 2, name: 'Zed Clinic', city: 'Mason', overdue: true },
    { id: 3, name: 'Sample Beech Medical', city: 'Lebanon' },
  ]);
  const order = [...html.matchAll(/class="clu-name">([^<]+)</g)].map((m) => m[1]);
  is('overdue comes first', order[0], 'Zed Clinic');
  yes('then the rest alphabetically',
    order[1] === 'Avon Family' && order[2] === 'Sample Beech Medical', order.join(' | '));
  yes('the overdue one is marked, not just coloured', /<li class="due">/.test(html));
  yes('an empty cluster says so rather than drawing nothing',
    /No offices in this group/.test(clusterList([])));
}

// ---- the parts that are not pure ------------------------------------------
yes('the popup lists the members and says who has them',
  /clusterOwners\(mine\)/.test(js) && /clusterList\(mine\)/.test(js));

// No request. A circle opening on a phone with one bar of signal should not
// wait on anything, so the members come out of the list the map already has.
yes('members come from the loaded sites, not a new request',
  /const mine = MAP_SITES\.filter\(/.test(js));

// The dropdown has to survive a long list, which is what the cap is for.
yes('a long list scrolls inside the popup',
  /maxHeight:\s*\d+/.test(js) && /\.clu-list\{[^}]*overflow-y:auto/.test(css));

// An owner cannot read the user list, so the name has to travel with the
// practice rather than being looked up against a roster they are refused.
yes('the assignee name comes down with the site',
  /owner\.name AS assigned_name/.test(srv)
  && /LEFT JOIN users owner ON owner\.id = s\.assigned_to/.test(srv)
  && /assigned_name: r\.assigned_name/.test(srv));

console.log(`\npassed ${pass}   failed ${fail}`);
process.exit(fail ? 1 : 0);
