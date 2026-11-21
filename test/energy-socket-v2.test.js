'use strict';

// energy_socket_v2: APIv2 Energy Socket (HWE-SKT). Poll maps /api/measurement + /api/system
// onto capabilities; onoff/locked/dim write via PUT /api/system; locked socket refuses onoff.

const assert = require('assert');
const Module = require('module');

const fetchCalls = [];
const apiCalls = [];
let useRealApi = false;

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'homey') return { Device: class {}, Driver: class {}, App: class {} };
  if (id.endsWith('/fetchWithTimeout')) {
    return async (url, opts) => {
      fetchCalls.push({ url, opts });
      return { ok: true, text: async () => '{}' };
    };
  }
  if (id.endsWith('/v2/Api') && !useRealApi) {
    const api = {};
    for (const fn of ['setSystem', 'identify', 'setCloudOn', 'setCloudOff']) {
      api[fn] = async (...args) => { apiCalls.push([fn, ...args.slice(2)]); };
    }
    api.getMeasurement = async () => ({
      power_w: 123, voltage_v: 230, current_a: 1.5,
      energy_import_kwh: 10, energy_export_kwh: 2.5,
    });
    api.getSystem = async () => ({
      power_on: true, switch_lock: false, status_led_brightness_pct: 40, wifi_rssi_db: -61,
    });
    return api;
  }
  return origRequire.apply(this, arguments);
};

async function run() {
  // 1) Real Api.setSystem: PUT /api/system with JSON body
  useRealApi = true;
  const realApi = require('../includes/v2/Api');
  useRealApi = false;
  await realApi.setSystem('https://1.2.3.4', 'tok', { power_on: false });
  assert.strictEqual(fetchCalls[0].url, 'https://1.2.3.4/api/system');
  assert.strictEqual(fetchCalls[0].opts.method, 'PUT');
  assert.strictEqual(fetchCalls[0].opts.body, '{"power_on":false}');
  assert.strictEqual(fetchCalls[0].opts.headers.Authorization, 'Bearer tok');

  // 2) Device
  const Device = require('../drivers/energy_socket_v2/device.js');
  const caps = {};
  const listeners = {};
  const dev = Object.create(Device.prototype);
  Object.assign(dev, {
    url: 'https://1.2.3.4',
    token: 'tok',
    _pollInFlight: false,
    getSettings: () => ({ polling_interval: 10 }),
    getStoreValue: () => 'https://1.2.3.4',
    setStoreValue: async () => {},
    getCapabilityValue: (c) => caps[c],
    setCapabilityValue: async (c, v) => { caps[c] = v; },
    registerCapabilityListener: (c, fn) => { listeners[c] = fn; },
    setAvailable: async () => {},
    setUnavailable: async () => {},
    error: () => {},
    log: () => {},
  });

  await dev.onPoll();
  assert.strictEqual(caps.measure_power, 123);
  assert.strictEqual(caps.measure_voltage, 230);
  assert.strictEqual(caps.measure_current, 1.5);
  assert.strictEqual(caps['meter_power.import'], 10);
  assert.strictEqual(caps['meter_power.export'], 2.5);
  assert.strictEqual(caps.meter_power, 7.5);
  assert.strictEqual(caps.onoff, true);
  assert.strictEqual(caps.locked, false);
  assert.strictEqual(caps.dim, 0.4);
  assert.strictEqual(caps.rssi, -61);

  dev._registerCapabilityListeners();
  await listeners.onoff(false);
  await listeners.locked(true);
  await listeners.dim(0.55);
  await listeners.identify();
  assert.deepStrictEqual(apiCalls, [
    ['setSystem', { power_on: false }],
    ['setSystem', { switch_lock: true }],
    ['setSystem', { status_led_brightness_pct: 55 }],
    ['identify'],
  ]);

  // 3) Locked socket refuses onoff, sends nothing
  caps.locked = true;
  apiCalls.length = 0;
  await assert.rejects(() => listeners.onoff(false), /locked/);
  assert.strictEqual(apiCalls.length, 0);

  console.log('energy-socket-v2 OK');
}

run().catch((e) => { console.error(e); process.exit(1); });
