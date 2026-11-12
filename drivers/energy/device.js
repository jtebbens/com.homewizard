'use strict';

const Homey = require('homey');
const fetchWithTimeout = require('../../includes/utils/fetchWithTimeout');
const { appendDebugLogs } = require('../../lib/debug-logs');
const { phaseImbalanceA } = require('../../lib/phase-imbalance');
const BaseloadMonitor = require('../../includes/utils/baseloadMonitor');
const http = require('http');


// Cached formatters keyed by timezone: constructing Intl.DateTimeFormat per call
// (via toLocaleString) was a real CPU hotspot in profiling — same pattern as
// learning-engine.js's _amsterdamFormatter.
const _localTimeFormatters = new Map();
function _getLocalTimeFormatter(tz) {
  let fmt = _localTimeFormatters.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23',
    });
    _localTimeFormatters.set(tz, fmt);
  }
  return fmt;
}

// All phase‑dependent capabilities (L2/L3/T3)
const PHASE_CAPS = [
  'measure_power.l2', 'measure_power.l3',
  'measure_voltage.l2', 'measure_voltage.l3',
  'measure_current.l2', 'measure_current.l3',
  'net_load_phase2_pct', 'net_load_phase3_pct', 'phase_imbalance',
  'voltage_sag_l2', 'voltage_sag_l3',
  'voltage_swell_l2', 'voltage_swell_l3',
  'meter_power.consumed.t3', 'meter_power.produced.t3'
];




async function updateCapability(device, capability, value) {
  try {
    const current = device.getCapabilityValue(capability);

    // --- SAFE REMOVE ---
    // Removal is allowed only when:
    // 1) the new value is null
    // 2) the current value in Homey is also null

    if (value == null && current == null) {
      if (device.hasCapability(capability)) {
        await device.removeCapability(capability);
        device.log(`🗑️ Removed capability "${capability}"`);
      }
      return;
    }

    // --- ADD IF MISSING ---
    if (!device.hasCapability(capability)) {
      try {
        await device.addCapability(capability);
        device.log(`➕ Added capability "${capability}"`);
      } catch (err) {
        if (err && (err.code === 409 || err.statusCode === 409 || (err.message && err.message.includes('capability_already_exists')))) {
          device.log(`Capability already exists: ${capability} — ignoring`);
        } else {
          throw err;
        }
      }
    }

    // --- UPDATE ---
    if (current !== value) {
      await device.setCapabilityValue(capability, value);
    }

  } catch (err) {
    if (err.message === 'device_not_found') {
      device.log(`⚠️ Skipping capability "${capability}" — device not found`);
      return;
    }
    device.error(`❌ Failed updateCapability("${capability}")`, err);
  }
}


/**
 * Safe add capability helper — avoids race 409 errors
 */
async function safeAddCapability(device, capability) {
  try {
    if (!device.hasCapability(capability)) {
      await device.addCapability(capability);
      device.log(`➕ Safely added capability "${capability}"`);
    }
  } catch (err) {
    if (err && (err.code === 409 || err.statusCode === 409 || (err.message && err.message.includes('capability_already_exists')))) {
      device.log(`Capability already exists: ${capability} — ignoring`);
      return;
    }
    throw err;
  }
}



// Rolling wifi-stability warning thresholds — see _trackWifiStability().
const WIFI_STABILITY_WINDOW = 40;
const WIFI_STABILITY_FAIL_RATE = 0.5;
const WIFI_STABILITY_RESET_STREAK = 10;
const WIFI_STABILITY_COOLDOWN_MS = 24 * 60 * 60 * 1000;

function getWifiQuality(percent) {
  if (percent >= 80) return 'Excellent / Strong';
  if (percent >= 60) return 'Moderate';
  if (percent >= 40) return 'Weak';
  if (percent >= 20) return 'Poor';
  if (percent > 0) return 'Unusable';
  return 'Unusable';
}

