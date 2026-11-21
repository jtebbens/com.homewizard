'use strict';

// Regression: setBatteryGroupMode throttled a change made <5 s after the last one but
// returned `true`. _applyRecommendation then took it as applied: it set _lastCommandedMode
// and fired the mode-applied trigger while the battery stayed in the old mode, and the next
// run logged a false [EXT-CTRL]. A throttled (not sent) command must report `false`.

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
const BatteryPolicyDevice = require('../drivers/battery-policy/device.js');

async function run() {
  // 1) The P1 device: a throttled call sends nothing and must not report success.
  const cache = {};
  let sent = 0;
  const p1 = {
    _lastBatteryModeChange: Date.now(),
    _batteryModeChangeCooldown: 5000,
    _cacheSet: (k, v) => { cache[k] = v; },
    wsManager: { isConnected: () => true, setBatteryMode: () => { sent++; } },
    log() {}, error() {},
  };
  const result = await Device.prototype.setBatteryGroupMode.call(p1, 'to_full');
  assert.strictEqual(sent, 0, 'throttled call must not send');
  assert.strictEqual(result, false, 'throttled call must return false, not success');
  assert.strictEqual(cache.last_commanded_mode, undefined, 'throttled call must not record a commanded mode');

  // 2) The policy side: on false it keeps its state and fires no mode-applied trigger.
  let triggered = 0;
  const dev = {
    _lastCommandedMode: 'standby',
    p1Device: {
      getCapabilityValue: () => 'standby',
      setBatteryGroupMode: async () => false,
    },
    getSetting: () => 55,
    getStoreValue: () => null,
    log() {}, error() {},
    _triggerModeApplied: async () => { triggered++; },
  };
  const applied = await BatteryPolicyDevice.prototype._applyRecommendation.call(dev, 'to_full', 100);
  assert.strictEqual(applied, false, 'policy must report not applied when the P1 did not send');
  assert.strictEqual(dev._lastCommandedMode, 'standby', '_lastCommandedMode must stay on what was really sent');
  assert.strictEqual(triggered, 0, 'mode-applied trigger must not fire');

  console.log('✓ throttled battery mode change reports false; policy state and trigger untouched');
}

run().catch((e) => { console.error(e); process.exit(1); });
