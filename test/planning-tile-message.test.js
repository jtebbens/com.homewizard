'use strict';

// "Batterij Vandaag" tile must never end its stream with zero bytes (Homey caches the empty
// response and hides the tile until the app restarts). Every empty exit sends a text tile with the
// reason; a schedule with no slot from now on puts the reason in the normal chart's subtitle.

const assert = require('assert');
const Module = require('module');
const v8 = require('v8');

const origLoad = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'homey') return { Device: class {}, App: class {}, Driver: class {} };
  return origLoad.call(this, req, ...rest);
};
const Device = require('../drivers/battery-policy/device.js');
Module._load = origLoad;
const ChartRenderer = require('../lib/chart-renderer');
const proto = Device.prototype;

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); passed++; } catch (e) { console.error(`  ✗ ${name}: ${e.message}`); failed++; }
}

const HOUR = 3600000;
const slot = (ts) => ({ ts, hour: new Date(ts).getUTCHours(), price: 0.2, mode: 'standby', soc: 50, pvW: 0 });

// Build a device whose Today stream callback we can fire, with the renderer stubbed.
async function setup({ predictive = false, heapMb = 20 } = {}) {
  const calls = { message: [], planning: [], logs: [] };
  const orig = { m: ChartRenderer.streamMessageChart, p: ChartRenderer.streamPlanningChart, h: v8.getHeapStatistics };
  ChartRenderer.streamMessageChart = async (stream, lines) => { calls.message.push(lines); stream.write('x'); stream.end(); };
  ChartRenderer.streamPlanningChart = async (stream, compact) => { calls.planning.push(compact); stream.write('x'); stream.end(); };
  v8.getHeapStatistics = () => ({ used_heap_size: heapMb * 1048576 });
  const images = {};
  const d = Object.create(proto);
  d.log = (m) => calls.logs.push(String(m));
  d.error = () => {};
  d._isPredictiveMode = predictive;
  d.homey = { images: { createImage: async () => ({ setStream(fn) { this.fn = fn; }, update: async () => {} }) } };
  d.setCameraImage = async (id, title, img) => { images[id] = img; };
  const restore = () => { ChartRenderer.streamMessageChart = orig.m; ChartRenderer.streamPlanningChart = orig.p; v8.getHeapStatistics = orig.h; };
  const fire = async () => {
    let bytes = 0;
    const stream = { destroyed: false, write: (c) => { bytes += c.length; }, end() {} };
    await images.planning_today.fn(stream);
    return bytes;
  };
  return { d, calls, restore, fire };
}

(async () => {
  console.log('\nplanning tile — never an empty stream\n');
  const now = Date.now();
  const past = Array.from({ length: 6 }, (_, i) => slot(now - (8 - i) * 15 * 60000));
  const future = Array.from({ length: 6 }, (_, i) => slot(now + (i + 1) * 15 * 60000));

  await test('predictive mode → message tile, bytes > 0', async () => {
    const { d, calls, restore, fire } = await setup({ predictive: true });
    try { await d._updatePlanningChart({ slots: past.concat(future) }); assert.ok(await fire() > 0); assert.strictEqual(calls.message.length, 1); assert.ok(/Slim laden/.test(calls.message[0].join(' '))); }
    finally { restore(); }
  });

  await test('heap guard → message tile, bytes > 0', async () => {
    const { d, calls, restore, fire } = await setup({ heapMb: 20 });
    try {
      await d._updatePlanningChart({ slots: past.concat(future) });
      v8.getHeapStatistics = () => ({ used_heap_size: 40 * 1048576 });
      assert.ok(await fire() > 0); assert.strictEqual(calls.message.length, 1); assert.ok(/geheugen/.test(calls.message[0].join(' ')));
    } finally { restore(); }
  });

  await test('no slots for today → message tile, bytes > 0', async () => {
    const { d, calls, restore, fire } = await setup();
    try {
      await d._updatePlanningChart({ slots: past.concat(future) });
      d._chartToday = { slots: [] };
      assert.ok(await fire() > 0); assert.strictEqual(calls.message.length, 1); assert.ok(/nog niet beschikbaar/.test(calls.message[0].join(' ')));
    } finally { restore(); }
  });

  await test('past-only slots → normal chart gets planningNote with the skip reason', async () => {
    const { d, calls, restore, fire } = await setup();
    try {
      d._optSkipReason = 'no prices from now on';
      await d._updatePlanningChart({ slots: past });
      assert.ok(await fire() > 0); assert.strictEqual(calls.planning.length, 1);
      assert.ok(/Geen planning vanaf nu: no prices from now on/.test(calls.planning[0].planningNote), String(calls.planning[0].planningNote));
    } finally { restore(); }
  });

  await test('slots with a future part → no planningNote (regression)', async () => {
    const { d, calls, restore, fire } = await setup();
    try {
      await d._updatePlanningChart({ slots: past.concat(future) });
      await fire();
      assert.strictEqual(calls.planning[0].planningNote, null);
    } finally { restore(); }
  });

  console.log(`\n${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
})();
