'use strict';

const Homey = require('homey');
const fetch = require('node-fetch');
const https = require('https');
const WebSocketManager = require('../../includes/v2/Ws');
const wsDebug = require('../../includes/v2/wsDebug');
const api = require('../../includes/v2/Api');
const debug = false;

// Per-device HTTPS agent is created in onInit() and destroyed in onUninit()


// ---------------------------------------------------------
// estimateBatteryKWh (unchanged)
// ---------------------------------------------------------
function estimateBatteryKWh(loadPct, cycles, inverterEfficiency) {
  const nominalCapacity = 2.688; // HW battery spec: 2688 Wh per unit
  const referenceCycles = 6000;
  const referenceDegradation = 0.7;

  const degradationRate = (1 - referenceDegradation) / referenceCycles;
  let degradationFactor = 1 - (degradationRate * cycles);
  degradationFactor = Math.max(degradationFactor, 0);

  if (inverterEfficiency < 0.75) inverterEfficiency = 0.75;

  return nominalCapacity * inverterEfficiency * (loadPct / 100) * degradationFactor;
}

// ---------------------------------------------------------
// checkSoCDrift (unchanged)
// ---------------------------------------------------------
function checkSoCDrift({
  previousSoC,
  previousTimestamp,
  currentSoC,
  currentPowerW,
  batteryCapacityWh = 2470
}) {
  // Geen vorige meting → geen drift
  if (previousSoC === undefined || previousTimestamp === undefined) {
    return { drift: false };
  }

  const now = Date.now();
  const deltaTimeMin = (now - previousTimestamp) / 60000;

  // Moet lang genoeg duren om cloudy PV noise te filteren
  // BMS calibratie: 45min @ 75W + 15min @ 800W = sustained pattern
  if (deltaTimeMin < 20) {
    return { drift: false };
  }

  // SoC moet stuck zijn op 0% (zowel vorige als huidige meting)
  if (previousSoC !== 0 || currentSoC !== 0) {
    return { drift: false };
  }

  // Must be actively charging (not idle or discharging)
  if (currentPowerW < 50) {
    return { drift: false };
  }

  // BMS calibration signatures:
  // Phase 1: ~75W for 45min+ (50-150W range to catch variations)
  // Phase 2: ~800W for 15min+ (700-900W range for full power phase)
  const isLowPowerCalibration = currentPowerW >= 50 && currentPowerW <= 150 && deltaTimeMin >= 20;
  const isHighPowerCalibration = currentPowerW >= 700 && currentPowerW <= 900 && deltaTimeMin >= 20;

  // 20+ minuten laden terwijl SoC stuck op 0% → zeer waarschijnlijk BMS drift
  // (cloudy PV zou niet zo consistent zijn over 20min+)
  if (isLowPowerCalibration || isHighPowerCalibration) {
    return { drift: true };
  }

  return { drift: false };
}

// ---------------------------------------------------------
// computeChargeStuckAnchor
// Anchor the drift timer to when CHARGING began while SoC is stuck at 0%,
// not to when SoC last changed. A battery left empty+idle overnight keeps
// SoC=0 for hours; without this the drift delta counts that idle time and
// fires the moment a legitimate planned to_full starts (false positive).
// Returns the timestamp charging-while-stuck started, or null when not
// charging or SoC has moved off 0% (reset).
// ---------------------------------------------------------
function computeChargeStuckAnchor(prevAnchor, powerW, soc, now) {
  const charging = Math.abs(powerW) >= 50;
  const stuck    = soc === 0;
  if (charging && stuck) return prevAnchor ?? now; // keep running anchor, or start now
  return null; // idle, or SoC left 0% → reset
}




// ---------------------------------------------------------
// Grid frequency watch: fire once when leaving 49.8-50.2 Hz, re-arm only
// after returning inside 49.85-50.15 Hz. Missing/zero readings (battery
// idle or offline) leave the state untouched and never fire.
// ---------------------------------------------------------
function checkFrequencyOutOfRange(wasOut, hz) {
  if (!Number.isFinite(hz) || hz <= 0) return { out: wasOut, fire: false };
  if (wasOut) return { out: hz < 49.85 || hz > 50.15, fire: false };
  const out = hz < 49.8 || hz > 50.2;
  return { out, fire: out };
}

// ---------------------------------------------------------
// battery_low_runtime: fire when time-to-empty CROSSES the flow's threshold
// (previous null = discharge just started). tte <= 0 means not discharging.
// ---------------------------------------------------------
function shouldFireLowRuntime(thresholdMin, previousMin, currentMin) {
  if (typeof thresholdMin !== 'number' || !Number.isFinite(thresholdMin)) return false;
  if (!Number.isFinite(currentMin) || currentMin <= 0) return false;
  if (currentMin > thresholdMin) return false;
  return previousMin == null || previousMin > thresholdMin;
}

// battery_full: fire once when SoC reaches 100% (needs a previous reading).
function checkBatteryFull(prevSoc, soc) {
  return typeof prevSoc === 'number' && Number.isFinite(soc) && soc >= 100 && prevSoc < 100;
}

// ---------------------------------------------------------
// getWifiQuality (unchanged)
// ---------------------------------------------------------
function getWifiQuality(strength) {
  if (typeof strength !== 'number') return 'Unknown';
  if (strength >= -30) return 'Excellent';
  if (strength >= -60) return 'Strong';
  if (strength >= -70) return 'Moderate';
  if (strength >= -80) return 'Weak';
  if (strength >= -90) return 'Poor';
  return 'Unusable';
}

