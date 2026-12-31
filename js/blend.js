/**
 * Blends live radar Web Worker nowcast (0–45 min) with Open-Meteo 15-min forecast
 * (45–120 min, or full 0–120 min fallback when radar is clear/unavailable/outside CONUS).
 */

import { MIN_ACTIVE_DBZ } from './radarMath.js';

const OPEN_METEO_WET_THRESHOLD_MMH = 0.2;

function mmHToIntensityLabel(mmH) {
  if (mmH < OPEN_METEO_WET_THRESHOLD_MMH) return 'None';
  if (mmH < 2.5) return 'Light';
  if (mmH < 7.6) return 'Moderate';
  return 'Heavy';
}

function labelToSeverity(label) {
  if (label === 'Heavy') return 'heavy';
  if (label === 'Moderate') return 'moderate';
  if (label === 'Light') return 'light';
  return 'clear';
}

function sampleOpenMeteoMmH(openMeteo, minuteOffset) {
  if (!openMeteo || !Array.isArray(openMeteo.minutely15) || openMeteo.minutely15.length === 0) {
    return null;
  }
  const slots = openMeteo.minutely15;
  // Each slot covers [offsetMinutes, offsetMinutes + 15).
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    if (minuteOffset >= s.offsetMinutes && minuteOffset < s.offsetMinutes + 15) {
      return {
        mmPerHour: s.mmPerHour ?? 0,
        weatherCode: s.weatherCode ?? 0,
      };
    }
  }
  // If minuteOffset is before the first slot, use first if close.
  if (minuteOffset < slots[0].offsetMinutes && slots[0].offsetMinutes - minuteOffset <= 15) {
    return {
      mmPerHour: slots[0].mmPerHour ?? 0,
      weatherCode: slots[0].weatherCode ?? 0,
    };
  }
  return null;
}

function findFirstOpenMeteoRain(buckets, startMinute = 0) {
  for (const b of buckets) {
    if (b.minuteStart < startMinute) continue;
    if (b.mmPerHour >= OPEN_METEO_WET_THRESHOLD_MMH) {
      return b.minuteStart;
    }
  }
  return null;
}

function formatDuration(minutes, capped = false) {
  if (!minutes || minutes <= 0) return '';
  if (capped) return `${minutes}+ min`;
  return `~${minutes} min`;
}

function formatSpeed(mph, units) {
  if (units === 'metric') {
    return `${Math.round(mph * 1.60934)} km/h`;
  }
  return `${Math.round(mph)} mph`;
}

/**
 * Produce unified hero readout + 24 five-minute timeline buckets (0..120 min).
 */
