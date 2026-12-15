// Sign in / create account: Google button or a 6-digit code sent by email,
// plus accessible validation, keyboard tabs, and product demo media controls.
const $ = (s) => document.querySelector(s);
let mode = 'login';
let email = '';
let resendTimer = null;
let googleClientId = '';
let googleReady = false;

// ── Step visibility & focus management ───────────────────────────────────────
function show(step, focusTarget = null) {
  for (const id of ['stepStart', 'stepCode', 'stepPending']) {
    const el = $('#' + id);
    if (!el) continue;
    const active = id === step;
    el.classList.toggle('hidden', !active);
    el.hidden = !active;
  }
  message('');
  if (focusTarget) {
    const target = typeof focusTarget === 'string' ? $(focusTarget) : focusTarget;
    if (target) target.focus();
  }
}

function setHidden(el, hide) {
  if (!el) return;
  el.classList.toggle('hidden', hide);
  el.hidden = hide;
}

function message(text, ok) {
  const m = $('#msg');
  if (!m) return;
  m.textContent = text;
  m.className = 'msg' + (ok ? ' ok' : '') + (text ? '' : ' hidden');
  m.hidden = !text;
}

async function post(path, body) {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Something went wrong. Please try again.');
  return data;
}

// ── Accessible :user-invalid sync + ARIA error linking + fallback ──────────────
const linkError = (el, shown) => {
  const errorId = el.dataset.error;
  if (!errorId) return;
  const ids = (el.getAttribute('aria-describedby') || '')
    .split(/\s+/)
    .filter((id) => id && id !== errorId);
  if (shown) ids.push(errorId);
  if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
  else el.removeAttribute('aria-describedby');
};

const announcer = document.createElement('div');
announcer.setAttribute('aria-live', 'polite');
announcer.className = 'visually-hidden';
document.body.append(announcer);
let announceTimer = null;
let announcedField = null;

const spokenText = (node) => {
  const copy = node.cloneNode(true);
  copy.querySelectorAll('[aria-hidden="true"]').forEach((n) => n.remove());
  copy.querySelectorAll('[role="img"][aria-label]').forEach((n) => n.replaceWith(`${n.getAttribute('aria-label')}: `));
  return copy.textContent.replace(/\s+/g, ' ').trim();
};

const announceError = (el) => {
  const error = document.getElementById(el.dataset.error);
  if (!error) return;
  const label = el.labels?.[0] ? `${spokenText(el.labels[0])}: ` : '';
  clearTimeout(announceTimer);
  announcer.textContent = '';
  announcedField = el;
  announceTimer = setTimeout(() => {
    announcer.textContent = label + spokenText(error);
  }, 500);
};

const supportsUserInvalid = (() => {
  try { return CSS.supports('selector(:user-invalid)'); } catch { return false; }
})();
const dirtyState = new WeakMap();
const flagged = new WeakSet();
const announced = new WeakSet();

const applyFieldValidityMessage = (el) => {
  if (!el) return;
  if (el.id === 'email') {
    const val = el.value.trim();
    if (val && !/^\S+@\S+\.\S+$/.test(val)) {
      el.setCustomValidity('Enter an email address in the format you@company.com.');
    } else {
      el.setCustomValidity('');
    }
  } else if (el.id === 'name') {
    if (mode === 'register' && !el.value.trim()) {
      el.setCustomValidity('Enter your name.');
    } else {
      el.setCustomValidity('');
    }
  } else if (el.id === 'code') {
    if (el.value && !/^\d{6}$/.test(el.value)) {
      el.setCustomValidity('Enter the 6-digit numeric code.');
    } else {
      el.setCustomValidity('');
    }
  }
};

const syncAria = (el, announce = false) => {
  if (!el?.matches?.('input, select, textarea')) return;
  applyFieldValidityMessage(el);
  let invalid = false;
  if (supportsUserInvalid) {
    invalid = el.matches(':user-invalid');
  } else {
    const st = dirtyState.get(el);
    invalid = Boolean(st?.hasBlurred && !el.validity.valid);
    el.classList.toggle('user-invalid-fallback', invalid);
    el.classList.toggle('user-valid-fallback', Boolean(st?.hasBlurred && el.validity.valid));
  }

  if (invalid) {
    if (announce && !announced.has(el)) {
      announceError(el);
      announced.add(el);
    }
    el.setAttribute('aria-invalid', 'true');
    linkError(el, true);
    flagged.add(el);
  } else if (flagged.has(el) || el.getAttribute('aria-invalid') !== 'true') {
    el.setAttribute('aria-invalid', 'false');
    linkError(el, false);
    flagged.delete(el);
    announced.delete(el);
    if (announcedField === el) {
      clearTimeout(announceTimer);
      announcer.textContent = '';
    }
  }
};

