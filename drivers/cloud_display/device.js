/*
 * HomeWizard Cloud Energy Display Device
 *
 * Temperature + humidity of the HomeWizard Energy Display, read via the HomeWizard cloud
 * (the local API does not expose them). Cloud route based on research by Sven Serlier:
 * https://github.com/smarthomesven/homey-homewizard-energy-cloud
 *
 * Copyright (c) 2026 Jeroen Tebbens and contributors to com.homewizard
 * Cloud API research (c) 2025 Sven Serlier
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 */

'use strict';

const { Device } = require('homey');
const HomeWizardCloudAPI = require('../../lib/homewizard-cloud-api');
const { mapDisplayState } = require('../../lib/display-state');

// The display pushes a state every ~300 s (data_send_interval_s), so the P1 driver's 3-minute
// stale limit would flag it permanently. Allow three missed sends.
const STALE_MS = 15 * 60 * 1000;

class CloudDisplayDevice extends Device {

  async onInit() {
    this.homey.app.bumpDeviceCount?.('cloud_display');
    this.deviceId = this.getData().id;
    this.cloudAPI = null;
    this.lastUpdate = null;
    this.staleTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.maxReconnectAttempts = 10;

    for (const capability of ['measure_temperature', 'measure_humidity']) {
      if (!this.hasCapability(capability)) {
        await this.addCapability(capability).catch((err) => {
          if (!(err && err.message && err.message.includes('capability_already_exists'))) this.error(`addCapability ${capability}:`, err);
        });
      }
    }

    await this.connectToCloud();
    this.log(`Cloud display initialized: ${this.getName()} (${this.deviceId})`);
  }

  async connectToCloud() {
    try {
      const email = this.getSetting('cloud_email');
      const password = this.getSetting('cloud_password');
      if (!email || !password) throw new Error('Cloud credentials not configured');

      if (this.cloudAPI) this.cloudAPI.disconnect();
      this.cloudAPI = new HomeWizardCloudAPI({ email, password, watchdogMs: 20 * 60 * 1000 });
      this.setupCloudEventListeners();

      await this.cloudAPI.authenticate();
      await this.cloudAPI.connectMainWebSocket();
      this.cloudAPI.subscribeToDevice(this.deviceId);

      this.reconnectAttempts = 0;
      this.setupStaleDataDetection();
    } catch (error) {
      this.error('Failed to connect to cloud:', error);
      await this.setUnavailable(`Cloud connection failed: ${error.message}`).catch(this.error);
      this.scheduleReconnect();
    }
  }

  setupCloudEventListeners() {
    this.cloudAPI.on('device_update', (deviceData) => {
      if (deviceData.device === this.deviceId) this.handleDeviceUpdate(deviceData);
    });

    this.cloudAPI.on('device_patch', (patchData) => {
      if (patchData.deviceId === this.deviceId) this.handleDeviceUpdate(patchData.state);
    });

    this.cloudAPI.on('mainws_closed', () => {
      this.log('Main WebSocket closed');
      this.setWarning('Cloud connection lost, reconnecting...').catch(this.error);
    });

    this.cloudAPI.on('mainws_connected', () => {
      this.log('Main WebSocket connected');
      this.unsetWarning().catch(this.error);
    });

    this.cloudAPI.on('mainws_error', (error) => {
      this.error('Main WebSocket error:', error);
    });
  }

  handleDeviceUpdate(deviceData) {
    const state = deviceData && deviceData.state;
    if (!state) return;

    this.lastUpdate = Date.now();
    this.unsetWarning().catch(this.error);

    if (deviceData.online !== undefined) {
      if (deviceData.online) this.setAvailable().catch(this.error);
      else this.setUnavailable('Device is offline').catch(this.error);
    }

    const values = mapDisplayState(state);
    for (const [capability, value] of Object.entries(values)) {
      this.setCapabilityValue(capability, value).catch(this.error);
    }
  }

  setupStaleDataDetection() {
    if (this.staleTimer) clearInterval(this.staleTimer);
    this.lastUpdate = Date.now();

    this.staleTimer = setInterval(() => {
      if (Date.now() - this.lastUpdate <= STALE_MS) return;
      this.log('Data appears stale, forcing WebSocket reconnect');
      this.setUnavailable('No recent data from cloud').catch(this.error);
      if (this.cloudAPI && this.cloudAPI.mainWs) {
        try {
          this.cloudAPI.mainWs.terminate();
        } catch (err) {
          this.error('Failed to terminate WS:', err);
        }
      }
    }, 60000);
  }

  scheduleReconnect() {
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.error('Max reconnect attempts reached');
      this.setUnavailable('Unable to connect to cloud after multiple attempts').catch(this.error);
      return;
    }

    const delay = Math.min(5000 * Math.pow(2, this.reconnectAttempts), 60000);
    this.reconnectAttempts++;
    this.log(`Scheduling reconnect attempt ${this.reconnectAttempts} in ${delay}ms`);

    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connectToCloud(), delay);
  }

  async onSettings({ changedKeys }) {
    if (changedKeys.includes('cloud_email') || changedKeys.includes('cloud_password')) {
      this.log('Cloud credentials changed, reconnecting...');
      await this.connectToCloud();
    }
  }

  async onUninit() {
    if (this.staleTimer) {
      clearInterval(this.staleTimer);
      this.staleTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.cloudAPI) {
      this.cloudAPI.disconnect();
      this.cloudAPI = null;
    }
  }

  async onDeleted() {
    if (this.cloudAPI) this.cloudAPI.unsubscribeFromDevice(this.deviceId);
    await this.onUninit();
  }

}

module.exports = CloudDisplayDevice;
