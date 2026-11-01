'use strict';

// A "Started" EV event arriving right after "Stopped" (charger status flaps: Opladen →
// Gestopt → Opladen) must not re-open the 8h discharge gate. Real resumes after the
// debounce window still must.

const assert = require('assert');
const Module = require('module');

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'homey') return { Device: class {}, App: class {} };
  if (id === 'node-fetch') return () => {};
  if (id.endsWith('/Ws') || id.endsWith('/wsDebug') || id.endsWith('/Api')) return {};
  return origRequire.apply(this, arguments);
};
const BatteryPolicyDevice = require('../drivers/battery-policy/device.js');
Module.prototype.require = origRequire;

function makeDevice() {
  const d = Object.create(BatteryPolicyDevice.prototype);
  d._evChargingUntil = 0;
  d._evChargingTimer = null;
  d.log = () => {};
  d.error = () => {};
  d.homey = {
    settings: { set() {}, get() { return null; } },
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  d._enforceEvGate = async () => {};
  return d;
}

const realNow = Date.now;
let now = 1_000_000_000_000;
Date.now = () => now;

(async () => {
  // 1. start → stop → start 5s later: gate stays released
  let d = makeDevice();
  await d._setEvCharging(true);
  assert.strictEqual(d._isEvCharging(), true, 'start opens gate');
  await d._setEvCharging(false);
  assert.strictEqual(d._isEvCharging(), false, 'stop closes gate');
  now += 5_000;
  await d._setEvCharging(true);
  assert.strictEqual(d._isEvCharging(), false, 'flap start within debounce must be ignored');

  // 2. genuine resume after the window opens the gate again
  now += 120_000;
  await d._setEvCharging(true);
  assert.strictEqual(d._isEvCharging(), true, 'start after debounce window must open gate');

  // 3. start with no prior stop is never debounced
  d = makeDevice();
  await d._setEvCharging(true);
  assert.strictEqual(d._isEvCharging(), true, 'first start must open gate');

  Date.now = realNow;
  console.log('ev-start-debounce: OK');
})().catch(e => { Date.now = realNow; console.error(e); process.exit(1); });
