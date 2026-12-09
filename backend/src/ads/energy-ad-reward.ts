/**
 * PO FIX 21 (2026-12-09) — approved rewarded-ad energy values. Bound only in
 * the Play QA ledger (see `productionEnergyCatalog`); production stays closed.
 * Kept outside src/energy (D-205: no commercial constants there).
 */
/** Energy granted for one SSV-verified rewarded ad. */
export const APPROVED_ENERGY_AD_REWARD = 5;
/** At most one rewarded-ad energy credit per account per server day. */
export const APPROVED_ENERGY_AD_PER_ACCOUNT_DAY = 1;
/** Catalog version bound into every energy ad attempt. */
export const APPROVED_ENERGY_AD_CATALOG_VERSION = 'po-2026-12-09-ad';
