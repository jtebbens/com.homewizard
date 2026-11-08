'use strict';

/**
 * `_satSlotIsFresh` contract. The dailyBias satellite exemption this file used to pin
 * (`pv_sat_slots_skip_dailybias`) was removed; the freshness predicate is still used by the
 * satellite full-override path (device.js) and the [PV daily bias][SAT] shadow line.
 */

const assert = require('assert');
const Module = require('module');

// Stub 'homey' + heavy device-deps so battery-policy/device.js loads outside Homey.
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'homey') return { Device: class {}, App: class {} };
  if (id === 'node-fetch') return () => {};
  if (id.endsWith('/Ws') || id.endsWith('/wsDebug') || id.endsWith('/Api')) return {};
  return origRequire.apply(this, arguments);
};
const BatteryPolicyDevice = require('../drivers/battery-policy/device.js');
Module.prototype.require = origRequire;

const NOW = Date.parse('2026-08-17T08:15:00.000Z');

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`  ok - ${name}`); };

console.log('_satSlotIsFresh');

check('_satSlotIsFresh rejects junk without throwing', () => {
  assert.strictEqual(BatteryPolicyDevice._satSlotIsFresh(null, NOW), false);
  assert.strictEqual(BatteryPolicyDevice._satSlotIsFresh({}, NOW), false);
  assert.strictEqual(BatteryPolicyDevice._satSlotIsFresh({ satPanelW: 100 }, NOW), false);
});

console.log(`\n${passed} passed`);
