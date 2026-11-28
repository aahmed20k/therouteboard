// The practice sheet: everything that opens when you tap a practice.
//
// Lifted out of sites.js so it is not the property of one screen. A
// conversation in Chat is about a practice, and tapping its name there should
// open the practice — the same sheet, with the same corrections and the same
// prescriber list — rather than bouncing you to the Sites tab and leaving you
// to find it again.
//
// What kept it stuck was four calls to reload(), the Sites list's own refresh.
// Through them the sheet reached the filters, the paging and the rendering:
// thirty-six of that file's forty declarations, for the sake of redrawing a
// list after a correction. It now says what changed —
//
//     document.dispatchEvent(new CustomEvent('site:changed', { detail: { id } }))
//
// — and the page that opened it decides what to do. Sites reloads its list.
// Chat does nothing, which is the right amount of work for a page that has no
// list on it.
//
// Load this before sites.js: both are plain scripts sharing one global scope,
// and the list reads several of the helpers below.

// Short names for the lines, so a row can show "4 IG · 2 TPN" without wrapping.
const shortLine = (c) => lineShort(c);

// Where a practice's coordinates came from, in words. "zip_centroid" told the
// manager nothing about why the mileage looked wrong.
const GEO_WORDS = {
  zip_centroid: 'the middle of the ZIP, not the street — about a mile out',
  geocoded: 'looked up from the street address',
  manual: 'typed in here',
  rep_confirmed: 'where a rep actually stood',
};

// A field somebody has already corrected. Worth marking, because the next
// person to open this box needs to know they are overruling a colleague
// rather than the spreadsheet.
const own = (s, field) =>
  (s.edited_fields || []).includes(field) ? ' · corrected' : '';

// The line to open with here, shown above the opportunity summary.
function leadLine(site) {
  if (!site || !site.lead_therapy) return '';
  const mix = site.therapy_mix || {};
  const others = Object.keys(mix)
    .filter((c) => c !== site.lead_therapy.code && Number((mix[c] || {}).providers || 0) > 0)
    .map(shortLine);
  return `<div class="leadline"><b>Lead with ${esc(therapyLabel(site.lead_therapy.code))}</b>${
    others.length ? ` · also ${esc(others.join(', '))}` : ''}</div>`;
}

// What the phones established, with the date it was confirmed. The date is
// half the value: without it a rep cannot tell last week's call from a guess
// somebody typed two years ago.
function intelBox(s) {
  if (!s) return '';
  const age = s.intel_age_days;
  const parts = [];
  if (s.intel_line) parts.push(`<b>${esc(s.intel_line)}</b>`);
  if (s.intel_note) parts.push(`<b style="font-weight:400">${esc(s.intel_note)}</b>`);
  if (s.do_not_call) parts.push('<b>Asked not to be called</b>');
  // A rep opening this practice should know why nobody is ringing it, and that
  // them turning up is the thing everyone is waiting on.
  if (s.discovery_flagged_at) {
    parts.push(`<b>${s.discovery_flag_tries || 3} calls in a row with no answer — `
      + 'off the call list until somebody visits</b>');
  }
  if (!parts.length) {
    // Two different states that used to read identically. A practice nobody
    // has rung is waiting for a call; a practice that was rung and gave
    // nothing away has had its call, and saying "nothing confirmed yet" there
    // made a logged call look like a call that never saved.
    const calls = (s.recent_calls || []).length;
    if (calls) {
      const last = s.recent_calls[0];
      return `<div class="intel stale"><b>Called, but nothing established yet</b>
        <span>${esc(last.outcome_label || last.outcome)} on ${fmtDate(last.called_at)}${
        last.caller ? ' · ' + esc(last.caller) : ''} — ${calls === 1 ? 'one call' : calls + ' calls'}
        so far. Who handles ${T.referrals}, whether they see reps, and when are all still
        unknown.</span></div>`;
    }
    return `<div class="intel none"><b>Nothing confirmed by phone yet</b>
      <span>Who handles ${T.referrals}, whether they see reps, and when — all still unknown.</span></div>`;
  }
  const when = age == null ? 'never confirmed on a call'
    : age === 0 ? 'confirmed today'
    : age === 1 ? 'confirmed yesterday'
    : `confirmed ${age} days ago`;
  return `<div class="intel ${age == null || age > 180 ? 'stale' : 'fresh'}">
    ${parts.join('')}<span>${esc(when)}</span></div>`;
}

// Why this practice sits where it sits in the ranking.
//
// The score leans hardest on who currently holds the business, so that has to
// be visible — a rep who cannot see why a practice outranks another will stop
// believing the order, and a number nobody trusts gets ignored.
const HOLDER_TEXT = {
  supplier: ['worth going after', 'their business sits with a competitor you could displace'],
  other_practice: ['harder', `another ${T.office} handles it`],
  hospital: ['hard', 'the health system holds it, and that is usually a contract rather than a conversation'],
  own_practice: ['hardest', 'they do it in-house themselves'],
  ours: ['already yours', `they already send to ${COMPANY.short}`],
  unknown: ['unknown', 'no destination on record'],
};

const HOLDER_ORDER = ['supplier', 'other_practice', 'hospital', 'own_practice', 'ours', 'unknown'];

function holderBox(s) {
  const mix = s.holder_mix || {};
  const total = Object.values(mix).reduce((a, n) => a + n, 0);
  if (!total) {
    return (s.top_orgs || []).length
      ? `<ul>${s.top_orgs.map((o) =>
          `<li>${esc(o.org)} — ${o.n} ${T.contact}${o.n === 1 ? '' : 's'}</li>`).join('')}</ul>`
      : '';
  }
  const rows = HOLDER_ORDER.filter((k) => mix[k]).map((k) => {
    const [label, why] = HOLDER_TEXT[k];
    return `<li><b class="hold-${k}">${mix[k]} ${label}</b> — ${esc(why)}</li>`;
  }).join('');
  return `<ul class="holders">${rows}</ul>
    ${(s.top_orgs || []).length ? `<div class="footnote" style="margin-top:6px">Going to:
      ${s.top_orgs.slice(0, 3).map((o) => esc(o.org) + ' (' + o.n + ')').join(', ')}</div>` : ''}`;
}

