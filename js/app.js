/**
 * Weather or Not — Main App Orchestrator
 * Zero-build ES module coordinating geolocation, Radar Web Worker, Open-Meteo,
 * blending, high-DPI radar canvas, timeline rendering, and settings drawer.
 */

import { blendNowcast } from './blend.js';
import { initSettingsDrawer } from './drawer.js';
import {
  describeLocationSource,
  formatCoords,
  loadSettings,
  resolveInitialLocation,
  saveSettings,
  searchCities,
} from './location.js';
import { fetchOpenMeteo } from './openMeteo.js';
import { initPwa } from './pwa.js';
import { createRadarCanvas } from './radarCanvas.js';
import { initStormWatch } from './stormWatch.js';
import { STORM_WATCH_REFRESH_MS } from './stormWatchCore.js';

const AUTO_REFRESH_MS = 5 * 60 * 1000;
const FRAME_LABELS = ['-10 min', '-5 min', 'Latest'];

const els = {
  locationLabel: document.getElementById('location-label'),
  locationSource: document.getElementById('location-source'),
  refreshBtn: document.getElementById('refresh-btn'),
  heroSection: document.getElementById('hero-section'),
  heroBadge: document.getElementById('hero-badge'),
  heroHeadline: document.getElementById('hero-headline'),
  heroSubline: document.getElementById('hero-subline'),
  heroUpdated: document.getElementById('hero-updated'),
  heroMetaTemp: document.getElementById('meta-temp'),
  heroMetaHumidity: document.getElementById('meta-humidity'),
  heroMetaWind: document.getElementById('meta-wind'),
  heroMetaMotion: document.getElementById('meta-motion'),
  heroMetaConfidence: document.getElementById('meta-confidence'),
  heroMetaTrend: document.getElementById('meta-trend'),
  radarBanner: document.getElementById('radar-notice'),
  radarBannerTitle: document.getElementById('radar-notice-title'),
  radarBannerBody: document.getElementById('radar-notice-body'),
  radarRetryBtn: document.getElementById('radar-retry-btn'),
  radarCanvas: document.getElementById('radar-canvas'),
  radarInspector: document.getElementById('radar-inspector'),
  radarTimestamp: document.getElementById('radar-timestamp'),
  radarPlayBtn: document.getElementById('radar-play-btn'),
  radarPlayIcon: document.getElementById('radar-play-icon'),
  radarPlayLabel: document.getElementById('radar-play-label'),
  frameButtons: Array.from(document.querySelectorAll('[data-frame-idx]')),
  timelineChart: document.getElementById('timeline-chart'),
  timelineSummary: document.getElementById('timeline-summary'),
  liveStatus: document.getElementById('live-status'),
  forecastError: document.getElementById('forecast-error'),
};

const state = {
  settings: loadSettings(),
  location: null,
  radarStatus: 'loading', // 'loading' | 'ok' | 'error' | 'outside_coverage'
  radarError: null,
  radarResult: null,
  openMeteo: null,
  openMeteoError: null,
  requestId: 0,
  lastUpdatedAt: null,
};

let radarWorker = null;
let openMeteoController = null;
let autoRefreshTimer = null;

function formatTemp(tempC) {
  if (!Number.isFinite(tempC)) return '—';
  if (state.settings.units === 'metric') return `${Math.round(tempC)}°C`;
  return `${Math.round((tempC * 9) / 5 + 32)}°F`;
}

function formatWind(windKmh) {
  if (!Number.isFinite(windKmh)) return '—';
  if (state.settings.units === 'metric') return `${Math.round(windKmh)} km/h`;
  return `${Math.round(windKmh * 0.621371)} mph`;
}

function formatSpeedFromMph(mph) {
  if (!Number.isFinite(mph)) return '—';
  if (state.settings.units === 'metric') return `${Math.round(mph * 1.60934)} km/h`;
  return `${Math.round(mph)} mph`;
}

function formatRainRate(mmH) {
  if (!Number.isFinite(mmH) || mmH <= 0.05) return '0';
  if (state.settings.units === 'metric') return `${mmH.toFixed(1)} mm/h`;
  return `${(mmH / 25.4).toFixed(2)} in/h`;
}

