'use strict';

// Regression 2026-11-08: the per-model GTI transposition in _mergeApiResponses took the sun
// position at the Open-Meteo timestamp itself. Open-Meteo radiation uses the "preceding hour"
// convention (T16:00 = mean over 15:00–16:00), so that is the END of the averaging period.
// In the afternoon the sun is lower at the end of the hour than on average, so the direct-beam
// part was under-counted; in the last hour before sunset (sun below the horizon at the end,
// above it mid-hour) the direct beam became 0 for the whole hour. Mornings were biased the
// other way. The sun position must be taken at the middle of the averaging hour.

const assert = require('assert');
const WeatherForecaster = require('../lib/weather-forecaster.js');

const wf = new WeatherForecaster({ log() {}, error() {} }, null);
const LAT = 52.02, LON = 5.043, TILT = 35, AZ = 0;
const MODELS = WeatherForecaster.ENSEMBLE_MODELS;

// 07-11-2026: sun at 16:00Z = -0.7°, at 15:30Z = +3.3°.
const times = ['2026-11-07T08:00', '2026-11-07T15:00', '2026-11-07T16:00'];
const DNI = 300, DHI = 0;
const ensHourly = { time: times };
for (const m of MODELS) {
  ensHourly[`shortwave_radiation_${m}`] = times.map(() => 100);
  ensHourly[`direct_normal_irradiance_${m}`] = times.map(() => DNI);
  ensHourly[`diffuse_radiation_${m}`] = times.map(() => DHI);
}
const standard = { hourly: { time: times, shortwave_radiation: [100, 100, 100], sunshine_duration: [0, 0, 0] } };

const out = wf._mergeApiResponses({ hourly: ensHourly }, standard, null, LAT, LON, null, TILT, AZ);
const anyModel = Object.keys(out.hourly.perModelRadiation)[0];
const gti = out.hourly.perModelRadiation[anyModel];

const expectedMid = (label) => {
  const mid = new Date(new Date(label + 'Z').getTime() - 1_800_000);
  const { elev, azimuth } = WeatherForecaster._solarElevAz(mid, LAT, LON);
  return WeatherForecaster._computeGTI(DHI, DNI, 100, elev, azimuth, TILT, AZ);
};

// 1. Last hour before sunset (15:00–16:00Z) must carry direct beam, not 0.
assert.ok(gti[2] > 0, `15-16Z GTI must be > 0 (sun +3.3° mid-hour), got ${gti[2]}`);

// 2. Every hour uses the mid-hour sun position.
times.forEach((t, i) => {
  assert.strictEqual(gti[i], expectedMid(t), `${t}: GTI ${gti[i]} != mid-hour ${expectedMid(t)}`);
});

console.log('gti-sun-position-midhour: 2/2 passed');