// --- how far the practice has got -------------------------------------------
//
// A block at the top of the sheet. Everything below it is unchanged: this is
// the first thing anybody opening a practice wants to know, and burying it
// under the tier tiles would mean nobody reads it.
//
// The stage names, the goal sentence and the two flags all arrive on the
// site — src/siteQuery.js derives them from src/stages.js — so nothing here
// decides anything. A second copy of the rules in the browser is exactly
// what src/stages.js exists to prevent.

const STAGE_NAMES = ['Unknown', 'Contact named', 'Qualified',
  'Engaged', `First ${T.referral}`, `Repeat ${T.referrals}`];

function stageBlock(s) {
  const n = Math.max(0, Math.min(5, Number(s.stage) || 0));
  const held = !!s.stage_hold;
  const since = s.stage_since ? fmtDate(s.stage_since).replace(/^\w+, /, '') : null;
  const visits = Number(s.visits_since_stage || 0);

  const bars = STAGE_NAMES
    .map((_, i) => `<i class="${i <= n ? 'on' : ''}"></i>`).join('');
  const steps = STAGE_NAMES
    .map((w, i) => `<span class="${i === n ? 'now' : ''}">${esc(w)}</span>`).join('');

  // Stalled and lapsed are the two things a manager is looking for, so they
  // sit on the practice as well as on the dashboard — somebody who opened
  // this from a search should not have to go to the dashboard to find out.
  const flags = [];
  if (s.stage_stalled) {
    flags.push(s.stage_stalled.why === 'visits'
      ? `Stalled — ${s.stage_stalled.visits} visits and no further on.`
      : `Stalled — ${s.stage_stalled.days} days at this stage, on a ${
        s.stage_stalled.cadence}-day cadence.`);
  }
  if (s.stage_lapsed) {
    flags.push(`Lapsed — nothing for ${s.stage_lapsed.days} days.`);
  }

  return `<div class="card" id="stageCard" style="margin-bottom:var(--s4)">
    <div class="stagehead">
      <h4>Stage ${n + 1} of 6 · ${esc(STAGE_NAMES[n])}</h4>
      <span class="meta">${since ? `since ${esc(since)}` : 'no date yet'}${
  visits ? ` · ${plural(visits, 'visit')}` : ''}${
  can('sites:write') ? ' · <button class="link" id="stChange">Change stage</button>' : ''}</span>
    </div>
    <div class="stagebar ${held ? 'held' : ''}">${bars}</div>
    <div class="stagesteps">${steps}</div>
    ${held ? `<div class="note" style="margin-top:var(--s3)"><b>On hold — ${
  esc(s.stage_hold === 'calls_only' ? 'calls only' : 'not a fit')}.</b>${
  s.stage_hold_reason ? ' ' + esc(s.stage_hold_reason) : ''}</div>`
    : `<div class="note" style="margin-top:var(--s3)"><b>Next:</b> ${esc(s.stage_goal || '')}</div>`}
    ${flags.map((f) => `<div class="note" style="margin-top:var(--s2)">${esc(f)}</div>`).join('')}
  </div>`;
}

const IN_HOUSE_WORD = { none: 'No', some: 'Some', all: 'Everything' };
const SENDS_WORD = { right: 'As we have it', partly: 'Partly right', wrong: 'Not as we have it' };

function questionsBlock(s) {
  const cell = (label, value, extra) => `<div class="q${value ? '' : ' unset'}">
    <span>${esc(label)}</span><b>${esc(value || 'Not asked yet')}</b>${
  value && extra ? `<span style="margin-top:2px">${esc(extra)}</span>` : ''}</div>`;

  const asked = s.qual_at ? fmtDate(s.qual_at).replace(/^\w+, /, '') : null;
  return `<div class="card" id="qCard" style="margin-bottom:var(--s4)">
    <div class="stagehead">
      <h4>The four questions</h4>
      <span class="meta">${asked ? `answered ${esc(asked)}` : 'none answered'}${
  can('qual:write') ? ' · <button class="link" id="qEdit">Edit</button>' : ''}</span>
    </div>
    <div class="qgrid" style="margin-top:var(--s3)">
      ${cell(dw('qualify', 'in_house_short', 'In-house?'), IN_HOUSE_WORD[s.qual_in_house], s.qual_in_house_drugs)}
      ${cell(dw('qualify', 'wait_short', 'Wait'), s.qual_chair_wait)}
      ${cell(dw('qualify', 'sends_to_short', 'Send out to'), SENDS_WORD[s.qual_sends_to], s.qual_sends_to_note)}
      ${cell(dw('qualify', 'forced_out_short', 'What forces it out'), s.qual_forced_out)}
    </div>
  </div>`;
}

