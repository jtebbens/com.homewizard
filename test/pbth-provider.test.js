const assert = require('assert');
const PbthProvider = require('../lib/pbth-provider');
const { exportPrice: computeExportPrice } = require('../lib/price-formulas');

// Minimal homey stub
function makeHomey(getApiApp) {
  return {
    log: (...args) => {},
    error: (...args) => {},
    api: { getApiApp: getApiApp || (() => { throw new Error('api.getApiApp not stubbed'); }) }
  };
}

(async () => {
  // ── Test A: getCurrentPrice() timestamp matching (synthetic cache, no fetch) ──
  {
    const provider = new PbthProvider(makeHomey());

    const now = new Date();
    const startThisHour = new Date(now.getTime() - 30 * 60 * 1000); // started 30 minutes ago
    const startNextHour = new Date(startThisHour.getTime() + 60 * 60 * 1000);

    provider.cache = [
      { timestamp: startThisHour, price: 0.1111, exportPrice: 0.05, hour: startThisHour.getHours(), minute: 0 },
      { timestamp: startNextHour, price: 0.2222, exportPrice: 0.06, hour: startNextHour.getHours(), minute: 0 }
    ];

    const price = provider.getCurrentPrice();
    assert.strictEqual(price, 0.1111, 'Expected provider to return the price for the current timestamp window');
    console.log('Test A (PbthProvider timestamp matching): PASSED');
  }

  // ── Test B: fetchPrices() with no deviceId set never calls the API ──
  {
    let called = false;
    const provider = new PbthProvider(makeHomey(() => { called = true; return { get: async () => ({ prices: [] }) }; }));
    const result = await provider.fetchPrices(true);
    assert.deepStrictEqual(result, [], 'No device selected must return an empty array');
    assert.strictEqual(called, false, 'No device selected must never call the app-to-app API');
    console.log('Test B (no deviceId skips the API call): PASSED');
  }

  // ── Test C: dap15 device — native 15-min slots populate cache15min, aggregate to hourly ──
  {
    const base = new Date();
    base.setUTCMinutes(0, 0, 0);
    const slots = [0, 15, 30, 45].map((m, i) => ({
      time: new Date(base.getTime() + m * 60_000).toISOString(),
      importPrice: 0.10 + i * 0.01,
      exportPrice: 0.04 + i * 0.01,
      isForecast: false
    }));

    const homey = makeHomey(appId => {
      assert.strictEqual(appId, 'com.gruijter.powerhour');
      return {
        get: async path => {
          assert.strictEqual(path, '/dap-prices');
          return { prices: [{ deviceId: 'dev-15', deviceName: 'NL_Netherlands', driverType: 'dap15', slots }] };
        }
      };
    });

    const provider = new PbthProvider(homey, { deviceId: 'dev-15' });
    const result = await provider.fetchPrices(true);

    assert.strictEqual(provider.driverType, 'dap15');
    assert.strictEqual(provider.cache15min.length, 4, 'dap15 device must populate native 15-min cache');
    assert.strictEqual(result.length, 1, 'Four quarters in one hour must aggregate to a single hourly slot');
    assert.ok(Math.abs(result[0].price - 0.115) < 1e-9, 'Hourly aggregate must average the four import prices');
    // exportPrice is derived (reconstructed spot -> price-formulas.exportPrice), not passed
    // through raw — PBTH's own exportPrice mirrors importPrice 1:1, see _mapSlot.
    const expectedExportAvg = slots.reduce((sum, s) =>
      sum + computeExportPrice(s.importPrice / 1.21 - provider.markup, provider.exportAddon, provider.exportMultiplier), 0) / slots.length;
    assert.ok(Math.abs(result[0].exportPrice - expectedExportAvg) < 1e-9, 'Hourly aggregate must average the four derived export prices');
    console.log('Test C (dap15 device: native 15-min + hourly aggregate): PASSED');
  }

  // ── Test D: dap device — hourly-only slots, cache15min stays null (no fabricated quarters) ──
  {
    const base = new Date();
    base.setUTCMinutes(0, 0, 0);
    const slots = [0, 1].map(h => ({
      time: new Date(base.getTime() + h * 3_600_000).toISOString(),
      importPrice: 0.20 + h * 0.01,
      exportPrice: 0.08
    }));

    const homey = makeHomey(() => ({
      get: async () => ({ prices: [{ deviceId: 'dev-1h', deviceName: 'Zonneplan', driverType: 'dap', slots }] })
    }));

    const provider = new PbthProvider(homey, { deviceId: 'dev-1h' });
    const result = await provider.fetchPrices(true);

    assert.strictEqual(provider.driverType, 'dap');
    assert.strictEqual(provider.cache15min, null, 'dap device must not populate a native 15-min cache');
    assert.strictEqual(result.length, 2);
    assert.strictEqual(result[0].price, 0.20);
    console.log('Test D (dap device: hourly only, no fabricated 15-min): PASSED');
  }

  // ── Test E: chosen deviceId not present in the response → falsy, no throw ──
  {
    const homey = makeHomey(() => ({
      get: async () => ({ prices: [{ deviceId: 'some-other-device', deviceName: 'X', driverType: 'dap15', slots: [] }] })
    }));

    const provider = new PbthProvider(homey, { deviceId: 'missing-device' });
    const result = await provider.fetchPrices(true);
    assert.deepStrictEqual(result, [], 'Unknown deviceId must resolve to an empty array, not throw');
    console.log('Test E (unknown deviceId → falsy, no throw): PASSED');
  }

  // ── Test F: device present but slots[] empty → falsy, no throw ──
  {
    const homey = makeHomey(() => ({
      get: async () => ({ prices: [{ deviceId: 'dev-empty', deviceName: 'Empty', driverType: 'dap15', slots: [] }] })
    }));

    const provider = new PbthProvider(homey, { deviceId: 'dev-empty' });
    const result = await provider.fetchPrices(true);
    assert.deepStrictEqual(result, [], 'Empty slots[] must resolve to an empty array, not throw');
    console.log('Test F (empty slots[] → falsy, no throw): PASSED');
  }

  // ── Test G: app not installed / API call rejects → falsy, no throw ──
  {
    const homey = makeHomey(() => ({ get: async () => { throw new Error('app not installed'); } }));
    const provider = new PbthProvider(homey, { deviceId: 'dev-1h' });
    const result = await provider.fetchPrices(true);
    assert.deepStrictEqual(result, [], 'A rejected app-to-app call must resolve to an empty array, not throw');
    console.log('Test G (API rejection → falsy, no throw): PASSED');
  }

  // ── Test H: on API failure, a previously-populated cache is returned stale rather than dropped ──
  {
    const homey = makeHomey(() => ({ get: async () => { throw new Error('network error'); } }));
    const provider = new PbthProvider(homey, { deviceId: 'dev-1h' });
    const staleSlot = { timestamp: new Date(), price: 0.30, exportPrice: 0.1, hour: 0, minute: 0 };
    provider.cache = [staleSlot];

    const result = await provider.fetchPrices(true);
    assert.deepStrictEqual(result, [staleSlot], 'A fetch failure must return the stale cache, not wipe it');
    console.log('Test H (fetch failure returns stale cache): PASSED');
  }

  // ── Test I: getAll15MinPrices() must carry a derived exportPrice through — this array feeds
  // compute() directly (tariff-manager.js merges it with native-source priority over the expanded
  // hourly fallback), so a dropped/raw-passthrough field here silently starves the DP of real
  // per-slot export values (PBTH's own exportPrice mirrors importPrice 1:1). ──
  {
    const base = new Date();
    base.setUTCMinutes(0, 0, 0);
    const slots = [0, 15, 30, 45].map((m, i) => ({
      time: new Date(base.getTime() + m * 60_000).toISOString(),
      importPrice: 0.10 + i * 0.01,
      exportPrice: 0.04 + i * 0.01 // PBTH's own value — must NOT be the one that comes out
    }));

    const homey = makeHomey(() => ({
      get: async () => ({ prices: [{ deviceId: 'dev-15', deviceName: 'NL_Netherlands', driverType: 'dap15', slots }] })
    }));

    const options = { deviceId: 'dev-15', markup: 0.10, exportAddon: 0.02, exportMultiplier: 1.10 };
    const provider = new PbthProvider(homey, options);
    await provider.fetchPrices(true);

    const quarters = provider.getAll15MinPrices();
    assert.strictEqual(quarters.length, 4);
    assert.ok(quarters.every(q => typeof q.exportPrice === 'number'), 'getAll15MinPrices() dropped exportPrice');
    const expected0 = computeExportPrice(slots[0].importPrice / 1.21 - options.markup, options.exportAddon, options.exportMultiplier);
    assert.ok(Math.abs(quarters[0].exportPrice - expected0) < 1e-9,
      'exportPrice must be derived via price-formulas from the reconstructed spot, not PBTH\'s raw passthrough');
    console.log('Test I (getAll15MinPrices carries a derived exportPrice): PASSED');
  }

  // ── PBTH v9 (beta-v9, commit 1932f469): `/dap-prices` is removed, `/prices` replaces it, and the
  // new Energy Price driver reports driverType 'price' with an explicit priceInterval + commodity.
  function v9Homey(devices) {
    return makeHomey(() => ({
      get: async path => {
        if (path === '/prices') return { prices: devices };
        throw new Error(`Not Found: ${path}`);
      }
    }));
  }
  const _quarterSlots = () => {
    const base = new Date();
    base.setUTCMinutes(0, 0, 0);
    return [0, 15, 30, 45].map((m, i) => ({
      time: new Date(base.getTime() + m * 60_000).toISOString(),
      importPrice: 0.10 + i * 0.01,
      exportPrice: 0.10 + i * 0.01,
      isForecast: false
    }));
  };

  // ── Test J: v9 'price' device with 15-min slots → fetched via /prices, quarters kept ──
  {
    const devices = [{ deviceId: 'p15', deviceName: 'Stroomprijs NL', driverType: 'price', commodity: 'power', tariffType: 'dynamic', priceInterval: 15, slots: _quarterSlots() }];
    const provider = new PbthProvider(v9Homey(devices), { deviceId: 'p15' });
    const result = await provider.fetchPrices(true);
    assert.ok(Array.isArray(provider.cache15min) && provider.cache15min.length === 4, 'v9 15-min price device must populate cache15min');
    assert.strictEqual(result.length, 1, 'v9 four quarters must aggregate to one hourly slot');
    assert.ok(Math.abs(result[0].price - 0.115) < 1e-9);
    console.log('Test J (v9 /prices, 15-min price device): PASSED');
  }

  // ── Test K: v9 'price' device with 60-min slots → no 15-min cache ──
  {
    const base = new Date();
    base.setUTCMinutes(0, 0, 0);
    const slots = [0, 1].map(h => ({ time: new Date(base.getTime() + h * 3600_000).toISOString(), importPrice: 0.2 + h * 0.1, exportPrice: 0.2, isForecast: false }));
    const devices = [{ deviceId: 'p60', deviceName: 'Stroom vast', driverType: 'price', commodity: 'power', tariffType: 'fixed', priceInterval: 60, slots }];
    const provider = new PbthProvider(v9Homey(devices), { deviceId: 'p60' });
    const result = await provider.fetchPrices(true);
    assert.strictEqual(provider.cache15min, null, 'v9 hourly price device must not populate cache15min');
    assert.strictEqual(result.length, 2);
    console.log('Test K (v9 /prices, hourly price device): PASSED');
  }

  // ── Test L: device list on v9 → /prices works, gas devices are not offered ──
  {
    const devices = [
      { deviceId: 'p15', deviceName: 'Stroomprijs NL', driverType: 'price', commodity: 'power', priceInterval: 15, slots: [] },
      { deviceId: 'g1', deviceName: 'Gasprijs', driverType: 'price', commodity: 'gas', priceInterval: 60, slots: [] },
      { deviceId: 'g2', deviceName: 'Gas oud', driverType: 'dapg', slots: [] }
    ];
    const list = await PbthProvider.fetchDeviceList(v9Homey(devices));
    assert.deepStrictEqual(list.map(d => d.deviceId), ['p15'], 'Only electricity devices may be offered for selection');
    console.log('Test L (v9 device list, gas filtered): PASSED');
  }

  // ── Test M: v8 app (no /prices yet) → falls back to /dap-prices ──
  {
    const homey = makeHomey(() => ({
      get: async path => {
        if (path === '/dap-prices') return { prices: [{ deviceId: 'd15', deviceName: 'NL', driverType: 'dap15', slots: _quarterSlots() }] };
        throw new Error(`Not Found: ${path}`);
      }
    }));
    const provider = new PbthProvider(homey, { deviceId: 'd15' });
    const result = await provider.fetchPrices(true);
    assert.strictEqual(result.length, 1, 'v8 fallback to /dap-prices must still deliver prices');
    assert.strictEqual(provider.cache15min.length, 4);
    const list = await PbthProvider.fetchDeviceList(homey);
    assert.deepStrictEqual(list.map(d => d.deviceId), ['d15'], 'v8 device list must still work via /dap-prices');
    console.log('Test M (v8 /dap-prices fallback): PASSED');
  }

  console.log('pbth-provider.test.js: all assertions passed');
})().catch(err => {
  console.error('pbth-provider.test.js FAILED:', err.message);
  process.exit(1);
});
