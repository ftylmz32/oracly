/**
 * D-206 — energy catalog: the ONLY place an energy amount is decided for a
 * verified store purchase or a verified rewarded-ad event.
 *
 * The production catalog is EMPTY on purpose: no energy product id is bound,
 * so every adapter fails closed with `unknown_product` / `unit_not_allowed`.
 * PO FIX 21 / 22: the ONE exception is the Play QA ledger — when the
 * process's gate-registered frozen configuration resolves to the `qa` ledger
 * target, the approved store packs and its configured energy ad units grant
 * the approved amounts (never a caller value). Production / unregistered
 * processes keep the empty catalog.
 * Tests build synthetic catalogs.
 *
 * Energy product ids / ad units must stay disjoint from Premium products,
 * fortune-pack products and ritual (and gem) ad units; `createEnergyCatalog`
 * asserts that at construction and throws on any overlap.
 */
import { PREMIUM_PRODUCTS } from '../billing/catalog.js';
import { APPROVED_ENERGY_PACK_PRODUCTS } from '../billing/energy-pack-products.js';
import { APPROVED_ENERGY_AD_REWARD } from '../ads/energy-ad-reward.js';
import { gemRewardUnitIds, ritualRewardUnitAllowed } from '../ads/ritual-reward-units.js';
import { acceptedFirestoreConfig } from '../firestore-target-startup-gate.js';
import { energyLedgerTarget } from './verifiers/energy-ledger-target.js';

export const ENERGY_SOURCE_KINDS = Object.freeze(['play_purchase', 'apple_purchase', 'ad_ssv'] as const);
export type EnergySourceKind = (typeof ENERGY_SOURCE_KINDS)[number];

const MAX_CATALOG_KEY_LENGTH = 512;

export interface EnergyCatalog {
  /** Energy units for a verified source, or null when the key is not an energy item. */
  resolve(kind: EnergySourceKind, catalogKey: string): number | null;
}

/** Production: nothing is an energy item yet (fail closed). */
export const EMPTY_ENERGY_CATALOG: EnergyCatalog = Object.freeze({
  resolve(): number | null {
    return null;
  },
});

let qaCatalog: Readonly<{ config: object; catalog: EnergyCatalog | null }> | null = null;

export function productionEnergyCatalog(): EnergyCatalog {
  return qaEnergyCatalog() ?? EMPTY_ENERGY_CATALOG;
}

/** PO FIX 21 / 22 — the Play QA ledger's entries (null: not QA or not registered). */
function qaEnergyCatalog(): EnergyCatalog | null {
  const config = acceptedFirestoreConfig();
  if (config === null) return null;
  if (qaCatalog?.config === config) return qaCatalog.catalog;
  let catalog: EnergyCatalog | null = null;
  try {
    const target = energyLedgerTarget(config);
    const service = (process.env.K_SERVICE ?? '').trim();
    const prodAllowed =
      target === 'production'
      && config.appEnv === 'production'
      && config.playQaService === false
      && service === 'oracly-api'
      && (config.firestoreDatabaseId === null || config.firestoreDatabaseId === '(default)');
    if (target === 'qa' || prodAllowed) {
      catalog = qaCatalogFrom(config as unknown as Record<string, unknown>);
    }
  } catch {
    catalog = null;
  }
  qaCatalog = Object.freeze({ config, catalog });
  return catalog;
}

/**
 * The approved packs (PO FIX 22) plus the configured ad units (PO FIX 21).
 * An ad-unit overlap drops the ad entries only; a pack overlap with a
 * Premium / fortune product closes the whole QA catalog (throw → null).
 */
