/**
 * Garage Drive — Tela de Login
 * - Animação de rede de partículas em canvas (cores da marca) no painel esquerdo
 * - Abas Entrar / Criar conta, medidor de senha e retorno para a rota de origem (?next=)
 */

const $ = (id) => document.getElementById(id);
const nextPath = new URLSearchParams(window.location.search).get('next') || '/';

// ---------------------------------------------------------------------------
// 1. Animação do painel esquerdo
// ---------------------------------------------------------------------------
function startNetworkAnimation(canvas) {
  const ctx = canvas.getContext('2d');
  const colors = ['#FE00CD', '#7142E8', '#2F88F3', '#00DEFE'];
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  let w = 0;
  let h = 0;
  let dpr = 1;
  let nodes = [];
  const pointer = { x: -9999, y: -9999 };

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    w = canvas.clientWidth;
    h = canvas.clientHeight;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const count = Math.round(Math.min(90, (w * h) / 14000));
    nodes = Array.from({ length: count }, () => ({
      x: Math.random() * w,
      y: Math.random() * h,
      vx: (Math.random() - 0.5) * 0.35,
      vy: (Math.random() - 0.5) * 0.35,
      r: Math.random() * 1.8 + 0.8,
      c: colors[Math.floor(Math.random() * colors.length)],
    }));
  }

  function frame() {
    ctx.clearRect(0, 0, w, h);
    const linkDist = 130;

    for (const n of nodes) {
      n.x += n.vx;
      n.y += n.vy;
      if (n.x < 0 || n.x > w) n.vx *= -1;
      if (n.y < 0 || n.y > h) n.vy *= -1;
      const dx = n.x - pointer.x;
      const dy = n.y - pointer.y;
      const d2 = dx * dx + dy * dy;
      if (d2 < 120 * 120) {
        n.x += dx * 0.012;
        n.y += dy * 0.012;
      }
    }

    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const a = nodes[i];
        const b = nodes[j];
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        if (dist < linkDist) {
          ctx.globalAlpha = (1 - dist / linkDist) * 0.28;
          ctx.strokeStyle = a.c;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(a.x, a.y);
          ctx.lineTo(b.x, b.y);
          ctx.stroke();
        }
      }
    }

    for (const n of nodes) {
      ctx.globalAlpha = 0.9;
      ctx.fillStyle = n.c;
      ctx.beginPath();
      ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    if (!reduceMotion) requestAnimationFrame(frame);
  }

  canvas.parentElement.addEventListener('pointermove', (e) => {
    const rect = canvas.getBoundingClientRect();
    pointer.x = e.clientX - rect.left;
    pointer.y = e.clientY - rect.top;
  });
  canvas.parentElement.addEventListener('pointerleave', () => {
    pointer.x = -9999;
    pointer.y = -9999;
  });
  window.addEventListener('resize', resize);
  resize();
  frame();
}

// ---------------------------------------------------------------------------
// 2. Abas e formulários
// ---------------------------------------------------------------------------
const tabs = document.querySelector('.auth-tabs');
const views = { login: $('form-login'), signup: $('form-signup'), done: $('signup-done') };

function showView(name) {
  Object.entries(views).forEach(([k, node]) => node.classList.toggle('hidden', k !== name));
  const isSignup = name === 'signup' || name === 'done';
  tabs.classList.toggle('signup', isSignup);
  $('tab-login').classList.toggle('active', !isSignup);
  $('tab-signup').classList.toggle('active', isSignup);
  $('tab-login').setAttribute('aria-selected', String(!isSignup));
  $('tab-signup').setAttribute('aria-selected', String(isSignup));
  const focusTarget = name === 'login' ? $('login-username') : name === 'signup' ? $('signup-name') : null;
  focusTarget?.focus();
}

function setAlert(id, message, kind = 'error') {
  const box = $(id);
  if (!message) {
    box.classList.add('hidden');
    return;
  }
  box.textContent = message;
  box.classList.toggle('attention', kind === 'attention');
  box.classList.remove('hidden');
}

function setLoading(btn, loading) {
  btn.classList.toggle('loading', loading);
  btn.disabled = loading;
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

function scorePassword(pw) {
  let score = 0;
  if (pw.length >= 8) score += 1;
  if (pw.length >= 12) score += 1;
  if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score += 1;
  if (/\d/.test(pw)) score += 1;
  if (/[^A-Za-z0-9]/.test(pw)) score += 1;
  return score;
}

$('tab-login').addEventListener('click', () => showView('login'));
$('tab-signup').addEventListener('click', () => showView('signup'));
document.querySelectorAll('[data-go]').forEach((btn) => btn.addEventListener('click', () => showView(btn.dataset.go)));

document.querySelectorAll('[data-toggle-pw]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const input = $(btn.dataset.togglePw);
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.textContent = show ? 'Ocultar' : 'Mostrar';
    btn.setAttribute('aria-label', show ? 'Ocultar senha' : 'Mostrar senha');
  });
});

$('signup-username').addEventListener('input', (e) => {
  const cleaned = e.target.value.toLowerCase().replace(/[^a-z0-9._-]/g, '');
  if (cleaned !== e.target.value) e.target.value = cleaned;
});

