import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MIN_ACTIVE_DBZ,
  rgbToDbz,
  dbzToRainRate,
  classifyIntensity,
  computeBBox,
  isWithinConusRadar,
  bearingToCardinal,
  analyzeRadarFrames,
} from '../js/radarMath.js';

import { blendNowcast } from '../js/blend.js';

/**
 * Render a synthetic RGBA frame with a multi-ring Gaussian rain cell
 * (emulating quantized NEXRAD N0R RGB colors).
 */
function makeSyntheticFrame(width, height, centerX, centerY, radiusX, radiusY, peakDbz = 45) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  const colorMap = [
    { dbz: 10, rgb: [1, 160, 246] },   // clutter (< 18 dBZ)
    { dbz: 15, rgb: [0, 0, 246] },     // clutter (< 18 dBZ)
    { dbz: 20, rgb: [0, 255, 0] },
    { dbz: 25, rgb: [0, 200, 0] },
    { dbz: 30, rgb: [0, 144, 0] },
    { dbz: 35, rgb: [255, 255, 0] },
    { dbz: 40, rgb: [231, 192, 0] },
    { dbz: 45, rgb: [255, 144, 0] },
    { dbz: 50, rgb: [255, 0, 0] },
  ];

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = (x - centerX) / radiusX;
      const dy = (y - centerY) / radiusY;
      const d2 = dx * dx + dy * dy;
      if (d2 > 2.2) continue;

      const rawDbz = peakDbz * Math.exp(-d2 * 1.15);
      // Quantize down to nearest 5 dBZ bucket
      const q = Math.floor(rawDbz / 5) * 5;
      if (q < 10) continue;

      const entry = colorMap.find((c) => c.dbz === Math.min(50, q));
      if (!entry) continue;

      const idx = (y * width + x) * 4;
      rgba[idx] = entry.rgb[0];
      rgba[idx + 1] = entry.rgb[1];
      rgba[idx + 2] = entry.rgb[2];
      rgba[idx + 3] = 255;
    }
  }
  return rgba;
}

test('rgbToDbz maps IEM N0R palette and filters < 18 dBZ clutter', () => {
  assert.equal(rgbToDbz(0, 236, 236, 255), 0); // 5 dBZ filtered
  assert.equal(rgbToDbz(1, 160, 246, 255), 0); // 10 dBZ filtered
  assert.equal(rgbToDbz(0, 0, 246, 255), 0);   // 15 dBZ filtered
  assert.equal(rgbToDbz(0, 255, 0, 0), 0);     // transparent
  assert.equal(rgbToDbz(120, 120, 120, 255), 0); // off-palette gray

  assert.equal(rgbToDbz(0, 255, 0, 255), 20);
  assert.equal(rgbToDbz(0, 200, 0, 255), 25);
  assert.equal(rgbToDbz(0, 144, 0, 255), 30);
  assert.equal(rgbToDbz(255, 255, 0, 255), 35);
  assert.equal(rgbToDbz(231, 192, 0, 255), 40);
  assert.equal(rgbToDbz(255, 144, 0, 255), 45);
  assert.equal(rgbToDbz(255, 0, 0, 255), 50);
  assert.equal(rgbToDbz(214, 0, 0, 255), 55);
  assert.equal(rgbToDbz(255, 0, 240, 255), 65);
});

test('dbzToRainRate follows Marshall-Palmer Z = 200 * R^1.6', () => {
  assert.equal(dbzToRainRate(0), 0);
  assert.equal(dbzToRainRate(15), 0);

  // Verify forward relation: 200 * R^1.6 === 10^(dBZ/10)
  for (const dbz of [20, 30, 40, 50]) {
    const r = dbzToRainRate(dbz);
    const zBack = 200 * Math.pow(r, 1.6);
    const zExpected = Math.pow(10, dbz / 10);
    assert.ok(Math.abs(zBack - zExpected) / zExpected < 1e-6);
  }
  assert.ok(dbzToRainRate(40) > 10 && dbzToRainRate(40) < 15); // ~11.5 mm/h
});

test('classifyIntensity and bearingToCardinal', () => {
  assert.equal(classifyIntensity(0), 'None');
  assert.equal(classifyIntensity(17), 'None');
  assert.equal(classifyIntensity(20), 'Light');
  assert.equal(classifyIntensity(35), 'Moderate');
  assert.equal(classifyIntensity(45), 'Heavy');
  assert.equal(classifyIntensity(60), 'Heavy');

  assert.equal(bearingToCardinal(0), 'N');
  assert.equal(bearingToCardinal(90), 'E');
  assert.equal(bearingToCardinal(180), 'S');
  assert.equal(bearingToCardinal(270), 'W');
  assert.equal(bearingToCardinal(45), 'NE');
  assert.equal(bearingToCardinal(359), 'N');
});