// ---------------------------------------------------------
// updateCapability (unchanged)
// ---------------------------------------------------------
async function updateCapability(device, capability, value) {
  if (device.__deleted) return; // Skip write during uninit/teardown → prevents IPCSocket EPIPE
  const current = device.getCapabilityValue(capability);

  if (value === undefined || value === null) return;

  if (!device.hasCapability(capability)) {
    try {
      await device.addCapability(capability);
      device.log(`➕ Added capability "${capability}"`);
    } catch (err) {
      if (err && (err.code === 409 || err.statusCode === 409 || (err.message && err.message.includes('capability_already_exists')))) {
        device.log(`Capability already exists: ${capability} — ignoring`);
      } else {
        device.error(err);
      }
    }
  }

  if (current !== value) {
    await device.setCapabilityValue(capability, value).catch(device.error);
  }
}


// ---------------------------------------------------------
// fetchWithTimeout (unchanged)
// ---------------------------------------------------------

function fetchWithTimeout(url, options = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  return fetch(url, { ...options, signal: controller.signal })
    .finally(() => clearTimeout(timeout));
}


// ---------------------------------------------------------
// DEVICE CLASS
// ---------------------------------------------------------
module.exports = class HomeWizardPluginBattery extends Homey.Device {

  async onInit() {
    this.homey.app.bumpDeviceCount?.('plugin_battery');
    this.homey.app.logMem?.('[plugin_battery] onInit-start');
    wsDebug.init(this.homey);

    this._pollErrorCount = 0;
    this._lastPollAt = 0;

    // Per-device HTTPS agent — destroyed in onUninit() to prevent socket accumulation
    this._httpsAgent = new https.Agent({
      rejectUnauthorized: false,
      keepAlive: true,
      keepAliveMsecs: 15000,
      maxSockets: 2,
      maxFreeSockets: 2,
    });

    if (this.hasCapability('battery_soc')) {
      this.removeCapability('battery_soc').catch(this.error);
    }

    await this._updateCapabilities();
    await this._ensureTargetPowerModeDevice();
    await this._registerCapabilityListeners();

    this.previousChargingState = null;
    this.previousTimeToEmpty = null;
    this.previousStateOfCharge = null;
    this._faultAlarmActive = false;
    this.lastMeasurementAt = Date.now(); // treat startup as first measurement
    this._prevTimeToFull = this.getCapabilityValue('time_to_full') ?? 0;
    this._prevTimeToEmpty = this.getCapabilityValue('time_to_empty') ?? 0;
    this._lastComputedTte = null;
    this._lastComputedTtf = null;
    this._fullPrevSoc = null;
    this.homey.flow
      .getDeviceTriggerCard('battery_full_soon')
      .registerRunListener(async (args, state) => shouldFireLowRuntime(args.minutes, state.previous, state.minutes));
    this.homey.flow
      .getDeviceTriggerCard('battery_low_runtime')
      .registerRunListener(async (args, state) => shouldFireLowRuntime(args.minutes, state.previous, state.minutes));
    this._lastDiscoveryIP = null;

    this.token = await this.getStoreValue('token');

    const settings = { use_polling: false, ...this.getSettings() };
    this.log('Plugin Battery settings:', settings);

    if (!this.url && settings.url) {
      this.url = settings.url;
      this.log(`Restored URL from settings: ${this.url}`);
    }

    if (settings.polling_interval == null) {
      await this.setSettings({ polling_interval: 10 });
      settings.polling_interval = 10;
    }

    // Stop old WS if present
    if (this.wsManager) {
      this.wsManager.stop();
      this.wsManager = null;
    }

    // Bind handler functions ONCE to avoid creating new function objects on every reconnect (memory leak)
    this._boundLog = this.log.bind(this);
    this._boundError = this.error.bind(this);
    this._boundSetAvailable = this.setAvailable.bind(this);
    this._boundGetSetting = this.getSetting.bind(this);
    this._boundHandleMeasurement = (data) => {
      this.lastWsMeasurementAt = Date.now();
      this._handleMeasurement(data);
    };
    this._boundHandleSystem = this._handleSystem.bind(this);

    // -----------------------------------------------------
    // SELECT DATA SOURCE
    // -----------------------------------------------------
    if (settings.use_polling) {
      const intervalSec = Math.max(settings.polling_interval || 10, 5);
      // ✅ CPU FIX: Stagger startup across devices (spread over 0-30s)
      // Prevents thundering herd: all 3 batteries firing first TLS poll simultaneously
      const startupDelay = Math.floor(Math.random() * 30000);
      this.log(`⏱️ Polling enabled at init, interval ${intervalSec}s, startup delay ${Math.round(startupDelay/1000)}s`);

      this._startupPollTimeout = setTimeout(() => {
        if (this.__deleted) return;
        this._startupPollTimeout = null;
        this.onPoll().catch(this.error);
        this.onPollInterval = setInterval(
          this.onPoll.bind(this),
          intervalSec * 1000
        );
      }, startupDelay);

    } else {
      // ✅ CPU FIX: Stagger WS startup across devices (spread over 0-30s) — same
      // thundering-herd fix as the polling branch above, applied here too: multiple
      // plugin_battery devices in WS mode were opening TLS handshakes simultaneously.
      const wsStartupDelay = Math.floor(Math.random() * 30000);
      this.log(`🔌 WebSocket enabled at init, startup delay ${Math.round(wsStartupDelay / 1000)}s`);

      this._startupWsTimeout = setTimeout(() => {
        if (this.__deleted) return;
        this._startupWsTimeout = null;

        this.wsManager = new WebSocketManager({
          device: this,
          url: this.url,
          token: this.token,
          log: this._boundLog,
          error: this._boundError,
          setAvailable: this._boundSetAvailable,
          getSetting: this._boundGetSetting,
          handleMeasurement: this._boundHandleMeasurement,
          handleSystem: this._boundHandleSystem,
          measurementThrottleMs: 5000, // ✅ CPU FIX: 5s for battery (was 2s) — 4 devices × 30/min instead of 4 × 120/min
          onJournalEvent: (type, deviceId, data) => {
            if (type === 'snapshot') wsDebug.snapshot(deviceId, data);
            else wsDebug.log(type, deviceId, typeof data === 'string' ? data : JSON.stringify(data));
          },
        });

        this.wsManager.start();

        // Idle watchdog
        this._wsIdleWatchdog = setInterval(() => {
          const last = this.lastWsMeasurementAt || 0;
          const diff = Date.now() - last;

          if (diff > 10 * 60 * 1000) {
            this.log(`🕒 WS idle for ${diff}ms → fallback poll`);
            this._fallbackPoll();
          }
        }, 60000);

        // Stale WS watchdog
        this._wsWatchdog = setInterval(() => {
          const staleMs = Date.now() - (this.wsManager?.lastMeasurementAt || 0);
          if (!this.getSettings().use_polling && staleMs > 190000) {
            this.log(`🕒 WS stale >3min (${staleMs}ms), restarting`);
            this.wsManager?.restartWebSocket();
          }

          // Fault detection: if measurement data stale >5 min (restart attempts failed),
          // battery is likely in fault/unresponsive state. Trigger alarm + flow.
          const dataStaleSec = Date.now() - (this.lastMeasurementAt || 0);
          if (dataStaleSec > 300_000 && !this._faultAlarmActive) {
            this._faultAlarmActive = true;
            this.log(`⚠️ Battery unresponsive — no data for ${Math.round(dataStaleSec / 1000)}s`);
            this.setCapabilityValue('alarm_generic', true).catch(this.error);
            this.homey.flow
              .getDeviceTriggerCard('battery_unresponsive')
              .trigger(this)
              .catch(this.error);
          }
        }, 60000);

        // Battery group updater (reduced from 10s to 60s to lower CPU usage)
        this._batteryGroupInterval = setInterval(() => {
          this._updateBatteryGroup();
        }, 60000);
      }, wsStartupDelay);
    }

    this.homey.app.logMem?.('[plugin_battery] onInit-done');
  }

  onUninit() {
    // Cleanup intervals and timers when app stops/crashes
    this.__deleted = true;

    if (this._startupPollTimeout) {
      clearTimeout(this._startupPollTimeout);
      this._startupPollTimeout = null;
    }
    if (this._startupWsTimeout) {
      clearTimeout(this._startupWsTimeout);
      this._startupWsTimeout = null;
    }
    if (this._wsWatchdog) {
      clearInterval(this._wsWatchdog);
      this._wsWatchdog = null;
    }
    if (this._wsIdleWatchdog) {
      clearInterval(this._wsIdleWatchdog);
      this._wsIdleWatchdog = null;
    }
    if (this._wsReconnectTimeout) {
      clearTimeout(this._wsReconnectTimeout);
      this._wsReconnectTimeout = null;
    }
    if (this.onPollInterval) {
      clearInterval(this.onPollInterval);
      this.onPollInterval = null;
    }
    if (this._batteryGroupInterval) {
      clearInterval(this._batteryGroupInterval);
      this._batteryGroupInterval = null;
    }
    if (this._settingsFlushTimer) {
      this.homey.clearTimeout(this._settingsFlushTimer);
      this._settingsFlushTimer = null;
    }
    if (this._settingsQueue) this._settingsQueue.clear();

    if (this.wsManager) {
      this.wsManager.stop();
      this.wsManager = null;
    }

    // Destroy HTTPS agent to close all keep-alive TLS sockets
    if (this._httpsAgent) {
      this._httpsAgent.destroy();
      this._httpsAgent = null;
    }
  }

  onDeleted() {
    // Call onUninit to cleanup timers/intervals
    this.onUninit();

    // Remove from battery group (only on explicit device deletion)
    const batteryId = this.getData().id;
    const group = this.homey.settings.get('pluginBatteryGroup') || {};
    if (group[batteryId]) {
      delete group[batteryId];
      this.homey.settings.set('pluginBatteryGroup', group);
      this.log(`Battery ${batteryId} removed from pluginBatteryGroup`);
    }
  }

  /**
   * Discovery handlers
   */
  async onDiscoveryAvailable(discoveryResult) {
    const newIP = discoveryResult.address;

    if (!this._lastDiscoveryIP) {
      this._lastDiscoveryIP = newIP;
      this.url = `https://${newIP}`;
      this.log(`🌐 Discovery: initial IP ${newIP}`);
      await this.setSettings({ url: this.url }).catch(this.error);
      return;
    }

    if (this._lastDiscoveryIP === newIP) {
      this.log(`🌐 Discovery: IP unchanged (${newIP})`);
      return;
    }

    this._lastDiscoveryIP = newIP;
    this.url = `https://${newIP}`;
    this.log(`🌐 Discovery: IP changed → ${newIP}`);
    await this.setSettings({ url: this.url }).catch(this.error);

    this._rebuildWebSocketDebounced();
  }

  async onDiscoveryAddressChanged(discoveryResult) {
    const newIP = discoveryResult.address;

    if (this._lastDiscoveryIP === newIP) {
      this.log(`🌐 AddressChanged: IP unchanged (${newIP})`);
      return;
    }

    this._lastDiscoveryIP = newIP;
    this.url = `https://${newIP}`;
    this.log(`🌐 Address changed → ${newIP}`);
    await this.setSettings({ url: this.url }).catch(this.error);

    this._rebuildWebSocketDebounced();
  }

  async onDiscoveryLastSeenChanged(discoveryResult) {
    const newIP = discoveryResult.address;

    if (this._lastDiscoveryIP !== newIP) {
      this._lastDiscoveryIP = newIP;
      this.url = `https://${newIP}`;
      this.log(`📡 LastSeen: IP updated → ${newIP}`);
      await this.setSettings({ url: this.url }).catch(this.error);
    } else {
      this.log(`📡 LastSeen: IP unchanged (${newIP})`);
    }

    await this.setAvailable();

    if (!this.getSettings().use_polling && !this.wsManager?.isConnected()) {
      this._rebuildWebSocketDebounced();
    }
  }

  /**
   * Debounced WebSocket rebuild
   */
  _rebuildWebSocketDebounced() {
    if (this._wsReconnectTimeout) clearTimeout(this._wsReconnectTimeout);

    this._wsReconnectTimeout = setTimeout(() => {
      if (this.getSettings().use_polling) {
        this.log('🔁 Polling active → skip WS rebuild');
        return;
      }

      this.log('🔁 Rebuilding WebSocket');

      if (this.wsManager) {
        this.wsManager.stop();
        this.wsManager = null;
      }

      this.wsManager = new WebSocketManager({
        device: this,
        url: this.url,
        token: this.token,
        log: this._boundLog,
        error: this._boundError,
        setAvailable: this._boundSetAvailable,
        getSetting: this._boundGetSetting,
        handleMeasurement: this._boundHandleMeasurement,
        handleSystem: this._boundHandleSystem,
        measurementThrottleMs: 5000, // ✅ CPU FIX: 5s for battery (was 2s) — 4 devices × 30/min instead of 4 × 120/min
        onJournalEvent: (type, deviceId, data) => {
          if (type === 'snapshot') wsDebug.snapshot(deviceId, data);
          else wsDebug.log(type, deviceId, typeof data === 'string' ? data : JSON.stringify(data));
        },
      });

      this.wsManager.start();

    }, 500);
  }
  /**
   * Handle incoming measurement payloads from WS.
   * Maps fields to capabilities, updates shared group info and triggers flows.
   */
  async _handleMeasurement(data) {
    if (!this.getData() || !this.getData().id) {
      this.log('⚠️ Ignoring measurement: device no longer exists');
      return;
    }

    const devId = this.getData().id;
    if (debug) this.log('HANDLE MEASUREMENT:', data);

    try {
      const now = Date.now();
      this.lastMeasurementAt = now;

      // Clear fault alarm if battery data resumes after unresponsive period
      if (this._faultAlarmActive) {
        this._faultAlarmActive = false;
        this.log(`✅ Battery responsive again — clearing fault alarm`);
        this.setCapabilityValue('alarm_generic', false).catch(this.error);
      }

      const BATTERY_CAPACITY_WH = 2470;

      // ✅ CPU FIX: Batch all capability updates to avoid blocking event loop
      const capabilityUpdates = [];

    // ---------------------------------------------------------
    // 1. REALTIME capabilities — only power changes rapidly enough to warrant every 2s
    // ✅ CPU FIX: voltage, current, frequency moved to 5s tier (was realtime)
    // With 4 battery devices at 2s throttle, these were firing 120×/min combined
    // ---------------------------------------------------------
    const realtimeCaps = [
      ['measure_power', data.power_w],
    ];

    for (const [cap, val] of realtimeCaps) {
      const cur = this.getCapabilityValue(cap);
      if (cur !== val) {
        capabilityUpdates.push(updateCapability(this, cap, val));
      }
    }

    // ---------------------------------------------------------
    // 2. SOC + slow electrical debounced (max 1× per 5 sec)
    // ---------------------------------------------------------
    if (!this._socLastUpdate || now - this._socLastUpdate > 5000) {
      const slowElecCaps = [
        ['measure_voltage', data.voltage_v],
        ['measure_current', data.current_a],
        ['measure_frequency', data.frequency_hz],
      ];
      for (const [cap, val] of slowElecCaps) {
        const cur = this.getCapabilityValue(cap);
        if (cur !== val) capabilityUpdates.push(updateCapability(this, cap, val));
      }

      const freq = checkFrequencyOutOfRange(!!this._freqOutOfRange, data.frequency_hz);
      this._freqOutOfRange = freq.out;
      if (freq.fire) {
        this.log(`⚠️ Grid frequency out of range: ${data.frequency_hz} Hz`);
        this.homey.flow
          .getDeviceTriggerCard('net_frequency_out_of_range')
          .trigger(this)
          .catch(this.error);
      }

      const cur = this.getCapabilityValue('measure_battery');
      if (cur !== data.state_of_charge_pct) {
        capabilityUpdates.push(updateCapability(this, 'measure_battery', data.state_of_charge_pct));
        capabilityUpdates.push(updateCapability(this, 'measure_soc', data.state_of_charge_pct));
      }
      this._socLastUpdate = now;
    }

    // ---------------------------------------------------------
    // 3. Import/export debounced (max 1× per 10 sec)
    // ---------------------------------------------------------
    if (!this._energyLastUpdate || now - this._energyLastUpdate > 10000) {
      const imp = this.getCapabilityValue('meter_power.import');
      const exp = this.getCapabilityValue('meter_power.export');

      if (imp !== data.energy_import_kwh) {
        capabilityUpdates.push(updateCapability(this, 'meter_power.import', data.energy_import_kwh));
      }
      if (exp !== data.energy_export_kwh) {
        capabilityUpdates.push(updateCapability(this, 'meter_power.export', data.energy_export_kwh));
      }

      this._energyLastUpdate = now;
    }

    // ---------------------------------------------------------
    // 4. Cycles debounced (max 1× per 60 sec)
    // ---------------------------------------------------------
    if (!this._cyclesLastUpdate || now - this._cyclesLastUpdate > 60000) {
      const cur = this.getCapabilityValue('cycles');
      if (cur !== data.cycles) {
        capabilityUpdates.push(updateCapability(this, 'cycles', data.cycles));
      }
      this._cyclesLastUpdate = now;
    }

    // ---------------------------------------------------------
    // 5. Charging state (realtime, only on change)
    // ---------------------------------------------------------
    let chargingState;
    if (data.power_w > 10) chargingState = 'charging';
    else if (data.power_w < -10) chargingState = 'discharging';
    else chargingState = 'idle';

    if (chargingState !== this.previousChargingState) {
      capabilityUpdates.push(updateCapability(this, 'battery_charging_state', chargingState));

      this.previousChargingState = chargingState;

      this.homey.flow
        .getDeviceTriggerCard('battery_state_changed')
        .trigger(this, { state: chargingState })
        .catch(this.error);
    }

    // ---------------------------------------------------------
    // 6. Time to full / empty
    // ---------------------------------------------------------
    if (typeof data.state_of_charge_pct === 'number' && typeof data.power_w === 'number') {

      const current_capacity = BATTERY_CAPACITY_WH * (data.state_of_charge_pct / 100);

      // Charging
      if (data.power_w > 10) {
        const remaining = BATTERY_CAPACITY_WH - current_capacity;
        let ttf = Math.round((remaining / data.power_w) * 60);

        if (Math.abs(this._prevTimeToFull - ttf) >= 5) {
          capabilityUpdates.push(updateCapability(this, 'time_to_full', ttf));
          this._prevTimeToFull = ttf;
        }

        if (ttf !== this._lastComputedTtf) {
          this.homey.flow
            .getDeviceTriggerCard('battery_full_soon')
            .trigger(this, {}, { minutes: ttf, previous: this._lastComputedTtf })
            .catch(this.error);
          this._lastComputedTtf = ttf;
        }

        if (this._prevTimeToEmpty !== 0) {
          capabilityUpdates.push(updateCapability(this, 'time_to_empty', 0));
          this._prevTimeToEmpty = 0;
        }
        this._lastComputedTte = null;
      }

      // Discharging
      else if (data.power_w < -10) {
        let tte = Math.round((current_capacity / Math.abs(data.power_w)) * 60);

        if (Math.abs(this._prevTimeToEmpty - tte) >= 5) {
          capabilityUpdates.push(updateCapability(this, 'time_to_empty', tte));
          this._prevTimeToEmpty = tte;
        }

        if (tte !== this._lastComputedTte) {
          this.homey.flow
            .getDeviceTriggerCard('battery_low_runtime')
            .trigger(this, {}, { minutes: tte, previous: this._lastComputedTte })
            .catch(this.error);
          this._lastComputedTte = tte;
        }

        if (this._prevTimeToFull !== 0) {
          capabilityUpdates.push(updateCapability(this, 'time_to_full', 0));
          this._prevTimeToFull = 0;
        }
        this._lastComputedTtf = null;
      }

      // Idle
      else {
        if (this._prevTimeToFull !== 0) {
          capabilityUpdates.push(updateCapability(this, 'time_to_full', 0));
          this._prevTimeToFull = 0;
        }
        this._lastComputedTtf = null;
        if (this._prevTimeToEmpty !== 0) {
          capabilityUpdates.push(updateCapability(this, 'time_to_empty', 0));
          this._prevTimeToEmpty = 0;
        }
        this._lastComputedTte = null;
      }
    }

    // ---------------------------------------------------------
    // 7. Estimate KWh (max 1× per 30 sec)
    // ---------------------------------------------------------
    if (!this._estimateLastUpdate || now - this._estimateLastUpdate > 30000) {
      const inverterEfficiency = (data.energy_import_kwh > 0)
        ? data.energy_export_kwh / data.energy_import_kwh
        : 0.75;

      const estimate_kwh = estimateBatteryKWh(
        data.state_of_charge_pct,
        data.cycles,
        inverterEfficiency
      );

      const rounded = Math.round(estimate_kwh * 100) / 100;
      if (this.getCapabilityValue('estimate_kwh') !== rounded) {
        capabilityUpdates.push(updateCapability(this, 'estimate_kwh', rounded));
      }

      this._estimateLastUpdate = now;
    }

    // ✅ Execute all capability updates in parallel (non-blocking)
    if (capabilityUpdates.length > 0) {
      Promise.allSettled(capabilityUpdates).catch(err => {
        this.error(`❌ Capability update batch error:`, err);
      });
    }

    // ---------------------------------------------------------
    // 8. Drift detection (1× per 5 min)
    // ---------------------------------------------------------
    if (!this._driftLastUpdate || now - this._driftLastUpdate > 300000) // 5 min
    {
      // Anchor the drift timer to when charging-while-stuck began (not to SoC change).
      // An empty+idle battery keeps SoC=0 for hours overnight; anchoring on SoC change
      // counted that idle time and fired the moment a legitimate planned to_full started
      // (false positive). The anchor now resets whenever the battery is idle or SoC leaves
      // 0%, so deltaTime measures sustained CHARGING duration. See computeChargeStuckAnchor.
      this._chargeStuckSince = computeChargeStuckAnchor(
        this._chargeStuckSince, data.power_w, data.state_of_charge_pct, now);

      const driftResult = checkSoCDrift({
        previousSoC: 0,
        previousTimestamp: this._chargeStuckSince ?? now,
        currentSoC: data.state_of_charge_pct,
        currentPowerW: data.power_w,
        currentTimestamp: now,
        batteryCapacityWh: this.getSetting('battery_capacity_wh') || 2470
      });

      // Drift events
      if (driftResult.drift && !this.driftActive) {
        this.driftActive = true;
        this.log(`⚠️ SoC drift detected`);
        this.homey.flow
          .getDeviceTriggerCard('battery_soc_drift_detected')
          .trigger(this)
          .catch(this.error);
      }

      if (!driftResult.drift && this.driftActive) {
        this.driftActive = false;
        this.log('✅ SoC drift resolved.');
      }

      this._driftLastUpdate = now;
    }

    // ---------------------------------------------------------
    // 9. Store latest values for group updater
    // ---------------------------------------------------------
    if (checkBatteryFull(this._fullPrevSoc, data.state_of_charge_pct)) {
      this.log('🔋 Battery fully charged');
      this.homey.flow
        .getDeviceTriggerCard('battery_full')
        .trigger(this)
        .catch(this.error);
    }
    if (Number.isFinite(data.state_of_charge_pct)) this._fullPrevSoc = data.state_of_charge_pct;

    this._lastPower = data.power_w;
    this._lastSoC = data.state_of_charge_pct;
    this._lastCycles = data.cycles;
    
  } catch (err) {
    this.error(`❌ _handleMeasurement crashed for device ${devId}:`, err?.stack || err);
  }
  }


  /**
   * Handle system events (wifi, cloud, etc.)
   */
  _handleSystem(data) {
  if (!this.getData() || !this.getData().id) {
    this.log('⚠️ Ignoring system event: device no longer exists');
    return;
  }

  const now = Date.now();

  // ---------------------------------------------------------
  // 1. WiFi RSSI (debounced: max 1× per 5 sec)
  // ---------------------------------------------------------
  if (typeof data.wifi_rssi_db === 'number') {
    if (!this._wifiLastUpdate || now - this._wifiLastUpdate > 5000) {
      const curRssi = this.getCapabilityValue('rssi');
      if (curRssi !== data.wifi_rssi_db) {
        updateCapability(this, 'rssi', data.wifi_rssi_db);
      }

      const quality = getWifiQuality(data.wifi_rssi_db);
      const curQuality = this.getCapabilityValue('wifi_quality');
      if (curQuality !== quality) {
        updateCapability(this, 'wifi_quality', quality);
      }

      this._wifiLastUpdate = now;
    }
  }

  // ---------------------------------------------------------
  // LED brightness → Homey dim (0–1)
  // ---------------------------------------------------------
  if (typeof data.status_led_brightness_pct === 'number') {
    if (!this._dimLastUpdate || now - this._dimLastUpdate > 5000) {
      const dimValue = data.status_led_brightness_pct / 100; // 0–100 → 0–1

      if (this.getCapabilityValue('dim') !== dimValue) {
        updateCapability(this, 'dim', dimValue);
      }
      if (this.getCapabilityValue('led_brightness_pct') !== data.status_led_brightness_pct) {
        updateCapability(this, 'led_brightness_pct', data.status_led_brightness_pct);
      }

      this._dimLastUpdate = now;
    }
  }

}



  /**
   * Ensure required capabilities exist.
   */
  async _updateCapabilities() {
    const caps = [
      'identify',
      'alarm_generic',
      'dim',
      'led_brightness_pct',
      'meter_power.import',
      'meter_power.export',
      'measure_power',
      'measure_voltage',
      'measure_current',
      'measure_battery',
      'battery_charging_state',
      'cycles',
      'time_to_empty',
      'time_to_full',
      'rssi',
      'wifi_quality',
      'estimate_kwh',
      'target_power_mode'
    ];

    for (const cap of caps) {
      if (!this.hasCapability(cap)) {
        try {
          await this.addCapability(cap);
          this.log(`Created capability ${cap} for ${this.getName()}`);
        } catch (err) {
          if (err && (err.code === 409 || err.statusCode === 409 || (err.message && err.message.includes('capability_already_exists')))) {
            this.log(`Capability already exists: ${cap} — ignoring`);
          } else {
            this.error(`Failed to add capability ${cap}:`, err);
          }
        }
      }
    }
  }

async _fetchFallbackSoC() {
  try {
    const res = await fetchWithTimeout(`${this.url}/api/measurement`, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        'X-Api-Version': '2'
      },
      agent: this._httpsAgent
    });

    if (!res.ok) {
      this.log(`⚠️ Fallback SoC fetch failed: ${res.status}`);
      return null;
    }

    const data = await res.json();
    if (typeof data.state_of_charge_pct === 'number') {
      this.log(`✅ Fallback SoC available: ${data.state_of_charge_pct}%`);
      return data.state_of_charge_pct;
    } else {
      this.log(`⚠️ Fallback SoC not present in API response`);
      return null;
    }
  } catch (err) {
    this.error('Fallback SoC fetch error:', err.message);
    return null;
  }
}



  /**
   * Update battery group every 10 seconds
   */
