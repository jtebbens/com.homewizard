'use strict';

// Flowkaart `battery_group_state_changed` stond gedefinieerd maar werd nergens
// gevuurd. groupStateChanged() beslist: vuur alleen bij een echte wissel van
// een bekende vorige staat (niet bij eerste meting na (her)start).

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'homey') return { Device: class {}, App: class {} };
  if (id.endsWith('/fetchWithTimeout') || id.endsWith('/Api') || id.endsWith('/Ws')
    || id.endsWith('/wsDebug') || id.endsWith('/baseloadMonitor')) return {};
  return origRequire.apply(this, arguments);
};

const Device = require('../drivers/energy_v2/device.js');
const { groupStateChanged: chg } = Device;

assert.strictEqual(typeof chg, 'function', 'groupStateChanged niet geexporteerd');
assert.strictEqual(chg('idle', 'charging'), true);
assert.strictEqual(chg('charging', 'discharging'), true);
assert.strictEqual(chg('discharging', 'idle'), true);
assert.strictEqual(chg('idle', 'idle'), false, 'zelfde staat');
assert.strictEqual(chg(null, 'charging'), false, 'eerste meting: geen vorige');
assert.strictEqual(chg(undefined, 'idle'), false);
assert.strictEqual(chg('', 'idle'), false);

const src = fs.readFileSync(path.join(__dirname, '../drivers/energy_v2/device.js'), 'utf8');
assert(/getDeviceTriggerCard\(\s*'battery_group_state_changed'\s*\)\s*\.trigger\(/.test(src),
  'device.js vuurt battery_group_state_changed niet');

console.log('energy-v2-group-state-trigger: OK');
