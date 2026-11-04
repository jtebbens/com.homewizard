'use strict';

// PV hour → quarter shaping by sun elevation.
//
// The hourly PV forecast is the MEAN over the hour, stamped at the hour START
// (weather-forecaster.js shifts Open-Meteo's preceding-hour stamp back by 1h). The DP's
// _getPvForSlot treated that as a point value at the hour start and drew a straight line to the
// next hour, so the sunrise ramp arrived ~30 min early.
//
// Live 2026-11-04 (IJsselstein 52.02/5.043): forecast 07:00Z = 510 W (mean 08:00-09:00 NL). The DP
// planned 510 W at 08:00 NL and 384 W at 07:45 NL; real PV was 71-128 W and 12-65 W. With ~420 W
// expected load it saw no room to discharge in the €0.51 slot at 08:00 NL, sold the energy at
// €0.437 at 06:45 NL instead and was empty when the €0.51 slot came.

const assert = require('assert');
const WF = require('../lib/weather-forecaster');
const OE = require('../lib/optimization-engine');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.error(`  ✗ ${name}: ${e.message}`); failed++; }
}

const LAT = 52.02, LON = 5.043, CAP = 3600;
const H = ms => new Date(ms).toISOString();
const hourly = (startIso, values) => values.map((v, i) => ({
  timestamp: H(Date.parse(startIso) + i * 3600_000), pvPowerW: v, spreadFrac: 0.1,
}));
const at = (arr, iso) => arr.find(s => s.timestamp === new Date(iso).toISOString());
const meanOfHour = (arr, iso) => {
  const t0 = Date.parse(iso);
  const q = arr.filter(s => { const t = Date.parse(s.timestamp); return t >= t0 && t < t0 + 3600_000; });
  assert.strictEqual(q.length, 4, `expected 4 quarters in hour ${iso}, got ${q.length}`);
  return q.reduce((a, s) => a + s.pvPowerW, 0) / 4;
};

console.log('PV hour → quarter shaping by sun elevation\n');

// 2026-11-04 morning, live forecast values from the 07:45Z dp_input_dump.
const MORNING = hourly('2026-11-04T05:00:00Z', [0, 6, 510, 961, 1360, 1500]);

test('04-11: first light quarter is small, not the hour mean', () => {
  const out = WF.shapePvToQuarters(MORNING, LAT, LON, CAP);
  const q0700 = at(out, '2026-11-04T07:00:00Z').pvPowerW;
  const q0645 = at(out, '2026-11-04T06:45:00Z').pvPowerW;
  assert.ok(q0700 <= 150, `07:00Z (08:00 NL) shaped ${q0700} W, expected ≤150 (real 71-128)`);
  assert.ok(q0645 <= 20, `06:45Z (07:45 NL) shaped ${q0645} W, expected ≤20 (real 12-65)`);
});

test('full-sun hour keeps its energy (mean of 4 quarters = hour value)', () => {
  const out = WF.shapePvToQuarters(MORNING, LAT, LON, CAP);
  for (const iso of ['2026-11-04T07:00:00Z', '2026-11-04T08:00:00Z', '2026-11-04T09:00:00Z']) {
    const src = MORNING.find(s => s.timestamp === new Date(iso).toISOString()).pvPowerW;
    assert.ok(Math.abs(meanOfHour(out, iso) - src) <= 1, `${iso}: mean ${meanOfHour(out, iso)} vs ${src}`);
  }
});

test('sunset hour keeps its energy', () => {
  // Sunset 04-11 at IJsselstein ≈ 16:00Z: hour 15:00Z runs from elev 6.9° down to 1.0°.
  const eve = hourly('2026-11-04T14:00:00Z', [800, 300, 0]);
  const out = WF.shapePvToQuarters(eve, LAT, LON, CAP);
  assert.ok(Math.abs(meanOfHour(out, '2026-11-04T15:00:00Z') - 300) <= 1);
  assert.ok(Math.abs(meanOfHour(out, '2026-11-04T14:00:00Z') - 800) <= 1);
  const q = ['15:00', '15:15', '15:30', '15:45'].map(t => at(out, `2026-11-04T${t}:00Z`).pvPowerW);
  assert.ok(q[0] > q[1] && q[1] > q[2] && q[2] > q[3], `sunset ramp should fall: ${q}`);
});

