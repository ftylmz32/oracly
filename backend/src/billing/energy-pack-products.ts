/**
 * PO FIX 15 (2026-12-09): the three consumable energy store products (Play
 * and App Store use the same ids). PO FIX 22: bound on the Play QA ledger
 * only (`energy-catalog.ts`); the production energy catalog stays empty.
 */
export const APPROVED_ENERGY_PACK_PRODUCTS: Readonly<Record<string, number>> = Object.freeze({
  'app.oracly.energy.small': 20,
  'app.oracly.energy.medium': 60,
  'app.oracly.energy.large': 200,
});