function formatTimeShort(ts) {
  if (!ts) return '—';
  return new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(ts));
}

function announce(text) {
  els.liveStatus.textContent = '';
  requestAnimationFrame(() => {
    els.liveStatus.textContent = text;
  });
}

function updateInspectorText(info) {
  if (!info) {
    els.radarInspector.textContent = state.radarStatus === 'ok'
      ? 'Hover or tap radar to inspect reflectivity & rain rate.'
      : 'Radar preview unavailable — using 15-min forecast.';
    return;
  }
  const distPart = info.cardinal === 'Here'
    ? 'Your location'
    : `${info.distance.toFixed(1)} ${info.distUnit} ${info.cardinal}`;
  if (!info.active) {
    els.radarInspector.textContent = `${distPart} · Dry (< 18 dBZ)`;
  } else {
    els.radarInspector.textContent = `${distPart} · ${Math.round(info.dbz)} dBZ (${info.intensity}, ~${formatRainRate(info.rateMmH)})`;
  }
}

const radarView = createRadarCanvas(els.radarCanvas, {
  onInspect: updateInspectorText,
});
radarView.setUnits(state.settings.units);

function setActiveFrameUI(idx) {
  for (const btn of els.frameButtons) {
    const active = Number(btn.dataset.frameIdx) === idx;
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    btn.classList.toggle('is-active', active);
  }
  els.radarTimestamp.textContent = FRAME_LABELS[idx] || 'Latest';
}

function setPlayButtonUI(playing) {
  els.radarPlayBtn.setAttribute('aria-pressed', playing ? 'true' : 'false');
  els.radarPlayLabel.textContent = playing ? 'Pause' : 'Loop';
  const playPath = els.radarPlayIcon.querySelector('[data-icon="play"]');
  const pausePath = els.radarPlayIcon.querySelector('[data-icon="pause"]');
  if (playPath) playPath.style.display = playing ? 'none' : '';
  if (pausePath) pausePath.style.display = playing ? '' : 'none';
}

for (const btn of els.frameButtons) {
  btn.addEventListener('click', () => {
    radarView.stopPlayback();
    setPlayButtonUI(false);
    const idx = Number(btn.dataset.frameIdx);
    const applied = radarView.setFrame(idx);
    if (applied !== undefined) setActiveFrameUI(applied);
  });
}

els.radarPlayBtn.addEventListener('click', () => {
  const playing = radarView.togglePlayback((idx) => setActiveFrameUI(idx));
  setPlayButtonUI(playing);
});

function renderTimeline(blended) {
  const container = els.timelineChart;
  container.textContent = '';

  const maxMmH = Math.max(8, ...blended.buckets.map((b) => b.mmPerHour || 0));
  const frag = document.createDocumentFragment();

  for (const bucket of blended.buckets) {
    const col = document.createElement('div');
    col.className = 'timeline-col';
    col.setAttribute('role', 'listitem');
    col.dataset.source = bucket.source;
    col.dataset.intensity = bucket.intensity.toLowerCase();

    const bar = document.createElement('div');
    bar.className = 'timeline-bar';
    const pct = bucket.mmPerHour > 0.05
      ? Math.max(12, Math.min(100, Math.round((bucket.mmPerHour / maxMmH) * 100)))
      : 4;
    bar.style.setProperty('--bar-h', `${pct}%`);

    const label = `${bucket.minuteStart}–${bucket.minuteEnd} min: ${
      bucket.intensity === 'None'
        ? 'Dry'
        : `${bucket.intensity} (${formatRainRate(bucket.mmPerHour)})`
    } [${bucket.source === 'radar' ? 'Radar' : bucket.source === 'blended' ? 'Blended' : 'Open-Meteo'}]`;
    col.title = label;
    col.setAttribute('aria-label', label);

    col.appendChild(bar);
    frag.appendChild(col);
  }

  container.appendChild(frag);

  const wetBuckets = blended.buckets.filter((b) => b.intensity !== 'None').length;
  if (wetBuckets === 0) {
    if (state.radarStatus === 'ok') {
      els.timelineSummary.textContent = '0–45m radar & 45–120m Open-Meteo both show dry conditions.';
    } else if (state.radarStatus === 'outside_coverage') {
      els.timelineSummary.textContent = 'Open-Meteo 15-min forecast shows dry conditions for the next 2 hours.';
    } else if (state.radarStatus === 'error') {
      els.timelineSummary.textContent = 'Radar unavailable · Open-Meteo 15-min forecast shows dry conditions.';
    } else {
      els.timelineSummary.textContent = 'Checking radar & Open-Meteo 15-min forecast…';
    }
  } else {
    els.timelineSummary.textContent = `${wetBuckets * 5} min of precipitation expected over the next 2 hours.`;
  }
}

