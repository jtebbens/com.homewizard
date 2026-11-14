const assert = require('assert');
const { resolvePricing, ENERGY_TAX, SUPPLIERS } = require('../lib/supplier-presets');
const { salderingEnded, exportPrice } = require('../lib/price-formulas');

const close = (a, b) => Math.abs(a - b) < 1e-9;

// ── Test A: custom (default) passes the three manual fields through unchanged ──
{
  const s = { dynamic_price_markup: 0.1309, export_price_multiplier: 1.1, export_price_addon: 0.02 };
  const r = resolvePricing(s, new Date('2027-03-01T12:00:00Z'));
  assert.deepStrictEqual(r, { markup: 0.1309, exportMultiplier: 1.1, exportAddon: 0.02 });
  const r2 = resolvePricing({ ...s, energy_supplier: 'custom' }, new Date('2027-03-01T12:00:00Z'));
  assert.deepStrictEqual(r2, r);
  console.log('Test A (custom passthrough): PASSED');
}

// ── Test B: custom keeps the legacy fallbacks (markup 0.11, ×1, +0) ──
{
  const r = resolvePricing({}, new Date());
  assert.deepStrictEqual(r, { markup: 0.11, exportMultiplier: 1.0, exportAddon: 0 });
  console.log('Test B (custom defaults): PASSED');
}

// ── Test C: supplier markup = purchase fee + energy tax of the Amsterdam year ──
{
  const z = SUPPLIERS.zonneplan;
  const r26 = resolvePricing({ energy_supplier: 'zonneplan' }, new Date('2026-12-31T22:59:59Z'));
  const r27 = resolvePricing({ energy_supplier: 'zonneplan' }, new Date('2026-12-31T23:00:00Z'));
  assert.ok(close(r26.markup, z.purchaseFee + ENERGY_TAX[2026]), `2026 markup ${r26.markup}`);
  assert.ok(close(r27.markup, z.purchaseFee + ENERGY_TAX[2027]), `2027 markup ${r27.markup}`);
  assert.ok(close(r26.markup - r27.markup, ENERGY_TAX[2026] - ENERGY_TAX[2027]));
  assert.strictEqual(r27.exportAddon, z.exportAddon);
  assert.strictEqual(r27.exportMultiplier, z.exportMultiplier);
  console.log('Test C (supplier markup per Amsterdam year): PASSED');
}

// ── Test D: supplier fields ignore the manual fields ──
{
  const r = resolvePricing({ energy_supplier: 'zonneplan', dynamic_price_markup: 0.5, export_price_addon: 0.3 },
    new Date('2027-06-01T12:00:00Z'));
  assert.ok(r.markup < 0.5 && r.exportAddon !== 0.3);
  console.log('Test D (supplier overrides manual fields): PASSED');
}

// ── Test E: year beyond the table uses the latest known energy tax ──
{
  const latest = Math.max(...Object.keys(ENERGY_TAX).map(Number));
  const r = resolvePricing({ energy_supplier: 'anwb' }, new Date('2031-06-01T12:00:00Z'));
  assert.ok(close(r.markup, SUPPLIERS.anwb.purchaseFee + ENERGY_TAX[latest]));
  console.log('Test E (unknown year → latest tax): PASSED');
}

// ── Test F: unknown supplier id falls back to custom ──
{
  const r = resolvePricing({ energy_supplier: 'nope', dynamic_price_markup: 0.2 }, new Date());
  assert.strictEqual(r.markup, 0.2);
  console.log('Test F (unknown supplier → custom): PASSED');
}

// ── Test G: every supplier yields a finite export price via the shared formula ──
{
  for (const id of Object.keys(SUPPLIERS)) {
    const r = resolvePricing({ energy_supplier: id }, new Date('2027-06-01T12:00:00Z'));
    const e = exportPrice(0.08, r.exportAddon, r.exportMultiplier);
    assert.ok(Number.isFinite(e), `${id} export ${e}`);
  }
  console.log('Test G (all suppliers produce export prices): PASSED');
}

// ── Test H: saldering ends at 1-1-2027 00:00 Amsterdam (= 2026-12-31 23:00Z) ──
{
  assert.strictEqual(salderingEnded(new Date('2026-12-31T22:59:59Z')), false);
  assert.strictEqual(salderingEnded(new Date('2026-12-31T23:00:00Z')), true);
  assert.strictEqual(salderingEnded(new Date('2026-11-14T12:00:00Z')), false);
  console.log('Test H (saldering end boundary): PASSED');
}

console.log('supplier-presets: all tests PASSED');
