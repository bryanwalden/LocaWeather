/**
 * Storm Watch Mode controller:
 * - Rain ETA alert toggle (<15 min) with Notification API permission states
 * - Screen Wake Lock toggle with visibilitychange re-acquisition & active badge
 * - Synthesized Web Audio two-tone chime (muted by default) + Test Alert button
 * - 30-minute cooldown persisted in localStorage & mirrored to IndexedDB
 * - Foreground toast banner
 * - Best-effort Periodic Background Sync ('weather-check') for installed Chromium PWAs
 */

import {
  ALERT_COOLDOWN_MS,
  IDB_NAME,
  IDB_STORE,
  IDB_VERSION,
  evaluateStormAlert,
} from './stormWatchCore.js';

export const ALERT_STORAGE_KEY = 'weatherOrNot.alerts.v1';
const NOTIFICATION_ICON = './icons/icon-192.png';
const NOTIFICATION_TAG = 'rain-eta-alert';
const TOAST_AUTO_HIDE_MS = 10000;
const PERIODIC_SYNC_TAG = 'weather-check';
const PERIODIC_SYNC_MIN_INTERVAL_MS = 15 * 60 * 1000;

function loadAlertSettings() {
  const defaults = {
    alertsEnabled: false,
    keepScreenOn: false,
    soundChime: false,
    lastAlertAt: 0,
    lastAlertIntensity: 'None',
  };
  try {
    const raw = localStorage.getItem(ALERT_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    return {
      alertsEnabled: Boolean(parsed.alertsEnabled),
      keepScreenOn: Boolean(parsed.keepScreenOn),
      soundChime: Boolean(parsed.soundChime),
      lastAlertAt: Number(parsed.lastAlertAt) || 0,
      lastAlertIntensity: typeof parsed.lastAlertIntensity === 'string' ? parsed.lastAlertIntensity : 'None',
    };
  } catch {
    return defaults;
  }
}

function saveAlertSettings(state) {
  try {
    localStorage.setItem(ALERT_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

function openIdb() {
  return new Promise((resolve, reject) => {
    if (!('indexedDB' in window)) {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
  });
}

async function idbSet(key, value) {
  try {
    const db = await openIdb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Silently skip if IndexedDB is blocked or unavailable.
  }
}

async function syncPeriodicWeatherCheck(enabled) {
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.ready;
    if (!('periodicSync' in reg)) return;

    if (!enabled) {
      if (typeof reg.periodicSync.unregister === 'function') {
        await reg.periodicSync.unregister(PERIODIC_SYNC_TAG).catch(() => {});
      }
      return;
    }

    if (!('permissions' in navigator) || typeof navigator.permissions.query !== 'function') {
      return;
    }
    const status = await navigator.permissions.query({ name: 'periodic-background-sync' });
    if (status && status.state === 'granted') {
      await reg.periodicSync.register(PERIODIC_SYNC_TAG, {
        minInterval: PERIODIC_SYNC_MIN_INTERVAL_MS,
      });
    }
  } catch {
    // Silently skip on Safari, Firefox, non-PWA contexts, or denied permission.
  }
}

export function initStormWatch({ elements, onActiveStateChange } = {}) {
  const {
    alertToggle,
    wakelockToggle,
    chimeToggle,
    wakelockBadge,
    testAlertBtn,
    helperText,
    toast,
    toastTitle,
    toastBody,
    toastClose,
  } = elements;

  const state = loadAlertSettings();
  let wakeLockSentinel = null;
  let audioCtx = null;
  let toastTimer = null;

  function setHelper(message, tone = 'info') {
    if (!helperText) return;
    if (!message) {
      helperText.textContent = '';
      helperText.hidden = true;
      delete helperText.dataset.tone;
      return;
    }
    helperText.textContent = message;
    helperText.dataset.tone = tone;
    helperText.hidden = false;
  }

  function updateWakeLockBadge() {
    if (!wakelockBadge) return;
    wakelockBadge.hidden = !wakeLockSentinel;
  }

  function showToast(title, body) {
    if (!toast) return;
    if (toastTitle) toastTitle.textContent = title;
    if (toastBody) toastBody.textContent = body;
    toast.hidden = false;

    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.hidden = true;
      toastTimer = null;
    }, TOAST_AUTO_HIDE_MS);
  }

  function hideToast() {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    if (toast) toast.hidden = true;
  }

  if (toastClose) {
    toastClose.addEventListener('click', hideToast);
  }

  function playAlertChime() {
    try {
      const AudioCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtor) return;
      if (!audioCtx) audioCtx = new AudioCtor();
      if (audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }

      const now = audioCtx.currentTime;
      const playTone = (freq, startOffset, duration) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now + startOffset);
        gain.gain.setValueAtTime(0.0001, now + startOffset);
        gain.gain.linearRampToValueAtTime(0.14, now + startOffset + 0.025);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + startOffset + duration);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start(now + startOffset);
        osc.stop(now + startOffset + duration + 0.02);
      };

      // Subtle two-tone chime (E5 -> A5)
      playTone(659.25, 0, 0.24);
      playTone(880.0, 0.2, 0.34);
    } catch {
      // Ignore AudioContext autoplay or hardware errors.
    }
  }

  async function fireOsNotification(title, body, { tag = NOTIFICATION_TAG } = {}) {
    if (!('Notification' in window) || Notification.permission !== 'granted') {
      return false;
    }
    const options = {
      body,
      icon: NOTIFICATION_ICON,
      badge: NOTIFICATION_ICON,
      tag,
      renotify: false,
    };
    try {
      new Notification(title, options);
      return true;
    } catch {
      // Fallback for Android Chrome / PWAs that require ServiceWorkerRegistration.showNotification.
      if ('serviceWorker' in navigator) {
        try {
          const reg = await navigator.serviceWorker.ready;
          await reg.showNotification(title, options);
          return true;
        } catch {
          return false;
        }
      }
      return false;
    }
  }

  function persistAlertState() {
    saveAlertSettings(state);
    idbSet('alertState', {
      alertsEnabled: state.alertsEnabled,
      lastAlertAt: state.lastAlertAt,
      lastAlertIntensity: state.lastAlertIntensity,
    });
  }

  async function acquireWakeLock({ silent = false } = {}) {
    if (!('wakeLock' in navigator) || typeof navigator.wakeLock.request !== 'function') {
      if (!silent) {
        setHelper('Screen Wake Lock is not supported in this browser.', 'warn');
      }
      updateWakeLockBadge();
      return false;
    }
    if (wakeLockSentinel) {
      updateWakeLockBadge();
      return true;
    }
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      wakeLockSentinel = sentinel;
      sentinel.addEventListener('release', () => {
        if (wakeLockSentinel === sentinel) {
          wakeLockSentinel = null;
          updateWakeLockBadge();
        }
      });
      updateWakeLockBadge();
      if (!silent) {
        setHelper('Screen Wake Lock active — display will stay awake.', 'ok');
      }
      return true;
    } catch {
      wakeLockSentinel = null;
      updateWakeLockBadge();
      if (!silent) {
        setHelper('Could not acquire Screen Wake Lock (battery saver or browser policy).', 'warn');
      }
      return false;
    }
  }

  async function releaseWakeLock() {
    if (!wakeLockSentinel) {
      updateWakeLockBadge();
      return;
    }
    const sentinel = wakeLockSentinel;
    wakeLockSentinel = null;
    try {
      await sentinel.release();
    } catch {
      // Already released.
    }
    updateWakeLockBadge();
  }

  function describeNotificationPermission() {
    if (!('Notification' in window)) {
      return {
        text: 'Browser notifications are unsupported here — in-app toast & chime alerts will still fire.',
        tone: 'warn',
      };
    }
    if (Notification.permission === 'granted') {
      return { text: 'Rain alerts enabled — OS notifications & in-app toasts are ready.', tone: 'ok' };
    }
    if (Notification.permission === 'denied') {
      return {
        text: 'Notifications are blocked in browser settings. In-app toast & chime alerts remain active.',
        tone: 'warn',
      };
    }
    return {
      text: 'Notification permission not granted yet. In-app toast alerts are active while open.',
      tone: 'info',
    };
  }

  function notifyActiveChange() {
    if (typeof onActiveStateChange === 'function') {
      onActiveStateChange(state.alertsEnabled || state.keepScreenOn);
    }
  }

  // Hydrate toggle states from localStorage.
  if (alertToggle) alertToggle.checked = state.alertsEnabled;
  if (wakelockToggle) wakelockToggle.checked = state.keepScreenOn;
  if (chimeToggle) chimeToggle.checked = state.soundChime;

  if (state.alertsEnabled) {
    const desc = describeNotificationPermission();
    setHelper(desc.text, desc.tone);
    syncPeriodicWeatherCheck(true);
  }
  if (state.keepScreenOn && document.visibilityState === 'visible') {
    acquireWakeLock({ silent: true });
  }

  // Re-acquire Wake Lock when returning to foreground.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.keepScreenOn && !wakeLockSentinel) {
      acquireWakeLock({ silent: true });
    }
  });

  if (alertToggle) {
    alertToggle.addEventListener('change', async () => {
      state.alertsEnabled = alertToggle.checked;
      persistAlertState();
      notifyActiveChange();

      if (!state.alertsEnabled) {
        setHelper('');
        syncPeriodicWeatherCheck(false);
        return;
      }

      if (!('Notification' in window)) {
        const desc = describeNotificationPermission();
        setHelper(desc.text, desc.tone);
        return;
      }

      if (Notification.permission === 'default') {
        setHelper('Waiting for notification permission… In-app toast alerts are active while open.', 'info');
        try {
          await Notification.requestPermission();
        } catch {
          // Handled by describeNotificationPermission() below.
        }
      }
      const desc = describeNotificationPermission();
      setHelper(desc.text, desc.tone);
      syncPeriodicWeatherCheck(Notification.permission === 'granted');
    });
  }

  if (wakelockToggle) {
    wakelockToggle.addEventListener('change', async () => {
      state.keepScreenOn = wakelockToggle.checked;
      persistAlertState();
      notifyActiveChange();

      if (state.keepScreenOn) {
        await acquireWakeLock({ silent: false });
      } else {
        await releaseWakeLock();
        if (!state.alertsEnabled) setHelper('');
      }
    });
  }

  if (chimeToggle) {
    chimeToggle.addEventListener('change', () => {
      state.soundChime = chimeToggle.checked;
      persistAlertState();
      if (state.soundChime) {
        playAlertChime();
        setHelper('Sound Chime enabled.', 'ok');
      } else {
        setHelper('Sound Chime muted.', 'info');
      }
    });
  }

  if (testAlertBtn) {
    testAlertBtn.addEventListener('click', async () => {
      const title = 'Rain Approaching (~10 min) · Test';
      const body = 'Test alert — Storm Watch Mode is configured and monitoring.';

      // Fire in-app toast & chime immediately so an unanswered permission prompt
      // never blocks instant user feedback.
      showToast(title, body);
      if (state.soundChime) {
        playAlertChime();
      }

      if ('Notification' in window && Notification.permission === 'default') {
        setHelper(
          `Test alert shown (${state.soundChime ? 'chime played' : 'Sound Chime is muted'}). Waiting for OS notification permission…`,
          'info'
        );
        try {
          await Notification.requestPermission();
        } catch {
          // Ignore error; helper text explains state.
        }
      }

      const sentOs = await fireOsNotification(title, body, { tag: 'rain-eta-test' });
      const parts = [];
      if (!('Notification' in window)) {
        parts.push('OS notifications unsupported');
      } else if (sentOs) {
        parts.push('OS notification sent');
      } else if (Notification.permission === 'denied') {
        parts.push('OS notifications blocked');
      } else {
        parts.push('OS notification not permitted');
      }
      parts.push(state.soundChime ? 'chime played' : 'Sound Chime is muted');
      setHelper(`Test alert triggered: ${parts.join(' · ')}.`, sentOs ? 'ok' : 'info');
    });
  }

  return {
    syncLocation(location) {
      if (!location || !Number.isFinite(location.lat) || !Number.isFinite(location.lon)) return;
      idbSet('location', {
        lat: location.lat,
        lon: location.lon,
        label: location.label || '',
      });
    },

    evaluate(blended) {
      if (!state.alertsEnabled) return { shouldAlert: false, reason: 'disabled' };
      const decision = evaluateStormAlert({
        blended,
        alertState: {
          lastAlertAt: state.lastAlertAt,
          lastAlertIntensity: state.lastAlertIntensity,
        },
        nowMs: Date.now(),
        cooldownMs: ALERT_COOLDOWN_MS,
      });

      if (!decision.shouldAlert) return decision;

      state.lastAlertAt = decision.nextAlertState.lastAlertAt;
      state.lastAlertIntensity = decision.nextAlertState.lastAlertIntensity;
      persistAlertState();

      if (document.visibilityState === 'visible') {
        showToast(decision.title, decision.body);
      }
      if (state.soundChime) {
        playAlertChime();
      }
      fireOsNotification(decision.title, decision.body, { tag: NOTIFICATION_TAG });
      return decision;
    },

    isStormWatchActive() {
      return state.alertsEnabled || state.keepScreenOn;
    },
  };
}
