'use strict';

const MergedPriceProvider = require('./merged-price-provider');
const PriceForecastProvider = require('./price-forecast-provider');
const userdataStore = require('./userdata-store');
const { resolvePricing } = require('./supplier-presets');

// The 15-min price list lives on /userdata, not in the settings blob: re-saved ~133x/day, every
// settings.set() ships the whole blob. Legacy settings key seeds reads and is unset on first file write.
const PRICES_15MIN_FILE = 'prices-15min';
const PRICES_15MIN_LEGACY_KEY = 'policy_all_prices_15min';

/**
 * TariffManager with dynamic pricing support
 *
 * ✅ ADDED: 15-minute price support via getAll15MinPrices()
 *
 * Dynamic provider is now MergedPriceProvider, which internally fetches from
 * PBTH (the paired com.gruijter.powerhour device) with an ENTSOE fallback,
 * producing the most complete hourly price table possible (up to 48h after
 * ~13:15 CET).
 *
 * TariffManager no longer needs to orchestrate provider fallback itself —
 * MergedPriceProvider handles that internally. _selectBestProvider() is kept
 * for the coverage check and the "promote back to merged after failure" case.
 */
class TariffManager {
  constructor(homey, settings) {
    this.homey = homey;
    this.settings = settings;
    this.log = homey.log.bind(homey);

    this.dynamicProvider = null;
    this._initializeDynamicProvider();
  }

  // Debounced writer for price settings. homey.settings.set allocates ~30 MB
  // V8 heap per call (framework-internal, independent of payload). Coalesce
  // multiple updates into a single delayed write to keep startup heap low.
  // Estimated slots are never persisted: everything reading these settings back (diagnose
  // page, ROI, price history) would otherwise score a forecast as a realised price.
  _schedulePricesPersist({ all15min = null, allPrices = null, hasNative = false }) {
    if (all15min) all15min = all15min.filter(p => !p.estimated);
    if (allPrices) allPrices = allPrices.filter(p => !p.estimated);
    this._pendingPricesPersist = {
      all15min:  all15min  ?? this._pendingPricesPersist?.all15min  ?? null,
      allPrices: allPrices ?? this._pendingPricesPersist?.allPrices ?? null,
      hasNative,
    };
    if (this._pricesPersistTimer) clearTimeout(this._pricesPersistTimer);
    this._pricesPersistTimer = setTimeout(() => {
      this._pricesPersistTimer = null;
      const { all15min, allPrices, hasNative } = this._pendingPricesPersist || {};
      this._pendingPricesPersist = null;
      try {
        if (allPrices) this.homey.settings.set('policy_all_prices', allPrices);
        if (all15min && all15min.length > 0) {
          const kind = hasNative ? 'native' : 'expanded hourly';
          if (userdataStore.writeJson(PRICES_15MIN_FILE, all15min)) {
            if (this.homey.settings.get(PRICES_15MIN_LEGACY_KEY) != null) {
              try { this.homey.settings.unset(PRICES_15MIN_LEGACY_KEY); } catch (_) {}
            }
            this.log(`💾 Saved ${all15min.length} 15-min prices to /userdata (${kind})`);
          } else {
            // UI and widget read this list: keep it in settings rather than blank them on a failed write.
            this.homey.settings.set(PRICES_15MIN_LEGACY_KEY, all15min);
            this.log(`💾 Saved ${all15min.length} 15-min prices to settings (${kind}, /userdata write failed)`);
          }
        }
      } catch (err) {
        this.log('Failed to save policy prices to settings:', err.message);
      }
    }, 60 * 1000);
  }

  /** Persisted real 15-min prices: the /userdata file, else the legacy settings key, else []. */
  static readPrices15min(homey) {
    return userdataStore.readJson(PRICES_15MIN_FILE) ?? homey.settings.get(PRICES_15MIN_LEGACY_KEY) ?? [];
  }

