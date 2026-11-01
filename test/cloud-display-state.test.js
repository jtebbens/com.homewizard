'use strict';

// Energy Display cloud state -> capability values. The display reports -127 for a missing
// sensor, and cloud patches may carry only some fields; neither may overwrite a good value.

const assert = require('assert');
const { mapDisplayState } = require('../lib/display-state');

// real cloud values (probe 2026-11-01, location 1593)
assert.deepStrictEqual(
  mapDisplayState({ active_temperature_ext_c: 19.273, active_humidity_pct: 50.383 }),
  { measure_temperature: 19.3, measure_humidity: 50.4 },
  'normal values are rounded to 1 decimal',
);

assert.deepStrictEqual(
  mapDisplayState({ active_temperature_ext_c: -127, active_humidity_pct: 50.383 }),
  { measure_humidity: 50.4 },
  '-127 (no sensor) is dropped, not written',
);

assert.deepStrictEqual(
  mapDisplayState({ active_temperature_ext_c: null, active_humidity_pct: undefined }),
  {},
  'null/undefined fields are dropped',
);

assert.deepStrictEqual(
  mapDisplayState({ active_humidity_pct: 61 }),
  { measure_humidity: 61 },
  'patch with a single field maps only that field',
);

assert.deepStrictEqual(mapDisplayState(undefined), {}, 'missing state -> nothing');
assert.deepStrictEqual(mapDisplayState({}), {}, 'empty state -> nothing');

assert.deepStrictEqual(
  mapDisplayState({ active_temperature_ext_c: 0, active_humidity_pct: 0 }),
  { measure_temperature: 0, measure_humidity: 0 },
  'zero is a valid reading',
);

assert.deepStrictEqual(
  mapDisplayState({ active_temperature_ext_c: -3.26, active_humidity_pct: 101 }),
  { measure_temperature: -3.3 },
  'sub-zero temperature is valid; humidity >100 is rejected',
);

console.log('cloud-display-state: all tests passed');