async function openSite(id) {
  const s = await api.get('/api/sites/' + id);
  // Redraw this sheet when a prescriber's line is corrected, so the row
  // behind the form does not keep showing the old destination.
  onLinesChanged(() => openSite(id));
  const editable = can('sites:write');
  // A rep standing at the desk is the person who learns that the coordinator
  // left, so correcting a contact is theirs as well as the manager's — the
  // same permission that already let them add one.
  const canContacts = can('contacts:write');
  const d = daysSince(s.last_visit_at);
  openSheet(`<div class="eyebrow" data-sheetsite="${s.id}">${esc(s.zone || 'Unzoned')} zone · ${esc(s.zip || '')}</div>
    <h3>${esc(s.name)}</h3>
    <p class="sub">${esc(s.addr)}, ${esc(s.city || '')}${s.phone ? ' · ' + fmtPhone(s.phone) : ''}</p>
    ${s.name_verified ? '' : `<div class="note">Name came from a billing organization rather than a
      ${T.office} name. Worth confirming before it goes on anything printed.</div>`}
    ${stageBlock(s)}
    ${questionsBlock(s)}
    <div class="stats" style="margin-bottom:14px">
      <div><b>${esc(s.tier)}</b><span class="eyebrow">Tier</span></div>
      ${therapyTiles(s)}
      <div><b>${d == null ? 'Never' : d + 'd'}</b>
        <span class="eyebrow">${d == null ? 'visited' : 'since visit'}</span></div>
    </div>
    ${splitNote(s)}
    <div class="oppbox">${leadLine(s)}<b>${esc(s.opportunity)}</b>
      ${holderBox(s)}
      <div style="margin-top:8px;font-size:13px;color:var(--muted)">${esc(s.pitch)}</div>
    </div>
    ${intelBox(s)}
    ${can('plan:write') ? `
    <!-- One practice onto somebody's day.
         The map hands over a whole cluster at a time, which is right for
         planning a week and wrong for the ordinary case of hearing something
         about one practice and wanting somebody to call in. This was taken
         out once as redundant; it is not, because a cluster is not a unit
         anybody thinks in when they have two practices to hand out.
         Appends to the day rather than replacing it. -->
    <div class="assign1">
      <span class="eyebrow">Put this on a route</span>
      <div class="frow">
        <label class="f" style="flex:2 1 140px"><span class="eyebrow">Who</span>
          <select id="dAsgWho"><option value="">pick somebody</option></select></label>
        <!-- No inline flex on a date field: an inline style beats the
             stylesheet, and the rule that gives these the full row on a
             phone is in the stylesheet. -->
        <label class="f fdate"><span class="eyebrow">Which day</span>
          <input id="dAsgDay" type="date" value="${esc(nextWorkingDay())}"
            min="${esc(todayBiz())}"></label>
      </div>
      <button class="btn blue sm" id="dAsgGo">Add to their day</button>
      <p class="footnote" id="dAsgNote">Added to whatever is already on that day,
        not instead of it.</p>
    </div>` : ''}
    ${editable ? `
    <div style="display:flex;gap:10px">
      <label class="f" style="flex:1"><span class="eyebrow">Tier</span><select id="dTier">
        ${['A','B','C'].map((t) => `<option ${t === s.tier ? 'selected' : ''}>${t}</option>`).join('')}
      </select></label>
      <label class="f" style="flex:1"><span class="eyebrow">Visit every (days)</span>
        <input id="dCad" type="number" min="7" max="365" value="${s.cadence_days}"></label>
    </div>
    <label class="f"><span class="eyebrow">Best time to drop in</span>
      <input id="dWin" value="${esc(s.best_window || '')}" placeholder="e.g. Tue/Thu 9–11a"></label>

    <!-- The list came out of a claims workbook, so it is wrong in the
         ordinary ways. Folded because most visits to this sheet are to read
         it; the people who need it are the ones who have just discovered the
         name on the door is not the name here. -->
    <details class="foldout" style="margin:14px 0">
      <summary>Fix what the list got wrong</summary>
      <p class="sub" style="margin:4px 0 12px">Corrections stick. The next
        spreadsheet will not put the old value back.</p>
      <label class="f"><span class="eyebrow">${T.Office} name${own(s, 'name')}</span>
        <input id="dName" value="${esc(s.name)}" maxlength="120"></label>
      <label class="cb" style="margin:-4px 0 12px">
        <input type="checkbox" id="dVerified" ${s.name_verified ? 'checked' : ''}>
        <span>This is what's on the door</span></label>
      <!-- Each row wraps rather than squeezing: a street address and a phone
           number side by side on a 390px screen are two half-read fields. -->
      <div class="frow">
        <label class="f" style="flex:3 1 200px"><span class="eyebrow">Street and suite${own(s, 'addr')}</span>
          <input id="dAddr" value="${esc(s.addr || '')}" maxlength="160"
            placeholder="100 Main St Suite 200"></label>
        <!-- Shown the way it is read aloud, not the way it is stored. Both
             go back to the same ten digits. -->
        <label class="f" style="flex:1 1 150px"><span class="eyebrow">Phone${own(s, 'phone')}</span>
          <input id="dPhone" value="${esc(s.phone ? fmtPhone(s.phone) : '')}" maxlength="40"></label>
      </div>
      <div class="frow">
        <label class="f" style="flex:3 1 108px"><span class="eyebrow">City${own(s, 'city')}</span>
          <input id="dCity" value="${esc(s.city || '')}" maxlength="80"></label>
        <label class="f" style="flex:0 0 62px"><span class="eyebrow">State</span>
          <input id="dState" value="${esc(s.state || '')}" maxlength="2"></label>
        <label class="f" style="flex:0 0 84px"><span class="eyebrow">ZIP${own(s, 'zip')}</span>
          <input id="dZip" value="${esc(s.zip || '')}" maxlength="5" inputmode="numeric"></label>
      </div>
      <p class="footnote" style="margin:-6px 0 12px">Changing the street or ZIP
        re-places the ${T.office} on the map, so the route mileage follows it.</p>
      <div class="frow">
        <label class="f" style="flex:1 1 130px"><span class="eyebrow">Latitude</span>
          <input id="dLat" value="${s.lat == null ? '' : s.lat}" placeholder="39.3402"></label>
        <label class="f" style="flex:1 1 130px"><span class="eyebrow">Longitude</span>
          <input id="dLng" value="${s.lng == null ? '' : s.lng}" placeholder="-84.3998"></label>
      </div>
      <p class="footnote" style="margin:-6px 0 0">Coordinates are
        ${esc(GEO_WORDS[s.geo_source] || s.geo_source || 'unknown')}.
        Typing real ones makes the route mileage honest, and nothing overwrites
        them afterwards — not a re-import and not an address correction.</p>
    </details>
    ` : ''}
    <div class="eyebrow" style="margin-top:14px">Photos</div>
    <div id="sitePhotos" data-site="${s.id}">
      <p class="sub" style="margin:6px 0">Loading…</p>
    </div>
    ${(s.contacts || []).length ? `<div class="eyebrow">Known contacts</div>
      <ul class="roster">${s.contacts.map((c) => `<li><b>${esc(c.name)}</b>${c.role ? ', ' + esc(c.role) : ''}
        ${c.routes_referrals ? `<span class="chip done">Routes ${T.referrals}</span>` : ''}
        <small>added by ${esc(c.added_by || 'a rep')} · ${fmtDate(c.created_at)}</small>
        ${canContacts ? `<div class="prow">
          <button class="link sm" data-cedit="${c.id}">Correct</button>
          ${c.routes_referrals ? '' : `<button class="link sm" data-crouter="${c.id}"
            data-cname="${esc(c.name)}">Everything goes through them</button>`}
          <button class="link sm" data-cdel="${c.id}" data-cname="${esc(c.name)}">Remove</button>
        </div>
        <div class="pedit" data-cform="${c.id}" hidden>
          <div class="frow">
            <label class="f" style="flex:1 1 150px"><span class="eyebrow">Name</span>
              <input data-cf="name" value="${esc(c.name)}" maxlength="120"></label>
            <label class="f" style="flex:1 1 150px"><span class="eyebrow">Role</span>
              <input data-cf="role" value="${esc(c.role || '')}" maxlength="60"></label>
          </div>
          <div class="frow">
            <label class="f" style="flex:1 1 140px"><span class="eyebrow">Phone</span>
              <input data-cf="phone" value="${esc(c.phone || '')}" maxlength="40"></label>
            <label class="f" style="flex:1 1 160px"><span class="eyebrow">Email</span>
              <input data-cf="email" value="${esc(c.email || '')}" maxlength="120"></label>
          </div>
          <div class="prow"><button class="btn blue sm" data-csave="${c.id}">Save</button></div>
        </div>` : ''}</li>`).join('')}</ul>`
      : `<p class="sub" style="margin:10px 0">No named contact yet. On most lines it is a coordinator or nurse, not the ${T.contact}, who decides where the ${T.referral} goes — so that name is the most valuable thing a visit can produce.</p>`}
    <div class="eyebrow" style="margin-top:16px">Providers (${s.n_providers}) — on our lines first</div>
    <ul class="roster tall">${(s.providers || []).map((p) => {
      // See providerLines in common.js: one renderer, two screens.
      const lines = providerLines(p, { editable });
      const send = '';
      // A hand-added prescriber's NPI is a local key, not a number anybody can
      // look up, so it is not shown as one.
      const npi = String(p.npi || '').startsWith('local:')
        ? 'added here, no NPI' : 'NPI ' + esc(p.npi);
      return `<li class="${p.active === false ? 'gone' : (p.therapies || []).length || p.is_ig_relevant ? 'rel' : ''}">
        <b>${esc(p.name)}</b>${p.credential ? ', ' + esc(p.credential) : ''}
        ${p.active === false ? '<span class="chip">taken off</span>' : ''}
        <small>${esc(p.subspecialty || p.specialty || '')} · ${npi}</small>${send}
        ${lines}
        ${editable && p.active !== false
          ? `<div class="prow"><button class="link sm" data-ladd="${p.id}">Add a line</button></div>` : ''}
        ${editable ? providerActions(p) + (p.active === false ? '' : providerForm(p)) : ''}</li>`;
    }).join('')}</ul>
    ${editable ? `<div class="prow" style="margin-top:8px">
      <button class="link sm" data-padd="1">Add ${T.a_contact} the list does not have</button>
    </div>` : ''}
    ${(s.recent_calls || []).length ? `<div class="eyebrow" style="margin-top:16px">Recent calls</div>
      <ul class="roster">${s.recent_calls.map((c) =>
        `<li><span class="eyebrow">${fmtDateTime(c.called_at)}</span>
          ${esc(c.outcome_label || c.outcome)}${c.spoke_with ? ' — ' + esc(c.spoke_with) : ''}
          <small>${esc(c.caller || 'a caller')}${
            c.callback_on ? ' · call back ' + esc(fmtCallback(c.callback_on, c.callback_at)) : ''}${
            c.appointment_at ? ' · visit booked ' + fmtDateTime(c.appointment_at) : ''}</small>
          ${c.note ? `<small>${esc(c.note)}</small>` : ''}
          ${c.next_action ? `<small><b>Next:</b> ${esc(c.next_action)}</small>` : ''}</li>`).join('')}</ul>` : ''}
    ${(s.recent_visits || []).length ? `<div class="eyebrow" style="margin-top:16px">Recent visits</div>
      <ul class="roster">${s.recent_visits.slice(0, 10).map((v) =>
        `<li><span class="eyebrow">${fmtDateTime(v.checked_in_at)}</span>
          ${esc(OUTCOMES[v.outcome] || v.outcome)}${v.contact_name ? ' — ' + esc(v.contact_name) : ''}
          ${v.meters_from_site == null ? '<small>no location</small>'
            : `<small>${Number(v.meters_from_site) <= 250 ? 'at the address' : fmtDist(Number(v.meters_from_site)) + ' away'} · ${esc(v.rep || '')}</small>`}
          ${v.note ? `<small>${esc(v.note)}</small>` : ''}</li>`).join('')}</ul>` : ''}
    <div id="addrFlags"></div>
    <details class="foldout" id="stageLog" style="margin-top:16px">
      <summary>Stage history</summary>
      <div id="stageList"><p class="sub">Loading…</p></div>
    </details>
    <details class="foldout" id="editLog" style="margin-top:16px">
      <summary>What has been corrected here</summary>
      <div id="editList"><p class="sub">Loading…</p></div>
    </details>
    <div class="sheet-actions" style="margin-top:18px">
      <button class="btn ghost" id="dClose">Close</button>
      <!-- Everything anybody knows about this practice in one place, including
           the part that used to live in somebody's text messages. -->
      <a class="btn ghost" href="/chat?site=${s.id}">Discuss</a>
      <a class="btn ghost" href="/email?site=${s.id}">Intro email</a>
      ${editable ? '<button class="btn blue" id="dSave">Save changes</button>' : ''}
    </div>`);
  document.getElementById('dClose').onclick = closeSheet;
  loadPhotos(s.id).catch(() => {});
  wireOneAssign(s).catch(() => {});
  const save = document.getElementById('dSave');
  if (save) save.onclick = async (e) => {
    e.target.disabled = true;
    const val = (elId) => {
      const el = document.getElementById(elId);
      return el ? el.value.trim() : null;
    };
    const latRaw = val('dLat');
    const lngRaw = val('dLng');
    const body = {
      tier: document.getElementById('dTier').value,
      cadence_days: Number(document.getElementById('dCad').value),
      best_window: val('dWin') || null,
      name_verified: document.getElementById('dVerified').checked,
    };
    // The correction boxes live in a folded section, so they are present
    // whether or not it was opened. The server drops the ones that match what
    // is already stored, which is what keeps an untouched box from claiming a
    // field as hand-owned and stopping the importer updating it.
    if (document.getElementById('dName')) {
      Object.assign(body, {
        name: val('dName'),
        addr: val('dAddr'),
        city: val('dCity') || null,
        state: val('dState') || null,
        zip: val('dZip') || null,
      });
      // The box shows the number the way it is read aloud and the column
      // holds it the way it was imported, so the two differ on every save
      // that did not touch it. Compare the digits, and send only a real
      // change — otherwise the phone is claimed as hand-corrected the first
      // time anybody saves a tier.
      const digits = (x) => String(x == null ? '' : x).replace(/\D/g, '');
      if (digits(val('dPhone')) !== digits(s.phone)) body.phone = val('dPhone') || null;
    }
    // only send coordinates when they actually changed, so geo_source is not
    // flipped to manual by merely opening the panel
    if (latRaw !== null
        && (latRaw !== String(s.lat == null ? '' : s.lat)
          || lngRaw !== String(s.lng == null ? '' : s.lng))) {
      body.lat = latRaw === '' ? null : Number(latRaw);
      body.lng = lngRaw === '' ? null : Number(lngRaw);
    }
    try {
      const r = await api.patch('/api/sites/' + id, body);
      closeSheet();
      // Tell whoever opened the sheet, rather than reaching for the list.
      //
      // This one line was the only thing tying the practice sheet to the
      // practice *list*. Through it the sheet reached reload(), which reaches
      // the filters, the paging, the rendering — thirty-six of this file's
      // forty declarations, for one refresh. That is why the sheet could not
      // be opened from anywhere else: a conversation in Chat has no list to
      // reload, and loading one would have brought the whole screen with it.
      //
      // Now it says what happened and lets the page decide. The list page
      // listens and reloads; Chat listens and does nothing, which is the
      // correct amount of work for a page with no list on it.
      document.dispatchEvent(new CustomEvent('site:changed', { detail: { id, result: r } }));
      // What actually happened, rather than "Saved". A ZIP correction can move
      // the practice into another county's zone and off the route somebody was
      // about to drive, and a silent save hides that.
      const bits = [];
      if (r && r.zone_note) bits.push(r.zone_note);
      if (r && r.placed === 'zip_centroid') {
        bits.push('Could not place the new address exactly, so it is on the ZIP for now.');
      }
      if (r && r.placed === 'unplaced') bits.push('That ZIP is not one we have a location for.');
      toast(bits.length ? bits.join(' ') : 'Saved');
    } catch (err) { toast(err.message); e.target.disabled = false; }
  };

  const edits = document.getElementById('editLog');
  if (edits) edits.addEventListener('toggle', () => loadEdits(s.id), { once: true });
  // Same lazy load as the corrections log: most people opening a practice
  // want the stage, not its whole history, and fetching it on open would be
  // a request nobody asked for on every tap.
  const slog = document.getElementById('stageLog');
  if (slog) slog.addEventListener('toggle', () => loadStageHistory(s.id), { once: true });
  const chg = document.getElementById('stChange');
  if (chg) chg.onclick = () => openStageChange(s);
  const qe = document.getElementById('qEdit');
  if (qe) qe.onclick = () => openQuestions(s);
  loadAddrFlags(s.id).catch(() => {});
}

