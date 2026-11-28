// Messages: a thread per practice, and one room for everything else.
//
// Built for a phone first, because that is where it will be read — standing
// outside an office, one hand, in the sun. So: one pane at a time, a back
// arrow rather than a sidebar, a composer pinned to the bottom above the
// keyboard, and no scrolling to find who said what.
//
// It polls rather than holding a socket open. Five people and a few hundred
// messages do not need a socket, and a socket on a phone that keeps sleeping
// is a reconnect loop rather than a feature. Ten seconds while a thread is
// open and the tab is visible; nothing at all when it is not.

let LIST = [];
let OPEN = null;          // the conversation on screen
let MSGS = [];
let PEOPLE = [];          // who is in the conversation on screen
let POLL = null;
let SENDING = false;

const $ = (id) => document.getElementById(id);
const atBottom = (el) => el.scrollHeight - el.scrollTop - el.clientHeight < 60;

// ------------------------------------------------------------- the list ---

const threadName = (c) => (c.kind === 'site' ? tidyName(c.site_name)
  : c.kind === 'dm' ? (c.with_name || 'Someone')
    : c.title);

// Two letters in a circle. A person gets their initials, a practice gets the
// start of its name, the everyone-room gets the word. It is there so the eye
// can tell one row from the next down a list without reading any of them.
// The first two words, not the first two letters: half the practices around
// here start "UC ·" or "Cincinnati ·", and a column of identical circles is
// no better than no circles at all.
function avatarOf(c) {
  // Only the team room is everybody's, and only it gets the word. A group
  // thread is a handful of named people and takes its initials like anything
  // else — badging it ALL would say the opposite of what it is.
  if (c.kind === 'room' && c.everyone) return 'ALL';
  const parts = threadName(c).trim().split(/\s+/).filter((w) => /[a-z0-9]/i.test(w));
  if (!parts.length) return '··';
  const two = parts.length > 1 ? parts[0][0] + parts[1][0] : parts[0].slice(0, 2);
  return two.toUpperCase();
}

function threadRow(c) {
  const name = threadName(c);
  // Who wrote it, except in a two-person thread where the row is already
  // their name — there, only your own lines need saying whose they are.
  const mine = c.last_by && ME && ME.user && c.last_by === ME.user.name;
  const by = !c.last_by ? ''
    : c.kind === 'dm' ? (mine ? 'You: ' : '')
      : `${esc(c.last_by.split(' ')[0])}: `;
  const sub = c.last_body
    ? `${by}${esc(c.last_body)}`
    : c.kind === 'site' ? esc(c.city || 'Nothing said yet')
      : c.kind === 'dm' ? esc(c.with_role || '') : 'Nothing said yet';
  // A dot rather than a count when the thread was put back to unread by
  // hand: "I am coming back to this" is not the same statement as "three
  // things were said while you were out", and a number would claim the
  // second.
  const badge = c.kept_unread
    ? '<span class="chip unread dot" title="Kept unread">●</span>'
    : c.unread ? `<span class="chip unread">${c.unread}</span>` : '';
  return `<div class="qrow thread${c.unread ? ' hasnew' : ''}" data-open="${c.id}" role="button" tabindex="0">
    <span class="tav k-${c.kind}">${esc(avatarOf(c))}</span>
    <span class="nm"><strong>${esc(name)}</strong><span class="where">${sub}</span></span>
    <span class="tel">
      <span class="tt">${c.last_message_at ? fmtWhen(c.last_message_at) : ''}</span>
      ${badge}
      ${c.unread ? '' : `<button class="keepunread" data-unread="${c.id}"
        title="Keep this unread" aria-label="Mark ${esc(name)} unread">Unread</button>`}
    </span></div>`;
}

// One list, newest first. It was split into Everyone / People / Practices,
// which is three headings over what is usually four rows — the grouping cost
// more reading than it saved. Whoever wrote last is at the top, which is the
// order you actually look in.
function renderList() {
  const unread = LIST.reduce((a, c) => a + (c.unread || 0), 0);
  const rows = [...LIST].sort((a, b) => {
    const t = (c) => (c.last_message_at ? Date.parse(c.last_message_at) : 0);
    return t(b) - t(a) || threadName(a).localeCompare(threadName(b));
  });
  const sub = $('listSub');
  setText(sub, unread ? `${unread} unread`
    : rows.length > 1 ? ''
      : 'Nothing yet — tap New message to start one.');
  sub.hidden = !sub.textContent;
  setHTML($('threads'), rows.map(threadRow).join(''));
}

