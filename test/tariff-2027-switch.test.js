'use strict';

// The policy run refreshes the supplier surcharges (energy tax per year) on every run. The
// saldering → asymmetric_2027 switch that used to live here is gone: since net metering ends
// 1-1-2027 the app has only the post-saldering model and no tariff_model setting to flip.

const assert = require('assert');
const Module = require('module');
const _origLoad = Module._load;
Module._load = function (req, ...a) {
  if (req === 'homey') return { Device: class {}, Driver: class {}, App: class {}, FlowCardTrigger: class {} };
  return _origLoad.call(this, req, ...a);
};
const BatteryPolicyDevice = require('../drivers/battery-policy/device.js');
Module._load = _origLoad;

function stub(tariffModel) {
  const calls = { setSettings: [], policy: [], opt: [], refreshPricing: 0, logs: [] };
  const settings = { tariff_model: tariffModel };
  return {
    calls,
    getSetting: (k) => settings[k],
    setSettings: async (s) => { calls.setSettings.push(s); Object.assign(settings, s); },
    policyEngine: { updateSettings: (s) => calls.policy.push(s) },
    optimizationEngine: { updateSettings: (s) => calls.opt.push(s) },
    tariffManager: { refreshPricing: () => { calls.refreshPricing++; } },
    log: (...m) => calls.logs.push(m.join(' ')),
    error: (...m) => calls.logs.push(m.join(' ')),
  };
}

const run = (dev, iso) => BatteryPolicyDevice.prototype._applyCalendarTransitions.call(dev, new Date(iso));

(async () => {
  // A: around the 1-1-2027 boundary only the surcharges are refreshed — no setting is written
  for (const iso of ['2026-12-31T22:59:59Z', '2026-12-31T23:00:00Z', '2027-02-01T12:00:00Z']) {
    const d = stub('saldering');
    await run(d, iso);
    assert.strictEqual(d.calls.setSettings.length, 0, iso);
    assert.strictEqual(d.calls.policy.length, 0, iso);
    assert.strictEqual(d.calls.opt.length, 0, iso);
    assert.strictEqual(d.calls.refreshPricing, 1, iso);
  }
  console.log('Test A (surcharges refreshed, no tariff switch): PASSED');
  console.log('tariff-2027-switch: all tests PASSED');
})().catch((e) => { console.error(e); process.exit(1); });
