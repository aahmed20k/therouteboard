// Somewhere to go when the screen does something you did not expect.
//
// For reps, callers and whoever is logging referrals. A manager and an owner
// have the Health tab under Manage, which is this and a great deal more.
//
// Two jobs, in this order. Get somebody unstuck without a phone call — a
// reload fixes most of it — and when that fails, make the phone call short by
// handing over the things that are otherwise impossible to get out of
// somebody standing in a parking lot: which account, which version, and the
// reference of whatever actually broke.

// Who to ring, because somebody has to be the end of the line. Set under
// Manage, and delivered with the page itself (window.RB_ACCOUNT) rather than
// fetched afterwards: the point of this card is that it still works on the
// day the rest of the app's requests are failing.
const OWNER = Object.assign({ name: '', role: '', tel: '' },
  (window.RB_ACCOUNT || {}).support || {});
if (!OWNER.name) OWNER.name = 'your manager';

// Written the way it would be said out loud, not as a list of symptoms. A
// person on this page is already unsettled; a wall of fault codes does not
// help. Each one is a thing people will think is broken and is not.
const NOT_FAULTS = [
  [`${T.A_office} you expected is not on your route`,
    `The app leaves out ${T.offices} that told us they only see reps by appointment, and ones `
    + `where the ${T.contact} is in on other days. Your manager can see the full list of what `
    + 'was held back and why.'],
  ['You cannot rebuild a day your manager set up',
    'That is deliberate. Skip a stop if you need to, but the route itself is theirs to change '
    + '— otherwise a morning of planning disappears with one tap.'],
  ['The map is blank but everything else works',
    'The map tiles come from somewhere else on the internet, so a weak signal loses the map '
    + 'while the addresses and the route still work. Driving directions still open.'],
  ['"Approx. location" on a stop',
    'We have the address but not an exact pin, so the app cannot tell on its own that you have '
    + 'arrived. Tap "I’m here" yourself and it will remember the spot for next time.'],
  ['The app asks for your location every morning',
    'Some phones reset that overnight. Allow it once and the arrival times record themselves; '
    + 'refuse it and you can still log everything by hand.'],
  ['Arrival did not log, or the trail has gaps in it',
    'Phones stop sharing location the moment the screen locks or you switch apps — that is the '
    + 'phone, not the app, and nothing can turn it off. Keep the route screen open while you '
    + 'drive and arrival looks after itself. If you locked the phone or took a call on the way, '
    + 'tap "I’m here" when you pull in and the stop records normally.'],
  ['A notification arrived for something you did yourself',
    'It should not — the app never tells you about your own actions. If it did, that is worth '
    + 'mentioning when you ring.'],
];

function ownerCard() {
  setHTML(document.getElementById('owner'), `
    <div class="row-between" style="align-items:flex-start;gap:12px;flex-wrap:wrap">
      <div>
        <div class="eyebrow">If something has gone wrong</div>
        <h3 style="margin:4px 0 2px;font-size:19px">${esc(OWNER.name)}</h3>
        <p class="sub" style="margin:0">${esc(OWNER.role)}</p>
      </div>
      <div style="text-align:right">
        <!-- A tel: link does not reliably work everywhere the app runs, so the
             number is readable and selectable text first and a link second. -->
        <a class="btn blue" href="tel:${esc(OWNER.tel.replace(/[^0-9]/g, ''))}"
           style="text-decoration:none">Call ${esc(OWNER.tel)}</a>
        <p class="footnote" style="margin:6px 0 0">${esc(OWNER.tel)}</p>
      </div>
    </div>`);
}

function notFaults() {
  setHTML(document.getElementById('notfaults'), NOT_FAULTS.map(([q, a]) => `
    <div class="qrow">
      <span class="nm"><strong>${esc(q)}</strong><span class="where">${esc(a)}</span></span>
    </div>`).join(''));
}

// Everything worth saying down a phone, and nothing that is not. No account
// email and no session details: this card gets screenshotted and sent over
// whatever messaging app is to hand.
function detailLines() {
  const build = (document.querySelector('meta[name="build"]') || {}).content || 'unknown';
  const refs = (typeof recentRefs === 'function' ? recentRefs() : []);
  const ua = navigator.userAgent;
  const device = /iPhone|iPad|iPod/.test(ua) ? 'iPhone or iPad'
    : /Android/.test(ua) ? 'Android'
      : /Macintosh/.test(ua) ? 'Mac'
        : /Windows/.test(ua) ? 'Windows' : 'Computer';
  const browser = /EdgA?\//.test(ua) ? 'Edge'
    : /OPR\//.test(ua) ? 'Opera'
      : /Firefox\//.test(ua) ? 'Firefox'
        : /CriOS|Chrome\//.test(ua) ? 'Chrome'
          : /Safari\//.test(ua) ? 'Safari' : 'a browser';

  return [
    ['Who', ME && ME.user ? `${ME.user.name} (${ME.user.role})` : 'not signed in'],
    ['When', new Date().toLocaleString()],
    ['On', `${device}, ${browser}`],
    ['App version', build],
    ['Screen', screenLine()],
    ['Last error codes', refs.length ? refs.join(', ') : 'none this session'],
  ];
}

