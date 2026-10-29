'use strict';

// Regression: below 40% SoC on a "top-up" slot the DP had no way to do nothing. Preserve and
// standby were valued as a forced grid charge, so the choice collapsed to charge vs discharge
// and the plan bought a quarter at €0.413-0.417 only to discharge it the next quarter at
// €0.417-0.426 — a 27% RTE loss plus wear.
//
// Live 2026-10-29 06:45Z dp_input_dump (SoC 43%, 257 slots, 65 real / 192 estimated prices):
// plan for 30-10 02:15-03:15 NL and 12:00-13:45 NL, 31-10 01:00-02:30 NL all showed the pattern.

const assert = require('assert');
const OE = require('../lib/optimization-engine');
const DUMP = require('./fixtures/dp-input-20261029T064502.json');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.error(`  ✗ ${name}: ${e.message}`); failed++; }
}

// Live device settings (engine-relevant keys).
const SETTINGS = {
  max_charge_price: 0.12,
  min_soc: 0,
  max_soc: 100,
  battery_efficiency: 0.73,
  cycle_cost_per_kwh: 0.075,
  tariff_model: 'saldering',
  dp_flatten_pv_shift: true,
  dp_weak_pv_tie_standby: false,
  pv_curtailment_enabled: true,
  dp_flatten_arb_gate: true,
};

function run() {
  const eng = new OE(SETTINGS);
  eng.compute(
    DUMP.prices, DUMP.soc, DUMP.capacityKwh, DUMP.maxChargePowerW, DUMP.maxDischargePowerW,
    DUMP.pvForecast, DUMP.learnedRte, DUMP.consumptionWPerSlot, DUMP.minDischargePrice,
    DUMP.consumptionMargin, DUMP.effectivePvKwhTomorrow, DUMP.adjustedTerminalPvKwh,
    DUMP.pvCloudFactor, DUMP.refillConfidence, false, DUMP.maxChargePrice,
  );
  return eng._schedule.slots;
}

// A discharge within 2h after a grid-gain slot (charge or forced top-up) that cannot repay
// that slot's purchase: price_j × RTE − ½cycle < price_i + ½cycle.
function churnPairs(slots) {
  const rte = DUMP.learnedRte, half = SETTINGS.cycle_cost_per_kwh / 2;
  const pairs = [];
  let lastGain = -1;
  for (let j = 0; j < slots.length; j++) {
    const s = slots[j];
    if (s.action === 'charge' || s.topupForced) { lastGain = j; continue; }
    if (s.action !== 'discharge' || lastGain < 0 || j - lastGain > 8) continue;
    const pi = slots[lastGain].price;
    if (s.price * rte - half < pi + half) pairs.push(`${slots[lastGain].timestamp}@${pi.toFixed(3)}→${s.timestamp}@${s.price.toFixed(3)}`);
  }
  return pairs;
}

console.log('DP top-up churn — charge then discharge below break-even\n');

test('no charge→discharge pair below break-even within 2h', () => {
  const pairs = churnPairs(run());
  assert.strictEqual(pairs.length, 0, `${pairs.length} pairs: ${pairs.slice(0, 4).join(', ')}`);
});

test('no slot is planned as a forced top-up', () => {
  const forced = run().filter(s => s.topupForced);
  assert.strictEqual(forced.length, 0, `${forced.length} forced top-up slots`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
