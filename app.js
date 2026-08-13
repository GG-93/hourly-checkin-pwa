/* Hourly Check-In — v3
 *
 * Merges v1 (Grok) + v2 (Claude) and fixes v2 regressions.
 *
 * Kept from v1
 * ------------
 * Working 4-question hourly prompt, clock in/out with break-pause,
 * copy / download / Web Share summary, valid manifest + service worker,
 * and a dueAt-aligned setTimeout so the prompt still fires if the 1s
 * ticker is throttled while the tab is technically visible.
 *
 * Kept from v2
 * ------------
 * Absolute epoch deadline (`day.dueAt`) persisted on every mutation.
 * Clocked-out remainder is frozen as `day.remainingMs` (may be negative
 * so a backlog survives a break) and re-anchored on the next clock-in.
 * A 1s ticker plus visibilitychange / focus / pageshow compares the
 * saved deadline to Date.now(), so an overdue hour fires on reopen.
 * End Day is non-destructive (stamps `endedAt`); clocking back in
 * confirms and reopens. Past days live under Settings. Notifications
 * prefer ServiceWorkerRegistration.showNotification (iOS).
 *
 * Fixed vs v2
 * -----------
 * onWake no longer does state = load() — that raced with window.confirm
 * (focus/visibility fires while the dialog is open) and discarded the
 * in-flight clock-in onto a detached day object. Reload only on the
 * storage event from another tab. confirm() always re-reads state.today
 * afterwards. openPrompt is idempotent (no per-wake focus steal).
 */
