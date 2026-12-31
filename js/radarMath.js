/**
 * Pure, environment-independent radar nowcasting math module.
 * Shared by radarWorker.js (browser Web Worker) and Node unit tests.
 */

export const MIN_ACTIVE_DBZ = 18;
export const DEFAULT_GRID_SIZE = 400;
export const DEFAULT_HALF_DEG_LAT = 0.5;
export const DEFAULT_DT_MINUTES = 5;
export const DEFAULT_HORIZON_MINUTES = 45;

/**
 * Empirically verified Iowa Environmental Mesonet (IEM) NEXRAD N0R RGB palette.
 * Includes canonical RGB aliases for 70/75 dBZ hail cores.
 */
export const NEXRAD_N0R_PALETTE = [
  { dbz: 5, rgb: [0, 236, 236] },
  { dbz: 10, rgb: [1, 160, 246] },
  { dbz: 15, rgb: [0, 0, 246] },
  { dbz: 20, rgb: [0, 255, 0] },
  { dbz: 25, rgb: [0, 200, 0] },
  { dbz: 30, rgb: [0, 144, 0] },
  { dbz: 35, rgb: [255, 255, 0] },
  { dbz: 40, rgb: [231, 192, 0] },
  { dbz: 45, rgb: [255, 144, 0] },
  { dbz: 50, rgb: [255, 0, 0] },
  { dbz: 55, rgb: [214, 0, 0] },
  { dbz: 60, rgb: [192, 0, 0] },
  { dbz: 65, rgb: [255, 0, 240] },
  { dbz: 70, rgb: [150, 0, 180] },
  { dbz: 70, rgb: [120, 0, 132] },
  { dbz: 75, rgb: [173, 144, 240] },
  { dbz: 75, rgb: [255, 255, 255] },
];

const MAX_COLOR_DIST_SQ = 65 * 65; // 4225

const COMPASS_16 = [
  'N', 'NNE', 'NE', 'ENE',
  'E', 'ESE', 'SE', 'SSE',
  'S', 'SSW', 'SW', 'WSW',
  'W', 'WNW', 'NW', 'NNW',
];

/**
 * Convert an RGBA pixel from a NEXRAD N0R PNG to approximate dBZ.
 * Filters out transparent pixels, off-palette colors, and clutter below 18 dBZ.
 */
export function rgbToDbz(r, g, b, a = 255) {
  if (a < 128) return 0;

  let bestDbz = 0;
  let bestDistSq = Infinity;

  for (let i = 0; i < NEXRAD_N0R_PALETTE.length; i++) {
    const entry = NEXRAD_N0R_PALETTE[i];
    const dr = r - entry.rgb[0];
    const dg = g - entry.rgb[1];
    const db = b - entry.rgb[2];
    const distSq = dr * dr + dg * dg + db * db;
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      bestDbz = entry.dbz;
    }
  }

  if (bestDistSq > MAX_COLOR_DIST_SQ) return 0;
  if (bestDbz < MIN_ACTIVE_DBZ) return 0;
  return bestDbz;
}

/**
 * Marshall-Palmer Z-R relation: Z = 200 * R^1.6
 * where Z = 10^(dBZ / 10) and R is rain rate in mm/h.
 */
export function dbzToRainRate(dbz) {
  if (!Number.isFinite(dbz) || dbz < MIN_ACTIVE_DBZ) return 0;
  const z = Math.pow(10, dbz / 10);
  return Math.pow(z / 200, 1 / 1.6);
}

/**
 * Human-readable intensity label from peak dBZ.
 */
export function classifyIntensity(peakDbz) {
  if (!Number.isFinite(peakDbz) || peakDbz < MIN_ACTIVE_DBZ) return 'None';
  if (peakDbz < 30) return 'Light';
  if (peakDbz < 45) return 'Moderate';
  return 'Heavy';
}

/**
 * Convert degrees bearing (0 = N, 90 = E, 180 = S, 270 = W) to 16-point cardinal.
 */
export function bearingToCardinal(bearingDeg) {
  if (!Number.isFinite(bearingDeg)) return '—';
  const norm = ((bearingDeg % 360) + 360) % 360;
  const idx = Math.round(norm / 22.5) % 16;
  return COMPASS_16[idx];
}