// Put a thread back to unread, from the list, without opening it — opening
// it is exactly what would undo it.
async function keepUnread(id) {
  await api.post(`/api/chat/${id}/unread`, {});
  await loadList();
  await refreshChatBadge().catch(() => {});
  toast('Kept unread');
}

async function loadList() {
  const r = await api.get('/api/chat');
  LIST = r.conversations || [];
  renderList();
  return r;
}

// ----------------------------------------------------------- one thread ---

// A day heading, then one line per message. Consecutive messages from the
// same person inside a few minutes lose the name: it is a conversation, not
// a log file.
function renderMsgs(keepScroll) {
  const box = $('msgs');
  const stick = keepScroll ? false : atBottom(box);
  const before = box.scrollHeight - box.scrollTop;
  let day = '';
  let lastBy = null;
  let lastAt = 0;

  setHTML(box, MSGS.map((m) => {
    const d = new Date(m.created_at);
    const key = d.toDateString();
    let head = '';
    if (key !== day) {
      day = key;
      head = `<div class="daymark"><span>${esc(fmtDayLabel(d))}</span></div>`;
      lastBy = null;
    }
    const mine = ME && ME.user && Number(m.user_id) === Number(ME.user.id);
    const run = lastBy === m.user_id && (d - lastAt) < 5 * 60 * 1000;
    lastBy = m.user_id; lastAt = d;

    if (m.deleted_at) {
      return `${head}<div class="msg gone${mine ? ' mine' : ''}">
        <span class="bubble">Message taken back</span></div>`;
    }
    return `${head}<div class="msg${mine ? ' mine' : ''}${run ? ' run' : ''}" data-msg="${m.id}">
      ${run ? '' : `<span class="who">${esc(m.author || 'Someone')}${
        m.author_role ? `<span class="eyebrow"> · ${esc(m.author_role)}</span>` : ''}</span>`}
      <span class="bubble">${linkify(m.body || '')}</span>
      <span class="when">${esc(fmtClock(d))}${
        mine ? ' <button class="link unsend" data-unsend="' + m.id + '">take back</button>' : ''}</span>
    </div>`;
  }).join(''));

  if (stick) box.scrollTop = box.scrollHeight;
  else if (keepScroll) box.scrollTop = box.scrollHeight - before;
}

// @names stand out, and nothing else is turned into markup: a message is text.
function linkify(s) {
  return esc(s).replace(/@([a-z0-9_.-]{2,40})/gi, '<b class="at">@$1</b>')
    .replace(/\n/g, '<br>');
}

async function openThread(id, { push = true } = {}) {
  const r = await api.get('/api/chat/' + id);
  OPEN = r.conversation;
  MSGS = r.messages || [];
  const name = threadName(OPEN);
  setText($('tTitle'), name);
  // One line. It wrapped to three on a phone and pushed the back arrow out of
  // line with everything else.
  PEOPLE = r.people || [];
  // Who this conversation involves, rather than "all staff" — which was true
  // of who could read it and told you nothing about who was in it.
  const names = PEOPLE.map((u) => tidyName(u.name).split(' ')[0]);
  setText($('tSub'), OPEN.kind === 'dm'
    ? [OPEN.with_role, 'just you two'].filter(Boolean).join(' · ')
    : [OPEN.kind === 'site' ? OPEN.city : null,
      names.length ? names.join(', ') : 'nobody added yet',
    ].filter(Boolean).join(' · '));
  const open = $('tOpen');
  open.hidden = OPEN.kind !== 'site';
  // Opens the practice here, over the conversation.
  //
  // This has been through three versions. It linked to ?q=<name>, a search,
  // so the Sites tab came up filtered with nothing open and the reader had to
  // find the practice they had just clicked on. Then ?open=<id>, which opened
  // the right one but still threw the conversation away — and the reason you
  // tap it is usually to check something said in the conversation, so being
  // taken away from it is the one thing you did not want.
  //
  // Now the same sheet opens in place, fully editable, and closing it puts
  // you back in the thread with your place kept. The sheet is in
  // site-sheet.js, which this page loads; it tells us when something is
  // corrected and the thread header re-reads itself.
  //
  // Older threads with no site id on them still have to fall back to the
  // search, because there is nothing to open.
  if (OPEN.kind === 'site') {
    open.onclick = OPEN.site_id
      ? () => openSite(OPEN.site_id).catch((e) => toast(e.message))
      : () => { location.href = `/sites?q=${encodeURIComponent(OPEN.site_name || '')}`; };
  }
  const pbtn = $('tPeople');
  pbtn.hidden = OPEN.kind === 'dm';
  setText(pbtn, PEOPLE.length ? `People · ${PEOPLE.length}` : 'Add people');

  showPane('thread');
  renderMsgs();
  await api.post('/api/chat/' + id + '/read', {});
  const row = LIST.find((c) => c.id === id);
  if (row) { row.unread = 0; renderList(); }
  if (push) history.replaceState(null, '', '/chat?c=' + id);
  startPoll();
  $('box').focus();
}