// --- the stage history ------------------------------------------------------

const CAUSE_WORD = {
  debrief: 'from a visit',
  call: 'from a call',
  qualification: 'four questions answered',
  referral: `${T.a_referral} was logged`,
  manager: 'set by hand',
  backfill: 'from existing data',
};

async function loadStageHistory(siteId) {
  const box = document.getElementById('stageList');
  if (!box) return;
  try {
    const rows = await api.get(`/api/sites/${siteId}/stage/history`);
    if (!rows.length) {
      return setHTML(box, '<p class="sub">Nothing recorded yet.</p>');
    }
    setHTML(box, `<ul class="staghist">${rows.map((r) => {
      const to = STAGE_NAMES[Math.max(0, Math.min(5, r.to_stage))];
      const up = r.from_stage == null || r.to_stage > r.from_stage;
      const what = r.from_stage == null
        ? `Started at ${esc(to)}`
        : `${up ? '<b>Moved to' : 'Set back to'} ${esc(to)}${up ? '</b>' : ''}`;
      return `<li><time>${esc(fmtDate(r.created_at).replace(/^\w+, /, ''))}</time>
        <span>${what} · ${esc(CAUSE_WORD[r.cause] || r.cause)}${
  r.who ? ' · ' + esc(r.who) : ''}${r.reason ? ` · ${esc(r.reason)}` : ''}</span></li>`;
    }).join('')}</ul>
      <p style="margin-top:var(--s3)"><a class="btn ghost sm"
        href="/api/sites/${siteId}/stage/history?format=csv">Download CSV</a></p>`);
  } catch (e) { setHTML(box, `<p class="sub">${esc(e.message)}</p>`); }
}

