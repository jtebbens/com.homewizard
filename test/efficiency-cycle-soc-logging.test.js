'use strict';

// 2026-11-15: a cycle's RTE (discharged / charged kWh) only equals the round trip when the battery
// ends the discharge at the SoC the charge started from. cycles[] kept no SoC, so the size of that
// bias could not be read back. Each booked cycle now records socStart (SoC before its charge
// session began) and socEnd (SoC at the end of its discharge session). Log-only: it changes no
// booked value and no filter.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'effsoc-'));
process.env.HOMEY_USERDATA_DIR = dir;
const EfficiencyEstimator = require('../lib/efficiency-estimator');

const homey = { settings: { get: () => undefined, set() {}, unset() {} }, log() {} };
const est = new EfficiencyEstimator(homey);

const realNow = Date.now;
let t = 1_700_000_000_000;
Date.now = () => t;
function step(power, soc) {
  t += 15 * 60 * 1000;
  est.update({}, { battery_power: power, stateOfCharge: soc });
}

try {
  step(0, 20);                          // init: lastSoc = 20
  step(800, 25); step(800, 30); step(800, 35);   // charge 0.6 kWh, started at 20 %
  step(-600, 32); step(-600, 28); step(-600, 24); // discharge 0.45 kWh, ended at 24 %
  step(800, 26);                        // direction flip books the cycle

  assert.strictEqual(est.state.cycles.length, 1, 'one cycle booked');
  const c = est.state.cycles[0];
  assert.ok(Math.abs(c.rte - 0.75) < 1e-9, `rte unchanged by the logging (got ${c.rte})`);
  assert.strictEqual(c.socStart, 20, 'socStart = SoC before the charge session');
  assert.strictEqual(c.socEnd, 24, 'socEnd = SoC at the end of the discharge session');
  console.log('✓ booked cycle carries socStart/socEnd; rte unchanged');
} finally {
  Date.now = realNow;
}
