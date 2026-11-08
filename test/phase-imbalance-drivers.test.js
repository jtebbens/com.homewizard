'use strict';

// Simulation: feed fake P1 payloads through the REAL driver code paths and check
// that `phase_imbalance` is added+set on 3-phase data and never on 1-phase data.
// apiv1: _processPhases2And3 (gated on _phases===3). v2: _measurementVoltageCurrent.

const assert = require('assert');
const Module = require('module');

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'homey') return { Device: class {}, App: class {} };
  if (id.endsWith('/fetchWithTimeout') || id.endsWith('/Api') || id.endsWith('/Ws')
    || id.endsWith('/wsDebug') || id.endsWith('/baseloadMonitor')) return {};
  return origRequire.apply(this, arguments);
};

const V1 = require('../drivers/energy/device.js');
const V2 = require('../drivers/energy_v2/device.js');

// Fake Homey device: tracks capabilities + values like the real SDK would.
function fakeDevice(proto, extra) {
  const d = Object.create(proto);
  const caps = new Set();
  const vals = {};
  Object.assign(d, {
    _caps: caps, _vals: vals, _lastSamples: {},
    log() {}, error() {},
    hasCapability: c => caps.has(c),
    addCapability: async c => { caps.add(c); },
    removeCapability: async c => { caps.delete(c); },
    getCapabilityValue: c => (c in vals ? vals[c] : null),
    setCapabilityValue: async (c, v) => { vals[c] = v; },
    _handlePhaseOverload() {},
    homey: { flow: { getDeviceTriggerCard: () => ({ trigger: async () => {} }) } },
  }, extra);
  return d;
}

async function runV1(phases, data) {
  const d = fakeDevice(V1.prototype, { _phases: phases });
  const tasks = [];
  d._processPhases2And3(data, tasks, { phase_capacity: 25 }, 'en');
  await Promise.all(tasks);
  return d;
}

async function runV2(m) {
  const d = fakeDevice(V2.prototype, {});
  const tasks = [];
  d._measurementVoltageCurrent(m, tasks, Date.now());
  await Promise.all(tasks);
  return d;
}

(async () => {
  // apiv1, 3-phase: 14/2/6 A -> 12 A
  let d = await runV1(3, { active_current_l1_a: 14, active_current_l2_a: 2, active_current_l3_a: 6 });
  assert.ok(d.hasCapability('phase_imbalance'), 'v1 3-phase: capability added');
  assert.strictEqual(d._vals.phase_imbalance, 12);

  // apiv1, 1-phase: only L1 -> never added
  d = await runV1(1, { active_current_l1_a: 5 });
  assert.ok(!d.hasCapability('phase_imbalance'), 'v1 1-phase: no capability');

  // apiv1, _phases===3 but L2/L3 missing -> not added, not set
  d = await runV1(3, { active_current_l1_a: 5 });
  assert.ok(!d.hasCapability('phase_imbalance'), 'v1 3-phase with L2/L3 missing: no capability');

  // apiv1, unchanged value -> dedup, no second write
  d = await runV1(3, { active_current_l1_a: 3, active_current_l2_a: 3, active_current_l3_a: 3 });
  assert.strictEqual(d._vals.phase_imbalance, 0, 'balanced 3-phase = 0 A, still set');

  // v2, 3-phase
  d = await runV2({ current_l1_a: 1.5, current_l2_a: -4.5, current_l3_a: 0.5 });
  assert.ok(d.hasCapability('phase_imbalance'), 'v2 3-phase: capability added');
  assert.strictEqual(d._vals.phase_imbalance, 4); // |-4.5| - |0.5|

  // v2, 1-phase (current_a / current_l1_a only)
  d = await runV2({ current_a: 5, current_l1_a: 5 });
  assert.ok(!d.hasCapability('phase_imbalance'), 'v2 1-phase: no capability');

  // v2, partial L2 only
  d = await runV2({ current_l1_a: 5, current_l2_a: 4 });
  assert.ok(!d.hasCapability('phase_imbalance'), 'v2 partial phases: no capability');

  console.log('✓ phase_imbalance driver wiring (apiv1 + v2, 3-phase vs 1-phase)');
})().catch(e => { console.error(e); process.exit(1); });
