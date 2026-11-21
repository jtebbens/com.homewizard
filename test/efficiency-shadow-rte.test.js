'use strict';

// Shadow RTE (PELS-style, 2026-11-15): a span closes when the SoC enters the SAME percent from the
// SAME direction twice. Stored energy is then equal at both ends, so AC out / AC in is the round
// trip whatever the capacity is. Log-only: it must not touch state.efficiency or state.cycles.
// A sample gap, an unreadable SoC or a SoC jump abandons the open spans instead of guessing.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.HOMEY_USERDATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'effshadow-'));
const EfficiencyEstimator = require('../lib/efficiency-estimator');

const realNow = Date.now;
let t = 1_700_000_000_000;
Date.now = () => t;

function make() {
  try { fs.unlinkSync(path.join(process.env.HOMEY_USERDATA_DIR, 'efficiency-state.json')); } catch (_) { /* absent */ }
  const lines = [];
  const homey = { settings: { get: () => undefined, set() {}, unset() {} }, log: (...a) => lines.push(a.join(' ')) };
  return { est: new EfficiencyEstimator(homey), lines };
}
function feed(est, power, soc, minutes = 1) {
  t += minutes * 60 * 1000;
  est.update({}, { battery_power: power, stateOfCharge: soc });
}

// One span 49↓ → 49↓: 36+1 discharge samples at 600 W, 40 charge samples at 800 W, 1-min samples.
function runSpan(est, gapMinutes) {
  feed(est, 0, 50); feed(est, 0, 50);
  feed(est, -600, 49);                                  // entry 49↓ (energy of this sample counts)
  for (let lvl = 48; lvl >= 40; lvl--) for (let i = 0; i < 4; i++) feed(est, -600, lvl);
  for (let lvl = 41; lvl <= 50; lvl++) for (let i = 0; i < 4; i++) feed(est, 800, lvl, i === 0 && lvl === 45 ? gapMinutes : 1);
  feed(est, -600, 49);                                  // re-entry 49↓ closes the span
}

try {
  {
    const { est, lines } = make();
    const effBefore = est.state.efficiency;
    runSpan(est, 1);
    const sc = est.state.shadowCycles || [];
    assert.strictEqual(sc.length, 1, 'one shadow cycle');
    const expected = (37 * 600 / 60) / (40 * 800 / 60); // 370 Wh out / 533.3 Wh in
    assert.ok(Math.abs(sc[0].rte - expected) < 1e-6, `shadow rte ${sc[0].rte} vs ${expected}`);
    assert.strictEqual(sc[0].pct, 49);
    assert.strictEqual(sc[0].dir, 'down');
    assert.ok(lines.some((l) => l.includes('[Efficiency-shadow]')), 'log line written');
    assert.strictEqual(est.state.efficiency, effBefore, 'learned efficiency untouched');
    console.log('✓ same-percent same-direction span books shadow RTE and logs it');
  }
  {
    const { est } = make();
    runSpan(est, 20); // 20-minute sample gap inside the span
    assert.strictEqual((est.state.shadowCycles || []).length, 0, 'gap abandons the span');
    console.log('✓ a sample gap abandons the open spans');
  }
} finally {
  Date.now = realNow;
}
