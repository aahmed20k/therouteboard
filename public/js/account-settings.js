// Manage → Data: the parts of the app that belong to one particular business.
//
// The words it uses, the debrief's wording and extra questions, competitors,
// product lines, time zone, long-day mileage and who to ring for help. Each
// is a small form saved on its own, so one mistake does not hold the rest up.
//
// Loaded after manage.js, on the Manage page only. Everything is guarded by
// the element it fills, so a missing section is a no-op rather than an error.

(function accountSettings() {
  const $ = (id) => document.getElementById(id);
  if (!$('wordsForm') && !$('lineEditor') && !$('tzZone')) return;

  let ACC = null;
  const lines = (v) => (Array.isArray(v) ? v : []).join('\n');
  const unlines = (v) => String(v || '').split(/\n|,/).map((x) => x.trim()).filter(Boolean);

  async function busy(btn, fn) {
    if (btn) btn.disabled = true;
    try { await fn(); } catch (e) { toast(e.message); } finally { if (btn) btn.disabled = false; }
  }

  // ---------------------------------------------------------------- words --
  const WORD_ROWS = [
    ['office', 'The places reps visit', 'office', 'offices'],
    ['contact', 'The people on your list', 'contact', 'contacts'],
    ['referral', 'What you hope they send you', 'lead', 'leads'],
    ['product', 'What you sell, by line', 'product line', 'product lines'],
  ];

  function paintWords() {
    const el = $('wordsForm');
    if (!el) return;
    const l = ACC.labels || {};
    setHTML(el, `${WORD_ROWS.map(([k, what, one, many]) => `<div class="row2">
        <label class="f"><span class="eyebrow">${esc(what)} — one</span>
          <input data-word="${k}" data-n="one" maxlength="40" value="${esc((l[k] || {}).one || one)}"
            placeholder="${esc(one)}"></label>
        <label class="f"><span class="eyebrow">and more than one</span>
          <input data-word="${k}" data-n="many" maxlength="40" value="${esc((l[k] || {}).many || many)}"
            placeholder="${esc(many)}"></label>
      </div>`).join('')}
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn blue" type="button" id="btnWordsSave">Save words</button>
        <button class="btn ghost" type="button" id="btnWordsReset">Back to the plain ones</button>
      </div>
      <p class="footnote">Screens pick the new words up the next time they load.</p>`);
  }

  async function saveWords(reset) {
    const body = {};
    if (!reset) {
      document.querySelectorAll('[data-word]').forEach((i) => {
        body[i.dataset.word] = body[i.dataset.word] || {};
        body[i.dataset.word][i.dataset.n] = i.value.trim();
      });
    }
    await api.put('/api/account/labels', body);
    toast('Words saved — reloading');
    setTimeout(() => location.reload(), 600);
  }

  // -------------------------------------------------------------- debrief --
  const Q_ROWS = [
    ['questions', 'met_who', 'Who they met'], ['questions', 'went', 'How it went'],
    ['questions', 'caller_info', "Whether the caller's info was right"],
    ['questions', 'unanswered', 'Questions they could not answer'],
    ['questions', 'next_step', 'Next step'], ['questions', 'visit_type', 'Kind of visit'],
    ['questions', 'booked', 'What they booked'], ['questions', 'no_move', 'Why it did not move'],
  ];
  const OPT_GROUPS = [
    ['met_who', 'Who they met'], ['next_step', 'Next step'], ['booked', 'What they booked'],
    ['no_move', 'Why it did not move'], ['visit_type', 'Kind of visit'], ['went', 'How it went'],
  ];
  const QUAL_ROWS = [
    ['in_house', 'Qualifying: done in-house?'], ['in_house_short', '  short form'],
    ['in_house_detail', '  which products'],
    ['wait', 'Qualifying: how far out booked?'], ['wait_short', '  short form'],
    ['sends_to', 'Qualifying: who they send to'], ['sends_to_short', '  short form'],
    ['forced_out', 'Qualifying: what forces it out?'], ['forced_out_short', '  short form'],
  ];

  function paintDebrief() {
    const el = $('debriefForm');
    if (!el) return;
    const d = ACC.debrief || {};
    const def = ACC.debrief_defaults || {};
    const input = (group, key, label, value, ph) => `<label class="f"><span class="eyebrow">${esc(label)}</span>
      <input data-dgroup="${esc(group)}" data-dkey="${esc(key)}" maxlength="120"
        value="${esc(value)}" placeholder="${esc(ph || '')}"></label>`;
    setHTML(el, `
      <div class="eyebrow">The questions</div>
      <div class="setgrid">${Q_ROWS.map(([g, k, l]) =>
    input(g, k, l, (d.questions || {})[k] || '', ((def.questions || {})[k]))).join('')}</div>
      ${OPT_GROUPS.map(([g, l]) => `<div class="eyebrow" style="margin-top:12px">Answers: ${esc(l)}</div>
        <div class="setgrid">${Object.keys((def.options || {})[g] || {}).map((k) =>
    input(`options.${g}`, k, withTerms(((def.options || {})[g] || {})[k] || k), ((d.options || {})[g] || {})[k] || '',
      ((def.options || {})[g] || {})[k])).join('')}</div>`).join('')}
      <div class="eyebrow" style="margin-top:12px">The four qualifying questions</div>
      <div class="setgrid">${QUAL_ROWS.map(([k, l]) =>
    input('qualify', k, l.trim(), (d.qualify || {})[k] || '', ((def.qualify || {})[k]))).join('')}</div>
      <button class="btn blue" type="button" id="btnDebriefSave">Save the wording</button>`);
  }

  function readDebrief() {
    const out = { questions: {}, options: {}, qualify: {} };
    document.querySelectorAll('[data-dgroup]').forEach((i) => {
      const g = i.dataset.dgroup;
      if (g.startsWith('options.')) {
        const og = g.slice(8);
        out.options[og] = out.options[og] || {};
        out.options[og][i.dataset.dkey] = i.value.trim();
      } else {
        out[g][i.dataset.dkey] = i.value.trim();
      }
    });
    return out;
  }

  // ------------------------------------------------------ extra questions --
  let EXTRA = [];
  function paintExtra() {
    const el = $('extraForm');
    if (!el) return;
    setHTML(el, `${EXTRA.length ? EXTRA.map((q, i) => `<div class="lineedit" data-xi="${i}">
        <div class="row2">
          <label class="f"><span class="eyebrow">Question</span>
            <input data-x="label" maxlength="120" value="${esc(q.label)}"></label>
          <label class="f"><span class="eyebrow">Answered by</span>
            <select data-x="type">
              <option value="text"${q.type === 'text' ? ' selected' : ''}>Typing</option>
              <option value="choice"${q.type === 'choice' ? ' selected' : ''}>Picking one</option>
            </select></label>
        </div>
        <label class="f"${q.type === 'choice' ? '' : ' hidden'}><span class="eyebrow">Answers to pick from, one per line</span>
          <textarea data-x="options" rows="3">${esc(lines(q.options))}</textarea></label>
        <button class="link" type="button" data-xdel="${i}">Remove this question</button>
      </div>`).join('') : '<p class="sub">None yet.</p>'}
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">
        <button class="btn ghost" type="button" id="btnExtraAdd"${EXTRA.length >= 10 ? ' disabled' : ''}>Add a question</button>
        <button class="btn blue" type="button" id="btnExtraSave">Save questions</button>
      </div>`);
  }
  function readExtra() {
    return [...document.querySelectorAll('#extraForm [data-xi]')].map((row) => ({
      key: (EXTRA[Number(row.dataset.xi)] || {}).key || '',
      label: row.querySelector('[data-x="label"]').value.trim(),
      type: row.querySelector('[data-x="type"]').value,
      options: unlines(row.querySelector('[data-x="options"]').value),
    }));
  }

  // ---------------------------------------------------------- competitors --
  function paintRivals() {
    const el = $('rivalsForm');
    if (!el) return;
    const c = ACC.competitors || {};
    setHTML(el, `
      <label class="f"><span class="eyebrow">Competitors by name, one per line</span>
        <textarea id="rvNames" rows="8">${esc(lines(c.names))}</textarea></label>
      <label class="f"><span class="eyebrow">Words that mark any competitor</span>
        <textarea id="rvWords" rows="3" placeholder="e.g. SUPPLY, DISTRIBUTION">${esc(lines(c.words))}</textarea>
        <small class="sub">An organisation whose name contains one of these counts as a
        competitor even if it is not listed above.</small></label>
      <label class="f"><span class="eyebrow">Words that mark a hospital or health system</span>
        <textarea id="rvHosp" rows="3">${esc(lines(c.hospital_words))}</textarea></label>
      <button class="btn blue" type="button" id="btnRivalsSave">Save competitors</button>
      <p class="footnote">Your own company's name is never treated as a competitor.</p>`);
  }

  // -------------------------------------------------- time zone and help --
  async function paintCompany() {
    if ($('tzZone')) {
      $('tzZone').value = ACC.timezone_saved || '';
      $('tzZone').placeholder = ACC.timezone || 'America/New_York';
      let zones = [];
      try { zones = Intl.supportedValuesOf('timeZone').filter((z) => /^America\/|^Pacific\/Honolulu|^Europe\/|^Australia\//.test(z)); } catch (e) { zones = []; }
      setHTML($('tzList'), zones.map((z) => `<option value="${esc(z)}"></option>`).join(''));
      setText($('tzNote'), ACC.timezone_saved
        ? `In use: ${ACC.timezone}.`
        : `Not set here, so the server's setting is used: ${ACC.timezone}.`);
      try {
        const all = await api.get('/api/settings');
        const routing = (all.find((r) => r.key === 'routing') || {}).value || {};
        $('routeLongDay').value = routing.long_day_miles || 120;
      } catch (e) { /* the field stays empty */ }
    }
    if ($('hcOn')) $('hcOn').checked = !!ACC.healthcare;
    if ($('npiSection')) $('npiSection').hidden = !ACC.healthcare;
    if ($('supName')) {
      const s = ACC.support || {};
      $('supName').value = s.name || '';
      $('supRole').value = s.role || '';
      $('supTel').value = s.tel || '';
    }
  }

  // -------------------------------------------------------- product lines --
  let LINE_ROWS = [];
  function paintLines() {
    const el = $('lineEditor');
    if (!el) return;
    if (!LINE_ROWS.length) { setHTML(el, `<p class="sub">No ${T.products} yet.</p>`); return; }
    setHTML(el, LINE_ROWS.map((l) => `<div class="lineedit" data-line="${esc(l.code)}">
      <div class="row-between">
        <b>${esc(l.name)}</b>
        <span class="sub">${l.providers ? `${countOf(l.providers, 'contact')} on it` : 'nothing imported on it'}${
  l.active ? '' : ' · switched off'}</span>
      </div>
      <div class="setgrid">
        <label class="f"><span class="eyebrow">Name</span>
          <input data-lf="name" maxlength="60" value="${esc(l.name)}"></label>
        <label class="f"><span class="eyebrow">In a sentence</span>
          <input data-lf="label" maxlength="40" value="${esc(l.label || '')}" placeholder="${esc(String(l.name).toLowerCase())}"></label>
        <label class="f"><span class="eyebrow">Short form</span>
          <input data-lf="abbr" maxlength="16" value="${esc(l.abbr || '')}"></label>
        <label class="f"><span class="eyebrow">Order</span>
          <input data-lf="sort_order" type="number" step="1" value="${Number(l.sort_order) || 0}"></label>
      </div>
      <div class="setgrid">
        <label class="f"><span class="eyebrow">Products on this line</span>
          <textarea data-lf="products" rows="3">${esc(lines(l.products))}</textarea></label>
        <label class="f"><span class="eyebrow">Other names in an import</span>
          <textarea data-lf="aliases" rows="3">${esc(lines(l.aliases))}</textarea></label>
        <label class="f"><span class="eyebrow">Specialties that buy it</span>
          <textarea data-lf="markers" rows="3">${esc(lines(l.markers))}</textarea></label>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
        <label class="cb"><input type="checkbox" data-lf="active"${l.active ? ' checked' : ''}>
          <span>We sell this</span></label>
        <button class="btn blue sm" type="button" data-linesave="${esc(l.code)}">Save</button>
        <button class="link" type="button" data-linedel="${esc(l.code)}">Remove</button>
      </div>
    </div>`).join(''));
  }

  function readLine(code) {
    const row = document.querySelector(`[data-line="${code}"]`);
    const v = (k) => row.querySelector(`[data-lf="${k}"]`);
    return {
      name: v('name').value.trim(),
      label: v('label').value.trim(),
      abbr: v('abbr').value.trim(),
      sort_order: Number(v('sort_order').value),
      products: unlines(v('products').value),
      aliases: unlines(v('aliases').value),
      markers: unlines(v('markers').value),
      active: v('active').checked,
    };
  }

  async function loadLines() {
    if (!$('lineEditor')) return;
    LINE_ROWS = await api.get('/api/therapies');
    paintLines();
  }

  // ------------------------------------------------------------- wiring --
  document.addEventListener('click', (e) => {
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.id === 'btnWordsSave') busy(t, () => saveWords(false));
    else if (t.id === 'btnWordsReset') busy(t, () => saveWords(true));
    else if (t.id === 'btnDebriefSave') {
      busy(t, async () => {
        await api.put('/api/account/debrief', { ...readDebrief(), extra: EXTRA });
        toast('Wording saved');
      });
    } else if (t.id === 'btnExtraAdd') {
      EXTRA = readExtra().concat([{ key: '', label: '', type: 'text', options: [] }]);
      paintExtra();
    } else if (t.dataset && t.dataset.xdel !== undefined) {
      EXTRA = readExtra().filter((_, i) => i !== Number(t.dataset.xdel));
      paintExtra();
    } else if (t.id === 'btnExtraSave') {
      busy(t, async () => {
        const r = await api.put('/api/account/debrief', { ...readDebrief(), extra: readExtra() });
        EXTRA = (r.debrief && r.debrief.extra) || [];
        paintExtra();
        toast('Questions saved');
      });
    } else if (t.id === 'btnRivalsSave') {
      busy(t, async () => {
        const r = await api.put('/api/account/competitors', {
          names: unlines($('rvNames').value),
          words: unlines($('rvWords').value),
          hospital_words: unlines($('rvHosp').value),
        });
        toast(`Competitors saved · ${countOf(r.rescored || 0, 'office')} rescored`);
      });
    } else if (t.id === 'btnTzSave') {
      busy(t, async () => {
        await api.put('/api/account/timezone', { zone: $('tzZone').value.trim() || null });
        await api.put('/api/settings/routing', { long_day_miles: Number($('routeLongDay').value) });
        ACC = await api.get('/api/account');
        paintCompany();
        toast('Saved');
      });
    } else if (t.id === 'btnSupSave') {
      busy(t, async () => {
        await api.put('/api/account/support', {
          name: $('supName').value, role: $('supRole').value, tel: $('supTel').value,
        });
        toast('Saved');
      });
    } else if (t.closest('#btnLineAdd')) {
      const name = window.prompt(`Name of the new ${T.product}`);
      if (!name || !name.trim()) return;
      busy(t.closest('#btnLineAdd'), async () => {
        await api.post('/api/therapies', { name: name.trim() });
        await loadLines();
        if (typeof loadTherapies === 'function') await loadTherapies();
        toast('Added');
      });
    } else if (t.dataset && t.dataset.linesave) {
      const code = t.dataset.linesave;
      busy(t, async () => {
        await api.put(`/api/therapies/${encodeURIComponent(code)}`, readLine(code));
        await loadLines();
        if (typeof loadTherapies === 'function') await loadTherapies();
        toast('Saved');
      });
    } else if (t.dataset && t.dataset.linedel) {
      const code = t.dataset.linedel;
      const l = LINE_ROWS.find((x) => x.code === code) || {};
      if (!window.confirm(l.providers
        ? `${l.name} has ${countOf(l.providers, 'contact')} on it, so it will be switched off rather than deleted.`
        : `Remove ${l.name}?`)) return;
      busy(t, async () => {
        const r = await api.del(`/api/therapies/${encodeURIComponent(code)}`);
        await loadLines();
        if (typeof loadTherapies === 'function') await loadTherapies();
        toast(r.switched_off ? 'Switched off' : 'Removed');
      });
    }
  });
  document.addEventListener('change', (e) => {
    const t = e.target;
    if (t && t.id === 'hcOn') {
      api.put('/api/account/healthcare', { on: t.checked }).then(() => {
        ACC.healthcare = t.checked;
        if ($('npiSection')) $('npiSection').hidden = !t.checked;
        toast(t.checked ? 'Healthcare mode on' : 'Healthcare mode off');
      }).catch((err) => { t.checked = !t.checked; toast(err.message); });
      return;
    }
    if (t && t.dataset && t.dataset.x === 'type') {
      const box = t.closest('[data-xi]').querySelector('[data-x="options"]').closest('label');
      box.hidden = t.value !== 'choice';
    }
  });

  (async () => {
    try {
      ACC = await api.get('/api/account');
      EXTRA = ((ACC.debrief || {}).extra || []).slice();
      paintWords();
      paintDebrief();
      paintExtra();
      paintRivals();
      await paintCompany();
      await loadLines();
    } catch (e) {
      // Not a manager, or the server is down: the sections say Loading…, and
      // the rest of the page carries on.
    }
  })();
}());
