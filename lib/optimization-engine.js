'use strict';

// Aliased: the forward pass has a local `storeValue` for the per-slot result.
const { exportValue, disposalValue, storeValue: storeVal, knownPrice, chargeCeiling, effectiveRte: effectiveRteOf } = require('./price-formulas');
const { fullCurtailSlot } = require('./curtailment');

/**
 * OptimizationEngine — 24h DP-based battery scheduling bias layer.
 *
 * Runs backward induction over the available price horizon to find the
 * globally optimal charge / preserve / discharge sequence. The result is
 * exposed as a per-slot hint that PolicyEngine adds as a ~60-point bias,
 * strong enough to guide but NOT strong enough to override real-time safety
 * rules (PV surplus, SoC limits, delay-charge, etc.).
 *
 * Architecture:
 *   PolicyEngine keeps all edge-case handling.
 *   OptimizationEngine provides a 24-h lookahead that the heuristic rules lack.
 *
 * SoC grid:
 *   Internal representation uses a 10x finer grid (GRID=10, 0–1000 steps =
 *   0.0–100.0% in 0.1% increments). This prevents the old integer-rounding
 *   clamp (Math.max(1, round(delta))) from inflating the apparent SoC cost of
 *   each discharge slot on large multi-battery setups with modest consumption.
 *   Example: 4 batteries (10.752 kWh) + 291W load + 15-min slot → true delta
 *   = 0.68% → old code rounded to 1% (47% overestimate) → DP wrongly preferred
 *   preserve. With GRID=10 the delta becomes grid-unit 7 (=0.7%), accurate to
 *   0.02% and the DP makes correct economic decisions.
 */

const GRID = 10; // 10 grid units per SoC percent → 0.1% resolution
// SoC threshold (grid units) below which policy-engine's lowSocGridTopUp heuristic
// forces a grid charge on a cheap slot. Shared by the backward-induction override,
// the forward-pass top-up simulation, and the reorder re-sim.
const TOPUP_THRESH_G = 40 * GRID;

// A grid kWh bought at `price` costs price + half a cycle; the best it can fetch later is the
// highest price still ahead × RTE minus the other half. Energy held past the horizon is credited
// with the terminal ceiling the DP priced dp[] with, so a hoard for tomorrow is not judged
// unrepayable. One predicate for every charge the plan can make: the charge-slot repay gate and
// the forced top-up (topupFiringSlots) — mirrored by invariants 52 and 72.
function chargeUnrepayable(price, suffixMax, horizonMax, rte, cycleCostPerKwh, terminalFactor) {
  const repayCost  = price + 0.5 * cycleCostPerKwh;
  const repayValue = suffixMax * rte - 0.5 * cycleCostPerKwh;
  const repayCeil  = horizonMax * 0.8 * rte * terminalFactor;
  return price > 0 && repayCost > Math.max(repayValue, repayCeil) + 0.002;
}

// ── CVaR refill-reserve constants (dp_cvar_reserve) ──────────────────────────────────
// CVaR depth in standard deviations of downside refill. 1.40 = mean of the worst 20%.
const CVAR_K = 1.40;
// Downside spread of the refill itself, relative. Fitted directly on realized-vs-forecast
// storable refill (storablePrefix[lastStrongPv+1]) over the 52 stored dp-input dumps: 35 usable
// runs across 6 distinct days, downside semi-deviation of real/forecast = 0.038 (worst ratio
// 0.843, below forecast in 5/35 runs). Day-collapsed it is 0.012; the run-level number is the
// conservative one and is what is carried here.
//
// This replaces an earlier attempt to derive sigma from the ensemble's own per-slot spread via
// the EMOS fit (sigma^2 = 6725 + 13.6*S^2). Those constants are fitted per HOUR in W; applied to
// an aggregate of ~20 hours in kWh they gave sigma_rel ≈ 1.11, which makes the CVaR haircut
// negative and pins the floor at its cap regardless of coverage — the same inversion the floor
// was rewritten to remove. Only a downside deviation belongs here: the reserve insures the
// refill falling SHORT, and a two-sided sigma on this sample is dominated by one day where the
// forecast under-predicted by 9x (17-08), which is not a risk this floor covers.
//
// Kept as a constant rather than a function of the ensemble spread because the dependence is not
// identifiable on this sample: corr(spreadRel, downside error) = -0.21 over 5 downside points on
// 3 days. Re-fit with scratchpad/refill-sigma-fit.js once more dumps exist, and note that all 6
// days are August — no winter or low-sun regime is represented.
const CVAR_SIGMA_DOWN_REL = 0.038;

// Who wrote a slot's final action. One char per layer, stamped on the slot alongside `action`
// and carried into the decision trace. `DP` is the backward induction's own policy; everything
// else is a layer that rewrote the DP's answer after the value function was final, so a slot
// not stamped `DP` cannot be charged to the DP's parameters.
const ACTION_SRC = {
  DP:          'D', // policy[t][socG] — the backward DP
  PV_STORE:    'S', // forward-pass override: PV storage beats export
  TRICKLE:     'T', // forward-pass override: weak-PV trickle
  PV_EXPORT:   'X', // forward-pass override: charge cancelled, exporting the PV beats storing it
  UNREPAYABLE: 'U', // forward-pass override: charge cancelled, the round trip cannot earn it back
  CEILING:     'C', // forward-pass override: charge cancelled, above the runtime charge ceiling at that slot
  REORDER:     'R', // post-DP: night-window discharge reordered by price
  ISLAND:      'I', // post-DP: isolated preserve island re-discharged
  FEASIBILITY: 'F', // post-DP: discharge at the floor relabelled to preserve
};

// PV strength thresholds. Three distinct quantities that happen to share the number 400;
// they are NOT interchangeable, so do not collapse them into one constant.
//   PV_STRONG_SURPLUS_W        net PV surplus (pvW - consumptionW). Above it the DP credits
//                              a free SoC gain on preserve and the planning mapper emits
//                              zero_charge_only.
//   PV_STRONG_RAW_W            raw PV output. Gates the same mapper branch as a second,
//                              independent condition: a house drawing 900 W at 500 W PV
//                              passes this one and fails the surplus one.
//   PV_ONLY_CHARGE_FLOOR_MIN_W lower bound of the "PV alone can sustain a charge" floor,
//                              which is max(this, 0.8 * chargePowerW) = 640 W at 800 W.
// All three originate in tuning commit 03286552 (2026-03-26), not in a firmware spec.
const PV_STRONG_SURPLUS_W = 400;
const PV_STRONG_RAW_W = 400;
const PV_ONLY_CHARGE_FLOOR_MIN_W = 400;

// The fourth quantity, and the only one that IS a hardware fact: the net surplus below which the
// firmware will not charge from PV at all. Live log 2026-09-10 11:00 Amsterdam settles the number
// upward from zero and downward from 400 — a 237 W surplus ran zero_charge_only at 260-340 W with
// SoC 45% -> 47%. See reference_battery_firmware_charge_floor_75w.
const PV_CHARGE_FLOOR_W = 75;

class OptimizationEngine {
  constructor(settings) {
    this.RTE              = settings.battery_efficiency  || 0.75;
    this.minSoc           = settings.min_soc             ?? 0;
    this.maxSoc           = settings.max_soc             ?? 95;
    this.cycleCostPerKwh  = settings.cycle_cost_per_kwh  ?? 0.075;
    // NL saldering (net metering) is active until 2027: export earns full retail price.
    // Set to actual export/import ratio when saldering ends.
    this.exportPriceRatio = settings.export_price_ratio  ?? 1.0;
    // Tariff model: 'saldering' (net metering, export == retail import) or
    // 'asymmetric_2027' (post-saldering: export valued per-slot at prices[t].exportPrice).
    this.tariffModel      = settings.tariff_model        ?? 'saldering';
    // Curtailment (chunk 6): when the user's own flow can throttle the inverter, surplus PV
    // that is not stored can be thrown away for free instead of exported. That floors every
    // forgone-export term at 0 — see _disposalValue. Default off: the DP must not plan on a
    // disposal route the install does not have.
    this.curtailmentAvailable = settings.pv_curtailment_enabled === true;
    // Flatten-gate arb guard (default ON). The per-SoC flatten (backward loop) is skipped
    // at slots where a future discharge slot beats the charge-now→discharge-later round-trip
    // cost, so the charge gradient survives instead of being clamped flat.
    // Evidence: replaying the 51 stored dp-input dumps scored it 13 dumps better, 0 worse,
    // sign stable at refPrice 0.25/0.35/0.45; invariant 36 (economic dominance) and the
    // flatten-arb-gate scenario are green; live on 2026-08-31 it turned a suppressed
    // €0.134 → €0.384 evening round trip back into a planned charge.
    // Not user-configurable: whether a real SoC gradient may be flattened away is a
    // correctness question, not a preference.
    this.flattenArbGate   = settings.dp_flatten_arb_gate ?? true;
    // Flatten refill-threshold shift (default off → shadow-log only). When on, the per-SoC
    // flatten values a level at what the level PV actually reaches is worth, instead of
    // clamping every level that PV can refill to full onto dpMax. Removes the value cliff
    // the clamp creates just below its threshold — see _runBackwardDP.
    this.flattenPvShift   = settings.dp_flatten_pv_shift ?? false;
    // Store-vs-export test on CHARGE slots (default on). The pvStoreWins / pvTrickle /
    // pvExportWins overrides below all sit behind `code === 3`, so a charge slot never met
    // the test at all — live 2026-08-20 11:45Z charged at €0.200 while storing that kWh was
    // worth €0.195, and both mappers took their `price <= maxChargePrice` shortcut before
    // their own export test could veto it. Kept behind a flag as a rollback switch.
    this.chargeExportGate = settings.dp_charge_export_gate ?? true;
    // Displacement value for a saturating PV window (default off, shadow-counted in
    // _trickleCapDebug.nDisplacementFlip). When the PV ahead fills the pack anyway, storing a kWh
    // now only changes WHICH strong-PV surplus is exported: it frees one kWh of later PV for
    // export. The store is then worth at least the dearest disposal value among the strong slots
    // up to the fill point. Off, a window of only strong slots leaves reachPrice at 0 and the
    // store at −cycleCost (live 2026-09-20 10:30Z: €-0.075 against a €0.128 export → standby).
    this.storeDisplacement = settings.dp_store_displacement ?? false;
    // Trickle-cap saturation test (default on). When on, a zeroed trickleSuffixMaxPrice is
    // only honoured when free PV ahead actually refills the battery; otherwise the later peak
    // is still reachable and the uncapped suffix max stands. Off, the forward pass keeps the
    // unconditional uncapped fallback — and that fallback inverts the cap: a zeroed cap ("the
    // window to the next pvStrong slot is empty") was read as "no cap at all" and reached for
    // the evening peak, so a TIGHTER cap yielded a HIGHER store value. Live 2026-09-10 09:00Z:
    // 11:00 (€0.299, cap 0) stored at €0.556 while 11:15 (€0.278, cap €0.263) exported at
    // €0.118, with the pack full by 13:45 either way — the dearer surplus kept, the cheaper one
    // sold. With trickleCapPos this collapses rawStorePrice to one monotone predicate:
    // pvSaturatesAhead ? trickleSuffixMaxPrice[t] : suffixMaxPrice[t].
    this.trickleCapSat    = settings.dp_trickle_cap_saturation ?? true;
    // Same saturation test on the POSITIVE trickle cap (default on). A cap that lands on a
    // price rather than on zero was taken unconditionally: the "a pvStrong slot ahead refills
    // the battery" assertion was never checked there. Live 2026-09-08 11:00Z, 45% SoC: the cap
    // valued the surplus at the NEXT slot's price (€0.110) instead of the evening peak (€0.261)
    // and the run exported at €0.214, while the same run logged saturating=0 and the pack never
    // got past 55%. Off = the previous unconditional behaviour.
    this.trickleCapPos    = settings.dp_trickle_cap_positive ?? true;
    // Reserve waiver inside the post-DP reorder (default off — shadow first). The overnight
    // refill-reserve waives its floor per slot whose own price beats releasedPeak (:1382-1392),
    // but the reorder's effFloorG re-imposes it through dpEndTargetG, which inherits the floor of
    // the window's LAST slot (a floored morning slot). Live 2026-09-08 20:15: floor0=0% in the
    // flatten line, floor0=21% in the reorder line of the same run — €0.428/€0.416/€0.399 stood
    // still to insure a €0.385 peak. Off = the previous behaviour.
    this.reserveWaiver    = settings.dp_reserve_waiver_reorder ?? false;
    // Weak-PV preserve/standby tie (default off). At pvSocGainG === 0 both branches read the
    // same dp[] element, so the argmax's strict > always keeps preserve and the forward pass's
    // weak-PV store-vs-export test (code === 3) never runs — the behaviour since b6432af
    // (13-08-2026), which silently retired the trickle branch. On, the tie falls to standby and
    // that test runs again. Default off: on costs money today (37-dump replay, and the reorder
    // pass drops a discharge whose slot trickle has taken — test/dp-standby-export-bonus).
    // It is the post-2027 shape, when export value stops equalling the slot price.
    this.weakPvTieStandby = settings.dp_weak_pv_tie_standby ?? false;
    // Weak PV inside the DP (default off -> shadow only). Above the flag, the whole weak-surplus
    // band is invisible to the backward pass: pvSocGainG is 0 below pvStrongCoverage, so preserve
    // and standby are the same transition on the same dp[] element and the DP cannot choose. The
    // choice was rebuilt outside it (the pvTrickle/weakReachable branch in the forward pass, and
    // _pvStoreWins in policy-engine) — a second decider, which is what CLAUDE.md forbids.
    // On, the SoC gain is credited from PV_CHARGE_FLOOR_W upward, so vPreserve pays the same half
    // cycle and the same forgone export the strong band already pays, and the weak-band overlay
    // steps aside. Off, every line below reduces to the previous behaviour and the shadow pass
    // reports what switching it on would have cost or earned.
    this.weakPvInDp       = settings.dp_weak_pv_in_dp ?? false;
    // Strong PV owned by the DP (default off). The backward pass already prices a strong-PV
    // preserve (wear plus forgone export), yet the forward pass overrode its standby with
    // pvStoreWins/pvTrickle and the SoC projection re-ran the store-vs-export test on its
    // preserve — the plan then stored PV dp[] never valued, and a DP-side fill penalty paid for
    // kWh the shipped plan already held (property 65, 2026-09-25). On, the strong band follows
    // the DP's action unchanged and is marked pvWeakOwnedByDp so the runtime mapper follows too.
    this.pvStoreDpOwned   = settings.dp_pv_store_dp_owned ?? false;
    // Weak-PV shadow measurement (default OFF — opt in per engine). Runs the horizon a second
    // time with dp_weak_pv_in_dp flipped and scores both plans with one scorer, so the flag's
    // € value is known before it is switched on. Diagnostic only. Off by default because this
    // class is also instantiated as a shadow itself (device.js's 2027 and curtailment engines)
    // and by the property suite, and none of those should pay for a second compute(). Only the
    // live engine (device.js:194) asks for it. See _runWeakPvShadow.
    this.weakPvShadow     = settings.dp_weak_pv_shadow   ?? false;
    // Charge repayability test (default off → shadow-log only). The backward pass prices a
    // round trip at half a cycle whenever pvAbundant waives the discharge side (_runBackwardDP,
    // the slotCycleCost line), while the charge side always pays its half — so a grid charge can
    // win on a discount that has no counterpart, and the plan buys energy no later price can earn
    // back (live 2026-08-20 12:45Z, €0.2206 in against a €0.3873 peak at RTE 0.732). On, such a
    // slot is cancelled in the forward roll-out. It filters the rolled-out plan; it does not
    // correct the half-cycle pricing itself — removing the waiver measured worse over 52 dumps.
    this.chargeRepayGate  = settings.dp_charge_repay_gate ?? false;
    // Runtime charge ceiling on CHARGE slots (default on). The runtime only grid-charges at
    // price <= chargeCeiling() over the 24h after "now"; the DP prices its charges against the
    // whole horizon, so it planned charges the runtime refuses when that slot comes (live
    // 2026-10-23: €0.136 for a peak 46h out, ceiling €0.123 → chart SoC jumped 0→100%). On,
    // such a slot is cancelled in the forward roll-out against the ceiling as seen from the
    // slot itself. Kept behind a flag as a rollback switch.
    this.chargeCeilingGate = settings.dp_charge_ceiling_gate ?? true;
    this.staticMaxChargePrice = settings.max_charge_price || 0.15; // same default as policy-engine chargeCeilingFrom
    // Family-B premise counters (off by default). Diagnostic only, but the B1 day-edge split
    // formats one date per slot per compute() — enough Intl work to blow the property suite's
    // 10s-per-property budget. Only tools/dp-familyB-count.js turns it on.
    this.gateBCount       = settings.dp_gate_b_count      ?? false;
    // Size the refill-reserve floor as the CVaR of the evening shortfall instead of
    // (1 - refillConfidence) * 0.5 * span. The legacy height inverts: more forecast
    // uncertainty raises the floor, which makes it more likely to sit ABOVE the post-peak
    // SoC and never bind at all (measured: all ~64 runs at floor 24-38% held 0.00 kWh).
    // The CVaR height is "evening need minus worst-case refill", so demonstrable PV
    // coverage collapses it to zero while a genuinely uncovered evening raises it.
    // Off by default; no settings-page entry — tools/tests override it via the constructor.
    this.cvarReserve      = settings.dp_cvar_reserve      ?? false;
    this._schedule = null; // { computedAt: number, projectedProfit: number, slots: [{timestamp, action}] }
  }

  /**
   * The settings this engine currently runs on, in constructor shape. Rebuilt from the live
   * fields instead of stashing the constructor argument, so updateSettings() cannot make it
   * drift. Only user: the weak-PV shadow clone in compute().
   */
  _settingsSnapshot() {
    return {
      battery_efficiency: this.RTE,
      min_soc: this.minSoc,
      max_soc: this.maxSoc,
      cycle_cost_per_kwh: this.cycleCostPerKwh,
      export_price_ratio: this.exportPriceRatio,
      tariff_model: this.tariffModel,
      pv_curtailment_enabled: this.curtailmentAvailable,
      dp_flatten_arb_gate: this.flattenArbGate,
      dp_flatten_pv_shift: this.flattenPvShift,
      dp_charge_export_gate: this.chargeExportGate,
      dp_store_displacement: this.storeDisplacement,
      dp_trickle_cap_saturation: this.trickleCapSat,
      dp_trickle_cap_positive: this.trickleCapPos,
      dp_reserve_waiver_reorder: this.reserveWaiver,
      dp_weak_pv_tie_standby: this.weakPvTieStandby,
      dp_weak_pv_in_dp: this.weakPvInDp,
      dp_pv_store_dp_owned: this.pvStoreDpOwned,
      dp_weak_pv_shadow: false,
      dp_charge_repay_gate: this.chargeRepayGate,
      dp_charge_ceiling_gate: this.chargeCeilingGate,
      max_charge_price: this.staticMaxChargePrice,
      dp_cvar_reserve: this.cvarReserve,
      // Never cloned: the family-B counters format a date per slot (Intl) and describe the
      // real run only.
      dp_gate_b_count: false,
    };
  }

  /**
   * €/kWh forgone by NOT exporting this slot's surplus — exportValue(), floored at 0 when the
   * install can curtail. The DP books export purely as forgone revenue (effectiveChargeCost,
   * vPreserve), so an unfloored negative export value reads as a payment for charging: the DP
   * would fill the cell to "collect" a penalty it could dodge for free by throttling.
   * Only the PV-surplus sites use this. Battery discharge never exports at all (P1 firmware
   * enforces zero-on-meter, see the note at compute()), so there is no discharge site to floor.
   */
  _disposalValue(priceSlot) {
    return disposalValue(priceSlot, this.tariffModel, this.exportPriceRatio ?? 1.0, this.curtailmentAvailable);
  }

