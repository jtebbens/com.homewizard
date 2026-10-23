'use strict';

// Regression — live 2026-10-23 18:45Z plan: the DP scheduled 14 grid-charge slots on Saturday
// 12:15-15:30 at €0.135-0.141 for an ESTIMATED Sunday-evening peak of €0.319 (52h horizon).
// The runtime only grid-charges at price <= the dynamic ceiling, which looks 24h ahead
// (policy-engine chargeCeilingFrom): storeValue(€0.270) = €0.123 on Saturday. So the runtime
// refuses those slots, the chart mapper mirrors the refusal (SoC flat at 0%), and the first
// agreeing slot re-seeds to the DP curve -> SoC jumps 0 -> 100% ([PLANTILE] maxGap=100pp).
//
// Contract: the DP and the chart judge every slot against the ceiling the runtime will apply
// when that slot is current — the 24h window measured from the slot itself, not from now.
// Two directions:
//   (a) a slot above its own ceiling is not charged by the DP (Saturday midday);
//   (b) a slot below its own ceiling but above today's ceiling stays charged, and the chart
//       follows it (Sunday night, within 24h of the Sunday peak).
//
// This test must FAIL before the fix and PASS after.

const assert = require('assert');
const OptimizationEngine = require('../lib/optimization-engine');
const PolicyEngine = require('../lib/policy-engine');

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

const Q = 900_000;
const base = new Date('2026-10-23T18:45:00Z').getTime();
const N = 52 * 4;
const RTE = 0.732;
const SETTINGS = {
  battery_efficiency: RTE, min_soc: 0, max_soc: 100, cycle_cost_per_kwh: 0.075,
  max_charge_price: 0.12, min_discharge_price: 0.25, tariff_type: 'dynamic', respect_minmax: true,
};

// Price shape keyed on UTC hour (synthetic, so no DST bookkeeping):
//   Sat 09-14Z €0.136  (above Saturday's 24h ceiling storeValue(0.270) = €0.1226)
//   Sun 01-02Z €0.130  (above today's ceiling, below Sunday's: storeValue(0.319) = €0.1585)
//   evenings 15-19Z: Fri/Sat €0.270, Sun €0.319; everything else €0.200.
const priceAt = (ms) => {
  const d = new Date(ms);
  const day = d.getUTCDate();
  const h = d.getUTCHours();
  if (h >= 15 && h < 19) return day === 25 ? 0.319 : 0.270;
  if (day === 24 && h >= 9 && h < 14) return 0.136;
  if (day === 25 && h >= 1 && h < 2) return 0.130;
  return 0.200;
};
const prices = Array.from({ length: N }, (_, t) => {
  const ms = base + t * Q;
  return { timestamp: new Date(ms).toISOString(), price: priceAt(ms) };
});
const pv = prices.map(p => ({ timestamp: p.timestamp, pvPowerW: 0 }));
const cons = prices.map(() => 400);

const pe = new PolicyEngine({ log() {} }, { ...SETTINGS });
const ceilNow = pe.chargeCeilingFrom(prices, RTE, true);

const eng = new OptimizationEngine(SETTINGS);
eng.compute(prices, 0, 2.688, 800, 800, pv, RTE, cons, 0.104, 1.0, 0, 0, 1.0, 1.0, false, ceilNow);
const slots = eng._schedule.slots;
const chart = pe.buildPlanningSchedule(slots, pv, null, 800, ceilNow, 2.688);

const label = (t) => new Date(base + t * Q).toISOString().slice(5, 16);
const isSatMidday = (t) => { const d = new Date(base + t * Q); return d.getUTCDate() === 24 && d.getUTCHours() >= 9 && d.getUTCHours() < 14; };
const isSunNight  = (t) => { const d = new Date(base + t * Q); return d.getUTCDate() === 25 && d.getUTCHours() >= 1 && d.getUTCHours() < 2; };

console.log('\nDP charge ceiling — 24h window per slot\n');
console.log(`  ceiling now €${ceilNow.toFixed(4)}; DP charge slots: `
  + (slots.map((s, t) => (s.action === 'charge' ? `${label(t)} €${s.price}` : null)).filter(Boolean).join(' | ') || '(none)'));

test('premise: today\'s ceiling sits below both cheap windows', () => {
  assert.ok(ceilNow < 0.130, `ceiling now €${ceilNow.toFixed(4)} should be below €0.130`);
});

test('(a) DP plans no grid charge above the slot\'s own 24h ceiling (Saturday midday)', () => {
  const bad = slots.map((s, t) => ({ s, t })).filter(({ s, t }) => isSatMidday(t) && s.action === 'charge');
  assert.strictEqual(bad.length, 0, `${bad.length} charge slot(s) at €0.136, first ${bad[0] && label(bad[0].t)}`);
});

test('(b) DP still charges below the slot\'s own ceiling (Sunday night, peak within 24h)', () => {
  const n = slots.filter((s, t) => isSunNight(t) && s.action === 'charge').length;
  assert.ok(n > 0, 'expected the DP to charge on Sunday night at €0.130');
});

test('chart follows the DP on every charge slot (no mapper override)', () => {
  const bad = chart.map((c, t) => ({ c, t })).filter(({ c }) => c.action === 'charge' && c.socOverride);
  assert.strictEqual(bad.length, 0,
    `${bad.length} charge slot(s) overridden, first ${bad[0] && `${label(bad[0].t)} ${bad[0].c.hwMode} ${bad[0].c.reason}`}`);
});

test('chart SoC equals the DP SoC on every slot (no jump)', () => {
  const t = chart.findIndex((c, i) => Math.abs(c.socProjected - Math.round(slots[i].socProjected * 10) / 10) > 0.1);
  assert.strictEqual(t, -1, t < 0 ? '' : `${label(t)} chart ${chart[t].socProjected}% vs DP ${slots[t].socProjected.toFixed(1)}%`);
});

console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed > 0) process.exit(1);
