import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ALERT_COOLDOWN_MS,
  evaluateStormAlert,
  severityRank,
} from '../js/stormWatchCore.js';

const baseNow = 1_700_000_000_000;

test('severityRank orders None < Light < Moderate < Heavy', () => {
  assert.equal(severityRank('None'), 0);
  assert.equal(severityRank('Light'), 1);
  assert.equal(severityRank('Moderate'), 2);
  assert.equal(severityRank('Heavy'), 3);
});

test('does not alert when rain is > 15 min away or clear', () => {
  const later = evaluateStormAlert({
    blended: { etaMinutes: 20, intensityLabel: 'Moderate', subline: 'Moderate · Lasting ~20 min' },
    alertState: {},
    nowMs: baseNow,
  });
  assert.equal(later.shouldAlert, false);
  assert.equal(later.reason, 'not_imminent');

  const clear = evaluateStormAlert({
    blended: { etaMinutes: null, intensityLabel: 'None', subline: 'Clear' },
    alertState: {},
    nowMs: baseNow,
  });
  assert.equal(clear.shouldAlert, false);
});

test('alerts when rain is <= 15 min away or starting now', () => {
  const approaching = evaluateStormAlert({
    blended: { etaMinutes: 12, intensityLabel: 'Light', subline: 'Light · Lasting ~15 min' },
    alertState: {},
    nowMs: baseNow,
  });
  assert.equal(approaching.shouldAlert, true);
  assert.equal(approaching.title, 'Rain Approaching (~12 min)');
  assert.equal(approaching.nextAlertState.lastAlertIntensity, 'Light');

  const now = evaluateStormAlert({
    blended: { etaMinutes: 0, intensityLabel: 'Moderate', subline: 'Moderate · ~18 min remaining' },
    alertState: {},
    nowMs: baseNow,
  });
  assert.equal(now.shouldAlert, true);
  assert.equal(now.title, 'Rain Starting Now');
});

test('enforces 30-minute cooldown for same or minor intensity increase', () => {
  const prior = { lastAlertAt: baseNow, lastAlertIntensity: 'Light' };

  const sameInside = evaluateStormAlert({
    blended: { etaMinutes: 10, intensityLabel: 'Light', subline: 'Light' },
    alertState: prior,
    nowMs: baseNow + 10 * 60 * 1000,
  });
  assert.equal(sameInside.shouldAlert, false);
  assert.equal(sameInside.reason, 'cooldown');

  const minorBump = evaluateStormAlert({
    blended: { etaMinutes: 8, intensityLabel: 'Moderate', subline: 'Moderate' },
    alertState: prior,
    nowMs: baseNow + 15 * 60 * 1000,
  });
  assert.equal(minorBump.shouldAlert, false);
  assert.equal(minorBump.reason, 'cooldown');

  const afterCooldown = evaluateStormAlert({
    blended: { etaMinutes: 5, intensityLabel: 'Light', subline: 'Light' },
    alertState: prior,
    nowMs: baseNow + ALERT_COOLDOWN_MS,
  });
  assert.equal(afterCooldown.shouldAlert, true);
  assert.equal(afterCooldown.reason, 'cooldown_expired');
});

test('breaks cooldown when intensity escalates from Light to Heavy', () => {
  const prior = { lastAlertAt: baseNow, lastAlertIntensity: 'Light' };
  const escalated = evaluateStormAlert({
    blended: { etaMinutes: 6, intensityLabel: 'Heavy', subline: 'Heavy · Moving ENE at 30 mph' },
    alertState: prior,
    nowMs: baseNow + 5 * 60 * 1000,
  });
  assert.equal(escalated.shouldAlert, true);
  assert.equal(escalated.reason, 'escalated');
  assert.equal(escalated.escalated, true);
  assert.equal(escalated.nextAlertState.lastAlertIntensity, 'Heavy');
});
