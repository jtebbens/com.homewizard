'use strict';

// Regression (crash log v3.19.9, 2026-11-15): a flow re-firing "EV stopped" every ~2s ran a full
// policy/DP each time (memory-limit crash loop), and a flow firing before onInit finished hit
// `this.weatherForecaster` undefined. Repeated Stop must be a no-op; policy check must not run
// before init.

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
  d.enforceCalls = 0;
  d._enforceEvGate = async () => { d.enforceCalls++; };
  return d;
}

(async () => {
  // 1. repeated Stop: only the first runs the gate enforcement
  let d = makeDevice();
  await d._setEvCharging(true);
  await d._setEvCharging(false);
  const after1 = d.enforceCalls;
  for (let i = 0; i < 5; i++) await d._setEvCharging(false);
  assert.strictEqual(d.enforceCalls, after1, 'repeated Stop must not re-run policy');

  // 2. first Stop without prior Start still runs once
  d = makeDevice();
  await d._setEvCharging(false);
  assert.strictEqual(d.enforceCalls, 1, 'first Stop must enforce');
  await d._setEvCharging(false);
  assert.strictEqual(d.enforceCalls, 1, 'second Stop ignored');

  // 3. Start after Stop re-arms Stop handling
  d = makeDevice();
  await d._setEvCharging(false);
  await d._setEvCharging(true); // within debounce → ignored; use real clock jump
  const realNow = Date.now;
  Date.now = () => realNow() + 120_000;
  await d._setEvCharging(true);
  const c = d.enforceCalls;
  await d._setEvCharging(false);
  Date.now = realNow;
  assert.strictEqual(d.enforceCalls, c + 1, 'Stop after real Start must enforce');

  // 4. policy check before init: returns without throwing
  d = makeDevice();
  d.weatherForecaster = undefined;
  d._gatherInputs = () => { throw new Error('must not be reached'); };
  await d._runPolicyCheck();
  assert.ok(!d._policyCheckRunning, 'no lock left behind');

  console.log('ev-stop-dedupe-init-guard: OK');
})().catch(e => { console.error(e); process.exit(1); });