  /**
   * Derive overnight refill-reserve confidence (0–1) from same-day PV forecast error.
   * Consumed as the `refillConfidence` param of compute(): low confidence raises the
   * overnight reserveFloor so the battery is not drained to empty when tomorrow's PV
   * is likely to under-deliver.
   *
   * Two signals, both from today's actual-vs-forecast samples:
   *   cv    — coefficient of variation of the per-sample error (forecast volatility).
   *           High cv → models disagree / conditions noisy → lower confidence.
   *   ratio — mean actual / bias-corrected forecast. ratio < 1 means PV under-delivered
   *           vs the forecast the DP actually uses. This is the asymmetric downside term:
   *           a consistently over-optimistic forecast (low cv, ratio≈0.5) must still lower
   *           confidence, otherwise the battery drains overnight and the morning refill fails.
   *           Over-delivery (ratio > 1) is upside and is ignored.
   *
   * A third, independent signal lifts confidence regardless of the same-day terms:
   *   pvRefill — tomorrow's forecast net surplus (haircut by `ratio`) as a fraction of
   *              the usable SoC span. cv/ratio only measure TODAY's forecast accuracy,
   *              which spikes on low-light sample noise every sunset and says nothing
   *              about tomorrow's actual forecast. When the forecast itself covers the
   *              span, the battery recovers and the reserve guards a risk that is gone,
   *              so we take the stronger of (same-day confidence, pvRefill).
   *
   * @param {number} [cv]    same-day forecast-error CV; undefined on cold start → no cv penalty
   * @param {number} [ratio] mean actual / post-bias forecast; undefined → no downside penalty
   * @param {number} [pvKwhTomorrow] within-horizon forecast net PV surplus (kWh); 0 → no lift
   * @param {number} [usableSpanKwh] usable SoC span (kWh); 0 → no lift
   * @param {number} [spreadRel] forward model-spread: radiation-weighted relative std of the
   *                 per-model ensemble over the same window as pvKwhTomorrow. cv/ratio look
   *                 backward (today) and the pvRefill lift trusts tomorrow's point forecast;
   *                 spread is the only forward uncertainty signal, so it caps the final
   *                 confidence — including the lift, which is exactly the claim the models
   *                 disagree about. undefined (no ensemble / cold start) → no cap.
   * @returns {number} confidence in [0, 1]
   */
  static refillConfidenceFromForecast(cv, ratio, pvKwhTomorrow = 0, usableSpanKwh = 0, spreadRel = undefined) {
    // cv ≤ 0.25 → 1.0, cv ≥ 0.60 → 0.0, linear between (matches the PV bias cvWeight).
    let conf = (typeof cv === 'number')
      ? Math.max(0, Math.min(1, (0.60 - cv) / 0.35))
      : 1.0;
    if (typeof ratio === 'number' && ratio < 1) conf *= ratio;
    if (usableSpanKwh > 0 && pvKwhTomorrow > 0) {
      const haircut = (typeof ratio === 'number' && ratio < 1) ? ratio : 1;
      const pvRefill = Math.min(1, (pvKwhTomorrow * haircut) / usableSpanKwh);
      conf = Math.max(conf, pvRefill);
    }
    if (typeof spreadRel === 'number') {
      // spread ≤ 0.25 → 1.0 (agreement, no-op), ≥ 0.75 → 0.0, linear between.
      const spreadConf = Math.max(0, Math.min(1, (0.75 - spreadRel) / 0.50));
      conf = Math.min(conf, spreadConf);
    }
    return conf;
  }

  /**
   * Refill-reserve floor height as the CVaR of the evening shortfall, in SoC grid units.
   *
   *   shortfall = eveningNeed - refill,  refill ~ (mean, sigma)
   *   reserve   = clamp(eveningNeed - CVaR_worst(refill), 0, maxFrac * usableSpan)
   *
   * Replaces `(1 - refillConfidence) * maxFrac * span`, whose height rises with forecast
   * uncertainty and therefore tends to sit above the post-peak SoC where it never binds.
   * This height instead asks what the evening actually needs that PV will plausibly fail to
   * deliver, so demonstrable coverage collapses it to zero and a genuinely uncovered evening
   * raises it — the "margin instead of binary" waive that a curtailment-blind forecast makes
   * too risky to do as an on/off switch.
   *
   * `k` is the CVaR depth in standard deviations of downside: k=0 is risk-neutral (the point
   * estimate), k≈0.80 is the mean of the worst 50%, k≈1.40 the worst 20%, k≈1.76 the worst 10%.
   * Passed as k rather than α so no inverse-normal is needed; the offline replay sweeps it.
   * `sigmaRel` is the measured downside spread of the refill — see CVAR_SIGMA_DOWN_REL.
   *
   * @returns {number} reserveAddG, ≥ 0
   */
  static cvarReserveAddG({
    eveningNeedKwh, refillMeanKwh, usableSpanKwh,
    capacityKwh, gridTotal, maxFrac,
    k = CVAR_K, sigmaRel = CVAR_SIGMA_DOWN_REL,
  }) {
    if (!(eveningNeedKwh > 0) || !(usableSpanKwh > 0) || !(capacityKwh > 0)) return 0;
    const refillWorstKwh = Math.max(0, refillMeanKwh * (1 - k * sigmaRel));
    const shortfallKwh = Math.min(
      Math.max(0, eveningNeedKwh - refillWorstKwh),
      maxFrac * usableSpanKwh,
    );
    return Math.round((shortfallKwh / capacityKwh) * gridTotal);
  }

  /**
   * Sum net PV surplus over a time window, in kWh (rounded to 0.1).
   *
   * For each forecast slot whose timestamp is in (startMs, endMs], the net
   * surplus = clamp(pvPowerW − consumptionW, 0, maxChargePowerW) is accumulated
   * (slots are treated as hourly, so W ≈ Wh per slot — matches the existing
   * pvKwhTomorrow math). consumptionFn(Date) returns predicted house load (W),
   * or is omitted for 0.
   *
   * Two windows use this:
   *   - now → now+24h: PV that refills WITHIN the planning horizon (drives the
   *     flattening / pvAbundant / night-floor guards).
   *   - horizonEnd → horizonEnd+24h: PV that refills AFTER the horizon ends
   *     (drives terminal value). Starting at the horizon end avoids double-counting
   *     today's PV, which the DP forward pass already credits via pvWPerSlot.
   *
   * @returns {number} net surplus in kWh.
   */
  static sumPvNetWindow(pvForecast, startMs, endMs, maxChargePowerW, consumptionFn = null) {
    if (!Array.isArray(pvForecast)) return 0;
    let netWh = 0;
    for (const { timestamp, pvPowerW } of pvForecast) {
      const slotMs = new Date(timestamp).getTime();
      if (slotMs <= startMs || slotMs > endMs) continue;
      const consW = consumptionFn ? (consumptionFn(new Date(timestamp)) ?? 0) : 0;
      netWh += Math.min(maxChargePowerW, Math.max(0, pvPowerW - consW));
    }
    return Math.round(netWh / 100) / 10;
  }

  /**
   * PV spread-band: discount each slot's PV by its cross-model disagreement
   * (spreadFrac = ensemble std/mean) for conservative discharge-cap sizing.
   * spreadFrac 0 (models agree, incl. the predictable dawn/dusk ramp) → identity.
   * Never raises PV; clamped ≥0. z = conservatism in σ.
   * @param {Array<number>} pvW per-slot PV watts
   * @param {Array<number>} spreadFrac per-slot relative spread (0..1)
   * @param {number} z conservatism in σ
   * @returns {Array<number>} discounted per-slot PV watts (same length)
   */
  static _applyPvSpreadBand(pvW, spreadFrac, z = 1.0) {
    if (!Array.isArray(pvW) || !Array.isArray(spreadFrac)) return pvW;
    return pvW.map((w, t) => Math.max(0, w * (1 - z * (spreadFrac[t] ?? 0))));
  }

  /**
   * PV-headroom gate: true when tomorrow's PV is abundant and confidently forecast
   * enough that an anticipated forced low-SoC grid top-up (lowSocGridTopUp) would
   * never actually fire live — PV refills the battery for free instead. Shared by
   * the reorder-block's topup-avoidance guard (optimization-engine.js) and the
   * live/planning lowSocGridTopUp checks (policy-engine.js) so both agree on when
   * the anticipated top-up is real vs. moot.
   */
  static pvHeadroomGateOpen(pvKwhTomorrow, capacityKwh, refillConfidence) {
    return pvKwhTomorrow >= capacityKwh * 0.9 && refillConfidence >= 0.8;
  }

  /**
   * Price a rolled-out plan in €, over an optional [fromMs, untilMs) window.
   *
   * Lives here rather than in the replay harnesses so the in-app weak-PV shadow and
   * tools/dp-replay-weakpvtie.js score the same way — two copies of an accounting rule drift.
   *
   * Two decisions in here are hard-won, do not "simplify" them:
   *  - the energy that entered the pack is read off the plan's OWN SoC path, not from action
   *    labels. A label set (pvStoreWins || trickle || charge) misses the preserve+PV branch,
   *    which charges for free without setting any of them; that PV was then booked as exported,
   *    with revenue, for energy that never left the house — 2.688 kWh on one 08-15 dump.
   *    See feedback_score_energy_from_soc_path_not_labels.
   *  - a charge is costed on its GRID fraction only; the PV fraction is not bought.
   *
   * @param {Array} slots  — plan slots from _schedule.slots
   * @param {object} o
   * @param {number} o.rte, o.cycleCostPerKwh, o.slotH, o.capacityKwh
   * @param {function} o.exportValueFn — priceSlot => €/kWh actually earned by exporting
   * @param {Array} o.priceSlots — the price slots compute() ran on, same order as `slots`
   * @param {number} [o.fromMs], [o.untilMs] — window bounds, defaults to the whole plan
   * @returns {{eur:number, chKwh:number, disKwh:number, expKwh:number, storedKwh:number, n:number}}
   */
  static scorePlanSlots(slots, {
    rte, cycleCostPerKwh, slotH, capacityKwh, exportValueFn, priceSlots,
    fromMs = -Infinity, untilMs = Infinity,
  }) {
    let eur = 0; let chKwh = 0; let disKwh = 0; let expKwh = 0; let storedKwh = 0; let n = 0;
    for (let i = 0; i < slots.length; i++) {
      const s = slots[i];
      const ts = Date.parse(s.timestamp);
      if (ts < fromMs || ts >= untilMs) continue;
      n++;

      const k = s.actionKwh || 0;
      if (k) {
        if (s.action === 'charge') {
          eur -= k * s.price * (1 - (s.pvCoverage ?? 0)) + 0.5 * cycleCostPerKwh * k;
          chKwh += k;
        } else if (s.action === 'discharge') {
          eur += k * rte * s.price - 0.5 * cycleCostPerKwh * k;
          disKwh += k;
        }
      }

      const surplusKwh = Math.max(0, (s.pvForecastW || 0) - (s.consumptionW || 0)) / 1000 * slotH;
      if (surplusKwh <= 0) continue;
      // Whatever the SoC path did not absorb left the house.
      const next = slots[i + 1];
      const rise = (next && next.socProjected != null && s.socProjected != null)
        ? Math.max(0, (next.socProjected - s.socProjected) / 100 * capacityKwh) : 0;
      const toBatt = Math.min(surplusKwh, rise);
      const toGrid = surplusKwh - toBatt;
      storedKwh += toBatt;
      expKwh += toGrid;
      eur -= 0.5 * cycleCostPerKwh * toBatt;
      eur += toGrid * exportValueFn(priceSlots[i]);
    }
    return { eur, chKwh, disKwh, expKwh, storedKwh, n };
  }

  /**
   * Value of the SoC still in the pack at the end of the scored window, at what it can
   * realistically fetch: the mean price over the window, derated by RTE and the discharge half
   * cycle. Without this term a plan that simply ends emptier reads as profitable while it only
   * spent stock — see feedback_replay_must_price_residual_soc.
   */
  static residualEur(slots, { capacityKwh, rte, cycleCostPerKwh, fromMs = -Infinity, untilMs = Infinity }) {
    const inWin = slots.filter(s => {
      const ts = Date.parse(s.timestamp);
      return ts >= fromMs && ts < untilMs;
    });
    const last = inWin[inWin.length - 1];
    if (!last || last.socProjected == null) return { kwh: 0, eur: 0, socPct: null };
    const kwh = (last.socProjected / 100) * capacityKwh;
    const priced = inWin.filter(s => s.price != null);
    const meanPrice = priced.reduce((a, s) => a + s.price, 0) / (priced.length || 1);
    return { kwh, eur: kwh * (rte * meanPrice - 0.5 * cycleCostPerKwh), socPct: last.socProjected };
  }