function renderRadarNotice() {
  if (state.radarStatus === 'error') {
    els.radarBanner.hidden = false;
    els.radarBanner.dataset.kind = 'error';
    els.radarBannerTitle.textContent = 'Live radar tiles unavailable';
    els.radarBannerBody.textContent = `${state.radarError || 'Mesonet WMS did not respond.'} Showing Open-Meteo 15-minute forecast instead.`;
    els.radarRetryBtn.hidden = false;
  } else if (state.radarStatus === 'outside_coverage') {
    els.radarBanner.hidden = false;
    els.radarBanner.dataset.kind = 'info';
    els.radarBannerTitle.textContent = 'Outside US NEXRAD radar coverage';
    els.radarBannerBody.textContent = 'Iowa State Mesonet composite covers the contiguous US. Showing Open-Meteo 15-minute forecast.';
    els.radarRetryBtn.hidden = true;
  } else {
    els.radarBanner.hidden = true;
  }
}

function renderUI() {
  if (state.location) {
    els.locationLabel.textContent = state.location.label;
    els.locationSource.textContent = describeLocationSource(state.location.source);
  }

  const blended = blendNowcast({
    radarResult: state.radarResult,
    radarStatus: state.radarStatus,
    openMeteo: state.openMeteo,
    units: state.settings.units,
  });

  // Hero card
  els.heroSection.dataset.severity = blended.severity;
  els.heroHeadline.textContent = blended.headline;
  els.heroSubline.textContent = blended.subline;

  const badgeText = blended.primarySource === 'radar'
    ? 'LIVE RADAR NOWCAST'
    : blended.primarySource === 'blended'
      ? 'RADAR + 15-MIN FORECAST'
      : 'OPEN-METEO 15-MIN FALLBACK';
  els.heroBadge.textContent = badgeText;

  els.heroUpdated.textContent = state.lastUpdatedAt
    ? `Updated ${formatTimeShort(state.lastUpdatedAt)}`
    : 'Updating…';

  // Metrics
  const cur = state.openMeteo?.current;
  els.heroMetaTemp.textContent = cur ? `${formatTemp(cur.tempC)} · ${cur.conditionLabel}` : '—';
  els.heroMetaHumidity.textContent = cur && Number.isFinite(cur.humidity) ? `${Math.round(cur.humidity)}%` : '—';
  els.heroMetaWind.textContent = cur ? formatWind(cur.windKmh) : '—';

  if (state.radarStatus === 'ok' && state.radarResult) {
    const m = state.radarResult.motion;
    els.heroMetaMotion.textContent = m.stormSpeedMph >= 2
      ? `${formatSpeedFromMph(m.stormSpeedMph)} ${m.bearingCardinal}`
      : state.radarResult.activePixelCount >= 12
        ? 'Stationary'
        : 'Clear sky';
    els.heroMetaConfidence.textContent = `${state.radarResult.confidenceLabel} (${state.radarResult.confidence}%)`;
    els.heroMetaTrend.textContent = state.radarResult.trend;
  } else if (state.radarStatus === 'loading') {
    els.heroMetaMotion.textContent = 'Scanning…';
    els.heroMetaConfidence.textContent = '—';
    els.heroMetaTrend.textContent = '—';
  } else {
    els.heroMetaMotion.textContent = 'N/A';
    els.heroMetaConfidence.textContent = 'Model';
    els.heroMetaTrend.textContent = 'Fallback';
  }

  // Forecast error notice (only when Open-Meteo fails)
  if (state.openMeteoError) {
    els.forecastError.hidden = false;
    els.forecastError.textContent = `Open-Meteo fallback error: ${state.openMeteoError}`;
  } else {
    els.forecastError.hidden = true;
  }

  renderRadarNotice();
  renderTimeline(blended);
  updateInspectorText(null);
  return blended;
}

