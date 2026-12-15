// Interactive 4-step HigREV product tour animation for the login/signup left panel.
(() => {
  const stage = document.getElementById('hrStage');
  const stepsWrap = document.getElementById('hrSteps');
  if (!stage || !stepsWrap) return;

  const scenes = Array.from(stage.querySelectorAll('.hr-scene'));
  const stepBtns = Array.from(stepsWrap.querySelectorAll('.hr-step'));
  const tourSub = document.getElementById('hrTourSub');
  const stageBadge = document.getElementById('hrStageBadge');
  const liveLabel = document.getElementById('avLiveLabel');
  const usersPill = document.getElementById('hrUsersPill');
  const userCountEl = document.getElementById('hrUserCount');
  const usersTagEl = document.getElementById('hrUsersTag');

  // Scene 0 elements
  const cursor0 = document.getElementById('hrCursor0');
  const tplFeatured = document.getElementById('hrTplFeatured');
  const useTplBtn = document.getElementById('hrUseTplBtn');

  // Scene 1 elements
  const cursor1 = document.getElementById('hrCursor1');
  const startBtn = document.getElementById('hrStartBtn');
  const startLabel = document.getElementById('hrStartLabel');
  const launchToast = document.getElementById('hrLaunchToast');

  // Scene 2 elements
  const badgeDel = document.getElementById('hrBadgeDel');
  const badgeRead = document.getElementById('hrBadgeRead');
  const waTicks = document.getElementById('hrWaTicks');
  const carouselTrack = document.getElementById('hrCarouselTrack');

  // Scene 3 elements
  const ringFg = document.getElementById('hrRingFg');
  const ringPct = document.getElementById('hrRingPct');
  const statSending = document.getElementById('hrStatSending');
  const statSent = document.getElementById('hrStatSent');
  const statDel = document.getElementById('hrStatDel');
  const statRead = document.getElementById('hrStatRead');
  const statClicks = document.getElementById('hrStatClicks');
  const feedRows = Array.from(document.querySelectorAll('#hrFeed .hr-feed-row'));

  const RING_CIRCUMFERENCE = 2 * Math.PI * 22; // r=22 -> 138.23
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const SCENES = [
    {
      badge: 'Workspace',
      sub: 'Pick a Meta-approved template and personalize your campaign in seconds.',
      duration: 4600,
      enter: runScene0,
      reset: resetScene0,
    },
    {
      badge: 'Campaign Launch',
      sub: 'Smart opt-in filtering skips STOP contacts automatically before sending.',
      duration: 4800,
      enter: runScene1,
      reset: resetScene1,
    },
    {
      badge: 'Meta Cloud API',
      sub: 'Deliver 20% OFF offers and swipeable product carousels directly in WhatsApp.',
      duration: 5400,
      enter: runScene2,
      reset: resetScene2,
    },
    {
      badge: 'Live Dispatch Engine',
      sub: 'Watch deliveries, reads & link clicks happen live with Token-Bucket pacing.',
      duration: 5400,
      enter: runScene3,
      reset: resetScene3,
    },
  ];

  let activeIndex = 0;
  let timers = [];
  let rafIds = [];
  let advanceTimer = null;
  let remainingMs = SCENES[0].duration;
  let stepStartedAt = 0;
  let isPaused = false;

  function later(fn, ms) {
    const id = setTimeout(fn, ms);
    timers.push(id);
    return id;
  }

  function clearScheduled() {
    while (timers.length) clearTimeout(timers.pop());
    while (rafIds.length) cancelAnimationFrame(rafIds.pop());
    if (advanceTimer) {
      clearTimeout(advanceTimer);
      advanceTimer = null;
    }
  }

  function animateValue(el, from, to, duration, suffix = '', formatLocale = false) {
    if (!el) return;
    const render = (v) => `${formatLocale ? v.toLocaleString('en-US') : v}${suffix}`;
    if (reducedMotion || duration <= 0) {
      el.textContent = render(to);
      return;
    }
    const start = performance.now();
    const step = (now) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      const val = Math.round(from + (to - from) * eased);
      el.textContent = render(val);
      if (t < 1) {
        rafIds.push(requestAnimationFrame(step));
      }
    };
    rafIds.push(requestAnimationFrame(step));
  }

  function moveCursorTo(cursor, targetEl, sceneEl) {
    if (!cursor) return;
    if (!targetEl || !sceneEl) {
      cursor.classList.add('is-moving');
      return;
    }
    const sRect = sceneEl.getBoundingClientRect();
    const tRect = targetEl.getBoundingClientRect();
    if (!sRect.width || !tRect.width) {
      cursor.classList.add('is-moving');
      return;
    }
    const cLeft = parseFloat(getComputedStyle(cursor).left) || 0;
    const cTop = parseFloat(getComputedStyle(cursor).top) || 0;
    const targetX = tRect.left - sRect.left + tRect.width * 0.52;
    const targetY = tRect.top - sRect.top + tRect.height * 0.52;
    cursor.style.transform = `translate(${Math.round(targetX - cLeft)}px, ${Math.round(targetY - cTop)}px)`;
    cursor.classList.add('is-moving');
  }

  // ── Scene 0: Template selection ────────────────────────
  function resetScene0() {
    if (cursor0) {
      cursor0.classList.remove('is-moving', 'is-clicking');
      cursor0.style.transform = '';
    }
    if (tplFeatured) tplFeatured.classList.remove('is-selected');
    if (useTplBtn) useTplBtn.classList.remove('is-clicked');
  }

  function runScene0() {
    resetScene0();
    if (reducedMotion) {
      if (tplFeatured) tplFeatured.classList.add('is-selected');
      return;
    }
    later(() => {
      moveCursorTo(cursor0, useTplBtn, scenes[0]);
    }, 550);
    later(() => {
      if (tplFeatured) tplFeatured.classList.add('is-selected');
    }, 1050);
    later(() => {
      if (cursor0) cursor0.classList.add('is-clicking');
      if (useTplBtn) useTplBtn.classList.add('is-clicked');
    }, 1650);
    later(() => {
      if (useTplBtn) useTplBtn.classList.remove('is-clicked');
    }, 1950);
  }

  // ── Scene 1: Review & Launch ───────────────────────────
  function resetScene1() {
    if (cursor1) {
      cursor1.classList.remove('is-moving', 'is-clicking');
      cursor1.style.transform = '';
    }
    if (startBtn) startBtn.classList.remove('is-clicked');
    if (startLabel) startLabel.textContent = 'START CAMPAIGN';
    if (launchToast) launchToast.classList.remove('is-visible');
  }

  function runScene1() {
    resetScene1();
    if (reducedMotion) {
      if (startLabel) startLabel.textContent = 'CAMPAIGN STARTED';
      if (launchToast) launchToast.classList.add('is-visible');
      return;
    }
    later(() => {
      moveCursorTo(cursor1, startBtn, scenes[1]);
    }, 650);
    later(() => {
      if (cursor1) cursor1.classList.add('is-clicking');
      if (startBtn) startBtn.classList.add('is-clicked');
    }, 1650);
    later(() => {
      if (startBtn) startBtn.classList.remove('is-clicked');
      if (startLabel) startLabel.textContent = 'CAMPAIGN STARTED';
      if (launchToast) launchToast.classList.add('is-visible');
    }, 1950);
  }

  // ── Scene 2: Delivery + WhatsApp Carousel ──────────────
  function resetScene2() {
    if (badgeDel) badgeDel.classList.remove('is-visible');
    if (badgeRead) badgeRead.classList.remove('is-visible');
    if (waTicks) waTicks.classList.remove('is-read');
    if (carouselTrack) carouselTrack.style.transform = 'translateX(0%)';
  }

  function runScene2() {
    resetScene2();
    if (reducedMotion) {
      if (badgeDel) badgeDel.classList.add('is-visible');
      if (badgeRead) badgeRead.classList.add('is-visible');
      if (waTicks) waTicks.classList.add('is-read');
      return;
    }
    later(() => {
      if (badgeDel) badgeDel.classList.add('is-visible');
    }, 650);
    later(() => {
      if (carouselTrack) carouselTrack.style.transform = 'translateX(-100%)';
    }, 1750);
    later(() => {
      if (badgeRead) badgeRead.classList.add('is-visible');
      if (waTicks) waTicks.classList.add('is-read');
    }, 2200);
    later(() => {
      if (carouselTrack) carouselTrack.style.transform = 'translateX(-200%)';
    }, 3400);
  }

  // ── Scene 3: Live Analytics ────────────────────────────
  function resetScene3() {
    if (ringFg) ringFg.style.strokeDashoffset = String(RING_CIRCUMFERENCE);
    if (ringPct) ringPct.textContent = '0%';
    if (statSending) statSending.textContent = '0';
    if (statSent) statSent.textContent = '0';
    if (statDel) statDel.textContent = '0';
    if (statRead) statRead.textContent = '0';
    if (statClicks) statClicks.textContent = '0';
    feedRows.forEach((row) => row.classList.remove('is-visible'));
  }

  function runScene3() {
    resetScene3();
    const targetPct = 94;
    const targetOffset = RING_CIRCUMFERENCE * (1 - targetPct / 100);

    if (reducedMotion) {
      if (ringFg) ringFg.style.strokeDashoffset = String(targetOffset);
      if (ringPct) ringPct.textContent = `${targetPct}%`;
      if (statSending) statSending.textContent = '284';
      if (statSent) statSent.textContent = '284';
      if (statDel) statDel.textContent = '278';
      if (statRead) statRead.textContent = '216';
      if (statClicks) statClicks.textContent = '92';
      feedRows.forEach((row) => row.classList.add('is-visible'));
      return;
    }

    later(() => {
      if (ringFg) ringFg.style.strokeDashoffset = String(targetOffset);
      animateValue(ringPct, 0, targetPct, 1300, '%');
      animateValue(statSending, 0, 284, 1100);
      animateValue(statSent, 0, 284, 1100);
      animateValue(statDel, 0, 278, 1250);
      animateValue(statRead, 0, 216, 1350);
      animateValue(statClicks, 0, 92, 1450);
    }, 220);

    feedRows.forEach((row, idx) => {
      later(() => row.classList.add('is-visible'), 650 + idx * 550);
    });
  }

  // ── Scene switching & timer management ─────────────────
  function scheduleAdvance(delay) {
    if (reducedMotion) return;
    clearTimeout(advanceTimer);
    remainingMs = delay;
    stepStartedAt = performance.now();
    advanceTimer = setTimeout(() => {
      goToScene((activeIndex + 1) % SCENES.length);
    }, delay);
  }

  function goToScene(index) {
    clearScheduled();
    SCENES.forEach((s, i) => {
      if (i !== index) s.reset();
    });

    activeIndex = index;
    const cfg = SCENES[index];

    scenes.forEach((el, i) => el.classList.toggle('active', i === index));
    stepBtns.forEach((btn, i) => {
      btn.classList.remove('active');
      if (i === index) {
        btn.style.setProperty('--step-duration', `${cfg.duration}ms`);
        void btn.offsetWidth; // restart CSS progress bar animation cleanly
        btn.classList.add('active');
      }
    });

    if (stageBadge) stageBadge.textContent = cfg.badge;
    if (tourSub) {
      tourSub.style.opacity = '0';
      later(() => {
        tourSub.textContent = cfg.sub;
        tourSub.style.opacity = '1';
      }, 150);
    }

    cfg.enter();
    if (!isPaused) {
      scheduleAdvance(cfg.duration);
    } else {
      remainingMs = cfg.duration;
    }
  }

  function setPaused(paused) {
    if (reducedMotion || isPaused === paused) return;
    isPaused = paused;
    stage.classList.toggle('is-paused', paused);
    stepsWrap.classList.toggle('is-paused', paused);

    if (paused) {
      clearTimeout(advanceTimer);
      advanceTimer = null;
      const elapsed = performance.now() - stepStartedAt;
      remainingMs = Math.max(400, remainingMs - elapsed);
    } else {
      scheduleAdvance(remainingMs);
    }
  }

  stepBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.step);
      if (!Number.isNaN(idx)) goToScene(idx);
    });
  });

  stage.addEventListener('mouseenter', () => setPaused(true));
  stage.addEventListener('mouseleave', () => setPaused(false));
  stepsWrap.addEventListener('mouseenter', () => setPaused(true));
  stepsWrap.addEventListener('mouseleave', () => setPaused(false));
  document.addEventListener('visibilitychange', () => setPaused(document.hidden));

  function syncAuthMode(mode) {
    const isSignup = mode === 'register';
    if (usersPill) usersPill.classList.toggle('is-signup-highlight', isSignup);
    if (usersTagEl) usersTagEl.textContent = isSignup ? 'Sign Up via Google' : 'Google Sign-In Ready';
    if (liveLabel) liveLabel.textContent = isSignup ? 'CREATE ACCOUNT · GOOGLE SIGN-UP' : 'FEATURE SPOTLIGHT · LIVE DISPATCH';
  }

  window.addEventListener('higrev:auth-mode', (e) => {
    syncAuthMode(e?.detail?.mode);
  });

  window.addEventListener('higrev:user-count', (e) => {
    const n = Number(e?.detail?.count);
    if (Number.isFinite(n) && n > 0 && userCountEl) {
      const displayTarget = Math.max(1164, n);
      userCountEl.textContent = `${displayTarget.toLocaleString('en-US')}+`;
    }
  });

  if (userCountEl) {
    animateValue(userCountEl, 980, 1164, 1200, '+', true);
  }

  const initialMode = document.querySelector('.tab.active')?.dataset?.mode || 'login';
  syncAuthMode(initialMode);

  goToScene(0);
})();
