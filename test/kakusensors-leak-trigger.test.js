'use strict';

// Flowkaart `leak_changed` (Water lekkage) werkte sinds v3.2.1 (2023) nooit:
// filter `driver_id=kakusensor` matcht de driver `kakusensors` niet (dus geen
// enkel apparaat in de dropdown), de kaart werd nergens gevuurd, en het token
// "mm" bestaat niet (de sensor levert alleen yes/no). Gerepareerd: filter,
// token weg, vuurt bij overgang naar lekkage.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'homey') return { Device: class {}, App: class {} };
  if (id.endsWith('/homewizard.js')) return {};
  return origRequire.apply(this, arguments);
};

const root = path.join(__dirname, '..');
const Device = require('../drivers/kakusensors/device.js');
const card = require('../.homeycompose/flow/triggers/leak_changed.json');
const app = require('../app.json');

// 1. filter wijst naar een bestaande driver
const driverId = card.args[0].filter.replace('driver_id=', '');
assert(fs.existsSync(path.join(root, 'drivers', driverId)), `filter-driver "${driverId}" bestaat niet`);
assert(app.drivers.some(d => d.id === driverId), 'filter-driver niet in app.json');
const appCard = app.flow.triggers.find(t => t.id === 'leak_changed');
assert.strictEqual(appCard.args[0].filter, card.args[0].filter, 'app.json filter wijkt af van .homeycompose');

// 2. geen verzonnen "mm"-token
assert(!card.tokens || card.tokens.length === 0, 'leak_changed heeft nog een token');
assert(!appCard.tokens || appCard.tokens.length === 0, 'app.json leak_changed heeft nog een token');

// 3. beslisfunctie: vuur bij overgang naar lekkage
const { leakStarted: leak } = Device;
assert.strictEqual(typeof leak, 'function', 'leakStarted niet geexporteerd');
assert.strictEqual(leak(false, true), true);
assert.strictEqual(leak(null, true), true, 'eerste meting met lekkage: wel melden (veiligheid)');
assert.strictEqual(leak(true, true), false, 'blijft lekken: niet opnieuw');
assert.strictEqual(leak(true, false), false, 'lekkage voorbij: geen alarm');
assert.strictEqual(leak(false, false), false);

// 4. kaart wordt gevuurd + run-listener filtert op gekozen sensor
const src = fs.readFileSync(path.join(root, 'drivers/kakusensors/device.js'), 'utf8');
assert(/getTriggerCard\(\s*'leak_changed'\s*\)\s*\.trigger\(/.test(src), 'leak_changed wordt niet gevuurd');
assert(/getTriggerCard\(\s*'leak_changed'\s*\)\s*\.registerRunListener/.test(src), 'leak_changed mist run-listener');

console.log('kakusensors-leak-trigger: OK');