const stormWatch = initStormWatch({
  elements: {
    alertToggle: document.getElementById('alert-toggle'),
    wakelockToggle: document.getElementById('wakelock-toggle'),
    chimeToggle: document.getElementById('chime-toggle'),
    wakelockBadge: document.getElementById('wakelock-badge'),
    testAlertBtn: document.getElementById('test-alert-btn'),
    helperText: document.getElementById('storm-watch-helper'),
    toast: document.getElementById('storm-toast'),
    toastTitle: document.getElementById('storm-toast-title'),
    toastBody: document.getElementById('storm-toast-body'),
    toastClose: document.getElementById('storm-toast-close'),
  },
  onActiveStateChange() {
    scheduleAutoRefresh();
  },
});

function ensureWorker() {
  if (radarWorker) return radarWorker;
  radarWorker = new Worker('./radarWorker.js', { type: 'module' });
  radarWorker.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg || msg.requestId !== state.requestId) return;

    if (msg.type === 'RESULT') {
      state.radarStatus = 'ok';
      state.radarError = null;
      state.radarResult = msg.analysis;
      state.lastUpdatedAt = msg.fetchedAt || Date.now();
      radarView.setData({
        frames: msg.frames,
        analysis: msg.analysis,
        latestDbzGridBuffer: msg.latestDbzGrid,
        frameIdx: 2,
      });
      setActiveFrameUI(2);
      setPlayButtonUI(false);
      const blended = renderUI();
      stormWatch.evaluate(blended);
      announce(`Radar updated. ${els.heroHeadline.textContent}`);
    } else if (msg.type === 'OUTSIDE_COVERAGE') {
      state.radarStatus = 'outside_coverage';
      state.radarError = msg.message;
      state.radarResult = null;
      radarView.setStatus('outside_coverage');
      setPlayButtonUI(false);
      const blended = renderUI();
      stormWatch.evaluate(blended);
    } else if (msg.type === 'ERROR') {
      state.radarStatus = 'error';
      state.radarError = msg.message;
      state.radarResult = null;
      radarView.setStatus('error');
      setPlayButtonUI(false);
      const blended = renderUI();
      stormWatch.evaluate(blended);
    }
  });

  radarWorker.addEventListener('error', () => {
    state.radarStatus = 'error';
    state.radarError = 'Radar Web Worker failed to start.';
    state.radarResult = null;
    radarView.setStatus('error');
    renderUI();
  });

  return radarWorker;
}

function refreshRadarOnly() {
  if (!state.location) return;
  state.requestId += 1;
  state.radarStatus = 'loading';
  state.radarError = null;
  radarView.setStatus('loading');
  renderUI();

  try {
    const worker = ensureWorker();
    worker.postMessage({
      type: 'ANALYZE',
      requestId: state.requestId,
      lat: state.location.lat,
      lon: state.location.lon,
      size: 400,
      halfDegLat: 0.5,
      horizonMinutes: 45,
    });
  } catch {
    state.radarStatus = 'error';
    state.radarError = 'Web Workers are not available in this browser.';
    radarView.setStatus('error');
    renderUI();
  }
}

async function refreshAll({ silent = false } = {}) {
  if (!state.location) return;
  els.refreshBtn.classList.add('is-spinning');
  els.refreshBtn.setAttribute('aria-busy', 'true');

  if (!silent) {
    state.radarStatus = 'loading';
    state.radarError = null;
    radarView.setStatus('loading');
  }
  state.openMeteoError = null;
  renderUI();

  // Kick off radar worker in parallel.
  refreshRadarOnly();

  // Kick off Open-Meteo fetch in parallel.
  if (openMeteoController) openMeteoController.abort();
  openMeteoController = new AbortController();
  try {
    const om = await fetchOpenMeteo(state.location.lat, state.location.lon, openMeteoController.signal);
    state.openMeteo = om;
    state.openMeteoError = null;
    state.lastUpdatedAt = om.fetchedAt;
  } catch (err) {
    if (err && err.name === 'AbortError') return;
    state.openMeteoError = (err && err.message) || 'Network error';
  } finally {
    els.refreshBtn.classList.remove('is-spinning');
    els.refreshBtn.removeAttribute('aria-busy');
    const blended = renderUI();
    if (state.radarStatus !== 'loading') {
      stormWatch.evaluate(blended);
    }
  }
}