  _initializeDynamicProvider() {
    if (!this.settings.enable_dynamic_pricing) {
      return;
    }

    // Supplier preset or the manual fields; the preset's energy tax depends on the year.
    this._pricing = resolvePricing(this.settings, new Date());
    const { markup, exportMultiplier, exportAddon } = this._pricing;

    // MergedPriceProvider owns PBTH internally.
    // Expose .pbthProvider as a pass-through so that device.js
    // _schedulePriceRefresh() can still reference it directly.
    this.mergedProvider = new MergedPriceProvider(this.homey, {
      markup, exportMultiplier, exportAddon,
      deviceId: this.homey.settings.get('pbth_device_id') || null,
      getResolution: () => this._effectivePriceResolution()
    });
    this.pbthProvider = this.mergedProvider.pbth;

    this.dynamicProvider = this.mergedProvider;
    this.activeProvider  = 'merged';

    // Estimated prices for the slots the day-ahead auction has not published yet.
    // 'off' creates nothing (no outbound call at all), 'shadow' fetches and logs but never
    // feeds the planner, 'on' also merges them in. Same markup/tax as the real prices.
    this.forecastProvider = this._priceForecastMode() === 'off' ? null : new PriceForecastProvider(this.homey, {
      markup, exportMultiplier, exportAddon,
      shade: this.settings.price_forecast_shade ?? 1.0,
    });

    this.log('Dynamic pricing enabled with MergedPriceProvider (PBTH + ENTSOE)');

    this._selectBestProvider();
  }

  /** Re-fetch the estimated prices (provider keeps its own 1h cache). Estimates are a
   *  nice-to-have: a failure here must never block the real prices. */
  async refreshForecast() {
    if (!this.forecastProvider) return;
    await this.forecastProvider.fetchPrices().catch(() => {});
  }

  /** 'off' | 'shadow' | 'on' — see forecastProvider in _initializeDynamicProvider(). */
  _priceForecastMode() {
    const mode = this.settings?.price_forecast_fill;
    return mode === 'shadow' || mode === 'on' ? mode : 'off';
  }

  /** Re-initializes the dynamic provider — called when the PBTH device selection changes
   *  (that setting lives in app-level homey.settings, not device settings, so it doesn't
   *  flow through onSettings()/updateSettings() like markup etc. do). */
  refreshPbthDevice() {
    this._initializeDynamicProvider();
  }

  // The device paired in PBTH decides resolution ('dap' = hourly, 'dap15' = quarter-hourly),
  // overriding the manual price_resolution setting. That setting stays authoritative only
  // when no PBTH device is selected (ENTSOE-only situation).
  _effectivePriceResolution() {
    const driverType = this.pbthProvider?.driverType;
    if (driverType === 'dap') return '1h';
    if (driverType === 'dap15') return '15min';
    return this.settings.price_resolution;
  }

  async _selectBestProvider() {
    this.log('🔍 Fetching merged prices...');

    try {
      await this.mergedProvider.fetchPrices();
      await this.refreshForecast();
      const count = this.mergedProvider.cache?.length || 0;

      if (count > 0) {
        this.dynamicProvider = this.mergedProvider;
        this.activeProvider  = 'merged';
        const days = count > 24 ? 'today + tomorrow' : 'today only';
        this.log(`✅ Merged provider ready: ${count}h (${days})`);

        // Save 15-min prices after full fetch — debounced 60s to avoid the ~30 MB
        // V8 heap spike that homey.settings.set triggers during the startup cascade.
        // The 60s delay is well before the first policy run (T+45s) matters: first
        // saveWidgetData reads this key at T+90s.
        const all15min = this.getAll15MinPrices();
        if (all15min.length > 0) {
          const hasNative15Min = !!(this.pbthProvider?.cache15min?.length > 0);
          this._schedulePricesPersist({ all15min, hasNative: hasNative15Min });
          this.log(`💾 Initial save scheduled: ${all15min.length} 15-min prices in 60s (${hasNative15Min ? 'native' : 'expanded hourly'})`);
        }
        return;
      }

      this.log('⚠️ Merged provider returned no prices');
    } catch (err) {
      this.log('❌ Merged provider fetch failed:', err.message);
    }

    this.log('❌ No price data available');
    this.dynamicProvider = null;
    this.activeProvider  = null;
  }

