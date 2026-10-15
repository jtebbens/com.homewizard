'use strict';

// Regression 2026-10-15: the settings-page "Gepland vs Echt" table compared two numbers that were
// not measured the same way. The plan (optimization-engine todayProjectedProfit) books only
// GRID charging as cost and starts at the morning capture; the realized figure booked EVERY charge
// at spot (solar charging too, €3.42 over 14 days — more than the whole €2.24 gap) and covered
// 00:00-24:00. computeDailyProfit must use the plan's rules.

const assert = require('assert');
const { computeDailyProfit } = require('../lib/daily-profit');

const dayKey = ts => new Date(ts).toISOString().slice(0, 10); // UTC day is enough for the fixture
const slot = (hhmm, battW, price, hwMode) => ({ ts: `2026-10-10T${hhmm}:00.000Z`, battW, price, hwMode });

// 1 kW for one 15-min slot = 0.25 kWh
const hist = [
  slot('03:00', 1000, 0.10, 'to_full'),              // night grid charge, before the plan capture
  slot('08:00', 1000, 0.30, 'zero_charge_only'),     // solar charge: free in the plan
  slot('12:00', 1000, 0.10, 'to_full'),              // grid charge: 0.025
  slot('19:00', -1000, 0.40, 'zero_discharge_only'), // discharge: 0.10
];

// Full day, plan rules: only grid charge is cost -> 0.10 - 0.025 - 0.025 = 0.05
let r = computeDailyProfit(hist, '2026-10-10', dayKey, null);
assert.strictEqual(r.profit, 0.05, `full-day grid-only profit, got ${r.profit}`);
assert.strictEqual(r.cost, 0.05);
assert.strictEqual(r.revenue, 0.1);

// From the morning capture (06:00): night charge drops out -> 0.10 - 0.025 = 0.075
r = computeDailyProfit(hist, '2026-10-10', dayKey, Date.parse('2026-10-10T06:00:00Z'));
assert.strictEqual(r.profit, 0.075, `from-capture profit, got ${r.profit}`);
assert.strictEqual(r.slots, 3);

// The slot that CONTAINS the capture instant still counts (bucket 07:45 covers 07:50)
r = computeDailyProfit([slot('07:45', -1000, 0.40, 'zero_discharge_only')], '2026-10-10', dayKey, Date.parse('2026-10-10T07:50:00Z'));
assert.strictEqual(r.revenue, 0.1);

// Rows without price/battW are skipped, other days ignored
r = computeDailyProfit([{ ts: '2026-10-10T10:00:00.000Z', battW: null, price: 0.2 }, slot('10:00', -1000, 0.2, 'x'), { ...slot('10:00', -1000, 0.2, 'x'), ts: '2026-10-11T10:00:00.000Z' }], '2026-10-10', dayKey, null);
assert.strictEqual(r.slots, 1);

console.log('daily-profit: ok');