// --- a manager setting the stage by hand ------------------------------------
//
// The reason is required in three places — here, in src/stages.js and by a
// CHECK on the table. It is the one field that makes the history worth
// keeping, and the only one somebody will be tempted to skip.

function openStageChange(s) {
  const now = Math.max(0, Math.min(5, Number(s.stage) || 0));
  const opts = STAGE_NAMES.map((w, i) =>
    `<option value="${i}"${i === now ? ' selected' : ''}>${esc(w)}</option>`).join('');
  const held = s.stage_hold || '';
  openSheet(`<div id="stForm">
    <div class="eyebrow">${esc(s.name)}</div>
    <h3>Change the stage</h3>
    <p class="sub">Moving it by hand is recorded with your name and your reason.
      The app will still move it up on its own when the evidence says so.</p>

    <label class="f"><span class="eyebrow req">Stage</span>
      <select id="stTo">${opts}</select></label>
    <label class="f"><span class="eyebrow req">Why</span>
      <input id="stWhy" placeholder="e.g. coordinator left, starting again"></label>

    <div class="f"><span class="eyebrow">Park this ${T.office}</span>
      <select id="stHold">
        <option value=""${held ? '' : ' selected'}>Not parked</option>
        <option value="calls_only"${held === 'calls_only' ? ' selected' : ''}>Calls only — do not visit</option>
        <option value="not_a_fit"${held === 'not_a_fit' ? ' selected' : ''}>Not a fit</option>
      </select></label>
    <p class="footnote">Parking keeps the stage it has reached. It stops the
      stalled and lapsed flags, and takes it off those lists.</p>

    <div id="stErr"></div>
    <div class="sheetfoot">
      <button class="btn blue" id="stSave">Save</button>
      <button class="link" id="stCancel">Cancel</button>
    </div></div>`);

  document.getElementById('stCancel').onclick = () => openSite(s.id);
  document.getElementById('stSave').onclick = async (ev) => {
    ev.target.disabled = true;
    setHTML(document.getElementById('stErr'), '');
    const to = Number(document.getElementById('stTo').value);
    const why = document.getElementById('stWhy').value.trim();
    const hold = document.getElementById('stHold').value || null;
    try {
      // The hold first: parking a practice and moving it in one go should
      // leave both recorded, and the stage call is the one that can be
      // refused for a missing reason.
      if ((hold || '') !== (s.stage_hold || '')) {
        await api.post(`/api/sites/${s.id}/stage/hold`, { hold, reason: why });
      }
      if (to !== now) {
        const r = await api.post(`/api/sites/${s.id}/stage`, { stage: to, reason: why });
        toast(`Moved to ${r.label}`);
      } else if ((hold || '') !== (s.stage_hold || '')) {
        toast(hold ? 'Parked' : 'Back on the board');
      }
      document.dispatchEvent(new CustomEvent('site:changed', { detail: { id: s.id } }));
      await openSite(s.id);
    } catch (err) {
      setHTML(document.getElementById('stErr'), `<div class="err">${esc(err.message)}</div>`);
      ev.target.disabled = false;
    }
  };
}