test('computeBBox applies cos(lat) horizontal distance correction', () => {
  const lat = 41.88;
  const lon = -87.63;
  const bbox = computeBBox(lat, lon, 0.5, 400);

  assert.equal(isWithinConusRadar(lat, lon), true);
  assert.equal(isWithinConusRadar(51.5074, -0.1278), false);

  assert.ok(bbox.halfDegLon > bbox.halfDegLat);
  const ratio = bbox.metersPerPixelX / bbox.metersPerPixelY;
  assert.ok(Math.abs(ratio - 1.0) < 0.01, `Expected square pixels, got ratio ${ratio}`);
  const parts = bbox.bboxString.split(',').map(Number);
  assert.equal(parts.length, 4);
  assert.ok(parts[0] < lon && parts[2] > lon);
  assert.ok(parts[1] < lat && parts[3] > lat);
});

test('synthetic 3-frame moving storm recovers speed, bearing, ETA, and duration', () => {
  const size = 400;
  const lat = 40.0;
  const lon = -88.0;
  const dtMinutes = 5;

  // Storm moves East-Northeast at (+10, -4) px per 5-min frame (~35 mph).
  // Frame 2 (now) center at (164, 214) -> upwind west-southwest of (200, 200).
  const uTrue = 10;
  const vTrue = -4;
  const f2x = 164;
  const f2y = 214;

  const frames = [
    makeSyntheticFrame(size, size, f2x - 2 * uTrue, f2y - 2 * vTrue, 26, 20, 45),
    makeSyntheticFrame(size, size, f2x - uTrue, f2y - vTrue, 26, 20, 45),
    makeSyntheticFrame(size, size, f2x, f2y, 26, 20, 45),
  ];

  const bbox = computeBBox(lat, lon, 0.5, size);
  const vxMs = (uTrue * bbox.metersPerPixelX) / (dtMinutes * 60);
  const vyMs = (vTrue * bbox.metersPerPixelY) / (dtMinutes * 60);
  const trueSpeedMph = Math.hypot(vxMs, vyMs) * 2.23694;
  const trueBearing = ((Math.atan2(vxMs, -vyMs) * 180) / Math.PI + 360) % 360;

  const res = analyzeRadarFrames(frames, size, size, {
    lat,
    lon,
    halfDegLat: 0.5,
    dtMinutes,
    horizonMinutes: 45,
  });

  // Compute expected ETA along the cell centerline:
  // Center is at (200, 200); cell center hits (200, 200) around t = 3.6 * 5 = 18 min.
  // Leading edge (d2 <= 2.2 -> ~20px width at >= 18 dBZ) arrives ~8-11 min before centerline (~7-12 min).
  const speedErrPct = Math.abs(res.motion.stormSpeedMph - trueSpeedMph) / trueSpeedMph;
  let bearingDiff = Math.abs(res.motion.bearing - trueBearing);
  if (bearingDiff > 180) bearingDiff = 360 - bearingDiff;

  assert.ok(speedErrPct < 0.15, `Speed err too high: got ${res.motion.stormSpeedMph.toFixed(1)}, expected ${trueSpeedMph.toFixed(1)}`);
  assert.ok(bearingDiff < 15, `Bearing err too high: got ${res.motion.bearing.toFixed(1)}°, expected ${trueBearing.toFixed(1)}°`);
  assert.equal(res.isCurrentlyRaining, false);
  assert.ok(res.etaMinutes !== null && res.etaMinutes >= 5 && res.etaMinutes <= 16, `Unexpected ETA: ${res.etaMinutes}`);
  assert.ok(res.durationMinutes >= 8, `Unexpected duration: ${res.durationMinutes}`);
  assert.equal(res.intensityLabel, 'Moderate');
  assert.ok(res.confidence >= 60, `Expected high confidence, got ${res.confidence}`);
  assert.equal(res.trend, 'Steady');
});

test('synthetic fast storm (20 px / 5 min) converges with coarse-to-fine pyramid', () => {
  const size = 400;
  const uTrue = 20;
  const vTrue = 6;
  const f2x = 135;
  const f2y = 180;

  const frames = [
    makeSyntheticFrame(size, size, f2x - 2 * uTrue, f2y - 2 * vTrue, 30, 24, 40),
    makeSyntheticFrame(size, size, f2x - uTrue, f2y - vTrue, 30, 24, 40),
    makeSyntheticFrame(size, size, f2x, f2y, 30, 24, 40),
  ];

  const res = analyzeRadarFrames(frames, size, size, { lat: 38.0, lon: -90.0 });
  const uErr = Math.abs(res.motion.uPxPerFrame - uTrue);
  const vErr = Math.abs(res.motion.vPxPerFrame - vTrue);
  assert.ok(uErr < 3, `Expected u near ${uTrue}, got ${res.motion.uPxPerFrame.toFixed(2)}`);
  assert.ok(vErr < 3, `Expected v near ${vTrue}, got ${res.motion.vPxPerFrame.toFixed(2)}`);
  assert.ok(res.etaMinutes !== null && res.etaMinutes > 0 && res.etaMinutes < 25);
});