function qaCatalogFrom(config: Record<string, unknown>): EnergyCatalog {
  const fortuneIds = Object.values((config.fortunePackIds ?? {}) as Record<string, unknown>)
    .filter((id): id is string => typeof id === 'string');
  const ritualExtra = Array.isArray(config.ritualRewardUnitIds) ? (config.ritualRewardUnitIds as string[]) : [];
  const other = { fortuneProductIds: fortuneIds, ritualExtraUnitIds: ritualExtra, otherAdUnitIds: gemRewardUnitIds() };
  const packs = { play_purchase: APPROVED_ENERGY_PACK_PRODUCTS, apple_purchase: APPROVED_ENERGY_PACK_PRODUCTS };
  const units = (config.energyAds as { adUnitIds?: unknown } | null | undefined)?.adUnitIds;
  if (Array.isArray(units) && units.length > 0) {
    const ads = Object.fromEntries(units.map((unit: unknown) => [String(unit), APPROVED_ENERGY_AD_REWARD]));
    try {
      return createEnergyCatalog({ ...packs, ad_ssv: ads }, other);
    } catch {
      // fall through: packs only
    }
  }
  return createEnergyCatalog(packs, other);
}

export type EnergyCatalogEntries = Partial<Record<EnergySourceKind, Readonly<Record<string, number>>>>;

/** The approved pack entries as a catalog; `createEnergyCatalog` enforces D-206 disjointness. */
export function approvedEnergyPackCatalog(other: EnergyCatalogDisjointness): EnergyCatalog {
  return createEnergyCatalog(
    { play_purchase: APPROVED_ENERGY_PACK_PRODUCTS, apple_purchase: APPROVED_ENERGY_PACK_PRODUCTS },
    other,
  );
}

/**
 * Other catalogs the energy catalog must never overlap. Fortune-pack product
 * ids and extra ritual units are configuration (not constants), so the caller
 * passes them; the gem ad unit set is module-private in
 * `ads/ritual-reward-units.ts`, so it is passed as `otherAdUnitIds`.
 */
export type EnergyCatalogDisjointness = {
  fortuneProductIds: readonly string[];
  ritualExtraUnitIds?: readonly string[];
  otherAdUnitIds?: readonly string[];
};

export class EnergyCatalogConfigError extends Error {
  constructor(readonly reason: 'invalid_key' | 'invalid_amount' | 'catalog_overlap', readonly key?: string) {
    super(`energy_catalog_${reason}`);
    this.name = 'EnergyCatalogConfigError';
  }
}

export function assertEnergyCatalogDisjoint(entries: EnergyCatalogEntries, other: EnergyCatalogDisjointness): void {
  const premium = new Set<string>(Object.keys(PREMIUM_PRODUCTS));
  const fortune = new Set(other.fortuneProductIds.map((id) => id.trim()));
  const extraRitual = other.ritualExtraUnitIds ?? [];
  const otherUnits = new Set((other.otherAdUnitIds ?? []).map((id) => id.trim()));
  for (const kind of ['play_purchase', 'apple_purchase'] as const) {
    for (const key of Object.keys(entries[kind] ?? {})) {
      if (premium.has(key) || fortune.has(key)) throw new EnergyCatalogConfigError('catalog_overlap', key);
    }
  }
  for (const key of Object.keys(entries.ad_ssv ?? {})) {
    if (ritualRewardUnitAllowed(key, extraRitual) || otherUnits.has(key)) {
      throw new EnergyCatalogConfigError('catalog_overlap', key);
    }
  }
}

export function createEnergyCatalog(entries: EnergyCatalogEntries, other: EnergyCatalogDisjointness): EnergyCatalog {
  const index = new Map<string, number>();
  for (const kind of ENERGY_SOURCE_KINDS) {
    for (const [key, amount] of Object.entries(entries[kind] ?? {})) {
      if (!validKey(key)) throw new EnergyCatalogConfigError('invalid_key', key);
      if (!Number.isSafeInteger(amount) || amount < 1) throw new EnergyCatalogConfigError('invalid_amount', key);
      index.set(`${kind}\0${key}`, amount);
    }
  }
  assertEnergyCatalogDisjoint(entries, other);
  return Object.freeze({
    resolve(kind: EnergySourceKind, catalogKey: string): number | null {
      return index.get(`${kind}\0${catalogKey}`) ?? null;
    },
  });
}

function validKey(key: string): boolean {
  return key.length > 0 && key.length <= MAX_CATALOG_KEY_LENGTH && key.trim() === key && !key.includes('\0');
}
