'use strict';

// hourlyForecast used to stop at 36 hours; since 2026-10-13 it runs through the end of
// day+2 so the DP gets PV for "overmorgen". Consumers that average or count the WHOLE
// list (cloud average, sun-hour count) were tuned on the 36h window — they read it
// through this helper so their meaning does not silently stretch to 72h.
const LEGACY_WINDOW_MS = 36 * 3600 * 1000;

function windowForecast36h(hourlyForecast, nowMs) {
  if (!Array.isArray(hourlyForecast)) return [];
  return hourlyForecast.filter(h => {
    const t = h.time instanceof Date ? h.time.getTime() : new Date(h.time).getTime();
    return t <= nowMs + LEGACY_WINDOW_MS;
  });
}

module.exports = { windowForecast36h };