async _updateBatteryGroup() {
  if (this.__deleted) return; // Skip if device is deleted/uninit

  const batteryId = this.getData()?.id;
  if (!batteryId) return;

  // 1. Skip during polling errors (backoff active)
  if (this._pollErrorCount > 0) {
    return;
  }

  // 2. Skip if WS updated SoC recently (< 30s)
  if (this._lastSoC && Date.now() - this._energyLastUpdate < 30000) {
    return;
  }

  // 3. Throttle: only run every 30 seconds
  if (!this._lastGroupUpdate || Date.now() - this._lastGroupUpdate < 30000) {
    return;
  }
  this._lastGroupUpdate = Date.now();

  // 4. Fetch SoC via API (fallback)
  let apiSoc = null;
  try {
    const res = await fetchWithTimeout(`${this.url}/api/measurement`, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        'X-Api-Version': '2'
      },
      agent: this._httpsAgent
    });

    if (res.ok) {
      const data = await res.json();
      if (typeof data.state_of_charge_pct === 'number') {
        apiSoc = data.state_of_charge_pct;
      }
    }
  } catch (err) {
    // Do NOT increment pollErrorCount here
    // This is a soft fallback, not core polling
    this.log('Battery group API fetch failed:', err.message);
    return;
  }

  // 5. Determine final SoC
  let soc = (typeof this._lastSoC === 'number') ? this._lastSoC : null;
  if (typeof apiSoc === 'number') soc = apiSoc;
  if (typeof soc !== 'number' || soc < 0 || soc > 100) soc = 0;

  // 6. Update group
  const info = {
    id: batteryId,
    capacity_kwh: 2.688,
    cycles: this._lastCycles ?? 0,
    power_w: this._lastPower ?? 0,
    soc_pct: Math.round(soc),
    updated_at: Date.now()
  };

  let group = this.homey.settings.get('pluginBatteryGroup') || {};

  // Compare on slow-changing fields only — exclude power_w (fluctuates constantly,
  // realtime path already covers it) and updated_at (always changes). Writing
  // every 60s × N batteries = ~30 MB heap spike per write, too expensive.
  const prevInfo = group[batteryId];
  const dataChanged = !prevInfo
    || prevInfo.soc_pct !== info.soc_pct
    || prevInfo.cycles !== info.cycles
    || prevInfo.capacity_kwh !== info.capacity_kwh;

  if (dataChanged) {
    group[batteryId] = info;
    this._queueSettingsPersist('pluginBatteryGroup', group);
  }
}