  /**
   * Compute the optimal 24-h schedule via backward-induction DP.
   *
   * @param {Array<{timestamp: string|Date, price: number}>} prices
   *   Hourly price slots sorted ascending (allPrices / next24Hours).
   * @param {number} currentSoc  — current state of charge (0-100 %)
   * @param {number} capacityKwh — usable battery capacity in kWh
   * @param {number} maxChargePowerW   — max charge power in W
   * @param {number} maxDischargePowerW — max discharge power in W
   * @param {Array<{timestamp: string|Date, pvPowerW: number}>} [pvForecast]
   *   Optional per-slot PV power estimate (W). Slots with PV reduce effective
   *   grid-charge cost proportionally — the DP prefers charging during PV hours.
   * @param {number|null} [rte]
   *   Round-trip efficiency override (0–1). Falls back to this.RTE when null.
   * @param {Array<number>|null} [consumptionWPerSlot]
   *   Expected house consumption per slot in W. Feeds the discharge power cap (battery
   *   never discharges faster than "nul op de meter" allows) and the PV-coverage split;
   *   discharge value itself is always priced at the full retail price — the battery
   *   never actively exports, so exportVal never applies to discharge.
   * @param {number} [minDischargePrice]
   *   Minimum price (€/kWh) at which discharge is allowed. Slots below this threshold
   *   are treated as discharge-blocked so the DP never schedules discharge there.
   *   Defaults to 0 (no constraint). Must match the policy-engine's min_discharge_price setting.
   */
  compute(prices, currentSoc, capacityKwh, maxChargePowerW, maxDischargePowerW, pvForecast, rte = null, consumptionWPerSlot = null, minDischargePrice = 0, consumptionMargin = 1.0, pvKwhTomorrow = 0, terminalPvKwhTomorrow = pvKwhTomorrow, pvCloudFactor = 1.0, refillConfidence = 1.0, pvTimingRobust = false, maxChargePrice = 0) {
    if (!prices || prices.length === 0 || !capacityKwh || capacityKwh <= 0) return;
    // Broken price feed (parse anomaly → null/NaN price) must not reach the DP:
    // a null price compares as 0, so the DP plans grid charging on "free" energy.
    // Refuse the whole horizon; the previous schedule stays active until a clean fetch.
    if (prices.some(p => !Number.isFinite(p?.price))) return;

    const N = prices.length;
    // Auto-detect slot duration from timestamps (supports both 1h and 15-min data)
    const slotH = (prices.length >= 2)
      ? (new Date(prices[1].timestamp) - new Date(prices[0].timestamp)) / 3_600_000
      : 1;

    const effectiveRte    = (rte != null && rte > 0.3 && rte <= 1) ? rte : this.RTE;
    const cycleCostPerKwh = this.cycleCostPerKwh ?? 0;
    // PV-headroom: when true, an anticipated forced grid top-up would never actually
    // fire live (PV refills for free instead) — see pvHeadroomGateOpen doc comment.
    const pvHeadroomOpen  = OptimizationEngine.pvHeadroomGateOpen(pvKwhTomorrow, capacityKwh, refillConfidence);

    // Diagnostic only (no behaviour): how often does each gate that still assumes
    // "tomorrow's PV arrives for free" actually hold over the horizon? Family B of
    // project_dp_saldering_assumptions_inventory_0824. Filled here, in the post-DP loop
    // below and in _runBackwardDP; read by tools/dp-familyB-count.js.
    this._gateB = !this.gateBCount ? null : {
      N, pvKwhTomorrow, capacityKwh,
      b3_pvHeadroomOpen: pvHeadroomOpen,
      b2_pvSaturatesAhead: 0,
      b8_cheaperPvAhead: 0, b8_blockedStore: 0,
      b5_pvAbundant: 0,
      b6_reserveAddG: 0, b6_reserveSlots: 0,
      b6_refillRawKwh: 0, b6_eveningNeedKwh: 0,
      b1_pvKwhFromT0: 0, b1_pvKwhTomorrowPart: 0,
    };

    // ── SoC grid setup ─────────────────────────────────────────────────────────
    const GRID_TOTAL = GRID * 100;
    const minSocG    = Math.round(this.minSoc * GRID);
    const maxSocG    = Math.round(this.maxSoc * GRID);

    // Pre-compute per-slot PV coverage (0–1): fraction of charge power covered by PV SURPLUS.
    // Net surplus = max(0, pvW − consW): PV first serves house load; only the remainder
    // enters the battery (zero_charge_only). Using raw pvW would overstate free charge.
    // Slots with a negative import price are planned with the inverter switched off
    // (lib/curtailment.js): the grid pays per kWh drawn, so producing at all costs
    // money. Zeroing pvW here is the single channel for that — every downstream PV
    // aggregate (pvKwhFromT, pvSaturatesAhead, pvAbundant, refillConfidence,
    // pvWForDischarge) reads pvWPerSlot, so none of them counts on PV that will not
    // be there. Runs once per slot in this map, never inside the socG loop.
    const pvIndex = this._buildPvIndex(pvForecast);
    const pvWPerSlot = [];
    const pvCoverage = prices.map((p, t) => {
      const pvW   = (this.curtailmentAvailable && fullCurtailSlot(p))
        ? 0
        : this._getPvForSlot(pvIndex, new Date(p.timestamp).getTime());
      const consW = Math.max(50, Array.isArray(consumptionWPerSlot) && consumptionWPerSlot[t] != null
        ? consumptionWPerSlot[t] : 50); // 50W baseload floor (unlearned and zero-learned slots)
      pvWPerSlot.push(pvW);
      const raw = Math.min(1, Math.max(0, pvW - consW) / maxChargePowerW);
      return raw * (pvCloudFactor ?? 1.0);
    });
    // Per-slot ensemble spread (std/mean) for the discharge-cap spread-band. Rides on the
    // pvForecast slots from weather-forecaster; null when forecast carries no spread.
    const pvSpreadPerSlot = pvTimingRobust
      ? prices.map(p => this._getPvSpreadForSlot(pvIndex, new Date(p.timestamp).getTime()))
      : null;

    // Remaining fraction of the current slot: when recomputing mid-slot the DP must
    // model only the remaining time, otherwise it overestimates the benefit of preserve
    // (treats a partial slot as a full 0.8 kWh charging opportunity, biasing it to defer
    // charging to the next slot even when that slot is only marginally better).
    const firstSlotMs    = new Date(prices[0].timestamp).getTime();
    const slotDurationMs = slotH * 3_600_000;
    const slot0RemainingFrac = Math.max(0.01, Math.min(1.0,
      (firstSlotMs + slotDurationMs - Date.now()) / slotDurationMs));

    const { dp, policy, chargeSocDeltaG, perSlotDischargeSocDeltaG, chargeKwhFull, pvStrongCoverage,
            pvGainCoverage, slot0ChargeSocDeltaG, slot0ChargeKwhFull, reserveFloorG, effectiveDischargePowerW, terminalFactor,
            pvKwhFromT, storablePrefix, eveningNeedKwh, lastStrongPv, topupFiringSlots } =
      this._runBackwardDP(N, prices, pvCoverage, consumptionWPerSlot, slotH,
        capacityKwh, maxChargePowerW, maxDischargePowerW,
        effectiveRte, cycleCostPerKwh, this.exportPriceRatio ?? 1.0,
        minDischargePrice, maxSocG, minSocG, consumptionMargin, pvKwhTomorrow,
        slot0RemainingFrac, pvWPerSlot, terminalPvKwhTomorrow, refillConfidence, pvTimingRobust, pvSpreadPerSlot, maxChargePrice, currentSoc);

    const initialSocG     = Math.max(0, Math.min(GRID_TOTAL, Math.round(currentSoc * GRID)));
    const projectedProfit = dp[initialSocG] ?? 0;

    // ── Forward pass: trace the optimal path from currentSoc ──────────────────
    const slots = [];
    const ACTIONS = ['preserve', 'charge', 'discharge', 'standby'];
    let socG = initialSocG;

    // Today-only profit: revenue from discharge − cost of grid charge, same day (Amsterdam).
    // Excludes terminal value and tomorrow slots — makes tracking comparable to cycle_history.
    const todayStr = new Date().toLocaleString('en-CA', { timeZone: 'Europe/Amsterdam' }).slice(0, 10);
    if (this._gateB) {
      // B1: how much of the free-PV suffix sum the gates read at t=0 sits past the day edge.
      // Derived from the returned suffix array itself, so no second copy of the PV formula.
      // Day edge from slot 0, not the wall clock — replayed dumps must split on their own day.
      const dayOf = p => new Date(p.timestamp)
        .toLocaleString('en-CA', { timeZone: 'Europe/Amsterdam' }).slice(0, 10);
      const day0 = dayOf(prices[0]);
      const firstTomorrow = prices.findIndex(p => dayOf(p) !== day0);
      this._gateB.b1_pvKwhTomorrowPart = firstTomorrow < 0 ? 0 : (pvKwhFromT[firstTomorrow] ?? 0);
    }
    let todayProjectedProfit = 0;

    // Suffix-max of future positive prices — used to approximate _pvStoreWins per slot.
    // When max_future × RTE > current price, the runtime policy will charge from PV surplus
    // even if the DP chose standby (export). We simulate this so the planning display matches
    // actual behaviour (the DP backward pass is unchanged).
    const suffixMaxPrice = new Array(N).fill(0);
    for (let k = N - 2; k >= 0; k--) {
      const p = prices[k + 1]?.price ?? 0;
      suffixMaxPrice[k] = Math.max(p > 0 ? p : 0, suffixMaxPrice[k + 1]);
    }
    // Highest price anywhere in the horizon — the reference the terminal value itself is built
    // on (see the terminal block in _runBackwardDP), reused by the charge repayability test so
    // energy meant for after the horizon is not judged against in-horizon prices alone.
    const horizonMaxPrice = Math.max(prices[0]?.price > 0 ? prices[0].price : 0, suffixMaxPrice[0] ?? 0);
    // The runtime grid-charge ceiling each slot will meet when it is current: chargeCeiling()
    // from that slot's own start, with the runtime's RTE rule (effectiveRte, not this.RTE's
    // 0.3-1 window). Emitted per slot so the planning mapper judges with the same number.
    // Where the 24h window runs past the horizon the runtime will know prices this horizon does
    // not, so the value is only a lower bound (more prices can only raise the max) and the gate
    // gives no verdict there — the DP's charge may rest on the terminal value.
    const ceilingRte = effectiveRteOf(rte, this.RTE);
    const lastMs = new Date(prices[N - 1].timestamp).getTime();
    const ceilingWindowInHorizon = prices.map(p => new Date(p.timestamp).getTime() + 24 * 3600_000 <= lastMs);
    const ceilingAt = prices.map(p => chargeCeiling(prices, new Date(p.timestamp).getTime(),
      ceilingRte, cycleCostPerKwh, this.staticMaxChargePrice)?.ceiling ?? this.staticMaxChargePrice);
    // The store-vs-export value below counts published prices only (knownPrice in
    // price-formulas.js): estimated slots stay in suffixMaxPrice for the charge repayability
    // test and the terminal, but a PV kWh is not banked against a peak nobody has published.
    const knownSuffixMaxPrice = new Array(N).fill(0);
    for (let k = N - 2; k >= 0; k--) {
      const p = knownPrice(prices[k + 1]);
      knownSuffixMaxPrice[k] = Math.max(p > 0 ? p : 0, knownSuffixMaxPrice[k + 1]);
    }
    // Trickle-capped suffix max: same as knownSuffixMaxPrice but resets to 0 at pvStrong slots.
    // PV-strong hours refill the battery independently — trickle energy stored before them
    // cannot reach high-price slots beyond the saturation point (those kWh come from PV).
    // Without this cap the trickle check picks up tomorrow's peak price even when tomorrow's
    // PV will fill the battery anyway, making today's trickle appear more valuable than it is.
    const trickleSuffixMaxPrice = new Array(N).fill(0);
    for (let k = N - 2; k >= 0; k--) {
      if (pvCoverage[k + 1] >= pvStrongCoverage) {
        trickleSuffixMaxPrice[k] = 0;
      } else {
        const p = knownPrice(prices[k + 1]);
        trickleSuffixMaxPrice[k] = Math.max(p > 0 ? p : 0, trickleSuffixMaxPrice[k + 1]);
      }
    }
    // Suffix-min of future pvStrong slot prices. When a cheaper pvStrong slot is ahead,
    // the battery will be refilled for free at that slot — overriding a DP standby decision
    // to preserve/charge at the current (more expensive) pvStrong slot is suboptimal.
    const minFuturePvStrongPrice = new Array(N).fill(Infinity);
    for (let k = N - 2; k >= 0; k--) {
      const nextIsPvStrong = pvCoverage[k + 1] >= pvStrongCoverage;
      const nextPrice = prices[k + 1]?.price ?? 0;
      const nextCandidate = (nextIsPvStrong && nextPrice > 0) ? nextPrice : Infinity;
      minFuturePvStrongPrice[k] = Math.min(nextCandidate, minFuturePvStrongPrice[k + 1]);
    }
    // Suffix-min of the EXPORT value over future pvStrong slots. Needed only where the store
    // value is clamped to zero or below (trickle cap binding, or wear exceeding a thin cap):
    // storing is then purely about dodging a negative export price, and `storeValue > exportVal`
    // degenerates — every slot with exportVal < 0 clears it, so the gate can say "store" but
    // never "store HERE rather than there", and the forward pass fills at the first PV slot
    // instead of the one carrying the deepest penalty. This restores the ordering.
    // Inert under saldering: there exportVal === price and the gate already requires price > 0,
    // so a clamped (≤ 0) store value can never beat it and the extra term never binds.
    const minFuturePvStrongExport = new Array(N).fill(Infinity);
    for (let k = N - 2; k >= 0; k--) {
      const nextCandidate = pvCoverage[k + 1] >= pvStrongCoverage
        ? this._disposalValue(prices[k + 1]) : Infinity;
      minFuturePvStrongExport[k] = Math.min(nextCandidate, minFuturePvStrongExport[k + 1]);
    }
    // Post-saldering the deferral question below (cheaperPvAhead) changes shape twice over.
    // Storing PV costs the forgone EXPORT revenue, not the retail price — under saldering those
    // are the same number, which is why the retail comparison held. And a PV slot on the far side
    // of the peak is not an alternative at all: the pack discharges INTO that peak and has room
    // for both, so the two kWh never compete for the same cell. Window each slot's candidates to
    // (t, nextPeakIdx[t]] and price them in export value.
    // One backward pass: a new maximum at k+1 becomes the window edge and resets the running min.
    const nextPeakIdx = new Int32Array(N);
    const minPvStrongExportToPeak = new Array(N).fill(Infinity);
    if (N > 0) {
      nextPeakIdx[N - 1] = N - 1;
      let peak = N - 1;
      let runMin = Infinity;
      for (let k = N - 2; k >= 0; k--) {
        if ((prices[k + 1]?.price ?? 0) >= (prices[peak]?.price ?? 0)) {
          peak = k + 1;
          runMin = Infinity;
        }
        nextPeakIdx[k] = peak;
        if (pvCoverage[k + 1] >= pvStrongCoverage) {
          runMin = Math.min(runMin, this._disposalValue(prices[k + 1]));
        }
        minPvStrongExportToPeak[k] = runMin;
      }
    }

    // _pvStoreWins is suppressed at runtime when strongly negative prices are coming.
    // A negative-price slot only helps THIS evening's coverage if it's reachable before
    // the evening tail starts — one scheduled after lastStrongPv can't refill the battery
    // in time for tonight's peak, so it must not suppress the override (live gap
    // 2026-07-01: a negative slot anywhere in the full 48h horizon — even tomorrow —
    // blocked charging regardless of tonight's coverage risk).
    const strongNegWindow = lastStrongPv >= 0 ? lastStrongPv + 1 : N;
    const hasFutureStrongNeg = prices.slice(0, strongNegWindow).some(p => (p.price ?? 0) < -0.10);

    const tcDebug = this._trickleCapDebug = {
      flag: this.trickleCapSat, nSlots: 0, nCapZero: 0, nCapZeroSaturating: 0, nDisplacementFlip: 0,
      nActionWouldFlip: 0, firstFlipT: null,
      posFlag: this.trickleCapPos, nCapPos: 0, nCapPosDropped: 0, firstDropT: null,
    };

    const repayDebug = this._chargeRepayDebug = {
      flag: this.chargeRepayGate, wouldFire: 0, kwh: 0, worstShortfall: 0, worstAt: null,
    };

    for (let t = 0; t < N; t++) {
      const code  = policy[t][socG];
      const price = prices[t].price;
      let action  = ACTIONS[code];
      // Which layer owns this slot's action. Starts at the backward DP's own policy and is
      // restamped by every override below and by the post-DP passes. Without it the decision
      // trace compares the DP's t=0 values against an action a later pass may have rewritten,
      // and calls the difference "divergence" — attributing a pass's choice to the DP.
      let actionSrc = ACTION_SRC.DP;

      // Runtime store value (mirrors policy-engine _pvStoreValue): the trickle-capped suffix max.
      // A far price peak BEYOND a pvStrong refill is served by free PV later, so storing now is
      // not worthwhile — the cap drops it. Fall back to the uncapped suffix max only when the cap
      // zeroes out, matching the runtime fallback. Using the uncapped value here projected SoC
      // rising ("battery fills") on slots the runtime actually exports, so plan diverged from reality.
      // Cycle cost nets off the round trip here too, or this overlay would keep overriding
      // to 'preserve' on spreads the runtime gate now rejects — see storeValue() in
      // price-formulas.js. This is a boolean action override on the forward pass, not a value
      // term: the backward DP's own cycle cost (vCharge/vPreserve, halves) lives in dp[] and
      // is untouched, so nothing is double-counted.
      // Branch on the RAW cap (is the trickle cap meaningful at all?), then net cycle cost
      // once — netting first would flip the branch as soon as wear exceeds a thin cap value.
      //
      // Battery room now, and the free PV still reachable from the next slot on. Hoisted
      // above the store-value branch because the saturation test below needs them; they are
      // also the inputs to eveningCoverageAtRisk further down (unchanged use).
      const currentKwh = (socG / GRID / 100) * capacityKwh;
      const usableSpanKwh = ((maxSocG - minSocG) / GRID_TOTAL) * capacityKwh;
      // Storable PV only (see the saturation scan below): weak PV never enters the cell, so
      // counting it made the pack look fillable and the evening net below never fired.
      const futurePvHeadroomKwh = Math.min(usableSpanKwh - currentKwh, storablePrefix[N] - storablePrefix[t + 1]);
      // The zeroed trickle cap asserts that a downstream pvStrong slot refills the battery,
      // making anything stored now redundant. That assertion is never checked: with a small
      // surplus or a large battery the later peak IS still reachable, and the unconditional
      // fallback to the uncapped suffix max then inverts the cap — the harder it bites, the
      // HIGHER the store value it yields. Test the assertion instead: honour a zeroed cap only
      // when free PV ahead actually covers the remaining room. Behind trickleCapSat (default
      // on) — with the flag off this reduces to the previous unconditional fallback, which is
      // the non-monotone shape described at the flag's declaration.
      const roomKwh          = Math.max(0, usableSpanKwh - currentKwh);
      // WHERE the PV ahead fills the room matters, not only whether it does before the horizon
      // ends: pvKwhFromT is a suffix sum to the end, so tomorrow's block "filled" the pack while
      // tonight's peak still lay between now and that block, and the cap zeroed a kWh that peak
      // could have used (live 2026-09-15 13:00Z: €0.209 exported at SoC 20%, €0.461 at 19:45).
      // satIdx is the slot where the PV from t+1 on first covers the room; reachPrice is the best
      // price the pack can still serve before then — non-pvStrong slots only, the same exclusion
      // trickleSuffixMaxPrice makes, since a strong slot's own PV covers it. Never saturating
      // keeps the uncapped suffix max, as before. Forward pass only, one scan per slot.
      let satIdx = -1;
      let reachPrice = 0;
      // Dearest disposal value among the strong slots up to the fill point — see
      // dp_store_displacement at the constructor.
      let dispExport = -Infinity;
      for (let s = t + 1; s < N; s++) {
        if (pvCoverage[s] < pvStrongCoverage) {
          const p = knownPrice(prices[s]);
          if (p > reachPrice) reachPrice = p;
        } else {
          dispExport = Math.max(dispExport, this._disposalValue(prices[s]));
        }
        // Storable PV only: weak slots (< pvStrongCoverage) never enter the cell, so counting them
        // promised a fill the plan does not make (live 2026-09-24: 15:00 charge cancelled on weak
        // PV "filling" the pack, 15:15 then grid-charged at a higher price).
        if (storablePrefix[s + 1] - storablePrefix[t + 1] >= roomKwh) { satIdx = s; break; }
      }
      const pvSaturatesAhead = satIdx >= 0;
      if (!pvSaturatesAhead) reachPrice = knownSuffixMaxPrice[t];
      const wouldBind        = trickleSuffixMaxPrice[t] <= 0 && pvSaturatesAhead;
      const capBinds         = this.trickleCapSat && wouldBind;
      // A POSITIVE cap carries the same unchecked assertion, and there the fallback is not even
      // available: the capped price is taken as-is, so a peak beyond the reset slot is dropped
      // however unreachable that reset actually makes it. Same test, same answer — free PV ahead
      // must really cover the remaining room before the cap is honoured. Behind trickleCapPos;
      // off, this reduces to the previous unconditional `trickle > 0 → trickle`.
      const capHonoured = !this.trickleCapPos || pvSaturatesAhead;
      // With a flag on, the store is priced at reachPrice (the uncapped suffix max when nothing
      // saturates); with it off, the branch keeps its previous unconditional value.
      const rawStorePrice = trickleSuffixMaxPrice[t] > 0
        ? (this.trickleCapPos ? reachPrice : trickleSuffixMaxPrice[t])
        : (this.trickleCapSat ? reachPrice : knownSuffixMaxPrice[t]);
      const baseStoreValue = storeVal(rawStorePrice, effectiveRte, cycleCostPerKwh);
      const dispStoreValue = pvSaturatesAhead && dispExport > -Infinity
        ? Math.max(baseStoreValue, dispExport) : baseStoreValue;
      const storeValue  = this.storeDisplacement ? dispStoreValue : baseStoreValue;
      const exportValT  = this._disposalValue(prices[t]);
      const pvStoreBeatsExport = storeValue > exportValT;
      if (tcDebug && (dispStoreValue > exportValT) !== (baseStoreValue > exportValT)) {
        tcDebug.nDisplacementFlip++;
      }
      // Store value at or below zero means the kWh is not worth holding on its own merits —
      // the only gain left is dodging a negative export price. That gain is largest at the
      // slot with the deepest penalty, so defer to a later pvStrong slot that beats this one,
      // but only while free PV ahead still fills the room the deferral leaves open
      // (pvSaturatesAhead, same test the trickle cap uses) — otherwise deferring costs volume.
      const deeperExportPenaltyAhead = storeValue <= 0
        && minFuturePvStrongExport[t] < exportValT - 1e-9
        && pvSaturatesAhead;

      // Standby + strong PV surplus: storing beats exporting → runtime charges from PV.
      // Override action to 'preserve' so buildPlanningSchedule shows zero_charge_only.
      // Exception: when a cheaper pvStrong slot follows, the DP correctly prefers to export
      // now and charge for free later — don't override that decision.
      // Require the future slot to be meaningfully cheaper (mirrors pvDelayMin's 1.30x/€0.03
      // threshold in policy-engine.js) — a bare `<` re-defers on every trivial cent-dip along a
      // falling duck-curve, chaining deferrals from morning to the price trough and squeezing the
      // charge window down to whatever PV is left once it's already fading (live 2026-07-01 bug:
      // battery stayed at 2-3% SoC 09:00-17:00 despite 2-2.5kW PV surplus being exported).
      // Under asymmetric_2027 the same question is asked in export value, and only of the slots
      // that actually compete for this cell: those at or before the peak that prices the store
      // value (see nextPeakIdx above). The third leg is the honest version of the
      // eveningCoverageAtRisk net below — not "does the evening work out", but "does the PV left
      // in that window still fill the room the deferral leaves open". Live 2026-08-24 14:00Z:
      // deferring to the NEXT DAY's PV block cost the pack 22pp that the same plan then drained
      // to 6.6% by 22:45 and bought back at EUR0.30-0.33.
      // Saldering needs the same third leg: its candidate scan runs to the end of the horizon, so
      // it deferred to tomorrow's PV block on price alone (live 2026-09-25 10:15Z: SoC 0, EUR0.207
      // exported against a next-day EUR0.152 while only 2.22 of 2.69 kWh could still be stored
      // before tonight's peak).
      const deferWindowPvKwh = Math.max(0, storablePrefix[nextPeakIdx[t] + 1] - storablePrefix[t + 1]);
      const cheaperPvAhead = this.tariffModel === 'asymmetric_2027'
        ? (pvCoverage[t] >= pvStrongCoverage
          && minPvStrongExportToPeak[t] < Infinity
          && exportValT > minPvStrongExportToPeak[t] * 1.30
          && exportValT - minPvStrongExportToPeak[t] >= 0.03
          && deferWindowPvKwh >= roomKwh)
        : (pvCoverage[t] >= pvStrongCoverage
          && minFuturePvStrongPrice[t] < Infinity
          && price > minFuturePvStrongPrice[t] * 1.30
          && price - minFuturePvStrongPrice[t] >= 0.03
          && deferWindowPvKwh >= roomKwh);
      // Safety net: even a "meaningfully cheaper" future slot isn't worth deferring for if
      // waiting risks not having enough energy left for the evening's actual (learned) need.
      // eveningNeedKwh is the post-PV-window energy demand at eligible prices (same window
      // the reserve floor uses); futurePvHeadroomKwh is the storable free-PV headroom still reachable.
      // Cap the need at what the battery could ever hold: futurePvHeadroomKwh is already a
      // min() against the remaining room, so the left side can never exceed usableSpanKwh. Left
      // uncapped, an evening need larger than the battery makes this fire on every slot and
      // permanently disables cheaperPvAhead — measured on 24 real dp-input dumps: need 2.57–3.25
      // kWh against a 2.69 kWh span, 182 of 198 deferrals overridden. The question here is
      // whether the remaining PV still fills the battery (same question as pvSaturatesAhead
      // above), not whether the evening ends up fully covered — it cannot be, at that size.
      const eveningCoverageAtRisk = eveningNeedKwh > 0
        && (currentKwh + futurePvHeadroomKwh) < Math.min(eveningNeedKwh, usableSpanKwh);
      let pvStoreWins = false;
      if (!this.pvStoreDpOwned
          && code === 3 && !hasFutureStrongNeg && pvCoverage[t] >= pvStrongCoverage && price > 0 && pvStoreBeatsExport
          && !deeperExportPenaltyAhead
          && (!cheaperPvAhead || eveningCoverageAtRisk)) {
        action = 'preserve';
        actionSrc = ACTION_SRC.PV_STORE;
        pvStoreWins = true;
      }
      if (this._gateB) {
        if (pvSaturatesAhead) this._gateB.b2_pvSaturatesAhead++;
        if (cheaperPvAhead) this._gateB.b8_cheaperPvAhead++;
        // The one that costs money: every other leg of the store test passed, and only
        // cheaperPvAhead (unblocked by the evening net) turned the store into an export.
        if (cheaperPvAhead && !eveningCoverageAtRisk && !pvStoreWins
            && code === 3 && !hasFutureStrongNeg && pvCoverage[t] >= pvStrongCoverage
            && price > 0 && pvStoreBeatsExport && !deeperExportPenaltyAhead) {
          this._gateB.b8_blockedStore++;
        }
      }
      // Weak PV trickle: standby + net surplus below pvStrong threshold.
      // Use trickleSuffixMaxPrice (not suffixMaxPrice) so prices beyond the first pvStrong
      // saturation slot are excluded — those slots are served by free PV, not today's trickle.
      // Same round trip as pvStoreBeatsExport above, so the same wear applies — see storeValue()
      // in price-formulas.js. Without this the branch kept charging on spreads the store-vs-export
      // gate 30 lines up already rejected (live 2026-08-03: trickled at €0.269-0.276 while the
      // same plan exported at €0.296). No fallback to the uncapped suffix max here — a zeroed cap
      // means a downstream pvStrong refill serves those slots, which is what weakReachable covers.
      // With trickleCapPos the positive cap is priced at reachPrice above, which falls BELOW the cap
      // when weak PV alone fills the pack before the next pvStrong slot. Never let this copy stay
      // higher than that — two values for one question traded a trickle at a loss (invariant 48).
      // Only lowered: raising it would let a trickle undo a cheaperPvAhead deferral on a strong slot.
      const pvStoreValue2 = (this.trickleCapPos && trickleSuffixMaxPrice[t] > 0)
        ? Math.min(storeVal(trickleSuffixMaxPrice[t], effectiveRte, cycleCostPerKwh), storeValue)
        : storeVal(trickleSuffixMaxPrice[t], effectiveRte, cycleCostPerKwh);
      const _exportVal = exportValT;
      // trickleSuffixMaxPrice resets to 0 at a downstream pvStrong slot, assuming that refill
      // saturates the battery so a later peak is unreachable. For a WEAK slot (cov < pvStrong)
      // the surplus is small and independent of that refill; when the battery still has room
      // (socG < maxSocG) and the uncapped store beats exporting, the peak IS reachable — store
      // the PV-only surplus rather than export it (live 2026-06-01 14:00 bug).
      const weakReachable = pvCoverage[t] > 0 && pvCoverage[t] < pvStrongCoverage
        && socG < maxSocG && storeValue > _exportVal;
      // With weakPvInDp on the backward pass prices this band itself (pvGainCoverage drops to the
      // firmware floor, so vPreserve carries the wear and the forgone export), and this override
      // would be a second decider on a question already answered — the exact divergence CLAUDE.md
      // §Data Source Discipline is about. Suppressed only for the weak band: the strong band's
      // pvStoreWins above is untouched, and below the firmware floor nothing charges either way.
      // dp_pv_store_dp_owned extends the same ownership to the strong band (pvStoreWins is off
      // above), so the trickle branch must not re-store what the DP chose to export there either.
      const weakOwnedByDp = pvCoverage[t] < pvStrongCoverage ? this.weakPvInDp : this.pvStoreDpOwned;
      // Same degeneracy as pvStoreBeatsExport above: at a negative export price a zeroed
      // pvStoreValue2 clears `> _exportVal` on every slot of the block, so without the
      // ordering guard the trickle branch simply inherits the store the gate just declined.
      const trickleWins = (pvStoreValue2 > _exportVal || weakReachable) && !deeperExportPenaltyAhead;
      const pvTrickle = !pvStoreWins && !weakOwnedByDp && trickleWins && code === 3 && pvCoverage[t] > 0;
      if (pvTrickle) { action = 'trickle'; actionSrc = ACTION_SRC.TRICKLE; }

      const pvExportWins = !pvStoreWins && !pvTrickle && code === 3 && pvCoverage[t] > 0;

      // Same store-vs-export question as pvStoreWins above, asked on a CHARGE slot. All three
      // overrides above are gated on `code === 3`, so a charge decision never met the test —
      // it only ever had to clear maxChargePrice. On a slot carrying PV the energy going into
      // the battery is PV that could have been exported instead (saldering: export earns the
      // slot price), so charging only pays when the store value beats it. Restricted to PV
      // slots to mirror the runtime guard `actualPvNow`: without PV this is a pure grid charge
      // and maxChargePrice stays the only ceiling.
      const chargeExportLoses = this.chargeExportGate
        && code === 1 && pvCoverage[t] > 0 && price > 0 && !pvStoreBeatsExport;
      if (chargeExportLoses) { action = 'standby'; actionSrc = ACTION_SRC.PV_EXPORT; }

      // Repayability on a CHARGE slot (chargeUnrepayable, top of file; identical to invariant 52
      // in test/optimizer-properties.test.js).
      // This filters the rolled-out plan; it does not correct the half-cycle round-trip pricing
      // in the backward pass — the pvAbundant waiver stays, removing it measured worse over 52
      // dumps (−€0.036/horizon at the DP's own residual value, −13.4 kWh discharge).
      const unrepayable = code === 1 && chargeUnrepayable(
        price, suffixMaxPrice[t], horizonMaxPrice, effectiveRte, cycleCostPerKwh, terminalFactor);
      if (unrepayable && this.chargeRepayGate) {
        action = 'standby'; actionSrc = ACTION_SRC.UNREPAYABLE;
      }

      // Above the ceiling the runtime will apply at this slot, it refuses the grid charge
      // (policy-engine charge branch) — the plan must not count on it. Negative prices are
      // always charged by the runtime and never exceed a ceiling, so they pass.
      const aboveCeiling = this.chargeCeilingGate && code === 1 && ceilingWindowInHorizon[t] && price > ceilingAt[t];
      if (aboveCeiling) { action = 'standby'; actionSrc = ACTION_SRC.CEILING; }

      // Any of these tests can cancel the charge. Shared so the actionKwh and SoC-advance blocks
      // below stay in step with the action stamped above.
      const chargeCancelled = chargeExportLoses || (unrepayable && this.chargeRepayGate) || aboveCeiling;


      // Shadow counters for the trickle-cap saturation test, over the WHOLE horizon — a
      // t=0-only counter cannot see the midday slots this test is about. wouldBind is
      // flag-independent, so with the flag off these numbers describe what switching it on
      // would change. Both store paths collapse when the cap is honoured (pvStoreValue2 and
      // storeValue both fall to −cycleCost), so a store-ish action at a wouldBind slot is
      // an action that would flip to export.
      // FIRST-ORDER ONLY: this evaluates every slot along the CURRENT SoC trajectory. Turning
      // the flag on moves that trajectory, so downstream slots reach different states and the
      // realised diff is smaller than nActionWouldFlip (06-08 dump: 13 counted, 6 realised).
      // Read it as "slots where the cap would bite", not as a count of plan changes.
      if (tcDebug) {
        tcDebug.nSlots++;
        if (trickleSuffixMaxPrice[t] <= 0) tcDebug.nCapZero++;
        if (wouldBind) {
          tcDebug.nCapZeroSaturating++;
          if (pvStoreWins || pvTrickle) {
            tcDebug.nActionWouldFlip++;
            if (tcDebug.firstFlipT === null) tcDebug.firstFlipT = t;
          }
        }
        // Positive-cap counters. nCapPosDropped is the set of slots where the cap named a price
        // but the PV ahead did not cover the room — the slots this gate re-values upward.
        // Flag-independent in the same sense as wouldBind: pvSaturatesAhead does not read it.
        if (trickleSuffixMaxPrice[t] > 0) {
          tcDebug.nCapPos++;
          if (!pvSaturatesAhead) {
            tcDebug.nCapPosDropped++;
            if (tcDebug.firstDropT === null) tcDebug.firstDropT = t;
          }
        }
      }

      // kWh actually moved by the chosen action this slot — surfaces the slot0-partial-hour
      // vs full-hour quantum (only slot 0 is scaled to the remaining time in the current hour;
      // every other slot buys/sells a full slotH), so a "cheap hour skipped" question can be
      // answered from this log alone instead of an offline DP replay.
      const slotDeltaG  = t === 0 ? slot0ChargeSocDeltaG : chargeSocDeltaG;
      const slotKwhFull = t === 0 ? slot0ChargeKwhFull   : chargeKwhFull;


      // Forced low-SoC grid top-up (mirrors policy-engine lowSocGridTopUp → to_full).
      // The backward pass already values preserve/standby at this state as a forced
      // charge (vForcedCharge override), so the forward projection must take the same
      // SoC step — otherwise the traced path diverges from the valued path and from
      // the runtime, which really does charge. Preserve at negative price is excluded:
      // the runtime preserve branch returns standby there before its top-up check.
      // (At a firing sub-40% state the override ties preserve/standby to the same
      // value and preserve wins the tie, so 'standby'/'trickle' can't actually occur;
      // the standby case is kept for symmetry with the runtime's standby branch.)
      const topupForced = !!(topupFiringSlots?.[t] && socG < TOPUP_THRESH_G
        && ((action === 'preserve' && price >= 0) || action === 'standby'));

      // Preserve + PV where this pass books the free PV into the battery (SoC advance below).
      // Exported on the slot so policy-engine follows a DP preserve as "store" only where the
      // plan itself stores — on a weak-PV preserve the SoC stays flat and the surplus is exported.
      const pvStoredByDp = code === 0 && prices[t].price >= 0
        && (this.weakPvInDp
          ? pvCoverage[t] >= pvGainCoverage
          : (pvCoverage[t] >= pvStrongCoverage && (this.pvStoreDpOwned || pvStoreBeatsExport)));

      let actionKwh = null;
      if (code === 1 && chargeCancelled) {
        actionKwh = null; // cancelled: nothing moves into the battery on this slot
      } else if (code === 1) {
        actionKwh = slotKwhFull * Math.min(slotDeltaG, maxSocG - socG) / slotDeltaG;
      } else if (code === 2) {
        actionKwh = (Math.min(perSlotDischargeSocDeltaG[t], socG - reserveFloorG[t]) / GRID_TOTAL) * capacityKwh;
      } else if (topupForced) {
        actionKwh = slotKwhFull * Math.min(slotDeltaG, maxSocG - socG) / slotDeltaG;
      }

      slots.push({ timestamp: prices[t].timestamp, action, actionSrc, price, exportPrice: prices[t].exportPrice ?? null, socProjected: socG / GRID, pvExportWins,
        consumptionW: Array.isArray(consumptionWPerSlot) ? (consumptionWPerSlot[t] ?? null) : null,
        pvForecastW: pvWPerSlot[t] ?? null,
        pvStoreValue: storeValue,
        pvTrickleMaxValue: trickleSuffixMaxPrice[t] * effectiveRte,
        pvTrickleCapBinds: capBinds,
        pvTrickleCapHonoured: capHonoured,
        pvCoverage: pvCoverage[t],
        // Which layer owns the store-vs-export choice on this slot. True with dp_weak_pv_in_dp on
        // and a weak surplus, or dp_pv_store_dp_owned on and a strong one (name kept from when only
        // the weak band existed): then the backward pass priced the choice itself, so
        // policy-engine must follow `action` here instead of re-deriving it
        // (CLAUDE.md: one decider). Flags off -> always false -> mapper unchanged.
        pvWeakOwnedByDp: weakOwnedByDp,
        cheaperPvAhead: cheaperPvAhead || false,
        deeperExportPenaltyAhead,
        pvStoreWins: pvStoreWins || false,
        pvStoredByDp,
        topupForced,
        chargeCeiling: ceilingAt[t],
        actionKwh });

      const isToday = new Date(prices[t].timestamp)
        .toLocaleString('en-CA', { timeZone: 'Europe/Amsterdam' }).slice(0, 10) === todayStr;

      if (code === 1 && chargeCancelled) {
        // Charge cancelled by the export or repayability test: the PV goes to the grid, so neither SoC nor the
        // projected profit moves. socProjected has one writer — skipping the advance here is
        // what keeps the plotted SoC line on the actions the runtime actually performs;
        // overriding `action` alone left the line rising on slots that never charge.
      } else if (code === 1) {
        if (isToday) {
          const actualDeltaG  = Math.min(slotDeltaG, maxSocG - socG);
          const gridChargeKwh = (actualDeltaG / slotDeltaG) * slotKwhFull * (1 - pvCoverage[t]);
          todayProjectedProfit -= price * gridChargeKwh;
        }
        socG = Math.min(maxSocG, socG + slotDeltaG);
      } else if (code === 2) {
        if (isToday) {
          const actualDeltaG   = Math.min(perSlotDischargeSocDeltaG[t], socG - reserveFloorG[t]);
          const dischargeKwh   = (actualDeltaG / GRID_TOTAL) * capacityKwh;
          todayProjectedProfit += price * dischargeKwh * effectiveRte;
        }
        socG = Math.max(reserveFloorG[t], socG - perSlotDischargeSocDeltaG[t]);
      } else if (topupForced) {
        // Forced grid top-up: same quantum as a charge slot; cost booked like charge
        // (grid fraction only — weak PV covers part of the power at no grid cost).
        if (isToday) {
          const actualDeltaG  = Math.min(slotDeltaG, maxSocG - socG);
          const gridChargeKwh = (actualDeltaG / slotDeltaG) * slotKwhFull * (1 - pvCoverage[t]);
          todayProjectedProfit -= price * gridChargeKwh;
        }
        socG = Math.min(maxSocG, socG + slotDeltaG);
      } else if (pvStoredByDp) {
        // Preserve + PV: the battery charges for free. Which coverage counts is the same
        // threshold the backward pass credited the gain at (pvGainCoverage), so the projected
        // SoC follows the valued path — socProjected has one writer, the DP.
        // With the flag OFF the threshold stays pvStrongCoverage and the store-vs-export test is
        // repeated here, because there the backward pass never priced it: without that repeat the
        // runtime exports the surplus (standby) while the plan projects a charge.
        // With the flag ON vPreserve already carries the forgone export, so repeating the test
        // would be a second decider overruling the one that valued the plan.
        // dp_pv_store_dp_owned drops the repeat for the strong band: there vPreserve has always
        // carried the forgone export, and the runtime follows this preserve (pvWeakOwnedByDp).
        socG = Math.min(maxSocG, socG + Math.round(pvCoverage[t] * slotDeltaG));
      } else if (pvStoreWins || pvTrickle) {
        // pvStoreWins / pvTrickle: simulate free PV charging for accurate SoC projection.
        socG = Math.min(maxSocG, socG + Math.round(pvCoverage[t] * slotDeltaG));
      }
    }
    const finalSocG = socG; // terminal SoC from DP forward pass

    // ── Post-DP: reorder night-window discharge by price ─────────────────────
    // The backward-DP flatten can mis-order discharge when night prices are
    // non-monotone (e.g. 23:00=€0.272 < midnight=€0.278).  After the forward
    // pass, find the first contiguous non-PV block (evening → overnight, until
    // pvCoverage ≥ pvStrongCoverage) and sort eligible discharge slots by price,
    // assigning discharge to the most expensive slots within the battery budget.
    // Total energy used in the window stays within the same budget.
    {
      // Find the overnight non-PV window for discharge reordering. When PV is
      // producing at t=0 (evening run), skip past the remaining PV block to find
      // the night window that starts after PV drops off. The old gate
      // (pvCoverage[0]>0 → wEnd=0) disabled reordering entirely on evening runs,
      // stranding discharge on the cheapest slot instead of the priciest.
      let wStart = 0;
      if ((pvCoverage[0] ?? 0) > 0) {
        // Skip past the current PV block to find where night begins
        while (wStart < N && pvCoverage[wStart] >= pvStrongCoverage) wStart++;
      }
      let wEnd = wStart;
      for (let t = wStart; t < N; t++) {
        if (pvCoverage[t] >= pvStrongCoverage) break;
        if (slots[t].action === 'charge') break;
        wEnd = t + 1;
      }
      const windowLen = wEnd - wStart;
      if (windowLen >= 2) {
        const eligible = [];
        for (let t = wStart; t < wEnd; t++) {
          const effMin = Array.isArray(minDischargePrice) ? (minDischargePrice[t] ?? 0) : minDischargePrice;
          if (slots[t].price >= effMin) eligible.push(t);
        }
        const hasCharge = slots.slice(wStart, wEnd).some(s => s.action === 'charge');
        if (eligible.length >= 2 && !hasCharge) {
          // Peak SoC the forward pass reaches inside the window — the top of any
          // in-window charge or forced top-up (preserve+topupForced) that lifts SoC
          // above initialSocG before the discharge slots. socProjected (line ~401) is
          // set at slot entry, so the peak equals the fully-charged level from which
          // discharge should be budgeted. Budgeting from initialSocG strands that gain,
          // and when the un-flattened DP holds a high end-SoC, dpEndTargetG then starves
          // the discharge budget to a single slot (poging #2 root cause).
          let peakWindowSocG = initialSocG;
          for (let t = wStart; t < wEnd; t++) {
            const sg = Math.round(slots[t].socProjected * GRID);
            if (sg > peakWindowSocG) peakWindowSocG = sg;
          }
          eligible.sort((a, b) => slots[b].price - slots[a].price);
          const rawEndG = wEnd < N ? Math.round(slots[wEnd].socProjected * GRID) : finalSocG;
          const reserveEndG = wEnd > 0 ? reserveFloorG[wEnd - 1] : minSocG;
          const dpEndTargetG = Math.max(rawEndG, reserveEndG);
          // Slots the reserve waived (own price > releasedPeak → reserveFloorG[t] === minSocG)
          // must not inherit the window-end reserve level: that re-imposes exactly the hoarding
          // the waiver exists to prevent. rawEndG is not an independent second cause — it IS the
          // SoC the floor froze (measured on the real 2026-09-08 22:32 dump: reserve on → SoC path
          // 11,11,11…; reserve off → 11,5,5…), so the reserve's own contribution comes off it too.
          const reserveHoldG = Math.max(0, reserveEndG - minSocG);
          const waivedEndG = Math.max(minSocG, rawEndG - reserveHoldG);
          const anyWaived = eligible.some(t => reserveFloorG[t] <= minSocG);
          const waiverOn = !!this.reserveWaiver && anyWaived && reserveHoldG > 0;
          const effFloorG = t => (reserveFloorG[t] > minSocG
            ? Math.max(reserveFloorG[t], dpEndTargetG)
            : Math.max(minSocG, waiverOn ? waivedEndG : dpEndTargetG));
          const assigned = new Set();
          // SoC at window start: for wStart>0 use the DP's projected SoC entering
          // the night window (not initialSocG which is the horizon-start SoC).
          // For wStart==0 the window can contain pre-discharge top-up/charge slots, so
          // (under the arb gate) use the SoC entering the first discharge slot instead
          // of initialSocG — never below initialSocG.
          const windowStartSocG = wStart > 0
            ? Math.round(slots[wStart].socProjected * GRID)
            : (this.flattenArbGate ? peakWindowSocG : initialSocG);
          let remainSocG = windowStartSocG;
          const _rdTrace = []; // SHADOW-DIAG: topup-guard reorder trace
          let _guardKwh = 0, _guardEur = 0; // energy + Σ kWh×(price−cycle) actually discharged WITH guard
          for (const t of eligible) {
            const stopG = effFloorG(t);
            if (remainSocG <= stopG) break;
            // Skip discharge if it drains SoC below 40% and a subsequent lowSocGridTopUp
            // slot would fire a forced grid refill that makes the cycle net-negative.
            // Skipped entirely under PV-headroom: the anticipated top-up would never
            // actually fire live (PV refills for free instead), so there is no real
            // net-negative cycle to guard against.
            if (maxChargePrice > 0 && !pvHeadroomOpen) {
              const socAfterG = Math.max(stopG, remainSocG - perSlotDischargeSocDeltaG[t]);
              if (socAfterG < TOPUP_THRESH_G) {
                let minTopupPrice = Infinity;
                for (let u = t + 1; u < N; u++) {
                  const fp = prices[u].price;
                  if (fp !== null && fp <= maxChargePrice && pvCoverage[u] < pvStrongCoverage) {
                    minTopupPrice = Math.min(minTopupPrice, fp);
                  }
                }
                if (minTopupPrice < Infinity) {
                  const breakEven = (minTopupPrice + cycleCostPerKwh) / effectiveRte;
                  if (slots[t].price < breakEven) {
                    if (_rdTrace.length < 10) _rdTrace.push({ t, p: +slots[t].price.toFixed(3), skip: 'topup', mt: +minTopupPrice.toFixed(3), be: +breakEven.toFixed(3) });
                    continue;
                  }
                }
              }
            }
            assigned.add(t);
            const spentG = remainSocG - Math.max(stopG, remainSocG - perSlotDischargeSocDeltaG[t]);
            _guardKwh += spentG / GRID_TOTAL * capacityKwh;
            _guardEur += (spentG / GRID_TOTAL * capacityKwh) * (slots[t].price - cycleCostPerKwh);
            remainSocG = Math.max(stopG, remainSocG - perSlotDischargeSocDeltaG[t]);
            if (_rdTrace.length < 10) _rdTrace.push({ t, p: +slots[t].price.toFixed(3), skip: 'assign' });
          }
          // SHADOW-DIAG: counterfactual — same budget, priciest-first, WITHOUT the topup guard.
          // Delta = what a future switch-on would gain: the guard both (a) reorders discharge to
          // cheaper slots and (b) can leave budget unspent (SoC held → imported). deltaEur =
          // unguarded − guarded total discharge value (both minus cycle). Log-only, no behaviour change.
          let _unguKwh = 0, _unguEur = 0, _remU = windowStartSocG;
          for (const t of eligible) {
            const stopG = effFloorG(t);
            if (_remU <= stopG) break;
            const spentG = _remU - Math.max(stopG, _remU - perSlotDischargeSocDeltaG[t]);
            _unguKwh += spentG / GRID_TOTAL * capacityKwh;
            _unguEur += (spentG / GRID_TOTAL * capacityKwh) * (slots[t].price - cycleCostPerKwh);
            _remU = Math.max(stopG, _remU - perSlotDischargeSocDeltaG[t]);
          }
          this._reorderDebug = {
            wStart, wEnd, eligibleN: eligible.length,
            maxChargePrice: +(+maxChargePrice).toFixed(3),
            floor0Pct: +(effFloorG(wStart) / GRID).toFixed(1),
            startSocPct: +(windowStartSocG / GRID).toFixed(1),
            gateOpen: pvHeadroomOpen,
            pvTom: +(+pvKwhTomorrow).toFixed(1),
            conf: +(+refillConfidence).toFixed(2),
            guardKwh: +_guardKwh.toFixed(2),
            unguKwh: +_unguKwh.toFixed(2),
            deltaEur: +(_unguEur - _guardEur).toFixed(3), // gross (foregone-export not yet subtracted)
            // Reserve-waiver shadow. Counts only — how many eligible slots the reserve waived and
            // how much budget the window floor withholds from them. No € claim: the number cannot
            // come out negative, so it measures exposure, not gain.
            waiverOn,
            waivedN: eligible.filter(t => reserveFloorG[t] <= minSocG).length,
            waiverKwh: +((Math.max(0, dpEndTargetG - waivedEndG) / GRID_TOTAL) * capacityKwh).toFixed(3),
            trace: _rdTrace,
          };
          let changed = false;
          for (let t = wStart; t < wEnd && !changed; t++) {
            if ((slots[t].action === 'discharge') !== assigned.has(t)) changed = true;
          }
          if (changed) {
            const snapshot = slots.slice(wStart, wEnd).map(s => ({ action: s.action, actionSrc: s.actionSrc, socProjected: s.socProjected, topupForced: s.topupForced }));
            // The trajectory starts at the SoC the battery really has on entering the window, not
            // at windowStartSocG: that is the budget, which under the arb gate already includes
            // the in-window top-ups. Starting the re-sim there and adding those top-ups again
            // below counted them twice and projected SoC the battery never had (live 2026-10-09:
            // 0% real, 20.8% planned from slot 0, 43% after the night top-ups).
            let socGw = wStart > 0 ? Math.round(slots[wStart].socProjected * GRID) : initialSocG;
            // An assigned discharge the real trajectory cannot serve (it sits before the top-ups
            // that funded it in the budget) makes the rewrite infeasible: keep the DP's own plan.
            let infeasible = false;
            for (let t = wStart; t < wEnd; t++) {
              if (assigned.has(t) && socGw <= effFloorG(t)) infeasible = true;
              // Stamp only on a real rewrite: this loop walks the whole window and re-asserts
              // the action on every slot, so stamping unconditionally would credit the reorder
              // with slots it left exactly as the DP had them.
              if (assigned.has(t) && socGw > effFloorG(t)) {
                if (slots[t].action !== 'discharge') slots[t].actionSrc = ACTION_SRC.REORDER;
                slots[t].action = 'discharge';
              } else if (slots[t].action === 'discharge') {
                slots[t].action = 'preserve';
                slots[t].actionSrc = ACTION_SRC.REORDER;
              }
              slots[t].socProjected = socGw / GRID;
              const slotDeltaG = t === 0 ? slot0ChargeSocDeltaG : chargeSocDeltaG;
              // Forced top-up mirror (same condition as the forward pass): the reordered
              // trajectory can hit the sub-40% threshold at a different slot than the
              // original one, and skipping the gain here would understate socGw and
              // false-fire the undershoot rollback below on any window with a topup slot.
              // A slot reassigned to discharge gets no top-up (runtime: discharge hint
              // bypasses the heuristic), so re-derive the flag from the new action.
              const topupF = !!(topupFiringSlots?.[t] && socGw < TOPUP_THRESH_G
                && slots[t].action === 'preserve' && prices[t].price >= 0);
              slots[t].topupForced = topupF;
              if (slots[t].action === 'discharge') {
                socGw = Math.max(effFloorG(t), socGw - perSlotDischargeSocDeltaG[t]);
              } else if (slots[t].action === 'charge') {
                socGw = Math.min(maxSocG, socGw + slotDeltaG);
              } else if (topupF) {
                socGw = Math.min(maxSocG, socGw + slotDeltaG);
              } else if ((slots[t].action === 'trickle' || slots[t].pvStoreWins) && prices[t].price >= 0) {
                // Free-PV gain mirrors the forward pass exactly: only trickle slots
                // (and pvStoreWins preserve, which needs strong coverage and thus can't
                // sit inside this window) bank their surplus. A 'standby' slot exports
                // it — crediting any pvCoverage>0 slot here inflated socGw, let the
                // undershoot rollback below pass plans that really end under
                // dpEndTarget, and projected a SoC rise the runtime never delivers.
                socGw = Math.min(maxSocG, socGw + Math.round(pvCoverage[t] * slotDeltaG));
              }
            }
            // Undershoot rollback must use the SAME target the budget was built on. Left at
            // dpEndTargetG it reverts every waived-slot rewrite (the plan legitimately ends below
            // the reserve level) and the waiver reads as inert — the reorder-rollback trap.
            const dpEndSocG = wEnd < N ? (waiverOn ? waivedEndG : dpEndTargetG) : socGw;
            // Overshoot rollback: the reorder picks WHICH slots discharge, not how much. Slots
            // >= wEnd keep the DP's trajectory, so a rewrite that ends above the DP's own SoC at
            // wEnd (a reserve floor the DP waived, held by the budget bottom) splices a cliff into
            // socProjected on a non-discharge slot (live 2026-10-22: flat 35% to 11:30, then 0%).
            if (infeasible || socGw < dpEndSocG - 1 || (wEnd < N && socGw > rawEndG + 1)) {
              for (let t = wStart; t < wEnd; t++) {
                const si = t - wStart;
                slots[t].action = snapshot[si].action;
                slots[t].actionSrc = snapshot[si].actionSrc;
                slots[t].socProjected = snapshot[si].socProjected;
                slots[t].topupForced = snapshot[si].topupForced;
              }
            }
          }
        }
      }
    }

    // ── Post-DP: eliminate isolated preserve islands in discharge sequences ──
    // Single preserve slot flanked by discharge on both sides with tiny price
    // delta (<5ct) is a DP numerical edge case — override to discharge.
    {
      for (let t = 1; t < N - 1; t++) {
        if (slots[t].action !== 'preserve') continue;
        if (slots[t - 1].action !== 'discharge') continue;
        if (slots[t + 1].action !== 'discharge') continue;
        const effMin = Array.isArray(minDischargePrice) ? (minDischargePrice[t] ?? 0) : minDischargePrice;
        if (slots[t].price < effMin) continue;
        const priceDelta = Math.max(slots[t - 1].price, slots[t + 1].price) - slots[t].price;
        if (priceDelta > 0.01) continue;
        // Budget guard: re-discharging this island consumes one more slot's worth of
        // reserve-floor budget. In a floor-constrained window the priciest-first reorder
        // deliberately holds the CHEAPEST eligible slot; turning it into a discharge here
        // over-commits the window, so the later feasibility sweep clamps an already-assigned
        // (pricier) discharge slot to the floor and strands it. Skip the override when the
        // extra drain would push any later discharge slot below its reserve floor (the slot
        // sits between discharges because it is the held cheap one, not a DP glitch).
        const socDropG = perSlotDischargeSocDeltaG[t];
        let starvesLater = false;
        for (let u = t + 1; u < N; u++) {
          if (slots[u].action !== 'discharge') continue;
          if (Math.round(slots[u].socProjected * GRID) - socDropG < reserveFloorG[u]) { starvesLater = true; break; }
        }
        if (starvesLater) continue;
        slots[t].action = 'discharge';
        slots[t].actionSrc = ACTION_SRC.ISLAND;
        slots[t].topupForced = false; // discharge hint bypasses the top-up heuristic
        const socDrop = perSlotDischargeSocDeltaG[t] / GRID;
        // The floor only limits the drop — never lift a slot that already sits below its own
        // (per-slot) floor. Lifting it spliced a jump into the path: with a zero drop, slots whose
        // floor exceeded their projected SoC rose to that floor while their neighbours did not.
        for (let u = t + 1; u < N; u++) {
          const soc = slots[u].socProjected;
          slots[u].socProjected = Math.min(soc, Math.max(reserveFloorG[u] / GRID, soc - socDrop));
        }
      }
    }

    // ── Post-DP: final feasibility sweep ─────────────────────────────────────
    // A 'discharge' slot whose start SoC sits at the reserve floor has nothing to
    // give — the SoC trajectory already clamps the delta to 0, so the action is a
    // no-op mislabel. This happens when the preserve-island override above extends a
    // discharge run past the available energy, or when the DP assigns more discharge
    // slots than the battery can serve on flat/degenerate prices. Relabel to preserve
    // so the action stays consistent with the projected trajectory.
    for (let t = 0; t < N; t++) {
      if (slots[t].action === 'discharge' && slots[t].socProjected <= reserveFloorG[t] / GRID) {
        slots[t].action = 'preserve';
        slots[t].actionSrc = ACTION_SRC.FEASIBILITY;
      }
      // Same principle for the topupForced label: the forward pass (or reorder re-sim)
      // sets it together with a simulated SoC rise, but the island pass can rewrite the
      // downstream trajectory (floor-clamped drain) and erase that rise. A flag whose
      // next slot no longer sits higher describes a charge the final trajectory doesn't
      // show — clear it so the label stays consistent with the projection.
      if (slots[t].topupForced && t + 1 < N && slots[t + 1].socProjected <= slots[t].socProjected) {
        slots[t].topupForced = false;
      }
    }

    // Path-side half of the topup divergence counter: how many slots the FINAL projection charges
    // via the forced-topup override, after the island/label cleanup above. 0 here means the
    // divergence is inert on this run regardless of what the backward pass priced.
    if (this._flattenDebug) {
      this._flattenDebug.topupPathSlots = slots.reduce((n, s) => n + (s.topupForced ? 1 : 0), 0);
    }

    // Shadow counters for the repayability test, over the WHOLE horizon and over the FINAL plan.
    // Counting inside the forward loop instead overstates it: that loop sees `code === 1`, and
    // the post-DP passes above rewrite part of those slots afterwards (04-08 dumps: 4 hits in the
    // loop, zero charge slots left in the plan). Flag-independent — with the gate off these
    // numbers say what switching it on would change; with it on they must read zero.
    for (let t = 0; t < slots.length; t++) {
      const s = slots[t];
      if (s.action !== 'charge' || !(s.actionKwh > 0) || !(s.price > 0)) continue;
      const cost  = s.price + 0.5 * cycleCostPerKwh;
      const value = Math.max(suffixMaxPrice[t] * effectiveRte - 0.5 * cycleCostPerKwh,
        horizonMaxPrice * 0.8 * effectiveRte * terminalFactor);
      if (cost > value + 0.002) {
        repayDebug.wouldFire++;
        repayDebug.kwh += s.actionKwh;
        if (cost - value > repayDebug.worstShortfall) {
          repayDebug.worstShortfall = cost - value;
          repayDebug.worstAt = s.timestamp;
        }
      }
    }

    this._schedule = { computedAt: Date.now(), projectedProfit, todayProjectedProfit, slots, terminalFactor, terminalPvKwh: terminalPvKwhTomorrow, chargeRepay: repayDebug };

    // Per-slot constraint arrays for the decision trace (device.js:_buildDecisionTrace). References
    // only — these live for the run either way, so keeping them costs no allocation. Stashed HERE
    // and not in _runBackwardDP because that also runs on a probe pass without a real currentSoc
    // (see the initialSocG != null guard around _flattenDebug); that pass must not overwrite the
    // arrays belonging to the plan that actually shipped.
    this._lastDpArrays = { reserveFloorG, effectiveDischargePowerW };

    this._runWeakPvShadow({
      slots, prices, currentSoc, capacityKwh, maxChargePowerW, maxDischargePowerW, pvForecast,
      rte, consumptionWPerSlot, minDischargePrice, consumptionMargin, pvKwhTomorrow,
      terminalPvKwhTomorrow, pvCloudFactor, refillConfidence, pvTimingRobust, maxChargePrice,
      pvCoverage, pvStrongCoverage, slotH, effectiveRte, cycleCostPerKwh, N,
    });
  }

