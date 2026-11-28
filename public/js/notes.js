// Click a thing, say what is wrong with it.
//
// Served only when the feature is switched on, and only useful to somebody
// who can see everybody's work — a manager. It adds one floating button and
// otherwise does nothing until that button is pressed.
//
// The output is the point. "The label on the ring-back box should say
// Incoming call" is worth ten times "the calls page has a wording problem",
// and the difference is entirely that the first one knows which element was
// meant. So every note carries the page, a selector, and — the part that
// actually survives a redesign — the words that were on the screen.

(() => {
  // Who the viewer is arrives asynchronously — common.js fills ME during
  // boot(), well after this script has been parsed. Checking the permission
  // at parse time asked a question nobody could answer yet and always got
  // "no", so the button never appeared for anybody. Wait for the answer.
  // Leaving a note is a write. It was gated on visits:read:all, which an
  // owner holds — so an owner, who is supposed to be able to change nothing,
  // could mark the app up. The read permission still decides who the feature
  // is *for*; a write permission decides who may use it.
  const allowed = () => typeof ME !== 'undefined' && ME && typeof can === 'function'
    && can('visits:read:all') && can('plan:write');

  let waited = 0;
  const waiting = setInterval(() => {
    waited += 1;
    if (typeof ME !== 'undefined' && ME) {
      clearInterval(waiting);
      if (allowed()) mount();
    } else if (waited > 60) {
      clearInterval(waiting);   // not signed in, or a page that never boots
    }
  }, 100);

  let ON = false;
  let hovered = null;
  let OPEN = 0;

  // ------------------------------------------------------------ pointing ---

  /**
   * A selector for the thing that was clicked.
   *
   * Good enough to find it again, not good enough to rely on: markup moves.
   * Ids first because they survive almost anything, then a class that looks
   * deliberate, then position. Stops at four levels — a longer path is more
   * likely to be wrong than useful.
   */
  function selectorFor(el) {
    const parts = [];
    let node = el;
    for (let depth = 0; node && node.nodeType === 1 && depth < 4; depth += 1) {
      if (node.id) { parts.unshift(`#${node.id}`); break; }
      let part = node.tagName.toLowerCase();
      // Never the add-on's own classes. nte-hot is the highlight this tool
      // paints on whatever is under the cursor, and it ended up inside the
      // recorded selector — a note describing the app's markup plus the
      // state of the thing that was recording it.
      const cls = [...node.classList].find((c) => !/^(on$|is-|has-|nte-)/.test(c));
      if (cls) part += `.${cls}`;
      else if (node.parentElement) {
        const sibs = [...node.parentElement.children].filter((c) => c.tagName === node.tagName);
        if (sibs.length > 1) part += `:nth-of-type(${sibs.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      node = node.parentElement;
    }
    return parts.join(' > ');
  }

  /**
   * What the thing said, as a person would describe it.
   *
   * Climbs when the clicked element has nothing to say. A click lands on
   * whatever is topmost, which is often a span holding a separator or an
   * icon — and a note labelled "·" is a note nobody can place. Three levels
   * up is enough to reach the row or heading that was meant, and not so far
   * that it swallows the whole page.
   */
  function words(el) {
    return (el.innerText || el.value || el.getAttribute('aria-label')
      || el.getAttribute('placeholder') || '').trim().replace(/\s+/g, ' ');
  }

  function labelFor(el) {
    let node = el;
    for (let up = 0; node && node.nodeType === 1 && up < 3; up += 1) {
      const said = words(node);
      if (said.length >= 3) return said.slice(0, 160);
      node = node.parentElement;
    }
    return words(el).slice(0, 160) || el.tagName.toLowerCase();
  }

  // ---------------------------------------------------------- the composer ---

  function compose(el) {
    close();
    const box = document.createElement('div');
    box.className = 'nte-compose';
    box.innerHTML = `
      <p class="nte-what">${esc(labelFor(el) || el.tagName.toLowerCase())}</p>
      <textarea id="nteText" rows="3" placeholder="What should change here?"
        aria-label="What should change here"></textarea>
      <div class="nte-acts">
        <button class="btn sm" id="nteSave">Save note</button>
        <button class="btn ghost sm" id="nteCancel">Cancel</button>
      </div>`;
    document.body.appendChild(box);

    const r = el.getBoundingClientRect();
    const top = Math.min(window.innerHeight - 190, r.bottom + 8);
    box.style.top = `${Math.max(8, top)}px`;
    box.style.left = `${Math.max(8, Math.min(window.innerWidth - 330, r.left))}px`;

    const area = document.getElementById('nteText');
    area.focus();
    const save = async () => {
      const note = area.value.trim();
      if (!note) { area.focus(); return; }
      try {
        await api.post('/api/notes', {
          page: location.pathname,
          selector: selectorFor(el),
          label: labelFor(el),
          note,
          viewport: window.innerWidth,
        });
        OPEN += 1;
        paintButton();
        toast('Noted.');
      } catch (e) { toast(e.message); }
      close();
    };
    document.getElementById('nteSave').onclick = save;
    document.getElementById('nteCancel').onclick = close;
    area.onkeydown = (e) => {
      if (e.key === 'Escape') close();
      // Ctrl/Cmd+Enter saves, because somebody marking up ten things in a row
      // should not have to reach for the mouse between each one.
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) save();
    };
  }

  function close() {
    document.querySelectorAll('.nte-compose').forEach((n) => n.remove());
  }

  // ------------------------------------------------------------- the mode ---

  function onMove(e) {
    if (!ON) return;
    const el = e.target;
    if (!el || el.closest('.nte-compose, .nte-bar, .nte-panel')) return;
    if (hovered === el) return;
    if (hovered) hovered.classList.remove('nte-hot');
    hovered = el;
    hovered.classList.add('nte-hot');
  }

  function onClick(e) {
    if (!ON) return;
    if (e.target.closest('.nte-compose, .nte-bar, .nte-panel')) return;
    // The page is live underneath; a click meant for a note must not also
    // submit a form or follow a link.
    e.preventDefault();
    e.stopPropagation();
    compose(e.target);
  }

  function setMode(on) {
    ON = on;
    document.body.classList.toggle('nte-on', ON);
    if (!ON) {
      close();
      if (hovered) { hovered.classList.remove('nte-hot'); hovered = null; }
    }
    paintButton();
  }

  // -------------------------------------------------------------- the list ---

  async function openPanel() {
    setMode(false);
    document.querySelectorAll('.nte-panel').forEach((n) => n.remove());
    const panel = document.createElement('div');
    panel.className = 'nte-panel';
    panel.innerHTML = '<p class="sub">Loading…</p>';
    document.body.appendChild(panel);

    const d = await api.get('/api/notes');
    OPEN = d.open;
    paintButton();
    panel.innerHTML = `
      <div class="nte-head">
        <strong>${plural(d.open, 'note')}</strong>
        <div>
          <button class="btn sm" id="nteCopy">Copy for Claude</button>
          <button class="btn ghost sm" id="nteClose">Close</button>
        </div>
      </div>
      ${d.notes.length ? `<div class="nte-list">${d.notes.map((n) => `
        <div class="nte-item ${n.status}">
          <div class="row-between">
            <span class="nte-page">${esc(n.page)}</span>
            <span>
              <button class="btn ghost sm" data-done="${n.id}">${
  n.status === 'done' ? 'Reopen' : 'Done'}</button>
              ${can('settings:write')
    ? `<button class="btn ghost sm" data-del="${n.id}">Delete</button>` : ''}
            </span>
          </div>
          ${n.label ? `<p class="nte-what">${esc(n.label)}</p>` : ''}
          <p class="nte-note">${esc(n.note)}</p>
          <small>${esc(n.who || '')}${n.viewport ? ` · ${n.viewport}px` : ''}</small>
        </div>`).join('')}</div>`
    : '<div class="empty"><p>Nothing noted yet. Press Mark up, then click anything.</p></div>'}`;

    document.getElementById('nteClose').onclick = () => panel.remove();
    document.getElementById('nteCopy').onclick = async () => {
      const { text: txt } = await api.get('/api/notes/export');
      try {
        await navigator.clipboard.writeText(txt);
        toast('Copied. Paste it into the chat.');
      } catch (e) {
        // Clipboard needs a secure context and permission, and neither is
        // guaranteed. Showing the text is a worse experience and always
        // works, which beats a button that silently does nothing.
        panel.innerHTML = `<div class="nte-head"><strong>Copy this</strong>
            <button class="btn ghost sm" id="nteClose2">Close</button></div>
          <textarea class="nte-dump" rows="18" readonly>${esc(txt)}</textarea>`;
        document.getElementById('nteClose2').onclick = () => panel.remove();
        panel.querySelector('.nte-dump').select();
      }
    };
    panel.querySelectorAll('button[data-done]').forEach((b) => {
      b.onclick = async () => {
        const reopening = b.textContent.trim() === 'Reopen';
        await api.patch(`/api/notes/${b.dataset.done}`,
          { status: reopening ? 'open' : 'done' });
        openPanel().catch(() => {});
      };
    });
    panel.querySelectorAll('button[data-del]').forEach((b) => {
      b.onclick = async () => {
        await api.del(`/api/notes/${b.dataset.del}`);
        openPanel().catch(() => {});
      };
    });
  }

  // ------------------------------------------------------------ the button ---

  function paintButton() {
    const bar = document.querySelector('.nte-bar');
    if (!bar) return;
    bar.querySelector('#nteToggle').textContent = ON ? 'Stop marking up' : 'Mark up';
    bar.querySelector('#nteToggle').setAttribute('aria-pressed', String(ON));
    const n = bar.querySelector('#nteCount');
    n.textContent = OPEN ? String(OPEN) : '';
    n.hidden = !OPEN;
  }

  function mount() {
    if (document.querySelector('.nte-bar')) return;
    const bar = document.createElement('div');
    bar.className = 'nte-bar';
    bar.innerHTML = `
      <button class="btn sm" id="nteToggle" aria-pressed="false">Mark up</button>
      <button class="btn ghost sm" id="nteList">Notes<span id="nteCount" hidden></span></button>`;
    document.body.appendChild(bar);
    document.getElementById('nteToggle').onclick = () => setMode(!ON);
    document.getElementById('nteList').onclick = () => openPanel().catch((e) => toast(e.message));

    document.addEventListener('mouseover', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && ON) setMode(false);
    });

    api.get('/api/notes').then((d) => { OPEN = d.open; paintButton(); }).catch(() => {});
  }

})();