// The four questions form lives in common.js, because the rep's debrief
// needs it too and route.html does not load this file. See openQuestions
// there.


// What reps have said about this practice's address.
//
// Shown unfolded, above the correction log, when there is anything open. A
// manager arriving here from the queue is here *because* of one of these, and
// an address somebody drove to and could not find is the most useful thing on
// the sheet — more useful than any field on it, because it is the one piece
// that says the fields are wrong.
const FLAG_WHAT = {
  not_here: 'Not at this address',
  wrong_suite: 'Right building, wrong suite',
  closed: 'Closed or moved out',
  someone_else: 'A different business is there',
  other: 'Address looks wrong',
};

async function loadAddrFlags(siteId) {
  const box = document.getElementById('addrFlags');
  if (!box) return;
  const rows = await api.get(`/api/sites/${siteId}/address-flags`);
  if (!rows.length) { box.innerHTML = ''; return; }
  const open = rows.filter((f) => !f.resolved_at);
  const past = rows.filter((f) => f.resolved_at);
  const line = (f) => `<li><span class="eyebrow">${fmtDateTime(f.raised_at)}</span>
    ${esc(FLAG_WHAT[f.kind] || FLAG_WHAT.other)}${f.raised_by_name ? ' — ' + esc(f.raised_by_name) : ''}
    ${f.note ? `<small>${esc(f.note)}</small>` : ''}
    ${f.resolved_at ? `<small>Sorted ${esc(fmtDateTime(f.resolved_at))}${f.resolved_by_name ? ' by ' + esc(f.resolved_by_name) : ''}${f.resolution ? ' — ' + esc(f.resolution) : ''}</small>` : ''}</li>`;
  box.innerHTML = `
    ${open.length ? `<div class="note" style="margin-top:16px">
      <b>${open.length === 1 ? 'A rep says this address is wrong' : open.length + ' reports that this address is wrong'}</b>
      <ul class="roster">${open.map(line).join('')}</ul>
      <small>Correct the address above, then mark it sorted under Manage → Data.</small>
    </div>` : ''}
    ${past.length ? `<details class="foldout" style="margin-top:16px">
      <summary>Address reports already sorted (${past.length})</summary>
      <ul class="roster">${past.map(line).join('')}</ul>
    </details>` : ''}`;
}

// Which practice the open sheet is about. The correction handlers below are
// bound once, on document, rather than per sheet: #sheet is reused rather than
// replaced, so binding on open stacked a fresh listener every time somebody
// opened a practice and fired every action as many times as the sheet had
// been opened.
const openSiteId = () => {
  const el = document.querySelector('#sheet [data-sheetsite]');
  return el ? Number(el.dataset.sheetsite) : null;
};

// --- correcting a prescriber -------------------------------------------------
//
// Four fields, and only four. Who they are and whether they still work there
// is what somebody in the office knows; the claim volumes and therapy lines
// stay the file's, because a hand-typed claim count is a guess in data's
// clothing and it feeds the opportunity score.
function providerForm(p) {
  return `<div class="pedit" data-pform="${p.id}" hidden>
    <div class="frow">
      <label class="f" style="flex:2 1 160px"><span class="eyebrow">Name</span>
        <input data-pf="name" value="${esc(p.name)}" maxlength="120"></label>
      <label class="f" style="flex:1 1 110px"><span class="eyebrow">Credential</span>
        <input data-pf="credential" value="${esc(p.credential || '')}" maxlength="40"></label>
    </div>
    <div class="frow">
      <label class="f" style="flex:1 1 150px"><span class="eyebrow">Specialty</span>
        <input data-pf="specialty" value="${esc(p.specialty || '')}" maxlength="80"></label>
      <label class="f" style="flex:1 1 150px"><span class="eyebrow">Subspecialty</span>
        <input data-pf="subspecialty" value="${esc(p.subspecialty || '')}" maxlength="80"></label>
    </div>
    <div class="prow">
      <button class="btn blue sm" data-psave="${p.id}">Save</button>
      <button class="btn ghost sm" data-pcancel="${p.id}">Cancel</button>
      <button class="btn ghost sm" data-pmove="${p.id}">Move to another ${T.office}</button>
    </div>
  </div>`;
}

function providerActions(p) {
  return `<div class="prow" data-pacts="${p.id}">
    ${p.active
      ? `<button class="link sm" data-pedit="${p.id}">Correct</button>
         <button class="link sm" data-poff="${p.id}">No longer here</button>`
      : `<button class="link sm" data-pon="${p.id}">Put back on the list</button>`}
  </div>`;
}

function showProviderForm(id, on) {
  const root = document.getElementById('sheet');
  const f = root.querySelector(`[data-pform="${id}"]`);
  const a = root.querySelector(`[data-pacts="${id}"]`);
  if (f) f.hidden = !on;
  if (a) a.hidden = on;
  if (on && f) { const i = f.querySelector('input'); if (i) i.focus(); }
}

