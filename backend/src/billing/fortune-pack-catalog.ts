/**
 * Configurable fortune-pack catalog.
 *
 * Product ids come from the environment. This file does not invent store
 * SKUs and does not name a price. Each store is complete on its own.
 * Android can be listed while every iOS id is still empty. A partial store
 * stays closed. Filled ids stay unlisted until that catalog is explicitly
 * listed. A premium id never becomes a fortune pack.
 */
import { PREMIUM_PRODUCTS } from './catalog.js';
import { FORTUNE_PACK_SIZES, type FortunePackSize } from '../reading/reading-credit-policy.js';

export type FortunePackSlot = 'single' | 'triple' | 'ten';

export type FortunePackIds = {
  singleAndroid: string | null;
  singleIos: string | null;
  tripleAndroid: string | null;
  tripleIos: string | null;
  tenAndroid: string | null;
  tenIos: string | null;
};

export type FortunePackMatch = {
  slot: FortunePackSlot;
  units: FortunePackSize;
  productId: string;
};

export type FortunePackCatalog = {
  readonly activatable: boolean;
  readonly reason: 'ready' | 'incomplete' | 'invalid' | 'unlisted';
  find(platform: 'android' | 'ios', productId: string): FortunePackMatch | null;
};

export type FortunePackCatalogOptions = {
  listed?: boolean;
};

const SLOT_UNITS: Record<FortunePackSlot, FortunePackSize> = {
  single: 1,
  triple: 3,
  ten: 10,
};

const PLATFORMS = ['android', 'ios'] as const;

export function loadFortunePackCatalog(
  ids: FortunePackIds,
  options: FortunePackCatalogOptions = {},
): FortunePackCatalog {
  const rows = PLATFORMS.flatMap((platform) =>
    (Object.keys(SLOT_UNITS) as FortunePackSlot[]).map((slot) => ({
      platform,
      slot,
      productId: clean(ids[slotKey(platform, slot)]),
    })),
  );
  const premium = new Set(Object.keys(PREMIUM_PRODUCTS));
  const seen = new Map<string, FortunePackSlot>();
  for (const row of rows) {
    if (!row.productId) continue;
    if (premium.has(row.productId)) return inactive('invalid');
    const previous = seen.get(row.productId);
    if (previous && previous !== row.slot) return inactive('invalid');
    seen.set(row.productId, row.slot);
  }
  const index = new Map<string, FortunePackMatch>();
  for (const platform of PLATFORMS) {
    const platformRows = rows.filter((row) => row.platform === platform);
    if (platformRows.some((row) => !row.productId)) continue;
    const distinct = new Set(platformRows.map((row) => row.productId));
    if (distinct.size !== platformRows.length) return inactive('invalid');
    for (const row of platformRows) {
      const productId = row.productId as string;
      index.set(`${platform}\0${productId}`, {
        slot: row.slot,
        units: SLOT_UNITS[row.slot],
        productId,
      });
    }
  }
  if (index.size === 0) return inactive('incomplete');
  if (!FORTUNE_PACK_SIZES.every((units) => [...index.values()].some((row) => row.units === units))) {
    return inactive('invalid');
  }
  if (options.listed !== true) return inactive('unlisted');
  return {
    activatable: true,
    reason: 'ready',
    find(platform, productId) {
      return index.get(`${platform}\0${productId.trim()}`) ?? null;
    },
  };
}

function slotKey(platform: 'android' | 'ios', slot: FortunePackSlot): keyof FortunePackIds {
  const platformName = platform === 'android' ? 'Android' : 'Ios';
  const slotName = slot === 'single' ? 'single' : slot;
  return `${slotName}${platformName}` as keyof FortunePackIds;
}

function inactive(reason: 'incomplete' | 'invalid' | 'unlisted'): FortunePackCatalog {
  return {
    activatable: false,
    reason,
    find() {
      return null;
    },
  };
}

function clean(value: string | null): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : null;
}

export function configuredFortuneProductIds(ids: FortunePackIds): string[] {
  return [...new Set(
    Object.values(ids)
      .map((value) => clean(value))
      .filter((value): value is string => value != null),
  )];
}
