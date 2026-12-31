/**
 * High-DPI interactive mini radar preview <canvas>.
 * Displays the latest (or -10m / -5m) NEXRAD frame with concentric distance rings,
 * precision user crosshair, storm movement vector arrow + dashed upwind path,
 * and pointer hover/tap dBZ & rain-rate inspection.
 */

import { bearingToCardinal, classifyIntensity, dbzToRainRate, MIN_ACTIVE_DBZ } from './radarMath.js';

const METERS_PER_MILE = 1609.344;
const METERS_PER_KM = 1000;

export function createRadarCanvas(canvas, { onInspect } = {}) {
  const ctx = canvas.getContext('2d');
  let frames = []; // [bmM10, bmM05, bmNow]
  let activeFrameIdx = 2;
  let analysis = null;
  let latestDbzGrid = null; // Float32Array(width * height)
  let units = 'imperial';
  let status = 'loading'; // 'loading' | 'ok' | 'error' | 'outside_coverage'
  let hoverPos = null; // normalized 0..1
  let playTimer = null;

  let logicalW = 360;
  let logicalH = 360;

  function resize() {
    const rect = canvas.getBoundingClientRect();
    const size = Math.max(160, Math.round(rect.width || 360));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    logicalW = size;
    logicalH = size;
    if (canvas.width !== Math.round(size * dpr) || canvas.height !== Math.round(size * dpr)) {
      canvas.width = Math.round(size * dpr);
      canvas.height = Math.round(size * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    render();
  }

  function clearBitmaps() {
    for (const bm of frames) {
      if (bm && typeof bm.close === 'function') {
        try { bm.close(); } catch { /* ignore */ }
      }
    }
    frames = [];
  }

  function drawScopeBackground(cx, cy, size) {
    const grad = ctx.createRadialGradient(cx, cy, size * 0.05, cx, cy, size * 0.72);
    grad.addColorStop(0, '#0f1826');
    grad.addColorStop(1, '#070b12');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);

    // Subtle polar crosshair axes
    ctx.save();
    ctx.strokeStyle = 'rgba(148, 175, 210, 0.16)';
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 5]);
    ctx.beginPath();
    ctx.moveTo(cx, 0);
    ctx.lineTo(cx, size);
    ctx.moveTo(0, cy);
    ctx.lineTo(size, cy);
    ctx.stroke();
    ctx.restore();

    // Range rings (computed from cosine-corrected bbox metersPerPixelX when available)
    const mpp = analysis?.bbox?.metersPerPixelX;
    const gridW = analysis?.width || 400;
    const pxScale = size / gridW;
    const distUnitMeters = units === 'metric' ? METERS_PER_KM : METERS_PER_MILE;
    const ringLabelUnit = units === 'metric' ? 'km' : 'mi';
    const ringDistances = units === 'metric' ? [15, 35, 55] : [10, 20, 35];

    ctx.save();
    ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';

    if (mpp && Number.isFinite(mpp)) {
      for (const dist of ringDistances) {
        const radiusPx = ((dist * distUnitMeters) / mpp) * pxScale;
        if (radiusPx < 16 || radiusPx > size * 0.65) continue;

        ctx.strokeStyle = 'rgba(148, 175, 210, 0.2)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(cx, cy, radiusPx, 0, Math.PI * 2);
        ctx.stroke();

        // Crisp pill text near NE quadrant of ring
        const lx = cx + radiusPx * 0.04 + 4;
        const ly = cy - radiusPx - 2;
        if (ly > 14) {
          ctx.fillStyle = 'rgba(186, 206, 232, 0.68)';
          ctx.fillText(`${dist} ${ringLabelUnit}`, lx, ly);
        }
      }
    } else {
      // Decorative placeholder rings while loading
      for (const frac of [0.18, 0.34, 0.48]) {
        ctx.strokeStyle = 'rgba(148, 175, 210, 0.14)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(cx, cy, size * frac, 0, Math.PI * 2);
        ctx.stroke();
      }
    }

    ctx.restore();
  }

  function drawCardinalLabels(cx, cy, size) {
    ctx.save();
    ctx.font = '700 10px system-ui, -apple-system, sans-serif';
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(7, 11, 18, 0.85)';
    ctx.fillStyle = 'rgba(226, 236, 248, 0.9)';

    const drawLabel = (text, x, y, align, baseline) => {
      ctx.textAlign = align;
      ctx.textBaseline = baseline;
      ctx.strokeText(text, x, y);
      ctx.fillText(text, x, y);
    };

    drawLabel('N', cx, 6, 'center', 'top');
    drawLabel('S', cx, size - 6, 'center', 'bottom');
    drawLabel('W', 7, cy, 'left', 'middle');
    drawLabel('E', size - 7, cy, 'right', 'middle');
    ctx.restore();
  }

  function drawMotionVector(cx, cy, size) {
    if (!analysis || !analysis.motion || analysis.activePixelCount < 12) return;
    const { uPxPerFrame, vPxPerFrame, stormSpeedMph } = analysis.motion;
    if (!Number.isFinite(stormSpeedMph) || stormSpeedMph < 2) return;

    const mag = Math.hypot(uPxPerFrame, vPxPerFrame);
    if (mag < 0.25) return;

    const ux = uPxPerFrame / mag;
    const uy = vPxPerFrame / mag;
    const gridW = analysis.width || 400;
    const pxScale = size / gridW;

    // Draw subtle dashed upwind trajectory line (where arriving rain originates over next ~30 min)
    const upwindDist = Math.min(size * 0.46, Math.hypot(analysis.motion.uPxPerMin, analysis.motion.vPxPerMin) * 30 * pxScale);
    if (upwindDist > 18) {
      ctx.save();
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.38)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 5]);
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx - ux * upwindDist, cy - uy * upwindDist);
      ctx.stroke();
      ctx.restore();
    }

    // Subtle motion arrow starting just outside the crosshair pointing downwind.
    const startOffset = 13;
    const arrowLen = Math.max(26, Math.min(58, 18 + stormSpeedMph * 0.9));
    const sx = cx + ux * startOffset;
    const sy = cy + uy * startOffset;
    const ex = cx + ux * (startOffset + arrowLen);
    const ey = cy + uy * (startOffset + arrowLen);

    ctx.save();
    // Dark halo for contrast over heavy red/yellow radar echoes
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = 'rgba(7, 11, 18, 0.8)';
    ctx.lineWidth = 4.5;
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(ex, ey);
    ctx.stroke();

    const headLen = 9;
    const angle = Math.atan2(uy, ux);
    const drawHead = (stroke, lw) => {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = lw;
      ctx.beginPath();
      ctx.moveTo(ex - headLen * Math.cos(angle - Math.PI / 6), ey - headLen * Math.sin(angle - Math.PI / 6));
      ctx.lineTo(ex, ey);
      ctx.lineTo(ex - headLen * Math.cos(angle + Math.PI / 6), ey - headLen * Math.sin(angle + Math.PI / 6));
      ctx.stroke();
    };

    drawHead('rgba(7, 11, 18, 0.8)', 4.5);

    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2.2;
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(ex, ey);
    ctx.stroke();
    drawHead('#38bdf8', 2.2);
    ctx.restore();
  }

  function drawCrosshair(cx, cy) {
    ctx.save();
    // Outer dark halo
    ctx.strokeStyle = 'rgba(7, 11, 18, 0.88)';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(cx, cy, 7, 0, Math.PI * 2);
    ctx.stroke();

    // Inner white crisp ring
    ctx.strokeStyle = '#f8fafc';
    ctx.lineWidth = 1.75;
    ctx.beginPath();
    ctx.arc(cx, cy, 7, 0, Math.PI * 2);
    ctx.stroke();

    // Cross ticks
    const tickInner = 9.5;
    const tickOuter = 14.5;
    ctx.strokeStyle = 'rgba(7, 11, 18, 0.88)';
    ctx.lineWidth = 3.5;
    ctx.beginPath();
    ctx.moveTo(cx - tickOuter, cy);
    ctx.lineTo(cx - tickInner, cy);
    ctx.moveTo(cx + tickInner, cy);
    ctx.lineTo(cx + tickOuter, cy);
    ctx.moveTo(cx, cy - tickOuter);
    ctx.lineTo(cx, cy - tickInner);
    ctx.moveTo(cx, cy + tickInner);
    ctx.lineTo(cx, cy + tickOuter);
    ctx.stroke();

    ctx.strokeStyle = '#f8fafc';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(cx - tickOuter, cy);
    ctx.lineTo(cx - tickInner, cy);
    ctx.moveTo(cx + tickInner, cy);
    ctx.lineTo(cx + tickOuter, cy);
    ctx.moveTo(cx, cy - tickOuter);
    ctx.lineTo(cx, cy - tickInner);
    ctx.moveTo(cx, cy + tickInner);
    ctx.lineTo(cx, cy + tickOuter);
    ctx.stroke();

    // Center dot
    ctx.fillStyle = '#38bdf8';
    ctx.beginPath();
    ctx.arc(cx, cy, 2.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function drawHoverReticle(size) {
    if (!hoverPos || status !== 'ok') return;
    const hx = hoverPos.nx * size;
    const hy = hoverPos.ny * size;
    ctx.save();
    ctx.strokeStyle = 'rgba(248, 250, 252, 0.65)';
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.arc(hx, hy, 6, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  function render() {
    const size = logicalW;
    const cx = size * 0.5;
    const cy = size * 0.5;

    ctx.clearRect(0, 0, size, size);
    drawScopeBackground(cx, cy, size);

    if (status === 'ok' && frames.length > 0) {
      const bm = frames[Math.min(activeFrameIdx, frames.length - 1)];
      if (bm) {
        ctx.save();
        ctx.globalAlpha = 0.88;
        ctx.drawImage(bm, 0, 0, size, size);
        ctx.restore();
      }
      drawMotionVector(cx, cy, size);
      drawCrosshair(cx, cy);
      drawCardinalLabels(cx, cy, size);
      drawHoverReticle(size);
    } else {
      drawCrosshair(cx, cy);
      drawCardinalLabels(cx, cy, size);
    }
  }

  function reportInspection(nx, ny) {
    if (typeof onInspect !== 'function') return;
    if (nx === null || ny === null || !analysis || !latestDbzGrid) {
      onInspect(null);
      return;
    }

    const w = analysis.width || 400;
    const h = analysis.height || 400;
    const gx = Math.max(0, Math.min(w - 1, Math.floor(nx * w)));
    const gy = Math.max(0, Math.min(h - 1, Math.floor(ny * h)));
    const dbz = latestDbzGrid[gy * w + gx] || 0;
    const rateMmH = dbzToRainRate(dbz);

    const dxMeters = (nx - 0.5) * w * analysis.bbox.metersPerPixelX;
    const dyMeters = (ny - 0.5) * h * analysis.bbox.metersPerPixelY;
    const distMeters = Math.hypot(dxMeters, dyMeters);
    const bearing = ((Math.atan2(dxMeters, -dyMeters) * 180) / Math.PI + 360) % 360;
    const distValue = units === 'metric' ? distMeters / METERS_PER_KM : distMeters / METERS_PER_MILE;
    const distUnit = units === 'metric' ? 'km' : 'mi';

    onInspect({
      dbz,
      active: dbz >= MIN_ACTIVE_DBZ,
      intensity: classifyIntensity(dbz),
      rateMmH,
      distance: distValue,
      distUnit,
      cardinal: distValue < 0.8 ? 'Here' : bearingToCardinal(bearing),
    });
  }

  function handlePointer(event) {
    if (status !== 'ok') return;
    const rect = canvas.getBoundingClientRect();
    const nx = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
    hoverPos = { nx, ny };
    render();
    reportInspection(nx, ny);
  }

  function clearPointer() {
    hoverPos = null;
    render();
    reportInspection(null, null);
  }

  canvas.addEventListener('pointermove', handlePointer);
  canvas.addEventListener('pointerdown', handlePointer);
  canvas.addEventListener('pointerleave', clearPointer);
  canvas.addEventListener('pointercancel', clearPointer);

  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(resize) : null;
  if (ro) ro.observe(canvas);
  resize();

  function stopPlayback() {
    if (playTimer) {
      clearInterval(playTimer);
      playTimer = null;
    }
  }

  return {
    setUnits(nextUnits) {
      units = nextUnits === 'metric' ? 'metric' : 'imperial';
      render();
      if (hoverPos) reportInspection(hoverPos.nx, hoverPos.ny);
    },
    setStatus(nextStatus) {
      status = nextStatus;
      if (status !== 'ok') {
        stopPlayback();
        clearBitmaps();
        latestDbzGrid = null;
      }
      render();
    },
    setData({ frames: nextFrames, analysis: nextAnalysis, latestDbzGridBuffer, frameIdx = 2 }) {
      clearBitmaps();
      frames = Array.isArray(nextFrames) ? nextFrames : [];
      analysis = nextAnalysis || null;
      latestDbzGrid = latestDbzGridBuffer ? new Float32Array(latestDbzGridBuffer) : null;
      activeFrameIdx = Math.max(0, Math.min(frames.length - 1, frameIdx));
      status = 'ok';
      render();
    },
    setFrame(idx) {
      if (frames.length === 0) return;
      activeFrameIdx = ((idx % frames.length) + frames.length) % frames.length;
      render();
      return activeFrameIdx;
    },
    getFrameIndex() {
      return activeFrameIdx;
    },
    togglePlayback(onFrameChange) {
      if (playTimer) {
        stopPlayback();
        return false;
      }
      if (frames.length < 2) return false;
      playTimer = setInterval(() => {
        activeFrameIdx = (activeFrameIdx + 1) % frames.length;
        render();
        if (typeof onFrameChange === 'function') onFrameChange(activeFrameIdx);
      }, 650);
      return true;
    },
    stopPlayback,
    destroy() {
      stopPlayback();
      clearBitmaps();
      if (ro) ro.disconnect();
      canvas.removeEventListener('pointermove', handlePointer);
      canvas.removeEventListener('pointerdown', handlePointer);
      canvas.removeEventListener('pointerleave', clearPointer);
      canvas.removeEventListener('pointercancel', clearPointer);
    },
  };
}
