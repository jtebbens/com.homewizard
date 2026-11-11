'use strict';

// Regression 2026-11-11: the Uitbreiding tab turned a 30-day history into a yearly figure with ×365.
// 30 days fall in one or two months, so the "seasonal correction" weights were all equal and a
// summer (or autumn) day was simply extrapolated to the whole year. estimateYearly() fills the
// unmeasured months from NL irradiance instead.
//
// Reference: hand replay of the user's own data (scratchpad/smart-dp.js), 2nd pack post-2027:
// July 0.41 €/day, Nov 0.117 €/day → ≈ €93/year.

const assert = require('assert');
const { estimateYearly } = require('../lib/expansion-estimate');

function days(month, n, value) {
  const out = [];
  for (let d = 1; d <= n; d++) out.push({ date: `2026-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`, v: value });
  return out;
}

// Two seasons measured → linear fit on irradiance.
{
  const r = estimateYearly([...days(7, 15, 0.41), ...days(11, 13, 0.117)], 'v');
  assert.ok(r.yearly > 85 && r.yearly < 100, `summer+autumn → ≈ €93/yr, got ${r.yearly}`);
  assert.strictEqual(r.monthsMeasured, 2);
  assert.strictEqual(r.isIndication, true);
}

// One month measured → proportional to irradiance (November value scaled up through the summer).
{
  const r = estimateYearly(days(11, 13, 0.117), 'v');
  assert.ok(r.yearly > 160 && r.yearly < 180, `Nov only → proportional ≈ €171/yr, got ${r.yearly}`);
  assert.strictEqual(r.isIndication, true);
}

// The old behaviour (avg × 365) must not come back: July only must not give 0.41 × 365 = €150.
{
  const r = estimateYearly(days(7, 15, 0.41), 'v');
  assert.ok(r.yearly < 100, `July only must be scaled down, got ${r.yearly}`);
}

// A full year measured → plain sum, no indication.
{
  let e = [];
  for (let m = 1; m <= 12; m++) e = e.concat(days(m, 28, 0.2));
  const r = estimateYearly(e, 'v');
  assert.ok(Math.abs(r.yearly - 73) < 0.5, `12 months of 0.2 → 73, got ${r.yearly}`);
  assert.strictEqual(r.isIndication, false);
}

// No data → null, never a number.
{
  const r = estimateYearly([], 'v');
  assert.strictEqual(r.yearly, null);
}

// Missing values for this key are ignored.
{
  const r = estimateYearly([{ date: '2026-07-01', other: 1 }, ...days(7, 3, 0.3)], 'v');
  assert.strictEqual(r.monthsMeasured, 1);
}

console.log('expansion-estimate: ok');