/**
 * Check whether coordinates fall within CONUS NEXRAD composite coverage.
 */
export function isWithinConusRadar(lat, lon) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= 20 &&
    lat <= 54 &&
    lon >= -129 &&
    lon <= -64
  );
}

/**
 * Compute an EPSG:4326 bounding box centered at (lat, lon) with cosine-corrected
 * horizontal extent so the square pixel grid represents equal ground distances.
 */
export function computeBBox(lat, lon, halfDegLat = DEFAULT_HALF_DEG_LAT, size = DEFAULT_GRID_SIZE) {
  const cosLat = Math.max(0.2, Math.cos((lat * Math.PI) / 180));
  const halfDegLon = halfDegLat / cosLat;

  const minLon = lon - halfDegLon;
  const maxLon = lon + halfDegLon;
  const minLat = lat - halfDegLat;
  const maxLat = lat + halfDegLat;

  const kmPerDegLat = 111.32;
  const kmPerDegLon = 111.32 * cosLat;
  const metersPerPixelX = ((2 * halfDegLon * kmPerDegLon) * 1000) / size;
  const metersPerPixelY = ((2 * halfDegLat * kmPerDegLat) * 1000) / size;

  return {
    minLon,
    minLat,
    maxLon,
    maxLat,
    halfDegLat,
    halfDegLon,
    metersPerPixelX,
    metersPerPixelY,
    bboxString: `${minLon.toFixed(5)},${minLat.toFixed(5)},${maxLon.toFixed(5)},${maxLat.toFixed(5)}`,
  };
}

/**
 * Decode RGBA Uint8ClampedArray/Uint8Array into a Float32Array dBZ grid.
 * Noise/clutter below 18 dBZ is zeroed out.
 */
export function imageDataToDbzGrid(rgbaUint8, width, height) {
  const count = width * height;
  const grid = new Float32Array(count);
  let activePixelCount = 0;
  let sumDbz = 0;
  let maxDbz = 0;

  for (let i = 0; i < count; i++) {
    const o = i * 4;
    const dbz = rgbToDbz(rgbaUint8[o], rgbaUint8[o + 1], rgbaUint8[o + 2], rgbaUint8[o + 3]);
    if (dbz >= MIN_ACTIVE_DBZ) {
      grid[i] = dbz;
      activePixelCount++;
      sumDbz += dbz;
      if (dbz > maxDbz) maxDbz = dbz;
    }
  }

  return {
    grid,
    activePixelCount,
    sumDbz,
    meanDbz: activePixelCount > 0 ? sumDbz / activePixelCount : 0,
    maxDbz,
  };
}

/**
 * Separable 5-tap Gaussian smooth [1, 4, 6, 4, 1] / 16.
 * Turns quantized 5-dBZ plateaus into smooth gradients suitable for optical flow.
 */
export function smoothGrid(grid, width, height) {
  const temp = new Float32Array(width * height);
  const out = new Float32Array(width * height);

  // Horizontal pass
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const xm2 = x >= 2 ? x - 2 : 0;
      const xm1 = x >= 1 ? x - 1 : 0;
      const xp1 = x + 1 < width ? x + 1 : width - 1;
      const xp2 = x + 2 < width ? x + 2 : width - 1;
      temp[row + x] =
        (grid[row + xm2] +
          4 * grid[row + xm1] +
          6 * grid[row + x] +
          4 * grid[row + xp1] +
          grid[row + xp2]) *
        0.0625;
    }
  }

  // Vertical pass
  for (let y = 0; y < height; y++) {
    const ym2 = (y >= 2 ? y - 2 : 0) * width;
    const ym1 = (y >= 1 ? y - 1 : 0) * width;
    const y0 = y * width;
    const yp1 = (y + 1 < height ? y + 1 : height - 1) * width;
    const yp2 = (y + 2 < height ? y + 2 : height - 1) * width;
    for (let x = 0; x < width; x++) {
      out[y0 + x] =
        (temp[ym2 + x] +
          4 * temp[ym1 + x] +
          6 * temp[y0 + x] +
          4 * temp[yp1 + x] +
          temp[yp2 + x]) *
        0.0625;
    }
  }

  return out;
}

/**
 * 2x2 area-average downsampling for pyramid optical flow.
 */