export function blendNowcast({ radarResult = null, radarStatus = 'loading', openMeteo = null, units = 'imperial' }) {
  const radarReady = radarStatus === 'ok' && Boolean(radarResult);
  const radarHasEcho = radarReady && (radarResult.isCurrentlyRaining || radarResult.etaMinutes !== null);
  const radarWetAt45 =
    radarReady &&
    Array.isArray(radarResult.timeline) &&
    radarResult.timeline.length >= 45 &&
    radarResult.timeline[44].dbz >= MIN_ACTIVE_DBZ;

  // Build 24 5-minute buckets: [0..5), [5..10), ..., [115..120).
  const buckets = [];
  for (let start = 0; start < 120; start += 5) {
    const end = start + 5;
    let mmPerHour = 0;
    let dbz = 0;
    let source = 'open-meteo';
    let hasData = false;

    if (start < 45 && radarHasEcho && Array.isArray(radarResult.timeline)) {
      let sumMmH = 0;
      let maxDbz = 0;
      let count = 0;
      for (let m = start; m < end && m < radarResult.timeline.length; m++) {
        const p = radarResult.timeline[m];
        sumMmH += p.rainRateMmH || 0;
        if ((p.dbz || 0) > maxDbz) maxDbz = p.dbz;
        count++;
      }
      mmPerHour = count > 0 ? sumMmH / count : 0;
      dbz = maxDbz;
      source = 'radar';
      hasData = true;
    } else {
      const om = sampleOpenMeteoMmH(openMeteo, start + 2.5);
      if (om !== null) {
        mmPerHour = om.mmPerHour;
        hasData = true;
      } else if (start < 45 && radarReady) {
        mmPerHour = 0;
        hasData = true;
      }
      source = start === 45 && radarWetAt45 ? 'blended' : 'open-meteo';
    }

    const intensity = mmPerHour >= OPEN_METEO_WET_THRESHOLD_MMH || dbz >= MIN_ACTIVE_DBZ
      ? (dbz >= MIN_ACTIVE_DBZ
          ? (dbz >= 45 ? 'Heavy' : dbz >= 30 ? 'Moderate' : 'Light')
          : mmHToIntensityLabel(mmPerHour))
      : 'None';

    buckets.push({
      minuteStart: start,
      minuteEnd: end,
      mmPerHour,
      dbz,
      intensity,
      source,
      hasData,
    });
  }

  const omRainStart = openMeteo ? findFirstOpenMeteoRain(buckets, 0) : null;
  const omRainLater = openMeteo ? findFirstOpenMeteoRain(buckets, 45) : null;
  const peakBucketMmH = buckets.reduce((acc, b) => Math.max(acc, b.mmPerHour), 0);

  let headline = 'Checking local radar…';
  let subline = 'Loading NEXRAD reflectivity and 15-min forecast';
  let severity = 'clear';
  let primarySource = radarHasEcho ? 'radar' : (openMeteo ? 'open-meteo' : 'radar');
  let etaMinutes = null;
  let durationMinutes = 0;
  let durationCapped = false;
  let intensityLabel = 'None';
  let confidence = radarReady ? radarResult.confidence : null;
  let confidenceLabel = radarReady ? radarResult.confidenceLabel : '—';
  let stormSpeedMph = radarReady ? radarResult.motion.stormSpeedMph : null;
  let bearing = radarReady ? radarResult.motion.bearing : null;
  let bearingCardinal = radarReady ? radarResult.motion.bearingCardinal : '—';
  let trend = radarReady ? radarResult.trend : '—';

  if (radarHasEcho) {
    etaMinutes = radarResult.etaMinutes;
    durationMinutes = radarResult.durationMinutes;
    durationCapped = radarResult.durationCapped;
    intensityLabel = radarResult.intensityLabel;
    severity = labelToSeverity(intensityLabel);
    primarySource = omRainLater !== null ? 'blended' : 'radar';

    const motionText = stormSpeedMph >= 2
      ? `Moving ${bearingCardinal} at ${formatSpeed(stormSpeedMph, units)}`
      : 'Nearly stationary';

    if (radarResult.isCurrentlyRaining) {
      headline = 'Currently raining';
      const rem = durationMinutes > 0
        ? `${formatDuration(durationMinutes, durationCapped)} remaining`
        : 'Passing overhead';
      subline = `${intensityLabel} · ${rem} · ${motionText}`;
    } else {
      headline = `Rain starting in ~${etaMinutes} min`;
      const dur = durationMinutes > 0 ? `Lasting ${formatDuration(durationMinutes, durationCapped)}` : 'Brief shower';
      subline = `${intensityLabel} · ${dur} · ${confidenceLabel} confidence (${confidence}%)`;
    }
  } else if (radarStatus === 'loading' && !openMeteo) {
    headline = 'Checking local radar…';
    subline = 'Fetching live NEXRAD tiles and 15-minute model forecast';
  } else if (omRainStart !== null) {
    // Either radar is clear nearby (e.g. storm developing/beyond 45 min) or radar failed/outside CONUS.
    primarySource = radarReady ? 'blended' : 'open-meteo';
    etaMinutes = omRainStart;
    intensityLabel = mmHToIntensityLabel(peakBucketMmH);
    severity = labelToSeverity(intensityLabel);

    // Count duration from Open-Meteo buckets.
    let dur = 0;
    for (const b of buckets) {
      if (b.minuteStart < omRainStart) continue;
      if (b.mmPerHour >= OPEN_METEO_WET_THRESHOLD_MMH) dur += 5;
      else if (dur > 0) break;
    }
    durationMinutes = dur;
    durationCapped = omRainStart + dur >= 120;

    if (omRainStart === 0) {
      headline = 'Rain likely now';
    } else {
      headline = `Rain likely in ~${omRainStart} min`;
    }

    const prefix = radarReady
      ? 'Radar clear nearby'
      : radarStatus === 'outside_coverage'
        ? 'Outside US radar'
        : radarStatus === 'error'
          ? 'Radar unavailable'
          : 'Forecast mode';
    subline = `${prefix} · Open-Meteo 15-min forecast (${intensityLabel.toLowerCase()})`;
  } else if (radarReady || openMeteo) {
    headline = 'Clear for the next 2 hours';
    primarySource = radarReady && openMeteo ? 'blended' : (radarReady ? 'radar' : 'open-meteo');
    if (radarReady && openMeteo) {
      subline = radarResult.activePixelCount >= 12
        ? 'Echoes nearby are not moving toward you · Open-Meteo dry'
        : 'No precipitation echoes upwind or in 15-min forecast';
    } else if (radarReady) {
      subline = 'No upwind precipitation echoes detected on radar';
    } else if (radarStatus === 'outside_coverage') {
      subline = 'Open-Meteo 15-min forecast shows dry conditions (outside US NEXRAD)';
    } else {
      subline = 'Open-Meteo 15-min forecast shows dry conditions (radar unavailable)';
    }
  } else if (radarStatus === 'error' && !openMeteo) {
    headline = 'Weather data unavailable';
    subline = 'Unable to reach radar or Open-Meteo. Check your connection and retry.';
  }

  return {
    headline,
    subline,
    severity,
    primarySource,
    etaMinutes,
    durationMinutes,
    durationCapped,
    intensityLabel,
    confidence,
    confidenceLabel,
    stormSpeedMph,
    bearing,
    bearingCardinal,
    trend,
    buckets,
    radarHasEcho,
  };
}