test('extra fields ride along; quarters stamped at quarter start', () => {
  const out = WF.shapePvToQuarters(MORNING, LAT, LON, CAP);
  assert.strictEqual(out.length, MORNING.length * 4);
  assert.strictEqual(at(out, '2026-11-04T08:15:00Z').spreadFrac, 0.1);
});

test('no location → array returned unchanged', () => {
  assert.strictEqual(WF.shapePvToQuarters(MORNING, null, null, CAP), MORNING);
});

test('dark hour with value > 0 stays flat (no energy dropped); night 0 stays 0', () => {
  const night = hourly('2026-11-04T01:00:00Z', [0, 25]);
  const out = WF.shapePvToQuarters(night, LAT, LON, CAP);
  assert.deepStrictEqual(out.slice(0, 4).map(s => s.pvPowerW), [0, 0, 0, 0]);
  assert.deepStrictEqual(out.slice(4).map(s => s.pvPowerW), [25, 25, 25, 25]);
});

test('non-hourly input (gap ≠ 60 min) is passed through untouched', () => {
  const half = [
    { timestamp: '2026-11-04T10:00:00.000Z', pvPowerW: 900 },
    { timestamp: '2026-11-04T10:30:00.000Z', pvPowerW: 950 },
  ];
  assert.deepStrictEqual(WF.shapePvToQuarters(half, LAT, LON, CAP), half);
});

test('cap at pv capacity', () => {
  const out = WF.shapePvToQuarters(hourly('2026-11-04T11:00:00Z', [3550, 3500]), LAT, LON, 3600);
  assert.ok(out.every(s => s.pvPowerW <= 3600));
});

// ── DP integration: the 04-11 morning, 05:45Z, SoC 30% ─────────────────────────────────────
// Prices from the live log (policyMode lines), load ≈ measured 300-350 W.
const START = Date.parse('2026-11-04T05:45:00Z');
const P = [0.437, 0.437, 0.439, 0.471, 0.490, 0.510, 0.492, 0.484, 0.470, 0.45, 0.43, 0.42,
  0.41, 0.40, 0.40, 0.40, 0.41, 0.43, 0.47, 0.50, 0.52, 0.55, 0.53, 0.50, 0.47, 0.44];
const prices = P.map((p, i) => ({ price: p, exportPrice: p * 0.7, timestamp: H(START + i * 900_000) }));
const cons = P.map(() => 340);

function runDp(pvForecast) {
  const eng = new OE({ battery_efficiency: 0.73, cycle_cost_per_kwh: 0, min_soc: 0, max_soc: 100,
    dp_flatten_pv_shift: true, dp_flatten_arb_gate: true });
  eng.compute(prices, 30, 2.688, 800, 800, pvForecast, 0.73, cons, 0.22, 1.3, 3.0, 0, 1, 1, false, 0.38);
  return eng._schedule.slots;
}
const dischargeKwh = s => (s.action === 'discharge' ? (s.dischargeKwh ?? s.actionKwh ?? 1) : 0);

test('DP: with shaped PV the €0.51 slot (08:00 NL) gets discharge', () => {
  const pv = hourly('2026-11-04T05:00:00Z', [0, 6, 510, 961, 1360, 1500, 1500, 1300, 900, 400, 40, 0]);
  const flat = runDp(pv);
  const shaped = runDp(WF.shapePvToQuarters(pv, LAT, LON, CAP));
  const i0700 = prices.findIndex(p => p.timestamp === '2026-11-04T07:00:00.000Z');
  console.log(`    flat: 07:00Z ${flat[i0700].action} pvW=${flat[i0700].pvForecastW} | shaped: ${shaped[i0700].action} pvW=${shaped[i0700].pvForecastW}`);
  assert.strictEqual(dischargeKwh(flat[i0700]), 0, 'precondition: hour-start PV leaves the €0.51 slot idle (the 04-11 bug)');
  assert.ok(dischargeKwh(shaped[i0700]) > 0, `shaped 07:00Z action=${shaped[i0700].action}`);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