test('storm directly over center reports Currently raining', () => {
  const size = 400;
  const frames = [
    makeSyntheticFrame(size, size, 190, 200, 25, 25, 50),
    makeSyntheticFrame(size, size, 195, 200, 25, 25, 50),
    makeSyntheticFrame(size, size, 200, 200, 25, 25, 50),
  ];

  const res = analyzeRadarFrames(frames, size, size, { lat: 35.0, lon: -85.0 });
  assert.equal(res.isCurrentlyRaining, true);
  assert.equal(res.etaMinutes, 0);
  assert.equal(res.intensityLabel, 'Heavy');
  assert.ok(res.peakDbz >= 45);
});

test('clear frames report no rain and high confidence', () => {
  const size = 400;
  const empty = new Uint8ClampedArray(size * size * 4);
  const res = analyzeRadarFrames([empty, empty, empty], size, size, { lat: 41.88, lon: -87.63 });
  assert.equal(res.etaMinutes, null);
  assert.equal(res.isCurrentlyRaining, false);
  assert.equal(res.intensityLabel, 'None');
  assert.equal(res.trend, 'Clear');
  assert.equal(res.confidence, 90);
});

test('blendNowcast handles radar echo, Open-Meteo fallback, and clear 2-hour window', () => {
  const dryOpenMeteo = {
    minutely15: Array.from({ length: 10 }, (_, i) => ({
      offsetMinutes: i * 15,
      mmPerHour: 0,
      weatherCode: 0,
    })),
  };

  const wetLaterOpenMeteo = {
    minutely15: Array.from({ length: 10 }, (_, i) => ({
      offsetMinutes: i * 15,
      mmPerHour: i >= 4 ? 3.2 : 0, // starts at +60 min
      weatherCode: i >= 4 ? 61 : 0,
    })),
  };

  const clearRadar = {
    isCurrentlyRaining: false,
    etaMinutes: null,
    durationMinutes: 0,
    durationCapped: false,
    intensityLabel: 'None',
    confidence: 90,
    confidenceLabel: 'High',
    activePixelCount: 0,
    trend: 'Clear',
    motion: { stormSpeedMph: 0, bearing: 0, bearingCardinal: '—' },
    timeline: Array.from({ length: 46 }, (_, m) => ({ minute: m, dbz: 0, rainRateMmH: 0 })),
  };

  // Both clear
  const bClear = blendNowcast({ radarResult: clearRadar, radarStatus: 'ok', openMeteo: dryOpenMeteo });
  assert.equal(bClear.headline, 'Clear for the next 2 hours');
  assert.equal(bClear.severity, 'clear');
  assert.equal(bClear.buckets.length, 24);

  // Radar clear, Open-Meteo rain at +60 min
  const bLater = blendNowcast({ radarResult: clearRadar, radarStatus: 'ok', openMeteo: wetLaterOpenMeteo });
  assert.equal(bLater.headline, 'Rain likely in ~60 min');
  assert.equal(bLater.primarySource, 'blended');
  assert.equal(bLater.severity, 'moderate');

  // Radar error fallback uses Open-Meteo
  const bFallback = blendNowcast({ radarResult: null, radarStatus: 'error', openMeteo: wetLaterOpenMeteo });
  assert.equal(bFallback.headline, 'Rain likely in ~60 min');
  assert.equal(bFallback.primarySource, 'open-meteo');
  assert.match(bFallback.subline, /Radar unavailable/);

  // Radar upwind echo wins 0-45 min window
  const radarEcho = {
    ...clearRadar,
    etaMinutes: 14,
    durationMinutes: 20,
    intensityLabel: 'Moderate',
    confidence: 84,
    confidenceLabel: 'High',
    activePixelCount: 500,
    motion: { stormSpeedMph: 28, bearing: 68, bearingCardinal: 'ENE' },
    timeline: Array.from({ length: 46 }, (_, m) => ({
      minute: m,
      dbz: m >= 14 && m < 34 ? 35 : 0,
      rainRateMmH: m >= 14 && m < 34 ? 5.6 : 0,
    })),
  };
  const bRadar = blendNowcast({ radarResult: radarEcho, radarStatus: 'ok', openMeteo: dryOpenMeteo });
  assert.equal(bRadar.headline, 'Rain starting in ~14 min');
  assert.equal(bRadar.primarySource, 'radar');
  assert.equal(bRadar.severity, 'moderate');
  assert.equal(bRadar.buckets[3].source, 'radar');
  assert.equal(bRadar.buckets[10].source, 'open-meteo');
  assert.ok(MIN_ACTIVE_DBZ === 18);
});