export function downsample2x(grid, width, height) {
  const nw = Math.max(1, Math.floor(width / 2));
  const nh = Math.max(1, Math.floor(height / 2));
  const out = new Float32Array(nw * nh);

  for (let y = 0; y < nh; y++) {
    const sy0 = y * 2;
    const sy1 = Math.min(height - 1, sy0 + 1);
    const r0 = sy0 * width;
    const r1 = sy1 * width;
    const dstRow = y * nw;
    for (let x = 0; x < nw; x++) {
      const sx0 = x * 2;
      const sx1 = Math.min(width - 1, sx0 + 1);
      out[dstRow + x] =
        (grid[r0 + sx0] + grid[r0 + sx1] + grid[r1 + sx0] + grid[r1 + sx1]) * 0.25;
    }
  }

  return { grid: out, width: nw, height: nh };
}

function sampleBilinear(grid, width, height, x, y) {
  if (x < 0 || y < 0 || x >= width - 1 || y >= height - 1) {
    const cx = Math.max(0, Math.min(width - 1, Math.round(x)));
    const cy = Math.max(0, Math.min(height - 1, Math.round(y)));
    return grid[cy * width + cx];
  }
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const row0 = y0 * width;
  const row1 = row0 + width;
  const v00 = grid[row0 + x0];
  const v10 = grid[row0 + x0 + 1];
  const v01 = grid[row1 + x0];
  const v11 = grid[row1 + x0 + 1];
  return (
    v00 * (1 - fx) * (1 - fy) +
    v10 * fx * (1 - fy) +
    v01 * (1 - fx) * fy +
    v11 * fx * fy
  );
}