module.exports = class HomeWizardEnergyDevice extends Homey.Device {

  async onInit() {
    this.homey.app.bumpDeviceCount?.('energy');
    this._lastSamples = {}; // mini-cache
    this._deleted = false;
    this._pollErrorCount = 0;
    this._pollHistory = [];
    this._pollSuccessStreak = 0;
    this._wifiWarnNotified = false;
    this._wifiWarnCooldownUntil = 0;

    this.agent = new http.Agent({
      keepAlive: true,
      keepAliveMsecs: 10000,
      maxSockets: 2,
      maxFreeSockets: 1,
    });

    // Get effective URL (manual IP overrides discovery)
    this.url = this._getEffectiveURL();

    await updateCapability(this, 'connection_error', 'No errors');
    await updateCapability(this, 'alarm_connectivity', false);

    // Remove legacy capabilities once
    for (const cap of ['net_load_phase1', 'net_load_phase2', 'net_load_phase3']) {
      if (this.hasCapability(cap)) {
        await this.removeCapability(cap).catch(this.error);
      }
    }

    const settings = this.getSettings();

    this._overloadThreshold = settings.phase_overload_threshold ?? 97;
    this._overloadReset = settings.phase_overload_reset ?? 85;

    if (!settings.polling_interval) {
      await this.setSettings({ polling_interval: 10 });
    }

    if (settings.phase_capacity == null) {
      await this.setSettings({ phase_capacity: 40 });
    }

    if (settings.number_of_phases == null) {
      await this.setSettings({ number_of_phases: 1 });
    }

    if (settings.show_gas === undefined || settings.show_gas === null) {
      await this.setSettings({ show_gas: true });
    }

    if (settings.show_water === undefined || settings.show_water === null) {
      await this.setSettings({ show_water: true });
    }

    // Initial phase count (user setting or autodetect later)
    this._phases = Number(this.getSettings().number_of_phases) || 1;

    // Clean slate: if 1 phase → remove all L2/L3/T3
    if (this._phases === 1) {
      for (const cap of PHASE_CAPS) {
        if (this.hasCapability(cap)) {
          await this.removeCapability(cap).catch(this.error);
        }
      }
    }

    // If 3 phases → ensure all L2/L3/T3 exist
    if (this._phases === 3) {
      for (const cap of PHASE_CAPS) {
        if (!this.hasCapability(cap)) {
          await safeAddCapability(this, cap).catch(this.error);
        }
      }
    }

    // Autodetect counter for 1 → 3 phases promotion
    this._phaseDetectCount = 0;

    // Gas capabilities are settings-driven, not payload-driven
    if (!settings.show_gas) {
      for (const cap of ['meter_gas', 'measure_gas', 'meter_gas.daily']) {
        if (this.hasCapability(cap)) {
          await this.removeCapability(cap).catch(this.error);
        }
      }
    }

    // Water capability is settings-driven, not payload-driven
    if (!settings.show_water) {
      if (this.hasCapability('meter_water')) {
        await this.removeCapability('meter_water').catch(this.error);
      }
    }

    const interval = Math.max(this.getSettings().polling_interval || 10, 2);
    const offset = Math.floor(Math.random() * interval * 1000);

    if (this.onPollInterval) clearInterval(this.onPollInterval);
    if (this._firstPollTimeout) clearTimeout(this._firstPollTimeout);

    // First poll offset
    this._firstPollTimeout = setTimeout(() => {
      this._firstPollTimeout = null;
      if (this._deleted) return;
      this.onPoll().catch(this.error);

      // Daarna vaste interval zonder lock
      this.onPollInterval = setInterval(() => {
        if (!this._deleted) {
          this.onPoll().catch(this.error);
        }
      }, interval * 1000);

    }, offset);


    this._flowTriggerTariff = this.homey.flow.getDeviceTriggerCard('tariff_changed');
    this._flowTriggerImport = this.homey.flow.getDeviceTriggerCard('import_changed');
    this._flowTriggerExport = this.homey.flow.getDeviceTriggerCard('export_changed');
    this._flowTriggerVoltageRestored = this.homey.flow.getDeviceTriggerCard('voltage_restored_v1');
    this._flowTriggerPowerRestored = this.homey.flow.getDeviceTriggerCard('power_restored_v1');

    // Track voltage state for restoration detection
    this._voltageState = {
      l1: { abnormal: false, lastAbnormalTime: null },
      l2: { abnormal: false, lastAbnormalTime: null },
      l3: { abnormal: false, lastAbnormalTime: null }
    };
    
    // Track power state for restoration detection
    this._powerState = {
      offline: false,
      offlineStartTime: null
    };

    this.registerCapabilityListener('identify', async () => {
      await this.onIdentify();
    });

    // Baseload monitor wiring
    this._baseloadNotificationsEnabled = this.getSetting('baseload_notifications') ?? true;
    this._phaseOverloadNotificationsEnabled = this.getSetting('phase_overload_notifications') ?? true;

    this._phaseOverloadState = {
      l1: { highCount: 0, notified: false },
      l2: { highCount: 0, notified: false },
      l3: { highCount: 0, notified: false },
    };

    const app = this.homey.app;
    if (!app.baseloadMonitor) {
      app.baseloadMonitor = new BaseloadMonitor(this.homey);
    }

    app.baseloadMonitor.registerP1Device(this);
    app.baseloadMonitor.trySetMaster(this);
    app.baseloadMonitor.setNotificationsEnabledForDevice(this, this._baseloadNotificationsEnabled);
  }

  // mini-cache helper
  _hasChanged(key, value) {
    const prev = this._lastSamples[key];
    if (prev === value) return false;
    this._lastSamples[key] = value;
    return true;
  }

  onDeleted() {
    this._deleted = true;

    const app = this.homey.app;
    if (app.baseloadMonitor) {
      app.baseloadMonitor.unregisterP1Device(this);
    }

    if (this.onPollInterval) {
      clearInterval(this.onPollInterval);
      this.onPollInterval = null;
    }
  }

  flowTriggerTariff(device, tokens) {
    this._flowTriggerTariff.trigger(device, tokens).catch(this.error);
  }

  flowTriggerImport(device, tokens) {
    this._flowTriggerImport.trigger(device, tokens).catch(this.error);
  }

  flowTriggerExport(device, tokens) {
    this._flowTriggerExport.trigger(device, tokens).catch(this.error);
  }

  _onNewPowerValue(power) {
    const app = this.homey.app;
    if (app.baseloadMonitor) {
      let batteryPower = null;
      try {
        const battDriver = this.homey.drivers.getDriver('plugin_battery');
        if (battDriver) {
          let total = 0;
          for (const dev of battDriver.getDevices()) {
            total += dev.getCapabilityValue('measure_power') || 0;
          }
          if (total !== 0) batteryPower = total;
        }
      } catch (_) {}
      app.baseloadMonitor.updatePowerFromDevice(this, power, batteryPower);
    }
  }

  async onIdentify() {
    if (!this.url) return;

    try {
      const res = await fetchWithTimeout(`${this.url}/identify`, {
        agent: this.agent,
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
      });

      if (!res || !res.ok) {
        await updateCapability(this, 'connection_error', res ? String(res.status) : 'fetch failed');
        await updateCapability(this, 'alarm_connectivity', true);
        throw new Error(res ? res.statusText : 'Unknown error during fetch');
      }

    } catch (err) {
      this.error(err);
      throw new Error('Network error during onIdentify');
    }
  }

/**
 * Get effective URL - manual IP overrides discovery
 * @returns {string} URL to use for API calls
 */
_getEffectiveURL() {
  const manualIP = this.getSetting('manual_ip');
  if (manualIP) {
    this.log(`🔧 Using manual IP: ${manualIP}`);
    // Local API v1 uses http, port 80, base path /api/v1
    return `http://${manualIP}/api/v1`;
  }
  
  const settings = this.getSettings();
  if (settings.url) {
    return settings.url;
  }
  
  return null;
}

/**
 * Reconnect with manual IP after repair flow
 * @param {string} ip - The manual IP address
 */
async reconnectWithManualIP(ip) {
  this.log(`🔧 Reconnecting with manual IP: ${ip}`);
  this.url = `http://${ip}/api/v1`;
  // Energy v1 uses polling, will reconnect on next poll automatically
  this.log('🔁 Manual IP set, will use on next poll cycle');
}

onDiscoveryAvailable(discoveryResult) {
  if (this._deleted) return;

  // Check if manual IP is set - if so, ignore discovery
  const manualIP = this.getSetting('manual_ip');
  if (manualIP) {
    this.log(`🌐 Discovery: Manual IP (${manualIP}) is set — ignoring discovery`);
    return;
  }

  if (!discoveryResult?.address || !discoveryResult?.port || !discoveryResult?.txt?.path) {
    this.log('Invalid discovery result');
    return;
  }

  const newUrl = `http://${discoveryResult.address}:${discoveryResult.port}${discoveryResult.txt.path}`;

  // Only update if the URL actually changed
  if (this.url !== newUrl) {
    this.url = newUrl;
    this.log(`Discovered device URL: ${this.url}`);
  }

  this.setAvailable();
}


onDiscoveryAddressChanged(discoveryResult) {
  if (this._deleted) return;

  // Check if manual IP is set - if so, ignore discovery
  const manualIP = this.getSetting('manual_ip');
  if (manualIP) {
    this.log(`🌐 AddressChanged: Manual IP (${manualIP}) is set — ignoring discovery`);
    return;
  }

  const newUrl = `http://${discoveryResult.address}:${discoveryResult.port}${discoveryResult.txt.path}`;

  // Only update if the URL actually changed
  if (this.url !== newUrl) {
    this.url = newUrl;
    this.log(`URL updated: ${this.url}`);
    this._debugLog(`Discovery address changed: ${this.url}`);
  }
}


onDiscoveryLastSeenChanged(discoveryResult) {
  if (this._deleted) return;

  const newUrl = `http://${discoveryResult.address}:${discoveryResult.port}${discoveryResult.txt.path}`;

  // Only update if the URL actually changed
  if (this.url !== newUrl) {
    this.url = newUrl;
    this.log(`URL restored: ${this.url}`);
  }

  this.setAvailable();
}


  async setCloudOn() {
    if (!this.url) return;

    try {
      const res = await fetchWithTimeout(`${this.url}/system`, {
        agent: this.agent,
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cloud_enabled: true })
      });

      if (!res || !res.ok) {
        await updateCapability(this, 'connection_error', res ? `HTTP ${res.status}` : 'fetch failed');
        await updateCapability(this, 'alarm_connectivity', true);
        throw new Error(res ? res.statusText : 'Unknown error during fetch');
      }

    } catch (err) {
      this.error(err);
      throw new Error('Network error during setCloudOn');
    }
  }

  async setCloudOff() {
    if (!this.url) return;

    try {
      const res = await fetchWithTimeout(`${this.url}/system`, {
        agent: this.agent,
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cloud_enabled: false })
      });

      if (!res || !res.ok) {
        await updateCapability(this, 'connection_error', res ? `HTTP ${res.status}` : 'fetch failed');
        await updateCapability(this, 'alarm_connectivity', true);
        throw new Error(res ? res.statusText : 'Unknown error during fetch');
      }

    } catch (err) {
      this.error(err);
      throw new Error('Network error during setCloudOff');
    }
  }

  /**
   * Debug logger (batched writes)
   */
  _debugLog(msg) {
  try {
    if (!this._debugBuffer) this._debugBuffer = [];
    const ts = new Date().toLocaleString('nl-NL', { hour12: false, timeZone: 'Europe/Amsterdam' });
    const driverName = this.driver.id;
    const deviceName = this.getName();
    const safeMsg = typeof msg === 'string' ? msg : (msg instanceof Error ? msg.message : JSON.stringify(msg));
    const line = `${ts} [${driverName}] [${deviceName}] ${safeMsg}`;
    this._debugBuffer.push(line);
    if (this._debugBuffer.length > 20) this._debugBuffer.shift();
    if (!this._debugFlushTimeout) {
      this._debugFlushTimeout = setTimeout(() => {
        this._flushDebugLogs();
        this._debugFlushTimeout = null;
      }, 5000);
    }
  } catch (err) {
    this.error('Failed to write debug logs:', err.message || err);
  }
}
_flushDebugLogs() {
  if (!this._debugBuffer || this._debugBuffer.length === 0) return;
  try {
    appendDebugLogs(this._debugBuffer);
    this._debugBuffer = [];
  } catch (err) {
    this.error('Failed to flush debug logs:', err.message || err);
  }
}