// Handing one practice to somebody, from the sheet.
//
// Goes through the same endpoint the map uses to hand over a whole cluster —
// the list of ids just happens to have one thing in it — so the rules are the
// rules: a day already being driven is not rewritten, a practice that cannot
// be visited is reported rather than silently dropped, and the stop is
// appended to the day rather than replacing it.
//
// The people list is fetched when the block is actually on screen rather than
// with the practice, because most openings of this sheet are to read it.
async function wireOneAssign(s) {
  const who = document.getElementById('dAsgWho');
  const go = document.getElementById('dAsgGo');
  if (!who || !go) return;

  try {
    const people = (await api.get('/api/users'))
      .filter((u) => u.active && ['rep', 'manager'].includes(u.role));
    if (!people.length) {
      setText(document.getElementById('dAsgNote'), 'Nobody runs routes yet.');
      go.disabled = true;
      return;
    }
    setHTML(who, '<option value="">pick somebody</option>'
      + people.map((u) => `<option value="${u.id}">${esc(u.name)}</option>`).join(''));
  } catch (e) {
    setText(document.getElementById('dAsgNote'), 'Could not read who runs routes.');
    go.disabled = true;
    return;
  }

  go.onclick = async () => {
    const userId = Number(who.value);
    const day = document.getElementById('dAsgDay').value;
    if (!userId) { toast('Pick who it is for.'); return; }
    if (!day) { toast('Pick a day.'); return; }
    go.disabled = true;
    try {
      const r = await api.post('/api/plan/by-sites', {
        user_id: userId,
        date: day,
        site_ids: [s.id],
        append: true,
      });
      const name = who.options[who.selectedIndex].text;
      // `added: 0` with no error is the honest answer for a practice already
      // on that day, or one that cannot be visited then. Neither should read
      // like a success.
      if (!r.added && r.skipped) {
        toast(`${tidyName(s.name)} cannot be visited that day.`);
      } else if (!r.added) {
        toast(`${tidyName(s.name)} is already on ${name}'s day.`);
      } else {
        toast(`Added to ${name}'s day on ${fmtDate(day)}.`);
        closeSheet();
      }
    } catch (e) {
      toast(e.message);
    } finally {
      go.disabled = false;
    }
  };
}

async function reopen(siteId, message) {
  closeSheet();
  // Same as the save path: say what happened and let the page that opened
  // the sheet decide whether it has a list to refresh.
  document.dispatchEvent(new CustomEvent('site:changed', { detail: { id: siteId } }));
  await openSite(siteId);
  if (message) toast(message);
}

document.addEventListener('click', async (e) => {
  const t = (attr) => e.target.closest(`[${attr}]`);
  const siteId = openSiteId();

  const open = t('data-pedit');
  if (open) return showProviderForm(open.dataset.pedit, true);
  const shut = t('data-pcancel');
  if (shut) return showProviderForm(shut.dataset.pcancel, false);

  const saveBtn = t('data-psave');
  if (saveBtn) {
    const id = saveBtn.dataset.psave;
    const form = document.querySelector(`[data-pform="${id}"]`);
    const body = {};
    form.querySelectorAll('[data-pf]').forEach((i) => {
      body[i.dataset.pf] = i.value.trim() || null;
    });
    saveBtn.disabled = true;
    try {
      await api.patch('/api/providers/' + id, body);
      await reopen(siteId, 'Corrected');
    } catch (err) { toast(err.message); saveBtn.disabled = false; }
    return;
  }

  // Deactivating rather than deleting, so a referral does not lose its
  // prescriber and a wrong click is one tap to undo.
  const off = t('data-poff');
  const on = t('data-pon');
  if (off || on) {
    const btn = off || on;
    btn.disabled = true;
    try {
      await api.patch('/api/providers/' + (off ? btn.dataset.poff : btn.dataset.pon),
        { active: !off });
      await reopen(siteId, off ? `Taken off this ${T.office}` : 'Back on the list');
    } catch (err) { toast(err.message); btn.disabled = false; }
    return;
  }

  const move = t('data-pmove');
  if (move) return openMove(move.dataset.pmove, siteId);
  if (t('data-padd')) return openAddProvider(siteId);



  // --- contacts --------------------------------------------------------------
  const ced = t('data-cedit');
  if (ced) {
    const f = document.querySelector(`[data-cform="${ced.dataset.cedit}"]`);
    if (f) { f.hidden = !f.hidden; if (!f.hidden) f.querySelector('input').focus(); }
    return;
  }
  const cs = t('data-csave');
  if (cs) {
    const id = cs.dataset.csave;
    const form = document.querySelector(`[data-cform="${id}"]`);
    const body = {};
    form.querySelectorAll('[data-cf]').forEach((i) => { body[i.dataset.cf] = i.value.trim() || null; });
    cs.disabled = true;
    try {
      await api.patch(`/api/sites/${siteId}/contacts/${id}`, body);
      await reopen(siteId, 'Saved');
    } catch (err) { toast(err.message); cs.disabled = false; }
    return;
  }
  // One name per practice, so this is a promotion rather than a tick: the
  // previous holder loses it in the same write. At a hospital with thirty
  // prescribers this single field is what turns a list of names into a way
  // in, which is why it is a button of its own rather than a box inside the
  // correction form nobody opens.
  const cr = t('data-crouter');
  if (cr) {
    cr.disabled = true;
    try {
      await api.patch(`/api/sites/${siteId}/contacts/${cr.dataset.crouter}`,
        { routes_referrals: true });
      await reopen(siteId, `${T.Referrals} go through ${cr.dataset.cname || 'them'}`);
    } catch (err) { toast(err.message); cr.disabled = false; }
    return;
  }
  const cd = t('data-cdel');
  if (cd) {
    const name = cd.dataset.cname || 'this contact';
    if (!confirm(`Remove ${name} from this ${T.office}? The next rep will not see the name.`)) return;
    cd.disabled = true;
    try {
      await api.del(`/api/sites/${siteId}/contacts/${cd.dataset.cdel}`);
      await reopen(siteId, 'Removed');
    } catch (err) { toast(err.message); cd.disabled = false; }
  }
});

