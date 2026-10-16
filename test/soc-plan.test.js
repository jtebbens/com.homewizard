'use strict';

// 2026-10-16: policy_soc_plan keyed its entries by `slot.timestamp` (a Date), so the key became
// Date.toString() -- "Wed Oct 14 2026 05:45:00 GMT+0000 (Coordinated Universal Time)", 65 chars,
// server-timezone dependent. The settings page looks slots up with a browser-side Date, which
// stringifies in the BROWSER timezone, so the lookup could never match in an Amsterdam browser.
// mergeSocPlan keys by epoch ms: short, timezone-free, and the same number on both sides.

const assert = require('assert');
const { mergeSocPlan } = require('../lib/soc-plan');

const H = 3600_000;
const now = Date.parse('2026-10-16T12:00:00Z');
const slot = (iso, soc, c) => ({ timestamp: new Date(iso), socProjected: soc, consumptionW: c });

// 1. New slots are keyed by epoch ms, never by Date.toString().
let r = mergeSocPlan({}, [slot('2026-10-16T12:00:00Z', 0.4, 300), slot('2026-10-16T12:15:00Z', 0.5, null)], now);
assert.strictEqual(r.changed, true);
assert.deepStrictEqual(Object.keys(r.plan).sort(), [String(Date.parse('2026-10-16T12:00:00Z')), String(Date.parse('2026-10-16T12:15:00Z'))]);
assert.deepStrictEqual(r.plan[Date.parse('2026-10-16T12:15:00Z')], { soc: 0.5, consumptionW: null });

// 2. ISO-string timestamps (as read back from JSON) key identically to Date objects.
const r2 = mergeSocPlan({}, [slot('2026-10-16T12:00:00Z', 0.4, 300)].map(s => ({ ...s, timestamp: s.timestamp.toISOString() })), now);
assert.deepStrictEqual(Object.keys(r2.plan), Object.keys(mergeSocPlan({}, [slot('2026-10-16T12:00:00Z', 0.4, 300)], now).plan));

// 3. First plan wins: an existing slot is never overwritten, and an identical call reports no change.
const again = mergeSocPlan(r.plan, [slot('2026-10-16T12:00:00Z', 0.9, 999)], now);
assert.strictEqual(again.changed, false);
assert.strictEqual(again.plan[Date.parse('2026-10-16T12:00:00Z')].soc, 0.4);

// 4. Prune beyond 48h -- and a prune alone IS a change (the caller must persist it, otherwise
//    the stale slots stay on disk). Observed live: keys 61h old survived in the saved setting.
const old = { [now - 49 * H]: { soc: 0.1, consumptionW: 1 }, [now - 47 * H]: { soc: 0.2, consumptionW: 1 } };
const pruned = mergeSocPlan(old, [], now);
assert.strictEqual(pruned.changed, true);
assert.deepStrictEqual(Object.keys(pruned.plan), [String(now - 47 * H)]);

// 5. Legacy Date.toString() keys (what the old setting holds) are migrated to epoch ms, not lost.
const legacy = { 'Wed Oct 14 2026 13:00:00 GMT+0000 (Coordinated Universal Time)': { soc: 0.3, consumptionW: 2 } };
const mig = mergeSocPlan(legacy, [], now);
assert.strictEqual(mig.changed, true);
assert.deepStrictEqual(mig.plan, { [Date.parse('2026-10-14T13:00:00Z')]: { soc: 0.3, consumptionW: 2 } });

// 6. Slots without a projected SoC are skipped; unparseable legacy keys are dropped.
assert.strictEqual(mergeSocPlan({}, [slot('2026-10-16T12:00:00Z', null, 1)], now).changed, false);
assert.deepStrictEqual(mergeSocPlan({ garbage: { soc: 1 } }, [], now).plan, {});

console.log('soc-plan.test.js: ok');
