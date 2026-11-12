'use strict';

// Regression test: measure_gas (current gas use) must fall back to 0 when the
// gas meter reports a new timestamp with no consumption. Bug: the driver only
// wrote measure_gas when delta >= 0.01, so the last non-zero value stayed forever.

const assert = require('assert');
const Module = require('module');

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'homey') return { Device: class {}, App: class {} };
  return origRequire.apply(this, arguments);
};

const EnergyDevice = require('../drivers/energy/device.js');

function makeStub(store) {
  const writes = [];
  const stub = {
    _lastSamples: {},
    _hasChanged: EnergyDevice.prototype._hasChanged,
    getStoreValue: async (k) => (k in store ? store[k] : null),
    setStoreValue: async (k, v) => { store[k] = v; },
    setCapabilityValue: async (cap, v) => { writes.push([cap, v]); },
    hasCapability: () => true,
    getCapabilityValue: () => null,
    log() {}, error() {}, _debugLog() {},
  };
  return { stub, writes };
}

async function run(store, data) {
  const { stub, writes } = makeStub(store);
  const tasks = [];
  const nowLocal = new Date(2026, 10, 12, 12, 0, 0); // minute % 5 === 0
  await EnergyDevice.prototype._processGasDelta.call(stub, data, tasks, { show_gas: true }, nowLocal);
  await Promise.allSettled(tasks);
  return writes.filter(([c]) => c === 'measure_gas');
}

(async () => {
  // new timestamp, meter unchanged -> must write 0
  let w = await run(
    { gasmeter_previous_reading: 506.675, gasmeter_previous_reading_timestamp: 1 },
    { _gasValue: 506.675, _gasTimestamp: 2 }
  );
  assert.deepStrictEqual(w, [['measure_gas', 0]], 'no consumption must reset measure_gas to 0');

  // new timestamp, consumption -> unchanged behaviour
  w = await run(
    { gasmeter_previous_reading: 506.640, gasmeter_previous_reading_timestamp: 1 },
    { _gasValue: 506.675, _gasTimestamp: 2 }
  );
  assert.strictEqual(w.length, 1);
  assert.ok(Math.abs(w[0][1] - 0.035) < 1e-9, 'consumption delta written as before');

  // same timestamp -> nothing written
  w = await run(
    { gasmeter_previous_reading: 506.675, gasmeter_previous_reading_timestamp: 2 },
    { _gasValue: 506.675, _gasTimestamp: 2 }
  );
  assert.strictEqual(w.length, 0, 'same timestamp writes nothing');

  console.log('energy-gas-measure-reset: ok');
})().catch((e) => { console.error(e); process.exit(1); });