  getCurrentTariff(gridPower = 0) {
    const now = new Date();

    if (this.settings.enable_dynamic_pricing && this.dynamicProvider) {
      try {
        return this._getDynamicTariff(gridPower, now);
      } catch (error) {
        this.log('Dynamic tariff fetch failed, falling back to manual:', error.message);
        return this._getManualTariff(gridPower, now);
      }
    }

    return this._getManualTariff(gridPower, now);
  }

  _getDynamicTariff(gridPower, now) {
    const currentRate  = this.dynamicProvider.getCurrentRate();
    const nextChange   = this.dynamicProvider.getNextRateChange();
    const stats        = this.dynamicProvider.getPriceStatistics();
    const top3Lowest   = this.dynamicProvider.getTop3Cheapest();
    const top3Highest  = this.dynamicProvider.getTop3MostExpensive();
    const allPrices    = this.dynamicProvider.getAllHourlyPrices();
    const force1h      = this._effectivePriceResolution() === '1h';

    // Use 15-min price as currentPrice when available (more accurate for policy decisions)
    // In 1h-mode, derive from allPrices (the current hour has index -1, i.e. started in the past).
    const allPrices15min = this.getAll15MinPrices();
    let currentPrice;
    let currentExportPrice = null;
    if (force1h) {
      const curSlot = allPrices.reduce((best, p) => {
        if (p.index < 0 && (best === null || p.index > best.index)) return p;
        return best;
      }, null);
      currentPrice = curSlot?.price ?? null;
      currentExportPrice = curSlot?.exportPrice ?? null;
    } else {
      currentPrice = this.getCurrent15MinPrice() ?? this.dynamicProvider.getCurrentPrice();
    }

    // Build effectivePrices: 15-min slots with slot-based index (slots from now).
    // slotHours = 0.25 for native 15-min, 1.0 fallback to hourly.
    // Policy engine uses effectivePrices + slotHours for all future-price comparisons.
    const slotMs = 15 * 60 * 1000;
    const nowMs = now.getTime();
    let effectivePrices, slotHours;
    if (!force1h && allPrices15min?.length > 0) {
      effectivePrices = allPrices15min
        .map(p => {
          const ts = p.timestamp instanceof Date ? p.timestamp : new Date(p.timestamp);
          return { ...p, index: Math.round((ts.getTime() - nowMs) / slotMs) };
        })
        .sort((a, b) => a.index - b.index);
      slotHours = 0.25;
    } else {
      effectivePrices = null; // falls back to next24Hours in policy engine
      slotHours = 1.0;
    }

    // Export price of the current slot (same slot currentPrice covers): the
    // most-recent started 15-min slot. Only consumed under tariff_model=asymmetric_2027;
    // null under saldering (exportValue() ignores it there).
    if (currentExportPrice === null && effectivePrices) {
      const _curSlot = effectivePrices.reduce((best, p) => {
        if (p.index <= 0 && (best === null || p.index > best.index)) return p;
        return best;
      }, null);
      currentExportPrice = _curSlot?.exportPrice ?? null;
    }

    const next24Hours = allPrices
      .filter(p => p.index >= 0 && p.index < 24)
      .sort((a, b) => a.index - b.index)
      .map(p => ({
        hour:        p.hour,
        index:       p.index,
        price:       p.price,
        exportPrice: p.exportPrice,
        timestamp:   p.timestamp,
        source:      p.source
      }));

    // Throttle settings writes to at most once per 5 minutes; when due, defer
    // the actual settings.set by 60s (debounce) so the ~30 MB V8 heap spike
    // never lands during a price-refresh moment.
    const _now = Date.now();
    if (!this._lastPriceSettingsSave || _now - this._lastPriceSettingsSave > 300_000) {
      this._lastPriceSettingsSave = _now;
      const hasNative = !!(this.pbthProvider?.cache15min?.length > 0);
      this._schedulePricesPersist({
        all15min:  allPrices15min && allPrices15min.length > 0 ? allPrices15min : null,
        allPrices,
        hasNative,
      });
    }

    return {
      currentRate,
      nextRateChange:     nextChange,
      gridPower,
      isImporting:        gridPower > 0,
      isExporting:        gridPower < 0,
      currentPrice,
      currentExportPrice,
      priceWithoutMarkup: currentPrice,
      statistics:         stats,
      top3Lowest,
      top3Highest,
      allPrices,
      allPrices15min,
      effectivePrices,    // 15-min slots with slot index, or null (falls back to next24Hours)
      slotHours,          // 0.25 for 15-min, 1.0 for hourly
      next24Hours,
      timestamp:          now,
      source:             this.activeProvider || 'unknown'
    };
  }

