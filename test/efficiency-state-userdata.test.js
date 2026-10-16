'use strict';

// 2026-10-16: efficiency_state (efficiency + the last 60 charge/discharge cycles, 16.2 kB) lived in
// homey.settings although nothing in the UI reads it. Every settings.set() ships the WHOLE settings
// object, so it cost 16 kB on every unrelated write. It moves to /userdata like policy_soc_plan did
// (9d5b3eae). Unlike a provider cache this is LEARNED state, so a failed file write must not lose it.
//
// Contract covered here:
//   - save() writes the state to /userdata and removes the legacy settings key
//   - the constructor prefers the /userdata file over a stale legacy settings value
//   - a legacy-only install seeds the state once, and the first save migrates it
//   - an unwritable /userdata falls back to settings.set (state never silently dropped)
//   - nothing stored anywhere gives the default state

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'effstate-'));
process.env.HOMEY_USERDATA_DIR = dir;
const EfficiencyEstimator = require('../lib/efficiency-estimator');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); console.log(`  ✓ ${name}`); passed++; }
  catch (e) { console.error(`  ✗ ${name}: ${e.message}`); failed++; }
}

const FILE = () => path.join(dir, 'efficiency-state.json');
function clean() { try { fs.unlinkSync(FILE()); } catch (_) { /* absent */ } }

function makeHomey(initial = {}) {
  const store = { ...initial };
  const sets = [];
  const unsets = [];
  return {
    store, sets, unsets,
    settings: {
      get: k => store[k],
      set: (k, v) => { sets.push(k); store[k] = v; },
      unset: k => { unsets.push(k); delete store[k]; },
    },
    log: () => {},
  };
}

console.log('\nefficiency_state on /userdata:');

test('save() writes /userdata and does not touch settings', () => {
  clean();
  const homey = makeHomey();
  const est = new EfficiencyEstimator(homey);
  est.state.efficiency = 0.81;
  est.save();
  assert.strictEqual(JSON.parse(fs.readFileSync(FILE(), 'utf8')).efficiency, 0.81);
  assert.deepStrictEqual(homey.sets, []);
});

test('constructor reads the /userdata file over a stale legacy settings value', () => {
  clean();
  fs.writeFileSync(FILE(), JSON.stringify({ efficiency: 0.9, cycles: [1, 2] }));
  const est = new EfficiencyEstimator(makeHomey({ efficiency_state: { efficiency: 0.5, cycles: [] } }));
  assert.strictEqual(est.state.efficiency, 0.9);
  assert.deepStrictEqual(est.state.cycles, [1, 2]);
});

test('legacy-only install seeds the state, first save migrates and unsets the key', () => {
  clean();
  const homey = makeHomey({ efficiency_state: { efficiency: 0.77, cycles: [{ rte: 0.8 }] } });
  const est = new EfficiencyEstimator(homey);
  assert.strictEqual(est.state.efficiency, 0.77);
  assert.strictEqual(fs.existsSync(FILE()), false, 'constructor must not write');
  est.save();
  assert.strictEqual(JSON.parse(fs.readFileSync(FILE(), 'utf8')).cycles.length, 1);
  assert.deepStrictEqual(homey.unsets, ['efficiency_state']);
  assert.strictEqual(homey.store.efficiency_state, undefined);
});

test('unwritable /userdata falls back to settings.set, legacy key kept', () => {
  clean();
  const homey = makeHomey();
  const est = new EfficiencyEstimator(homey);
  est.state.efficiency = 0.66;
  process.env.HOMEY_USERDATA_DIR = path.join(dir, 'does', 'not', 'exist');
  try {
    est.save();
  } finally {
    process.env.HOMEY_USERDATA_DIR = dir;
  }
  assert.deepStrictEqual(homey.sets, ['efficiency_state']);
  assert.strictEqual(homey.store.efficiency_state.efficiency, 0.66);
  assert.deepStrictEqual(homey.unsets, []);
});

test('nothing stored anywhere gives the default state', () => {
  clean();
  const est = new EfficiencyEstimator(makeHomey());
  assert.strictEqual(est.state.efficiency, 0.75);
  assert.deepStrictEqual(est.state.cycles, []);
});

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
