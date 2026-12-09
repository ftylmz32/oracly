/**
 * D-209 (ACK R1) — fortune pack and reading consumable Play reads: a single
 * Play 404 never revokes a credit and never rejects a purchase as invalid.
 *
 * Shared pure classifier (google-play.ts classifyPlayNotFound): body reason
 * `applicationNotFound` → config; `410 Gone` → definitive; any other 404 →
 * unconfirmed. Fortune pack: definitive → inactive (service may revoke
 * unused credits, unchanged); config / unconfirmed → unavailable (service
 * returns an error, ledger untouched, retry). Reading consumable: definitive
 * → invalid (unchanged); config / unconfirmed → provider_unavailable.
 *
 * Scripted fetch, in-memory ledger. No real Play call, no network, no
 * credentials. Not production evidence.
 */
import { describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config.js';
import {
  PLAY_APPLICATION_NOT_FOUND_REASON,
  PLAY_NOT_FOUND_UNCONFIRMED_REASON,
  classifyPlayNotFound,
} from '../src/billing/google-play.js';
import { contractFortunePackIds, FORTUNE_PACK_CONTRACT } from '../src/billing/fortune-pack-contract.js';
import { loadFortunePackCatalog } from '../src/billing/fortune-pack-catalog.js';
import { createFortunePackService } from '../src/billing/fortune-pack-service.js';
import { createFortunePackVerifier } from '../src/billing/fortune-pack-store.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { systemClock } from '../src/reading/clock.js';
import { readPlayConsumable } from '../src/reading/reading-consumable-play.js';

const PACKAGE = 'app.oracly';
const TAG = 'a'.repeat(64);
const PRODUCT = FORTUNE_PACK_CONTRACT.single.productId;

type Step = { status: number; body?: unknown; raw?: string };

function googleError(code: number, reason: string, via: 'errors' | 'details' = 'errors') {
  return { error: { code, message: 'redacted', [via]: [{ reason }] } };
}
function toResponse(step: Step): Response {
  const body = step.raw ?? (step.body == null ? null : JSON.stringify(step.body));
  return new Response(body, { status: step.status });
}
const purchased = (): Step => ({
  status: 200,
  body: { purchaseState: 0, consumptionState: 0, orderId: 'GPA.d209', productId: PRODUCT, packageName: PACKAGE, obfuscatedExternalAccountId: TAG },
});

const NOT_FOUND_ROWS: Array<[string, Step, 'config' | 'definitive' | 'unconfirmed']> = [
  ['404 no body', { status: 404 }, 'unconfirmed'],
  ['404 unparsable body', { status: 404, raw: '<html>nope</html>' }, 'unconfirmed'],
  ['404 token-looking reason', { status: 404, body: googleError(404, 'purchaseTokenNotFound') }, 'unconfirmed'],
  ['404 applicationNotFound (errors)', { status: 404, body: googleError(404, 'applicationNotFound') }, 'config'],
  ['404 applicationNotFound (details)', { status: 404, body: googleError(404, 'applicationNotFound', 'details') }, 'config'],
  ['410 Gone', { status: 410 }, 'definitive'],
  ['410 applicationNotFound', { status: 410, body: googleError(410, 'applicationNotFound') }, 'config'],
];

function fortuneHarness() {
  const ledger = new FirestoreReadingCreditLedger(new MemoryDocumentStore(), systemClock());
  const state = { verify: [purchased()] as Step[], consume: [{ status: 204 }] as Step[], calls: { verify: 0, consume: 0 } };
  const config = { playPackageName: PACKAGE, googlePlayCredentials: null, googlePlayUseAdc: true, appleBundleId: null } as unknown as AppConfig;
  const verifier = createFortunePackVerifier(config, {
    getAccessToken: async () => 'fake-access-token',
    fetchImpl: async (input) => {
      if (String(input).endsWith(':consume')) {
        state.calls.consume += 1;
        return toResponse(state.consume.length > 1 ? state.consume.shift()! : state.consume[0]);
      }
      state.calls.verify += 1;
      return toResponse(state.verify.length > 1 ? state.verify.shift()! : state.verify[0]);
    },
  });
  const service = createFortunePackService({
    enabled: true, ledger, verifier,
    catalog: loadFortunePackCatalog(contractFortunePackIds(), { listed: true }),
    playPackageName: PACKAGE, appleBundleId: null,
  });
  const request = { ownerUserId: 'owner', platform: 'android' as const, productId: PRODUCT, purchaseToken: 'tok-d209', expectedAccountTag: TAG };
  return { ledger, service, verifier, state, request };
}

describe('D-209 R1 — shared classifier', () => {
  for (const [label, step, expected] of NOT_FOUND_ROWS) {
    it(`classifyPlayNotFound: ${label} → ${expected}`, () => {
      const body = step.body as { error?: { errors?: Array<{ reason: string }>; details?: Array<{ reason: string }> } } | undefined;
      const reasons = [...(body?.error?.errors ?? []), ...(body?.error?.details ?? [])].map((e) => e.reason);
      expect(classifyPlayNotFound(step.status, reasons)).toBe(expected);
    });
  }
});

describe('D-209 R1 — fortune pack verifier', () => {
  for (const [label, step, expected] of NOT_FOUND_ROWS) {
    it(`verify: ${label}`, async () => {
      const h = fortuneHarness();
      h.state.verify = [step];
      const verified = await h.verifier.verify({ platform: 'android', productId: PRODUCT, purchaseToken: 'tok-d209', expectedPackageName: PACKAGE, expectedBundleId: null });
      if (expected === 'definitive') expect(verified).toEqual({ kind: 'inactive', reason: 'not_found', canonicalId: 'tok-d209' });
      else expect(verified).toEqual({ kind: 'unavailable', reason: expected === 'config' ? PLAY_APPLICATION_NOT_FOUND_REASON : PLAY_NOT_FOUND_UNCONFIRMED_REASON });
    });
  }

  it('service: a granted pack is NOT revoked by a later 404 (error, ledger untouched); 410 still revokes unused credits', async () => {
    const h = fortuneHarness();
    expect(await h.service.fulfill(h.request)).toMatchObject({ status: 'granted', storeFinish: 'finished' });
    expect((await h.ledger.accountSummary('owner')).available).toBe(FORTUNE_PACK_CONTRACT.single.units);

    for (const step of [{ status: 404 }, { status: 404, body: googleError(404, 'applicationNotFound') }, { status: 404, body: googleError(404, 'purchaseTokenNotFound') }]) {
      h.state.verify = [step];
      const result = await h.service.fulfill(h.request);
      expect(result.status).toBe('error');
      expect((await h.ledger.accountSummary('owner')).available).toBe(FORTUNE_PACK_CONTRACT.single.units);
    }

    h.state.verify = [{ status: 410 }];
    expect(await h.service.fulfill(h.request)).toMatchObject({ status: 'revoked' });
    expect((await h.ledger.accountSummary('owner')).available).toBe(0);
  });

  it('finish recheck: consume 410 then a 404 re-read → storeFinish pending (no revoke); a 410 re-read → revoked', async () => {
    const unconfirmed = fortuneHarness();
    unconfirmed.state.verify = [purchased(), { status: 404 }];
    unconfirmed.state.consume = [{ status: 410 }];
    expect(await unconfirmed.service.fulfill(unconfirmed.request)).toMatchObject({ status: 'granted', storeFinish: 'pending' });
    expect((await unconfirmed.ledger.accountSummary('owner')).available).toBe(FORTUNE_PACK_CONTRACT.single.units);

    const gone = fortuneHarness();
    gone.state.verify = [purchased(), { status: 410 }];
    gone.state.consume = [{ status: 410 }];
    expect(await gone.service.fulfill(gone.request)).toMatchObject({ status: 'revoked' });
    expect((await gone.ledger.accountSummary('owner')).available).toBe(0);
  });

  it('idempotency: after a 404 error the same purchase still replays without a second grant', async () => {
    const h = fortuneHarness();
    await h.service.fulfill(h.request);
    h.state.verify = [{ status: 404 }];
    expect((await h.service.fulfill(h.request)).status).toBe('error');
    h.state.verify = [{ ...purchased(), body: { ...(purchased().body as object), consumptionState: 1 } }];
    expect((await h.service.fulfill(h.request)).status).toBe('replayed');
    expect((await h.ledger.accountSummary('owner')).available).toBe(FORTUNE_PACK_CONTRACT.single.units);
  });
});

describe('D-209 R1 — reading consumable Play read', () => {
  for (const [label, step, expected] of NOT_FOUND_ROWS) {
    it(`readPlayConsumable: ${label}`, async () => {
      const decision = await readPlayConsumable({
        fetchImpl: async () => toResponse(step),
        packageName: PACKAGE,
        productId: 'reading.product',
        purchaseToken: 'tok-d209',
        accessToken: 'fake-access-token',
      });
      expect(decision).toEqual({ ok: false, reason: expected === 'definitive' ? 'invalid' : 'provider_unavailable' });
    });
  }

  it('readPlayConsumable: purchased body keeps externalAccountId (D-209 account tag, unchanged)', async () => {
    const decision = await readPlayConsumable({
      fetchImpl: async () => toResponse({ status: 200, body: { purchaseState: 0, orderId: 'GPA.1', productId: 'reading.product', obfuscatedExternalAccountId: TAG } }),
      packageName: PACKAGE,
      productId: 'reading.product',
      purchaseToken: 'tok-d209',
      accessToken: 'fake-access-token',
    });
    expect(decision).toMatchObject({ ok: true, transactionId: 'GPA.1', externalAccountId: TAG });
  });
});