document.querySelectorAll('input, select, textarea').forEach((el) => syncAria(el));

document.addEventListener('blur', (e) => {
  const el = e.target;
  if (!el?.matches?.('input, select, textarea')) return;
  if (!supportsUserInvalid) {
    const st = dirtyState.get(el) || { hasInteracted: false, hasBlurred: false };
    st.hasBlurred = true;
    dirtyState.set(el, st);
  }
  syncAria(el, true);
}, true);

document.addEventListener('input', (e) => {
  const el = e.target;
  if (!el?.matches?.('input, select, textarea')) return;
  applyFieldValidityMessage(el);
  if (!supportsUserInvalid) {
    const st = dirtyState.get(el) || { hasInteracted: false, hasBlurred: false };
    st.hasInteracted = true;
    dirtyState.set(el, st);
  }
  if (el.hasAttribute('aria-invalid')) syncAria(el);
});

document.addEventListener('invalid', (e) => {
  const el = e.target;
  if (!supportsUserInvalid) {
    dirtyState.set(el, { hasInteracted: true, hasBlurred: true });
  }
  announced.add(el);
  syncAria(el);
}, true);

// ── Keyboard tablist helper ──────────────────────────────────────────────────
function wireTablist(tablistEl, onActivate) {
  if (!tablistEl) return;
  const tabs = Array.from(tablistEl.querySelectorAll('[role="tab"]'));
  tabs.forEach((tab, idx) => {
    tab.addEventListener('click', () => onActivate(tab, tabs));
    tab.addEventListener('keydown', (e) => {
      let nextIdx = -1;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = tabs.length - 1;
      if (nextIdx >= 0) {
        e.preventDefault();
        tabs[nextIdx].focus();
        onActivate(tabs[nextIdx], tabs);
      }
    });
  });
}

// ── Google & auth mode ───────────────────────────────────────────────────────
function renderGoogleOption() {
  const box = $('#googleBox');
  const gBtn = $('#googleBtn');
  const fbBtn = $('#googleFallbackBtn');
  const fbText = $('#googleFallbackText');
  const orText = $('#googleOrText');
  if (!box) return;

  if (orText) orText.textContent = mode === 'register' ? 'or sign up with email' : 'or use your email';
  if (fbText) fbText.textContent = mode === 'register' ? 'Sign up with Google' : 'Sign in with Google';

  if (googleReady && googleClientId && window.google?.accounts?.id) {
    setHidden(fbBtn, true);
    if (gBtn) {
      gBtn.innerHTML = '';
      google.accounts.id.renderButton(gBtn, {
        theme: 'outline',
        size: 'large',
        text: mode === 'register' ? 'signup_with' : 'continue_with',
        shape: 'rectangular',
        width: 320,
      });
    }
    setHidden(box, false);
  } else {
    if (gBtn) gBtn.innerHTML = '';
    setHidden(fbBtn, false);
    setHidden(box, false);
  }

  box.classList.remove('is-anim');
  void box.offsetWidth;
  box.classList.add('is-anim');
}

function setMode(m) {
  mode = m;
  document.querySelectorAll('.tabs [role="tab"]').forEach((t) => {
    const selected = t.dataset.mode === m;
    t.classList.toggle('active', selected);
    t.setAttribute('aria-selected', selected ? 'true' : 'false');
    t.tabIndex = selected ? 0 : -1;
  });

  const isRegister = m === 'register';
  setHidden($('#nameRow'), !isRegister);
  const nameInput = $('#name');
  if (nameInput) {
    nameInput.required = isRegister;
    if (!isRegister) {
      nameInput.setCustomValidity('');
      nameInput.setAttribute('aria-invalid', 'false');
      nameInput.classList.remove('user-invalid-fallback', 'user-valid-fallback');
      linkError(nameInput, false);
    }
  }
  $('#sendBtn').textContent = isRegister ? 'Create account with email' : 'Send code';

  const wTitle = $('#welcomeTitle');
  const wSub = $('#welcomeSub');
  if (wTitle) wTitle.textContent = isRegister ? 'Create your account' : 'Welcome back';
  if (wSub) {
    wSub.textContent = isRegister
      ? 'Sign up via Google or email to launch campaigns'
      : 'Sign in to your campaign dashboard';
  }

  renderGoogleOption();
  window.dispatchEvent(new CustomEvent('higrev:auth-mode', { detail: { mode: m } }));
  message('');
}

wireTablist($('.tabs[role="tablist"]'), (tab) => {
  if (tab.dataset.mode) setMode(tab.dataset.mode);
});

