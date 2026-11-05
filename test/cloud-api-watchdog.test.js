'use strict';
// Watchdog drempel: standaard 60 s (P1, patcht elke seconde), per instantie instelbaar (display patcht ~15 min).
const assert = require('assert');
const WebSocket = require('ws');
const HomeWizardCloudAPI = require('../lib/homewizard-cloud-api');

function run(options, silenceMs) {
  let tick;
  const realSI = global.setInterval; const realST = global.setTimeout;
  global.setInterval = (fn) => { tick = fn; return 0; };
  global.setTimeout = () => 0;
  let api;
  try { api = new HomeWizardCloudAPI(options); } finally { global.setInterval = realSI; global.setTimeout = realST; }
  const logs = [];
  api.log = (m) => logs.push(String(m));
  api.mainWs = { readyState: WebSocket.OPEN, close() {} };
  api.subscribedDevices = new Set();
  api._lastPatchReceived = Date.now() - silenceMs;
  global.setTimeout = () => 0;
  try { tick(); } finally { global.setTimeout = realST; }
  return logs.some((l) => l.includes('[WATCHDOG] No patches'));
}

assert.strictEqual(run({}, 120000), true, 'default: 120 s stilte -> watchdog grijpt in');
assert.strictEqual(run({}, 30000), false, 'default: 30 s stilte -> niets');
assert.strictEqual(run({ watchdogMs: 20 * 60000 }, 15 * 60000), false, 'display: 15 min stilte (normaal interval) -> niets');
assert.strictEqual(run({ watchdogMs: 20 * 60000 }, 25 * 60000), true, 'display: 25 min stilte -> watchdog grijpt in');
console.log('cloud-api-watchdog: 4/4 ok');
