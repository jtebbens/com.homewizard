'use strict';

// Regression test: "Back to mDNS discovery" in the repair view.
// Bug 1: the button used window.confirm(), which the Homey webview does not
//        show, so the click handler returned before emitting anything.
// Bug 2: clearing manual_ip only changed the setting; the device kept talking
//        to the manual IP until restart, because mDNS events fire only on change.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
  if (id === 'homey') return { Driver: class {}, Device: class {} };
  return origRequire.apply(this, arguments);
};

async function clearViaRepair(DriverClass) {
  const handlers = {};
  const session = { setHandler: (n, fn) => { handlers[n] = fn; } };
  const calls = [];
  const settings = { manual_ip: '192.168.1.50' };
  const device = {
    getName: () => 'P1',
    getData: () => ({ id: 'abc123' }),
    getSetting: (k) => settings[k],
    getStoreValue: () => null,
    setSettings: async (s) => Object.assign(settings, s),
    reconnectWithManualIP: async (ip) => calls.push(ip),
  };
  const drv = Object.create(DriverClass.prototype);
  drv.homey = { __: (k) => k };
  drv.getDiscoveryStrategy = () => ({
    getDiscoveryResults: () => ({
      other: { id: 'other', address: '192.168.1.9' },
      abc123: { id: 'abc123', address: '192.168.1.77' },
    }),
  });
  await drv.onRepair(session, device);
  await handlers.set_manual_ip({ clear: true });
  return { settings, calls };
}

async function run() {
  for (const p of ['../includes/v1/driver.js', '../includes/v2/Driver']) {
    const { settings, calls } = await clearViaRepair(require(p));
    assert.strictEqual(settings.manual_ip, '', `${p}: manual_ip cleared`);
    assert.deepStrictEqual(calls, ['192.168.1.77'],
      `${p}: device must reconnect to its mDNS address right after clearing`);
    console.log(`✓ ${p}: clear reconnects to discovered IP`);
  }

  const dir = path.join(__dirname, '..', 'drivers');
  for (const d of fs.readdirSync(dir)) {
    const f = path.join(dir, d, 'repair', 'manual_ip.html');
    if (!fs.existsSync(f)) continue;
    const src = fs.readFileSync(f, 'utf8');
    assert.ok(!/[^.\w]confirm\(/.test(src), `${d}: must use Homey.confirm(), not window.confirm()`);
  }
  console.log('✓ repair views use Homey.confirm()');
}

run().catch((e) => { console.error(e); process.exit(1); });
