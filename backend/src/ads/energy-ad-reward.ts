/**
 * PO FIX 21 (2026-12-09) — approved rewarded-ad energy values. Bound only in
 * the Play QA ledger (see `productionEnergyCatalog`); production stays closed.
 * Kept outside src/energy (D-205: no commercial constants there).
 */
/** Energy granted for one SSV-verified rewarded ad. */
export const APPROVED_ENERGY_AD_REWARD = 5;
/**
 * At most four rewarded-ad energy credits per account per server (UTC) day
 * (ENERGY-AD-LIMIT-04, PO 2026-12-12: 1 → 4; 4 x 5 = 20 energy per day).
 * The fifth attempt of the day is refused by the server (`daily_cap_reached`).
 * Requires ORACLY_ENERGY_AD_GLOBAL_DAILY_CAP >= 4, else the policy fails
 * closed (`caps_unconfigured`).
 */
export const APPROVED_ENERGY_AD_PER_ACCOUNT_DAY = 4;
/**
 * Catalog version bound into every energy ad attempt. Unchanged by
 * ENERGY-AD-LIMIT-04: the per-ad amount is unchanged and the daily ceiling is
 * not part of the catalog; changing it would refuse in-flight attempts
 * (`catalog_mismatch`) across the deploy.
 */
export const APPROVED_ENERGY_AD_CATALOG_VERSION = 'po-2026-12-09-ad';