  _getManualTariff(gridPower, now) {
    const currentRate = this._getCurrentRate(now);
    const nextChange  = this._getNextRateChange(now);

    return {
      currentRate,
      nextRateChange: nextChange,
      gridPower,
      isImporting:    gridPower > 0,
      isExporting:    gridPower < 0,
      currentPrice:   null,
      timestamp:      now,
      source:         'manual'
    };
  }

  // ═══════════════════════════════════════════════════════════════════
  // ✅ NEW: 15-MINUTE PRICE METHODS
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Get all 15-minute price intervals
   * Returns array with 96 intervals (today) or 192 (today + tomorrow)
   * 
   * Falls back to expanding hourly prices if provider doesn't support 15-min
   */
  getAll15MinPrices() {
    if (!this.dynamicProvider) return [];

    try {
      const byTimestamp = new Map();
      const sourcePriority = {
        // Estimated prices for slots the day-ahead auction has not published yet. Ranked
        // below every real source, so a published price always wins — that is what makes
        // the estimate temporary without a separate replacement step.
        forecast: -1,
        expanded: 0,
        entsoe: 1,
        pbth: 2
      };

      const addPrices = (prices, source) => {
        if (!Array.isArray(prices) || prices.length === 0) return 0;
        let added = 0;
        for (const p of prices) {
          const ts = p.timestamp instanceof Date ? p.timestamp : new Date(p.timestamp);
          const key = ts.getTime();
          if (!Number.isFinite(key)) continue;

          const current = byTimestamp.get(key);
          const currentPriority = sourcePriority[current?.source] ?? -1;
          const nextPriority = sourcePriority[source] ?? 0;
          if (!current || nextPriority >= currentPriority) {
            byTimestamp.set(key, { ...p, timestamp: ts, source });
          }
          added++;
        }
        return added;
      };

      // Start with the merged hourly table expanded to 15-min slots. This table
      // already includes ENTSOE-filled hours, so native provider outages cannot
      // shrink coverage and overwrite known day slots with "unknown" in settings.
      addPrices(this._expandHourlyTo15Min(), 'expanded');
      let nativeCount = 0;

      // Try ENTSOE/LXC native 15-min data when MergedPriceProvider fetched it.
      if (this.dynamicProvider?.entsoe && typeof this.dynamicProvider.entsoe.getAll15MinPrices === 'function') {
        nativeCount += addPrices(this.dynamicProvider.entsoe.getAll15MinPrices(), 'entsoe');
      }

      // Try PBTH provider
      if (this.pbthProvider && typeof this.pbthProvider.getAll15MinPrices === 'function') {
        const pbthPrices = this.pbthProvider.getAll15MinPrices();
        nativeCount += addPrices(pbthPrices, 'pbth');
      }

      // Estimated prices last: with the >= comparison in addPrices, priority -1 can never
      // overwrite a slot a real source already filled, so this only ever extends coverage.
      if (this._priceForecastMode() === 'on' && this.forecastProvider?.hasPrices()) {
        addPrices(this.forecastProvider.getAll15MinPrices(), 'forecast');
      }

      const merged = Array.from(byTimestamp.values()).sort((a, b) => a.timestamp - b.timestamp);
      if (merged.length > 0) {
        if (!this._last15MinLog || Date.now() - this._last15MinLog > 3600000) {
          this.log(`📊 Serving ${merged.length} 15-min intervals (${nativeCount > 0 ? 'native over merged fallback' : 'expanded hourly fallback'})`);
          this._last15MinLog = Date.now();
        }
        return merged.map((p, idx) => ({ ...p, index: idx }));
      }

      return [];

    } catch (error) {
      this.log('Failed to get 15-min prices:', error.message);
      return [];
    }
  }

