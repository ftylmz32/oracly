/**
 * D-188 continuation — the CLI forwards `familyShared` to the repository and
 * its default repository wiring reaches the real
 * FirestoreEntitlementRepository.resolveAppleOwnershipReview.
 * In-memory only (MemoryDocumentStore, injected Apple fakes); no network,
 * no credentials. Real Apple Order ID lookup: NOT RUN.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  runAppleOwnershipReview,
  type ResolveAppleOwnershipReviewInput,
} from '../src/review/apple-ownership-review-cli.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import type { BillingVerifyResult } from '../src/billing/types.js';

const PO = 'po.owner@example.com';
const ORIG = '2000000912345678';
const PRODUCT = 'app.oracly.premium.monthly';
const ENV = {
  FIREBASE_PROJECT_ID: 'oracly-7f613',
  FIRESTORE_DATABASE_ID: 'oracly-play-qa',
  ORACLY_OWNERSHIP_REVIEW_OPERATORS: PO,
} as NodeJS.ProcessEnv;
const argv = (decision: 'grant' | 'deny') => [
  'resolve',
  '--project=oracly-7f613',
  '--database=oracly-play-qa',
  `--orig=${ORIG}`,
  '--uid=firebaseUidRequester123',
  ...(decision === 'grant' ? ['--order-id=MK5TTTVWJH'] : []),
  `--decision=${decision}`,
  '--reason=order_id_verified',
];

function deps(fresh: BillingVerifyResult, inAppOwnershipType?: string) {
  const lines: string[] = [];
  const resolve = vi.fn(async (input: ResolveAppleOwnershipReviewInput) => ({
    outcome: input.familyShared ? ('refused' as const) : input.decision === 'grant' ? ('granted' as const) : ('denied' as const),
    ...(input.familyShared ? { refusal: 'family_shared' } : {}),
    writes: 0,
  }));
  return {
    lines,
    resolve,
    deps: {
      store: new MemoryDocumentStore(),
      now: () => 1_800_000_000_000,
      out: (l: string) => lines.push(l),
      audit: () => undefined,
      resolveOperatorPrincipal: async () => ({ principal: PO, kind: 'user' as const }),
      lookUpAppleOrder: async () => ({
        result: 'found' as const,
        transactions: [{ originalTransactionId: ORIG, productId: PRODUCT, revoked: false, inAppOwnershipType }],
      }),
      readAppleSubscription: async () => fresh,
      repository: { resolveAppleOwnershipReview: resolve },
    },
  };
}

describe('D-188 CLI — familyShared forwarding', () => {
  it('grant on a PURCHASED order with a PURCHASED fresh read passes familyShared=false', async () => {
    const h = deps({ status: 'active', appleInAppOwnershipType: 'PURCHASED' }, 'PURCHASED');
    expect(await runAppleOwnershipReview(argv('grant'), ENV, h.deps)).toBe(0);
    expect(h.resolve.mock.calls[0]![0].familyShared).toBe(false);
  });

  it('grant whose fresh latest transaction is FAMILY_SHARED passes familyShared=true (repository refuses)', async () => {
    const h = deps({ status: 'active', appleInAppOwnershipType: 'FAMILY_SHARED' }, 'PURCHASED');
    expect(await runAppleOwnershipReview(argv('grant'), ENV, h.deps)).toBe(4);
    expect(h.resolve.mock.calls[0]![0].familyShared).toBe(true);
    expect(JSON.parse(h.lines.at(-1)!).refusal).toBe('family_shared');
  });

  it('deny passes familyShared=false without any Apple read', async () => {
    const h = deps({ status: 'active' });
    expect(await runAppleOwnershipReview(argv('deny'), ENV, h.deps)).toBe(0);
    expect(h.resolve.mock.calls[0]![0].familyShared).toBe(false);
  });
});

describe('D-188 CLI — default repository wiring', () => {
  it('reaches FirestoreEntitlementRepository.resolveAppleOwnershipReview (no review record → refused, 0 writes)', async () => {
    const h = deps({ status: 'active', appleInAppOwnershipType: 'PURCHASED' }, 'PURCHASED');
    const { repository: _unused, store, ...rest } = h.deps;
    // Fixture: the repository looks up related bindings with a query; give
    // the memory store an empty query slice (no binding exists).
    const emptyQuery = {
      where: () => emptyQuery,
      limit: () => emptyQuery,
      orderBy: () => emptyQuery,
      startAfter: () => emptyQuery,
      get: async () => ({ docs: [] }),
    };
    const queryStore = {
      collection: (name: string) => Object.assign(store.collection(name), emptyQuery),
      runTransaction: store.runTransaction.bind(store),
    };
    const withoutRepo = { ...rest, store: queryStore };
    expect(await runAppleOwnershipReview([...argv('grant'), '--apply'], ENV, withoutRepo)).toBe(4);
    const result = JSON.parse(h.lines.at(-1)!);
    expect(result.refusal).not.toBe('ownership_review_repository_not_wired');
    expect(result.refusal).toBe('no_review_record');
    expect(store.docs.size).toBe(0);
  });
});
