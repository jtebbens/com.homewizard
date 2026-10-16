'use strict';

// Planned-SoC snapshot: the first projected SoC per slot, never overwritten, so the settings page
// can show "planned XX%" next to the realised SoC for past slots. Keyed by epoch ms: the old key was
// Date.toString() (65 chars, server-timezone text the browser could not reproduce).

const MAX_AGE_MS = 48 * 3600 * 1000;

// Legacy keys are Date.toString() text; a numeric string is already the new form.
function keyToMs(k) {
  return /^\d+$/.test(k) ? Number(k) : new Date(k).getTime();
}

/** Returns { plan, changed }. `plan` is a new object; `changed` is true when it differs from the input. */
function mergeSocPlan(plan, schedule, nowMs) {
  const out = {};
  let changed = false;
  for (const [k, v] of Object.entries(plan || {})) {
    const ms = keyToMs(k);
    if (!Number.isFinite(ms) || nowMs - ms > MAX_AGE_MS) { changed = true; continue; }
    if (String(ms) !== k) changed = true;
    out[ms] = v;
  }
  for (const slot of schedule || []) {
    if (slot.socProjected == null) continue;
    const ms = new Date(slot.timestamp).getTime();
    if (!Number.isFinite(ms) || ms in out) continue;
    out[ms] = { soc: slot.socProjected, consumptionW: slot.consumptionW ?? null };
    changed = true;
  }
  return { plan: out, changed };
}

module.exports = { mergeSocPlan };