  /**
   * Shadow measurement for dp_weak_pv_in_dp: what would the other setting of that flag have
   * planned, and what is the difference worth? Diagnostic only — nothing here feeds a decision.
   *
   * Two rules this obeys, both the hard way:
   *  - It clones the engine and re-runs the FULL compute(), not a second _runBackwardDP. Scoring
   *    needs socProjected, and that only exists after the forward pass.
   *  - Both plans go through the SAME scorer (scorePlanSlots + residualEur). Comparing the two
   *    dp[] values instead would be meaningless: with the flag on the backward pass prices the
   *    weak band, so the on-run's own dp[] is higher by construction.
   *
   * Skipped when the horizon holds no weak-PV slot (every night run) — nothing could differ —
   * and inside the shadow run itself (_isShadow), which is what stops the recursion. Costs one
   * extra compute() on day runs (~206 ms for the backward pass,
   * project_scenario_dp_cost_measured_0828).
   */
  _runWeakPvShadow(ctx) {
    this._weakPvShadow = null;
    if (this._isShadow || !this.weakPvShadow) return;
    const { slots, prices, pvCoverage, pvStrongCoverage, slotH, effectiveRte, cycleCostPerKwh, N } = ctx;
    const isWeak = c => c > 0 && c < pvStrongCoverage;
    if (!pvCoverage.some(isWeak)) return;

    const shadow = new OptimizationEngine({
      ...this._settingsSnapshot(),
      dp_weak_pv_in_dp: !this.weakPvInDp,
    });
    shadow._isShadow = true;
    shadow.compute(
      prices, ctx.currentSoc, ctx.capacityKwh, ctx.maxChargePowerW, ctx.maxDischargePowerW,
      ctx.pvForecast, ctx.rte, ctx.consumptionWPerSlot, ctx.minDischargePrice,
      ctx.consumptionMargin, ctx.pvKwhTomorrow, ctx.terminalPvKwhTomorrow, ctx.pvCloudFactor,
      ctx.refillConfidence, ctx.pvTimingRobust, ctx.maxChargePrice,
    );
    const shadowSlots = shadow._schedule?.slots || [];
    if (shadowSlots.length !== slots.length) return;

    const scoreOpts = {
      rte: effectiveRte, cycleCostPerKwh, slotH, capacityKwh: ctx.capacityKwh,
      exportValueFn: p => this._disposalValue(p), priceSlots: prices,
    };
    const resOpts = { capacityKwh: ctx.capacityKwh, rte: effectiveRte, cycleCostPerKwh };
    const sBase = OptimizationEngine.scorePlanSlots(slots, scoreOpts);
    const sShad = OptimizationEngine.scorePlanSlots(shadowSlots, scoreOpts);
    const rBase = OptimizationEngine.residualEur(slots, resOpts);
    const rShad = OptimizationEngine.residualEur(shadowSlots, resOpts);

    // Decision scope, measured on the realised plans: the two runs differ in one setting, so a
    // slot that differs IS the decision. nDiff = 0 means this run could not move, and reporting
    // its 0.000 as evidence would be the flat-log trap.
    //
    // Counted on BOTH the action label and the SoC path, because neither alone is the decision:
    //  - 'preserve' covers two different outcomes here. A weak surplus that the battery absorbs
    //    and one that leaves the house are both 'preserve'; only socProjected separates them
    //    (feedback_score_energy_from_soc_path_not_labels). Measured: at export ratio 0.30 the two
    //    plans are label-identical while the shadow ends 7.6 pp higher.
    //  - and the reverse happens too: at ratio 0.90 'preserve' (flat SoC) vs 'standby' is two
    //    labels for the same physics, 0 kWh apart. Label churn is not a decision.
    let nDiffAction = 0;
    let nDiffSoc = 0;
    let nDiff = 0;
    let firstDiffT = null;
    const socStep = (arr, t) => (arr[t + 1]?.socProjected ?? arr[t].socProjected) - arr[t].socProjected;
    for (let t = 0; t < slots.length; t++) {
      const dAct = slots[t].action !== shadowSlots[t].action;
      // 0.05 pp ~ 1.3 Wh on a 2.7 kWh pack: below it the paths are the same plan.
      const dSoc = Math.abs(socStep(slots, t) - socStep(shadowSlots, t)) > 0.05;
      if (dAct) nDiffAction++;
      if (dSoc) nDiffSoc++;
      if (dAct || dSoc) {
        nDiff++;
        if (firstDiffT === null) firstDiffT = t;
      }
    }

    const eurBase = sBase.eur + rBase.eur;
    const eurShadow = sShad.eur + rShad.eur;
    const cons = ctx.consumptionWPerSlot || [];
    const r4 = v => Math.round(v * 1e4) / 1e4;
    this._weakPvShadow = {
      // Which side is which: base is the plan that shipped, shadow is the flag flipped.
      flagOn: this.weakPvInDp,
      nWeakSlots: pvCoverage.filter(isWeak).length,
      nDiff,
      nDiffAction,
      nDiffSoc,
      firstDiffT,
      action0Base: slots[0]?.action ?? null,
      action0Shadow: shadowSlots[0]?.action ?? null,
      eurBase: r4(eurBase),
      eurShadow: r4(eurShadow),
      dEur: r4(eurShadow - eurBase),
      residualBase: r4(rBase.eur),
      residualShadow: r4(rShad.eur),
      socEndBase: rBase.socPct,
      socEndShadow: rShad.socPct,
      // Input coverage. Without it a € difference is not evidence: a flat consumption default
      // has flipped a replay's sign before (2026-07-24/25). And the surplus this flag decides
      // over comes from a Math.max with PREDICTED consumption
      // (project_avg_consumption_w_is_prediction_not_measurement), so the measurement can only
      // exceed the forecast, never contradict it.
      consDistinct: new Set(cons.map(v => Math.round(v * 10))).size,
      consN: cons.length,
      priceN: N,
    };
  }

