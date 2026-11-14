'use strict';

/**
 * Supplier presets for dynamic contracts — the per-supplier surcharges that turn a
 * spot price into the import and export price, so a user picks a supplier instead of
 * typing three numbers. Feeds importPrice()/exportPrice() in price-formulas.js via
 * tariff-manager; 'custom' keeps the three manual settings.
 *
 * markup (import, ex-VAT) = supplier purchase fee + energy tax of the slot's year.
 * Export after 2027 is spot-based without energy tax or VAT: (spot + addon) × multiplier.
 *
 * Values change; `asOf` + `source` per row say where each number came from.
 */

// Energiebelasting elektriciteit schijf 1, €/kWh ex-VAT.
const ENERGY_TAX = {
  2026: 0.09161, // Belastingdienst 2026
  2027: 0.0880,  // PROVISIONAL: fiscale sleuteltabel 2027, final rate published Dec 2026
};

// purchaseFee: €/kWh ex-VAT on import. exportAddon/exportMultiplier: post-2027 feed-in terms.
const SUPPLIERS = {
  zonneplan: {
    purchaseFee: 0.0393, exportAddon: 0.02, exportMultiplier: 1.10,
    asOf: '2026-08', source: 'import: PBTH vs Zonneplan app (fixedMarkup 0.1309 − EB); export: Zonnebonus (spot+€0.02)+10%',
  },
  tibber: {
    purchaseFee: 0.0248 / 1.21, exportAddon: -0.0248, exportMultiplier: 1.0,
    asOf: '2026-08', source: 'keuze.nl / supplier page, verkoopvergoeding',
  },
  anwb: {
    purchaseFee: 0.018 / 1.21, exportAddon: 0, exportMultiplier: 1.0,
    asOf: '2026-11', source: 'duurzaamthuislab; surcharge on feed-in ends with saldering',
  },
  frank: {
    purchaseFee: 0.0182 / 1.21, exportAddon: -0.0127, exportMultiplier: 1.0,
    asOf: '2026-08', source: 'keuze.nl; without "Slim Terugleveren"',
  },
};

const _yearFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Amsterdam', year: 'numeric' });

function energyTax(date) {
  const year = Number(_yearFmt.format(date));
  if (ENERGY_TAX[year] != null) return ENERGY_TAX[year];
  const known = Object.keys(ENERGY_TAX).map(Number);
  return ENERGY_TAX[year > Math.max(...known) ? Math.max(...known) : Math.min(...known)];
}

/** { markup, exportMultiplier, exportAddon } for the providers, at `date`. */
function resolvePricing(settings, date) {
  const preset = SUPPLIERS[settings?.energy_supplier];
  if (!preset) {
    return {
      markup: settings?.dynamic_price_markup || 0.11,
      exportMultiplier: settings?.export_price_multiplier ?? 1.0,
      exportAddon: settings?.export_price_addon ?? 0,
    };
  }
  return {
    markup: preset.purchaseFee + energyTax(date),
    exportMultiplier: preset.exportMultiplier,
    exportAddon: preset.exportAddon,
  };
}

module.exports = { ENERGY_TAX, SUPPLIERS, resolvePricing };