// Moving somebody filed at the wrong address. A search box rather than a long
// select: there are 240 practices and the person already knows which one.
async function openMove(providerId, fromId) {
  const site = await api.get('/api/sites/' + fromId);
  openSheet(`<div class="eyebrow">Moving ${T.a_contact}</div>
    <h3>Which ${T.office} are they at?</h3>
    <p class="sub">Their claim volumes move with them, so both ${T.offices}'
      numbers change. ${esc(site.name)} loses them.</p>
    <label class="f"><span class="eyebrow">Search ${T.offices}</span>
      <input id="mvQ" placeholder="name or city" autocomplete="off"></label>
    <div id="mvList" class="roster"></div>
    <div class="sheet-actions" style="margin-top:14px">
      <button class="btn ghost" id="mvBack">Back</button>
    </div>`);
  // Back reopens the practice rather than restoring the markup: restoring it
  // would put the buttons back without the Save and Close handlers that were
  // bound to the elements it replaced.
  document.getElementById('mvBack').onclick = () => openSite(fromId);

  const list = document.getElementById('mvList');
  setHTML(list, '<p class="sub">Type at least two letters.</p>');
  // Typed into, so it waits for a pause rather than firing a query per
  // keystroke across 240 practices.
  let timer = null;
  document.getElementById('mvQ').addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const q = document.getElementById('mvQ').value.trim();
      if (q.length < 2) return setHTML(list, '<p class="sub">Type at least two letters.</p>');
      const r = await api.get('/api/sites?q=' + encodeURIComponent(q) + '&limit=12');
      const rows = (r.sites || []).filter((x) => x.id !== site.id);
      setHTML(list, rows.length
        ? rows.map((x) => `<li><b>${esc(x.name)}</b>
            <small>${esc(x.city || '')} ${esc(x.zip || '')} · ${esc(x.zone || 'unzoned')}</small>
            <div class="prow"><button class="btn blue sm" data-mvto="${x.id}">Move here</button></div></li>`).join('')
        : '<p class="sub">Nothing matched.</p>');
    }, 250);
  });

  list.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-mvto]');
    if (!b) return;
    b.disabled = true;
    try {
      const r = await api.post(`/api/providers/${providerId}/move`, { site_id: Number(b.dataset.mvto) });
      closeSheet();
      // Both ends changed: the practice losing the prescriber and the one
      // gaining them.
      for (const id of [fromId, Number(b.dataset.mvto)]) {
        document.dispatchEvent(new CustomEvent('site:changed', { detail: { id } }));
      }
      toast(`Moved to ${r.to}`);
    } catch (err) { toast(err.message); b.disabled = false; }
  });
}

async function openAddProvider(siteId) {
  const site = await api.get('/api/sites/' + siteId);
  openSheet(`<div class="eyebrow">${esc(site.name)}</div>
    <h3>Add ${T.a_contact} the list does not have</h3>
    <p class="sub">For somebody the office knows prescribes here and the
      spreadsheet has never mentioned. No claim volumes come with them, so
      they will not carry ${T.a_product} chip.</p>
    <label class="f"><span class="eyebrow">Name</span>
      <input id="apName" maxlength="120" placeholder="Reyes, Ana"></label>
    <div class="frow">
      <label class="f" style="flex:1 1 120px"><span class="eyebrow">Credential</span>
        <input id="apCred" maxlength="40" placeholder="MD, NP, PA"></label>
      <label class="f" style="flex:2 1 180px"><span class="eyebrow">Specialty</span>
        <input id="apSpec" maxlength="80" placeholder="Allergy &amp; Immunology"></label>
    </div>
    <label class="f"><span class="eyebrow">NPI (optional)</span>
      <input id="apNpi" maxlength="12" inputmode="numeric" placeholder="ten digits"></label>
    <p class="footnote" style="margin:-6px 0 0">Leave the NPI blank if you do not
      have it. With one, a later spreadsheet carrying the same ${T.contact} updates
      this row instead of adding a second copy.</p>
    <div class="sheet-actions" style="margin-top:16px">
      <button class="btn ghost" id="apBack">Back</button>
      <button class="btn blue" id="apSave">Add</button>
    </div>`);
  document.getElementById('apBack').onclick = () => openSite(siteId);
  document.getElementById('apSave').onclick = async (e) => {
    e.target.disabled = true;
    try {
      await api.post(`/api/sites/${site.id}/providers`, {
        name: document.getElementById('apName').value.trim(),
        credential: document.getElementById('apCred').value.trim() || null,
        specialty: document.getElementById('apSpec').value.trim() || null,
        npi: document.getElementById('apNpi').value.trim() || null,
      });
      closeSheet();
      document.dispatchEvent(new CustomEvent('site:changed', { detail: { id: siteId } }));
      toast('Added');
    } catch (err) { toast(err.message); e.target.disabled = false; }
  };
}

// --- what has been corrected -------------------------------------------------
//
// Five people read a practice name and it gets printed on things. One of them
// renaming it with no record is how an afternoon goes.
const EDIT_WORDS = {
  addr: 'street', zip: 'ZIP', lat: 'latitude', lng: 'longitude',
  site_id: 'practice', cadence_days: 'visit interval', best_window: 'best time',
  name_verified: 'name confirmed', active: 'on the list',
};

const editWord = (f) => EDIT_WORDS[f] || f;

async function loadEdits(siteId) {
  const box = document.getElementById('editList');
  if (!box) return;
  try {
    const rows = await api.get(`/api/sites/${siteId}/edits`);
    if (!rows.length) {
      return setHTML(box, '<p class="sub">Nothing here has been corrected by hand.</p>');
    }
    setHTML(box, `<ul class="roster">${rows.map((r) => {
      const who = r.subject === 'provider' && r.provider ? ` on ${esc(r.provider)}`
        : r.subject === 'contact' ? ' on a contact' : '';
      const from = r.old_value == null || r.old_value === '' ? 'blank' : `“${esc(r.old_value)}”`;
      const to = r.new_value == null || r.new_value === '' ? 'blank' : `“${esc(r.new_value)}”`;
      return `<li><b>${esc(editWord(r.field))}</b>${who} · ${from} → ${to}
        <small>${esc(r.edited_by || 'somebody')} · ${fmtDateTime(r.edited_at)}</small></li>`;
    }).join('')}</ul>`);
  } catch (e) { setHTML(box, `<p class="sub">${esc(e.message)}</p>`); }
}
