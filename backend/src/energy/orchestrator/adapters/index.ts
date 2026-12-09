/**
 * D-208 — real protected-right adapters of the spend orchestrator.
 * Bound only through `createCoffeeSpendProtectedAdapters` (PO FIX 20, src/index.ts, QA scope).
 *
 *   reading_commerce  CONDITIONAL — coffee only, see reading-commerce-adapter.ts
 *   deep_tarot_pass   ready       — tarot only, see deep-tarot-pass-adapter.ts
 *   fortune_pack      CONDITIONAL — D-209 real adapter (fortune-pack-adapter.ts,
 *                                   ledger port injected); its no-argument
 *                                   factory still refuses
 */
import type { FirestoreLike } from '../../../billing/entitlement-repository.js';
import type { FortunePackLedgerPort } from '../../../reading/paid-reading-settlement.js';
import type { ProtectedRightAdapter } from '../protected-right-adapter.js';
import { DeepTarotPassAdapter } from './deep-tarot-pass-adapter.js';
import { FortunePackAdapter } from './fortune-pack-adapter.js';
import { ReadingCommerceAdapter } from './reading-commerce-adapter.js';

export { ProtectedAdapterError, type ProtectedAdapterErrorCode } from './adapter-error.js';
export {
  DeepTarotPassAdapter,
  planDeepTarotPassConsume,
  planDeepTarotPassRelease,
  planDeepTarotPassReserve,
  sweepDeepTarotPassDoc,
} from './deep-tarot-pass-adapter.js';
export { createFortunePackAdapter, FORTUNE_PACK_ADAPTER_STATUS, FortunePackAdapter } from './fortune-pack-adapter.js';
export { ReadingCommerceAdapter, readingCommerceHoldIdFor } from './reading-commerce-adapter.js';

/**
 * Adapters that can be built this round (fortune_pack is BLOCKED and absent).
 * Must use the SAME Firestore client as the orchestrator.
 */
export function createAvailableProtectedAdapters(store: FirestoreLike): [ReadingCommerceAdapter, DeepTarotPassAdapter] {
  return [new ReadingCommerceAdapter(store), new DeepTarotPassAdapter(store)];
}

/**
 * PO FIX 20 — the complete protected-right set the production engine requires
 * (every adapter id), on the SAME client as the orchestrator; fortune credits
 * through the reading-flow settlement of the same ledger. The coffee order is the
 * engine default (PROPOSED_PROTECTED_ORDER): fortune_pack → reading_commerce.
 */
export function createCoffeeSpendProtectedAdapters(
  store: FirestoreLike,
  ledger: FortunePackLedgerPort,
): readonly ProtectedRightAdapter[] {
  return Object.freeze([new FortunePackAdapter(ledger), new ReadingCommerceAdapter(store), new DeepTarotPassAdapter(store)]);
}

/** Coffee / tarot adapter order this round (PO D-208 §4 minus the BLOCKED fortune pack). */
export const D208_PROTECTED_ORDER = Object.freeze({
  coffee: Object.freeze(['reading_commerce'] as const),
  tarot: Object.freeze(['deep_tarot_pass'] as const),
});