if ($('#googleFallbackBtn')) {
  $('#googleFallbackBtn').onclick = () => {
    if (googleReady && googleClientId) return;
    message(
      mode === 'register'
        ? 'Google sign-up is not configured on the server yet (missing GOOGLE_CLIENT_ID). Enter your name and email below to create your account.'
        : 'Google sign-in is not configured on the server yet. Enter your email below to get a 6-digit code.'
    );
  };
}

// ── Auth submission flows ────────────────────────────────────────────────────
function afterLogin(r) {
  if (r.status === 'pending') return show('stepPending', '#pendingStepTitle');
  location.href = '/';
}

function startResendCountdown() {
  let left = 60;
  const btn = $('#resendBtn');
  btn.disabled = true;
  clearInterval(resendTimer);
  const tick = () => {
    btn.textContent = left > 0 ? `Send a new code (${left}s)` : 'Send a new code';
    btn.disabled = left > 0;
    if (left-- <= 0) clearInterval(resendTimer);
  };
  tick();
  resendTimer = setInterval(tick, 1000);
}

async function requestCode() {
  const r = await post('/api/auth/otp/request', { email, mode, name: $('#name').value.trim() });
  $('#sentTo').textContent = email;
  setHidden($('#consoleNote'), r.via !== 'console');
  show('stepCode', '#code');
  const codeInput = $('#code');
  codeInput.value = '';
  codeInput.setCustomValidity('');
  codeInput.setAttribute('aria-invalid', 'false');
  codeInput.classList.remove('user-invalid-fallback', 'user-valid-fallback');
  linkError(codeInput, false);
  startResendCountdown();
}

$('#emailForm').onsubmit = async (e) => {
  e.preventDefault();
  const emailInput = $('#email');
  const nameInput = $('#name');
  emailInput.value = emailInput.value.trim().toLowerCase();
  email = emailInput.value;

  applyFieldValidityMessage(nameInput);
  applyFieldValidityMessage(emailInput);

  if (!$('#emailForm').checkValidity()) {
    const firstInvalid = $('#emailForm').querySelector(':invalid');
    if (firstInvalid) {
      syncAria(firstInvalid);
      firstInvalid.focus();
    }
    message(
      mode === 'register' && !nameInput.value.trim()
        ? 'Enter your name.'
        : 'Enter a valid email address.'
    );
    return;
  }

  const btn = $('#sendBtn');
  btn.disabled = true;
  try {
    await requestCode();
  } catch (err) {
    message(err.message);
  } finally {
    btn.disabled = false;
  }
};

$('#code').oninput = (e) => {
  if (e.isComposing) return;
  e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6);
  applyFieldValidityMessage(e.target);
  syncAria(e.target);
  if (e.target.value.length === 6) $('#codeForm').requestSubmit();
};

$('#codeForm').onsubmit = async (e) => {
  e.preventDefault();
  const codeInput = $('#code');
  applyFieldValidityMessage(codeInput);
  if (!$('#codeForm').checkValidity()) {
    syncAria(codeInput);
    codeInput.focus();
    return message('Enter the 6-digit code.');
  }
  const btn = $('#verifyBtn');
  btn.disabled = true;
  try {
    afterLogin(await post('/api/auth/otp/verify', { email, code: codeInput.value }));
  } catch (err) {
    message(err.message);
  } finally {
    btn.disabled = false;
  }
};

$('#resendBtn').onclick = async () => {
  try {
    await requestCode();
    message('A new code is on its way.', true);
  } catch (err) {
    message(err.message);
  }
};
$('#backBtn').onclick = () => show('stepStart', '#email');
$('#pendingBack').onclick = () => {
  setMode('login');
  show('stepStart', '#email');
};

async function onGoogle(resp) {
  try {
    afterLogin(await post('/api/auth/google', { credential: resp.credential }));
  } catch (err) {
    message(err.message);
  }
}

function loadGoogle(clientId) {
  googleClientId = clientId;
  const s = document.createElement('script');
  s.src = 'https://accounts.google.com/gsi/client';
  s.async = true;
  s.onload = () => {
    google.accounts.id.initialize({ client_id: clientId, callback: onGoogle, ux_mode: 'popup' });
    googleReady = true;
    renderGoogleOption();
  };
  document.head.appendChild(s);
}

// ── Product showcase video tabs & native <dialog> demo modal ─────────────────
const VIDEO_META = {
  walkthrough: {
    src: '/media/demo-walkthrough.mp4',
    title: 'Product Walkthrough',
    desc: 'Product walkthrough demonstrating template selection, CSV contact upload with automatic opt-in and WhatsApp verification filtering, campaign launch, and live delivery/read/click reporting.',
  },
  carousel: {
    src: '/media/demo-carousel.mp4',
    title: 'Carousel Campaigns',
    desc: 'Visual demonstration of creating and sending multi-card WhatsApp carousel templates with product images, pricing variables, and tracked website call-to-action buttons.',
  },
};

