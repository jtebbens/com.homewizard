'use strict';

// Regression 2026-11-11: battery_cycle_history booked each discharged kWh at the average cost of
// ONE charged kWh. With a round-trip efficiency of 73% it takes ~1.37 kWh of charge to get 1 kWh
// back, so every cycle dropped ~27% of its charge cost: the pool kept the lost energy (0.93 kWh on
// average at 85 live empty-battery resets) and the SoC<=3% reset wiped it without booking it.
// Ledger said €0.258/day over 75 days; with the loss booked it is ~€0.176/day.
//
// Fix: cost per discharged kWh = avgCost / efficiency — the same rule breakEven already uses.

const assert = require('assert');
const Module = require('module');
const _origLoad = Module._load;
Module._load = function (req, ...a) {
  if (req === 'homey') return { Device: class {}, Driver: class {}, App: class {}, FlowCardTrigger: class {} };
  return _origLoad.call(this, req, ...a);
};
const BatteryPolicyDevice = require('../drivers/battery-policy/device.js');
Module._load = _origLoad;

function makeDevice(rte) {
  const settings = {};
  const store = {};
  const dev = Object.create(BatteryPolicyDevice.prototype);
  Object.assign(dev, {
    homey: { settings: { get: k => settings[k], set: (k, v) => { settings[k] = v; } } },
    getSetting: () => null,
    getStoreValue: async k => store[k],
    setStoreValue: async (k, v) => { store[k] = v; },
    log: () => {},
    efficiencyEstimator: { getEfficiency: () => rte },
    tariffManager: { getCurrentTariff: () => ({ currentPrice: dev._price }) },
    _costEnergy: 0, _costAvg: 0, _cycleRevenue: 0, _cycleCost: 0, _cycleKwhDischarged: 0,
  });
  return { dev, settings };
}

// One poll = 15 s; at 800 W that is 1/300 kWh.
async function run(dev, powerW, kwh, price) {
  dev._price = price;
  const polls = Math.round(kwh / ((Math.abs(powerW) / 1000) * (15 / 3600)));
  for (let i = 0; i < polls; i++) {
    await dev._updateBatteryCostModel({ batteryPower: powerW, gridPower: 0, pvState: false, soc: 50 });
  }
}

(async () => {
  // Charge 1 kWh at €0.40, get 0.73 kWh back at €0.60, then start charging again to close the cycle.
  const { dev, settings } = makeDevice(0.73);
  await run(dev, 800, 1.0, 0.40);
  await run(dev, -800, 0.73, 0.60);
  await run(dev, 800, 1 / 300, 0.40);

  const hist = settings.battery_cycle_history;
  assert.ok(Array.isArray(hist) && hist.length === 1, `one cycle recorded, got ${JSON.stringify(hist)}`);
  const c = hist[0];
  // revenue 0.73 × 0.60 = 0.438; cost of the 1 kWh it took = 0.40 → profit 0.038 (old code: 0.146)
  assert.ok(Math.abs(c.profitEur - 0.038) < 0.003, `profit must include RTE loss: expected ≈0.038, got ${c.profitEur}`);

  console.log('cycle-ledger-rte: ok');
})().catch(e => { console.error(e.message); process.exit(1); });
