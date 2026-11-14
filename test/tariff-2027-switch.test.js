'use strict';

// Saldering ends 1-1-2027 00:00 Amsterdam. tariff_model is stored as 'saldering' on every
// existing device and never changed by itself; the policy run must switch it over, push it
// into the engines that read it, and refresh the supplier surcharges (energy tax per year).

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
  // A: before the boundary nothing changes, surcharges still refreshed
  {
    const d = stub('saldering');
    await run(d, '2026-12-31T22:59:59Z');
    assert.strictEqual(d.calls.setSettings.length, 0);
    assert.strictEqual(d.calls.policy.length, 0);
    assert.strictEqual(d.calls.refreshPricing, 1);
    console.log('Test A (before 1-1-2027: unchanged): PASSED');
  }
  // B: at the boundary saldering → asymmetric_2027, persisted and pushed to both engines
  {
    const d = stub('saldering');
    await run(d, '2026-12-31T23:00:00Z');
    assert.deepStrictEqual(d.calls.setSettings, [{ tariff_model: 'asymmetric_2027' }]);
    assert.deepStrictEqual(d.calls.policy, [{ tariff_model: 'asymmetric_2027' }]);
    assert.deepStrictEqual(d.calls.opt, [{ tariff_model: 'asymmetric_2027' }]);
    assert.ok(d.calls.logs.some((l) => l.includes('[TARIFF]')));
    // second run: already switched, no repeat
    await run(d, '2027-01-01T00:15:00Z');
    assert.strictEqual(d.calls.setSettings.length, 1);
    console.log('Test B (switch at boundary, once): PASSED');
  }
  // C: already asymmetric → untouched
  {
    const d = stub('asymmetric_2027');
    await run(d, '2027-02-01T12:00:00Z');
    assert.strictEqual(d.calls.setSettings.length, 0);
    console.log('Test C (already asymmetric): PASSED');
  }
  // D: setSettings failure must not throw out of the policy run
  {
    const d = stub('saldering');
    d.setSettings = async () => { throw new Error('boom'); };
    await run(d, '2027-01-02T12:00:00Z');
    assert.ok(d.calls.logs.some((l) => l.includes('boom')));
    console.log('Test D (failure logged, not thrown): PASSED');
  }
  console.log('tariff-2027-switch: all tests PASSED');
})().catch((e) => { console.error(e); process.exit(1); });
