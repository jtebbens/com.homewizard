'use strict';

// Regression: the flatten shift valued a SoC level at what PV lifts it to and charged nothing for
// that PV. Storing it forgoes its export, so the refill is not free. With the cost missing, held
// energy was worth EUR0 and the DP discharged at any price the moment the arb gate let the flatten
// through, which happens as soon as the cheap night slots leave the horizon.
//
// Live 2026-11-05 05:45Z (fixture = that run's dp_input_dump, SoC 64%): discharge at EUR0.434, worth
// 0.434 x RTE 0.73 = EUR0.317 per kWh, then a refill from PV that would export at EUR0.37. Same again
// 2026-11-06 06:45 NL (no dump): EUR0.52 x 0.73 = EUR0.38 against EUR0.40.

const assert = require('assert');
const path = require('path');
const OptimizationEngine = require('../lib/optimization-engine');

const dump = require(path.join(__dirname, 'fixtures', 'dp-input-20261105T054500.json'));
// The live run exported at the retail price (saldering). The dump carries a lower per-slot
// exportPrice; strip it so export is valued at the slot price (exportValue = exportPrice ?? price).
const prices = dump.prices.map(({ exportPrice, ...p }) => p);

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (e) {
    console.log(`  ✗ ${name}: ${e.message}`);
    failed++;
  }
}

function run(refillCost) {
  const log = console.log;
  const now = Date.now;
  console.log = () => {};
  Date.now = () => Date.parse(dump.at); // slot0RemainingFrac reads the clock
  try {
    const eng = new OptimizationEngine({
      min_soc: 0,
      max_soc: 100,
      cycle_cost_per_kwh: 0,
      pv_curtailment_enabled: true,
      dp_flatten_arb_gate: true,
      dp_flatten_pv_shift: true,
      dp_flatten_refill_cost: refillCost,
    });
    eng.compute(prices, dump.soc, dump.capacityKwh, dump.maxChargePowerW, dump.maxDischargePowerW,
      dump.pvForecast, dump.learnedRte, dump.consumptionWPerSlot, dump.minDischargePrice,
      dump.consumptionMargin, dump.effectivePvKwhTomorrow, dump.adjustedTerminalPvKwh,
      dump.pvCloudFactor, dump.refillConfidence, false, dump.maxChargePrice);
    return eng;
  } finally {
    console.log = log;
    Date.now = now;
  }
}

// Same bookkeeping as the DP: a stored kWh costs the slot price (PV forgoes export at retail), a
// released kWh earns price x RTE. Read from the SoC path, not the action labels.
function planValue(slots) {
  let eur = 0;
  for (let i = 0; i + 1 < slots.length; i++) {
    const kwh = (slots[i + 1].socProjected - slots[i].socProjected) / 100 * dump.capacityKwh;
    eur += kwh > 0 ? -kwh * slots[i].price : -kwh * dump.learnedRte * slots[i].price;
  }
  return eur;
}

console.log('dp-flatten-refill-cost');
const off = run(false);
const on = run(true);

test('reproduction: without the cost the flatten fires and the plan discharges at slot 0', () => {
  assert.strictEqual(off._flattenDebug.flattenGateOpen, true);
  assert.strictEqual(off._flattenDebug.arbAhead, false);
  assert.strictEqual(off._schedule.slots[0].action, 'discharge');
});

test('with the cost: no discharge at slot 0, the discharge is not worth its refill', () => {
  const debug = on._flattenDebug;
  const worth = prices[0].price * dump.learnedRte;
  assert.ok(worth < debug.refillCost, `expected ${worth} below refill cost ${debug.refillCost}`);
  assert.notStrictEqual(on._schedule.slots[0].action, 'discharge');
});

test('the held plan is worth more, with the same end SoC', () => {
  const a = off._schedule.slots;
  const b = on._schedule.slots;
  assert.ok(Math.abs(a[a.length - 1].socProjected - b[b.length - 1].socProjected) <= 1.0);
  assert.ok(planValue(b) > planValue(a), `held €${planValue(b)} vs discharged €${planValue(a)}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
