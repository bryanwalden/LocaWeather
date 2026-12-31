/**
 * Weather or Not — Service Worker
 * Precaches the static app shell for offline launches on Cloudflare Pages.
 * Cross-origin live weather/radar APIs always go directly to the network.
 */

const CACHE_NAME = 'weather-or-not-v4';

const IDB_NAME = 'weather-or-not-db';
const IDB_STORE = 'kv';
const IDB_VERSION = 1;
const PERIODIC_SYNC_TAG = 'weather-check';
const ALERT_COOLDOWN_MS = 30 * 60 * 1000;
const WET_THRESHOLD_MMH = 0.2;

const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './radarWorker.js',
  './js/app.js',
  './js/blend.js',
  './js/drawer.js',
  './js/location.js',
  './js/openMeteo.js',
  './js/pwa.js',
  './js/radarCanvas.js',
  './js/radarMath.js',
  './js/stormWatch.js',
  './js/stormWatchCore.js',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-512-maskable.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  // Leave cross-origin APIs (IEM WMS, Open-Meteo, ipwho.is) untouched.
  if (url.origin !== self.location.origin) return;

  // Navigation requests: network-first with cached app-shell fallback.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.ok && response.type === 'basic') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', copy));
          }
          return response;
        })
        .catch(() => caches.match('./index.html').then((cached) => cached || caches.match('./')))
    );
    return;
  }

  // Same-origin static assets (JS, CSS, manifest, icons, local media): cache-first.
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request).then((response) => {
        if (response && response.status === 200 && response.type === 'basic') {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      });
    })
  );
});

/* Best-effort background weather check (Chromium installed PWAs with periodicSync) */
function openIdb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  const db = await openIdb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

async function idbSet(key, value) {
  const db = await openIdb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

function classifyMmH(mmH) {
  if (mmH < WET_THRESHOLD_MMH) return { label: 'None', rank: 0 };
  if (mmH < 2.5) return { label: 'Light', rank: 1 };
  if (mmH < 7.6) return { label: 'Moderate', rank: 2 };
  return { label: 'Heavy', rank: 3 };
}

function rankFromLabel(label) {
  if (label === 'Heavy') return 3;
  if (label === 'Moderate') return 2;
  if (label === 'Light') return 1;
  return 0;
}

function parseLocalIsoMinutes(isoStr) {
  if (typeof isoStr !== 'string') return NaN;
  const m = isoStr.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])) / 60000;
}

async function runPeriodicWeatherCheck() {
  const alertState = (await idbGet('alertState')) || {};
  if (!alertState.alertsEnabled) return;

  const location = await idbGet('location');
  if (!location || !Number.isFinite(location.lat) || !Number.isFinite(location.lon)) return;

  const params = new URLSearchParams({
    latitude: location.lat.toFixed(4),
    longitude: location.lon.toFixed(4),
    current: 'weather_code',
    minutely_15: 'precipitation,rain,weather_code',
    forecast_minutely_15: '4',
    timezone: 'auto',
  });

  const res = await fetch(`https://api.open-meteo.com/v1/forecast?${params.toString()}`, {
    mode: 'cors',
    credentials: 'omit',
  });
  if (!res.ok) return;

  const data = await res.json();
  const times = data?.minutely_15?.time || [];
  const precips = data?.minutely_15?.precipitation || [];
  const refMinutes = parseLocalIsoMinutes(data?.current?.time);

  let etaMinutes = null;
  let peakMmH = 0;

  for (let i = 0; i < times.length; i++) {
    const slotMinutes = parseLocalIsoMinutes(times[i]);
    const offset = Number.isFinite(refMinutes) && Number.isFinite(slotMinutes)
      ? Math.max(0, Math.round(slotMinutes - refMinutes))
      : i * 15;
    if (offset > 15) continue;
    const mmH = (Number(precips[i]) || 0) * 4;
    if (mmH >= WET_THRESHOLD_MMH) {
      if (etaMinutes === null) etaMinutes = offset;
      if (mmH > peakMmH) peakMmH = mmH;
    }
  }

  if (etaMinutes === null) return;

  const { label: intensityLabel, rank: currRank } = classifyMmH(peakMmH);
  const prevRank = rankFromLabel(alertState.lastAlertIntensity);
  const lastAlertAt = Number(alertState.lastAlertAt) || 0;
  const nowMs = Date.now();
  const elapsed = nowMs - lastAlertAt;
  const cooldownExpired = !lastAlertAt || elapsed >= ALERT_COOLDOWN_MS;
  const escalated = Boolean(lastAlertAt) && !cooldownExpired && currRank >= prevRank + 2;

  if (!cooldownExpired && !escalated) return;

  const title = etaMinutes === 0 ? 'Rain Starting Now' : `Rain Approaching (~${etaMinutes} min)`;
  const where = location.label ? ` near ${location.label}` : '';
  const body = `${intensityLabel} precipitation expected${where} (Open-Meteo 15-min check).`;

  await self.registration.showNotification(title, {
    body,
    icon: './icons/icon-192.png',
    badge: './icons/icon-192.png',
    tag: 'rain-eta-alert',
    renotify: false,
  });

  await idbSet('alertState', {
    ...alertState,
    lastAlertAt: nowMs,
    lastAlertIntensity: intensityLabel,
  });
}

self.addEventListener('periodicsync', (event) => {
  if (event.tag === PERIODIC_SYNC_TAG) {
    event.waitUntil(runPeriodicWeatherCheck().catch(() => {}));
  }
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) return client.focus();
      }
      return self.clients.openWindow('./');
    })
  );
});