  /**
   * Compute expected 24h profit for a given battery config WITHOUT modifying _schedule.
   * Safe to call after compute() — live policy decisions are not affected.
   *
   * Used for "what if" analysis (e.g. a second battery with higher capacity/power).
   *
   * @returns {number} Expected gross profit in € for the next 24h horizon, or 0 on error.
   */
  computeExpectedProfit(prices, currentSoc, capacityKwh, maxChargePowerW, maxDischargePowerW, pvForecast, rte = null, consumptionWPerSlot = null, minDischargePrice = 0, consumptionMargin = 1.0, pvKwhTomorrow = 0) {
    if (!prices || prices.length === 0 || !capacityKwh || capacityKwh <= 0) return { profit: 0, selfSufficiencyPct: 0 };

    const N = prices.length;
    const slotH = (prices.length >= 2)
      ? (new Date(prices[1].timestamp) - new Date(prices[0].timestamp)) / 3_600_000
      : 1;

    const effectiveRte    = (rte != null && rte > 0.3 && rte <= 1) ? rte : this.RTE;
    const cycleCostPerKwh = this.cycleCostPerKwh ?? 0;

    const GRID_TOTAL = GRID * 100;
    const minSocG    = Math.round(this.minSoc * GRID);
    const maxSocG    = Math.round(this.maxSoc * GRID);

    // Keep raw pvW per slot for the self-sufficiency forward pass (house supply).
    // pvCoverage uses NET surplus (pvW − consW) so we can't derive raw pvW from it.
    const pvIndex2 = this._buildPvIndex(pvForecast);
    const pvWPerSlot = prices.map(p => ((this.curtailmentAvailable && fullCurtailSlot(p))
      ? 0 // planned inverter-off slot — same mask as compute(), see the note there
      : this._getPvForSlot(pvIndex2, new Date(p.timestamp).getTime())));
    const pvCoverage = pvWPerSlot.map((pvW, t) => {
      const consW = Math.max(50, Array.isArray(consumptionWPerSlot) && consumptionWPerSlot[t] != null
        ? consumptionWPerSlot[t] : 50); // 50W baseload floor (unlearned and zero-learned slots)
      return Math.min(1, Math.max(0, pvW - consW) / maxChargePowerW);
    });

    const { dp, policy, chargeSocDeltaG, perSlotDischargeSocDeltaG, pvStrongCoverage } =
      this._runBackwardDP(N, prices, pvCoverage, consumptionWPerSlot, slotH,
        capacityKwh, maxChargePowerW, maxDischargePowerW,
        effectiveRte, cycleCostPerKwh, this.exportPriceRatio ?? 1.0,
        minDischargePrice, maxSocG, minSocG, consumptionMargin, pvKwhTomorrow);

    const initialSocG = Math.max(0, Math.min(GRID_TOTAL, Math.round(currentSoc * GRID)));
    const profit = dp[initialSocG] ?? 0;

    // Earning capacity of this pack, for scenario comparison only.
    //
    // dp[initialSocG] credits the energy already stored at t=0, and that opening stock
    // scales linearly with pack size (same SoC %, more kWh). Comparing scenarios on it
    // therefore rewards bigger packs for charge they were simply handed — on live data
    // roughly €120/year per extra battery against a claimed gain of €175/year, which
    // dominated the "should I add a battery?" answer.
    //
    // dp[minSocG] is the same pack run from empty: the opening stock is excluded by
    // construction, using the DP's own valuation rather than a hand-rolled price. It is
    // monotone in capacity (a bigger pack starting empty can always emulate a smaller one)
    // and independent of the current SoC, so the comparison no longer drifts as SoC moves.
    //
    // `profit` stays untouched — it is the raw DP value and compute() must keep matching
    // it (optimizer-properties Invariant 11).
    const profitFromEmpty = dp[minSocG] ?? 0;

    // ── Forward pass: compute self-sufficiency % ────────────────────────────
    // Track how much house consumption is covered by PV + battery discharge
    // vs. imported from grid. Battery charge demand is excluded from house load.
    let totalConsKwh     = 0;
    let totalGridImportKwh = 0;
    let socG = initialSocG;

    for (let t = 0; t < N; t++) {
      const consW = Array.isArray(consumptionWPerSlot) && consumptionWPerSlot[t] != null
        ? consumptionWPerSlot[t] : 0;
      const pvW   = pvWPerSlot[t]; // raw PV watts (from inverter; house load served first)
      const code  = policy[t][socG];

      let batterySupplyW = 0;
      if (code === 2) {
        // Discharge: battery supplies up to effectiveDischargePower (already capped by consumption in DP)
        const effectiveDischW = Array.isArray(consumptionWPerSlot) && consumptionWPerSlot[t] != null
          ? Math.min(maxDischargePowerW, consumptionWPerSlot[t])
          : maxDischargePowerW;
        batterySupplyW = effectiveDischW;
      }

      // PV available for house: during charge, part of PV goes to battery
      let pvForHouseW = pvW;
      if (code === 1) {
        // Charge: PV first covers battery demand, rest goes to house
        pvForHouseW = Math.max(0, pvW - maxChargePowerW);
      } else if (code === 0 && pvCoverage[t] >= pvStrongCoverage) {
        // Preserve with strong PV: zero_charge_only — only surplus (pvW − consW) to battery
        const pvToBatteryW = Math.min(maxChargePowerW, Math.max(0, pvW - consW));
        pvForHouseW = Math.max(0, pvW - pvToBatteryW);
      }

      const suppliedW    = pvForHouseW + batterySupplyW;
      const gridImportW  = Math.max(0, consW - suppliedW);

      totalConsKwh       += consW * slotH / 1000;
      totalGridImportKwh += gridImportW * slotH / 1000;

      // Advance SoC (same as compute() forward pass)
      if (code === 1) socG = Math.min(maxSocG, socG + chargeSocDeltaG);
      else if (code === 2) socG = Math.max(minSocG, socG - perSlotDischargeSocDeltaG[t]);
      else if (code === 0 && pvCoverage[t] >= pvStrongCoverage) {
        socG = Math.min(maxSocG, socG + Math.round(pvCoverage[t] * chargeSocDeltaG));
      }
      // code === 3 (standby): socG unchanged
    }

    const selfSufficiencyPct = totalConsKwh > 0
      ? Math.round((1 - totalGridImportKwh / totalConsKwh) * 100)
      : 100;

    return { profit, profitFromEmpty, selfSufficiencyPct };
  }

