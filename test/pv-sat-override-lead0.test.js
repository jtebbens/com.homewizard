'use strict';

// The satellite takes the whole slot only in the running hour (lead 0).
//
// `pv_sat_full_override` used to give a fresh satellite reading the whole slot across the DP lead
// window (SAT_DP_MAX_LEAD_H = 1). The 2026-09-21 re-measure (806 hourly buckets) has the satellite
// clearly ahead at lead 0 (MAE 226 W vs OM 303 W) but level at lead 1 (315 vs 296), where an
// unweighted 50/50 mix scored best (262 W). The toggle is gone: the override is always on, and
// `_satOverrideRamp` limits it to lead 0 so lead 1 keeps the ordinary blend.
//
// "Running hour" is the same definition `_satSstdTrust` uses: slotMs < start of the hour + 1 h.

const assert = require('assert');
const Module = require('module');

// Stub 'homey' + heavy device-deps so battery-policy/device.js loads outside Homey.
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'homey') return { Device: class {}, App: class {} };
  if (id === 'node-fetch') return () => {};
  if (id.endsWith('/Ws') || id.endsWith('/wsDebug') || id.endsWith('/Api')) return {};
  return origRequire.apply(this, arguments);
};
const BatteryPolicyDevice = require('../drivers/battery-policy/device.js');
Module.prototype.require = origRequire;

const H = 3_600_000;
const NOW = Date.parse('2026-09-21T08:20:00.000Z');
const HOUR_START = Date.parse('2026-09-21T08:00:00.000Z');
const slotAt = ms => ({ timestamp: new Date(ms).toISOString() });

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.error(`  ✗ ${name}: ${e.message}`); failed++; }
}

console.log('\nsatellite override — lead 0 only\n');

test('lead 0 (running hour) gets the full override', () => {
  assert.strictEqual(BatteryPolicyDevice._satOverrideRamp(slotAt(HOUR_START), NOW), 1);
  assert.strictEqual(BatteryPolicyDevice._satOverrideRamp(slotAt(HOUR_START + 45 * 60_000), NOW), 1,
    'a quarter-hour slot inside the running hour is lead 0 too');
});

test('lead 1 and beyond get no override', () => {
  assert.strictEqual(BatteryPolicyDevice._satOverrideRamp(slotAt(HOUR_START + H), NOW), 0);
  assert.strictEqual(BatteryPolicyDevice._satOverrideRamp(slotAt(HOUR_START + 2 * H), NOW), 0);
});

test('junk in, no override out', () => {
  assert.strictEqual(BatteryPolicyDevice._satOverrideRamp(null, NOW), 0);
  assert.strictEqual(BatteryPolicyDevice._satOverrideRamp({}, NOW), 0);
  assert.strictEqual(BatteryPolicyDevice._satOverrideRamp(slotAt(HOUR_START), NaN), 0);
});

test('through the blend: lead 0 = satellite, lead 1 = ordinary 50/50 mix', () => {
  const base = { omW: 1000, wOM: 0.5, wSC: 0.5, unbiased: false, satW: 2000, satActive: true, satOverride: true };
  const lead0 = BatteryPolicyDevice._blendOmScSlot({
    ...base, satRamp: BatteryPolicyDevice._satOverrideRamp(slotAt(HOUR_START), NOW) });
  const lead1 = BatteryPolicyDevice._blendOmScSlot({
    ...base, satRamp: BatteryPolicyDevice._satOverrideRamp(slotAt(HOUR_START + H), NOW) });
  assert.strictEqual(lead0.blendedW, 2000, 'lead 0 must be the satellite value');
  assert.strictEqual(lead1.blendedW, 1500, 'lead 1 must be the 50/50 mix of OM 1000 and sat 2000');
});

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
