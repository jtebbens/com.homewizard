'use strict';

// The optimizer used to bail out silently (no prices / no capacity / engine refusing the horizon),
// so a diag with an empty planning schedule could not show why. Contract: each skip logs its reason
// ONCE per reason change (policy runs every ~15s — no spam), and a real recompute re-arms it.

const assert = require('assert');
const Module = require('module');

// device.js requires 'homey'; stub it so the prototype loads under plain node.
const origLoad = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'homey') return { Device: class {}, App: class {}, Driver: class {} };
  return origLoad.call(this, req, ...rest);
};
const Device = require('../drivers/battery-policy/device.js');
Module._load = origLoad;
const proto = (Device.prototype && Device.prototype._logOptimizerSkip) ? Device.prototype : Object.getPrototypeOf(new Device());

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); passed++; } catch (e) { console.error(`  ✗ ${name}: ${e.message}`); failed++; }
}
const mk = () => { const lines = []; const d = Object.create(proto); d.log = (m) => lines.push(m); return { d, lines }; };

test('logs the reason once, not on every call', () => {
  const { d, lines } = mk();
  for (let i = 0; i < 5; i++) d._logOptimizerSkip('no prices from now on', '15min=0');
  assert.strictEqual(lines.length, 1);
  assert.ok(/no prices from now on/.test(lines[0]) && /15min=0/.test(lines[0]), lines[0]);
});

test('a different reason logs again', () => {
  const { d, lines } = mk();
  d._logOptimizerSkip('no prices from now on');
  d._logOptimizerSkip('no battery capacity', 'capacityKwh=0');
  assert.strictEqual(lines.length, 2);
});

test('after a recompute re-arms (_optSkipReason=null) the same reason logs again', () => {
  const { d, lines } = mk();
  d._logOptimizerSkip('no prices from now on');
  d._optSkipReason = null;
  d._logOptimizerSkip('no prices from now on');
  assert.strictEqual(lines.length, 2);
});

test('_recomputeOptimizer with no prices returns and logs the skip', async () => {
  const { d, lines } = mk();
  await d._recomputeOptimizer({ settings: {}, tariff: { allPrices15min: [], allPrices: [] } });
  await d._recomputeOptimizer({ settings: {}, tariff: { allPrices15min: [], allPrices: [] } });
  assert.strictEqual(lines.filter(l => /Optimizer skipped: no prices/.test(l)).length, 1, lines.join('|'));
});

test('_recomputeOptimizer with no capacity returns and logs the skip', async () => {
  const { d, lines } = mk();
  const now = Date.now();
  const p = [0, 1].map(i => ({ timestamp: new Date(now + (i + 1) * 900000).toISOString(), price: 0.2 }));
  await d._recomputeOptimizer({ settings: {}, tariff: { allPrices15min: p }, battery: { stateOfCharge: 50, totalCapacityKwh: 0 } });
  assert.ok(lines.some(l => /Optimizer skipped: no battery capacity/.test(l)), lines.join('|'));
});

// let the async tests settle before the summary
setImmediate(() => {
  console.log(`\n${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
});
