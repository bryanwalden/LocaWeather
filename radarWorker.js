/**
 * Weather or Not — Radar Nowcasting Web Worker (ES Module)
 * Fetches the last 3 timestamped IEM NEXRAD N0R WMS tiles (-10m, -5m, now),
 * decodes pixels via OffscreenCanvas, runs Lucas-Kanade optical flow +
 * semi-Lagrangian backward extrapolation, and transfers bitmaps + dBZ grid.
 */

import {
  DEFAULT_DT_MINUTES,
  DEFAULT_GRID_SIZE,
  DEFAULT_HALF_DEG_LAT,
  DEFAULT_HORIZON_MINUTES,
  analyzeRadarFrames,
  computeBBox,
  isWithinConusRadar,
} from './js/radarMath.js';

const IEM_WMS_BASE = 'https://mesonet.agron.iastate.edu/cgi-bin/wms/nexrad/n0r.cgi';
const WMS_LAYERS = [
  { layer: 'nexrad-n0r-m10m', label: '-10m', offsetMinutes: -10 },
  { layer: 'nexrad-n0r-m05m', label: '-5m', offsetMinutes: -5 },
  { layer: 'nexrad-n0r', label: 'Now', offsetMinutes: 0 },
];
const FETCH_TIMEOUT_MS = 12000;

let activeController = null;

function buildWmsUrl(layer, bboxString, size, cacheBucket) {
  const params = new URLSearchParams({
    SERVICE: 'WMS',
    VERSION: '1.1.1',
    REQUEST: 'GetMap',
    LAYERS: layer,
    STYLES: '',
    FORMAT: 'image/png',
    TRANSPARENT: 'TRUE',
    SRS: 'EPSG:4326',
    WIDTH: String(size),
    HEIGHT: String(size),
    BBOX: bboxString,
    _t: String(cacheBucket),
  });
  return `${IEM_WMS_BASE}?${params.toString()}`;
}

async function fetchRadarTile(url, signal) {
  const response = await fetch(url, {
    mode: 'cors',
    credentials: 'omit',
    cache: 'default',
    signal,
  });

  if (!response.ok) {
    throw new Error(`WMS HTTP ${response.status} ${response.statusText}`.trim());
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (!contentType.startsWith('image/')) {
    throw new Error(`Unexpected WMS response type: ${contentType || 'unknown'}`);
  }

  const blob = await response.blob();
  if (blob.size === 0) {
    throw new Error('Received empty radar image from Mesonet WMS.');
  }

  return createImageBitmap(blob);
}

self.addEventListener('message', async (event) => {
  const msg = event.data;
  if (!msg || msg.type !== 'ANALYZE') return;

  const {
    requestId,
    lat,
    lon,
    size = DEFAULT_GRID_SIZE,
    halfDegLat = DEFAULT_HALF_DEG_LAT,
    horizonMinutes = DEFAULT_HORIZON_MINUTES,
  } = msg;

  // Cancel any previous in-flight tile fetch.
  if (activeController) {
    activeController.abort();
    activeController = null;
  }

  if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') {
    self.postMessage({
      type: 'ERROR',
      requestId,
      code: 'OFFSCREEN_UNSUPPORTED',
      message: 'This browser does not support OffscreenCanvas inside Web Workers.',
    });
    return;
  }

  const bbox = computeBBox(lat, lon, halfDegLat, size);

  if (!isWithinConusRadar(lat, lon)) {
    self.postMessage({
      type: 'OUTSIDE_COVERAGE',
      requestId,
      bbox,
      message: 'Location is outside the US NEXRAD radar mosaic coverage area.',
    });
    return;
  }

  const controller = new AbortController();
  activeController = controller;
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, FETCH_TIMEOUT_MS);

  const bitmaps = [];

  try {
    const cacheBucket = Math.floor(Date.now() / 120000); // 2-minute cache bucket
    const urls = WMS_LAYERS.map((entry) => buildWmsUrl(entry.layer, bbox.bboxString, size, cacheBucket));

    const fetchedBitmaps = await Promise.all(
      urls.map((url) => fetchRadarTile(url, controller.signal))
    );
    bitmaps.push(...fetchedBitmaps);

    // Bail out if superseded by a newer request.
    if (controller.signal.aborted) {
      for (const bm of bitmaps) bm.close();
      return;
    }

    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      throw new Error('Could not initialize 2D OffscreenCanvas context.');
    }

    const framesRgba = [];
    for (const bm of bitmaps) {
      ctx.clearRect(0, 0, size, size);
      ctx.drawImage(bm, 0, 0, size, size);
      const imgData = ctx.getImageData(0, 0, size, size);
      framesRgba.push(imgData.data);
    }

    const fullAnalysis = analyzeRadarFrames(framesRgba, size, size, {
      lat,
      lon,
      halfDegLat,
      dtMinutes: DEFAULT_DT_MINUTES,
      horizonMinutes,
    });

    const { latestDbzGrid, ...analysis } = fullAnalysis;
    const dbzBuffer = latestDbzGrid.buffer;

    self.postMessage(
      {
        type: 'RESULT',
        requestId,
        analysis,
        frameMeta: WMS_LAYERS,
        frames: bitmaps,
        latestDbzGrid: dbzBuffer,
        fetchedAt: Date.now(),
      },
      [...bitmaps, dbzBuffer]
    );
  } catch (err) {
    for (const bm of bitmaps) {
      try { bm.close(); } catch { /* ignore */ }
    }

    // Ignore intentional aborts caused by a newer request.
    if (err && err.name === 'AbortError' && !timedOut) {
      return;
    }

    const code = timedOut ? 'TIMEOUT' : 'CORS_OR_NETWORK';
    const message = timedOut
      ? 'Iowa State Mesonet radar WMS timed out after 12 seconds.'
      : (err && err.message) || 'Could not load radar tiles due to a network or CORS error.';

    self.postMessage({
      type: 'ERROR',
      requestId,
      code,
      message,
      bbox,
    });
  } finally {
    clearTimeout(timeoutId);
    if (activeController === controller) {
      activeController = null;
    }
  }
});
