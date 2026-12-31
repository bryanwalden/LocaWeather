/**
 * Client-side location resolution, settings persistence, and Open-Meteo city search.
 * Resolution order:
 * 1. Saved manual override (localStorage)
 * 2. navigator.geolocation.getCurrentPosition()
 * 3. Silent IP lookup fallback via https://ipwho.is/
 * 4. Safe default fallback (Chicago, IL)
 */

export const STORAGE_KEY = 'weatherOrNot.settings.v1';

export const PRESET_LOCATIONS = [
  { id: 'chicago', name: 'Chicago, IL', lat: 41.8781, lon: -87.6298 },
  { id: 'seattle', name: 'Seattle, WA', lat: 47.6062, lon: -122.3321 },
  { id: 'miami', name: 'Miami, FL', lat: 25.7617, lon: -80.1918 },
  { id: 'dallas', name: 'Dallas, TX', lat: 32.7767, lon: -96.797 },
];

const DEFAULT_FALLBACK = {
  lat: 41.8781,
  lon: -87.6298,
  label: 'Chicago, IL (Default)',
  source: 'fallback',
};

export function formatCoords(lat, lon) {
  const latDir = lat >= 0 ? 'N' : 'S';
  const lonDir = lon >= 0 ? 'E' : 'W';
  return `${Math.abs(lat).toFixed(3)}° ${latDir}, ${Math.abs(lon).toFixed(3)}° ${lonDir}`;
}

export function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return { units: 'imperial', autoRefresh: true, manualLocation: null };
    }
    const parsed = JSON.parse(raw);
    const units = parsed.units === 'metric' ? 'metric' : 'imperial';
    const autoRefresh = parsed.autoRefresh !== false;
    let manualLocation = null;
    if (
      parsed.manualLocation &&
      Number.isFinite(parsed.manualLocation.lat) &&
      Number.isFinite(parsed.manualLocation.lon) &&
      parsed.manualLocation.lat >= -90 &&
      parsed.manualLocation.lat <= 90 &&
      parsed.manualLocation.lon >= -180 &&
      parsed.manualLocation.lon <= 180
    ) {
      manualLocation = {
        lat: parsed.manualLocation.lat,
        lon: parsed.manualLocation.lon,
        label: String(parsed.manualLocation.label || formatCoords(parsed.manualLocation.lat, parsed.manualLocation.lon)),
      };
    }
    return { units, autoRefresh, manualLocation };
  } catch {
    return { units: 'imperial', autoRefresh: true, manualLocation: null };
  }
}

export function saveSettings(settings) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

function getBrowserGeolocation(timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator) || typeof navigator.geolocation.getCurrentPosition !== 'function') {
      reject(new Error('Geolocation unavailable'));
      return;
    }

    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('Geolocation timed out'));
      }
    }, timeoutMs + 500);

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const { latitude, longitude, accuracy } = pos.coords;
        resolve({
          lat: latitude,
          lon: longitude,
          accuracy,
          label: formatCoords(latitude, longitude),
          source: 'gps',
        });
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err || new Error('Geolocation denied'));
      },
      {
        enableHighAccuracy: false,
        timeout: timeoutMs,
        maximumAge: 300000,
      }
    );
  });
}

async function fetchIpLocation(timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch('https://ipwho.is/', {
      mode: 'cors',
      credentials: 'omit',
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`ipwho.is HTTP ${res.status}`);
    const data = await res.json();
    if (!data || data.success === false || !Number.isFinite(data.latitude) || !Number.isFinite(data.longitude)) {
      throw new Error('Invalid ipwho.is payload');
    }
    const label = [data.city, data.region_code || data.country_code].filter(Boolean).join(', ')
      || formatCoords(data.latitude, data.longitude);
    return {
      lat: data.latitude,
      lon: data.longitude,
      label,
      source: 'ip',
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve location automatically (or from saved manual override).
 */
export async function resolveInitialLocation(settings = loadSettings(), { ignoreManual = false } = {}) {
  if (!ignoreManual && settings.manualLocation) {
    return {
      ...settings.manualLocation,
      source: 'manual',
    };
  }

  try {
    return await getBrowserGeolocation(6000);
  } catch {
    // Silent fallback to city-level IP geolocation.
  }

  try {
    return await fetchIpLocation(6000);
  } catch {
    return { ...DEFAULT_FALLBACK };
  }
}

/**
 * Search cities using Open-Meteo's free CORS-enabled Geocoding API (no key).
 */
export async function searchCities(query, signal) {
  const trimmed = String(query || '').trim();
  if (trimmed.length < 2) return [];

  const params = new URLSearchParams({
    name: trimmed,
    count: '5',
    language: 'en',
    format: 'json',
  });

  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), 6000);

  try {
    const res = await fetch(`https://geocoding-api.open-meteo.com/v1/search?${params.toString()}`, {
      mode: 'cors',
      credentials: 'omit',
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Geocoding HTTP ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data.results)) return [];

    return data.results.map((item) => {
      const parts = [item.name, item.admin1, item.country_code].filter(Boolean);
      return {
        id: item.id,
        name: item.name,
        admin1: item.admin1 || '',
        countryCode: item.country_code || '',
        lat: item.latitude,
        lon: item.longitude,
        label: parts.join(', '),
      };
    });
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Optional friendly label lookup for GPS coordinates using reverse geocoding?
 * Zero-key Open-Meteo does not ship reverse geocoding, so keep formatted coords cleanly.
 */
export function describeLocationSource(source) {
  switch (source) {
    case 'gps':
      return 'GPS location';
    case 'ip':
      return 'IP estimate';
    case 'manual':
      return 'Manual pin';
    default:
      return 'Default location';
  }
}
