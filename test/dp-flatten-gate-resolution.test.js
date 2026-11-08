'use strict';

// Flatten gate must not depend on slot resolution (found via invariant 40, 2026-11-08).
//
// The flatten gate in _runBackwardDP asks "is strong PV about to start?" by looking at the NEXT
// slot (pvCoverage[t + 1]). The next slot is one hour away on hourly slots but only 15 minutes
// away on quarter-hour slots, so the same wall-clock world closed the gate for the whole hour
// before strong PV at 1h, yet left 3 of its 4 quarters open at 15 min. The flatten shift lowers
// values where it fires (unlike the old dpMax clamp), so those extra firing slots cost profit:
// the finer resolution — which can reproduce any hourly plan — came out worse.
//
// Fixed world = case 66 of fast-check seed 777 over invariant 40's arbitrary, kept verbatim
// (the tiny negative prices matter: the gate needs price >= 0, so rounding them to 0 would change
// the scenario). Before the fix: 0 firing hours at 1h, 0.75 at 15 min.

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
  battery_efficiency: 0.5343199812330093,
  min_soc: 0,
  max_soc: 98,
  cycle_cost_per_kwh: 1.3317449713106267e-106,
  export_price_ratio: 1,
  dp_pv_confidence_derate: true,
};
const CAP_KWH = 11.999999999999998;
const CHARGE_W = 1262;
const DISCHARGE_W = 405;
const SOC_PCT = 4.711668081161752e-159;
const MIN_DISCHARGE_PRICE = 0.2999999999999999;
const MAX_CHARGE_PRICE = 0.30863133321769637;
const PV_TOMORROW_KWH = 1.7577263851873486 * CAP_KWH;

const PRICE_H = [0.5999999999999981, -2.149024105260759e-186, -5.2328021417707195e-217, -1.5e-323, -8.4e-323,
  1.3520239651767658e-273, -6.864564230241084e-239, 0.5999999999999999, 4.523867667942504e-199,
  6.58906759660526e-89, 1.097599944648377e-297, 0, 5e-323, 1.5873750417980737e-201, 3.1490758009393694e-259,
  -1.7462396128719369e-90, -3.6021633007329373e-152, 0, -0.04999999999999991, -5e-324,
  -3.666572185951306e-220, 3.05341226008035e-250, -1.7675180607467307e-183, 6.4e-323];
const PV_H = [1950, 720, 4, 499, 3333, 1023, 1413, 120, 1421, 3500, 1757, 2262, 3343, 2000, 2, 3051, 2199,
  2306, 469, 5, 2674, 3068, 371, 3497];
const CONS_H = [105, 519, 532, 507, 186, 638, 101, 647, 581, 809, 109, 299, 736, 241, 322, 445, 339, 107,
  103, 107, 658, 675, 694, 248];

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

// ── 1. Same hours of flatten at both resolutions ────────────────────────────
test('flatten fires for the same number of hours at 1h and 15 min', () => {
  const hourly = run(1);
  const quarter = run(0.25);
  const hHours = hourly.debug.flatFiredSlots * 1;
  const qHours = quarter.debug.flatFiredSlots * 0.25;
  assert.strictEqual(qHours, hHours,
    `flatten fired ${hHours} h at 1h but ${qHours} h at 15 min (${quarter.debug.flatFiredSlots} quarter slots)`);
});

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