async onPoll() {
  if (this._deleted) return;
  if (this._polling) return;                       // re-entrancy guard: no overlapping polls

  // Tick-skip backoff: while a device is down, skip interval ticks instead of
  // sleeping inside the poll. Sleeping kept each un-awaited invocation alive,
  // so the fixed interval piled them up → memory ceiling → app crash loop.
  if (this._pollErrorCount > 0) {
    const skipTicks = Math.min(6, this._pollErrorCount);
    this._backoffTicks = (this._backoffTicks || 0) + 1;
    if (this._backoffTicks <= skipTicks) return;
    this._backoffTicks = 0;
  }

  this._polling = true;
  try {
    await this._onPollImpl();
  } finally {
    this._polling = false;
  }
}

async _onPollImpl() {
  const settings = this.getSettings();

  // --- EARLY RETURN SAFE ---
  if (!await this._prepareUrl(settings)) {
    return;
  }

  let data, nowLocal, homeyLang;

  //
  // --- FETCH DATA ---
  //
  try {
    const t = this._getLocalTimeAndLang();
    nowLocal = t.nowLocal;
    homeyLang = t.homeyLang;
    data = await this._fetchData();

    // Succes → reset error counter
    this._pollErrorCount = 0;
    this._backoffTicks = 0;
    this._trackWifiStability(false, homeyLang);

  } catch (err) {
    this._pollErrorCount++;
    this._handlePollError(err);
    this._trackWifiStability(true, homeyLang);
    return;
  }

  //
  // ⚡ ELECTRICITY FIRST
  //
  try {
    const tasks = [];

    this._processCorePowerAndWifi(data, tasks);
    await this._processTariffAndFlows(data, tasks);
    this._processExportAndNetImport(data, tasks);
    await this._processImportExportFlows(data, tasks);
    this._processBelgiumMonthlyPeak(data, tasks);
    this._processPhase1MetricsAndOverload(data, tasks, settings, homeyLang);
    this._processPhases2And3(data, tasks, settings, homeyLang);
    this._processT3ImportExport(data, tasks);
    this._processUrlSync(tasks, settings);

    await Promise.allSettled(tasks);

    // Check for voltage and power restoration
    this._checkVoltageRestoration(data);
    this._checkPowerRestoration(data);

    await updateCapability(this, 'connection_error', 'No errors');
    await updateCapability(this, 'alarm_connectivity', false);
    await this.setAvailable();

  } catch (err) {
    this.error('Electricity processing failed:', err);
  }

  //
  // 💧 GAS/WATER
  //
  try {
    this._processGasSourceSelection(data);

    const gasTasks = [];

    await this._processMidnightDailyReset(data, gasTasks, settings, nowLocal);
    this._processExternalWater(data, gasTasks);
    this._processGasLiveValue(data, gasTasks, settings);
    this._processGasDelta(data, gasTasks, settings, nowLocal);
    this._processDailyTotals(data, gasTasks, settings);

    await Promise.allSettled(gasTasks);

  } catch (err) {
    this.error('Gas/Water processing failed:', err);
  }
}



  async _prepareUrl(settings) {
    if (!this.url) {
      if (settings.url) {
        this.url = settings.url;
        this.log(`Restored URL from settings: ${this.url}`);
      } else {
        //await this.setUnavailable('Missing URL');
        this._debugLog(`Missing URL in settings for device "${this.getName()}"`);
        this.log('Polling skipped: missing URL in settings');
        updateCapability(this, 'alarm_connectivity', true).catch(this.error);
        return false;
      }
    }
    return true;
  }

  _getLocalTimeAndLang() {
    const tz = this.homey.clock.getTimezone();
    const now = new Date();
    const parts = {};
    for (const p of _getLocalTimeFormatter(tz).formatToParts(now)) parts[p.type] = p.value;
    const iso = `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
    const nowLocal = new Date(iso);
    const homeyLang = this.homey.i18n.getLanguage();
    return { now, nowLocal, homeyLang };
  }

  async _fetchData() {
    const res = await fetchWithTimeout(`${this.url}/data`, {
      agent: this.agent,
      method: 'GET',
      headers: { 'Content-Type': 'application/json' }
    });

    if (!res || !res.ok) {
      await updateCapability(this, 'connection_error', 'Fetch error');
      await updateCapability(this, 'alarm_connectivity', true);
      throw new Error(res ? res.statusText : 'Unknown error during fetch');
    }

    let text;
    let data;

    try {
      text = await res.text();
      data = JSON.parse(text);
    } catch (err) {
      this.error('JSON parse error:', err.message, 'Body:', text?.slice(0, 200));
      throw new Error('Invalid JSON');
    }

    if (!data || typeof data !== 'object') {
      throw new Error('Invalid JSON');
    }

    return data;
  }

  _processGasSourceSelection(data) {
    let gasValue = null;
    let gasTimestamp = null;

    if (Array.isArray(data.external)) {
      const gasMeters = data.external
        .filter(e => e.type === 'gas_meter' && e.value != null && e.timestamp != null);

      if (gasMeters.length > 0) {
        gasMeters.sort((a, b) => b.timestamp - a.timestamp);
        gasValue = gasMeters[0].value;
        gasTimestamp = gasMeters[0].timestamp;
      }
    }

    if (gasValue == null && data.total_gas_m3 != null) {
      gasValue = data.total_gas_m3;
      gasTimestamp = data.gas_timestamp;
    }

    data._gasValue = gasValue;
    data._gasTimestamp = gasTimestamp;
  }

  async _processPhaseAutodetect(data, tasks) {
    const hasRealL2 = typeof data.active_current_l2_a === 'number' && data.active_current_l2_a !== 0;
    const hasRealL3 = typeof data.active_current_l3_a === 'number' && data.active_current_l3_a !== 0;

    if (this._phases === 1 && (hasRealL2 || hasRealL3)) {
      this._phaseDetectCount++;

      if (this._phaseDetectCount >= 5) {
        this._phases = 3;
        await this.setSettings({ number_of_phases: 3 }).catch(this.error);

        for (const cap of PHASE_CAPS) {
          if (!this.hasCapability(cap)) {
              await safeAddCapability(this, cap).catch(this.error);
          }
        }

        this.log('Autodetect: promoted to 3 phases');
      }
    } else {
      this._phaseDetectCount = 0;
    }
  }

  async _processMidnightDailyReset(data, tasks, settings, nowLocal) {
  // Format today's date as YYYY-MM-DD
  const today = nowLocal.toISOString().slice(0, 10);

  // Read last reset date
  const lastReset = await this.getStoreValue('last_reset_date');

  // First run or new day → perform reset
  if (lastReset !== today) {

    // Reset electricity baseline
    if (data.total_power_import_kwh !== undefined) {
      tasks.push(
        this.setStoreValue('meter_start_day', data.total_power_import_kwh)
          .catch(this.error)
      );
    }

    // Reset gas baseline
    if (settings.show_gas && data._gasValue !== undefined) {
      tasks.push(
        this.setStoreValue('gasmeter_start_day', data._gasValue)
      );
    }

    // Store today's date so we don't reset again
    tasks.push(
      this.setStoreValue('last_reset_date', today)
    );

    return;
  }

  // If baseline missing (e.g. after reinstall), initialize it
  const meterStartDay = await this.getStoreValue('meter_start_day');
  if (!meterStartDay && data.total_power_import_kwh !== undefined) {
    tasks.push(
      this.setStoreValue('meter_start_day', data.total_power_import_kwh)
        .catch(this.error)
    );
  }

  if (settings.show_gas) {
    const gasStartDay = await this.getStoreValue('gasmeter_start_day');
    if (!gasStartDay && data._gasValue !== undefined) {
      tasks.push(
        this.setStoreValue('gasmeter_start_day', data._gasValue)
      );
    }
  }
}


async _processGasDelta(data, tasks, settings, nowLocal) {
  if (!settings.show_gas || (nowLocal.getMinutes() % 5 !== 0)) return;

  try {
    const prevTs = await this.getStoreValue('gasmeter_previous_reading_timestamp');

    if (prevTs == null) {
      tasks.push(
        this.setStoreValue('gasmeter_previous_reading_timestamp', data._gasTimestamp)
          .catch(err => this.error('Store error (ts init):', err.message))
      );
      return;
    }

    if (data._gasValue != null && prevTs !== data._gasTimestamp) {
      const prevReading = await this.getStoreValue('gasmeter_previous_reading');

      if (prevReading != null) {
        const gasDelta = data._gasValue - prevReading;

        // Delta < 0.01 (noise or no consumption) → report 0, otherwise the last
        // non-zero value stays on the tile forever. Only write if changed.
        const gasNow = gasDelta >= 0.01 ? gasDelta : 0;
        if (this._hasChanged('measure_gas_delta', gasNow)) {
          tasks.push(updateCapability(this, 'measure_gas', gasNow));
        }
      }

      tasks.push(
        this.setStoreValue('gasmeter_previous_reading', data._gasValue)
          .catch(err => this.error('Store error (reading):', err.message))
      );

      tasks.push(
        this.setStoreValue('gasmeter_previous_reading_timestamp', data._gasTimestamp)
          .catch(err => this.error('Store error (ts update):', err.message))
      );
    }
  } catch (err) {
    this.error('Unhandled gas delta error:', err.message);
  }
}


  async _processDailyTotals(data, tasks, settings) {
    const meterStart = await this.getStoreValue('meter_start_day');
    if (meterStart != null && data.total_power_import_kwh != null) {
      const dailyImport = data.total_power_import_kwh - meterStart;
      if (this._hasChanged('meter_power.daily', dailyImport)) {
        tasks.push(updateCapability(this, 'meter_power.daily', dailyImport));
      }
    }

    if (settings.show_gas) {
      const gasStart = await this.getStoreValue('gasmeter_start_day');
      if (data._gasValue != null && gasStart != null) {
        const gasDiff = data._gasValue - gasStart;
        if (this._hasChanged('meter_gas.daily', gasDiff)) {
          tasks.push(updateCapability(this, 'meter_gas.daily', gasDiff));
        }
      }
    }
  }

  _processCorePowerAndWifi(data, tasks) {
    if (this._hasChanged('measure_power', data.active_power_w)) {
      tasks.push(updateCapability(this, 'measure_power', data.active_power_w));
      this._onNewPowerValue(data.active_power_w);
    }

    if (this._hasChanged('rssi', data.wifi_strength)) {
      tasks.push(updateCapability(this, 'rssi', data.wifi_strength));
    }

    if (this._hasChanged('tariff', data.active_tariff)) {
      tasks.push(updateCapability(this, 'tariff', data.active_tariff));
    }

    tasks.push(updateCapability(this, 'identify', 'identify'));

    if (this._hasChanged('meter_power.consumed.t1', data.total_power_import_t1_kwh)) {
      tasks.push(updateCapability(this, 'meter_power.consumed.t1', data.total_power_import_t1_kwh));
    }
    if (this._hasChanged('meter_power.consumed.t2', data.total_power_import_t2_kwh)) {
      tasks.push(updateCapability(this, 'meter_power.consumed.t2', data.total_power_import_t2_kwh));
    }
    if (this._hasChanged('meter_power.consumed', data.total_power_import_kwh)) {
      tasks.push(updateCapability(this, 'meter_power.consumed', data.total_power_import_kwh));
    }

    const wifiQuality = getWifiQuality(data.wifi_strength);
    if (this._hasChanged('wifi_quality', wifiQuality)) {
      tasks.push(updateCapability(this, 'wifi_quality', wifiQuality));
    }
  }

  async _processTariffAndFlows(data, tasks) {
    const lastTariff = await this.getStoreValue('last_active_tariff');
    const currentTariff = data.active_tariff;
    if (typeof currentTariff === 'number' && currentTariff !== lastTariff) {
      this.flowTriggerTariff(this, { tariff_changed: currentTariff });
      tasks.push(this.setStoreValue('last_active_tariff', currentTariff).catch(this.error));
    }
  }

  _processGasLiveValue(data, tasks, settings) {
    if (settings.show_gas && data._gasValue != null && this._hasChanged('meter_gas', data._gasValue)) {
      tasks.push(updateCapability(this, 'meter_gas', data._gasValue));
    }
  }

  _processExportAndNetImport(data, tasks) {
    if (data.total_power_export_kwh > 1 || data.total_power_export_t2_kwh > 1) {
      if (this._hasChanged('meter_power.produced.t1', data.total_power_export_t1_kwh)) {
        tasks.push(updateCapability(this, 'meter_power.produced.t1', data.total_power_export_t1_kwh));
      }
      if (this._hasChanged('meter_power.produced.t2', data.total_power_export_t2_kwh)) {
        tasks.push(updateCapability(this, 'meter_power.produced.t2', data.total_power_export_t2_kwh));
      }
    }

    const netImport = data.total_power_import_kwh === undefined
      ? (data.total_power_import_t1_kwh + data.total_power_import_t2_kwh) -
        (data.total_power_export_t1_kwh + data.total_power_export_t2_kwh)
      : data.total_power_import_kwh - data.total_power_export_kwh;

    if (this._hasChanged('meter_power', netImport)) {
      tasks.push(updateCapability(this, 'meter_power', netImport));
    }

    if (data.total_power_import_kwh !== undefined &&
        this._hasChanged('meter_power.returned', data.total_power_export_kwh)) {
      tasks.push(updateCapability(this, 'meter_power.returned', data.total_power_export_kwh));
    }
  }

  async _processImportExportFlows(data, tasks) {
    const lastImport = await this.getStoreValue('last_total_import_kwh');
    const currentImport = data.total_power_import_kwh;
    if (typeof currentImport === 'number' && currentImport !== lastImport) {
      this.flowTriggerImport(this, { import_changed: currentImport });
      tasks.push(this.setStoreValue('last_total_import_kwh', currentImport).catch(this.error));
    }

    const lastExport = await this.getStoreValue('last_total_export_kwh');
    const currentExport = data.total_power_export_kwh;
    if (typeof currentExport === 'number' && currentExport !== lastExport) {
      this.flowTriggerExport(this, { export_changed: currentExport });
      tasks.push(this.setStoreValue('last_total_export_kwh', currentExport).catch(this.error));
    }
  }

  _processBelgiumMonthlyPeak(data, tasks) {
    if (this._hasChanged('measure_power.montly_power_peak', data.montly_power_peak_w)) {
      tasks.push(updateCapability(this, 'measure_power.montly_power_peak', data.montly_power_peak_w));
    }
  }

  _processPhase1MetricsAndOverload(data, tasks, settings, homeyLang) {
    if (data.active_voltage_l1_v !== undefined &&
        this._hasChanged('measure_voltage.l1', data.active_voltage_l1_v)) {
      tasks.push(updateCapability(this, 'measure_voltage.l1', data.active_voltage_l1_v));
    }
    if (data.active_current_l1_a !== undefined &&
        this._hasChanged('measure_current.l1', data.active_current_l1_a)) {
      tasks.push(updateCapability(this, 'measure_current.l1', data.active_current_l1_a));
    }
    // measure_current: total, prefer API's own total; fall back to summed phases
    let totalCurrent = data.active_current_a;
    if (totalCurrent === undefined && data.active_current_l1_a !== undefined) {
      totalCurrent = data.active_current_l1_a;
      if (this._phases === 3) {
        if (data.active_current_l2_a !== undefined) totalCurrent += data.active_current_l2_a;
        if (data.active_current_l3_a !== undefined) totalCurrent += data.active_current_l3_a;
      }
    }
    if (totalCurrent !== undefined && this._hasChanged('measure_current', totalCurrent)) {
      tasks.push(updateCapability(this, 'measure_current', totalCurrent));
    }

    if (data.active_power_l1_w !== undefined &&
        this._hasChanged('measure_power.l1', data.active_power_l1_w)) {
      tasks.push(updateCapability(this, 'measure_power.l1', data.active_power_l1_w));
    }

    if (data.long_power_fail_count !== undefined &&
        this._hasChanged('long_power_fail_count', data.long_power_fail_count)) {
      tasks.push(updateCapability(this, 'long_power_fail_count', data.long_power_fail_count));

      // Trigger flow card for long power failure
      this.homey.flow.getDeviceTriggerCard('long_power_fail_detected_v1')
        .trigger(this, { count: data.long_power_fail_count })
        .catch(this.error);
    }

    if (data.any_power_fail_count !== undefined &&
        this._hasChanged('any_power_fail_count', data.any_power_fail_count)) {
      tasks.push(updateCapability(this, 'any_power_fail_count', data.any_power_fail_count));
    }

    if (data.voltage_sag_l1_count !== undefined &&
        this._hasChanged('voltage_sag_l1', data.voltage_sag_l1_count)) {
      tasks.push(updateCapability(this, 'voltage_sag_l1', data.voltage_sag_l1_count));
      
      // Trigger flow card for voltage sag
      this.homey.flow.getDeviceTriggerCard('voltage_sag_detected_v1')
        .trigger(this, {
          phase_l1: data.voltage_sag_l1_count || 0,
          phase_l2: this.getCapabilityValue('voltage_sag_l2') || 0,
          phase_l3: this.getCapabilityValue('voltage_sag_l3') || 0
        })
        .catch(this.error);
    }

    if (data.voltage_swell_l1_count !== undefined &&
        this._hasChanged('voltage_swell_l1', data.voltage_swell_l1_count)) {
      tasks.push(updateCapability(this, 'voltage_swell_l1', data.voltage_swell_l1_count));
      
      // Trigger flow card for voltage swell
      this.homey.flow.getDeviceTriggerCard('voltage_swell_detected_v1')
        .trigger(this, {
          phase_l1: data.voltage_swell_l1_count || 0,
          phase_l2: this.getCapabilityValue('voltage_swell_l2') || 0,
          phase_l3: this.getCapabilityValue('voltage_swell_l3') || 0
        })
        .catch(this.error);
    }

    if (data.active_current_l1_a !== undefined) {
      const load1 = Math.abs((data.active_current_l1_a / settings.phase_capacity) * 100);
      if (this._hasChanged('net_load_phase1_pct', load1)) {
        tasks.push(updateCapability(this, 'net_load_phase1_pct', load1));
        this._handlePhaseOverload('l1', load1, homeyLang);
      }
    }
  }

  _processPhases2And3(data, tasks, settings, homeyLang) {
    if (this._phases === 3 && (data.active_current_l2_a !== undefined || data.active_current_l3_a !== undefined)) {

      if (data.voltage_sag_l2_count !== undefined &&
          this._hasChanged('voltage_sag_l2', data.voltage_sag_l2_count)) {
        tasks.push(updateCapability(this, 'voltage_sag_l2', data.voltage_sag_l2_count));
        
        // Trigger flow card for voltage sag
        this.homey.flow.getDeviceTriggerCard('voltage_sag_detected_v1')
          .trigger(this, {
            phase_l1: this.getCapabilityValue('voltage_sag_l1') || 0,
            phase_l2: data.voltage_sag_l2_count || 0,
            phase_l3: this.getCapabilityValue('voltage_sag_l3') || 0
          })
          .catch(this.error);
      }
      if (data.voltage_sag_l3_count !== undefined &&
          this._hasChanged('voltage_sag_l3', data.voltage_sag_l3_count)) {
        tasks.push(updateCapability(this, 'voltage_sag_l3', data.voltage_sag_l3_count));
        
        // Trigger flow card for voltage sag
        this.homey.flow.getDeviceTriggerCard('voltage_sag_detected_v1')
          .trigger(this, {
            phase_l1: this.getCapabilityValue('voltage_sag_l1') || 0,
            phase_l2: this.getCapabilityValue('voltage_sag_l2') || 0,
            phase_l3: data.voltage_sag_l3_count || 0
          })
          .catch(this.error);
      }
      if (data.voltage_swell_l2_count !== undefined &&
          this._hasChanged('voltage_swell_l2', data.voltage_swell_l2_count)) {
        tasks.push(updateCapability(this, 'voltage_swell_l2', data.voltage_swell_l2_count));
        
        // Trigger flow card for voltage swell
        this.homey.flow.getDeviceTriggerCard('voltage_swell_detected_v1')
          .trigger(this, {
            phase_l1: this.getCapabilityValue('voltage_swell_l1') || 0,
            phase_l2: data.voltage_swell_l2_count || 0,
            phase_l3: this.getCapabilityValue('voltage_swell_l3') || 0
          })
          .catch(this.error);
      }
      if (data.voltage_swell_l3_count !== undefined &&
          this._hasChanged('voltage_swell_l3', data.voltage_swell_l3_count)) {
        tasks.push(updateCapability(this, 'voltage_swell_l3', data.voltage_swell_l3_count));
        
        // Trigger flow card for voltage swell
        this.homey.flow.getDeviceTriggerCard('voltage_swell_detected_v1')
          .trigger(this, {
            phase_l1: this.getCapabilityValue('voltage_swell_l1') || 0,
            phase_l2: this.getCapabilityValue('voltage_swell_l2') || 0,
            phase_l3: data.voltage_swell_l3_count || 0
          })
          .catch(this.error);
      }

      if (data.active_power_l2_w !== undefined &&
          this._hasChanged('measure_power.l2', data.active_power_l2_w)) {
        tasks.push(updateCapability(this, 'measure_power.l2', data.active_power_l2_w));
      }
      if (data.active_power_l3_w !== undefined &&
          this._hasChanged('measure_power.l3', data.active_power_l3_w)) {
        tasks.push(updateCapability(this, 'measure_power.l3', data.active_power_l3_w));
      }

      if (data.active_voltage_l2_v !== undefined &&
          this._hasChanged('measure_voltage.l2', data.active_voltage_l2_v)) {
        tasks.push(updateCapability(this, 'measure_voltage.l2', data.active_voltage_l2_v));
      }
      if (data.active_voltage_l3_v !== undefined &&
          this._hasChanged('measure_voltage.l3', data.active_voltage_l3_v)) {
        tasks.push(updateCapability(this, 'measure_voltage.l3', data.active_voltage_l3_v));
      }

      if (data.active_current_l2_a !== undefined) {
        const load2 = Math.abs((data.active_current_l2_a / settings.phase_capacity) * 100);
        if (this._hasChanged('measure_current.l2', data.active_current_l2_a)) {
          tasks.push(updateCapability(this, 'measure_current.l2', data.active_current_l2_a));
        }
        if (this._hasChanged('net_load_phase2_pct', load2)) {
          tasks.push(updateCapability(this, 'net_load_phase2_pct', load2));
          this._handlePhaseOverload('l2', load2, homeyLang);
        }
      }

      if (data.active_current_l3_a !== undefined) {
        const load3 = Math.abs((data.active_current_l3_a / settings.phase_capacity) * 100);
        if (this._hasChanged('measure_current.l3', data.active_current_l3_a)) {
          tasks.push(updateCapability(this, 'measure_current.l3', data.active_current_l3_a));
        }
        if (this._hasChanged('net_load_phase3_pct', load3)) {
          tasks.push(updateCapability(this, 'net_load_phase3_pct', load3));
          this._handlePhaseOverload('l3', load3, homeyLang);
        }
      }

      const imbalance = phaseImbalanceA([data.active_current_l1_a, data.active_current_l2_a, data.active_current_l3_a]);
      if (imbalance !== null && this._hasChanged('phase_imbalance', imbalance)) {
        tasks.push(updateCapability(this, 'phase_imbalance', imbalance));
      }
    }
  }

  _processT3ImportExport(data, tasks) {
    if (this._phases === 3) {
      if (this._hasChanged('meter_power.consumed.t3', data.total_power_import_t3_kwh)) {
        tasks.push(updateCapability(this, 'meter_power.consumed.t3', data.total_power_import_t3_kwh));
      }
      if (this._hasChanged('meter_power.produced.t3', data.total_power_export_t3_kwh)) {
        tasks.push(updateCapability(this, 'meter_power.produced.t3', data.total_power_export_t3_kwh));
      }
    }
  }

  _processExternalWater(data, tasks) {
    if (!this.getSettings().show_water) return;
    const externalData = data.external;
    if (Array.isArray(externalData)) {
      const latestWater = externalData.reduce((prev, current) => {
        if (current.type === 'water_meter') {
          return !prev || current.timestamp > prev.timestamp ? current : prev;
        }
        return prev;
      }, null);

      if (latestWater && latestWater.value != null &&
          this._hasChanged('meter_water', latestWater.value)) {
        tasks.push(updateCapability(this, 'meter_water', latestWater.value));
      }
    }
  }

  _processUrlSync(tasks, settings) {
    if (this.url !== settings.url) {
      this.log(`Energy - Updating settings url from ${settings.url} → ${this.url}`);
      tasks.push(this.setSettings({ url: this.url }).catch(this.error));
    }
  }

_handlePollError(err) {
  const msg = err.message || 'Polling error';

  // Capability updates alleen bij de eerste fout of elke 10 fouten
  if (this._pollErrorCount === 1 || this._pollErrorCount % 10 === 0) {
    updateCapability(this, 'connection_error', msg).catch(this.error);
    updateCapability(this, 'alarm_connectivity', true).catch(this.error);
  }

  // Logging beperken: alleen elke 5 fouten loggen
  if (this._pollErrorCount % 5 === 1) {
    this.log(`Poll failed (${this._pollErrorCount}): ${msg}`);
  }

  // Debug log alleen bij eerste fout
  if (this._pollErrorCount === 1) {
    this._debugLog(`Poll failed: ${msg}`);
  }
}

// Rolling fail-rate over the last N poll *attempts* (independent of the tick-skip
// backoff counter above, which resets on a single success). A device with flaky
// wifi flaps fail/success/fail/success — that never sustains _pollErrorCount, so
// it never surfaces to the user as anything but silent alarm_connectivity flips.
// This tracks the real attempt outcomes and warns once when they stay bad.
_trackWifiStability(failed, lang) {
  this._pollHistory.push(failed);
  if (this._pollHistory.length > WIFI_STABILITY_WINDOW) this._pollHistory.shift();

  if (failed) {
    this._pollSuccessStreak = 0;
  } else {
    this._pollSuccessStreak++;
    if (this._pollSuccessStreak >= WIFI_STABILITY_RESET_STREAK) {
      this._wifiWarnNotified = false;
    }
  }

  if (this._pollHistory.length < WIFI_STABILITY_WINDOW) return;
  if (this._wifiWarnNotified) return;

  const now = Date.now();
  if (now < this._wifiWarnCooldownUntil) return;

  const failCount = this._pollHistory.filter(Boolean).length;
  const failRate = failCount / this._pollHistory.length;
  if (failRate < WIFI_STABILITY_FAIL_RATE) return;

  const deviceName = this.getName();
  const pct = Math.round(failRate * 100);
  const msg = lang === 'nl'
    ? `${deviceName}: wifi-verbinding lijkt instabiel (${pct}% mislukte pogingen). Controleer het wifi-signaal van het apparaat.`
    : `${deviceName}: wifi connection seems unstable (${pct}% failed attempts). Check the device's wifi signal.`;

  this.homey.notifications.createNotification({ excerpt: msg }).catch(this.error);
  this._wifiWarnNotified = true;
  this._wifiWarnCooldownUntil = now + WIFI_STABILITY_COOLDOWN_MS;
}


  _handlePhaseOverload(phaseKey, loadPct, lang) {
    if (!this._phaseOverloadNotificationsEnabled) return;

    const state = this._phaseOverloadState[phaseKey];
    if (!state) return;

    const threshold = this._overloadThreshold ?? 97;
    const reset = this._overloadReset ?? 85;

    if (loadPct > threshold) {
      state.highCount++;

      if (!state.notified && state.highCount >= 3) {
        const phaseNum = phaseKey.replace('l', '');
        const msg = lang === 'nl'
          ? `Fase ${phaseNum} overbelast (${loadPct.toFixed(0)}%)`
          : `Phase ${phaseNum} overloaded (${loadPct.toFixed(0)}%)`;

        this.homey.notifications.createNotification({ excerpt: msg }).catch(this.error);
        state.notified = true;
      }

    } else if (loadPct < reset) {
      state.highCount = 0;
      state.notified = false;
    }
  }

  async onSettings(event) {
    const { oldSettings, newSettings, changedKeys } = event;
    this.log('Settings updated', changedKeys);

    for (const key of changedKeys) {
      this.log(`Setting "${key}" changed: ${oldSettings[key]} → ${newSettings[key]}`);

      if (key === 'polling_interval') {
        const interval = newSettings.polling_interval;
        if (typeof interval === 'number' && interval > 0) {
          if (this._firstPollTimeout) {
            clearTimeout(this._firstPollTimeout);
            this._firstPollTimeout = null;
          }
          if (this.onPollInterval) clearInterval(this.onPollInterval);
          this.onPollInterval = setInterval(this.onPoll.bind(this), interval * 1000);
        } else {
          this.log('Invalid polling interval:', interval);
        }
      }

      if (key === 'cloud') {
        try {
          if (newSettings.cloud == 1) await this.setCloudOn();
          else await this.setCloudOff();
        } catch (err) {
          this.error('Failed to update cloud connection:', err);
        }
      }

      if (key === 'baseload_notifications') {
        this._baseloadNotificationsEnabled = newSettings.baseload_notifications;
        const app = this.homey.app;
        if (app.baseloadMonitor) {
          app.baseloadMonitor.setNotificationsEnabledForDevice(this, this._baseloadNotificationsEnabled);
        }
        this.log('Baseload notifications changed to:', this._baseloadNotificationsEnabled);
      }

      if (key === 'phase_overload_notifications') {
        this._phaseOverloadNotificationsEnabled = newSettings.phase_overload_notifications;
        this.log('Phase overload notifications changed to:', this._phaseOverloadNotificationsEnabled);
      }

      if (key === 'show_gas') {
        const showGas = newSettings.show_gas;
        if (!showGas) {
          for (const cap of ['meter_gas', 'measure_gas', 'meter_gas.daily']) {
            if (this.hasCapability(cap)) {
              await this.removeCapability(cap).catch(this.error);
            }
          }
        }
      }

      if (key === 'show_water') {
        if (!newSettings.show_water) {
          if (this.hasCapability('meter_water')) {
            await this.removeCapability('meter_water').catch(this.error);
          }
        }
      }

      if (key === 'phase_overload_threshold') {
        this._overloadThreshold = newSettings.phase_overload_threshold;
        this.log('Phase overload threshold changed to:', this._overloadThreshold);
      }

      if (key === 'phase_overload_reset') {
        this._overloadReset = newSettings.phase_overload_reset;
        this.log('Phase overload reset changed to:', this._overloadReset);
      }

      if (key === 'number_of_phases') {
        // Manual override: keep capabilities in sync with explicit phase setting
        this._phases = newSettings.number_of_phases;

        if (this._phases === 1) {
          for (const cap of PHASE_CAPS) {
            if (this.hasCapability(cap)) {
              await this.removeCapability(cap).catch(this.error);
            }
          }
        }

        if (this._phases === 3) {
          for (const cap of PHASE_CAPS) {
            if (!this.hasCapability(cap)) {
              await safeAddCapability(this, cap).catch(this.error);
            }
          }
        }
      }

    }
  }

  /**
   * Check if voltage has been restored to normal range after sag/swell
   * @param {Object} data - measurement data
   */
  _checkVoltageRestoration(data) {
    if (!this._voltageState || !this._flowTriggerVoltageRestored) return;
    
    // Voltage normal range (230V ±10% = 207-253V)
    const VOLTAGE_MIN = 207;
    const VOLTAGE_MAX = 253;
    
    const phases = [
      { name: 'l1', voltage: data.active_voltage_l1_v },
      { name: 'l2', voltage: data.active_voltage_l2_v },
      { name: 'l3', voltage: data.active_voltage_l3_v }
    ];
    
    phases.forEach(({ name, voltage }) => {
      if (voltage == null) return;
      
      const state = this._voltageState[name];
      const isNormal = voltage >= VOLTAGE_MIN && voltage <= VOLTAGE_MAX;
      
      // Detect restoration: was abnormal, now normal
      if (state.abnormal && isNormal) {
        const phaseName = name.toUpperCase();
        this.log(`Voltage restored on ${phaseName}: ${voltage}V`);
        
        this._flowTriggerVoltageRestored.trigger(this, {
          phase: phaseName,
          voltage: Math.round(voltage)
        }).catch(this.error);
        
        state.abnormal = false;
        state.lastAbnormalTime = null;
      }
      // Track abnormal state
      else if (!state.abnormal && !isNormal) {
        state.abnormal = true;
        state.lastAbnormalTime = Date.now();
      }
    });
  }

  /**
   * Check if power has been restored after being offline
   * @param {Object} data - measurement data
   */
  _checkPowerRestoration(data) {
    if (!this._powerState || !this._flowTriggerPowerRestored) return;
    
    // Consider online if we have active power reading or any voltage
    const hasActivePower = data.active_power_w != null && data.active_power_w !== 0;
    const hasVoltage = data.active_voltage_l1_v != null || data.active_voltage_l2_v != null || data.active_voltage_l3_v != null;
    const isOnline = hasActivePower || hasVoltage;
    
    // Detect restoration: was offline, now online
    if (this._powerState.offline && isOnline) {
      const offlineDuration = this._powerState.offlineStartTime 
        ? Math.round((Date.now() - this._powerState.offlineStartTime) / 1000)
        : 0;
      
      this.log(`Power restored after ${offlineDuration} seconds offline`);
      
      this._flowTriggerPowerRestored.trigger(this, {
        offline_duration: offlineDuration
      }).catch(this.error);
      
      this._powerState.offline = false;
      this._powerState.offlineStartTime = null;
    }
    // Track offline state
    else if (!this._powerState.offline && !isOnline) {
      this._powerState.offline = true;
      this._powerState.offlineStartTime = Date.now();
    }
  }

};
