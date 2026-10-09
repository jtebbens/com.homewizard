'use strict';

// Nieuwe flowkaart `battery_full_soon` ("accu is over X minuten vol"):
// spiegelbeeld van battery_low_runtime op time_to_full. Vuurt bij het KRUISEN
// van de drempel (zelfde helper), niet continu.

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

const root = path.join(__dirname, '..');
const Device = require('../drivers/plugin_battery/device.js');
const flows = require('../drivers/plugin_battery/driver.flow.compose.json');
const { shouldFireLowRuntime: crossing } = Device;

// 1. kaart bestaat met een numeriek minutes-argument en NL/EN titels
const card = flows.triggers.find(t => t.id === 'battery_full_soon');
assert(card, 'battery_full_soon ontbreekt in driver.flow.compose.json');
const arg = card.args.find(a => a.name === 'minutes');
assert(arg && arg.type === 'number', 'minutes-arg (number) ontbreekt');
assert(card.title.en && card.title.nl, 'en+nl title nodig');
assert(/\[\[minutes\]\]/.test(card.titleFormatted.en) && /\[\[minutes\]\]/.test(card.titleFormatted.nl),
  'titleFormatted mist [[minutes]]');

// 2. kruisingsgedrag voor time_to_full (hergebruikte helper)
assert.strictEqual(crossing(30, 45, 28), true, 'over 30 min vol: kruising 45 -> 28');
assert.strictEqual(crossing(30, 29, 20), false, 'blijft onder drempel: niet opnieuw');
assert.strictEqual(crossing(30, null, 20), true, 'laden begint al onder drempel');
assert.strictEqual(crossing(30, 45, 0), false, 'ttf=0 = niet aan het laden');

// 3. device.js vuurt de kaart + heeft een run-listener voor de drempel
const src = fs.readFileSync(path.join(root, 'drivers/plugin_battery/device.js'), 'utf8');
assert(/getDeviceTriggerCard\(\s*'battery_full_soon'\s*\)\s*\.registerRunListener/.test(src), 'run-listener ontbreekt');
assert(/getDeviceTriggerCard\(\s*'battery_full_soon'\s*\)\s*\.trigger\(/.test(src), 'kaart wordt niet gevuurd');

// 4. app.json (gegenereerd) loopt gelijk met de compose
const app = require('../app.json');
const appCard = app.flow.triggers.find(t => t.id === 'battery_full_soon');
assert(appCard, 'battery_full_soon ontbreekt in app.json');

console.log('plugin-battery-full-soon-trigger: OK');
