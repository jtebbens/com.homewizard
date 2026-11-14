'use strict';

/**
 * Chunk 2 — asymmetric import/export pricing in the DP cost function.
 *
 * A slot without exportPrice values export at the retail price
 * (exportValue = exportPrice ?? price). With a separate, lower per-slot
 * prices[t].exportPrice the DP should prefer STORING marginal PV over exporting
 * it — the pv_export_wins flip.
 *
 * Scenario: 6 hourly slots, only slot 2 has PV surplus. Retail price at slot 2 is
 * high (0.20) but its export price is low (0.05). A downstream evening peak (0.15)
 * makes storeValue ≈ 0.15 × RTE(0.9) = 0.135, which sits strictly between the two:
 *   no exportPrice → exportValue 0.20 > store 0.135 → EXPORT (standby)
 *   exportPrice    → exportValue 0.05 < store 0.135 → STORE  (preserve)
 */

const assert = require('assert');
const OptimizationEngine = require('../lib/optimization-engine');

// Slots start 2h from now on a whole hour so slot0RemainingFrac = 1.0.
const start = new Date();
start.setMinutes(0, 0, 0, 0);
start.setHours(start.getHours() + 2);
const ts = i => new Date(start.getTime() + i * 3_600_000).toISOString();

function makePrices(withExport) {
  return [
    { timestamp: ts(0), price: 0.10 },
    { timestamp: ts(1), price: 0.10 },
    { timestamp: ts(2), price: 0.20 }, // midday PV-surplus decision slot
    { timestamp: ts(3), price: 0.10 },
    { timestamp: ts(4), price: 0.10 },
    { timestamp: ts(5), price: 0.15 }, // evening peak (store target)
  ].map((p, i) => withExport ? { ...p, exportPrice: 0.05 } : p);
}

const pvForecast = makePrices(false).map((p, i) => ({
  timestamp: p.timestamp, pvPowerW: i === 2 ? 2500 : 0, spreadFrac: 0,
}));

const baseSettings = { battery_efficiency: 0.9, min_soc: 0, max_soc: 95, cycle_cost_per_kwh: 0.0 };

function runSlots(prices) {
  const eng = new OptimizationEngine(baseSettings);
  eng.compute(prices, 40, 5.0, 800, 800, pvForecast,
    null, [300, 300, 300, 300, 300, 300], 0, 1.0, 0, 0, 1.0, 1.0, false, 0);
  return eng._schedule.slots;
}

// ── Test A: without exportPrice, export earns retail and the midday PV surplus is exported ──
{
  const slots = runSlots(makePrices(false));
  assert.strictEqual(slots[2].action, 'standby', `no-exportPrice slot2 should export (standby), got ${slots[2].action}`);
  assert.strictEqual(slots[2].pvExportWins, true, 'no-exportPrice slot2 pvExportWins should be true');
  console.log('Test A (retail export value exports midday PV): PASSED');
}

// ── Test B: a low exportPrice stores the midday PV surplus instead (the flip) ──
{
  const slots = runSlots(makePrices(true));
  assert.strictEqual(slots[2].action, 'preserve', `asymmetric slot2 should store (preserve), got ${slots[2].action}`);
  assert.strictEqual(slots[2].pvExportWins, false, 'asymmetric slot2 pvExportWins should be false');
  assert.ok(slots[2].socProjected > slots[1].socProjected,
    `asymmetric slot2 should raise SoC (store PV): ${slots[1].socProjected} -> ${slots[2].socProjected}`);
  console.log('Test B (asymmetric stores midday PV — the flip): PASSED');
}

console.log('\nAll asymmetric-export tests passed.');
