'use strict';

// Regression 2026-10-13: the DP planned "overmorgen" (day+2, estimated prices) with
// pvW=0 on every slot. _processForecast capped hourlyForecast at 36 hours, and
// optimization-engine _getPvForSlot holds the last entry flat past the end of the array —
// that last entry is a night hour, so all of day+2 got 0 W. Live schedule 13-10: day+2
// 96/96 slots with socProjected, 0/96 with pvW>0.
//
// _processForecast must now emit hourly slots through the end of the Amsterdam day+2,
// and the two consumers that average/count the WHOLE list must keep their old 36h window.

const assert = require('assert');
const WeatherForecaster = require('../lib/weather-forecaster.js');

const homey = { log() {}, error() {} };
const wf = new WeatherForecaster(homey, null);

// Synthetic Open-Meteo hourly payload: past_days=1 + forecast_days=3 → 4 UTC days.
const now = new Date();
const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 86400000;
const time = [], swr = [], cloud = [];
for (let i = 0; i < 96; i++) {
  const t = new Date(dayStart + i * 3600000);
  time.push(t.toISOString().slice(0, 16));
  const h = t.getUTCHours();
  swr.push(h >= 7 && h <= 15 ? 400 : 0);
  cloud.push(i < 60 ? 20 : 95); // far-future hours overcast → would shift a whole-list average
}
const daily = { sunrise: [], sunset: [] };
for (let d = 0; d < 4; d++) {
  daily.sunrise.push(new Date(dayStart + d * 86400000 + 6 * 3600000).toISOString().slice(0, 16));
  daily.sunset.push(new Date(dayStart + d * 86400000 + 17 * 3600000).toISOString().slice(0, 16));
}
const fc = wf._processForecast({ hourly: { time, shortwave_radiation: swr, cloud_cover: cloud }, daily });

// --- 1. hourlyForecast reaches the end of the Amsterdam day+2 -----------------
const amsDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Amsterdam' });
const day2 = amsDay.format(new Date(now.getTime() + 2 * 86400000));
const day2Slots = fc.hourlyForecast.filter(h => amsDay.format(h.time) === day2);
assert.ok(day2Slots.length >= 22, `day+2 must be (nearly) fully covered, got ${day2Slots.length} hours`);
assert.ok(day2Slots.some(h => h.radiationWm2 > 0), 'day+2 daytime hours carry radiation');
assert.ok(fc.hourlyForecast.length <= 72, `hard cap 72 hours, got ${fc.hourlyForecast.length}`);

// --- 2. whole-list consumers keep their 36h window ----------------------------
const { windowForecast36h } = require('../lib/forecast-window.js');
const nowMs = now.getTime();
const w = windowForecast36h(fc.hourlyForecast, nowMs);
assert.ok(w.length > 0 && w.length <= 37, `window holds ≤36h of slots, got ${w.length}`);
assert.ok(w.every(h => h.time.getTime() <= nowMs + 36 * 3600000), 'no slot beyond now+36h');
assert.ok(fc.hourlyForecast.length > w.length, 'full list is longer than the window (day+2 present)');

// --- 3. widget data: chart gets day+2 with the estimate flag, widget keeps 48h -----
const Module = require('module');
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'homey') return { Device: class {}, App: class {} };
  if (id === 'node-fetch') return () => {};
  if (id.endsWith('/Ws') || id.endsWith('/wsDebug') || id.endsWith('/Api')) return {};
  return origRequire.apply(this, arguments);
};
const BatteryPolicyDevice = require('../drivers/battery-policy/device.js');
Module.prototype.require = origRequire;

const SLOT = 15 * 60 * 1000;
const start = Math.floor(nowMs / SLOT) * SLOT;
const schedule = [];
for (let i = 0; i < 260; i++) {
  const ts = start + i * SLOT;
  schedule.push({
    timestamp: new Date(ts).toISOString(), price: 0.25, hwMode: 'standby',
    socProjected: 50, pvW: 0, consumptionW: 300,
    priceEstimated: amsDay.format(new Date(ts)) === day2,
  });
}
let realtimeSlots = null, chartArg = null, timerFn = null;
const fake = {
  _liveState: { policy_optimizer_schedule: schedule, battery_policy_state: { batterySOC: 50 } },
  homey: {
    settings: { get: () => null },
    api: { realtime: (_e, c) => { realtimeSlots = c.slots; } },
    setTimeout: (fn) => { timerFn = fn; },
  },
  getSetting: () => null,
  _readModeHistory: () => [],
  log() {}, error() {},
  _updatePlanningChart: async (c) => { chartArg = c; },
};
BatteryPolicyDevice.prototype._saveWidgetData.call(fake);
timerFn();
assert.ok(realtimeSlots.length <= 192, `widget payload keeps ≤192 slots, got ${realtimeSlots.length}`);
const chartDay2 = chartArg.slots.filter(s => amsDay.format(new Date(s.ts)) === day2);
assert.ok(chartDay2.length > 0, 'chart payload contains day+2 slots');
assert.ok(chartDay2.every(s => s.est === true), 'day+2 slots carry est flag');
assert.ok(chartArg.slots.filter(s => amsDay.format(new Date(s.ts)) !== day2).every(s => !s.est),
  'slots with known prices carry no est flag');

// --- 4. chart title says the prices are estimated -----------------------------
const { buildPlanningChartConfig } = require('../lib/chart-renderer.js');
const titleOf = c => buildPlanningChartConfig(c).options.plugins.title.text;
assert.ok(titleOf({ ...chartArg, slots: chartDay2 }).includes('prijzen geschat'), 'day+2 title flags estimate');
const known = chartArg.slots.filter(s => !s.est && amsDay.format(new Date(s.ts)) === amsDay.format(now));
assert.ok(!titleOf({ ...chartArg, slots: known }).includes('prijzen geschat'), 'known prices: no estimate label');

console.log('weather-forecaster-day3: all assertions passed');