// Batched settings persistence — homey.settings.set allocates ~30 MB V8 heap
// per call. Spacing writes 8s apart lets GC reclaim the previous spike.
_queueSettingsPersist(key, value) {
  if (!this._settingsQueue) this._settingsQueue = new Map();
  this._settingsQueue.set(key, value);
  if (this._settingsFlushTimer) return;
  this._settingsFlushTimer = this.homey.setTimeout(() => {
    this._settingsFlushTimer = null;
    this._flushSettingsQueue();
  }, 8000);
}

_flushSettingsQueue() {
  if (!this._settingsQueue || this._settingsQueue.size === 0) return;

  let heapMB = 0;
  try { heapMB = require('v8').getHeapStatistics().used_heap_size / 1048576; } catch (_) {}
  if (heapMB > 40) {
    this._settingsFlushTimer = this.homey.setTimeout(() => {
      this._settingsFlushTimer = null;
      this._flushSettingsQueue();
    }, 8000);
    return;
  }

  const [key, value] = this._settingsQueue.entries().next().value;
  this._settingsQueue.delete(key);
  try {
    this.homey.settings.set(key, value);
  } catch (e) {
    this.error(`Failed to persist ${key}:`, e.message);
  }
  if (this._settingsQueue.size > 0) {
    this._settingsFlushTimer = this.homey.setTimeout(() => {
      this._settingsFlushTimer = null;
      this._flushSettingsQueue();
    }, 8000);
  }
}






  /**
   * Fallback poll (pure fetch)
   */
  async _fallbackPoll() {
    if (this.__deleted) return; // Skip if device is deleted/uninit
    if (this._pollErrorCount > 0) return; // geen fallback tijdens errors
    try {
      const measurementRes = await fetchWithTimeout(`${this.url}/api/measurement`, {
        headers: {
          Authorization: `Bearer ${this.token}`,
          'X-Api-Version': '2'
        },
        agent: this._httpsAgent
      });

      if (measurementRes.ok) {
        const measurement = await measurementRes.json();
        this._handleMeasurement(measurement);
      }

      const systemRes = await fetchWithTimeout(`${this.url}/api/system`, {
        headers: {
          Authorization: `Bearer ${this.token}`,
          'X-Api-Version': '2'
        },
        agent: this._httpsAgent
      });

      if (systemRes.ok) {
        const system = await systemRes.json();
        this._handleSystem(system);
      }

      this.log('📡 Fallback poll completed');

    } catch (err) {
      if (!this.__deleted) {
        this.error('Fallback poll error:', err.message);
      }
    }
  }

  /**
   * Polling (pure fetch, no timeout wrapper)
   */
  async onPoll() {
  if (this.__deleted) return; // Skip if device is deleted/uninit

  const now = Date.now();

  // Exponential backoff bij fouten
  if (this._pollErrorCount > 0) {
    const delayMs = Math.min(60000, this._pollErrorCount * 2000);
    const sinceLast = now - this._lastPollAt;

    if (sinceLast < delayMs) {
      return; // skip poll
    }
  }

  this._lastPollAt = now;

  try {
    const measurementRes = await fetchWithTimeout(`${this.url}/api/measurement`, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        'X-Api-Version': '2'
      },
      agent: this._httpsAgent
    });

    if (measurementRes.ok) {
      const measurement = await measurementRes.json();
      this._handleMeasurement(measurement);
      this._pollErrorCount = 0; // reset bij succes
    } else {
      this._pollErrorCount++;
      if (this._pollErrorCount % 5 === 1) {
        this.log(`Polling measurement failed (${measurementRes.status})`);
      }
      return;
    }

    const systemRes = await fetchWithTimeout(`${this.url}/api/system`, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        'X-Api-Version': '2'
      },
      agent: this._httpsAgent
    });

    if (systemRes.ok) {
      const system = await systemRes.json();
      this._handleSystem(system);
    } else {
      this._pollErrorCount++;
      if (this._pollErrorCount % 5 === 1) {
        this.log(`Polling system failed (${systemRes.status})`);
      }
    }

  } catch (err) {
    if (!this.__deleted) {
      this._pollErrorCount++;
      if (this._pollErrorCount % 5 === 1) {
        this.error('Polling error:', err.message);
      }
    }
  }
}




