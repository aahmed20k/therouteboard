// The first email to a practice.
//
// Pick a practice, read the draft, edit it, copy it. The wording underneath is
// the talk track's sibling — a setting a manager edits once, with blanks the
// app fills per practice. Nothing here writes prose; there is no model in this
// app. What it does is stop somebody retyping the same six paragraphs forty
// times and getting the eleventh wrong.

let TEMPLATE = null;
let CURRENT = null;

const $ = (id) => document.getElementById(id);

// ------------------------------------------------------- picking a practice ---

let searchTimer = null;

async function search() {
  const q = $('eQ').value.trim();
  const hits = $('eHits');
  if (q.length < 2) { hits.hidden = true; setHTML(hits, ''); return; }
  let list = [];
  try {
    list = (await api.get(`/api/sites?q=${encodeURIComponent(q)}&limit=10`)).sites || [];
  } catch (e) { return; }
  hits.hidden = false;
  setHTML(hits, list.length ? list.map((s) => `
    <button class="qrow" data-pick="${s.id}">
      <span class="nm"><strong>${esc(tidyName(s.name))}</strong>
        <span class="where">${esc([s.addr, s.city, s.zone].filter(Boolean).join(' · '))}</span></span>
      <span class="tel">write</span>
    </button>`).join('')
    : '<p class="sub" style="padding:12px">Nothing matches that.</p>');
}

async function pick(siteId) {
  const d = await api.get(`/api/intro-email/${siteId}`);
  CURRENT = d;
  $('eHits').hidden = true;
  $('eQ').value = '';
  $('eDraft').hidden = false;
  setText($('eName'), tidyName(d.site.name));
  setText($('eWho'), [d.site.city, d.site.contact ? `to ${d.site.contact}` : 'no contact name yet']
    .filter(Boolean).join(' · '));
  $('eSubject').value = d.subject;
  $('eBody').value = d.body;

  // The thing that decides whether this is fit to send. A draft that still
  // says PLACEHOLDER is one that dodges the question every practice asks.
  const gaps = $('eGaps');
  if (d.placeholders.length) {
    gaps.hidden = false;
    setHTML(gaps, `<p><b>Not ready to send.</b> ${d.placeholders.length} thing${
      d.placeholders.length === 1 ? '' : 's'} in here nobody has answered yet:</p>
      <ul class="roster">${d.placeholders.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>
      <p>Fill them into the wording below once and every draft after this has them.</p>`);
  } else {
    gaps.hidden = true;
  }
  $('eDraft').scrollIntoView({ block: 'nearest' });
}

// ------------------------------------------------------------- the wording ---

function renderTemplate() {
  if (!TEMPLATE) return;
  $('tSubject').value = TEMPLATE.subject || '';
  setHTML($('tBlocks'), (TEMPLATE.blocks || []).map((b, i) => `
    <label class="f"><span class="eyebrow">${esc(b.title || `Section ${i + 1}`)}</span>
      <textarea data-block="${i}" rows="4">${esc(b.body || '')}</textarea></label>`).join(''));
  setHTML($('tTherapy'), Object.entries(TEMPLATE.therapy_blocks || {}).map(([code, text]) => `
    <label class="f"><span class="eyebrow">${esc(code)}</span>
      <textarea data-therapy="${esc(code)}" rows="3">${esc(text || '')}</textarea></label>`).join(''));
}

function renderFields(fields) {
  setHTML($('tFields'), Object.entries(fields || {}).map(([k, why]) =>
    `<span class="chip b" title="${esc(why)}">{${esc(k)}}</span>`).join(''));
}

function collectTemplate() {
  return {
    subject: $('tSubject').value,
    blocks: (TEMPLATE.blocks || []).map((b, i) => ({
      ...b,
      body: (document.querySelector(`[data-block="${i}"]`) || {}).value || '',
    })),
    therapy_blocks: Object.fromEntries(
      [...document.querySelectorAll('[data-therapy]')]
        .map((el) => [el.dataset.therapy, el.value])
    ),
  };
}

async function loadTemplate() {
  const r = await api.get('/api/intro-email/template');
  TEMPLATE = r.template;
  if (can('settings:write')) {
    $('eTpl').hidden = false;
    renderTemplate();
    renderFields(r.fields);
    setText($('tNote'), r.is_default
      ? 'This is the wording it came with — nobody has changed it yet.' : '');
  }
}

// ------------------------------------------------------------------ wiring ---

document.addEventListener('click', async (e) => {
  const p = e.target.closest('[data-pick]');
  if (p) return pick(Number(p.dataset.pick)).catch((err) => toast(err.message));

  if (e.target.closest('#eCopy')) {
    const text = `Subject: ${$('eSubject').value}\n\n${$('eBody').value}`;
    try {
      await navigator.clipboard.writeText(text);
      toast('Copied — paste it into your email');
    } catch (err) {
      // Clipboard access is refused in some browsers unless the page is
      // focused, and on an old iOS it does not exist at all. Selecting the
      // text is the fallback that always works.
      $('eBody').focus();
      $('eBody').select();
      toast('Could not copy for you — the email is selected, so copy it yourself');
    }
    return;
  }

  if (e.target.closest('#tSave')) {
    try {
      const r = await api.put('/api/intro-email/template', collectTemplate());
      TEMPLATE = r.template;
      setText($('tNote'), 'Saved. Every draft from now on uses this.');
      if (CURRENT) await pick(CURRENT.site.id);
    } catch (err) { toast(err.message); }
    return;
  }

  if (e.target.closest('#tReset')) {
    // Clearing the saved wording is what puts the original back: the endpoint
    // hands over the built-in one whenever nothing is stored.
    try {
      const r = await api.get('/api/intro-email/template?original=1');
      TEMPLATE = r.template;
      renderTemplate();
      setText($('tNote'), 'That is the original wording — save it to keep it.');
    } catch (err) { toast(err.message); }
  }
});

(async function init() {
  if (!await boot()) return;
  $('eQ').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => search().catch(() => {}), 250);
  });
  await loadTemplate().catch(() => {});
  // Opened from a practice card: /email?site=123
  const want = Number(new URLSearchParams(location.search).get('site'));
  if (want) await pick(want).catch(() => {});
  else $('eQ').focus();
}());
