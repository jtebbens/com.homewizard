'use strict';

// Flowkaart `net_frequency_out_of_range` stond sinds v3.7.0 gedefinieerd maar
// werd nergens gevuurd. checkFrequencyOutOfRange() beslist: vuur 1x bij de
// overgang naar buiten 49.8-50.2 Hz, her-arm pas binnen 49.85-50.15 Hz.

const assert = require('assert');
const Module = require('module');

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'homey') return { Device: class {}, App: class {} };
  if (id === 'node-fetch') return () => {};
  if (id.endsWith('/Ws') || id.endsWith('/wsDebug') || id.endsWith('/Api')) return {};
  return origRequire.apply(this, arguments);
};

const Device = require('../drivers/plugin_battery/device.js');
const flows = require('../drivers/plugin_battery/driver.flow.compose.json');
const { checkFrequencyOutOfRange: chk } = Device;

assert.strictEqual(typeof chk, 'function', 'checkFrequencyOutOfRange niet geexporteerd');
assert(flows.triggers.some(t => t.id === 'net_frequency_out_of_range'), 'trigger-kaart ontbreekt');

// 1. normaal bereik: geen vuur, niet actief
assert.deepStrictEqual(chk(false, 50.0), { out: false, fire: false });
assert.deepStrictEqual(chk(false, 49.81), { out: false, fire: false });
assert.deepStrictEqual(chk(false, 50.19), { out: false, fire: false });

// 2. overgang naar buiten: vuurt precies 1x
assert.deepStrictEqual(chk(false, 49.79), { out: true, fire: true });
assert.deepStrictEqual(chk(false, 50.21), { out: true, fire: true });
assert.deepStrictEqual(chk(true, 49.7), { out: true, fire: false }, 'blijft buiten: niet opnieuw vuren');

// 3. hysterese: pas terug op 'in bereik' binnen 49.85-50.15
assert.deepStrictEqual(chk(true, 49.82), { out: true, fire: false });
assert.deepStrictEqual(chk(true, 50.18), { out: true, fire: false });
assert.deepStrictEqual(chk(true, 50.14), { out: false, fire: false });
assert.deepStrictEqual(chk(true, 49.86), { out: false, fire: false });

// 4. na her-arm vuurt een nieuwe excursie weer
assert.deepStrictEqual(chk(false, 50.3), { out: true, fire: true });

// 5. geen bruikbare meting (null/0/NaN, accu idle/offline): status ongewijzigd, nooit vuren
for (const bad of [null, undefined, 0, NaN, -1]) {
  assert.deepStrictEqual(chk(false, bad), { out: false, fire: false }, `bad=${bad}`);
  assert.deepStrictEqual(chk(true, bad), { out: true, fire: false }, `bad=${bad} (actief)`);
}

console.log('plugin-battery-frequency-trigger: OK');