  /**
   * Backward-induction DP kernel. Returns the dp value array and the policy table.
   * Also returns derived constants needed by the forward pass in compute().
   * Does NOT touch any instance state — fully side-effect-free.
   * @private
   */
  _runBackwardDP(N, prices, pvCoverage, consumptionWPerSlot, slotH,
                 capacityKwh, maxChargePowerW, maxDischargePowerW,
                 effectiveRte, cycleCostPerKwh, exportPriceRatio,
                 minDischargePrice, maxSocG, minSocG, consumptionMargin = 1.0, pvKwhTomorrow = 0,
                 slot0RemainingFrac = 1.0, pvWPerSlot = null, terminalPvKwhTomorrow = pvKwhTomorrow, refillConfidence = 1.0, pvTimingRobust = false, pvSpreadPerSlot = null, maxChargePrice = 0, currentSoc = null, weakPvInDp = this.weakPvInDp) {
    const GRID_TOTAL = GRID * 100;
    // Only used for the debug trace below (what would the real SoC's decision be) —
    // null when the caller (computeExpectedProfit) has no live SoC to trace.
    const initialSocG = currentSoc != null ? Math.max(0, Math.min(GRID_TOTAL, Math.round(currentSoc * GRID))) : null;

    // SoC delta per full charge slot in grid units.
    // RTE losses belong on the discharge side (firmware reports physical SoC).
    // Applying RTE here would make each charge step too small, requiring extra
    // slots to fill — e.g. 5×1h instead of the physical 4×1h at 800W / 2.688 kWh.
    const chargeSocDeltaG = Math.max(1, Math.round(
      (maxChargePowerW / 1000) * slotH * 100 / capacityKwh * GRID
    ));
    const chargeKwhFull = (maxChargePowerW / 1000) * slotH;

    // Slot 0 may cover only a fraction of a full slot when recomputing mid-slot.
    const slot0ChargeSocDeltaG = Math.max(1, Math.round(chargeSocDeltaG * slot0RemainingFrac));
    const slot0ChargeKwhFull   = chargeKwhFull * slot0RemainingFrac;

    // Per-slot effective discharge power: limited by house consumption so the
    // battery doesn't discharge faster than the load can absorb it.
    // The firmware enforces "nul op de meter" — the battery never exports to the grid,
    // so the physical discharge rate is capped by actual house consumption.
    // consumptionMargin inflates the predicted load for a conservative SoC projection
    // (actual consumption is often higher than the learned average, e.g. dishwasher, cooking).
    // consumptionMargin can be a single number (uniform) or an array (per-slot).
    // pvTimingRobust spread-band: discount each slot's PV by its cross-model disagreement
    // (pvSpreadPerSlot = ensemble std/mean) so a time-shifted cloud the models can't agree
    // on doesn't leave the discharge-rate cap under-sized for the peak. Where models agree
    // (spread≈0, incl. the predictable sunrise/sunset ramp) it's a no-op. PV_SPREAD_Z = how
    // many σ of conservatism (1.0 = 1σ). Only the decision uses this; the chart stays p50.
    const PV_SPREAD_Z = 1.0;
    const pvWForDischarge = (pvTimingRobust && Array.isArray(pvWPerSlot) && Array.isArray(pvSpreadPerSlot))
      ? OptimizationEngine._applyPvSpreadBand(pvWPerSlot, pvSpreadPerSlot, PV_SPREAD_Z)
      : pvWPerSlot;
    const effectiveDischargePowerW = prices.map((_, t) => {
      const margin = Array.isArray(consumptionMargin) ? (consumptionMargin[t] ?? 1.20) : consumptionMargin;
      const consumptionW = Array.isArray(consumptionWPerSlot) && consumptionWPerSlot[t] != null
        ? consumptionWPerSlot[t] * margin
        : maxDischargePowerW;
      // Subtract PV from net load: battery only needs to cover consumption not served by PV.
      const pvW  = pvWForDischarge?.[t] ?? 0;
      const netW = Math.max(0, consumptionW - pvW);
      return Math.min(maxDischargePowerW, netW);
    });

    const perSlotDischargeSocDeltaG = effectiveDischargePowerW.map(w =>
      Math.max(0, Math.round((w / 1000) * slotH * 100 / capacityKwh * GRID))
    );
    const perSlotDischargeKwhFull = effectiveDischargePowerW.map(w =>
      (w / 1000) * slotH
    );

    // pvStrong threshold, expressed as a coverage fraction of maxChargePowerW.
    // The quantity is NET PV SURPLUS, because pvCoverage is (pvW - consumptionW) /
    // maxChargePowerW. policy-engine's `pvStrong` gates the same mapper branch on RAW
    // pv (PV_STRONG_RAW_W) — a different quantity that shares the number, not a mirror.
    const pvStrongCoverage = maxChargePowerW > 0 ? PV_STRONG_SURPLUS_W / maxChargePowerW : 0.15;
    // Below which coverage does the firmware not charge from PV at all. Only meaningful with
    // weakPvInDp on; off, the SoC gain still starts at pvStrongCoverage and this is unused.
    const pvChargeFloorCoverage = maxChargePowerW > 0 ? PV_CHARGE_FLOOR_W / maxChargePowerW : 0.09;
    const pvGainCoverage = weakPvInDp ? pvChargeFloorCoverage : pvStrongCoverage;

    // Last strong-PV slot: boundary between the PV window and the evening/night tail.
    // Shared by the reserve floor and by eveningNeedKwh below — one definition of
    // "where the evening tail starts," not two.
    let lastStrongPv = -1;
    for (let t = N - 1; t >= 0; t--) {
      if (pvCoverage[t] >= pvStrongCoverage) { lastStrongPv = t; break; }
    }

    // Pre-compute cumulative PV kWh that can enter the battery from each slot onwards.
    // pvCoverage[t] is clamped to [0,1], so pvCoverage[t] * chargeKwhFull = kWh absorbed.
    // When pvKwhFromT[t+1] >= capacityKwh, any starting SoC at t+1 will be fully replenished
    // by PV before horizon end — the SoC arriving at t+1 becomes irrelevant for future value.
    const pvKwhFromT = new Float64Array(N + 1); // pvKwhFromT[N] = 0 by default
    // storablePrefix[k] = PV over slots [0..k) that the preserve branch will actually store.
    // That branch (pvSocGainG below) requires pvCoverage >= pvStrongCoverage; PV under the
    // threshold never enters the cell, so crediting it as future refill would promise the
    // flatten a recharge the plan itself refuses to make. Traced live 2026-08-19: 1.54 kWh of
    // "refill" across an afternoon whose pvCoverage ran 0.07-0.43 (threshold 0.50) while the
    // planned SoC sat flat at 8.4% — the shift valued a 17% battery as a 74% one and dumped
    // 0.29 kWh at €0.29 while 20:00-20:45 (€0.373-0.393) went unserved.
    const storablePrefix = new Float64Array(N + 1);
    for (let t = 0; t < N; t++) {
      const slotKwh = pvCoverage[t] * (t === 0 ? slot0ChargeKwhFull : chargeKwhFull);
      pvKwhFromT[t] = slotKwh; // suffix-summed in place below
      storablePrefix[t + 1] = storablePrefix[t]
        + (pvCoverage[t] >= pvStrongCoverage ? slotKwh : 0);
    }
    for (let t = N - 1; t >= 0; t--) pvKwhFromT[t] += pvKwhFromT[t + 1];

    // Evening (post-PV) energy need: sum of net consumption at eligible (dischargeable)
    // prices in the tail after the last strong-PV slot. Same window as the reserve floor
    // below — feeds the forward-pass safety net that stops cheaperPvAhead from deferring
    // charging past the point where this need can no longer be covered, and (when
    // dp_cvar_reserve is on) sizes the reserve floor itself.
    let eveningNeedKwh = 0;
    for (let t = lastStrongPv + 1; t < N; t++) {
      // minDischargePrice may be a per-slot array (respect_minmax / shiftwork margins) — index it.
      // A bare `price >= array` coerces the array to a string → NaN → always false → eveningNeedKwh
      // stuck at 0, silently disabling the eveningCoverageAtRisk safety net (battery exported cheap
      // PV instead of storing for the evening). Matches the indexing at lines 414/499/941.
      const effMinDischarge = Array.isArray(minDischargePrice) ? (minDischargePrice[t] ?? 0) : minDischargePrice;
      if (prices[t].price >= effMinDischarge) {
        const margin = Array.isArray(consumptionMargin) ? (consumptionMargin[t] ?? 1.20) : consumptionMargin;
        const consumptionW = Array.isArray(consumptionWPerSlot) && consumptionWPerSlot[t] != null
          ? consumptionWPerSlot[t] * margin
          : 200; // conservative default, matches the effectiveDischargePowerW fallback above
        const pvW = pvWPerSlot?.[t] ?? 0;
        eveningNeedKwh += (Math.max(0, consumptionW - pvW) / 1000) * slotH;
      }
    }

    // Usable SoC span in kWh — one definition for the whole function (the reserve floor,
    // the terminal-value block below and compute():495 all mean the same quantity).
    const usableSpanKwh = ((maxSocG - minSocG) / GRID_TOTAL) * capacityKwh;

    // ── Overnight refill-reserve floor (per-slot) ─────────────────────────────
    // When the PV forecast is uncertain, hold a SoC buffer through overnight non-PV slots
    // that PRECEDE a strong-PV refill window, so the evening peak stays served even if the
    // next day's PV under-delivers vs forecast. Slots after the last strong-PV refill
    // (evening peak) keep minSocG so discharge there is unconstrained. When nothing needs
    // insuring the floor collapses to minSocG → no change.
    const RESERVE_MAX_FRAC = 0.5; // cap: reserve at most 50% of usable span
    const reserveAddG = this.cvarReserve
      ? OptimizationEngine.cvarReserveAddG({
        eveningNeedKwh,
        refillMeanKwh: Math.min(storablePrefix[lastStrongPv + 1], usableSpanKwh),
        usableSpanKwh,
        capacityKwh,
        gridTotal: GRID_TOTAL,
        maxFrac: RESERVE_MAX_FRAC,
      })
      : Math.round((1 - refillConfidence) * RESERVE_MAX_FRAC * (maxSocG - minSocG));
    const reserveFloorG = new Int32Array(N).fill(minSocG);
    if (reserveAddG > 0) {
      // The reserve is only spendable AFTER the last strong-PV slot (where the floor
      // collapses back to minSocG), so its value = the best discharge price in that
      // trailing window. Never floor a slot whose own price already exceeds that peak:
      // discharging now beats hoarding for a cheaper future peak regardless of how PV
      // resolves — otherwise the reserve sacrifices the horizon's most expensive slot
      // (e.g. tonight's evening peak) to insure a cheaper one.
      let releasedPeak = 0;
      for (let t = lastStrongPv + 1; t < N; t++) {
        if (prices[t].price > releasedPeak) releasedPeak = prices[t].price;
      }
      let strongPvAhead = false;
      for (let t = N - 1; t >= 0; t--) {
        if (pvCoverage[t] >= pvStrongCoverage) { strongPvAhead = true; continue; }
        if (strongPvAhead && prices[t].price <= releasedPeak) {
          reserveFloorG[t] = Math.min(maxSocG, minSocG + reserveAddG);
        }
      }
    }

    if (this._gateB) {
      this._gateB.b6_reserveAddG = reserveAddG;
      // Ongecapt, zodat tools/scratchpad de spreiding van de bijvulling zelf kan meten:
      // min(.., usableSpan) hieronder maakt voorspeld en gerealiseerd anders per constructie gelijk.
      this._gateB.b6_refillRawKwh = storablePrefix[lastStrongPv + 1];
      this._gateB.b6_eveningNeedKwh = eveningNeedKwh;
      for (let t = 0; t < N; t++) if (reserveFloorG[t] > minSocG) this._gateB.b6_reserveSlots++;
      this._gateB.b1_pvKwhFromT0 = pvKwhFromT[0];
    }

    // peakIdxFrom[t] = index of the highest-priced slot in [t..N-1]; ties keep the earliest,
    // which is the conservative choice — an earlier cut-off credits less PV, never more.
    const peakIdxFrom = new Int32Array(N);
    for (let t = N - 1; t >= 0; t--) {
      const nxt = t + 1 < N ? peakIdxFrom[t + 1] : -1;
      peakIdxFrom[t] = (nxt >= 0 && prices[nxt].price > prices[t].price) ? nxt : t;
    }

    // THE flatten credit, and the only refill figure the flatten decides on: storable PV that
    // also lands BEFORE the best price still ahead. A refill makes today's SoC worthless only
    // if it arrives before that SoC would have been spent; a plain suffix sum credits
    // tomorrow's sun against tonight's peak. Traced live 2026-08-20 15:09: 5.57 kWh of credit
    // of which 5.47 kWh arrived the next morning (first strong-PV slot 08:00) against 2.58 kWh
    // needed, so the plan dumped its last 0.043 kWh at €0.227 while €0.375 stood at 20:45 on
    // energy that had cost €0.315.
    // [t + 1] is the credit usable at slot t. O(N) once per compute(), outside t and socG.
    const flattenCreditKwhFromT = new Float64Array(N + 1);
    for (let t = 0; t < N; t++) {
      const from = t + 1;
      if (from >= N) continue;
      const kPeak = peakIdxFrom[from];
      flattenCreditKwhFromT[from] = kPeak > from
        ? storablePrefix[kPeak] - storablePrefix[from]
        : 0;
    }
    // Diagnostic baseline only — all storable PV from t onwards, regardless of when it lands.
    // Nothing decides on this; it is reported next to the credit so the log line and invariant
    // 49 show how much the order check above removed.
    const pvKwhStorableFromT = new Float64Array(N + 1);
    for (let t = 0; t < N; t++) pvKwhStorableFromT[t] = storablePrefix[N] - storablePrefix[t];

    // Flatten-arb guard inputs. The per-SoC flatten (backward loop) collapses dp to
    // dpMax, killing the charge gradient. That gradient carries real value when a
    // profitable charge-low → discharge-high round trip SPANS slot t — and because the
    // backward pass flattens the peak slot before it reaches the earlier cheap charge
    // slots, the guard must look at the peak inclusive of t (maxPriceFromIncl) against
    // the cheapest slot up to t (minPriceUpTo), not just prices strictly ahead.
    //   maxPriceFromIncl[t] = max positive price over [t..N-1]
    //   minPriceUpTo[t]     = min price over [0..t] (incl. negative — cheapest charge)
    const maxPriceFromIncl = new Float64Array(N); // [N-1] = price[N-1] (or 0)
    for (let k = N - 1; k >= 0; k--) {
      const p = prices[k]?.price > 0 ? prices[k].price : 0;
      maxPriceFromIncl[k] = Math.max(p, k + 1 < N ? maxPriceFromIncl[k + 1] : 0);
    }
    const minPriceUpTo = new Float64Array(N);
    let runMin = Infinity;
    for (let k = 0; k < N; k++) {
      const p = prices[k]?.price ?? 0;
      if (p < runMin) runMin = p;
      minPriceUpTo[k] = runMin;
    }

    // ── Terminal value: residual worth of stored energy at horizon end ────────
    // top-quartile price × 0.8 × RTE × kWh, discounted by PV refill forecast.
    // pvRefill ≥ 80% → terminal = 0 (PV fills battery for free, no hoarding).
    let dp = new Float64Array(GRID_TOTAL + 1).fill(0);
    let terminalFactor = 0; // exposed for diagnose; 0 = PV refills overnight, no residual hoard value
    if (N >= 4) {
      // Normaliser = realistically refillable energy, not full capacity. Discharge is
      // firmware-capped at maxDischargePowerW (800 W) regardless of pack size, so a large
      // pack only empties ~dischargeCap×overnight-hours before next-day PV. Dividing by full
      // capacity over-penalises multi-battery packs (noemer too big → pvRefill too low →
      // terminalFactor too high → over-hoards on a good-PV day). min() picks whichever
      // clamps: usable SoC span (small packs) or the overnight discharge cap (large packs).
      const REFILL_WINDOW_H = 10; // overnight discharge hours (sunset→sunrise)
      const refillableKwh = Math.min(usableSpanKwh, (maxDischargePowerW / 1000) * REFILL_WINDOW_H);
      const pvRefill = refillableKwh > 0 ? Math.min(1, terminalPvKwhTomorrow / refillableKwh) : 0;
      // Scale down linearly: pvRefill 0→0% discount, pvRefill ≥0.8→100% discount (factor 0).
      terminalFactor = Math.max(0, 1 - pvRefill / 0.8);
      // Full PV day (≥80% refill) → terminal = 0, no residual value
      if (pvRefill < 0.8) {
        // Forward-only reference: terminal energy is discharged AFTER the horizon, so its
        // residual worth must reference prices still reachable from horizon-end — not the
        // whole horizon. Early-horizon peaks (e.g. today's evening spike) sit in the past
        // relative to the terminal slot and are unreachable; including them over-credits
        // held energy and makes the DP hoard through the final day's peak instead of
        // discharging it. Use only the last 24h of the horizon as the forward proxy for
        // post-horizon prices (the next day is the best available estimate of the day after).
        const tailCount = Math.min(N, Math.max(1, Math.round(24 / slotH)));
        const sortedPrices = prices.slice(N - tailCount).map(p => p.price).filter(p => p > 0).sort((a, b) => b - a);
        const topQuartile = sortedPrices.slice(0, Math.max(1, Math.floor(sortedPrices.length / 4)));
        const terminalPricePerKwh = topQuartile.length > 0
          ? (topQuartile.reduce((a, b) => a + b, 0) / topQuartile.length) * 0.8 * effectiveRte
          : 0;
        if (terminalPricePerKwh > 0) {
          for (let socG = 0; socG <= GRID_TOTAL; socG++) {
            const kwhStored = (socG / GRID / 100) * capacityKwh;
            dp[socG] = terminalPricePerKwh * kwhStored * terminalFactor;
          }
        }
      }
      // else: pvRefill >= 0.8 → dp stays all zeros (battery worthless at end of horizon)
    }

    // Pre-compute which slots would trigger policy-engine lowSocGridTopUp (price ≤ maxChargePrice,
    // no PV, price ≤ min-next-8h+0.001). When such a slot fires with socG < 40%, preserve/standby
    // are not free — they cost a forced grid charge. BI uses this to price that cost correctly.
    // A forced charge must also be repayable within the horizon (chargeUnrepayable, the same test
    // the charge-slot repay gate uses): the DP cannot decline a top-up, so without it a flat night
    // forced a €0.257 charge that the plan then discharged at €0.262 (live 2026-10-07).
    const topupFiringSlots = maxChargePrice > 0 ? new Uint8Array(N) : null;
    if (topupFiringSlots) {
      const lookAhead = Math.ceil(8 / slotH);
      const topupSuffixMax = new Float64Array(N);
      for (let k = N - 2; k >= 0; k--) {
        const p = prices[k + 1]?.price ?? 0;
        topupSuffixMax[k] = Math.max(p > 0 ? p : 0, topupSuffixMax[k + 1]);
      }
      const topupHorizonMax = Math.max(prices[0]?.price > 0 ? prices[0].price : 0, topupSuffixMax[0] ?? 0);
      for (let t = 0; t < N; t++) {
        const p = prices[t].price;
        if (p !== null && p <= maxChargePrice && pvCoverage[t] < pvStrongCoverage) {
          let minFuture = p;
          for (let j = t + 1; j < Math.min(t + 1 + lookAhead, N); j++) {
            const fp = prices[j].price;
            if (typeof fp === 'number' && fp > 0) minFuture = Math.min(minFuture, fp);
          }
          if (p <= minFuture + 0.001 && !chargeUnrepayable(
            p, topupSuffixMax[t], topupHorizonMax, effectiveRte, cycleCostPerKwh, terminalFactor)) {
            topupFiringSlots[t] = 1;
          }
        }
      }
    }

    // policy[t][socG] = best action code: 0 = preserve, 1 = charge, 2 = discharge
    const policy = Array.from({ length: N }, () => new Uint8Array(GRID_TOTAL + 1));

    // Pre-allocate second buffer for ping-pong — avoids 96× Float64Array allocation per DP run.
    let dp2 = new Float64Array(GRID_TOTAL + 1);
    // Suffix max of dp, rebuilt per firing flatten slot. Allocated once here for the same
    // reason as dp2 — the flatten can fire on most slots of the horizon.
    const dpSufMax = new Float64Array(GRID_TOTAL + 1);
    // Scratch copy of dp for the flatten shift, which reads ahead while overwriting dp.
    // Allocated once for the same reason as dpSufMax.
    const dpSrc = new Float64Array(GRID_TOTAL + 1);

    // Flatten shadow counters over ALL slots. The per-slot debug below only ever described
    // t=0, which on a midday run is a PV slot — pvCoverage[t] < pvStrongCoverage fails there
    // by definition, so flattenGateOpen/gateWouldSuppress read false while the flatten fires
    // on the later non-PV pre-evening slots. These aggregates are the actual live instrument.
    let flatOpenSlots = 0, flatSuppressedSlots = 0, flatFiredSlots = 0, firstSuppressT = -1;
    // Largest value jump left in dp across the refill threshold, over all firing slots. With
    // the clamp this is the manufactured cliff the DP can buy its way over; with the shift it
    // collapses to the real one-grid-unit gradient. Measured either way, so the live build
    // reports how hard the defect bites before the shift is switched on.
    let flatMaxCliffEur = 0;
    // Only the pass that got a real currentSoc owns _flattenDebug. _runBackwardDP also runs a
    // second, SoC-less pass (the expansion-scenario profit probe) — resetting there would wipe
    // the live pass's snapshot before policy-engine reads it.
    if (initialSocG != null) this._flattenDebug = null;

    // ── Backward induction ────────────────────────────────────────────────────
    for (let t = N - 1; t >= 0; t--) {
      // Per-SoC flattening: neutralise backward pressure from future high prices when PV
      // can recharge the battery from the current SoC level back to full.
      //
      // Old approach: flatten only when pvKwhFromT >= full capacityKwh AND no better night
      // slot ahead. This caused overnight standby even with 65% SoC and ample PV, because:
      //   (a) rising pre-dawn prices kept _betterSlotAhead=true all night, and
      //   (b) pvKwhFromT (net surplus) is often < capacityKwh even on sunny days.
      //
      // New approach: for each SoC level independently, if remaining PV can cover the gap
      // from that level to maxSoc, discharge from there has zero opportunity cost — the
      // battery will be fully recharged before the next discharge window regardless.
      // This allows the DP to discharge at all profitable overnight slots (price >= floor)
      // and let PV handle the recharge, instead of holding a single "best" slot.
      //
      // Guards kept from the old logic:
      //   - positive price only (negative prices need SoC gradient for deeper-slot selection)
      //   - pvKwhTomorrow >= 80% cap (confidence in PV day)
      //   - non-PV slot (pvCoverage < pvStrongCoverage): during strong PV the natural
      //     vPreserve SoC-gain already equalises dp; flattening there hides evening value
      //   - next slot not PV-strong: the PV-boundary gradient encodes export revenue
      //     (higher SoC → more PV exported at morning price vs stored)
      // Round-trip arb guard (flattenArbGate): a profitable charge-low → discharge-high
      // round trip spans slot t when the best reachable discharge price (peak at or after
      // t) beats the cheapest charge price up to t by more than the full cycle wear
      // (0.5 charge + 0.5 discharge = cycleCostPerKwh). Then the SoC gradient at t carries
      // real value and the flatten must NOT collapse it. Loop-invariant scalar per t —
      // computed outside the socG loop below.
      const arbAhead = maxPriceFromIncl[t] * effectiveRte - minPriceUpTo[t] > cycleCostPerKwh;
      const flattenGateOpen = prices[t].price >= 0 && pvKwhTomorrow >= capacityKwh * 0.6
        && pvCoverage[t] < pvStrongCoverage
        && (t + 1 >= N || pvCoverage[t + 1] < pvStrongCoverage)
        && flattenCreditKwhFromT[t + 1] > 0;
      if (flattenGateOpen) {
        flatOpenSlots++;
        if (arbAhead) { flatSuppressedSlots++; firstSuppressT = t; }
      }
      if (flattenGateOpen && !(this.flattenArbGate && arbAhead)) {
        flatFiredSlots++;
        // PV lifts every SoC level by the same amount — pvG grid units. The clamp below only
        // asks whether that lift reaches maxSoc (kwhNeeded ⟺ sg + pvG >= maxSocG) and answers
        // with one bit: levels that pass jump to dpMax, levels just short keep their raw value.
        // That step is a cliff on a continuous quantity, and from an empty battery — where
        // discharge is floor-blocked and standby needs PV — the DP's only way across it is to
        // buy grid power, at any price. Traced live on 2026-07-31: €0.666 across 0.086 kWh.
        const pvG = Math.round(flattenCreditKwhFromT[t + 1] / capacityKwh * GRID_TOTAL);
        // Suffix max of the pre-flatten dp: M[k] = max(dp[k..GRID_TOTAL]). Keeps the flatten
        // non-lowering even where dp is not monotone in SoC — a property the dpMax clamp had
        // for free. One O(GRID) pass per firing slot, outside the socG loop, replacing the
        // dpMax scan that stood here.
        let running = dp[GRID_TOTAL];
        for (let k = GRID_TOTAL; k >= 0; k--) {
          if (dp[k] > running) running = dp[k];
          dpSufMax[k] = running;
        }
        const dpMax = dpSufMax[0];
        if (this.flattenPvShift) {
          // Value a level at what the level PV actually reaches is worth. Above the old
          // threshold this is the same plateau; below it the marginal value of a grid unit
          // becomes the real gradient at the refilled level, so charging has to earn its way.
          // max(sg, …) covers sg > maxSocG, which the clamp also lifted and must not lower.
          // Read the raw dp, not its suffix max. With dp monotone non-decreasing in socG —
          // 70/70 firing slots on the 2026-07-28 replay — the suffix max degenerates to
          // dp[GRID_TOTAL] at every index, so the shift collapsed the whole SoC dimension
          // instead of restoring the sub-threshold gradient. Trade-off: without the suffix
          // max the flatten is no longer non-lowering where dp is not monotone.
          dpSrc.set(dp);
          for (let sg = 0; sg <= GRID_TOTAL; sg++) {
            dp[sg] = dpSrc[Math.max(sg, Math.min(maxSocG, sg + pvG))];
          }
        } else {
          for (let sg = 0; sg <= GRID_TOTAL; sg++) {
            const kwhNeeded = (maxSocG - sg) / GRID_TOTAL * capacityKwh;
            if (flattenCreditKwhFromT[t + 1] >= kwhNeeded) dp[sg] = dpMax;
          }
        }
        // Post-flatten jump across the threshold, measured the same way in both branches.
        // pvG >= maxSocG means PV refills from empty and no threshold exists.
        const cliffSg = maxSocG - pvG - 1;
        if (cliffSg >= 0 && cliffSg < GRID_TOTAL) {
          const cliff = dp[cliffSg + 1] - dp[cliffSg];
          if (cliff > flatMaxCliffEur) flatMaxCliffEur = cliff;
        }
      }

      // Debug-only: was the flatten gate open for slot 0 (the live decision), and did it
      // actually reach the caller's real SoC? Answers "PV should refill it, why no discharge"
      // without a repro script — see policy-engine.js's currentSlotDebug log line.
      if (t === 0 && initialSocG != null) {
        const kwhNeededNow = (maxSocG - initialSocG) / GRID_TOTAL * capacityKwh;
        this._flattenDebug = {
          flattenGateOpen,
          flattenedRealSoc: flattenGateOpen && flattenCreditKwhFromT[t + 1] >= kwhNeededNow,
          // The storable figure, not the raw one — the log line must show the number the
          // flatten actually used, or it reports a refill that no longer drives anything.
          pvKwhFromT1: +pvKwhStorableFromT[t + 1].toFixed(2),
          // What survives the order check, plus the slot that cuts it off. The gap between
          // these two is how much "refill" was landing after the money had to be spent.
          pvKwhBeforePeak: +flattenCreditKwhFromT[t + 1].toFixed(2),
          peakIdx0: t + 1 < N ? peakIdxFrom[t + 1] : -1,
          peakPrice0: t + 1 < N ? +prices[peakIdxFrom[t + 1]].price.toFixed(3) : null,
          kwhNeededNow: +kwhNeededNow.toFixed(2),
          reserveFloorPct0: +(reserveFloorG[0] / GRID).toFixed(1),
          // Flatten-arb-gate shadow: arbAhead = tonight spread beats round-trip cost.
          // gateWouldSuppress = the gate changes behaviour at the live slot (flatten
          // would fire but the arb guard skips it). Logged even when the gate is off,
          // to confirm live cadence on appliance-heavy PV days before switch-on.
          arbAhead,
          maxPriceFromIncl0: +maxPriceFromIncl[t].toFixed(3),
          minPriceUpTo0: +minPriceUpTo[t].toFixed(3),
          gateWouldSuppress: flattenGateOpen && arbAhead,
          flattenArbGate: !!this.flattenArbGate,
          flattenPvShift: !!this.flattenPvShift,
        };
      }

      const price = prices[t].price;
      // Loop-invariant per t (doesn't depend on socG) — hoisted out of the socG loop below,
      // which iterates up to GRID_TOTAL+1 (1001) times per slot.
      const exportVal = this._disposalValue(prices[t]);
      // Same reason: the discharge-wear waiver below reads only t. Counted once per slot.
      const pvAbundant = pvKwhTomorrow >= capacityKwh * 1.5 && pvCoverage[t] < 0.1;
      if (pvAbundant && this._gateB) this._gateB.b5_pvAbundant++;
      // Negative price: earn money by importing — use full price regardless of PV coverage.
      // Positive price: true cost = grid portion (price × (1−pvCoverage)) + foregone PV export
      //   (exportValue() × pvCoverage).
      // Under saldering exportValue() === price, so this simplifies to `price`, making vCharge
      // symmetric with vPreserve: charging from PV costs the same as charging from grid,
      // because the PV energy was worth exactly `price` if exported instead.
      // Under asymmetric_2027 charging from PV gets a partial discount equal to the spread
      // between retail price and the (lower) per-slot export price.
      const isNegativePrice = price < 0;
      // Charging from PV forgoes exporting it (worth exportValue() this slot); the grid
      // fraction costs the retail price. Under saldering exportValue() === price, so this
      // reduces to `price`; post-2027 it discounts the PV fraction by the export shortfall.
      const effectiveChargeCost = isNegativePrice
        ? price
        : price * (1 - pvCoverage[t]) + exportVal * pvCoverage[t];
      dp2.fill(-1e9);

      // Slot 0 uses scaled charge parameters when recomputing mid-slot.
      const effDeltaG  = t === 0 ? slot0ChargeSocDeltaG : chargeSocDeltaG;
      const effKwhFull = t === 0 ? slot0ChargeKwhFull   : chargeKwhFull;
      // Depends on t only — hoisted out of the socG loop (see the discharge block below).
      const effectiveMinDischarge = Array.isArray(minDischargePrice)
        ? (minDischargePrice[t] ?? 0) : minDischargePrice;

      for (let socG = 0; socG <= GRID_TOTAL; socG++) {

        // Preserve: credit the free SoC gain from pvGainCoverage upward. Where that threshold
        // sits is the whole weakPvInDp question. Off it is pvStrongCoverage, and the comment
        // here used to justify that with the firmware running zero_charge_only only above 400 W.
        // That is refuted: live log 2026-09-10 11:00 Amsterdam shows zero_charge_only at a 237 W
        // surplus, charging 260-340 W, SoC 45% -> 47%. PV_STRONG_SURPLUS_W is a tuning constant,
        // not a hardware limit, so with the flag off the weak band is standby by choice — and,
        // because the gain is 0 there, a choice the DP cannot even express. On, the threshold
        // drops to the real firmware floor and the terms below make preserve and standby differ.
        // At negative prices, suppress the free PV SoC gain: the DP needs an "idle"
        // option so it can save capacity for deeper negative-price charging slots.
        // (Users typically disable their inverter at negative prices; even when on,
        // the economic optimum is to reserve room for the most negative hours.)
        const pvSocGainG  = (!isNegativePrice && pvCoverage[t] >= pvGainCoverage)
          ? Math.round(pvCoverage[t] * effDeltaG)
          : 0;
        const preserveSocG = Math.min(maxSocG, socG + pvSocGainG);
        let vPreserve = dp[preserveSocG];
        if (pvSocGainG > 0) {
          const storedKwh = Math.min(pvSocGainG, maxSocG - socG) / effDeltaG * effKwhFull;
          // Same cell, same cycle as a grid charge — wear cost applies regardless of how
          // the kWh got in (matches vCharge's cycleCostPerKwh*0.5 below).
          vPreserve -= cycleCostPerKwh * 0.5 * storedKwh;
          // Storing diverts this PV out of the export stream; that forgone revenue is what
          // preserving costs. PV that overflows a full battery still exports, but that is the
          // common baseline every branch shares (see vStandby below), so it carries no term.
          if (price > 0) {
            vPreserve -= storedKwh * exportVal;
          }
        }

        // Charge: SoC rises; cost is reduced when PV covers part of the charge power.
        // Half the cycle cost applies here (wear from charging), regardless of price sign.
        let vCharge = -1e9;
        if (socG < maxSocG) {
          const newSocG   = Math.min(maxSocG, socG + effDeltaG);
          const socDeltaG = newSocG - socG; // may be less than effDeltaG near the top
          const kwh       = effKwhFull * socDeltaG / effDeltaG;
          vCharge = -(effectiveChargeCost + cycleCostPerKwh * 0.5) * kwh + dp[newSocG];
        }

        // Discharge: SoC falls, avoided grid cost.
        // If consumption data is available, discharge beyond local demand is export
        // (worth exportPriceRatio of retail price vs. 100% for local consumption offset).
        // Discharge is allowed whenever price >= minDischargePrice — the pvCoverage block
        // was removed because it incorrectly suppressed discharge during delay-charge hours.
        // Also block discharge when price is below the user's minimum discharge threshold —
        // this keeps the DP schedule consistent with _mapActionToHwModeForPlanning which
        // shows 'standby' for those slots. (effectiveMinDischarge is hoisted above the loop.)
        let vDischarge = -1e9;
        const floorG = reserveFloorG[t];
        if (socG > floorG && price >= effectiveMinDischarge) {
          const slotDischargeSocDeltaG = perSlotDischargeSocDeltaG[t];
          const slotDischargeKwhFull   = perSlotDischargeKwhFull[t];
          if (slotDischargeSocDeltaG > 0) {
            const newSocG    = Math.max(floorG, socG - slotDischargeSocDeltaG);
            const socDeltaG  = socG - newSocG;
            const kwh        = slotDischargeKwhFull * socDeltaG / slotDischargeSocDeltaG;
            // Battery discharge is never valued at exportVal, in any tariff model: P1
            // firmware enforces "nul op de meter" (the battery never actively exports),
            // and the discharge cap itself (effectiveDischargePowerW, above) already
            // limits kwh to consumptionMargin-inflated house load — any kWh beyond raw
            // consumption is either real load the margin correctly anticipated (still
            // local offset, not export) or gets clipped in real time by the firmware
            // (never leaves the battery at all). RTE applied on discharge: physical kWh
            // from battery × RTE = net kWh delivered.
            const dischargeValue = price * kwh * effectiveRte;
            // Half-cycle cost on discharge. Waived at night when PV tomorrow ≥ 150%
            // capacity — free PV refill means holding energy just clips tomorrow's PV.
            const slotCycleCost = pvAbundant ? 0 : cycleCostPerKwh * 0.5;
            vDischarge = dischargeValue - slotCycleCost * kwh + dp[newSocG];
          }
        }

        // Standby: PV exports to grid, battery SoC unchanged.
        // The export revenue is deliberately NOT booked here. Discharging does not forgo it:
        // zero_discharge_only covers house load from the battery while PV exports the surplus
        // independently (see _mapPolicyToHwMode, discharge branch). The revenue is therefore
        // common to all four branches and cancels — only preserve, which diverts PV into the
        // cell instead of exporting it, carries an export term.
        // Booking it on standby alone handed standby a bonus discharge could never match; at
        // low SoC the discharge margin is small enough that the bonus flipped the decision and
        // stalled a near-empty battery at a profitable price (live 2026-08-13 04:45 UTC, 2% SoC,
        // €0.345 with min_discharge_price €0.22).
        // Only at positive prices — at negative prices, exporting PV costs money.
        let vStandby = -1e9;
        if (price > 0 && pvCoverage[t] > 0) {
          vStandby = dp[socG];
        }

        // When this slot fires lowSocGridTopUp (cheap price, no PV, price ≤ min-next-8h+0.001)
        // and SoC is below 40%, preserve/standby are not free — the heuristic forces a grid
        // charge. Override both so prior slots correctly see the cost of draining into this state.
        if (topupFiringSlots?.[t] && socG < TOPUP_THRESH_G) {
          const forcedNewSocG  = Math.min(maxSocG, socG + effDeltaG);
          const forcedSocDelta = forcedNewSocG - socG;
          const forcedKwh      = effKwhFull * forcedSocDelta / effDeltaG;
          const vForcedCharge  = -(effectiveChargeCost + cycleCostPerKwh * 0.5) * forcedKwh + dp[forcedNewSocG];
          vPreserve = vForcedCharge;
          vStandby  = vForcedCharge;
        }

        // Pick best action
        let best = vPreserve, bestAction = 0;
        if (vCharge    > best) { best = vCharge;    bestAction = 1; }
        if (vDischarge > best) { best = vDischarge; bestAction = 2; }
        if (vStandby   > best) { best = vStandby;   bestAction = 3; }
        // Weak PV (pvSocGainG === 0): preserve and standby are the same transition at the same
        // value — dp[socG] either way — so the strict > above always keeps preserve and the
        // forward pass's weak-PV store-vs-export test (code === 3, see pvStoreWins/pvTrickle/
        // pvExportWins) never runs. Before b6432af vStandby carried an export term that broke
        // this tie; removing that term (correctly — the revenue is common to every branch)
        // silently killed the trickle branch, live for the last time 2026-08-14T14:33Z. Label
        // the tie standby so the test runs again; dp[] is untouched, both read the same element.
        // Top-up slots excluded: there vPreserve/vStandby are deliberately tied to vForcedCharge
        // and the forward pass relies on preserve winning that tie (see topupForced).
        else if (this.weakPvTieStandby && bestAction === 0 && pvSocGainG === 0
                 && vStandby === vPreserve && !topupFiringSlots?.[t]) {
          bestAction = 3;
        }

        dp2[socG]        = best > -1e9 ? best : 0;
        policy[t][socG]  = bestAction;

        if (t === 0 && socG === initialSocG && this._flattenDebug) {
          this._flattenDebug.vPreserve  = +vPreserve.toFixed(4);
          this._flattenDebug.vCharge    = vCharge  > -1e9 ? +vCharge.toFixed(4)  : null;
          this._flattenDebug.vDischarge = vDischarge > -1e9 ? +vDischarge.toFixed(4) : null;
          this._flattenDebug.vStandby   = vStandby > -1e9 ? +vStandby.toFixed(4) : null;
          this._flattenDebug.chosenAction = ['preserve', 'charge', 'discharge', 'standby'][bestAction];
        }
      }

      // Ping-pong: swap dp and dp2 (no allocation)
      const tmp = dp; dp = dp2; dp2 = tmp;
    }

    // Horizon-wide flatten shadow. firstSuppress* names the earliest slot where the arb guard
    // changes behaviour, so the log points at a real slot instead of only reporting t=0.
    if (initialSocG != null) {
      if (!this._flattenDebug) this._flattenDebug = {};
      this._flattenDebug.flatOpenSlots = flatOpenSlots;
      this._flattenDebug.flatFiredSlots = flatFiredSlots;
      this._flattenDebug.flatSuppressedSlots = flatSuppressedSlots;
      this._flattenDebug.flatMaxCliffEur = +flatMaxCliffEur.toFixed(3);
      this._flattenDebug.firstSuppressT = firstSuppressT;
      this._flattenDebug.firstSuppressAt = firstSuppressT >= 0 ? prices[firstSuppressT].timestamp : null;
      this._flattenDebug.firstSuppressPrice = firstSuppressT >= 0 ? +prices[firstSuppressT].price.toFixed(3) : null;
      // Divergence counter: this model of lowSocGridTopUp omits the !pvHeadroomGateOpen gate the
      // live/planning check has (policy-engine.js:1651-1657), so BI can price a forced grid charge
      // the runtime never performs. fire = slots this model thinks would fire at all; the path-side
      // half (topupPathSlots) is counted on the final projection in compute().
      let _tfFire = 0, _tfFirst = -1;
      for (let t = 0; topupFiringSlots && t < N; t++) {
        if (topupFiringSlots[t]) { _tfFire++; if (_tfFirst < 0) _tfFirst = t; }
      }
      this._flattenDebug.topupFireSlots = _tfFire;
      this._flattenDebug.topupFireFirst = _tfFirst;
      this._flattenDebug.topupFirePrice = _tfFirst >= 0 ? +prices[_tfFirst].price.toFixed(3) : null;
      this._flattenDebug.topupMaxChargePrice = Number.isFinite(maxChargePrice) ? +maxChargePrice.toFixed(3) : null;
    }

    return { dp, policy, chargeSocDeltaG, perSlotDischargeSocDeltaG, chargeKwhFull, pvStrongCoverage, pvGainCoverage, slot0ChargeSocDeltaG, slot0ChargeKwhFull, reserveFloorG, effectiveDischargePowerW, terminalFactor, pvKwhFromT, storablePrefix, eveningNeedKwh, lastStrongPv, topupFiringSlots };
  }