// Who is in this conversation, and a way to change it.
//
// Being in it is not permission to read it — everybody can read everything,
// which is what makes a practice thread worth keeping. It is who gets told
// when something is said. Until now the only way to bring somebody in was to
// know that typing "@nora" did it.
async function openPeople() {
  if (!OPEN || OPEN.kind === 'dm') return;
  const team = await api.get('/api/chat/people').catch(() => []);
  const inIt = new Set(PEOPLE.map((u) => u.id));
  const where = threadName(OPEN);
  openSheet(`<div class="eyebrow">${esc(where)}</div>
    <h3>Who is in this conversation</h3>
    <p class="sub">Everyone can read it either way. These are the people who get
    told when something is said here.</p>
    <div class="alist">${team.map((u) => {
    const here = inIt.has(u.id);
    const spoke = (PEOPLE.find((p) => p.id === u.id) || {}).spoke;
    return `<div class="arow">
      <span class="nm"><strong>${esc(tidyName(u.name))}</strong>
        <small>${esc(u.role)}${spoke ? ' · has said something here' : ''}</small></span>
      <button class="btn ${here ? 'ghost' : 'blue'} sm"
        data-person-toggle="${u.id}" data-in="${here}"
        ${spoke && here ? 'disabled title="They have spoken in this thread, so they stay in it"' : ''}
        >${here ? 'In' : 'Add'}</button></div>`;
  }).join('')}</div>
    <div class="sheet-actions"><button class="btn blue" id="pplDone">Done</button></div>`);
  document.getElementById('pplDone').onclick = closeSheet;
}

async function togglePerson(btn) {
  const id = Number(btn.dataset.personToggle);
  const inIt = btn.dataset.in === 'true';
  btn.disabled = true;
  try {
    const r = inIt
      ? await api.del(`/api/chat/${OPEN.id}/people/${id}`)
      : await api.post(`/api/chat/${OPEN.id}/people`, { user_ids: [id] });
    PEOPLE = r.people || [];
    const here = PEOPLE.some((u) => u.id === id);
    btn.dataset.in = String(here);
    setText(btn, here ? 'In' : 'Add');
    btn.className = `btn ${here ? 'ghost' : 'blue'} sm`;
    const pbtn = $('tPeople');
    if (pbtn) setText(pbtn, PEOPLE.length ? `People · ${PEOPLE.length}` : 'Add people');
  } catch (e) { toast(e.message); }
  btn.disabled = false;
}

// Only the new ones, so a thread somebody is reading does not jump.
async function refreshThread() {
  if (!OPEN || document.hidden) return;
  const r = await api.get('/api/chat/' + OPEN.id);
  const incoming = r.messages || [];
  const changed = incoming.length !== MSGS.length
    || (incoming.length && MSGS.length
        && incoming[incoming.length - 1].id !== MSGS[MSGS.length - 1].id);
  if (!changed) return;
  MSGS = incoming;
  renderMsgs();
  await api.post('/api/chat/' + OPEN.id + '/read', {});
  loadList().catch(() => {});
}

// A thread somebody is reading is the one place in the app where half a
// minute is too long to wait, so this keeps a faster beat of its own on top
// of the shared one — but only while a thread is actually open and the tab is
// in front of somebody.
function startPoll() {
  stopPoll();
  POLL = setInterval(() => refreshThread().catch(() => {}), 8000);
}
function stopPoll() { if (POLL) { clearInterval(POLL); POLL = null; } }

function showPane(which) {
  const phone = window.matchMedia('(max-width: 760px)').matches;
  if (phone) {
    $('paneList').hidden = which === 'thread';
    $('paneThread').hidden = which !== 'thread';
  } else {
    $('paneList').hidden = false;
    $('paneThread').hidden = which !== 'thread';
  }
  sizeThread();
}

// The thread fills whatever is left below it. This used to be a number typed
// into the stylesheet — right for one header on one phone, and wrong the
// moment either changed. Measuring where the pane actually starts is right on
// all of them, notch included.
function sizeThread() {
  const t = $('paneThread');
  if (!t || t.hidden) return;
  const top = t.getBoundingClientRect().top;
  t.style.height = `${Math.max(300, Math.round(window.innerHeight - top - 8))}px`;
}
window.addEventListener('resize', sizeThread);
window.addEventListener('orientationchange', sizeThread);