let activeVideoKey = 'walkthrough';

function pausePanelVideos() {
  for (const v of [$('#walkthroughVideo'), $('#carouselVideo')]) {
    if (v && !v.paused) v.pause();
  }
}

function activateShowcaseTab(selectedTab, tabs) {
  const targetPanelId = selectedTab.dataset.panel;
  pausePanelVideos();

  tabs.forEach((t) => {
    const on = t === selectedTab;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', on ? 'true' : 'false');
    t.tabIndex = on ? 0 : -1;
  });

  document.querySelectorAll('.showcase-panel').forEach((panel) => {
    panel.hidden = panel.id !== targetPanelId;
  });

  if (selectedTab.dataset.video) {
    activeVideoKey = selectedTab.dataset.video;
    const activeVideo = $(`#${targetPanelId} video`);
    if (activeVideo && activeVideo.preload === 'none') {
      activeVideo.preload = 'metadata';
      activeVideo.load();
    }
  }
}

wireTablist($('.showcase-tabs'), activateShowcaseTab);

const demoDialog = $('#demoDialog');
const modalVideo = $('#modalDemoVideo');
const modalDesc = $('#modalDemoDesc');

function setModalVideo(key) {
  pausePanelVideos();
  const meta = VIDEO_META[key] || VIDEO_META.walkthrough;
  activeVideoKey = key in VIDEO_META ? key : 'walkthrough';

  document.querySelectorAll('.demo-dialog-tab').forEach((t) => {
    const on = t.dataset.videoSrc === meta.src;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', on ? 'true' : 'false');
    t.tabIndex = on ? 0 : -1;
  });

  if (modalDesc) modalDesc.textContent = meta.desc;
  if (modalVideo) {
    const sourceEl = modalVideo.querySelector('source');
    const currentSrc = sourceEl ? sourceEl.getAttribute('src') : modalVideo.currentSrc;
    if (currentSrc !== meta.src) {
      modalVideo.pause();
      if (sourceEl) sourceEl.setAttribute('src', meta.src);
      else modalVideo.src = meta.src;
      modalVideo.load();
    }
  }
}

if (demoDialog) {
  // Fallback for browsers without Invoker Commands (command="show-modal" / "close")
  if (!('commandForElement' in HTMLButtonElement.prototype)) {
    $('#openDemoModalBtn')?.addEventListener('click', () => {
      setModalVideo(activeVideoKey);
      demoDialog.showModal();
    });
    $('#mobileWatchDemoBtn')?.addEventListener('click', () => {
      setModalVideo(activeVideoKey);
      demoDialog.showModal();
    });
    $('#closeDemoDialogBtn')?.addEventListener('click', () => demoDialog.close());
  } else {
    $('#openDemoModalBtn')?.addEventListener('click', () => setModalVideo(activeVideoKey));
    $('#mobileWatchDemoBtn')?.addEventListener('click', () => setModalVideo(activeVideoKey));
  }

  // Fallback for browsers without <dialog closedby="any">
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const outside = (e) => {
      const r = demoDialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    demoDialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e); });
    demoDialog.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e)) demoDialog.close(); });
  }

  demoDialog.addEventListener('close', () => {
    if (modalVideo && !modalVideo.paused) modalVideo.pause();
    demoDialog.returnValue = '';
  });

  wireTablist($('.demo-dialog-switch'), (tab) => {
    const key = tab.dataset.videoSrc?.includes('carousel') ? 'carousel' : 'walkthrough';
    setModalVideo(key);
  });
}

// ── Init ─────────────────────────────────────────────────────────────────────
(async () => {
  setMode('login');
  const me = await fetch('/api/auth/me');
  if (me.ok) return (location.href = '/');
  const cfg = await fetch('/api/auth/config').then((r) => r.json()).catch(() => ({}));
  if (typeof cfg.userCount === 'number' || typeof cfg.activeUsers === 'number') {
    window.dispatchEvent(new CustomEvent('higrev:user-count', { detail: { count: cfg.activeUsers ?? cfg.userCount } }));
  }
  if (cfg.firstUser) {
    setMode('register');
    setHidden($('#firstNote'), false);
    if (!cfg.local) {
      $('#firstNote').innerHTML = 'No accounts yet. The first (admin) account must be created on the computer running the app: open <b>http://localhost:3000</b> there.';
    }
  }
  if (cfg.googleClientId) loadGoogle(cfg.googleClientId);
})();