  /**
   * Pre-convert pvForecast timestamps to milliseconds for O(log N) slot lookup.
   * Call once per compute() / computeExpectedProfit() invocation.
   * @private
   */
  _buildPvIndex(pvForecast) {
    if (!Array.isArray(pvForecast) || pvForecast.length === 0) return null;
    const idx = pvForecast
      .map(s => ({ ms: new Date(s.timestamp).getTime(), pvPowerW: s.pvPowerW, spreadFrac: s.spreadFrac ?? 0 }))
      .sort((a, b) => a.ms - b.ms);
    return idx;
  }

  /**
   * Per-slot discharge floor for the PV-headroom regime.
   *
   * Three regimes per slot, selected on that slot's own PV power:
   *  - PV strong (and not at max_soc): PV would recharge the same energy at the same price,
   *    so the round-trip loss stands → dayFloor (the user's min_discharge_price).
   *  - PV weak: no real opportunity cost, but the slot is a grid-recharge candidate, so the
   *    price must clear the cost of rebuying later: max(weakPvFloorBase, refillAhead / rte).
   *    Only slots priced below dayFloor count as recharge candidates — peak slots carry no
   *    rebuy risk and must not be blocked.
   *  - No PV: nightFloor.
   *
   * Callers must pass the raw pvForecast; the ms index is built once here. Looking PV up per
   * slot with the raw array silently returns pvForecast[0] for every slot (see _getPvForSlot),
   * which collapses the whole horizon onto a single regime.
   *
   * outBranches, when passed, is filled with the regime name per slot ('day'|'weakPv'|'night').
   * Diagnostic only — it records which branch each slot took so the shadow log can show how the
   * horizon splits, without a second copy of the selection rules.
   */
  buildPerSlotDischargeFloors(prices, pvForecast, { dayFloor, nightFloor, weakPvFloorBase, pvStrongW, atMaxSoc, effectiveRte }, outBranches) {
    const pvIdx = this._buildPvIndex(pvForecast);
    const suffixMinChargePrice = new Array(prices.length);
    let runningMin = Infinity;
    for (let i = prices.length - 1; i >= 0; i--) {
      suffixMinChargePrice[i] = runningMin;
      if (prices[i].price < dayFloor) runningMin = Math.min(runningMin, prices[i].price);
    }
    return prices.map((p, i) => {
      const pvW = this._getPvForSlot(pvIdx, new Date(p.timestamp).getTime());
      if (pvW >= pvStrongW && !atMaxSoc) {
        if (outBranches) outBranches[i] = 'day';
        return dayFloor;
      }
      if (pvW >= 50 || (pvW >= pvStrongW && atMaxSoc)) {
        if (outBranches) outBranches[i] = 'weakPv';
        const refill = suffixMinChargePrice[i];
        const rteFloor = (refill !== Infinity && refill > 0) ? refill / effectiveRte : 0;
        return Math.max(weakPvFloorBase, rteFloor);
      }
      if (outBranches) outBranches[i] = 'night';
      return nightFloor;
    });
  }

