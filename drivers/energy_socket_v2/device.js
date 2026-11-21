'use strict';

const Homey = require('homey');
const api = require('../../includes/v2/Api');

module.exports = class HomeWizardEnergySocketV2 extends Homey.Device {

  async onInit() {
    this.homey.app.bumpDeviceCount?.('energy_socket_v2');

    this.token = await this.getStoreValue('token');
    this._pollInFlight = false;

    this._registerCapabilityListeners();

    const settings = this.getSettings();
    if (settings.polling_interval === undefined) {
      await this.setSettings({ polling_interval: 10 }).catch(this.error);
    }

    this._startPolling();
  }

  onDeleted() {
    this.__deleted = true;
    this._stopPolling();
  }

  _pollIntervalMs() {
    // Runtime floor: UI min only guards new settings
    return 1000 * Math.max(3, this.getSettings().polling_interval || 10);
  }

  _startPolling() {
    this._stopPolling();

    // Spread first polls over the interval when several v2 sockets exist
    const intervalMs = this._pollIntervalMs();
    const allDevices = this.driver.getDevices();
    const deviceCount = Math.max(1, allDevices.length);
    const myIndex = Math.max(0, allDevices.indexOf(this));
    const offsetMs = myIndex === 0 ? 500 : Math.round((myIndex / deviceCount) * intervalMs);

    this._firstPollTimeout = this.homey.setTimeout(() => {
      this._firstPollTimeout = null;
      if (this.__deleted) return;
      this.onPoll();
      this.onPollInterval = this.homey.setInterval(() => this.onPoll(), intervalMs);
    }, offsetMs);
  }

  _stopPolling() {
    if (this._firstPollTimeout) {
      this.homey.clearTimeout(this._firstPollTimeout);
      this._firstPollTimeout = null;
    }
    if (this.onPollInterval) {
      this.homey.clearInterval(this.onPollInterval);
      this.onPollInterval = null;
    }
  }

  _registerCapabilityListeners() {
    this.registerCapabilityListener('onoff', async (value) => {
      if (this.getCapabilityValue('locked')) throw new Error('Device is locked');
      await api.setSystem(this.url, this.token, { power_on: value });
    });

    this.registerCapabilityListener('locked', async (value) => {
      await api.setSystem(this.url, this.token, { switch_lock: value });
    });

    this.registerCapabilityListener('dim', async (value) => {
      await api.setSystem(this.url, this.token, { status_led_brightness_pct: Math.round(value * 100) });
    });

    this.registerCapabilityListener('identify', async () => {
      await api.identify(this.url, this.token);
    });
  }

  onDiscoveryAvailable(discoveryResult) {
    this.url = `https://${discoveryResult.address}`;
    this.log(`URL: ${this.url}`);
    if (this._firstPollDone) this.onPoll();
  }

  onDiscoveryAddressChanged(discoveryResult) {
    this.url = `https://${discoveryResult.address}`;
    this.log(`URL: ${this.url}`);
  }

  onDiscoveryLastSeenChanged(discoveryResult) {
    this.url = `https://${discoveryResult.address}`;
  }

  async _setCap(capability, value) {
    if (value === undefined || value === null) return;
    if (this.getCapabilityValue(capability) === value) return;
    await this.setCapabilityValue(capability, value).catch(this.error);
  }

  async onPoll() {
    if (this._pollInFlight) return; // skip when previous poll still running
    this._pollInFlight = true;
    this._firstPollDone = true;
    try {
      if (!this.url) {
        const stored = this.getStoreValue('url');
        if (!stored) {
          await this.setUnavailable('Missing URL');
          return;
        }
        this.url = stored;
      }

      if (!this.token) this.token = await this.getStoreValue('token');

      const [data, system] = await Promise.all([
        api.getMeasurement(this.url, this.token),
        api.getSystem(this.url, this.token),
      ]);

      // Measurement
      await this._setCap('measure_power', data.power_w);
      await this._setCap('measure_voltage', data.voltage_v);
      await this._setCap('measure_current', data.current_a);
      await this._setCap('meter_power.import', data.energy_import_kwh);
      await this._setCap('meter_power.export', data.energy_export_kwh);
      if (typeof data.energy_import_kwh === 'number') {
        await this._setCap('meter_power', data.energy_import_kwh - (data.energy_export_kwh || 0));
      }

      // System: socket state, lock, LED, wifi
      await this._setCap('onoff', system.power_on);
      await this._setCap('locked', system.switch_lock);
      if (typeof system.status_led_brightness_pct === 'number') {
        await this._setCap('dim', system.status_led_brightness_pct / 100);
      }
      await this._setCap('rssi', system.wifi_rssi_db);

      // Remember the address so the device recovers without discovery after a restart
      if (this.url !== this.getStoreValue('url') && this._lastPersistedUrl !== this.url) {
        this._lastPersistedUrl = this.url;
        this.setStoreValue('url', this.url).catch(this.error);
      }

      await this.setAvailable();
    } catch (err) {
      this.error('Polling failed:', err);
      await this.setUnavailable(err).catch(this.error);
    } finally {
      this._pollInFlight = false;
    }
  }

  async onSettings({ oldSettings, newSettings, changedKeys }) {
    if (changedKeys.includes('polling_interval')) {
      // newSettings are not yet readable via getSettings(); restart on next tick
      this.homey.setTimeout(() => this._startPolling(), 0);
    }
    if (changedKeys.includes('cloud')) {
      if (Number(newSettings.cloud) === 1) await api.setCloudOn(this.url, this.token);
      else await api.setCloudOff(this.url, this.token);
    }
  }

};