// -------------------------------------------------------------- sending ---

async function sendIt() {
  const box = $('box');
  const body = box.value.trim();
  if (!body || !OPEN || SENDING) return;
  SENDING = true;
  const was = box.value;
  box.value = '';
  sizeBox();
  try {
    const m = await api.post('/api/chat/' + OPEN.id, { body });
    MSGS.push(m);
    renderMsgs();
    loadList().catch(() => {});
  } catch (e) {
    box.value = was;              // never lose what somebody typed
    sizeBox();
    toast(e.message);
  } finally {
    SENDING = false;
  }
}

// The box grows with the message and stops at about six lines, so a long one
// is writable without the composer eating the thread.
function sizeBox() {
  const b = $('box');
  b.style.height = 'auto';
  b.style.height = Math.min(b.scrollHeight, 132) + 'px';
}

// ------------------------------------------------------- picking a site ---

async function pickSite() {
  // People first and already listed: there are five of them and nobody should
  // have to type a name to reach somebody they work with every day. The
  // practices need a search — there are a few hundred.
  const team = await api.get('/api/chat/people').catch(() => []);
  openSheet(`<div class="eyebrow">New message</div>
    <h3>Who, or which ${T.office}?</h3>
    ${team.length ? `<div class="eyebrow listlabel" style="padding-top:0">The team</div>
      <div class="alist">${team.map((u) => `<button class="qrow" data-person="${u.id}">
        <span class="nm"><strong>${esc(u.name)}</strong>
          <span class="where">${esc(u.role)}</span></span>
      </button>`).join('')}</div>` : ''}
    <div class="eyebrow listlabel">A group</div>
    <div class="alist"><button class="qrow" data-group="1">
      <span class="nm"><strong>Start a group conversation</strong>
        <span class="where">Pick who is in it — nobody else can see it</span></span>
    </button></div>
    <div class="eyebrow listlabel">${T.A_office}</div>
    <label class="f"><span class="eyebrow">Search</span>
      <input id="pq" placeholder="Start typing a name or city" autocomplete="off"></label>
    <div class="alist" id="presults"></div>
    <div class="sheet-actions"><button class="btn ghost" id="pCancel">Cancel</button></div>`);
  $('pCancel').onclick = closeSheet;
  const input = $('pq');
  input.focus();
  let t = null;
  const run = async () => {
    const q = input.value.trim();
    if (q.length < 2) { setHTML($('presults'), ''); return; }
    const r = await api.get('/api/sites?q=' + encodeURIComponent(q) + '&limit=12');
    const rows = (r.sites || r.items || []);
    setHTML($('presults'), rows.length
      ? rows.map((s) => `<button class="qrow" data-site="${s.id}">
          <span class="nm"><strong>${esc(s.name)}</strong>
            <span class="where">${esc(s.city || '')}${s.zone ? ' · ' + esc(s.zone) : ''}</span></span>
        </button>`).join('')
      : '<div class="empty">Nothing matches that.</div>');
  };
  input.oninput = () => { clearTimeout(t); t = setTimeout(() => run().catch(() => {}), 200); };
}

// ------------------------------------------------------- a group thread ---
//
// The thing the membership table was always for. A practice thread belongs to
// the practice and everyone can read it; a direct message is the two people
// in it. Between those sat nothing — no way to put four people in a room and
// leave the fifth out of it, which is what "add people to a conversation"
// implied all along and did not do.
async function pickGroup() {
  const team = await api.get('/api/chat/people').catch(() => []);
  if (!team.length) { toast('There is nobody else to put in a group yet.'); return; }
  openSheet(`<div class="eyebrow">New group conversation</div>
    <h3>Who is in it?</h3>
    <p class="sub">Only the people you pick can see it — it will not show up in
      anybody else's list.</p>
    <label class="f"><span class="eyebrow">Call it</span>
      <input id="gName" maxlength="80" placeholder="Dayton push"></label>
    <div class="eyebrow listlabel">The team</div>
    <div class="alist">${team.map((u) => `<label class="qrow gpick">
      <input type="checkbox" value="${u.id}">
      <span class="nm"><strong>${esc(u.name)}</strong>
        <span class="where">${esc(u.role)}</span></span>
    </label>`).join('')}</div>
    <div class="sheet-actions">
      <button class="btn ghost" id="gCancel">Cancel</button>
      <button class="btn blue" id="gGo">Start it</button>
    </div>`);
  $('gCancel').onclick = closeSheet;
  $('gName').focus();
  $('gGo').onclick = async (e) => {
    const title = $('gName').value.trim();
    if (!title) { toast('Give the conversation a name.'); return; }
    const ids = [...document.querySelectorAll('.gpick input:checked')].map((i) => Number(i.value));
    if (!ids.length) { toast('Pick at least one person.'); return; }
    e.target.disabled = true;
    try {
      const r = await api.post('/api/chat/rooms', { title, user_ids: ids });
      closeSheet();
      await loadList();
      await openThread(r.conversation.id);
    } catch (err) { toast(err.message); e.target.disabled = false; }
  };
}

