(() => {
  const form = document.getElementById('login-form');
  const errBox = document.getElementById('login-error');
  const btn = document.getElementById('login-btn');
  const totpWrap = document.getElementById('totp-wrap');

  function showErr(msg) {
    errBox.textContent = msg;
    errBox.classList.remove('hidden');
  }

  // Consulta si 2FA esta habilitado o si ya hay sesion valida
  fetch('/api/auth/info')
    .then((r) => r.json())
    .then((info) => {
      if (info.authenticated && info.authEnabled) {
        window.location.href = '/';
        return;
      }
      if (!info.authEnabled) {
        window.location.href = '/';
        return;
      }
      if (info.requires2fa) {
        totpWrap.classList.remove('hidden');
        document.getElementById('login-totp').required = true;
      }
    })
    .catch(() => {});

  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    errBox.classList.add('hidden');
    btn.disabled = true;
    btn.textContent = 'Verificando...';

    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'BinanceBotUI',
        },
        body: JSON.stringify({
          username: document.getElementById('login-user').value.trim(),
          password: document.getElementById('login-pass').value,
          totpCode: document.getElementById('login-totp').value.trim(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || 'No se pudo iniciar sesión.');
      }
      window.location.href = '/';
    } catch (err) {
      showErr(err.message);
      btn.disabled = false;
      btn.textContent = 'Entrar al panel';
    }
  });
})();
