/**
 * Pure, environment-independent Storm Watch alert & cooldown logic.
 * Shared by js/stormWatch.js and Node unit tests.
 */

export const ALERT_HORIZON_MINUTES = 15;
export const ALERT_COOLDOWN_MS = 30 * 60 * 1000; // 30 minutes
export const STORM_WATCH_REFRESH_MS = 150 * 1000; // 2.5 minutes

export const IDB_NAME = 'weather-or-not-db';
export const IDB_STORE = 'kv';
export const IDB_VERSION = 1;

const SEVERITY_RANK = new Map([
  ['None', 0],
  ['Light', 1],
  ['Moderate', 2],
  ['Heavy', 3],
]);

export function severityRank(intensityLabel) {
  return SEVERITY_RANK.get(intensityLabel) ?? 0;
}

/**
 * Format native notification & foreground toast copy for an imminent rain event.
 */
export function formatAlertCopy(blended) {
  const eta = Number.isFinite(blended?.etaMinutes) ? Math.max(0, Math.round(blended.etaMinutes)) : 0;
  const title = eta === 0 ? 'Rain Starting Now' : `Rain Approaching (~${eta} min)`;
  const intensity = blended?.intensityLabel && blended.intensityLabel !== 'None'
    ? blended.intensityLabel
    : 'Light';
  const detail = blended?.subline ? blended.subline : `${intensity} precipitation expected shortly.`;
  return { title, body: detail };
}

/**
 * Decide whether to fire a storm alert given the current blended nowcast and
 * persisted cooldown state.
 *
 * Fires when:
 * - etaMinutes !== null && etaMinutes <= ALERT_HORIZON_MINUTES
 * - intensityLabel is Light, Moderate, or Heavy (rank > 0)
 * - Either no prior alert exists, 30-min cooldown has elapsed, OR intensity
 *   escalated significantly (e.g., Light -> Heavy, delta rank >= 2).
 */
export function evaluateStormAlert({
  blended,
  alertState = {},
  nowMs = Date.now(),
  cooldownMs = ALERT_COOLDOWN_MS,
} = {}) {
  if (!blended) {
    return { shouldAlert: false, reason: 'no_data', escalated: false };
  }

  const eta = blended.etaMinutes;
  const currRank = severityRank(blended.intensityLabel);

  if (eta === null || !Number.isFinite(eta) || eta > ALERT_HORIZON_MINUTES || currRank <= 0) {
    return { shouldAlert: false, reason: 'not_imminent', escalated: false };
  }

  const lastAlertAt = Number(alertState.lastAlertAt) || 0;
  const prevRank = severityRank(alertState.lastAlertIntensity);
  const elapsed = nowMs - lastAlertAt;

  const hasPrior = lastAlertAt > 0;
  const cooldownExpired = !hasPrior || elapsed >= cooldownMs;
  const escalated = hasPrior && !cooldownExpired && currRank >= prevRank + 2;

  if (!cooldownExpired && !escalated) {
    return {
      shouldAlert: false,
      reason: 'cooldown',
      escalated: false,
      remainingCooldownMs: Math.max(0, cooldownMs - elapsed),
    };
  }

  const { title, body } = formatAlertCopy(blended);
  return {
    shouldAlert: true,
    reason: escalated ? 'escalated' : (hasPrior ? 'cooldown_expired' : 'imminent'),
    escalated,
    title,
    body,
    intensityLabel: blended.intensityLabel,
    etaMinutes: Math.round(eta),
    nextAlertState: {
      lastAlertAt: nowMs,
      lastAlertIntensity: blended.intensityLabel,
    },
  };
}
