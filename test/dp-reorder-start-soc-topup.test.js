'use strict';

// Regression: the night-reorder re-sim started the SoC trajectory at the window's budget SoC
// (peakWindowSocG, which already includes the in-window forced top-ups) and then added those
// same top-ups again. The plan showed SoC the battery never had.
//
// Live 2026-10-09 17:30-18:15Z: battery at 0%, plan said 20.8% from slot 0 (20:15 NL), rising
// 20.8 -> 28 -> 36 -> 43% across the night top-ups, then dropping back to 21% at the window end
// where the untouched forward-pass trajectory takes over. [Reopt] logged a 20.8pp deviation on
// every run. Gone at 18:30Z because that run's reorder changed nothing.
//
// Fixture: the live 18:30Z dp_input_dump (SoC 0, four night top-ups). That run itself is clean,
// so the test makes the reorder act: the 07:00-08:30 NL slots priced at EUR0.26 (the DP
// discharges the top-up energy there) and one evening slot (21:15 NL) at EUR0.30, pricier than
// any slot the DP discharges. Priciest-first, the reorder assigns the evening slot from a budget
// that only exists after the night top-ups.

const assert = require('assert');
const OE = require('../lib/optimization-engine');
const DUMP = require('./fixtures/dp-input-20261009T183008.json');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.error(`  ✗ ${name}: ${e.message}`); failed++; }
}

// Live device settings (engine-relevant keys).
function run({ reorderTrigger = true } = {}) {
  const prices = DUMP.prices.map(p => ({ ...p }));
  if (reorderTrigger) {
    for (let t = 42; t <= 48; t++) prices[t].price = 0.26;
    prices[3].price = 0.30;
  }
  const eng = new OE({
    battery_efficiency: 0.73,
    cycle_cost_per_kwh: 0.075,
    min_soc: 0,
    max_soc: 100,
    dp_flatten_pv_shift: true,
    dp_flatten_arb_gate: true,
  });
  eng.compute(
    prices, DUMP.soc, DUMP.capacityKwh, DUMP.maxChargePowerW, DUMP.maxDischargePowerW,
    DUMP.pvForecast, DUMP.learnedRte, DUMP.consumptionWPerSlot, DUMP.minDischargePrice,
    DUMP.consumptionMargin, DUMP.effectivePvKwhTomorrow, DUMP.adjustedTerminalPvKwh,
    DUMP.pvCloudFactor, DUMP.refillConfidence, false, DUMP.maxChargePrice,
  );
  return eng._schedule.slots;
}

console.log('DP night reorder — trajectory starts at the real SoC\n');

// Since 2026-10-29 the DP no longer forces night top-ups; the night energy now comes from plain
// DP charges, so "top-up" below reads as "grid gain" (charge or, before that date, topupForced).
const gains = s => s.action === 'charge' || s.topupForced;

test('fixture precondition: the DP gains energy at night and discharges in the morning', () => {
  const slots = run();
  assert.ok(slots.slice(0, 42).some(gains), 'expected a grid gain before 07:00');
  assert.ok(slots.slice(42, 49).some(s => s.action === 'discharge'), 'expected morning discharge');
});

test('slot 0 projects the real SoC (0%), not the post-top-up budget', () => {
  const slots = run();
  assert.strictEqual(slots[0].socProjected, DUMP.soc,
    `slot 0 socProjected ${slots[0].socProjected}% with real SoC ${DUMP.soc}%`);
});

test('no discharge before the first grid gain: there is no energy to give', () => {
  const slots = run();
  const firstTopup = slots.findIndex(gains);
  assert.ok(firstTopup >= 0, 'no grid gain at all');
  const early = slots.slice(0, firstTopup).filter(s => s.action === 'discharge');
  assert.strictEqual(early.length, 0, `discharge at slots ${early.map(s => s.timestamp).join(',')}`);
});

test('SoC never rises on a slot that neither charges nor tops up', () => {
  const slots = run();
  for (let t = 0; t < 49; t++) {
    const rise = slots[t + 1].socProjected - slots[t].socProjected;
    if (rise > 0.05) {
      assert.ok(slots[t].topupForced || slots[t].action === 'charge',
        `slot ${t} (${slots[t].action}) rises ${slots[t].socProjected}% -> ${slots[t + 1].socProjected}%`);
    }
  }
});

test('untouched live input: slot 0 stays at the real SoC', () => {
  const slots = run({ reorderTrigger: false });
  assert.strictEqual(slots[0].socProjected, DUMP.soc);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
