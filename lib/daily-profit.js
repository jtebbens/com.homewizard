'use strict';

// Realized daily battery profit, measured with the SAME rules as the plan it is compared to
// (optimization-engine todayProjectedProfit): only grid charging (hwMode 'to_full') is a cost,
// solar charging is free, discharge earns spot. `fromTs` is the instant the plan was captured;
// the plan only covers the rest of that day, so earlier slots are left out.
const SLOT_MS = 15 * 60 * 1000;

function computeDailyProfit(hist, dateStr, dayKeyFn, fromTs) {
  let revenue = 0, cost = 0, slots = 0;
  for (const h of hist) {
    if (dayKeyFn(h.ts) !== dateStr || h.price == null || h.battW == null) continue;
    // A history bucket is stamped with its start; the bucket containing fromTs still counts.
    if (fromTs != null && new Date(h.ts).getTime() + SLOT_MS <= fromTs) continue;
    slots++;
    const kwh = Math.abs(h.battW) * (15 / 60) / 1000;
    if (h.battW < -10) revenue += kwh * h.price;
    else if (h.battW > 10 && h.hwMode === 'to_full') cost += kwh * h.price;
  }
  return { revenue: +revenue.toFixed(3), cost: +cost.toFixed(3), profit: +(revenue - cost).toFixed(3), slots };
}

module.exports = { computeDailyProfit };
