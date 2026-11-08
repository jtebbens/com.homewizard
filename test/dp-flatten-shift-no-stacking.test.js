'use strict';

// Flatten shift must count the same PV only once (found via invariant 40, 2026-11-08).
//
// Every slot where the flatten gate fires lifts dp by the PV credit up to the coming peak
// (flattenCreditKwhFromT[t + 1]). A later firing slot of the same peak window has already applied
// that lift, and the DP step carries it back into the earlier slot's dp — lifting again by the full
// credit counts the same sun twice. The old dpMax clamp was idempotent, so repeating it was harmless;
// the shift is additive, so it stacked once per firing slot. Quarter-hour slots fire 4× where hourly
// slots fire once, so the finer resolution — which can reproduce any hourly plan — planned less.
//
// Fixed world = the worst case of invariant 40's arbitrary under seed 12345 (1000 runs), kept verbatim
// (the tiny prices matter: the gate needs price >= 0, so rounding them would change the scenario).
// Before the fix: 1 firing slot at 1h, 4 at 15 min; projected profit €0.1905 vs €0.0697.

const assert = require('assert');
const OptimizationEngine = require('../lib/optimization-engine');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (e) {
    console.error(`  ✗ ${name}: ${e.message}`);
    failed++;
  }
}

const SETTINGS = {
  battery_efficiency: 0.500000000000001,
  min_soc: 0,
  max_soc: 95,
  cycle_cost_per_kwh: 0.0000269510232416567,
  export_price_ratio: 1,
};
const CAP_KWH = 11.999999999999986;
const CHARGE_W = 1906;
const DISCHARGE_W = 406;
const SOC_PCT = 6.4e-323;
const MIN_DISCHARGE_PRICE = 3.5e-323;
const MAX_CHARGE_PRICE = 0.05000000000000009;
const PV_TOMORROW_KWH = 1.7167770725150169 * CAP_KWH;

const PRICE_H = [-5.4e-323, 4.4e-323, 1.5e-323, 0.5999999999999981, -3.2774401707980278e-180,
  4.420137755286856e-23, 1.9368343053415092e-281, -6.442725644711629e-162, -1.2205453552634383e-27,
  -9.923459541311625e-160, -8.32155810592987e-119, 0.5999999999999994, 3.022166856546986e-42, 4e-323,
  0.0000023458361880193793, 3.5e-323, -1.9258748586236903e-212, -0.049999999999999975, -7.4e-323,
  -1.2821381878965161e-90, -5e-324, -1.8793826700005196e-303, 6.048923891308756e-275, -0.04999999999999991];
const PV_H = [292, 7, 706, 3360, 1, 3167, 3496, 1712, 1, 1409, 1177, 1660, 3, 2947, 2766, 566, 2, 6, 415,
  2744, 1, 1076, 3241, 7];
const CONS_H = [548, 142, 109, 897, 422, 440, 101, 652, 818, 209, 109, 488, 896, 102, 597, 827, 108, 104,
  898, 371, 168, 443, 893, 200];

// Same wall-clock world at any slot width: each hour is 1/slotH identical sub-slots.
const T0 = new Date();
T0.setMinutes(0, 0, 0);
T0.setHours(T0.getHours() + 2);

function expand(values, slotH) {
  return values.flatMap(v => Array(Math.round(1 / slotH)).fill(v));
}

function run(slotH) {
  const prices = expand(PRICE_H, slotH).map((price, i) => ({
    timestamp: new Date(T0.getTime() + i * slotH * 3_600_000).toISOString(), price,
  }));
  const pvForecast = expand(PV_H, slotH).map((w, i) => ({
    timestamp: prices[i].timestamp, pvPowerW: w, spreadFrac: 0,
  }));
  const eng = new OptimizationEngine(SETTINGS);
  eng.compute(prices, SOC_PCT, CAP_KWH, CHARGE_W, DISCHARGE_W, pvForecast, null, expand(CONS_H, slotH),
    MIN_DISCHARGE_PRICE, 1.0, PV_TOMORROW_KWH, PV_TOMORROW_KWH, 1.0, 1.0, false, MAX_CHARGE_PRICE);
  return { debug: eng._flattenDebug, schedule: eng._schedule };
}

// ── 1. Precondition: the flatten fires more often at 15 min (the stacking trigger) ──
test('precondition: flatten fires on more slots at 15 min than at 1h', () => {
  const hourly = run(1);
  const quarter = run(0.25);
  assert.ok(quarter.debug.flatFiredSlots > hourly.debug.flatFiredSlots,
    `expected more firing slots at 15 min, got 1h=${hourly.debug.flatFiredSlots} 15m=${quarter.debug.flatFiredSlots}`);
});

// ── 2. Repeated firing must not lower the value: 15 min plans at least what 1h plans ──
test('15 min does not plan less than 1h when the flatten fires on every quarter', () => {
  const p1h = run(1).schedule.projectedProfit;
  const p15 = run(0.25).schedule.projectedProfit;
  assert.ok(p15 >= p1h - 0.01,
    `15 min planned €${p15.toFixed(4)} vs €${p1h.toFixed(4)} at 1h — the shift stacked the same PV per firing slot`);
});

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