function median(values) {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

/**
 * Coarse-to-fine pyramid Lucas-Kanade optical flow using 9x9 windows on active rain pixels.
 * Positive (u, v) means features in gridA move to (x + u, y + v) in gridB.
 */
export function estimateMotionLucasKanade(gridA, gridB, width, height, options = {}) {
  const maxShiftPx = options.maxShiftPx ?? 36;
  const pyramidLevels = options.pyramidLevels ?? 3; // 3 downsamples => 4 total levels (400->200->100->50)

  // Build smoothed Gaussian pyramids.
  const pyrA = [{ grid: smoothGrid(smoothGrid(gridA, width, height), width, height), width, height }];
  const pyrB = [{ grid: smoothGrid(smoothGrid(gridB, width, height), width, height), width, height }];

  for (let l = 1; l <= pyramidLevels; l++) {
    const prevA = pyrA[l - 1];
    const prevB = pyrB[l - 1];
    if (prevA.width < 24 || prevA.height < 24) break;
    const dA = downsample2x(prevA.grid, prevA.width, prevA.height);
    const dB = downsample2x(prevB.grid, prevB.width, prevB.height);
    pyrA.push({ grid: smoothGrid(dA.grid, dA.width, dA.height), width: dA.width, height: dA.height });
    pyrB.push({ grid: smoothGrid(dB.grid, dB.width, dB.height), width: dB.width, height: dB.height });
  }

  let u = 0;
  let v = 0;
  let finestValidWindows = 0;
  let finestCoherence = 0;

  const halfWin = 4; // 9x9 window

  for (let l = pyrA.length - 1; l >= 0; l--) {
    const { grid: A, width: w, height: h } = pyrA[l];
    const B = pyrB[l].grid;

    if (l < pyrA.length - 1) {
      u *= 2;
      v *= 2;
    }

    const iterations = l === pyrA.length - 1 ? 5 : 3;
    const stride = l === 0 ? 4 : l === 1 ? 2 : 1;
    const activeThresh = l === 0 ? 6 : 3; // smoothed dBZ threshold captures edges too
    const maxStep = l === pyrA.length - 1 ? 5.0 : 4.0;
    const levelMaxShift = maxShiftPx / Math.pow(2, l);

    const margin = halfWin + 2;

    for (let iter = 0; iter < iterations; iter++) {
      // Precompute Ix, Iy from A and warped temporal difference It = B(x+u,y+v) - A(x,y)
      const Ix = new Float32Array(w * h);
      const Iy = new Float32Array(w * h);
      const It = new Float32Array(w * h);

      for (let y = 1; y < h - 1; y++) {
        const row = y * w;
        for (let x = 1; x < w - 1; x++) {
          const idx = row + x;
          const aVal = A[idx];
          const bWarped = sampleBilinear(B, w, h, x + u, y + v);
          if (aVal < 0.5 && bWarped < 0.5) continue;
          Ix[idx] = 0.5 * (A[idx + 1] - A[idx - 1]);
          Iy[idx] = 0.5 * (A[idx + w] - A[idx - w]);
          It[idx] = bWarped - aVal;
        }
      }

      const dus = [];
      const dvs = [];
      const localVectors = [];
      const isFinalPass = iter === iterations - 1;

      for (let y = margin; y < h - margin; y += stride) {
        const row = y * w;
        for (let x = margin; x < w - margin; x += stride) {
          const centerIdx = row + x;
          const aVal = A[centerIdx];
          if (aVal < activeThresh) continue;

          // Skip windows whose warped counterpart would fall outside the frame.
          const wx = x + u;
          const wy = y + v;
          if (wx < margin || wy < margin || wx >= w - margin || wy >= h - margin) continue;

          let sIx2 = 0;
          let sIy2 = 0;
          let sIxIy = 0;
          let sIxIt = 0;
          let sIyIt = 0;

          for (let dy = -halfWin; dy <= halfWin; dy++) {
            const wRow = (y + dy) * w;
            for (let dx = -halfWin; dx <= halfWin; dx++) {
              const p = wRow + (x + dx);
              const gx = Ix[p];
              const gy = Iy[p];
              if (gx === 0 && gy === 0) continue;
              const gt = It[p];
              sIx2 += gx * gx;
              sIy2 += gy * gy;
              sIxIy += gx * gy;
              sIxIt += gx * gt;
              sIyIt += gy * gt;
            }
          }

          const det = sIx2 * sIy2 - sIxIy * sIxIy;
          const trace = sIx2 + sIy2;
          if (det <= 1.0 || trace <= 0) continue;

          // Minimum eigenvalue check avoids aperture-problem edge vectors.
          const disc = Math.sqrt(Math.max(0, (sIx2 - sIy2) * (sIx2 - sIy2) + 4 * sIxIy * sIxIy));
          const minEig = 0.5 * (trace - disc);
          if (minEig < 2.0) continue;

          const invDet = 1 / det;
          const du = (-sIy2 * sIxIt + sIxIy * sIyIt) * invDet;
          const dv = (sIxIy * sIxIt - sIx2 * sIyIt) * invDet;

          if (!Number.isFinite(du) || !Number.isFinite(dv)) continue;
          const stepMag = Math.hypot(du, dv);
          if (stepMag > maxStep) continue;

          dus.push(du);
          dvs.push(dv);
          if (isFinalPass) {
            localVectors.push([u + du, v + dv]);
          }
        }
      }

      if (dus.length >= 3) {
        const medDu = median(dus);
        const medDv = median(dvs);
        u += medDu;
        v += medDv;

        const mag = Math.hypot(u, v);
        if (mag > levelMaxShift) {
          const scale = levelMaxShift / mag;
          u *= scale;
          v *= scale;
        }

        if (isFinalPass) {
          finestValidWindows = dus.length;
          // Compute coherence from agreement between local vectors and median vector.
          const refU = u;
          const refV = v;
          const refMag = Math.hypot(refU, refV);
          if (localVectors.length > 0) {
            if (refMag < 0.35) {
              // Stationary scene: high coherence when local speeds are also near zero.
              let calm = 0;
              for (const [lu, lv] of localVectors) {
                if (Math.hypot(lu, lv) < 1.25) calm++;
              }
              finestCoherence = calm / localVectors.length;
            } else {
              let scoreSum = 0;
              for (const [lu, lv] of localVectors) {
                const lMag = Math.hypot(lu, lv);
                if (lMag < 0.05) continue;
                const cosSim = (lu * refU + lv * refV) / (lMag * refMag);
                const magRatio = Math.min(lMag, refMag) / Math.max(lMag, refMag);
                const clampedCos = Math.max(0, cosSim);
                scoreSum += clampedCos * (0.5 + 0.5 * magRatio);
              }
              finestCoherence = scoreSum / localVectors.length;
            }
          }
        }
      } else if (isFinalPass && l === pyrA.length - 1) {
        finestValidWindows = dus.length;
      }
    }
  }

  // Fallback global centroid tracking only if pyramid found almost no windows
  // AND both frames clearly contain a rain cell that shifted too far for the pyramid.
  if (finestValidWindows < 3) {
    const cA = computeCentroid(gridA, width, height);
    const cB = computeCentroid(gridB, width, height);
    if (cA && cB) {
      const dx = cB.x - cA.x;
      const dy = cB.y - cA.y;
      const dist = Math.hypot(dx, dy);
      if (dist <= maxShiftPx) {
        return { u: dx, v: dy, validWindows: 3, coherence: 0.45 };
      }
    }
  }

  const finalMag = Math.hypot(u, v);
  if (finalMag > maxShiftPx) {
    const scale = maxShiftPx / finalMag;
    u *= scale;
    v *= scale;
  }

  return {
    u,
    v,
    validWindows: finestValidWindows,
    coherence: Math.max(0, Math.min(1, finestCoherence)),
  };
}

function computeCentroid(grid, width, height) {
  let sumW = 0;
  let sumX = 0;
  let sumY = 0;
  let count = 0;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const val = grid[row + x];
      if (val >= MIN_ACTIVE_DBZ) {
        sumW += val;
        sumX += x * val;
        sumY += y * val;
        count++;
      }
    }
  }
  if (count < 10 || sumW === 0) return null;
  return { x: sumX / sumW, y: sumY / sumW, count };
}