/**
 * Register capability listeners.
 */
async _registerCapabilityListeners() {

  // IDENTIFY
  this.registerCapabilityListener('identify', async () => {
    await api.identify(this.url, this.token);
  });

  // LED BRIGHTNESS
  this.registerCapabilityListener('dim', async (value) => {
    // value is 0–1 → API wants 0–100
    const brightness = Math.round(value * 100);

    try {
      await api.setLedBrightness(this.url, this.token, brightness);
      this.log(`LED brightness set to ${brightness}%`);
    } catch (err) {
      this.error('LED brightness set error:', err.message);
      throw new Error('Failed to set LED brightness');
    }
  });

  // TARGET POWER MODE — only 'device'. The firmware holds the P1 meter at zero
  // ("zero on meter"), so there is no fixed target_power Homey could enforce.
  if (this.hasCapability('target_power_mode')) {
    this.registerCapabilityListener('target_power_mode', async (mode) => {
      if (mode !== 'device') {
        throw new Error('This battery follows the P1 meter itself and cannot be set to a fixed power. Only "device" mode is supported.');
      }
    });
  }

}

/**
 * target_power_mode is always 'device' (see listener above).
 */
async _ensureTargetPowerModeDevice() {
  if (!this.hasCapability('target_power_mode')) return;
  if (this.getCapabilityValue('target_power_mode') === 'device') return;
  await this.setCapabilityValue('target_power_mode', 'device').catch(this.error);
}



  /**
   * Settings handler — switching between WS and polling.
   */
  async onSettings({ oldSettings = {}, newSettings = {}, changedKeys = [] } = {}) {
    this.log('Plugin Battery Settings updated', newSettings, changedKeys);

    const oldUsePolling = oldSettings.use_polling;
    const newUsePolling = newSettings.use_polling;

    const oldInterval = oldSettings.polling_interval;
    const newInterval = newSettings.polling_interval;

    // ---------------------------------------------------------
    // 1. use_polling toggled → switch between WS and polling
    // ---------------------------------------------------------
    if (changedKeys.includes('use_polling')) {
      if (newUsePolling) {
        // SWITCH TO POLLING
        this.log('⚙️ Switching to POLLING mode');

        // Stop WebSocket
        if (this.wsManager) {
          this.log('🔌 Stopping WebSocket (polling enabled)');
          this.wsManager.stop();
          this.wsManager = null;
        }

        // Start polling
        const intervalSec = Math.max(newInterval || newSettings.polling_interval || 10, 5);
        if (this.onPollInterval) clearInterval(this.onPollInterval);
        this.onPollInterval = setInterval(this.onPoll.bind(this), intervalSec * 1000);

        this.log(`⏱️ Polling enabled, interval ${intervalSec}s`);

      } else {
        // SWITCH TO WEBSOCKET
        this.log('⚙️ Switching to WEBSOCKET mode');

        // Stop polling
        if (this.onPollInterval) {
          clearInterval(this.onPollInterval);
          this.onPollInterval = null;
          this.log('⏹️ Polling stopped');
        }

        // FULL REBUILD of WebSocketManager
        if (this.wsManager) {
          this.wsManager.stop();
          this.wsManager = null;
        }

        this.wsManager = new WebSocketManager({
          device: this,
          url: this.url,
          token: this.token,
          log: this._boundLog,
          error: this._boundError,
          setAvailable: this._boundSetAvailable,
          getSetting: this._boundGetSetting,
          handleMeasurement: this._boundHandleMeasurement,
          handleSystem: this._boundHandleSystem,
          measurementThrottleMs: 5000, // ✅ CPU FIX: 5s for battery (was 2s)
          onJournalEvent: (type, deviceId, data) => {
            if (type === 'snapshot') wsDebug.snapshot(deviceId, data);
            else wsDebug.log(type, deviceId, typeof data === 'string' ? data : JSON.stringify(data));
          },
        });

        this.log('🔌 Starting WebSocket (polling disabled)');
        this.wsManager.start();
      }
    }

    // ---------------------------------------------------------
    // 2. Polling interval changed → restart polling if active
    // ---------------------------------------------------------
    if (changedKeys.includes('polling_interval')) {
      const intervalSec = Math.max(newInterval || newSettings.polling_interval || 10, 5);

      if (newSettings.use_polling) {
        if (this.onPollInterval) clearInterval(this.onPollInterval);
        this.onPollInterval = setInterval(this.onPoll.bind(this), intervalSec * 1000);
        this.log(`⏱️ Polling interval updated to ${intervalSec}s`);
      } else {
        this.log('⏱️ Polling interval changed, but polling is disabled');
      }
    }

    return true;
  }
};

// Exported for unit tests (pure helper, no Homey deps).
module.exports.checkSoCDrift = checkSoCDrift;
module.exports.computeChargeStuckAnchor = computeChargeStuckAnchor;
module.exports.checkFrequencyOutOfRange = checkFrequencyOutOfRange;
module.exports.shouldFireLowRuntime = shouldFireLowRuntime;
module.exports.checkBatteryFull = checkBatteryFull;