$('signup-password').addEventListener('input', (e) => {
  const pw = e.target.value;
  const score = scorePassword(pw);
  const levels = [
    { w: 8, c: '#B42342', t: 'Mínimo de 8 caracteres' },
    { w: 30, c: '#B42342', t: 'Fraca' },
    { w: 55, c: '#8A5200', t: 'Razoável' },
    { w: 78, c: '#2756B5', t: 'Boa' },
    { w: 100, c: '#187351', t: 'Forte' },
    { w: 100, c: '#187351', t: 'Muito forte' },
  ];
  const lvl = pw.length < 8 ? levels[0] : levels[Math.max(1, score)];
  $('pw-meter-fill').style.width = pw ? `${lvl.w}%` : '0';
  $('pw-meter-fill').style.background = lvl.c;
  $('pw-meter-label').textContent = lvl.t;
});

$('form-login').addEventListener('submit', async (e) => {
  e.preventDefault();
  setAlert('login-alert', '');
  const username = $('login-username').value.trim().toLowerCase();
  const password = $('login-password').value;
  if (!username || !password) {
    setAlert('login-alert', 'Preencha usuário e senha.');
    return;
  }
  const btn = $('btn-login');
  setLoading(btn, true);
  try {
    const { ok, status, data } = await postJson('/api/auth/login', { username, password, next: nextPath });
    if (ok) {
      window.location.replace(data.next || '/');
      return;
    }
    setAlert('login-alert', data.error || 'Não foi possível entrar.', status === 403 ? 'attention' : 'error');
    if (status === 401) $('login-password').select();
  } catch {
    setAlert('login-alert', 'Sem conexão com o servidor. Tente de novo.');
  } finally {
    setLoading(btn, false);
  }
});

$('form-signup').addEventListener('submit', async (e) => {
  e.preventDefault();
  setAlert('signup-alert', '');
  const body = {
    name: $('signup-name').value.trim(),
    username: $('signup-username').value.trim(),
    email: $('signup-email').value.trim(),
    password: $('signup-password').value,
  };
  if (!body.name || !body.username || !body.password) {
    setAlert('signup-alert', 'Preencha nome, usuário e senha.');
    return;
  }
  if (body.password.length < 8) {
    setAlert('signup-alert', 'A senha precisa ter pelo menos 8 caracteres.');
    return;
  }
  const btn = $('btn-signup');
  setLoading(btn, true);
  try {
    const { ok, data } = await postJson('/api/auth/signup', body);
    if (!ok) {
      setAlert('signup-alert', data.error || 'Não foi possível criar a conta.');
      return;
    }
    if (data.status === 'active') {
      window.location.replace('/');
      return;
    }
    $('form-signup').reset();
    $('pw-meter-fill').style.width = '0';
    $('login-username').value = body.username;
    showView('done');
  } catch {
    setAlert('signup-alert', 'Sem conexão com o servidor. Tente de novo.');
  } finally {
    setLoading(btn, false);
  }
});

// ---------------------------------------------------------------------------
// 3. Marca e modo de cadastro
// ---------------------------------------------------------------------------
async function loadBrand() {
  try {
    const res = await fetch('/api/public/brand');
    const brand = await res.json();
    if (brand.appName) {
      document.title = `Entrar — ${brand.appName}`;
      document.querySelectorAll('.app-name').forEach((n) => (n.textContent = brand.appName));
      $('auth-app-name-mobile').textContent = brand.appName;
    }
    if (brand.subtitle) $('auth-kicker').textContent = brand.subtitle;
    if (brand.googleLogin) {
      const google = `/api/auth/google/start?mode=login&next=${encodeURIComponent(nextPath)}`;
      document.querySelectorAll('[data-google-login]').forEach((n) => {
        n.classList.remove('hidden');
        if (n.tagName === 'A') n.href = google;
      });
    }
    if (brand.signupMode === 'closed') {
      $('tab-signup').classList.add('hidden');
      tabs.classList.add('hidden');
      document.querySelectorAll('.auth-switch').forEach((n) => n.classList.add('hidden'));
    } else if (brand.signupMode === 'open') {
      $('signup-subtitle').textContent = 'Você ganha um espaço pessoal só seu, pronto para usar.';
    }
  } catch {
    // mantém textos padrão
  }
}

// Retorno do login pelo Google com erro (/login?gerr=...)
const GOOGLE_ERRORS = {
  pending: ['Cadastro recebido. Assim que o administrador aprovar, é só entrar com o Google de novo.', 'attention'],
  disabled: ['Esta conta está desativada. Fale com o administrador.', 'error'],
  'no-account': ['Não existe conta para este e-mail do Google e o cadastro público está fechado. Peça acesso ao administrador.', 'attention'],
  'link-required': ['Já existe uma conta com este e-mail. Entre com usuário e senha e conecte o Google no menu da sua conta.', 'attention'],
  unverified: ['O Google não confirmou este e-mail. Use outra conta do Google.', 'error'],
  cancelled: ['Login com Google cancelado.', 'attention'],
  expired: ['O login com Google expirou. Tente de novo.', 'attention'],
  failed: ['Não foi possível entrar com o Google. Tente de novo.', 'error'],
  'disabled-google': ['O login com Google não está ativo neste servidor.', 'error'],
};

function showGoogleError() {
  const params = new URLSearchParams(window.location.search);
  const entry = GOOGLE_ERRORS[params.get('gerr')];
  if (!entry) return;
  setAlert('login-alert', entry[0], entry[1]);
  params.delete('gerr');
  const qs = params.toString();
  window.history.replaceState(null, '', `${window.location.pathname}${qs ? `?${qs}` : ''}`);
}

startNetworkAnimation($('auth-canvas'));
loadBrand();
showGoogleError();
if (window.location.hash === '#cadastro') showView('signup');
else $('login-username').focus();