  /**
   * Get current 15-minute price (more accurate than hourly)
   */
  getCurrent15MinPrice() {
    if (!this.dynamicProvider) return null;

    try {
      // Try PBTH (native 15-min intervals on a 'dap15' device)
      if (this.pbthProvider && typeof this.pbthProvider.getCurrent15MinPrice === 'function') {
        const p = this.pbthProvider.getCurrent15MinPrice();
        if (p !== null && p !== undefined) return p;
      }

      // Fallback to hourly
      return this.dynamicProvider.getCurrentPrice();

    } catch (error) {
      this.log('Failed to get current 15-min price:', error.message);
      return null;
    }
  }

  /**
   * Expand hourly prices to 15-minute intervals
   * Each hour gets 4 slots with the same price (00, 15, 30, 45)
   * 
   * This is a fallback when the provider doesn't have native 15-min data
   */
  _expandHourlyTo15Min() {
    const hourlyPrices = this.dynamicProvider.getAllHourlyPrices();
    const intervals = [];

    hourlyPrices.forEach(hourPrice => {
      for (let m = 0; m < 60; m += 15) {
        const ts = new Date(hourPrice.timestamp);
        ts.setMinutes(m);

        intervals.push({
          hour: hourPrice.hour,
          minute: m,
          index: intervals.length,
          price: hourPrice.price,
          exportPrice: hourPrice.exportPrice,
          timestamp: ts,
          hoursFromNow: Math.floor((ts - new Date()) / (1000 * 60 * 60)),
          source: hourPrice.source || 'merged'
          // Note: No 'isExpanded' flag - this is just converted data
        });
      }
    });

    return intervals;
  }

  // ═══════════════════════════════════════════════════════════════════
  // EXISTING METHODS (unchanged)
  // ═══════════════════════════════════════════════════════════════════

  _getCurrentRate(now) {
    const tariffType = this.settings.tariff_type || 'fixed';
    if (tariffType === 'fixed') return 'standard';
    if (tariffType === 'time_of_use') return this._getTimeOfUseRate(now);
    return 'standard';
  }

  _getTimeOfUseRate(now) {
    const hour           = now.getHours();
    const minute         = now.getMinutes();
    const currentMinutes = hour * 60 + minute;

    const peakPeriods         = this._parseTimePeriods(this.settings.peak_hours          || '17:00-21:00');
    const offPeakPeriods      = this._parseTimePeriods(this.settings.off_peak_hours      || '23:00-07:00');
    const superOffPeakPeriods = this._parseTimePeriods(this.settings.super_off_peak_hours || '');

    if (this._isInPeriod(currentMinutes, superOffPeakPeriods)) return 'super-off-peak';
    if (this._isInPeriod(currentMinutes, offPeakPeriods))      return 'off-peak';
    if (this._isInPeriod(currentMinutes, peakPeriods))         return 'peak';
    return 'standard';
  }

  _parseTimePeriods(periodsString) {
    if (!periodsString) return [];
    return periodsString.split(',')
      .map(part => {
        const [start, end] = part.trim().split('-');
        if (start && end) {
          return {
            start: this._timeToMinutes(start.trim()),
            end:   this._timeToMinutes(end.trim())
          };
        }
        return null;
      })
      .filter(Boolean);
  }

  _timeToMinutes(timeString) {
    const [hours, minutes] = timeString.split(':').map(Number);
    return hours * 60 + minutes;
  }

  _isInPeriod(currentMinutes, periods) {
    return periods.some(period => {
      if (period.end < period.start) {
        return currentMinutes >= period.start || currentMinutes <= period.end;
      }
      return currentMinutes >= period.start && currentMinutes <= period.end;
    });
  }

