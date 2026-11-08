'use strict';

// Spread between the most and the least loaded phase, in amps (absolute current, 0.1 A steps).
// One formula for both P1 drivers (energy = APIv1, energy_v2). Returns null unless all three
// phases reported a real number, so a 1-phase meter never gets a value. Direction is ignored
// (same |I| basis as net_load_phaseX_pct), so one phase importing while another exports
// reads as a smaller spread than the net flows suggest.
function phaseImbalanceA(currents) {
  if (!Array.isArray(currents) || currents.length !== 3) return null;
  if (!currents.every(c => typeof c === 'number' && Number.isFinite(c))) return null;
  const abs = currents.map(Math.abs);
  return Math.round((Math.max(...abs) - Math.min(...abs)) * 10) / 10;
}

module.exports = { phaseImbalanceA };
