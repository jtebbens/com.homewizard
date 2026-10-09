'use strict';

// Flowkaarten `battery_low_runtime` en `battery_full` stonden gedefinieerd
// maar werden nergens gevuurd. Twee pure helpers beslissen wanneer ze vuren;
// de laatste asserts bewaken dat device.js de kaarten ook echt aanroept.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'homey') return { Device: class {}, App: class {} };
  if (id === 'node-fetch') return () => {};
  if (id.endsWith('/Ws') || id.endsWith('/wsDebug') || id.endsWith('/Api')) return {};
  return origRequire.apply(this, arguments);
};

const Device = require('../drivers/plugin_battery/device.js');
const { shouldFireLowRuntime: low, checkBatteryFull: full } = Device;

assert.strictEqual(typeof low, 'function', 'shouldFireLowRuntime niet geexporteerd');
assert.strictEqual(typeof full, 'function', 'checkBatteryFull niet geexporteerd');

// --- low runtime: vuurt bij het KRUISEN van de drempel, niet continu ---
assert.strictEqual(low(30, 45, 28), true, 'kruising 45 -> 28 bij drempel 30');
assert.strictEqual(low(30, 30, 29), false, 'previous == drempel is al onder: geen nieuwe kruising');
assert.strictEqual(low(30, 29, 25), false, 'blijft onder drempel: niet opnieuw vuren');
assert.strictEqual(low(30, 60, 40), false, 'nog boven drempel');
assert.strictEqual(low(30, 31, 30), true, 'precies op drempel telt als onder (<=)');
assert.strictEqual(low(30, null, 20), true, 'ontlading begint al onder drempel: vuurt 1x');
assert.strictEqual(low(30, null, 50), false, 'ontlading begint boven drempel');
// per flow een eigen drempel
assert.strictEqual(low(60, 70, 55), true);
assert.strictEqual(low(10, 70, 55), false);
// ongeldige invoer
for (const bad of [undefined, null, NaN, '', 'x']) {
  assert.strictEqual(low(bad, 45, 20), false, `drempel=${bad}`);
}
assert.strictEqual(low(30, 45, NaN), false);
assert.strictEqual(low(30, 45, 0), false, 'tte=0 = niet aan het ontladen, geen alarm');

// --- battery_full: 1x bij overgang naar 100% ---
assert.strictEqual(full(99, 100), true);
assert.strictEqual(full(95, 100), true);
assert.strictEqual(full(100, 100), false, 'blijft vol');
assert.strictEqual(full(100, 98), false);
assert.strictEqual(full(null, 100), false, 'geen vorige waarde (herstart): niet vuren');
assert.strictEqual(full(undefined, 100), false);
assert.strictEqual(full(99, null), false);
assert.strictEqual(full(99, NaN), false);
assert.strictEqual(full(80, 99), false);
// na weer-ontladen en opnieuw vol: nieuwe overgang
assert.strictEqual(full(99, 100), true);

// --- kaarten worden ook echt aangeroepen (anti-fantoomkaart) ---
const src = fs.readFileSync(path.join(__dirname, '../drivers/plugin_battery/device.js'), 'utf8');
for (const id of ['battery_low_runtime', 'battery_full']) {
  assert(new RegExp(`getDeviceTriggerCard\\(\\s*'${id}'\\s*\\)`).test(src), `device.js haalt kaart ${id} niet op`);
}
assert(/getDeviceTriggerCard\(\s*'battery_low_runtime'\s*\)\s*\.registerRunListener/.test(src),
  'battery_low_runtime mist een run-listener: de drempel-arg wordt anders genegeerd');
assert(/getDeviceTriggerCard\(\s*'battery_full'\s*\)\s*\.trigger\(/.test(src), 'battery_full wordt niet gevuurd');

console.log('plugin-battery-runtime-full-triggers: OK');