/**
 * Sample a 5x5 Gaussian-weighted neighborhood around (sx, sy) to suppress
 * single-pixel speckles while preserving genuine rain bands.
 */
function sampleNeighborhoodDbz(grid, width, height, sx, sy) {
  const cx = Math.round(sx);
  const cy = Math.round(sy);
  if (cx < 2 || cy < 2 || cx >= width - 2 || cy >= height - 2) {
    return { dbz: 0, outOfBounds: true };
  }

  const weights = [1, 4, 6, 4, 1];
  let totalWeight = 0;
  let activeWeight = 0;
  let weightedDbz = 0;
  const activeVals = [];

  for (let dy = -2; dy <= 2; dy++) {
    const wy = weights[dy + 2];
    const row = (cy + dy) * width;
    for (let dx = -2; dx <= 2; dx++) {
      const w = wy * weights[dx + 2];
      totalWeight += w;
      const val = grid[row + (cx + dx)];
      if (val >= MIN_ACTIVE_DBZ) {
        activeWeight += w;
        weightedDbz += val * w;
        activeVals.push(val);
      }
    }
  }

  if (activeWeight / totalWeight < 0.2 || activeVals.length === 0) {
    return { dbz: 0, outOfBounds: false };
  }

  activeVals.sort((a, b) => a - b);
  const p75Idx = Math.min(activeVals.length - 1, Math.floor(activeVals.length * 0.75));
  const p75 = activeVals[p75Idx];
  const activeMean = weightedDbz / activeWeight;
  return { dbz: Math.max(activeMean, p75 * 0.95), outOfBounds: false };
}

/**
 * Analyze 3 timestamped RGBA radar frames [oldest (-10m), middle (-5m), newest (now)].
 */
