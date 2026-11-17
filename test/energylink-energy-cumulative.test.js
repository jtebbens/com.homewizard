'use strict';

// Regression (forum, 2026-11): Energylink declared its *day* counters as the cumulative energy
// meters (import = meter_power.used = day usage, export = meter_power.s1 = day solar yield), so
// Homey Energy showed solar yield as grid export. The energy block must point at real P1 totals
// (T1+T2), and the device must fill them.

const assert = require('assert');
const Module = require('module');

const compose = require('../drivers/energylink/driver.compose.json');
const { cumulativeImportedCapability: imp, cumulativeExportedCapability: exp } = compose.energy;

// 1. energy block must not point at day counters / solar
assert.notStrictEqual(imp, 'meter_power.used', 'import must not be the day-usage counter');
assert.notStrictEqual(exp, 'meter_power.s1', 'export must not be the day solar-yield counter');
for (const c of [imp, exp]) {
  assert.ok(compose.capabilities.includes(c), `${c} must be a declared capability`);
  assert.ok(compose.capabilitiesOptions[c], `${c} needs capabilitiesOptions (title)`);
}

// 2. device fills them with T1+T2 (T2 consumed/produced may arrive negative on legacy firmware)
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'homey') return { Device: class {}, App: class {} };
  return origRequire.apply(this, arguments);
};
const homewizard = require('../includes/legacy/homewizard.js');
const Device = require('../drivers/energylink/device.js');
Module.prototype.require = origRequire;

(async () => {
  homewizard.getDeviceData = async () => ([
    { type: 'electricity', tariff: 1, consumed: 2390.67, produced: 1078.392 },
    { type: 'electricity', tariff: 2, consumed: -19407.5, produced: -2554.401 },
    { type: 'gas', consumed: 521.472 },
  ]);
  const d = Object.create(Device.prototype);
  const set = {};
  d.getSetting = () => 'id0';
  d.hasCapability = () => true;
  d.addCapability = async () => {};
  d.setAvailable = () => Promise.resolve();
  d.setCapabilityValue = (k, v) => { set[k] = v; return Promise.resolve(); };
  d.getStoreValue = () => null;
  d.setStoreValue = () => {};
  d.log = () => {}; d.error = () => {};
  d._flowTriggerMeterReturnT1 = { trigger() {} };
  d._flowTriggerMeterReturnT2 = { trigger() {} };
  await d.getReadings();

  assert.ok(Math.abs(set[imp] - (2390.67 + 19407.5)) < 1e-6, `import total = T1+T2, got ${set[imp]}`);
  assert.ok(Math.abs(set[exp] - (1078.392 + 2554.401)) < 1e-6, `export total = T1+T2, got ${set[exp]}`);
  console.log('energylink-energy-cumulative: OK');
})().catch((e) => { console.error(e); process.exit(1); });