function scheduleAutoRefresh() {
  if (autoRefreshTimer) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
  const watchActive = stormWatch.isStormWatchActive();
  if (watchActive || state.settings.autoRefresh) {
    const intervalMs = watchActive ? STORM_WATCH_REFRESH_MS : AUTO_REFRESH_MS;
    autoRefreshTimer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        refreshAll({ silent: true });
      }
    }, intervalMs);
  }
}

const drawerApi = initSettingsDrawer({
  drawer: document.getElementById('settings-drawer'),
  openBtn: document.getElementById('settings-open-btn'),
  closeBtn: document.getElementById('settings-close-btn'),
  coordForm: document.getElementById('coord-form'),
  latInput: document.getElementById('lat-input'),
  lonInput: document.getElementById('lon-input'),
  latError: document.getElementById('lat-error'),
  lonError: document.getElementById('lon-error'),
  coordStatus: document.getElementById('coord-status'),
  searchForm: document.getElementById('city-search-form'),
  searchInput: document.getElementById('city-search-input'),
  searchResults: document.getElementById('city-search-results'),
  searchStatus: document.getElementById('city-search-status'),
  presetContainer: document.getElementById('preset-buttons'),
  unitsFieldset: document.getElementById('units-fieldset'),
  autoRefreshInput: document.getElementById('auto-refresh-toggle'),
  onSaveCoords(lat, lon) {
    const label = formatCoords(lat, lon);
    state.settings.manualLocation = { lat, lon, label };
    saveSettings(state.settings);
    state.location = { lat, lon, label, source: 'manual' };
    stormWatch.syncLocation(state.location);
    announce(`Location set to ${label}`);
    refreshAll();
  },
  onSearchCities: searchCities,
  onSelectCity(city) {
    const label = city.label || formatCoords(city.lat, city.lon);
    state.settings.manualLocation = { lat: city.lat, lon: city.lon, label };
    saveSettings(state.settings);
    state.location = { lat: city.lat, lon: city.lon, label, source: 'manual' };
    stormWatch.syncLocation(state.location);
    drawerApi.syncState({
      lat: city.lat,
      lon: city.lon,
      units: state.settings.units,
      autoRefresh: state.settings.autoRefresh,
    });
    announce(`Location set to ${label}`);
    refreshAll();
  },
  async onPresetAuto() {
    state.settings.manualLocation = null;
    saveSettings(state.settings);
    els.locationLabel.textContent = 'Locating…';
    state.location = await resolveInitialLocation(state.settings, { ignoreManual: true });
    stormWatch.syncLocation(state.location);
    drawerApi.syncState({
      lat: state.location.lat,
      lon: state.location.lon,
      units: state.settings.units,
      autoRefresh: state.settings.autoRefresh,
    });
    announce(`Using ${state.location.label}`);
    refreshAll();
  },
  onUnitsChange(units) {
    state.settings.units = units;
    saveSettings(state.settings);
    radarView.setUnits(units);
    renderUI();
  },
  onAutoRefreshChange(enabled) {
    state.settings.autoRefresh = enabled;
    saveSettings(state.settings);
    scheduleAutoRefresh();
  },
});

els.refreshBtn.addEventListener('click', () => refreshAll());
els.radarRetryBtn.addEventListener('click', () => refreshRadarOnly());

async function boot() {
  state.location = await resolveInitialLocation(state.settings);
  stormWatch.syncLocation(state.location);
  drawerApi.syncState({
    lat: state.location.lat,
    lon: state.location.lon,
    units: state.settings.units,
    autoRefresh: state.settings.autoRefresh,
  });
  scheduleAutoRefresh();
  await refreshAll();
}

initPwa({
  installBtn: document.getElementById('install-btn'),
  iosDialog: document.getElementById('ios-install-dialog'),
});

boot();