  /**
   * Nearest-left ensemble spread fraction (std/mean) for a price-slot timestamp.
   * Step function (no interpolation — spread is a per-slot uncertainty, not a level).
   * Returns 0 when unavailable.
   * @private
   */
  _getPvSpreadForSlot(pvIndex, slotMs) {
    if (!pvIndex || pvIndex.length === 0) return 0;
    let lo = 0, hi = pvIndex.length - 1, leftIdx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (pvIndex[mid].ms <= slotMs) { leftIdx = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    return pvIndex[leftIdx === -1 ? 0 : leftIdx].spreadFrac ?? 0;
  }

  /**
   * Interpolate PV power (W) for a given price-slot timestamp using a pre-built index.
   * Returns 0 when no PV data is available.
   * @private
   */
  _getPvForSlot(pvIndex, slotMs) {
    if (!pvIndex || pvIndex.length === 0) return 0;
    // Binary search for the last entry with ms <= slotMs
    let lo = 0, hi = pvIndex.length - 1, leftIdx = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (pvIndex[mid].ms <= slotMs) { leftIdx = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (leftIdx === -1) return pvIndex[0].pvPowerW;
    if (leftIdx === pvIndex.length - 1) return pvIndex[leftIdx].pvPowerW;
    const left  = pvIndex[leftIdx];
    const right = pvIndex[leftIdx + 1];
    if (left.ms === right.ms) return left.pvPowerW;
    const frac = (slotMs - left.ms) / (right.ms - left.ms);
    return Math.round(left.pvPowerW + (right.pvPowerW - left.pvPowerW) * frac);
  }

  /**
   * Return the optimal action for the current time slot, or null if unknown.
   * Matches the slot whose timestamp is closest to `now`, within ±35 minutes.
   *
   * @param {Date} now
   * @returns {'charge'|'discharge'|'preserve'|'standby'|null}
   */
  getSlot(now) {
    if (!this._schedule) return null;

    const nowMs = now.getTime();
    const slots = this._schedule.slots;
    const slotMs = slots.length >= 2
      ? Math.abs(new Date(slots[1].timestamp) - new Date(slots[0].timestamp))
      : 60 * 60 * 1000;
    const maxDist = Math.max(slotMs, 35 * 60 * 1000);

    // Prefer the active slot: the most recent past slot within maxDist.
    // This ensures that at e.g. 09:30 we use the 09:00 slot's action (standby),
    // not the 10:00 slot's action (charge) — even though 10:00 is 1 second closer.
    let best = null;
    for (const slot of slots) {
      const ts = new Date(slot.timestamp).getTime();
      if (ts <= nowMs && (!best || ts > new Date(best.timestamp).getTime())) best = slot;
    }
    if (best && nowMs - new Date(best.timestamp).getTime() <= maxDist) return best.action;

    // Fallback: nearest slot (used when schedule starts in the future, e.g. 21:24 → 22:00)
    let bestDist = Infinity;
    best = null;
    for (const slot of slots) {
      const dist = Math.abs(new Date(slot.timestamp).getTime() - nowMs);
      if (dist < bestDist) { bestDist = dist; best = slot; }
    }
    // Skip maxDist when nearest slot IS the first slot: schedule hasn't started yet,
    // not a mid-schedule gap. Return first planned action so policy gets a real signal.
    const isFirstSlot = slots.length > 0 && best &&
      new Date(best.timestamp).getTime() === new Date(slots[0].timestamp).getTime();
    return (best && (bestDist <= maxDist || isFirstSlot)) ? best.action : null;
  }

  /** Returns metadata for the current slot (pvExportWins, etc.), or null. */
  getSlotMeta(now) {
    if (!this._schedule) return null;
    const nowMs = now.getTime();
    const slots = this._schedule.slots;
    const slotMs = slots.length >= 2
      ? Math.abs(new Date(slots[1].timestamp) - new Date(slots[0].timestamp))
      : 60 * 60 * 1000;
    const maxDist = Math.max(slotMs, 35 * 60 * 1000);
    let best = null;
    for (const slot of slots) {
      const ts = new Date(slot.timestamp).getTime();
      if (ts <= nowMs && (!best || ts > new Date(best.timestamp).getTime())) best = slot;
    }
    if (best && nowMs - new Date(best.timestamp).getTime() <= maxDist) return best;
    let bestDist = Infinity;
    best = null;
    for (const slot of slots) {
      const dist = Math.abs(new Date(slot.timestamp).getTime() - nowMs);
      if (dist < bestDist) { bestDist = dist; best = slot; }
    }
    const isFirstSlot = slots.length > 0 && best &&
      new Date(best.timestamp).getTime() === new Date(slots[0].timestamp).getTime();
    return (best && (bestDist <= maxDist || isFirstSlot)) ? best : null;
  }

  /**
   * True when the schedule is missing or older than maxAgeMs (default 90 min).
   * PolicyEngine triggers recomputation when this returns true.
   */
  isStale(maxAgeMs = 90 * 60 * 1000) {
    return !this._schedule || (Date.now() - this._schedule.computedAt > maxAgeMs);
  }

  /** Propagate settings changes and invalidate the cached schedule. */
  updateSettings(newSettings) {
    if (newSettings.battery_efficiency  != null) this.RTE              = newSettings.battery_efficiency;
    if (newSettings.min_soc             != null) this.minSoc           = newSettings.min_soc;
    if (newSettings.max_soc             != null) this.maxSoc           = newSettings.max_soc;
    if (newSettings.cycle_cost_per_kwh  != null) this.cycleCostPerKwh  = newSettings.cycle_cost_per_kwh;
    if (newSettings.export_price_ratio  != null) this.exportPriceRatio = newSettings.export_price_ratio;
    if (newSettings.tariff_model        != null) this.tariffModel      = newSettings.tariff_model;
    if (newSettings.pv_curtailment_enabled != null) this.curtailmentAvailable = newSettings.pv_curtailment_enabled === true;
    if (newSettings.dp_flatten_arb_gate != null) this.flattenArbGate   = newSettings.dp_flatten_arb_gate;
    if (newSettings.dp_flatten_pv_shift != null) this.flattenPvShift   = newSettings.dp_flatten_pv_shift;
    if (newSettings.dp_charge_export_gate != null) this.chargeExportGate = newSettings.dp_charge_export_gate;
    if (newSettings.dp_store_displacement != null) this.storeDisplacement = newSettings.dp_store_displacement;
    if (newSettings.dp_trickle_cap_saturation != null) this.trickleCapSat = newSettings.dp_trickle_cap_saturation;
    if (newSettings.dp_trickle_cap_positive != null) this.trickleCapPos = newSettings.dp_trickle_cap_positive;
    if (newSettings.dp_reserve_waiver_reorder != null) this.reserveWaiver = newSettings.dp_reserve_waiver_reorder;
    if (newSettings.dp_weak_pv_tie_standby != null) this.weakPvTieStandby = newSettings.dp_weak_pv_tie_standby;
    if (newSettings.dp_weak_pv_in_dp != null) this.weakPvInDp = newSettings.dp_weak_pv_in_dp;
    if (newSettings.dp_pv_store_dp_owned != null) this.pvStoreDpOwned = newSettings.dp_pv_store_dp_owned;
    if (newSettings.dp_weak_pv_shadow != null) this.weakPvShadow = newSettings.dp_weak_pv_shadow;
    if (newSettings.dp_charge_repay_gate != null) this.chargeRepayGate = newSettings.dp_charge_repay_gate;
    if (newSettings.dp_charge_ceiling_gate != null) this.chargeCeilingGate = newSettings.dp_charge_ceiling_gate;
    if (newSettings.max_charge_price != null) this.staticMaxChargePrice = newSettings.max_charge_price || 0.15;
    if (newSettings.dp_cvar_reserve != null) this.cvarReserve = newSettings.dp_cvar_reserve;
    this._schedule = null; // invalidate — will recompute on next policy run
  }
}

OptimizationEngine.ACTION_SRC = ACTION_SRC;
OptimizationEngine.PV_STRONG_SURPLUS_W = PV_STRONG_SURPLUS_W;
OptimizationEngine.PV_STRONG_RAW_W = PV_STRONG_RAW_W;
OptimizationEngine.PV_CHARGE_FLOOR_W = PV_CHARGE_FLOOR_W;
OptimizationEngine.PV_ONLY_CHARGE_FLOOR_MIN_W = PV_ONLY_CHARGE_FLOOR_MIN_W;

module.exports = OptimizationEngine;
