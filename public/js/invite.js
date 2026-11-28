const token = new URLSearchParams(location.search).get('token') || '';

// An invite is single use. Coming back to the link afterwards is the common
// case — people bookmark it, or add it to their home screen — so say what to do
// instead of showing a password form that cannot work.
function spent(headline) {
  document.getElementById('f').hidden = true;
  document.querySelector('.footnote').hidden = true;
  setText(document.querySelector('.sub'), 'This link has already been used.');
  setHTML(document.getElementById('msg'), '<div class="err">' + headline + '</div>' +
    '<p style="margin:14px 0 0"><a class="btn blue" style="width:100%;display:block;' +
    'text-align:center;box-sizing:border-box" href="/login">Go to sign in</a></p>');
}

if (!token) {
  spent('This link is missing its invite code. If you have already set a password, just sign in.');
} else {
  api.get('/api/invite/check?token=' + encodeURIComponent(token))
    .then((r) => {
      if (r && r.valid === false) {
        spent('This invite has already been used, or it has expired. ' +
          'Sign in with the password you chose. If you never set one, ask your manager to send a new invite.');
      }
    })
    .catch(() => {});
}
document.getElementById('pw').addEventListener('input', (e) => {
  const n = Math.min(100, Math.round(e.target.value.length / 18 * 100));
  document.getElementById('bar').style.width = n + '%';
});
document.getElementById('f').addEventListener('submit', async (e) => {
  e.preventDefault();
  const pw = document.getElementById('pw').value, pw2 = document.getElementById('pw2').value;
  const msg = document.getElementById('msg');
  if (pw !== pw2) { setHTML(msg, '<div class="err">The two passwords do not match.</div>'); return; }
  const btn = document.getElementById('go');
  btn.disabled = true; setText(btn, 'Setting…');
  try {
    await api.post('/api/invite/accept', { token, password: pw });
    location.href = '/';
  } catch (err) {
    setHTML(msg, '<div class="err">' + esc(err.message) + '</div>');
    btn.disabled = false; setText(btn, 'Set password');
  }
});
