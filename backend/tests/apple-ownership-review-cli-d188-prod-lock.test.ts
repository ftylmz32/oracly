/**
 * D-188 fix round (Auditor P1-1 / Security P1-K1) — production apply cannot be
 * opened from the runner's own environment: no value of
 * ORACLY_OWNERSHIP_REVIEW_APPLY_ENABLED enables `--apply` on production.
 * In-memory only (MemoryDocumentStore, injected fakes); no network or credentials.
 */
import { describe, expect, it, vi } from 'vitest';
import { runAppleOwnershipReview } from '../src/review/apple-ownership-review-cli.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';

const PO = 'po.owner@example.com';
const ORIG = '2000000912345678';
const PRODUCT = 'app.oracly.premium.monthly';
const resolveArgs = (database: string, apply: boolean) => [
  'resolve',
  '--project=oracly-7f613',
  `--database=${database}`,
  `--orig=${ORIG}`,
  '--uid=firebaseUidRequester123',
  '--order-id=MK5TTTVWJH',
  '--decision=grant',
  '--reason=order_id_verified',
  ...(apply ? ['--apply'] : []),
];

function harness() {
  const lines: string[] = [];
  const store = new MemoryDocumentStore();
  const lookUp = vi.fn(async () => ({
    result: 'found' as const,
    transactions: [{ originalTransactionId: ORIG, productId: PRODUCT, revoked: false }],
  }));
  const resolve = vi.fn(async (input: { dryRun: boolean }) => ({ outcome: 'granted' as const, writes: input.dryRun ? 0 : 1 }));
  return {
    lines,
    store,
    lookUp,
    resolve,
    deps: {
      store,
      now: () => 1_800_000_000_000,
      out: (l: string) => lines.push(l),
      audit: () => undefined,
      resolveOperatorPrincipal: async () => ({ principal: PO, kind: 'user' as const }),
      lookUpAppleOrder: lookUp,
      readAppleSubscription: async () => ({ status: 'active' as const }),
      repository: { resolveAppleOwnershipReview: resolve },
    },
  };
}

describe('D-188 — production apply is locked in code', () => {
  it('refuses production --apply even when the apply env flag is exactly "true"', async () => {
    for (const flag of ['true', 'TRUE', '1', 'yes', undefined]) {
      const h = harness();
      const env = {
        FIREBASE_PROJECT_ID: 'oracly-7f613',
        FIRESTORE_DATABASE_ID: '(default)',
        ORACLY_OWNERSHIP_REVIEW_OPERATORS: PO,
        ...(flag === undefined ? {} : { ORACLY_OWNERSHIP_REVIEW_APPLY_ENABLED: flag }),
      } as NodeJS.ProcessEnv;
      expect(await runAppleOwnershipReview(resolveArgs('(default)', true), env, h.deps)).toBe(3);
      expect(JSON.parse(h.lines.at(-1)!).refusal).toBe('apply_disabled_pending_audit_verification');
      expect(h.lookUp).not.toHaveBeenCalled();
      expect(h.resolve).not.toHaveBeenCalled();
      expect(h.store.docs.size).toBe(0);
    }
  });

  it('still allows a production dry-run, and QA apply without any flag', async () => {
    const prodEnv = {
      FIREBASE_PROJECT_ID: 'oracly-7f613',
      FIRESTORE_DATABASE_ID: '(default)',
      ORACLY_OWNERSHIP_REVIEW_OPERATORS: PO,
      ORACLY_OWNERSHIP_REVIEW_APPLY_ENABLED: 'true',
    } as NodeJS.ProcessEnv;
    const dry = harness();
    expect(await runAppleOwnershipReview(resolveArgs('(default)', false), prodEnv, dry.deps)).toBe(0);
    expect(dry.resolve.mock.calls[0]![0].dryRun).toBe(true);

    const qa = harness();
    const qaEnv = {
      FIREBASE_PROJECT_ID: 'oracly-7f613',
      FIRESTORE_DATABASE_ID: 'oracly-play-qa',
      ORACLY_OWNERSHIP_REVIEW_OPERATORS: PO,
    } as NodeJS.ProcessEnv;
    expect(await runAppleOwnershipReview(resolveArgs('oracly-play-qa', true), qaEnv, qa.deps)).toBe(0);
    expect(qa.resolve.mock.calls[0]![0].dryRun).toBe(false);
  });
});