  _getNextRateChange(now) {
    const tariffType = this.settings.tariff_type || 'fixed';
    if (tariffType === 'fixed') return null;

    const currentMinutes = now.getHours() * 60 + now.getMinutes();
    const boundaries     = this._getAllBoundaries();

    for (const boundary of boundaries) {
      const minutesUntil = boundary.minutes > currentMinutes
        ? boundary.minutes - currentMinutes
        : (1440 - currentMinutes) + boundary.minutes;

      if (minutesUntil > 0) {
        return { rate: boundary.rate, startsIn: minutesUntil };
      }
    }

    return null;
  }

  _getAllBoundaries() {
    const boundaries = [];

    const addBoundaries = (periodsString, rate) => {
      this._parseTimePeriods(periodsString).forEach(period => {
        boundaries.push({ minutes: period.start, rate });
        boundaries.push({ minutes: period.end, rate: 'standard' });
      });
    };

    addBoundaries(this.settings.peak_hours           || '', 'peak');
    addBoundaries(this.settings.off_peak_hours       || '', 'off-peak');
    addBoundaries(this.settings.super_off_peak_hours || '', 'super-off-peak');

    return boundaries.sort((a, b) => a.minutes - b.minutes);
  }

  updateSettings(newSettings) {
    const dynamicChanged = newSettings.enable_dynamic_pricing !== this.settings.enable_dynamic_pricing;
    const priceParamsChanged =
      newSettings.energy_supplier         !== this.settings.energy_supplier ||
      newSettings.dynamic_price_markup    !== this.settings.dynamic_price_markup ||
      newSettings.export_price_multiplier !== this.settings.export_price_multiplier ||
      newSettings.export_price_addon      !== this.settings.export_price_addon ||
      newSettings.price_forecast_fill     !== this.settings.price_forecast_fill ||
      newSettings.price_forecast_shade    !== this.settings.price_forecast_shade;
    this.settings = { ...this.settings, ...newSettings };

    if (dynamicChanged) {
      if (newSettings.enable_dynamic_pricing) {
        this._initializeDynamicProvider();
      } else {
        this.dynamicProvider = null;
        this.log('Dynamic pricing disabled');
      }
    } else if (priceParamsChanged && this.settings.enable_dynamic_pricing) {
      this.log('Import/export price parameters changed, reinitializing dynamic provider');
      this._initializeDynamicProvider();
    }

    this.log('Tariff settings updated');
  }

  /** Re-initializes the provider when the resolved surcharges changed without a settings
   *  save — the energy tax of a supplier preset changes at the turn of the year. */
  refreshPricing(now = new Date()) {
    if (!this.settings.enable_dynamic_pricing || !this._pricing) return;
    const next = resolvePricing(this.settings, now);
    if (next.markup === this._pricing.markup && next.exportAddon === this._pricing.exportAddon
      && next.exportMultiplier === this._pricing.exportMultiplier) return;
    this.log(`Price surcharges changed (markup €${this._pricing.markup} → €${next.markup}), reinitializing dynamic provider`);
    this._initializeDynamicProvider();
  }

  getCheapestHours(count = 3, lookAhead = 24) {
    if (!this.dynamicProvider) return [];
    try {
      return this.dynamicProvider.getCheapestHours(count, lookAhead);
    } catch (error) {
      this.log('Failed to get cheapest hours:', error.message);
      return [];
    }
  }

  getMostExpensiveHours(count = 3, lookAhead = 24) {
    if (!this.dynamicProvider) return [];
    try {
      return this.dynamicProvider.getMostExpensiveHours(count, lookAhead);
    } catch (error) {
      this.log('Failed to get most expensive hours:', error.message);
      return [];
    }
  }

  getPriceStatistics() {
    if (!this.dynamicProvider) return null;
    try {
      return this.dynamicProvider.getPriceStatistics();
    } catch (error) {
      this.log('Failed to get price statistics:', error.message);
      return null;
    }
  }
}

module.exports = TariffManager;
module.exports.PRICES_15MIN_FILE = PRICES_15MIN_FILE;
