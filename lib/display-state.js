'use strict';

// Maps a HomeWizard Energy Display cloud state (or a partial patch state) to Homey capability
// values. Only returns capabilities that have a usable reading: the display reports -127 for a
// missing sensor, and patches can omit fields, so those must not overwrite a good value.

const NO_SENSOR = -127;

function mapDisplayState(state) {
  const out = {};
  if (!state) return out;

  const t = state.active_temperature_ext_c;
  if (typeof t === 'number' && Number.isFinite(t) && t !== NO_SENSOR) {
    out.measure_temperature = Math.round(t * 10) / 10;
  }

  const h = state.active_humidity_pct;
  if (typeof h === 'number' && Number.isFinite(h) && h >= 0 && h <= 100) {
    out.measure_humidity = Math.round(h * 10) / 10;
  }

  return out;
}

module.exports = { mapDisplayState };
