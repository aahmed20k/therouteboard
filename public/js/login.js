const params = new URLSearchParams(location.search);

// If the database has no accounts at all, say so plainly. Otherwise a fresh
// deployment where the bootstrap variables were missing or the password was too
// short is indistinguishable from mistyping your password.
api.get('/api/needs-setup').then((r) => {
  if (!r || !r.needs_setup) return;
  setHTML(document.getElementById('msg'), '<div class="err"><strong>No account exists yet.</strong> Set ' +
    '<code>BOOTSTRAP_EMAIL</code> and <code>BOOTSTRAP_PASSWORD</code> ' +
    '(at least 10 characters) in your host\'s environment settings and redeploy. ' +
    'The first account is created on the next start.</div>');
}).catch(() => {});
document.getElementById('f').addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = document.getElementById('go');
  btn.disabled = true; setText(btn, 'Signing in…');
  setHTML(document.getElementById('msg'), '');
  try {
    await api.post('/api/login', {
      email: document.getElementById('email').value.trim(),
      password: document.getElementById('pw').value,
    });
    location.href = params.get('next') || '/';
  } catch (err) {
    setHTML(document.getElementById('msg'), '<div class="err">' + esc(err.message) + '</div>');
    btn.disabled = false; setText(btn, 'Sign in');
  }
});
