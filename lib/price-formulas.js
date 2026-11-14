'use strict';

/**
 * Shared retail-price formulas — single implementation used by every price
 * provider that receives raw spot prices (entsoe-fallback) so import/export
 * math can never drift between them. NOT used by pbth-provider — PBTH already
 * serves final retail prices.
 */

/** Import retail price: (spot + markup) × 1.21 VAT. */
function importPrice(spotEur, markup) {
  return (spotEur + markup) * 1.21;
}

/**
 * Export price: (spot + addon) × multiplier.
 * Matches Zonneplan's Zonnebonus formula "(marktprijs + €0,02) + 10%" —
 * the bonus multiplier applies over (spot + addon), not spot alone.
 * Neutral default (addon=0, multiplier=1.0) reduces to the bare spot price.
 *
 * A bonus (positive addon and/or multiplier > 1) is paid on positive prices
 * only — Zonneplan and NextEnergy both gate it that way — so at spot ≤ 0 the
 * bare spot stands and the exporter pays per kWh. Without this gate a €0.02
 * addon masks the sign for the whole -0.02..0 band, and the DP reads a payment
 * as revenue. A NEGATIVE addon is a feed-in fee, not a bonus: it keeps applying
 * at negative spot, so the gate must not swallow it.
 */
function exportPrice(spotEur, addon, multiplier) {
  const hasBonus = addon > 0 || multiplier > 1;
  if (hasBonus && spotEur <= 0) return spotEur;
  return (spotEur + addon) * multiplier;
}

/**
 * €/kWh credited for exporting PV in a given slot — the single source of truth
 * for export value across every surface (DP passes, runtime mapper, chart
 * projection, explainability). Mirrors OptimizationEngine._exportValue so the
 * store-vs-export decision can never drift between layers.
 * Saldering: export offsets import 1:1, so it equals the retail import price.
 * asymmetric_2027: post-saldering per-slot export price (falls back to the
 * legacy scalar ratio when the exportPrice field is absent).
 */
function exportValue(priceSlot, tariffModel, ratio = 1.0) {
  if (tariffModel !== 'asymmetric_2027') return priceSlot.price;
  return priceSlot.exportPrice ?? priceSlot.price * ratio;
}

/**
 * €/kWh the surplus is worth when it is NOT stored — the value of the best
 * disposal route, and the single source of truth for the forgone-revenue side of
 * every store-vs-dispose comparison (DP passes, runtime mapper, chart, explainability).
 * Without curtailment the only route is the grid, so this equals exportValue().
 * With curtailment the inverter can be throttled instead, which costs nothing, so a
 * negative export price is never actually paid: the floor at 0 is that alternative.
 * Flooring matters because the DP books export only as forgone revenue — an unfloored
 * negative value reads as a payment for charging (optimization-engine.js
 * effectiveChargeCost / vPreserve).
 */
function disposalValue(priceSlot, tariffModel, ratio = 1.0, canCurtail = false) {
  const ev = exportValue(priceSlot, tariffModel, ratio);
  return canCurtail ? Math.max(0, ev) : ev;
}

/**
 * €/kWh that storing PV now is worth, instead of exporting it — the single source
 * of truth for the store-vs-export comparison across every surface (DP forward
 * overlay, runtime PV OVERSCHOT gate, explainability text).
 * Storing is a round trip: the kWh pays cycle cost on the way in AND on the way
 * out, so the FULL cycle cost nets off here. The backward DP splits it in halves
 * (optimization-engine.js vCharge/vPreserve) because it prices those two actions
 * separately; this comparison weighs the whole trip at once, like
 * _getDynamicChargePrice (policy-engine.js) already does for grid charging.
 * Live 2026-07-31 08:45Z: 0.376 × 0.7326 = €0.275 beat export €0.259 on the raw
 * formula, but netted −€0.059/kWh once wear was priced.
 */
function storeValue(maxFuturePrice, rte, cycleCostPerKwh = 0) {
  if (maxFuturePrice === null || maxFuturePrice === undefined) return null;
  return maxFuturePrice * rte - cycleCostPerKwh;
}

/**
 * Effective round-trip efficiency: the measured estimate when it is usable, else the
 * configured setting. Single source so the policy gate, the DP and the explanation can
 * never pick different numbers for the same decision — the [0.50, 0.97] window is the
 * one device.js already applies before handing learnedRte to optimization-engine.
 */
function effectiveRte(learnedRte, configuredRte = 0.75) {
  const l = Number(learnedRte);
  return (Number.isFinite(l) && l >= 0.50 && l <= 0.97) ? l : configuredRte;
}

/**
 * A slot's price as the store-vs-export verdict may count it: published prices only.
 * price_forecast_fill = 'on' pads the table with ESTIMATED slots (`estimated: true`) so the
 * DP and the grid charge ceiling are not cut off before the auction publishes; the question
 * "is this PV worth more stored than exported" is not allowed to lean on them. Live
 * 2026-09-30 06:30Z: an estimated €0.609 two days out priced storing at €0.371 against an
 * export of €0.362, while the highest published peak (€0.448) was worth €0.253 stored.
 * An estimated slot reads 0, which every suffix max already treats as "no price".
 */
function knownPrice(slot) {
  return slot?.estimated ? 0 : (slot?.price ?? 0);
}

/**
 * Grid charge ceiling as seen from `fromMs`: the round-trip break-even against the highest
 * positive price in the 24h after it, never below `staticMax`. One implementation for the
 * runtime gate (policy-engine chargeCeilingFrom, fromMs = now) and the DP (fromMs = each slot's
 * own start), so the DP cannot plan a charge the runtime will refuse when that slot is current
 * (live 2026-10-23: DP charged at €0.136 for a peak 46h out, runtime ceiling €0.123 → chart
 * SoC jumped 0→100%). Returns null when the window holds no usable timestamped price.
 */
function chargeCeiling(prices, fromMs, rte, cycleCostPerKwh, staticMax) {
  const toMs = fromMs + 24 * 3600_000;
  let maxFuturePrice = null;
  for (const p of prices) {
    if (!p.timestamp || !(typeof p.price === 'number' && p.price > 0)) continue;
    const ms = new Date(p.timestamp).getTime();
    if (ms > fromMs && ms <= toMs && (maxFuturePrice === null || p.price > maxFuturePrice)) maxFuturePrice = p.price;
  }
  if (maxFuturePrice === null) return null;
  const dynamic = storeValue(maxFuturePrice, rte, cycleCostPerKwh);
  return { maxFuturePrice, dynamic, ceiling: Math.max(staticMax, dynamic) };
}

/** NL net metering (saldering) ends 1-1-2027 00:00 Europe/Amsterdam (CET, = 2026-12-31 23:00Z). */
const SALDERING_END_MS = Date.UTC(2026, 11, 31, 23, 0, 0);
function salderingEnded(now) {
  return now.getTime() >= SALDERING_END_MS;
}

module.exports = { importPrice, exportPrice, exportValue, disposalValue, storeValue, effectiveRte, knownPrice, chargeCeiling, salderingEnded };
