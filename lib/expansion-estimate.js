'use strict';

// Yearly value of a battery scenario from a partial history of daily values.
//
// A few weeks of history fall in one or two months, so multiplying their average by 365 turns a
// summer (or autumn) day into a year. Instead: average each measured month, fill the unmeasured
// months from NL irradiance, and sum month by month.
//   ≥2 measured months with enough irradiance spread → linear fit value = a + b·irradiance
//   otherwise                                          → proportional to irradiance
// A linear fit keeps the non-solar part (price arbitrage) that a proportional scale would blow up
// or erase; it needs two seasons to be identified.

// NL average global irradiance per month, kWh/m²/day (PVGIS).
const NL_IRRADIANCE = [0.62, 1.16, 2.28, 3.62, 4.71, 5.02, 4.92, 4.23, 2.84, 1.56, 0.67, 0.44];
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const MIN_IRRADIANCE_SPREAD = 0.5;

/**
 * @param {Array<{date: string}>} entries  daily rows, date 'YYYY-MM-DD'
 * @param {string} key                     field holding the €/day value
 * @returns {{yearly: number|null, monthsMeasured: number, isIndication: boolean}}
 */
function estimateYearly(entries, key) {
  const sum = new Array(12).fill(0);
  const cnt = new Array(12).fill(0);
  for (const e of entries || []) {
    const v = e?.[key];
    if (v == null || !Number.isFinite(v)) continue;
    const m = Number(String(e.date).slice(5, 7)) - 1;
    if (!(m >= 0 && m < 12)) continue;
    sum[m] += v;
    cnt[m]++;
  }
  const measured = [];
  for (let m = 0; m < 12; m++) if (cnt[m] > 0) measured.push(m);
  if (measured.length === 0) return { yearly: null, monthsMeasured: 0, isIndication: true };

  const mean = m => sum[m] / cnt[m];
  const irr = measured.map(m => NL_IRRADIANCE[m]);
  const spread = Math.max(...irr) - Math.min(...irr);

  let fill;
  if (measured.length >= 2 && spread >= MIN_IRRADIANCE_SPREAD) {
    const n = measured.length;
    const mx = irr.reduce((a, b) => a + b, 0) / n;
    const my = measured.reduce((a, m) => a + mean(m), 0) / n;
    let sxy = 0, sxx = 0;
    measured.forEach((m, i) => { sxy += (irr[i] - mx) * (mean(m) - my); sxx += (irr[i] - mx) ** 2; });
    const b = sxy / sxx;
    const a = my - b * mx;
    fill = m => Math.max(0, a + b * NL_IRRADIANCE[m]);
  } else {
    // value per unit irradiance, averaged over the measured months
    const perIrr = measured.reduce((a, m) => a + mean(m) / NL_IRRADIANCE[m], 0) / measured.length;
    fill = m => Math.max(0, perIrr * NL_IRRADIANCE[m]);
  }

  let yearly = 0;
  for (let m = 0; m < 12; m++) yearly += DAYS_IN_MONTH[m] * (cnt[m] > 0 ? mean(m) : fill(m));
  return { yearly: +yearly.toFixed(2), monthsMeasured: measured.length, isIndication: measured.length < 12 };
}

/**
 * Cache key for the what-if scenarios (8 DPs per recompute): reuse within the clock hour, recompute
 * on a new hour or when new prices move the horizon end. prices[0], prices.length and SoC are left
 * out on purpose — they change every quarter, so with them in the key the cache never hit.
 */
function expansionCacheKey(prices, nowMs) {
  return `${Math.floor(nowMs / 3_600_000)}_${prices.at(-1)?.timestamp}`;
}

module.exports = { estimateYearly, expansionCacheKey, NL_IRRADIANCE };
