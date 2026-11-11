'use strict';

// Regression test: measure_power.average_power_15m_w refreshed only every 30s.
// Bug: be71ab93 moved it into the "realtime" block of applyMeasurementCapabilities,
// but that function is only called from _measurementFullRefresh (30s gate).
// The per-frame path is _measurementPower, which must write it on every frame.

const assert = require('assert');
const Module = require('module');

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'homey') return { Device: class {}, App: class {} };
  if (id.endsWith('/fetchWithTimeout') || id.endsWith('/Api') || id.endsWith('/Ws')
    || id.endsWith('/wsDebug') || id.endsWith('/baseloadMonitor')) return {};
  return origRequire.apply(this, arguments);
};

const Device = require('../drivers/energy_v2/device.js');

async function run() {
  const written = {};
  const fake = {
    getCapabilityValue: () => null,
    hasCapability: () => true,
    setCapabilityValue: async (cap, v) => { written[cap] = v; },
    log() {}, error() {},
    _onNewPowerValue() {},
  };
  const tasks = [];
  Device.prototype._measurementPower.call(fake, {
    power_w: 100, power_l1_w: 100, power_l2_w: 0, power_l3_w: 0,
    average_power_15m_w: 432,
  }, tasks);
  await Promise.all(tasks);
  assert.strictEqual(written['measure_power.average_power_15m_w'], 432,
    'average_power_15m_w must be written by the per-frame path, not the 30s full refresh');
  console.log('✓ average_power_15m_w written on every frame (_measurementPower)');
}

run().catch((e) => { console.error(e); process.exit(1); });
