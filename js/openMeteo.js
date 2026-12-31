/**
 * Open-Meteo client for current observations and 15-minute precipitation fallback.
 * No API key required.
 */

const OPEN_METEO_URL = 'https://api.open-meteo.com/v1/forecast';

const WMO_LABELS = new Map([
  [0, 'Clear'],
  [1, 'Mostly clear'],
  [2, 'Partly cloudy'],
  [3, 'Overcast'],
  [45, 'Fog'],
  [48, 'Rime fog'],
  [51, 'Light drizzle'],
  [53, 'Drizzle'],
  [55, 'Dense drizzle'],
  [56, 'Freezing drizzle'],
  [57, 'Heavy freezing drizzle'],
  [61, 'Light rain'],
  [63, 'Rain'],
  [65, 'Heavy rain'],
  [66, 'Freezing rain'],
  [67, 'Heavy freezing rain'],
  [71, 'Light snow'],
  [73, 'Snow'],
  [75, 'Heavy snow'],
  [77, 'Snow grains'],
  [80, 'Light showers'],
  [81, 'Showers'],
  [82, 'Heavy showers'],
  [85, 'Snow showers'],
  [86, 'Heavy snow showers'],
  [95, 'Thunderstorm'],
  [96, 'Storm with hail'],
  [99, 'Severe thunderstorm'],
]);

export function wmoToLabel(code) {
  return WMO_LABELS.get(code) || 'Conditions';
}

/**
 * Parse Open-Meteo local ISO timestamp strings (e.g. "2026-12-30T21:30") into
 * UTC-agnostic minute stamps so offsets stay exact regardless of browser TZ.
 */
function parseLocalIsoMinutes(isoStr) {
  if (typeof isoStr !== 'string') return NaN;
  const m = isoStr.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return NaN;
  const [, y, mo, d, h, mi] = m;
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi)) / 60000;
}

/**
 * Fetch current conditions + next 3 hours of minutely_15 precipitation in SI units
 * (Celsius, km/h, mm) so unit toggles convert instantaneously without re-fetching.
 */
export async function fetchOpenMeteo(lat, lon, externalSignal) {
  const params = new URLSearchParams({
    latitude: lat.toFixed(4),
    longitude: lon.toFixed(4),
    current: 'temperature_2m,relative_humidity_2m,wind_speed_10m,weather_code',
    minutely_15: 'precipitation,rain,weather_code',
    forecast_minutely_15: '12',
    timezone: 'auto',
  });

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (externalSignal) externalSignal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), 10000);

  try {
    const res = await fetch(`${OPEN_METEO_URL}?${params.toString()}`, {
      mode: 'cors',
      credentials: 'omit',
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Open-Meteo HTTP ${res.status}`);
    }
    const data = await res.json();
    if (!data || !data.current || !data.minutely_15) {
      throw new Error('Unexpected Open-Meteo response format');
    }

    const refMinutes = parseLocalIsoMinutes(data.current.time);
    const times = data.minutely_15.time || [];
    const precips = data.minutely_15.precipitation || [];
    const rains = data.minutely_15.rain || [];
    const codes = data.minutely_15.weather_code || [];

    const minutely15 = [];
    for (let i = 0; i < times.length; i++) {
      const slotMinutes = parseLocalIsoMinutes(times[i]);
      const offsetMinutes = Number.isFinite(refMinutes) && Number.isFinite(slotMinutes)
        ? Math.round(slotMinutes - refMinutes)
        : i * 15;
      const precipMm15 = Number(precips[i]) || 0;
      const rainMm15 = Number(rains[i]) || 0;
      minutely15.push({
        timeIso: times[i],
        offsetMinutes,
        precipMm15,
        rainMm15,
        // 15-min accumulation converted to mm/h rate for direct radar comparison.
        mmPerHour: precipMm15 * 4,
        weatherCode: Number(codes[i]) || 0,
      });
    }

    const weatherCode = Number(data.current.weather_code) || 0;

    return {
      current: {
        timeIso: data.current.time,
        tempC: Number(data.current.temperature_2m),
        humidity: Number(data.current.relative_humidity_2m),
        windKmh: Number(data.current.wind_speed_10m),
        weatherCode,
        conditionLabel: wmoToLabel(weatherCode),
      },
      minutely15,
      timezone: data.timezone || 'UTC',
      utcOffsetSeconds: Number(data.utc_offset_seconds) || 0,
      fetchedAt: Date.now(),
    };
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
  }
}
