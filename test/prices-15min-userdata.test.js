'use strict';

// 2026-10-17: policy_all_prices_15min (192 slots, ~45 kB) was re-saved ~133x/day (n=976 saves,
// 10-10..17-10) with no unchanged-check. Every settings.set() ships the WHOLE settings object, so each
// save cost the full ~250 kB blob. The 15-min price list now lives in /userdata like policy_soc_plan
// (9d5b3eae) and efficiency_state (a211b81e). Prices are refetchable, but the settings page and the
// widget read them, so a failed file write falls back to settings rather than blanking the UI.
//
// Contract covered here:
//   - the debounced persist writes /userdata/prices-15min.json and does not touch settings for it
//   - estimated slots never reach the file (ROI/history must not score a forecast as a real price)
//   - the legacy settings key is unset after the first successful file write
//   - an unwritable /userdata falls back to settings.set (UI keeps its prices), legacy key kept
//   - readPrices15min prefers the file, falls back to the legacy key, and defaults to []
//   - the hourly list (policy_all_prices) is untouched: still settings

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prices15-'));
process.env.HOMEY_USERDATA_DIR = dir;
const TariffManager = require('../lib/tariff-manager');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.error(`  ✗ ${name}: ${e.message}`); failed++; }
}

const FILE = () => path.join(dir, 'prices-15min.json');
function clean() { try { fs.unlinkSync(FILE()); } catch (_) { /* absent */ } }

const T0 = Date.parse('2026-10-17T10:00:00Z');
const slot = (i, price, extra = {}) => ({ timestamp: new Date(T0 + i * 900_000), price, ...extra });

function makeHomey(initial = {}) {
  const store = { ...initial };
  const sets = [];
  const unsets = [];
  return {
    store, sets, unsets, log() {},
    settings: {
      get: k => store[k],
      set: (k, v) => { sets.push(k); store[k] = v; },
      unset: k => { unsets.push(k); delete store[k]; },
    },
  };
}

function persist(homey, payload) {
  const tm = new TariffManager(homey, { enable_dynamic_pricing: false });
  tm._schedulePricesPersist(payload);
  tm._pricesPersistTimer._onTimeout(); // fire the 60s debounce now
  clearTimeout(tm._pricesPersistTimer);
}

console.log('\npolicy_all_prices_15min on /userdata:');

test('persist writes the file, filters estimated slots, leaves settings alone', () => {
  clean();
  const homey = makeHomey();
  persist(homey, { all15min: [slot(0, 0.20), slot(1, 0.99, { estimated: true })] });
  const onDisk = JSON.parse(fs.readFileSync(FILE(), 'utf8'));
  assert.strictEqual(onDisk.length, 1);
  assert.ok(!onDisk.some(p => p.estimated));
  assert.ok(!homey.sets.includes('policy_all_prices_15min'));
});

test('first successful file write unsets the legacy settings key', () => {
  clean();
  const homey = makeHomey({ policy_all_prices_15min: [slot(0, 0.5)] });
  persist(homey, { all15min: [slot(0, 0.20)] });
  assert.deepStrictEqual(homey.unsets, ['policy_all_prices_15min']);
  assert.strictEqual(homey.store.policy_all_prices_15min, undefined);
});

test('unwritable /userdata falls back to settings.set, legacy key kept', () => {
  clean();
  const homey = makeHomey({ policy_all_prices_15min: [slot(0, 0.5)] });
  process.env.HOMEY_USERDATA_DIR = path.join(dir, 'does', 'not', 'exist');
  try {
    persist(homey, { all15min: [slot(0, 0.20), slot(1, 0.21)] });
  } finally {
    process.env.HOMEY_USERDATA_DIR = dir;
  }
  assert.ok(homey.sets.includes('policy_all_prices_15min'));
  assert.strictEqual(homey.store.policy_all_prices_15min.length, 2);
  assert.deepStrictEqual(homey.unsets, []);
});

test('hourly list still goes to settings', () => {
  clean();
  const homey = makeHomey();
  persist(homey, { all15min: [slot(0, 0.20)], allPrices: [slot(0, 0.20)] });
  assert.ok(homey.sets.includes('policy_all_prices'));
});

test('readPrices15min prefers the file over a stale legacy value', () => {
  clean();
  fs.writeFileSync(FILE(), JSON.stringify([slot(0, 0.30)]));
  const out = TariffManager.readPrices15min(makeHomey({ policy_all_prices_15min: [slot(0, 0.1), slot(1, 0.1)] }));
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].price, 0.30);
});

test('readPrices15min falls back to the legacy key, then to []', () => {
  clean();
  assert.strictEqual(TariffManager.readPrices15min(makeHomey({ policy_all_prices_15min: [slot(0, 0.4)] })).length, 1);
  assert.deepStrictEqual(TariffManager.readPrices15min(makeHomey()), []);
});

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