export function analyzeRadarFrames(framesRgba, width, height, options = {}) {
  const lat = options.lat ?? 41.8781;
  const lon = options.lon ?? -87.6298;
  const halfDegLat = options.halfDegLat ?? DEFAULT_HALF_DEG_LAT;
  const dtMinutes = options.dtMinutes ?? DEFAULT_DT_MINUTES;
  const horizonMinutes = options.horizonMinutes ?? DEFAULT_HORIZON_MINUTES;

  const bbox = computeBBox(lat, lon, halfDegLat, width);
  const [rgba0, rgba1, rgba2] = framesRgba;

  const decoded0 = imageDataToDbzGrid(rgba0, width, height);
  const decoded1 = imageDataToDbzGrid(rgba1, width, height);
  const decoded2 = imageDataToDbzGrid(rgba2, width, height);

  const totalPixels = width * height;
  const activePixelRatio = decoded2.activePixelCount / totalPixels;

  // Cell evolution trend across the 3 frames.
  let trend = 'Steady';
  if (decoded0.sumDbz > 0 && decoded2.sumDbz > 0) {
    const massChange = (decoded2.sumDbz - decoded0.sumDbz) / decoded0.sumDbz;
    if (massChange > 0.12) trend = 'Growing';
    else if (massChange < -0.12) trend = 'Decaying';
  } else if (decoded0.activePixelCount === 0 && decoded2.activePixelCount >= 25) {
    trend = 'Growing';
  } else if (decoded0.activePixelCount >= 25 && decoded2.activePixelCount === 0) {
    trend = 'Decaying';
  }

  // Handle clear-sky radar fast path.
  const hasAnyRain =
    decoded0.activePixelCount >= 12 ||
    decoded1.activePixelCount >= 12 ||
    decoded2.activePixelCount >= 12;

  if (!hasAnyRain) {
    const timeline = [];
    for (let t = 0; t <= horizonMinutes; t++) {
      timeline.push({ minute: t, dbz: 0, rainRateMmH: 0, outOfBounds: false });
    }
    return {
      bbox,
      width,
      height,
      activePixelCount: decoded2.activePixelCount,
      activePixelRatio,
      sceneMaxDbz: decoded2.maxDbz,
      trend: 'Clear',
      timeline,
      motion: {
        uPxPerFrame: 0,
        vPxPerFrame: 0,
        uPxPerMin: 0,
        vPxPerMin: 0,
        stormSpeedMph: 0,
        bearing: 0,
        bearingCardinal: '—',
        vectorConsistency: 1,
        spatialCoherence: 1,
      },
      etaMinutes: null,
      isCurrentlyRaining: false,
      durationMinutes: 0,
      durationCapped: false,
      peakDbz: 0,
      peakRainRateMmH: 0,
      intensityLabel: 'None',
      confidence: 90,
      confidenceLabel: 'High',
      latestDbzGrid: decoded2.grid,
    };
  }

  // Estimate inter-frame motion: 0->1 and 1->2.
  const flow01 = estimateMotionLucasKanade(decoded0.grid, decoded1.grid, width, height);
  const flow12 = estimateMotionLucasKanade(decoded1.grid, decoded2.grid, width, height);

  let u = 0;
  let v = 0;
  let vectorConsistency = 0.5;
  let spatialCoherence = 0.5;

  const has01 = flow01.validWindows >= 3;
  const has12 = flow12.validWindows >= 3;

  if (has01 && has12) {
    u = flow01.u * 0.4 + flow12.u * 0.6;
    v = flow01.v * 0.4 + flow12.v * 0.6;
    spatialCoherence = flow01.coherence * 0.4 + flow12.coherence * 0.6;

    const m0 = Math.hypot(flow01.u, flow01.v);
    const m1 = Math.hypot(flow12.u, flow12.v);
    if (m0 < 0.4 && m1 < 0.4) {
      vectorConsistency = 0.95;
    } else if (m0 < 0.4 || m1 < 0.4) {
      vectorConsistency = 0.35;
    } else {
      const cosSim = Math.max(0, (flow01.u * flow12.u + flow01.v * flow12.v) / (m0 * m1));
      const speedRatio = Math.min(m0, m1) / Math.max(m0, m1);
      vectorConsistency = cosSim * (0.45 + 0.55 * speedRatio);
    }
  } else if (has12) {
    u = flow12.u;
    v = flow12.v;
    spatialCoherence = flow12.coherence;
    vectorConsistency = 0.5;
  } else if (has01) {
    u = flow01.u;
    v = flow01.v;
    spatialCoherence = flow01.coherence;
    vectorConsistency = 0.45;
  }

  const uPxPerMin = u / dtMinutes;
  const vPxPerMin = v / dtMinutes;
  const vxMetersPerSec = (u * bbox.metersPerPixelX) / (dtMinutes * 60);
  const vyMetersPerSec = (v * bbox.metersPerPixelY) / (dtMinutes * 60);
  const stormSpeedMph = Math.hypot(vxMetersPerSec, vyMetersPerSec) * 2.23694;
  // Screen Y increases southward; meteorological motion bearing has 0 = North, 90 = East.
  const bearing = stormSpeedMph >= 0.5
    ? ((Math.atan2(vxMetersPerSec, -vyMetersPerSec) * 180) / Math.PI + 360) % 360
    : 0;
  const bearingCardinal = stormSpeedMph >= 0.5 ? bearingToCardinal(bearing) : 'Stationary';

  // Semi-Lagrangian backward extrapolation from center pixel (user's exact location).
  const cx = width * 0.5;
  const cy = height * 0.5;
  const timeline = [];

  for (let t = 0; t <= horizonMinutes; t++) {
    const sx = cx - uPxPerMin * t;
    const sy = cy - vPxPerMin * t;
    const sample = sampleNeighborhoodDbz(decoded2.grid, width, height, sx, sy);
    timeline.push({
      minute: t,
      dbz: sample.dbz,
      rainRateMmH: dbzToRainRate(sample.dbz),
      outOfBounds: sample.outOfBounds,
    });
  }

  const isCurrentlyRaining = timeline[0].dbz >= MIN_ACTIVE_DBZ;
  let etaMinutes = null;
  if (isCurrentlyRaining) {
    etaMinutes = 0;
  } else {
    for (let t = 1; t <= horizonMinutes; t++) {
      const wetNow = timeline[t].dbz >= MIN_ACTIVE_DBZ;
      const wetNext = t === horizonMinutes || timeline[t + 1].dbz >= MIN_ACTIVE_DBZ;
      if (wetNow && wetNext) {
        etaMinutes = t;
        break;
      }
    }
  }

  let durationMinutes = 0;
  let durationCapped = false;
  let peakDbz = 0;
  let peakRainRateMmH = 0;

  if (etaMinutes !== null) {
    let consecutiveDry = 0;
    let lastWetMinute = etaMinutes;
    for (let t = etaMinutes; t <= horizonMinutes; t++) {
      const point = timeline[t];
      if (point.dbz >= MIN_ACTIVE_DBZ) {
        consecutiveDry = 0;
        lastWetMinute = t;
        if (point.dbz > peakDbz) peakDbz = point.dbz;
        if (point.rainRateMmH > peakRainRateMmH) peakRainRateMmH = point.rainRateMmH;
      } else {
        consecutiveDry++;
        if (consecutiveDry >= 3) break;
      }
    }
    durationMinutes = Math.max(1, lastWetMinute - etaMinutes + 1);
    if (lastWetMinute >= horizonMinutes - 1 && timeline[horizonMinutes].dbz >= MIN_ACTIVE_DBZ) {
      durationCapped = true;
    }
  }

  const intensityLabel = classifyIntensity(peakDbz);

  // Confidence score (0..100):
  // - 45% inter-frame vector consistency
  // - 30% spatial window coherence
  // - 15% trend stability (rapid decay reduces confidence; steady/growing is higher)
  // - 10% lead-time factor
  const trendScore = trend === 'Steady' ? 1 : trend === 'Growing' ? 0.85 : 0.55;
  const leadScore = etaMinutes === null
    ? 0.85
    : Math.max(0.25, 1 - etaMinutes / (horizonMinutes * 1.25));

  let rawConf =
    vectorConsistency * 45 +
    spatialCoherence * 30 +
    trendScore * 15 +
    leadScore * 10;

  if (!has01 && !has12) {
    rawConf = Math.min(rawConf, 30);
  }

  const confidence = Math.round(Math.max(10, Math.min(98, rawConf)));
  const confidenceLabel = confidence >= 70 ? 'High' : confidence >= 40 ? 'Medium' : 'Low';

  return {
    bbox,
    width,
    height,
    activePixelCount: decoded2.activePixelCount,
    activePixelRatio,
    sceneMaxDbz: decoded2.maxDbz,
    trend,
    timeline,
    motion: {
      uPxPerFrame: u,
      vPxPerFrame: v,
      uPxPerMin,
      vPxPerMin,
      stormSpeedMph,
      bearing,
      bearingCardinal,
      vectorConsistency,
      spatialCoherence,
    },
    etaMinutes,
    isCurrentlyRaining,
    durationMinutes,
    durationCapped,
    peakDbz,
    peakRainRateMmH,
    intensityLabel,
    confidence,
    confidenceLabel,
    latestDbzGrid: decoded2.grid,
  };
}
