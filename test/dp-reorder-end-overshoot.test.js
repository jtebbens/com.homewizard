'use strict';

// Regression: the post-DP night reorder re-simulates socProjected only up to wEnd. Its budget
// bottom (dpEndTargetG) takes the reserve floor of the last window slot, which can sit ABOVE the
// SoC the DP itself planned there (rawEndG) — the DP waived that floor on pricier slots and
// discharged through it. With the start SoC at or above that floor the reorder turned every
// in-window discharge into preserve, re-simulated a flat line up to wEnd, and left slots >= wEnd on
// the DP's lower trajectory: a cliff in socProjected on a preserve slot.
//
// Live 2026-10-22 19:45: `reorder win=[0..64) startSoC=35% floor0=35%`, chart flat 35% until
// 11:30 next morning, then 0% at 11:45 with action standby. Replayed on the real dump of 20:45
// (dp-input-20261022T184503.198Z.json): start SoC 38/45/50% → 38pp drop on slot wEnd−1.
//
// Scenario: same shape as dp-reserve-waiver-reorder (evening priced above the released peak,
// floored morning, strong PV, tomorrow's peak) with the start SoC on the reserve floor.

const assert = require('assert');
const OE = require('../lib/optimization-engine');

const RTE = 0.7315;
const CAP_KWH = 2.688;
const CONS_W = 200;

const PRICES = [
  0.454, 0.440, 0.428, 0.416, 0.399,
  0.300, 0.300, 0.300, 0.300, 0.300, 0.300, 0.300,
  0.360, 0.370, 0.370,
  0.200, 0.200, 0.200, 0.200, 0.200,
  0.385, 0.380, 0.375, 0.370,
];
const PV_W = PRICES.map((_, h) => (h >= 15 && h <= 19 ? 1000 : 0));
const EVENING = [0, 1, 2, 3, 4];

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.error(`  ✗ ${name}: ${e.message}`); failed++; }
}

function run(startSoc) {
  const oe = new OE({
    battery_efficiency: RTE, min_soc: 0, max_soc: 100,
    cycle_cost_per_kwh: 0.075, tariff_model: 'saldering',
  });
  const base = Date.now();
  const prices = PRICES.map((price, h) => ({
    timestamp: new Date(base + h * 3600e3).toISOString(), price,
  }));
  const pvF = prices.map((p, h) => ({ timestamp: p.timestamp, pvPowerW: PV_W[h] }));
  const cons = prices.map(() => CONS_W);
  oe.compute(prices, startSoc, CAP_KWH, 800, 800, pvF, RTE, cons, 0, 1.0, 0, 0, 1.0,
    0.58, false, 0);
  return oe;
}

for (const startSoc of [21, 25, 35]) {
  test(`start ${startSoc}%: no SoC drop over a slot that does not discharge`, () => {
    const slots = run(startSoc)._schedule.slots;
    for (let t = 0; t + 1 < slots.length; t++) {
      if (slots[t].action === 'discharge') continue;
      const drop = slots[t].socProjected - slots[t + 1].socProjected;
      assert.ok(drop <= 1,
        `slot ${t} (${slots[t].action}) drops ${drop.toFixed(1)}pp to slot ${t + 1}`);
    }
  });
}

test('start on the floor: evening slots above the released peak still discharge', () => {
  const slots = run(21)._schedule.slots;
  const fired = EVENING.filter(t => slots[t].action === 'discharge');
  assert.ok(fired.length > 0, 'the reorder must not hold the whole evening the DP discharged');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