(() => {
  'use strict';

  const HOUR_MS = 60 * 60 * 1000;
  const SNOOZE_MS = 5 * 60 * 1000;
  const STORAGE_KEY = 'hourly-checkin-v1'; // shared so v1/v2 data migrates
  const SCHEMA_VERSION = 3;
  const TICK_MS = 1000;

  const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

  const $ = (id) => document.getElementById(id);

  const els = {
    headerDate: $('header-date'),
    statusPill: $('status-pill'),
    employeeName: $('employee-name'),
    totalTime: $('total-time'),
    dayEndedBanner: $('day-ended-banner'),
    dayEndedWhen: $('day-ended-when'),
    clockBtn: $('clock-btn'),
    sessionSub: $('session-sub'),
    countdownWrap: $('countdown-wrap'),
    countdownLabel: $('countdown-label'),
    countdownValue: $('countdown-value'),
    countdownBar: $('countdown-bar'),
    countdownFoot: $('countdown-foot'),
    overdueAlert: $('overdue-alert'),
    openPromptBtn: $('open-prompt-btn'),
    notifyBtn: $('notify-btn'),
    notifyBtn2: $('notify-btn-2'),
    notifyStatus: $('notify-status'),
    testNotifyBtn: $('test-notify-btn'),
    installBtn: $('install-btn'),
    iosHint: $('ios-hint'),
    endDayBtn: $('end-day-btn'),
    sessionList: $('session-list'),
    sessionCount: $('session-count'),
    entryList: $('entry-list'),
    entryCount: $('entry-count'),
    settingsCard: $('settings-card'),
    historyList: $('history-list'),
    historyCount: $('history-count'),
    exportAllBtn: $('export-all-btn'),
    resetBtn: $('reset-btn'),
    promptModal: $('prompt-modal'),
    promptKicker: $('prompt-kicker'),
    promptForm: $('prompt-form'),
    qAccomplished: $('q-accomplished'),
    qGoal: $('q-goal'),
    qRating: $('q-rating'),
    qComplex: $('q-complex'),
    qComplexNote: $('q-complex-note'),
    complexityNoteField: $('complexity-note-field'),
    ratingGroup: $('rating-group'),
    promptError: $('prompt-error'),
    snoozeBtn: $('snooze-btn'),
    summaryModal: $('summary-modal'),
    summaryKicker: $('summary-kicker'),
    summaryText: $('summary-text'),
    copyBtn: $('copy-btn'),
    downloadBtn: $('download-btn'),
    shareBtn: $('share-btn'),
    archiveBtn: $('archive-btn'),
    toast: $('toast'),
  };

  let state = emptyState();
  let tickId = 0;
  let hourTimerId = 0;
  let toastId = 0;
  let deferredInstall = null;
  let promptOpen = false;
  let viewingHistoryKey = null;
  let swRegistration = null;
  let suppressWake = 0;
  let lastSessionSig = null;
  let lastEntrySig = null;
  let lastHistorySig = null;

  const isIOS = /iP(hone|ad|od)/i.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  function isStandalone() {
    return Boolean(
      (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches)
      || navigator.standalone
    );
  }

  /* ------------------------------------------------------------------ state */

  function emptyDay() {
    return {
      date: todayKey(),
      employeeName: '',
      sessions: [],
      entries: [],
      /** Epoch ms of the next prompt. Live only while clocked in. */
      dueAt: null,
      /** Frozen countdown while clocked out. Negative = already overdue. */
      remainingMs: HOUR_MS,
      snoozeUntil: 0,
      lastNotifiedHour: 0,
      endedAt: null,
      reopenCount: 0,
    };
  }

  function emptyState() {
    return {
      v: SCHEMA_VERSION,
      employeeName: '',
      today: emptyDay(),
      history: {},
    };
  }

  function uid() {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  function todayKey(d = new Date()) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function parseKey(key) {
    const [y, m, d] = String(key).split('-').map(Number);
    return new Date(y, (m || 1) - 1, d || 1);
  }

  function formatLongDate(key) {
    const d = parseKey(key);
    return `${WEEKDAYS[d.getDay()]}, ${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
  }

  function formatShortDate(key) {
    const d = parseKey(key);
    return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  }

  function formatTime(ms) {
    return new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }

  function formatHMS(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  function formatHumanDuration(ms) {
    const total = Math.max(0, Math.round(ms / 60000));
    const h = Math.floor(total / 60);
    const m = total % 60;
    if (h === 0) return `${m}m`;
    if (m === 0) return `${h}h`;
    return `${h}h ${m}m`;
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  /* ---------------------------------------------------------------- storage */

  function normalizeDay(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    // Test the raw payload: emptyDay() supplies a default remainingMs, so this
    // has to be decided before the defaults are merged in.
    const hadDeadline = typeof source.dueAt === 'number' || typeof source.remainingMs === 'number';
    const day = { ...emptyDay(), ...source };
    day.sessions = Array.isArray(day.sessions)
      ? day.sessions.filter((s) => s && typeof s.clockIn === 'number')
      : [];
    day.entries = Array.isArray(day.entries) ? day.entries : [];
    day.snoozeUntil = Number(day.snoozeUntil) || 0;
    day.lastNotifiedHour = Number(day.lastNotifiedHour) || 0;
    day.reopenCount = Number(day.reopenCount) || 0;
    day.endedAt = typeof day.endedAt === 'number' ? day.endedAt : null;
    if (typeof day.date !== 'string') day.date = todayKey();

    if (!hadDeadline) {
      // v1 day: rebuild the deadline from accumulated worked time.
      const now = Date.now();
      const gained = workedMs(day, now) - lastEntryWorkedMs(day);
      const remaining = HOUR_MS - gained;
      if (isClockedIn(day)) {
        day.dueAt = now + remaining;
        day.remainingMs = null;
      } else {
        day.dueAt = null;
        day.remainingMs = remaining;
      }
    }
    // Exactly one of the two is live at any time.
    if (isClockedIn(day)) {
      if (typeof day.dueAt !== 'number') {
        day.dueAt = Date.now() + (typeof day.remainingMs === 'number' ? day.remainingMs : HOUR_MS);
      }
      day.remainingMs = null;
    } else {
      if (typeof day.remainingMs !== 'number') {
        day.remainingMs = typeof day.dueAt === 'number' ? day.dueAt - Date.now() : HOUR_MS;
      }
      day.dueAt = null;
    }
    return day;
  }

  function load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return emptyState();
      const parsed = JSON.parse(raw);
      const next = emptyState();
      next.employeeName = typeof parsed.employeeName === 'string' ? parsed.employeeName : '';
      next.today = normalizeDay(parsed.today);
      if (parsed.history && typeof parsed.history === 'object') {
        Object.keys(parsed.history).forEach((key) => {
          const day = parsed.history[key];
          if (day && typeof day === 'object') {
            next.history[key] = {
              ...emptyDay(),
              ...day,
              date: day.date || key,
              sessions: Array.isArray(day.sessions) ? day.sessions : [],
              entries: Array.isArray(day.entries) ? day.entries : [],
            };
          }
        });
      }
      return next;
    } catch (err) {
      console.warn('Could not read saved data; starting fresh.', err);
      return emptyState();
    }
  }

  function save() {
    try {
      state.v = SCHEMA_VERSION;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (err) {
      showToast('Could not save — this browser may be out of storage.');
      console.warn(err);
    }
  }

  /* ------------------------------------------------------------- time model */

  function isClockedIn(day = state.today) {
    const last = day.sessions[day.sessions.length - 1];
    return Boolean(last && last.clockOut == null);
  }

  function currentSession(day = state.today) {
    const last = day.sessions[day.sessions.length - 1];
    return last && last.clockOut == null ? last : null;
  }

  function sessionMs(session, now = Date.now()) {
    const end = session.clockOut == null ? now : session.clockOut;
    return Math.max(0, end - session.clockIn);
  }

  function workedMs(day = state.today, now = Date.now()) {
    return day.sessions.reduce((sum, s) => sum + sessionMs(s, now), 0);
  }

  function lastEntryWorkedMs(day = state.today) {
    const last = day.entries[day.entries.length - 1];
    return last ? (last.workedMsAtSubmit || 0) : 0;
  }

  function lastSessionEnd(day) {
    if (!day || !day.sessions.length) return Date.now();
    const last = day.sessions[day.sessions.length - 1];
    return last.clockOut == null ? Date.now() : last.clockOut;
  }

  /**
   * The absolute epoch deadline for the next prompt.
   * Clocked in  -> the persisted `dueAt`.
   * Clocked out -> the frozen remainder projected off "now", so a paused clock
   *                neither advances nor loses an existing backlog.
   */
  function effectiveDueAt(day = state.today, now = Date.now()) {
    if (isClockedIn(day)) {
      return typeof day.dueAt === 'number' ? day.dueAt : now + HOUR_MS;
    }
    const remaining = typeof day.remainingMs === 'number' ? day.remainingMs : HOUR_MS;
    return now + remaining;
  }

  /** Time left on the clock (can be negative). Snooze pushes it forward. */
  function msUntilCheckIn(day = state.today, now = Date.now()) {
    return Math.max(effectiveDueAt(day, now) - now, (day.snoozeUntil || 0) - now);
  }

  /** How many hourly prompts are waiting right now. */
  function hoursDue(day = state.today, now = Date.now()) {
    if (!day || day.endedAt) return 0;
    if ((day.snoozeUntil || 0) > now) return 0;
    const past = now - effectiveDueAt(day, now);
    if (past < 0) return 0;
    return Math.floor(past / HOUR_MS) + 1;
  }

  function nextHourNumber(day = state.today) {
    return day.entries.length + 1;
  }

  /** Write a new absolute deadline, storing it in whichever field is live. */
  function setDeadline(epochMs, day = state.today, now = Date.now()) {
    if (isClockedIn(day)) {
      day.dueAt = epochMs;
      day.remainingMs = null;
    } else {
      day.remainingMs = epochMs - now;
      day.dueAt = null;
    }
  }

  /* ---------------------------------------------------------------- rollover */

  function rolloverIfNeeded() {
    const key = todayKey();
    if (state.today.date === key) return false;
    const day = state.today;
    const hasWork = day.sessions.length > 0 || day.entries.length > 0;
    if (hasWork) {
      const closed = clone(day);
      const open = currentSession(closed);
      if (open) open.clockOut = Date.now();
      closed.employeeName = state.employeeName || closed.employeeName || '';
      if (!closed.endedAt) closed.endedAt = Date.now();
      state.history[day.date] = closed;
    }
    const name = state.employeeName;
    state.today = emptyDay();
    state.today.employeeName = name;
    save();
    lastSessionSig = null;
    lastEntrySig = null;
    lastHistorySig = null;
    if (hasWork) showToast(`New day started. ${formatShortDate(day.date)} was saved on this device.`);
    return true;
  }

  /* ------------------------------------------------------------ clock in/out */

  function confirmDialog(message) {
    suppressWake += 1;
    try {
      return window.confirm(message);
    } finally {
      suppressWake -= 1;
    }
  }

  function clockIn() {
    rolloverIfNeeded();
    if (isClockedIn()) return;

    if (state.today.endedAt) {
      const endedAt = state.today.endedAt;
      const ok = confirmDialog(
        `You ended this day at ${formatTime(endedAt)}. Reopen it and clock back in?\n\nNothing was deleted — the new session is added to today.`
      );
      if (!ok) return;
      // Re-read after the dialog — a storage event from another tab is the
      // only thing that may have swapped `state` while confirm() was up.
      if (isClockedIn()) return;
      state.today.endedAt = null;
      state.today.reopenCount = (state.today.reopenCount || 0) + 1;
    }

    const day = state.today;
    const now = Date.now();
    const remaining = typeof day.remainingMs === 'number' ? day.remainingMs : HOUR_MS;
    day.sessions.push({ id: uid(), clockIn: now, clockOut: null });
    day.dueAt = now + remaining; // re-anchor the frozen countdown to wall-clock
    day.remainingMs = null;
    save();

    requestNotifyPermission(false);
    scheduleHourTimer();
    checkDeadline(true);
    render();
    if (!promptOpen) {
      showToast(remaining >= HOUR_MS
        ? 'Clocked in. First check-in in 60 minutes of work.'
        : `Clocked in. Next check-in in ${formatHumanDuration(Math.max(0, remaining))}.`);
    }
  }

  function pauseClock(now = Date.now()) {
    const open = currentSession();
    if (!open) return false;
    const day = state.today;
    open.clockOut = now;
    // Freeze the countdown; a negative value keeps an existing backlog alive.
    day.remainingMs = (typeof day.dueAt === 'number' ? day.dueAt : now + HOUR_MS) - now;
    day.dueAt = null;
    return true;
  }

  function clockOut() {
    if (!pauseClock()) return;
    save();
    clearTimeout(hourTimerId);
    scheduleHourTimer();
    render();
    showToast('Clocked out. Timer paused — clock back in when you return.');
  }

  function toggleClock() {
    if (isClockedIn()) clockOut();
    else clockIn();
  }

  /* ------------------------------------------ ticker + deadline timeout */

  /**
   * Compare the persisted epoch deadline against wall-clock.
   * Called every second, on every wake-up, and when the dueAt timeout fires.
   */
  function checkDeadline(silent) {
    const due = hoursDue();
    if (due <= 0) return;
    maybeNotifyHour();
    if (!silent && !promptOpen && els.summaryModal.hidden) openPrompt();
  }

  /** v1 belt-and-suspenders: fire at the exact saved deadline, not only on the 1s tick. */
  function scheduleHourTimer() {
    clearTimeout(hourTimerId);
    const wait = msUntilCheckIn();
    if (!Number.isFinite(wait)) return;
    // Already due — the ticker / wake path handles it. Don't tight-loop.
    if (wait <= 0) return;
    hourTimerId = window.setTimeout(() => {
      checkDeadline(false);
      render();
      scheduleHourTimer();
    }, wait + 30);
  }

  function tick() {
    if (rolloverIfNeeded()) {
      scheduleHourTimer();
      render();
      return;
    }
    checkDeadline(false);
    render();
  }

  function onWake() {
    if (document.visibilityState === 'hidden') return;
    if (suppressWake) return;
    rolloverIfNeeded();
    checkDeadline(false);
    scheduleHourTimer();
    render();
  }

  function onStorage(ev) {
    if (ev.key && ev.key !== STORAGE_KEY) return;
    if (suppressWake) return;
    state = load();
    lastSessionSig = null;
    lastEntrySig = null;
    lastHistorySig = null;
    rolloverIfNeeded();
    checkDeadline(false);
    scheduleHourTimer();
    render();
  }

  /* --------------------------------------------------------- notifications */

  function notifySupported() {
    return typeof window.Notification === 'function';
  }

  function notify(title, body) {
    if (!notifySupported() || window.Notification.permission !== 'granted') return;
    const opts = {
      body,
      icon: './icons/icon-192.png',
      badge: './icons/icon-192.png',
      tag: 'hourly-checkin-due',
      renotify: true,
      requireInteraction: false,
      data: { url: './index.html' },
    };

    const fallback = () => {
      try {
        // eslint-disable-next-line no-new
        new window.Notification(title, opts);
      } catch { /* iOS Safari throws here outside a service worker — ignore */ }
    };

    // iOS only delivers notifications raised through the service worker
    // registration, so prefer it and only fall back when it is unavailable.
    const reg = swRegistration;
    const ready = reg
      ? Promise.resolve(reg)
      : ('serviceWorker' in navigator ? navigator.serviceWorker.ready : Promise.reject(new Error('no sw')));

    ready
      .then((registration) => {
        if (!registration || typeof registration.showNotification !== 'function') {
          throw new Error('no showNotification');
        }
        return registration.showNotification(title, opts);
      })
      .catch(fallback);
  }

  function maybeNotifyHour() {
    const due = hoursDue();
    if (due <= 0) return;
    const hour = nextHourNumber();
    if (state.today.lastNotifiedHour === hour) return;
    state.today.lastNotifiedHour = hour;
    save();
    notify(`Hour ${hour} check-in is due`, 'Open Hourly Check-In and log what you accomplished.');
    if (navigator.vibrate) {
      try { navigator.vibrate([80, 40, 80]); } catch { /* ignore */ }
    }
  }

  async function requestNotifyPermission(interactive) {
    if (!notifySupported()) {
      if (interactive) showToast('This browser does not support notifications. The in-app timer still works.');
      updateNotifyUI();
      return;
    }
    if (window.Notification.permission === 'granted') {
      if (interactive) showToast('Hourly alerts are already on.');
      updateNotifyUI();
      return;
    }
    if (window.Notification.permission === 'denied') {
      if (interactive) showToast('Notifications are blocked. Use the in-app countdown, or allow alerts in browser settings.');
      updateNotifyUI();
      return;
    }
    // Only prompt from a real tap (Enable button or Clock in). Silent path
    // just refreshes the button labels.
    if (!interactive) {
      updateNotifyUI();
      return;
    }
    try {
      const result = await window.Notification.requestPermission();
      updateNotifyUI();
      if (result === 'granted') {
        notify('Hourly Check-In alerts are on', 'You’ll get a ping after each hour of work.');
        showToast('Hourly alerts enabled.');
      } else {
        showToast('Alerts not enabled. The on-screen timer will still prompt you.');
      }
    } catch {
      if (interactive) showToast('Could not request notification permission.');
    }
  }

  function updateNotifyUI() {
    const supported = notifySupported();
    const buttons = [els.notifyBtn, els.notifyBtn2].filter(Boolean);
    if (!supported) {
      if (els.notifyBtn) els.notifyBtn.hidden = true;
      buttons.forEach((b) => { b.disabled = true; });
      if (els.notifyBtn2) els.notifyBtn2.textContent = 'Alerts unavailable in this browser';
      if (els.testNotifyBtn) els.testNotifyBtn.disabled = true;
      if (els.notifyStatus) {
        els.notifyStatus.textContent = isIOS && !isStandalone()
          ? 'Add this app to your Home Screen — iOS only allows alerts for installed apps.'
          : 'This browser does not support notifications. The on-screen countdown still works.';
      }
      return;
    }
    const perm = window.Notification.permission;
    let label = 'Enable hourly alerts';
    let disabled = false;
    if (perm === 'granted') {
      label = 'Hourly alerts on';
      disabled = true;
    } else if (perm === 'denied') {
      label = 'Alerts blocked — in-app timer only';
      disabled = true;
    }
    buttons.forEach((b) => { b.textContent = label; b.disabled = disabled; });
    if (els.notifyBtn) els.notifyBtn.hidden = perm === 'granted';
    if (els.testNotifyBtn) els.testNotifyBtn.disabled = perm !== 'granted';
    if (els.notifyStatus) {
      els.notifyStatus.textContent = perm === 'granted'
        ? 'Alerts are on. They also fire while the app is in the background if it stays loaded.'
        : 'The on-screen countdown always works. System alerts need permission.';
    }
  }

  /* ---------------------------------------------------------- hourly prompt */

  function openPrompt() {
    if (hoursDue() <= 0 && !promptOpen) {
      showToast('Your next hourly check-in is not due yet.');
      return;
    }
    const alreadyOpen = promptOpen && els.promptModal && !els.promptModal.hidden;
    promptOpen = true;
    const due = hoursDue();
    els.promptKicker.textContent = due > 1
      ? `Hour ${nextHourNumber()} of ${nextHourNumber() + due - 1} waiting · ${formatHumanDuration(workedMs())} worked`
      : `Hour ${nextHourNumber()} · ${formatHumanDuration(workedMs())} worked`;
    els.promptError.hidden = true;
    els.promptError.textContent = '';
    els.promptModal.hidden = false;
    document.body.style.overflow = 'hidden';
    if (!alreadyOpen) els.qAccomplished.focus();
  }

  function closePrompt() {
    promptOpen = false;
    els.promptModal.hidden = true;
    document.body.style.overflow = '';
  }

  function setRating(n) {
    els.qRating.value = n ? String(n) : '';
    els.ratingGroup.querySelectorAll('.rating-btn').forEach((btn) => {
      btn.setAttribute('aria-checked', Number(btn.dataset.rating) === n ? 'true' : 'false');
    });
  }

  function setComplex(value) {
    els.qComplex.value = value;
    document.querySelectorAll('.yesno-btn').forEach((btn) => {
      btn.setAttribute('aria-pressed', btn.dataset.complex === value ? 'true' : 'false');
    });
    const yes = value === 'yes';
    els.complexityNoteField.hidden = !yes;
    if (!yes) els.qComplexNote.value = '';
  }

  function resetPromptForm() {
    els.promptForm.reset();
    setRating(0);
    setComplex('');
    els.complexityNoteField.hidden = true;
    els.promptError.hidden = true;
  }

  function showFormError(msg) {
    els.promptError.textContent = msg;
    els.promptError.hidden = false;
  }

  function submitPrompt(ev) {
    ev.preventDefault();
    const accomplished = els.qAccomplished.value.trim();
    const nextGoal = els.qGoal.value.trim();
    const rating = Number(els.qRating.value);
    const moreComplex = els.qComplex.value;
    const complexityNote = els.qComplexNote.value.trim();

    if (!accomplished || !nextGoal) {
      return showFormError('Please fill in what you accomplished and your next-hour goal.');
    }
    if (!Number.isInteger(rating) || rating < 1 || rating > 10) {
      return showFormError('Pick a performance rating from 1 to 10.');
    }
    if (moreComplex !== 'yes' && moreComplex !== 'no') {
      return showFormError('Say whether the task was more complex than first realized.');
    }
    if (moreComplex === 'yes' && !complexityNote) {
      return showFormError('Add a short note about what made the work more complex.');
    }

    const now = Date.now();
    const day = state.today;
    const firedAt = effectiveDueAt(day, now);

    day.entries.push({
      id: uid(),
      hour: nextHourNumber(day),
      timestamp: now,
      accomplished,
      nextGoal,
      rating,
      moreComplex: moreComplex === 'yes',
      complexityNote: moreComplex === 'yes' ? complexityNote : '',
      workedMsAtSubmit: workedMs(day, now),
      dueAt: firedAt,
    });

    // Chain off the deadline that just fired when a backlog is still pending, so
    // catching up on three missed hours does not silently reset the clock.
    const backlog = now - firedAt >= HOUR_MS;
    setDeadline(backlog ? firedAt + HOUR_MS : now + HOUR_MS, day, now);
    day.snoozeUntil = 0;
    day.lastNotifiedHour = 0;
    save();

    resetPromptForm();
    closePrompt();
    showToast(`Hour ${day.entries.length} saved on this device.`);
    scheduleHourTimer();
    render();
    if (hoursDue() > 0) window.setTimeout(() => openPrompt(), 350);
  }

  function snoozePrompt() {
    state.today.snoozeUntil = Date.now() + SNOOZE_MS;
    save();
    closePrompt();
    scheduleHourTimer();
    render();
    showToast('Snoozed for 5 minutes. The check-in will come back.');
  }

  /* -------------------------------------------------------------- summaries */

  function buildSummary(day, employeeName) {
    const name = (employeeName || day.employeeName || '').trim() || 'Not set';
    const isToday = day === state.today;
    const total = workedMs(day, isClockedIn(day) ? Date.now() : lastSessionEnd(day));
    const lines = [];
    lines.push('HOURLY CHECK-IN — DAILY SUMMARY');
    lines.push('================================');
    lines.push(`Employee: ${name}`);
    lines.push(`Date: ${formatLongDate(day.date)}`);
    lines.push(`Total time worked: ${formatHumanDuration(total)} (${formatHMS(total)})`);
    lines.push(`Sessions: ${day.sessions.length}`);
    if (day.sessions.length) {
      day.sessions.forEach((s, i) => {
        const end = s.clockOut == null ? 'still clocked in' : formatTime(s.clockOut);
        lines.push(`  ${i + 1}. ${formatTime(s.clockIn)} – ${end}  (${formatHumanDuration(sessionMs(s))})`);
      });
    }
    if (day.endedAt) lines.push(`Day closed at: ${formatTime(day.endedAt)}`);
    if (day.reopenCount) lines.push(`Day reopened after closing: ${day.reopenCount}×`);
    if (isToday && isClockedIn(day)) lines.push('Status: still clocked in at time of export');
    lines.push('');
    lines.push('HOURLY ENTRIES');
    lines.push('--------------');
    if (!day.entries.length) {
      lines.push('No hourly check-ins were logged.');
    } else {
      day.entries.forEach((e) => {
        lines.push('');
        lines.push(`Hour ${e.hour}  ·  logged ${formatTime(e.timestamp)}  ·  ${formatHumanDuration(e.workedMsAtSubmit)} worked so far`);
        lines.push(`  Accomplished: ${e.accomplished}`);
        lines.push(`  Next hour goal: ${e.nextGoal}`);
        lines.push(`  Performance: ${e.rating}/10`);
        lines.push(`  More complex than expected: ${e.moreComplex ? 'Yes' : 'No'}`);
        if (e.moreComplex && e.complexityNote) lines.push(`  Complexity note: ${e.complexityNote}`);
      });
      const avg = day.entries.reduce((s, e) => s + e.rating, 0) / day.entries.length;
      const complexCount = day.entries.filter((e) => e.moreComplex).length;
      lines.push('');
      lines.push(`Average performance: ${avg.toFixed(1)}/10`);
      lines.push(`Hours flagged more complex: ${complexCount}/${day.entries.length}`);
    }
    lines.push('');
    lines.push('— Generated by Hourly Check-In. Stored only on the employee’s device.');
    return lines.join('\n');
  }

  function nameSlug(day) {
    return ((state.employeeName || (day && day.employeeName) || 'employee')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')) || 'employee';
  }

  function summaryFilename(day) {
    const date = day && day.date ? day.date : todayKey();
    return `hourly-checkin-${date}-${nameSlug(day)}.txt`;
  }

  function currentSummaryDay() {
    if (viewingHistoryKey) return state.history[viewingHistoryKey] || null;
    return state.today;
  }

  function openSummary(day, employeeName) {
    if (!day) return;
    viewingHistoryKey = day === state.today ? null : day.date;
    els.summaryKicker.textContent = viewingHistoryKey ? 'Saved day' : 'Ready to send';
    els.summaryText.value = buildSummary(day, employeeName);
    els.archiveBtn.hidden = day !== state.today;
    els.summaryModal.hidden = false;
    document.body.style.overflow = 'hidden';
    els.summaryText.focus();
    try { els.summaryText.setSelectionRange(0, 0); } catch { /* ignore */ }
  }

  function closeSummary() {
    els.summaryModal.hidden = true;
    document.body.style.overflow = '';
    viewingHistoryKey = null;
  }

  /** Non-destructive: stamps endedAt, closes the open session, keeps the data. */
  function endDay() {
    const day = state.today;
    if (!day.sessions.length && !day.entries.length) {
      showToast('Clock in first — there is nothing to summarize yet.');
      return;
    }
    if (!day.endedAt) {
      pauseClock();
      day.endedAt = Date.now();
      day.snoozeUntil = 0;
      save();
      scheduleHourTimer();
      render();
      showToast('Day closed. Clock back in any time to reopen it — nothing was deleted.');
    }
    openSummary(day, state.employeeName);
  }

  function archiveToday() {
    const day = state.today;
    if (!day.sessions.length && !day.entries.length) {
      showToast('Nothing to archive yet.');
      return;
    }
    if (!confirmDialog('Move today into Past days and start a blank day? Today stays on this device under Settings.')) return;
    pauseClock();
    const closed = clone(state.today);
    closed.employeeName = state.employeeName || closed.employeeName || '';
    if (!closed.endedAt) closed.endedAt = Date.now();
    state.history[state.today.date] = closed;
    const name = state.employeeName;
    state.today = emptyDay();
    state.today.employeeName = name;
    save();
    lastSessionSig = null;
    lastEntrySig = null;
    lastHistorySig = null;
    closeSummary();
    closePrompt();
    scheduleHourTimer();
    render();
    showToast('Today was archived under Settings → Past days.');
  }

  async function copySummary() {
    const text = els.summaryText.value;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        els.summaryText.select();
        document.execCommand('copy');
      }
      showToast('Summary copied. Paste it into email, Slack, or a text.');
    } catch {
      els.summaryText.select();
      showToast('Select the text and copy it manually.');
    }
  }

  function downloadText(text, filename) {
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function downloadSummary() {
    const day = currentSummaryDay();
    if (!day) {
      showToast('Nothing to download.');
      return;
    }
    downloadText(els.summaryText.value, summaryFilename(day));
    showToast('Downloaded a .txt you can attach or forward.');
  }

  async function shareSummary() {
    const day = currentSummaryDay();
    if (!day) {
      showToast('Nothing to share.');
      return;
    }
    const text = els.summaryText.value;
    const title = `Hourly Check-In — ${formatShortDate(day.date)}`;
    try {
      if (navigator.canShare && typeof File === 'function') {
        const file = new File([text], summaryFilename(day), { type: 'text/plain' });
        if (navigator.canShare({ files: [file] })) {
          await navigator.share({ files: [file], title, text });
          return;
        }
      }
      if (navigator.share) {
        await navigator.share({ title, text });
        return;
      }
      await copySummary();
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      await copySummary();
    }
  }

  function exportAllDays() {
    const keys = Object.keys(state.history).sort();
    const days = keys.map((k) => state.history[k]).filter(Boolean);
    const todayHasWork = state.today.sessions.length || state.today.entries.length;
    if (todayHasWork) days.push(state.today);
    if (!days.length) {
      showToast('No days saved yet.');
      return;
    }
    const text = days
      .map((d) => buildSummary(d, d.employeeName || state.employeeName))
      .join(`\n\n\n${'='.repeat(48)}\n\n\n`);
    downloadText(text, `hourly-checkin-all-days-${nameSlug(state.today)}.txt`);
    showToast(`Exported ${days.length} day${days.length === 1 ? '' : 's'}.`);
  }

  function deleteHistoryDay(key) {
    const day = state.history[key];
    if (!day) return;
    if (!confirmDialog(`Delete ${formatLongDate(key)} from this device? This cannot be undone.`)) return;
    delete state.history[key];
    save();
    if (viewingHistoryKey === key) closeSummary();
    lastHistorySig = null;
    render();
    showToast('That day was deleted.');
  }

  function eraseEverything() {
    if (!confirmDialog('Erase every day, every hourly log, and your name from this device?')) return;
    if (!confirmDialog('Last check — this permanently deletes all Hourly Check-In data in this browser.')) return;
    state = emptyState();
    try { localStorage.removeItem(STORAGE_KEY); } catch { /* ignore */ }
    save();
    closeSummary();
    closePrompt();
    lastSessionSig = null;
    lastEntrySig = null;
    lastHistorySig = null;
    els.employeeName.value = '';
    scheduleHourTimer();
    render();
    showToast('All data erased from this device.');
  }

  /* ------------------------------------------------------------------- view */

  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.hidden = false;
    clearTimeout(toastId);
    toastId = window.setTimeout(() => { els.toast.hidden = true; }, 3600);
  }

  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      Object.entries(attrs).forEach(([k, v]) => {
        if (v == null || v === false) return;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else node.setAttribute(k, v === true ? '' : v);
      });
    }
    (children || []).forEach((c) => node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c));
    return node;
  }

  function renderSessions() {
    const day = state.today;
    const sig = day.sessions.map((s) => `${s.id}:${s.clockIn}:${s.clockOut == null ? 'open' : s.clockOut}`).join('|');
    if (sig !== lastSessionSig) {
      lastSessionSig = sig;
      els.sessionList.replaceChildren();
      if (!day.sessions.length) {
        els.sessionList.appendChild(el('li', { class: 'empty', text: 'Clock in to start a session. Clock out for lunch or breaks.' }));
        els.sessionCount.textContent = 'No sessions yet';
      } else {
        els.sessionCount.textContent = `${day.sessions.length} session${day.sessions.length === 1 ? '' : 's'}`;
        day.sessions.forEach((s, i) => {
          els.sessionList.appendChild(el('li', { class: 'session-item', 'data-session-id': s.id }, [
            el('strong', { text: `Session ${i + 1}${s.clockOut == null ? ' · in progress' : ''}` }),
            el('span', { class: 'session-dur' }),
          ]));
        });
      }
    }
    day.sessions.forEach((s) => {
      const row = els.sessionList.querySelector(`[data-session-id="${s.id}"] .session-dur`);
      if (!row) return;
      const open = s.clockOut == null;
      row.textContent = `${formatTime(s.clockIn)} – ${open ? 'now' : formatTime(s.clockOut)}  ·  ${formatHumanDuration(sessionMs(s))}`;
    });
  }

  function renderEntries() {
    const day = state.today;
    const sig = day.entries.map((e) => e.id).join('|');
    if (sig === lastEntrySig) return;
    lastEntrySig = sig;
    els.entryList.replaceChildren();
    if (!day.entries.length) {
      els.entryList.appendChild(el('li', { class: 'empty', text: 'After each hour of work you’ll answer four questions here.' }));
      els.entryCount.textContent = 'None yet';
      return;
    }
    els.entryCount.textContent = `${day.entries.length} logged`;
    [...day.entries].reverse().forEach((e) => {
      const item = el('li', { class: 'entry-item' });
      const title = el('strong', { text: `Hour ${e.hour}` });
      if (e.moreComplex) title.appendChild(el('span', { class: 'badge', text: 'more complex' }));
      item.appendChild(title);
      item.appendChild(el('p', { class: 'meta', text: `${formatTime(e.timestamp)}  ·  ${e.rating}/10  ·  ${formatHumanDuration(e.workedMsAtSubmit)}` }));
      item.appendChild(el('p', { text: e.accomplished }));
      item.appendChild(el('p', { text: `Next: ${e.nextGoal}` }));
      if (e.moreComplex && e.complexityNote) item.appendChild(el('p', { text: `Complexity: ${e.complexityNote}` }));
      els.entryList.appendChild(item);
    });
  }

  function renderHistory() {
    const keys = Object.keys(state.history).sort().reverse();
    const sig = keys.join('|');
    if (sig === lastHistorySig) return;
    lastHistorySig = sig;

    els.historyCount.textContent = keys.length
      ? `${keys.length} past day${keys.length === 1 ? '' : 's'}`
      : 'No past days yet';

    els.historyList.replaceChildren();
    if (!keys.length) {
      els.historyList.appendChild(el('li', { class: 'empty', text: 'Days you archive — or that roll over at midnight — show up here.' }));
      return;
    }

    keys.forEach((key) => {
      const day = state.history[key];
      const total = workedMs(day, lastSessionEnd(day));
      const avg = day.entries.length
        ? (day.entries.reduce((s, e) => s + e.rating, 0) / day.entries.length).toFixed(1)
        : null;
      const meta = [
        formatHumanDuration(total),
        `${day.entries.length} log${day.entries.length === 1 ? '' : 's'}`,
        avg ? `avg ${avg}/10` : null,
      ].filter(Boolean).join('  ·  ');

      const viewBtn = el('button', { type: 'button', class: 'btn btn-ghost small', text: 'View summary' });
      viewBtn.addEventListener('click', () => openSummary(day, day.employeeName || state.employeeName));
      const delBtn = el('button', {
        type: 'button',
        class: 'btn btn-ghost small danger',
        text: 'Delete',
        'aria-label': `Delete ${formatLongDate(key)}`,
      });
      delBtn.addEventListener('click', () => deleteHistoryDay(key));

      els.historyList.appendChild(el('li', { class: 'history-item' }, [
        el('div', { class: 'history-head' }, [
          el('strong', { text: formatShortDate(key) }),
          el('span', { class: 'meta', text: meta }),
        ]),
        el('div', { class: 'history-actions' }, [viewBtn, delBtn]),
      ]));
    });
  }

  function render() {
    const day = state.today;
    const now = Date.now();
    const clocked = isClockedIn(day);
    const ended = Boolean(day.endedAt);
    const due = hoursDue(day, now);
    const total = workedMs(day, now);

    els.headerDate.textContent = formatShortDate(day.date);
    els.headerDate.dateTime = day.date;
    els.totalTime.textContent = formatHMS(total);

    if (document.activeElement !== els.employeeName && els.employeeName.value !== state.employeeName) {
      els.employeeName.value = state.employeeName;
    }

    els.dayEndedBanner.hidden = !ended;
    if (ended) els.dayEndedWhen.textContent = `at ${formatTime(day.endedAt)}`;

    els.statusPill.className = 'pill';
    if (due > 0) {
      els.statusPill.classList.add('pill-due');
      els.statusPill.textContent = due > 1 ? `${due} check-ins due` : 'Check-in due';
    } else if (clocked) {
      els.statusPill.classList.add('pill-in');
      els.statusPill.textContent = 'Clocked in';
    } else if (ended) {
      els.statusPill.classList.add('pill-ended');
      els.statusPill.textContent = 'Day ended';
    } else {
      els.statusPill.classList.add('pill-out');
      els.statusPill.textContent = 'Clocked out';
    }

    els.clockBtn.classList.toggle('clock-btn-in', !clocked);
    els.clockBtn.classList.toggle('clock-btn-out', clocked);
    els.clockBtn.querySelector('.clock-btn-label').textContent = clocked
      ? 'Clock out'
      : (ended ? 'Reopen day & clock in' : 'Clock in');
    if (clocked) {
      els.sessionSub.textContent = `This session ${formatHMS(sessionMs(currentSession(day), now))} · tap to pause for a break`;
    } else if (ended) {
      els.sessionSub.textContent = 'Day is closed · tap to add more time';
    } else if (day.sessions.length) {
      els.sessionSub.textContent = 'On a break · tap to resume';
    } else {
      els.sessionSub.textContent = 'Start your first session';
    }

    const started = day.sessions.length > 0;
    if (!ended && (clocked || due > 0 || started)) {
      els.countdownWrap.hidden = false;
      const remain = msUntilCheckIn(day, now);
      const snoozed = (day.snoozeUntil || 0) > now;
      if (due > 0) {
        els.countdownLabel.textContent = due > 1 ? `${due} hourly check-ins waiting` : 'Hourly check-in is due';
        els.countdownValue.textContent = 'now';
        els.countdownBar.style.width = '100%';
        els.countdownBar.classList.add('is-due');
      } else {
        els.countdownLabel.textContent = snoozed ? 'Snoozed — next prompt' : 'Next hourly check-in';
        els.countdownValue.textContent = formatHMS(Math.max(0, remain));
        const progressed = 1 - Math.min(1, Math.max(0, remain / HOUR_MS));
        els.countdownBar.style.width = `${Math.round(progressed * 100)}%`;
        els.countdownBar.classList.remove('is-due');
      }
      if (clocked) {
        els.countdownFoot.textContent = `Due at ${formatTime(effectiveDueAt(day, now))} — saved, so it fires even if the app was closed.`;
      } else {
        els.countdownFoot.textContent = due > 0
          ? 'Paused while clocked out — answer now or clock back in.'
          : `Paused — ${formatHumanDuration(Math.max(0, remain))} of work left on the clock.`;
      }
    } else {
      els.countdownWrap.hidden = true;
    }

    els.overdueAlert.hidden = due <= 0;
    els.endDayBtn.textContent = ended ? 'View / send summary' : 'End day / Send summary';
    els.endDayBtn.disabled = !started && day.entries.length === 0;
    els.iosHint.hidden = !(isIOS && !isStandalone());

    renderSessions();
    renderEntries();
    renderHistory();
    updateNotifyUI();
  }

  function buildRatingButtons() {
    els.ratingGroup.replaceChildren();
    for (let n = 1; n <= 10; n += 1) {
      const btn = el('button', {
        type: 'button',
        class: 'rating-btn',
        'data-rating': String(n),
        role: 'radio',
        'aria-checked': 'false',
        'aria-label': `${n} out of 10`,
        text: String(n),
      });
      btn.addEventListener('click', () => setRating(n));
      els.ratingGroup.appendChild(btn);
    }
  }

  /* --------------------------------------------------------- service worker */

  function registerWorker() {
    if (!('serviceWorker' in navigator)) return;
    // Register immediately (not on window.load) so iOS has a registration ready
    // the first time a notification needs to be raised.
    navigator.serviceWorker.register('./sw.js')
      .then((reg) => { swRegistration = reg; })
      .catch(() => { /* offline support is best-effort */ });

    navigator.serviceWorker.ready.then((reg) => { swRegistration = swRegistration || reg; }).catch(() => {});

    navigator.serviceWorker.addEventListener('message', (ev) => {
      if (ev.data && ev.data.type === 'notification-click') {
        onWake();
        if (hoursDue() > 0 && !promptOpen) openPrompt();
      }
    });
  }

  /* ------------------------------------------------------------------ wiring */

  function wire() {
    els.clockBtn.addEventListener('click', toggleClock);
    els.employeeName.addEventListener('input', () => {
      state.employeeName = els.employeeName.value;
      state.today.employeeName = els.employeeName.value;
      save();
    });
    [els.notifyBtn, els.notifyBtn2].filter(Boolean).forEach((b) => {
      b.addEventListener('click', () => requestNotifyPermission(true));
    });
    els.testNotifyBtn.addEventListener('click', () => {
      notify('Test alert', 'This is what an hourly check-in reminder looks like.');
      showToast('Test alert sent.');
    });
    els.openPromptBtn.addEventListener('click', openPrompt);
    els.endDayBtn.addEventListener('click', endDay);
    els.promptForm.addEventListener('submit', submitPrompt);
    els.snoozeBtn.addEventListener('click', snoozePrompt);
    els.copyBtn.addEventListener('click', copySummary);
    els.downloadBtn.addEventListener('click', downloadSummary);
    els.shareBtn.addEventListener('click', shareSummary);
    els.archiveBtn.addEventListener('click', archiveToday);
    els.exportAllBtn.addEventListener('click', exportAllDays);
    els.resetBtn.addEventListener('click', eraseEverything);

    document.querySelectorAll('.yesno-btn').forEach((btn) => {
      btn.addEventListener('click', () => setComplex(btn.dataset.complex));
    });

    document.querySelectorAll('[data-close]').forEach((node) => {
      node.addEventListener('click', () => {
        const which = node.getAttribute('data-close');
        if (which === 'prompt') {
          if (hoursDue() > 0) snoozePrompt();
          else closePrompt();
        }
        if (which === 'summary') closeSummary();
      });
    });

    document.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Escape') return;
      if (!els.summaryModal.hidden) closeSummary();
      else if (!els.promptModal.hidden) {
        if (hoursDue() > 0) snoozePrompt();
        else closePrompt();
      }
    });

    // Every path back into the foreground re-checks the saved deadline.
    // Do NOT reload localStorage here — that raced with confirm() in v2.
    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('focus', onWake);
    window.addEventListener('pageshow', onWake);
    window.addEventListener('online', onWake);
    window.addEventListener('storage', onStorage);

    window.addEventListener('beforeinstallprompt', (ev) => {
      ev.preventDefault();
      deferredInstall = ev;
      els.installBtn.hidden = false;
    });
    els.installBtn.addEventListener('click', async () => {
      if (!deferredInstall) return;
      deferredInstall.prompt();
      await deferredInstall.userChoice.catch(() => {});
      deferredInstall = null;
      els.installBtn.hidden = true;
    });

    if (!('share' in navigator) && !('canShare' in navigator)) els.shareBtn.hidden = true;
  }

  function boot() {
    state = load();
    rolloverIfNeeded();
    if (state.employeeName && !state.today.employeeName) state.today.employeeName = state.employeeName;
    save(); // persist the migrated/normalized deadline right away

    buildRatingButtons();
    setComplex('');
    wire();
    registerWorker();
    render();

    // Catch a deadline that expired while the app was closed or the phone locked.
    checkDeadline(false);
    scheduleHourTimer();

    tickId = window.setInterval(tick, TICK_MS);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
