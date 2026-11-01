'use strict';

// Community bug 2026-11-01: flow card "Afwezigheidsmodus aan" left the battery on
// HW "Slim laden" (predictive). set_away_mode called _applyRecommendation without force,
// so the predictive guard skipped the mode change while the card logged success.
// The card is an explicit user action → it must override predictive.

const assert = require('assert');
const Module = require('module');
const _origLoad = Module._load;
Module._load = function (req, ...a) {
  if (req === 'homey') return { Device: class {}, Driver: class {}, App: class {}, FlowCardTrigger: class {} };
  return _origLoad.call(this, req, ...a);
};
const BatteryPolicyDevice = require('../drivers/battery-policy/device.js');
const BatteryPolicyDriver = require('../drivers/battery-policy/driver.js');
Module._load = _origLoad;

let passed = 0, failed = 0;
function test(name, fn) {
  Promise.resolve()
    .then(fn)
    .then(() => { console.log(`  ✓ ${name}`); passed++; })
    .catch((e) => { console.error(`  ✗ ${name}: ${e.message}`); failed++; });
}

function makeDev(hwMode) {
  const dev = {
    _modeCalls: [],
    p1Device: {
      getCapabilityValue: () => hwMode,
      setBatteryGroupMode: (m) => { dev._modeCalls.push(m); hwMode = m; return true; },
    },
    learningEngine: { pause: async () => {}, resume: async () => {} },
    _store: {},
    getStoreValue: (k) => dev._store[k] ?? null,
    setStoreValue: async (k, v) => { dev._store[k] = v; },
    _runPolicyCheck: async () => {},
    setCapabilityValue: async () => {},
    getSetting: () => 55,
    log: () => {},
    error: () => {},
    _triggerModeApplied: async () => {},
  };
  dev._applyRecommendation = BatteryPolicyDevice.prototype._applyRecommendation;
  return dev;
}

// Capture the run listener the driver registers for set_away_mode.
function getListener(id) {
  const listeners = {};
  const card = (id) => ({ registerRunListener: (fn) => { listeners[id] = fn; return card; } });
  const drv = Object.create(BatteryPolicyDriver.prototype);
  drv.log = () => {};
  drv.homey = { flow: {
    getDeviceTriggerCard: card, getActionCard: card, getConditionCard: card,
  } };
  drv._registerFlowCards();
  return listeners[id];
}
const getAwayListener = () => getListener('set_away_mode');
const getHomeListener = () => getListener('set_home_mode');

test('away mode while HW is predictive (Slim laden) → mode actually set', async () => {
  const dev = makeDev('predictive');
  await getAwayListener()({ device: dev, battery_mode: 'zero' });
  assert.deepStrictEqual(dev._modeCalls, ['zero'], `expected zero applied, got [${dev._modeCalls}]`);
});

test('away mode while HW already zero → no redundant change', async () => {
  const dev = makeDev('zero');
  await getAwayListener()({ device: dev, battery_mode: 'zero' });
  assert.deepStrictEqual(dev._modeCalls, []);
});

// Community 2026-11-01 (post 1093): home card left the battery on standby; user had to
// re-select Slim laden by hand. Home must restore predictive if it was predictive before away.
test('away (HW predictive) then home → predictive restored', async () => {
  const dev = makeDev('predictive');
  await getAwayListener()({ device: dev, battery_mode: 'zero' });
  await getHomeListener()({ device: dev });
  assert.deepStrictEqual(dev._modeCalls, ['zero', 'predictive']);
});

test('away (HW zero) then home → nothing restored', async () => {
  const dev = makeDev('zero');
  await getAwayListener()({ device: dev, battery_mode: 'standby' });
  await getHomeListener()({ device: dev });
  assert.deepStrictEqual(dev._modeCalls, ['standby']);
});

test('away twice then home → still restores predictive', async () => {
  const dev = makeDev('predictive');
  await getAwayListener()({ device: dev, battery_mode: 'zero' });
  await getAwayListener()({ device: dev, battery_mode: 'zero' });
  await getHomeListener()({ device: dev });
  assert.deepStrictEqual(dev._modeCalls, ['zero', 'predictive']);
});

test('home without prior away → no mode change', async () => {
  const dev = makeDev('standby');
  await getHomeListener()({ device: dev });
  assert.deepStrictEqual(dev._modeCalls, []);
});

test('home restores once only (flag cleared)', async () => {
  const dev = makeDev('predictive');
  await getAwayListener()({ device: dev, battery_mode: 'zero' });
  await getHomeListener()({ device: dev });
  dev.p1Device.setBatteryGroupMode('standby'); dev._modeCalls.length = 0;
  await getHomeListener()({ device: dev });
  assert.deepStrictEqual(dev._modeCalls, []);
});

setTimeout(() => {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}, 100);
