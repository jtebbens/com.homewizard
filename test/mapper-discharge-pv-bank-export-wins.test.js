'use strict';

/**
 * Regression: the ≥600W "bank free PV" branch of the runtime discharge mapper must not bank a
 * surplus the store-vs-export test has just priced as a loss.
 *
 * Live 2026-11-10 08:30Z (09:30 Amsterdam):
 *   PV OVERSCHOT: export more profitable (export €0.661 > €0.542, margin €0.119) → standby, PV to grid
 *   [MAPPING] policyMode=discharge, soc=71, PV=true (..., netSurplus≈964W), price=0.661
 *   [MAPPING][DISCHARGE] PV surplus 964W ≥ 600W + profitable → zero (bank free PV, no churn)
 *   Changing battery mode: zero_discharge_only → zero
 * Same shape 2026-11-09 08:00Z (export €0.625 > €0.440, 794W surplus → zero).
 *
 * The 600W branch sat ahead of every _pvStoreWins check, so a DP discharge slot charged the
 * battery with PV worth €0.661 on the grid, to be sold later at best €0.742 × 0.73 ≈ €0.54.
 * The chart (_mapActionToHwModeForPlanning) draws this slot as zero_discharge_only and the
 * explanation says export wins — only the runtime mapper diverged.
 */

const assert = require('assert');
const PolicyEngine = require('../lib/policy-engine');

let passed = 0;
let failed = 0;

function test(name, fn) {
  process.stdout.write(`[${name}] ... `);
  try { fn(); console.log('✓ PASS'); passed++; }
  catch (err) { console.log('✗ FAIL'); console.error(`   ${String(err.message || err)}`); failed++; }
}

const SETTINGS = {
  tariff_type: 'dynamic',
  min_soc: 0,
  max_soc: 100,
  max_charge_price: 0.30,
  min_discharge_price: 0.22,
  respect_minmax: false,
  cycle_cost_per_kwh: 0,
  battery_efficiency: 0.73,
  min_profit_margin: 0.01,
  policy_mode: 'balanced',
  tariff_model: 'saldering',
};

// Live 2026-11-10 08:30Z: SoC 71%, PV ≈1342W against ~380W house load → net surplus ≈964W,
// exported to the grid while the battery sat in zero_discharge_only.
function ctx(pvStoreWins) {
  const now = Date.now();
  return {
    policyMode: 'balanced',
    battery: { stateOfCharge: 71, maxChargePowerW: 800, totalCapacityKwh: 2.688 },
    tariff: { currentPrice: 0.661 },
    dynamicMaxChargePrice: 0.542,
    evCharging: false,
    _delayCharge: false,
    _pvStoreWins: pvStoreWins,
    _chargeUrgent: false,
    p1: {
      resolved_gridPower: -964,
      battery_power: 0,
      pv_power_estimated: 1342,
      avg_consumption_w: 378,
    },
    batteryCost: { avgCost: 0.2, energyKwh: 1.9 },
    batteryEfficiency: 0.73,
    weather: {
      todaySunset: new Date(now + 6 * 3_600_000),
      todaySunrise: new Date(now - 2 * 3_600_000),
    },
  };
}

const CHARGES = new Set(['zero', 'zero_charge_only', 'to_full']);

test('live 2026-11-10: DP discharge + export wins + 964W surplus → no PV banking', () => {
  const eng = new PolicyEngine({ log() {} }, SETTINGS);
  const mode = eng._mapPolicyToHwMode('discharge', ctx(false));
  assert.strictEqual(mode, 'zero_discharge_only',
    `export (€0.661) beats storing (€0.542): the surplus must go to the grid, got '${mode}'`);
});

test('storing wins → ≥600W surplus is still banked (zero)', () => {
  const eng = new PolicyEngine({ log() {} }, SETTINGS);
  const mode = eng._mapPolicyToHwMode('discharge', ctx(true));
  assert.strictEqual(mode, 'zero', `store wins must keep the bank branch, got '${mode}'`);
});

test('no store-vs-export verdict → ≥600W surplus is still banked (unchanged behaviour)', () => {
  const eng = new PolicyEngine({ log() {} }, SETTINGS);
  const mode = eng._mapPolicyToHwMode('discharge', ctx(undefined));
  assert.strictEqual(mode, 'zero', `without a verdict the old bank branch applies, got '${mode}'`);
});

test('runtime agrees with the chart on this slot (no charging mode)', () => {
  const eng = new PolicyEngine({ log() {} }, SETTINGS);
  const runtime = eng._mapPolicyToHwMode('discharge', ctx(false));
  const chart = eng._mapActionToHwModeForPlanning('discharge', {
    price: 0.661, soc: 71, pvW: 1342, consumptionW: 378, tariffType: 'dynamic',
    userPolicyMode: 'balanced', maxChargePrice: 0.542, minDischargePrice: 0,
    minSoc: 0, maxSoc: 100, futurePrices: [],
  }).hwMode;
  assert.ok(!CHARGES.has(runtime) && !CHARGES.has(chart),
    `runtime '${runtime}' vs chart '${chart}' — neither may charge on an export-wins discharge slot`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