// Where the bottom bar actually is, and what the phone says the screen is.
//
// Worth a line of its own because a photograph of a screen cannot answer it.
// A bar that looks like it is floating is either sitting at the bottom of a
// window the phone is drawing too short, or sitting short of the bottom of a
// full-height window — opposite causes, identical photographs, and only one
// of them is anything this app can do something about.
//
// It reads: the window, how tall the phone says the screen is, the bar's own
// height, how far its bottom edge is from the bottom of the window, the home
// indicator inset the phone is reporting, and the text size. Nothing about
// who is signed in: this card gets screenshotted and sent over whatever
// messaging app is to hand.
function screenLine() {
  const bar = document.querySelector('.tabbar');
  const vv = window.visualViewport;
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;bottom:0;height:env(safe-area-inset-bottom);'
    + 'width:0;visibility:hidden';
  document.body.appendChild(probe);
  const inset = Math.round(probe.getBoundingClientRect().height);
  probe.remove();

  const bits = [
    `window ${window.innerWidth}x${window.innerHeight}`,
    `screen ${(window.screen || {}).width || '?'}x${(window.screen || {}).height || '?'}`,
    vv ? `visual ${Math.round(vv.width)}x${Math.round(vv.height)}` : null,
    `dpr ${window.devicePixelRatio || 1}`,
    `inset ${inset}`,
    `text ${document.documentElement.dataset.text || 'normal'}`,
  ];
  if (bar) {
    const r = bar.getBoundingClientRect();
    // The number that settles it. 0 means the bar is where it should be.
    bits.push(`bar ${Math.round(r.height)}h, ${Math.round(window.innerHeight - r.bottom)} short`);
  } else {
    bits.push('bar not on this screen');
  }
  // Standalone means it was opened from a home-screen icon, which is the one
  // place iOS decides the window size for itself.
  if (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) {
    bits.push('home-screen app');
  } else if (window.navigator.standalone) {
    bits.push('home-screen app');
  } else {
    bits.push('in a browser tab');
  }
  return bits.join(' · ');
}

function renderDetails() {
  const lines = detailLines();
  setHTML(document.getElementById('details'), `
    <div class="alist">${lines.map(([k, v]) => `
      <div class="qrow">
        <span class="nm"><strong>${esc(k)}</strong></span>
        <span class="tel" style="font-family:var(--mono);font-size:13px">${esc(v)}</span>
      </div>`).join('')}</div>
    ${lines[5][1] === 'none this session'
    ? '<p class="footnote">No error code means nothing has failed outright since you opened '
      + 'the app. Describe what you were doing instead — that is just as useful.</p>'
    : '<p class="footnote">An error code leads straight to what actually went wrong. '
      + 'It is the single most useful thing to read out.</p>'}`);
}

function copyDetails() {
  const text = detailLines().map(([k, v]) => `${k}: ${v}`).join('\n');
  const btn = document.getElementById('btnCopy');
  // The clipboard is refused in a few places, and a button that silently does
  // nothing is worse than one that admits it. Fall back to selecting the text
  // so it can be copied by hand.
  const fallback = () => {
    const box = document.createElement('textarea');
    box.value = text;
    box.setAttribute('readonly', '');
    box.style.cssText = 'position:fixed;left:0;top:0;width:100%;height:120px;z-index:9999';
    document.body.appendChild(box);
    box.select();
    setText(btn, 'Copy it by hand from the box');
    setTimeout(() => { box.remove(); setText(btn, 'Copy these details'); }, 8000);
  };
  if (!navigator.clipboard || !navigator.clipboard.writeText) return fallback();
  return navigator.clipboard.writeText(text).then(() => {
    setText(btn, 'Copied');
    setTimeout(() => { setText(btn, 'Copy these details'); }, 2500);
  }).catch(fallback);
}

// Is it the app, the phone, or the signal? This separates the three, which is
// the question somebody on the phone cannot otherwise answer.
async function reachTest() {
  const btn = document.getElementById('btnTest');
  const msg = document.getElementById('testMsg');
  btn.disabled = true;
  setText(msg, 'Checking…');
  const started = Date.now();
  try {
    const r = await fetch('/healthz', { cache: 'no-store' });
    const ms = Date.now() - started;
    const body = await r.json().catch(() => ({}));
    if (r.ok && body.ok) {
      setHTML(msg, `<span class="chip done">reached it in ${ms} ms</span> The app and the
        server are talking to each other. Whatever went wrong is worth describing when you ring.`);
    } else {
      setHTML(msg, `<span class="chip over">the server answered badly</span> It is up but
        something behind it is not. Ring ${esc(OWNER.name)} and say the server check failed.`);
    }
  } catch (e) {
    setHTML(msg, `<span class="chip over">could not reach it</span> That is almost always
      the signal on this device rather than the app. Move somewhere with better reception and
      try again; if it still fails on wifi, ring ${esc(OWNER.name)}.`);
  }
  btn.disabled = false;
}

(async function init() {
  if (!await boot()) return;
  ownerCard();
  notFaults();
  renderDetails();
  document.getElementById('btnReload').onclick = () => {
    location.href = location.pathname + '?r=' + Date.now();
  };
  document.getElementById('btnCopy').onclick = copyDetails;
  document.getElementById('btnTest').onclick = reachTest;
}()).catch((e) => toast(e.message));
