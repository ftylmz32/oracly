import { describe, expect, it } from 'vitest';
import { contractFortunePackIds, FORTUNE_PACK_CONTRACT } from '../src/billing/fortune-pack-contract.js';
import { loadFortunePackCatalog } from '../src/billing/fortune-pack-catalog.js';
import { createFortunePackService } from '../src/billing/fortune-pack-service.js';
import type { FortunePackVerifier } from '../src/billing/fortune-pack-store.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { systemClock } from '../src/reading/clock.js';

function fixture() {
  const ledger = new FirestoreReadingCreditLedger(new MemoryDocumentStore(), systemClock());
  let pending = false, canceled = false, finishPending = false, consumed = false;
  const verifier: FortunePackVerifier = {
    async verify(input) {
      if (pending) return { kind: 'pending', reason: 'product_pending' };
      if (canceled) return { kind: 'inactive', canonicalId: input.purchaseToken, reason: 'product_canceled' };
      return { kind: 'purchased', canonicalId: input.purchaseToken, productId: input.productId,
        storeAppId: 'app.oracly', externalAccountId: 'a'.repeat(64), alreadyFinished: consumed };
    },
    async finish() { if (finishPending) return 'pending'; consumed = true; return 'finished'; },
  };
  const service = createFortunePackService({ enabled: true, ledger, verifier,
    catalog: loadFortunePackCatalog(contractFortunePackIds(), { listed: true }),
    playPackageName: 'app.oracly', appleBundleId: null });
  return { ledger, service, setPending: () => { pending = true; },
    setCanceled: () => { canceled = true; },
    setFinishPending: (v: boolean) => { finishPending = v; } };
}
const request = (productId: string) => ({ ownerUserId: 'owner', platform: 'android' as const,
  productId, purchaseToken: 'play-fixture-token', expectedAccountTag: 'a'.repeat(64) });
describe('fixture verification only: not a real Google Play purchase', () => {
  for (const pack of Object.values(FORTUNE_PACK_CONTRACT)) {
    it(`grants ${pack.units} exactly once, including concurrent replay after consume`, async () => {
      const f = fixture(), req = request(pack.productId);
      const results = await Promise.all([f.service.fulfill(req), f.service.fulfill(req)]);
      expect(results.some(r => r.status === 'granted')).toBe(true);
      expect((await f.ledger.accountSummary('owner')).available).toBe(pack.units);
      expect((await f.service.fulfill(req)).status).toBe('replayed');
      expect((await f.ledger.accountSummary('owner')).available).toBe(pack.units);
    });
  }
  it('pending and canceled do not grant credits', async () => {
    for (const state of ['pending', 'canceled']) {
      const f = fixture(); if (state === 'pending') f.setPending(); else f.setCanceled();
      await f.service.fulfill(request(FORTUNE_PACK_CONTRACT.single.productId));
      expect((await f.ledger.accountSummary('owner')).available).toBe(0);
    }
  });
  it('retries a failed consume without a second credit grant', async () => {
    const f = fixture(), req = request(FORTUNE_PACK_CONTRACT.ten.productId);
    f.setFinishPending(true);
    expect(await f.service.fulfill(req)).toMatchObject({status: 'granted', storeFinish: 'pending'});
    f.setFinishPending(false);
    expect(await f.service.fulfill(req)).toMatchObject({status: 'replayed', storeFinish: 'finished'});
    expect((await f.ledger.accountSummary('owner')).available).toBe(10);
  });
  it('rejects another account claiming the same token', async () => {
    const f = fixture(), req = request(FORTUNE_PACK_CONTRACT.single.productId);
    await f.service.fulfill(req);
    expect((await f.service.fulfill({...req, ownerUserId: 'other'})).status).toBe('rejected');
    expect((await f.ledger.accountSummary('other')).available).toBe(0);
  });
});