async function openPersonThread(userId) {
  const r = await api.get('/api/chat/with/' + userId);
  closeSheet();
  await loadList();
  await openThread(r.conversation.id);
}

// A correction made in the practice sheet, which this page now opens over the
// conversation. The thread header carries the practice's name and city, so it
// re-reads rather than sitting there showing the old one. No list to reload:
// that is the Sites page's job and this page does not have one.
document.addEventListener('site:changed', (e) => {
  const id = e.detail && e.detail.id;
  if (!OPEN || OPEN.kind !== 'site' || Number(OPEN.site_id) !== Number(id)) return;
  openThread(OPEN.id).catch(() => {});
});

async function openSiteThread(siteId) {
  const r = await api.get('/api/chat/site/' + siteId);
  closeSheet();
  await loadList();
  await openThread(r.conversation.id);
}

// --------------------------------------------------------------- wiring ---

document.addEventListener('click', (e) => {
  // Marking a thread back to unread. Checked before the row's own open
  // handler, because the control sits inside the row that would open it.
  const keep = e.target.closest('[data-unread]');
  if (keep) {
    e.preventDefault();
    e.stopPropagation();
    keepUnread(Number(keep.dataset.unread)).catch((x) => toast(x.message));
    return;
  }
  if (e.target.closest('[data-group]')) { pickGroup().catch((x) => toast(x.message)); return; }
  const t = e.target.closest('[data-open]');
  if (t) { openThread(Number(t.dataset.open)).catch((x) => toast(x.message)); return; }
  const s = e.target.closest('[data-site]');
  if (s) { openSiteThread(Number(s.dataset.site)).catch((x) => toast(x.message)); return; }
  const who = e.target.closest('[data-person]');
  if (who) { openPersonThread(Number(who.dataset.person)).catch((x) => toast(x.message)); return; }
  const u = e.target.closest('[data-unsend]');
  if (u) {
    const id = Number(u.dataset.unsend);
    api.req('DELETE', '/api/chat/messages/' + id)
      .then(() => { const m = MSGS.find((x) => x.id === id); if (m) { m.deleted_at = 1; } renderMsgs(true); })
      .catch((x) => toast(x.message));
  }
});

(async function init() {
  if (!requireDom(['threads', 'msgs', 'box'])) return;
  if (!await boot()) return;

  $('btnBack').onclick = () => {
    OPEN = null; stopPoll(); showPane('list');
    history.replaceState(null, '', '/chat');
  };
  $('btnNew').onclick = () => pickSite().catch((e) => toast(e.message));
  $('tPeople').onclick = () => openPeople().catch((e) => toast(e.message));
  document.addEventListener('click', (e) => {
    const t = e.target.closest('[data-person-toggle]');
    if (t) togglePerson(t);
  });
  // The shared heartbeat keeps the list current even with no thread open.
  live(() => loadList());
  $('composer').addEventListener('submit', (e) => { e.preventDefault(); sendIt(); });
  $('box').addEventListener('input', sizeBox);
  // Enter sends on a desk; on a phone it makes a new line, because the
  // keyboard's own return key is the only way to get one.
  $('box').addEventListener('keydown', (e) => {
    const phone = window.matchMedia('(max-width: 760px)').matches;
    if (e.key === 'Enter' && !e.shiftKey && !phone) { e.preventDefault(); sendIt(); }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshThread().catch(() => {});
  });
  window.addEventListener('beforeunload', stopPoll);

  await loadList();
  // Alerts, offered here rather than only behind the bell: a message is the
  // one thing in this app somebody expects their phone to tell them about,
  // and this is where they will be standing when it does not.
  const st = await alertState().catch(() => null);
  if (st && st.how !== 'on') {
    const row = $('chatAlerts');
    row.hidden = false;
    await paintAlertRow('chatAlerts');
  }
  const want = Number(new URLSearchParams(location.search).get('c'));
  const site = Number(new URLSearchParams(location.search).get('site'));
  const withWho = Number(new URLSearchParams(location.search).get('with'));
  if (withWho) await openPersonThread(withWho);
  else if (site) await openSiteThread(site);
  else if (want) await openThread(want, { push: false });
  else showPane('list');
})().catch((e) => toast(e.message));
