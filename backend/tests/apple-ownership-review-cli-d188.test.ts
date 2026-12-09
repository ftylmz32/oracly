/**
 * D-188 K5/K6 — operator CLI for Apple subscription ownership review.
 *
 * In-memory only: every dependency (operator principal, Apple order lookup,
 * fresh Apple read, ownership repository) is an injected fake and the store is
 * a MemoryDocumentStore. No network, no credentials, no Firestore client.
 * A real Apple Order ID lookup is NOT RUN here.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  runAppleOwnershipReview,
  type AppleOrderLookupResult,
  type OwnershipReviewDeps,
  type ResolveAppleOwnershipReviewInput,
  type ResolveAppleOwnershipReviewResult,
} from '../src/review/apple-ownership-review-cli.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import {
  APPLE_SUBSCRIPTION_OWNERS_COLLECTION,
  appleSubscriptionOwnerDocId,
  type FirestoreLike,
} from '../src/billing/entitlement-repository.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import type { BillingVerifyResult } from '../src/billing/types.js';

const PO = 'po.owner@example.com';
const OTHER = 'someone.else@example.com';
const ORIG = '2000000912345678';
const OTHER_ORIG = '2000000999999999';
const ORDER = 'MK5TTTVWJH';
const UID = 'firebaseUidRequester123';
const IDENTITY = identityKeyFromSubject(UID);
const PRODUCT = 'app.oracly.premium.monthly';
const sha = (v: string) => createHash('sha256').update(v).digest('hex');

const QA_ENV = {
  FIREBASE_PROJECT_ID: 'oracly-7f613',
  FIRESTORE_DATABASE_ID: 'oracly-play-qa',
  ORACLY_OWNERSHIP_REVIEW_OPERATORS: PO,
} as NodeJS.ProcessEnv;
const PROD_ENV = {
  FIREBASE_PROJECT_ID: 'oracly-7f613',
  FIRESTORE_DATABASE_ID: '(default)',
  ORACLY_OWNERSHIP_REVIEW_OPERATORS: PO,
} as NodeJS.ProcessEnv;
const QA_FLAGS = ['--project=oracly-7f613', '--database=oracly-play-qa'];
const PROD_FLAGS = ['--project=oracly-7f613', '--database=(default)'];

/** Store wrapper that counts every transactional write. */
function countingStore(inner = new MemoryDocumentStore()) {
  let writes = 0;
  const store: FirestoreLike = {
    collection: (name: string) => inner.collection(name),
    runTransaction: (fn) =>
      inner.runTransaction((tx) =>
        fn({
          get: tx.get,
          set: (ref, data) => {
            writes += 1;
            tx.set(ref, data);
          },
          update: (ref, data) => {
            writes += 1;
            tx.update(ref, data);
          },
          delete: (ref) => {
            writes += 1;
            tx.delete(ref);
          },
        }),
      ),
  } as FirestoreLike;
  return { store, inner, writes: () => writes };
}

type Harness = {
  deps: OwnershipReviewDeps;
  lines: string[];
  audits: Record<string, unknown>[];
  writes: () => number;
  inner: MemoryDocumentStore;
  lookUp: ReturnType<typeof vi.fn>;
  read: ReturnType<typeof vi.fn>;
  resolve: ReturnType<typeof vi.fn>;
  principal: ReturnType<typeof vi.fn>;
};

function harness(over: {
  principal?: string | null;
  kind?: 'user' | 'service_account';
  order?: AppleOrderLookupResult;
  fresh?: BillingVerifyResult;
  repo?: (input: ResolveAppleOwnershipReviewInput) => ResolveAppleOwnershipReviewResult;
} = {}): Harness {
  const { store, inner, writes } = countingStore();
  const lines: string[] = [];
  const audits: Record<string, unknown>[] = [];
  const principal = vi.fn(async () => {
    if (over.principal === null) throw new Error('no adc');
    return { principal: over.principal ?? PO, kind: over.kind ?? 'user' };
  });
  const lookUp = vi.fn(async (): Promise<AppleOrderLookupResult> =>
    over.order ?? {
      result: 'found',
      transactions: [{ originalTransactionId: ORIG, productId: PRODUCT, revoked: false }],
    });
  const read = vi.fn(async (): Promise<BillingVerifyResult> => over.fresh ?? { status: 'active' });
  // Fake repository: a non-dry-run decision writes one review document
  // through the counted store; dry-run writes nothing.
  const resolve = vi.fn(async (input: ResolveAppleOwnershipReviewInput): Promise<ResolveAppleOwnershipReviewResult> => {
    const result = over.repo?.(input) ?? {
      outcome: input.decision === 'grant' ? 'granted' : 'denied',
      writes: input.dryRun ? 0 : 1,
    };
    if (!input.dryRun && (result.outcome === 'granted' || result.outcome === 'denied')) {
      await store.runTransaction(async (tx) => {
        tx.set(store.collection(APPLE_SUBSCRIPTION_OWNERS_COLLECTION).doc(appleSubscriptionOwnerDocId(input.originalTransactionId)), {
          reviewState: result.outcome,
        });
      });
    }
    return result;
  });
  return {
    deps: {
      store,
      now: () => 1_800_000_000_000,
      out: (l) => lines.push(l),
      audit: (r) => audits.push(r),
      resolveOperatorPrincipal: principal,
      lookUpAppleOrder: lookUp,
      readAppleSubscription: read,
      repository: { resolveAppleOwnershipReview: resolve },
    },
    lines,
    audits,
    writes,
    inner,
    lookUp,
    read,
    resolve,
    principal,
  };
}

const grantArgs = (extra: string[] = []) => [
  'resolve',
  ...QA_FLAGS,
  `--orig=${ORIG}`,
  `--uid=${UID}`,
  `--order-id=${ORDER}`,
  '--decision=grant',
  '--reason=order_id_verified',
  ...extra,
];

function last(h: Harness): Record<string, unknown> {
  return JSON.parse(h.lines[h.lines.length - 1]!) as Record<string, unknown>;
}

function assertNoRawValues(h: Harness) {
  const blob = [...h.lines, ...h.audits.map((a) => JSON.stringify(a))].join('\n');
  for (const raw of [ORIG, OTHER_ORIG, ORDER, UID, IDENTITY, PO, OTHER, 'po.owner', 'someone.else']) {
    expect(blob).not.toContain(raw);
  }
}

describe('D-188 apple ownership review CLI — operator identity (K1)', () => {
  it('refuses an operator whose resolved principal is not on the allowlist', async () => {
    const h = harness({ principal: OTHER });
    const code = await runAppleOwnershipReview(grantArgs(['--apply']), QA_ENV, h.deps);
    expect(code).toBe(3);
    expect(last(h).refusal).toBe('operator_not_authorized');
    expect(h.lookUp).not.toHaveBeenCalled();
    expect(h.resolve).not.toHaveBeenCalled();
    expect(h.writes()).toBe(0);
    expect(h.audits[0]!.operatorPrincipalHash).toBe(sha(OTHER));
    assertNoRawValues(h);
  });

  it('never authorizes from --actor free text (spoofed operator identity)', async () => {
    const h = harness({ principal: OTHER });
    const code = await runAppleOwnershipReview(grantArgs(['--apply', `--actor=${PO}`]), QA_ENV, h.deps);
    expect(code).toBe(3);
    expect(last(h).refusal).toBe('operator_not_authorized');
    expect(h.resolve).not.toHaveBeenCalled();
    assertNoRawValues(h);
  });

  it('refuses everyone when the allowlist is empty (fail-closed)', async () => {
    const h = harness();
    const env = { ...QA_ENV, ORACLY_OWNERSHIP_REVIEW_OPERATORS: ' , ' };
    expect(await runAppleOwnershipReview(grantArgs(), env, h.deps)).toBe(3);
    expect(last(h).refusal).toBe('operator_allowlist_empty');
    const h2 = harness();
    const env2 = { ...QA_ENV };
    delete env2.ORACLY_OWNERSHIP_REVIEW_OPERATORS;
    expect(await runAppleOwnershipReview(grantArgs(), env2, h2.deps)).toBe(3);
    expect(last(h2).refusal).toBe('operator_allowlist_empty');
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it('refuses when the principal cannot be resolved', async () => {
    const h = harness({ principal: null });
    expect(await runAppleOwnershipReview(grantArgs(), QA_ENV, h.deps)).toBe(3);
    expect(last(h).refusal).toBe('operator_identity_unavailable');
    expect(h.lookUp).not.toHaveBeenCalled();
  });

  it('refuses a service-account principal even if listed (K1: PO user only)', async () => {
    const sa = 'ops@oracly-7f613.iam.gserviceaccount.com';
    const h = harness({ principal: sa, kind: 'service_account' });
    const env = { ...QA_ENV, ORACLY_OWNERSHIP_REVIEW_OPERATORS: `${PO},${sa}` };
    expect(await runAppleOwnershipReview(grantArgs(), env, h.deps)).toBe(3);
    expect(last(h).refusal).toBe('operator_kind_not_allowed');
  });

  it('matches the allowlist case-insensitively on the resolved principal only', async () => {
    const h = harness({ principal: 'PO.Owner@Example.com' });
    expect(await runAppleOwnershipReview(grantArgs(), QA_ENV, h.deps)).toBe(0);
    expect(h.audits[0]!.operatorPrincipalHash).toBe(sha(PO));
  });
});

describe('D-188 — target verification', () => {
  it('refuses flags that do not match the environment', async () => {
    const h = harness();
    const argv = grantArgs().map((a) => (a === '--database=oracly-play-qa' ? '--database=(default)' : a));
    expect(await runAppleOwnershipReview(argv, QA_ENV, h.deps)).toBe(2);
    expect(last(h).refusal).toBe('target_flag_env_mismatch');
    expect(h.principal).not.toHaveBeenCalled();
  });

  it('refuses a wrong project and an unapproved database', async () => {
    const h = harness();
    const env = { ...QA_ENV, FIREBASE_PROJECT_ID: 'other-project-1' };
    const argv = grantArgs().map((a) => (a.startsWith('--project=') ? '--project=other-project-1' : a));
    expect(await runAppleOwnershipReview(argv, env, h.deps)).toBe(2);
    expect(last(h).refusal).toBe('target_project_unapproved');

    const h2 = harness();
    const env2 = { ...QA_ENV, FIRESTORE_DATABASE_ID: 'scratch-db' };
    const argv2 = grantArgs().map((a) => (a.startsWith('--database=') ? '--database=scratch-db' : a));
    expect(await runAppleOwnershipReview(argv2, env2, h2.deps)).toBe(2);
    expect(last(h2).refusal).toBe('target_database_unapproved');
  });

  it('requires explicit project and database (no default database)', async () => {
    const h = harness();
    const argv = grantArgs().filter((a) => !a.startsWith('--database='));
    expect(await runAppleOwnershipReview(argv, QA_ENV, h.deps)).toBe(2);
    expect(last(h).refusal).toBe('target_not_explicit');
    const h2 = harness();
    const env = { ...QA_ENV };
    delete env.FIRESTORE_DATABASE_ID;
    expect(await runAppleOwnershipReview(grantArgs(), env, h2.deps)).toBe(2);
    expect(last(h2).refusal).toBe('target_not_explicit');
  });

  it('refuses an emulator host pointed at the live project', async () => {
    const h = harness();
    const env = { ...QA_ENV, FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' };
    expect(await runAppleOwnershipReview(grantArgs(), env, h.deps)).toBe(2);
    expect(last(h).refusal).toBe('target_emulator_host_with_live_project');
  });

  it('accepts the demo emulator target only with a loopback emulator host', async () => {
    const env = {
      FIREBASE_PROJECT_ID: 'demo-oracly',
      FIRESTORE_DATABASE_ID: 'oracly-test',
      FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
      ORACLY_OWNERSHIP_REVIEW_OPERATORS: PO,
    } as NodeJS.ProcessEnv;
    const argv = grantArgs().map((a) =>
      a.startsWith('--project=') ? '--project=demo-oracly' : a.startsWith('--database=') ? '--database=oracly-test' : a,
    );
    const h = harness();
    expect(await runAppleOwnershipReview([...argv, '--apply'], env, h.deps)).toBe(0);
    expect(last(h).target).toBe('emulator');
    const h2 = harness();
    const noHost = { ...env };
    delete noHost.FIRESTORE_EMULATOR_HOST;
    expect(await runAppleOwnershipReview(argv, noHost, h2.deps)).toBe(2);
    expect(String(last(h2).refusal)).toMatch(/^target_/);
  });
});

describe('D-188 — production apply gate', () => {
  it('refuses --apply on production while the apply flag is off', async () => {
    const h = harness();
    const argv = grantArgs(['--apply']).map((a) => (a === '--database=oracly-play-qa' ? '--database=(default)' : a));
    expect(await runAppleOwnershipReview(argv, PROD_ENV, h.deps)).toBe(3);
    expect(last(h).refusal).toBe('apply_disabled_pending_audit_verification');
    expect(h.lookUp).not.toHaveBeenCalled();
    expect(h.resolve).not.toHaveBeenCalled();
    expect(h.writes()).toBe(0);
    for (const v of ['1', 'yes', 'TRUE', ' true']) {
      const hv = harness();
      expect(await runAppleOwnershipReview(argv, { ...PROD_ENV, ORACLY_OWNERSHIP_REVIEW_APPLY_ENABLED: v }, hv.deps)).toBe(3);
    }
  });

  it('allows a production dry-run without the flag; apply stays refused even with the env flag (code lock)', async () => {
    const dry = harness();
    const dryArgv = ['resolve', ...PROD_FLAGS, ...grantArgs().slice(3)];
    expect(await runAppleOwnershipReview(dryArgv, PROD_ENV, dry.deps)).toBe(0);
    expect(dry.resolve.mock.calls[0]![0].dryRun).toBe(true);
    expect(dry.writes()).toBe(0);

    // D-188 fix round (Auditor P1-1 / Security P1-K1): the env flag no longer
    // opens production apply; only a PO-approved code change can.
    const on = harness();
    const env = { ...PROD_ENV, ORACLY_OWNERSHIP_REVIEW_APPLY_ENABLED: 'true' };
    expect(await runAppleOwnershipReview([...dryArgv, '--apply'], env, on.deps)).toBe(3);
    expect(last(on).refusal).toBe('apply_disabled_pending_audit_verification');
    expect(on.resolve).not.toHaveBeenCalled();
    expect(on.writes()).toBe(0);
  });
});

describe('D-188 — purchase evidence (K2) and fresh Apple status', () => {
  it('refuses a malformed Order ID before any Apple call', async () => {
    for (const bad of ['', 'x', 'MK5 TTT', '../../etc', 'A'.repeat(40)]) {
      const h = harness();
      const argv = grantArgs().map((a) => (a.startsWith('--order-id=') ? `--order-id=${bad}` : a));
      expect(await runAppleOwnershipReview(argv, QA_ENV, h.deps)).toBe(4);
      expect(last(h).refusal).toBe('order_id_invalid');
      expect(h.lookUp).not.toHaveBeenCalled();
    }
  });

  it('refuses an Order ID Apple does not know or rejects', async () => {
    const h = harness({ order: { result: 'not_found' } });
    expect(await runAppleOwnershipReview(grantArgs(), QA_ENV, h.deps)).toBe(4);
    expect(last(h).refusal).toBe('order_not_found');
    const h2 = harness({ order: { result: 'invalid' } });
    expect(await runAppleOwnershipReview(grantArgs(), QA_ENV, h2.deps)).toBe(4);
    expect(last(h2).refusal).toBe('order_id_invalid');
    const h3 = harness({ order: { result: 'unavailable' } });
    expect(await runAppleOwnershipReview(grantArgs(), QA_ENV, h3.deps)).toBe(4);
    expect(last(h3).refusal).toBe('apple_unavailable');
    for (const x of [h, h2, h3]) expect(x.resolve).not.toHaveBeenCalled();
  });

  it('refuses a real order that belongs to another subscription (wrong account / orig)', async () => {
    const h = harness({
      order: { result: 'found', transactions: [{ originalTransactionId: OTHER_ORIG, productId: PRODUCT, revoked: false }] },
    });
    expect(await runAppleOwnershipReview(grantArgs(), QA_ENV, h.deps)).toBe(4);
    expect(last(h).refusal).toBe('order_mismatch');
    expect(h.read).not.toHaveBeenCalled();
    expect(h.resolve).not.toHaveBeenCalled();
    assertNoRawValues(h);
  });

  it('refuses a revoked order transaction and a family-shared one', async () => {
    const h = harness({
      order: { result: 'found', transactions: [{ originalTransactionId: ORIG, productId: PRODUCT, revoked: true }] },
    });
    expect(await runAppleOwnershipReview(grantArgs(), QA_ENV, h.deps)).toBe(4);
    expect(last(h).refusal).toBe('order_revoked');
    const h2 = harness({
      order: {
        result: 'found',
        transactions: [{ originalTransactionId: ORIG, productId: PRODUCT, revoked: false, inAppOwnershipType: 'FAMILY_SHARED' }],
      },
    });
    expect(await runAppleOwnershipReview(grantArgs(), QA_ENV, h2.deps)).toBe(4);
    expect(last(h2).refusal).toBe('order_family_shared');
    expect(h.resolve).not.toHaveBeenCalled();
    expect(h2.resolve).not.toHaveBeenCalled();
  });

  it('refuses when the fresh Apple read is refunded / revoked / not active', async () => {
    for (const fresh of [
      { status: 'expired', reason: 'refunded' },
      { status: 'inactive', reason: 'revoked' },
      { status: 'expired' },
    ] as BillingVerifyResult[]) {
      const h = harness({ fresh });
      expect(await runAppleOwnershipReview(grantArgs(['--apply']), QA_ENV, h.deps)).toBe(4);
      expect(last(h).refusal).toBe('subscription_not_active');
      expect(h.read).toHaveBeenCalledWith(ORIG, PRODUCT);
      expect(h.resolve).not.toHaveBeenCalled();
      expect(h.writes()).toBe(0);
    }
    const u = harness({ fresh: { status: 'error', reason: 'provider_unavailable' } });
    expect(await runAppleOwnershipReview(grantArgs(['--apply']), QA_ENV, u.deps)).toBe(4);
    expect(last(u).refusal).toBe('apple_unavailable');
  });
});

describe('D-188 — decision application', () => {
  it('dry-run is the default and performs zero writes', async () => {
    const h = harness();
    expect(await runAppleOwnershipReview(grantArgs(), QA_ENV, h.deps)).toBe(0);
    expect(h.resolve).toHaveBeenCalledTimes(1);
    const input = h.resolve.mock.calls[0]![0] as ResolveAppleOwnershipReviewInput;
    expect(input).toMatchObject({
      originalTransactionId: ORIG,
      requesterIdentityKey: IDENTITY,
      decision: 'grant',
      operatorPrincipalHash: sha(PO),
      reasonCode: 'order_id_verified',
      nowMs: 1_800_000_000_000,
      dryRun: true,
      appleStatus: 'active',
      orderMatches: true,
    });
    expect(h.writes()).toBe(0);
    expect(h.inner.docs.size).toBe(0);
    expect(last(h).mode).toBe('dry-run');
    expect(h.audits[0]).toMatchObject({ dryRun: true, decision: 'grant', outcome: 'granted' });
    assertNoRawValues(h);
  });

  it('applies a grant (e.g. legitimate recovery after account deletion) with --apply on QA', async () => {
    const h = harness();
    expect(await runAppleOwnershipReview(grantArgs(['--apply']), QA_ENV, h.deps)).toBe(0);
    expect(h.resolve.mock.calls[0]![0].dryRun).toBe(false);
    expect(h.writes()).toBe(1);
    expect(last(h)).toMatchObject({ mode: 'apply', outcome: 'granted', userMessageKey: 'ownership_review_granted' });
    assertNoRawValues(h);
  });

  it('a deny decision needs no Apple call', async () => {
    const h = harness();
    const argv = grantArgs(['--apply'])
      .filter((a) => !a.startsWith('--order-id='))
      .map((a) => (a === '--decision=grant' ? '--decision=deny' : a === '--reason=order_id_verified' ? '--reason=insufficient_evidence' : a));
    expect(await runAppleOwnershipReview(argv, QA_ENV, h.deps)).toBe(0);
    expect(h.lookUp).not.toHaveBeenCalled();
    expect(h.read).not.toHaveBeenCalled();
    expect(h.resolve.mock.calls[0]![0]).toMatchObject({ decision: 'deny', appleStatus: 'other', orderMatches: false });
    expect(last(h)).toMatchObject({ outcome: 'denied', userMessageKey: 'ownership_review_denied' });
  });

  it('a grant without an Order ID is refused', async () => {
    const h = harness();
    const argv = grantArgs().filter((a) => !a.startsWith('--order-id='));
    expect(await runAppleOwnershipReview(argv, QA_ENV, h.deps)).toBe(4);
    expect(last(h).refusal).toBe('order_id_invalid');
  });

  it('a repeated decision is idempotent (already_resolved, no extra write)', async () => {
    let calls = 0;
    const h = harness({
      repo: (input) => {
        calls += 1;
        return calls === 1 ? { outcome: 'granted', writes: input.dryRun ? 0 : 1 } : { outcome: 'already_resolved', writes: 0 };
      },
    });
    expect(await runAppleOwnershipReview(grantArgs(['--apply']), QA_ENV, h.deps)).toBe(0);
    expect(await runAppleOwnershipReview(grantArgs(['--apply']), QA_ENV, h.deps)).toBe(0);
    expect(h.writes()).toBe(1);
    expect(last(h).outcome).toBe('already_resolved');
    expect(h.resolve.mock.calls[0]![0]).toEqual(h.resolve.mock.calls[1]![0]);
  });

  it('forwards a repository refusal (another live owner, barrier) as needs_review', async () => {
    const h = harness({ repo: () => ({ outcome: 'refused', refusal: 'live_other_owner', writes: 0 }) });
    expect(await runAppleOwnershipReview(grantArgs(['--apply']), QA_ENV, h.deps)).toBe(4);
    expect(last(h)).toMatchObject({ outcome: 'refused', refusal: 'live_other_owner', userMessageKey: 'ownership_review_pending' });
    expect(h.writes()).toBe(0);
    const bad = harness({ repo: () => ({ outcome: 'refused', refusal: `leak ${ORIG}`, writes: 0 }) });
    expect(await runAppleOwnershipReview(grantArgs(), QA_ENV, bad.deps)).toBe(4);
    expect(last(bad).refusal).toBe('repository_refused');
    assertNoRawValues(bad);
  });

  it('refuses free-text reasons, bad orig and non-subject uid', async () => {
    const cases: Array<[string, string, string]> = [
      ['--reason=order_id_verified', '--reason=Customer emailed me', 'reason_invalid'],
      [`--orig=${ORIG}`, '--orig=abc', 'orig_invalid'],
      [`--uid=${UID}`, '--uid=tok:abcdef', 'uid_invalid'],
      ['--decision=grant', '--decision=transfer', 'decision_invalid'],
    ];
    for (const [from, to, refusal] of cases) {
      const h = harness();
      const argv = grantArgs().map((a) => (a === from ? to : a));
      expect(await runAppleOwnershipReview(argv, QA_ENV, h.deps)).toBe(2);
      expect(last(h).refusal).toBe(refusal);
      expect(h.resolve).not.toHaveBeenCalled();
    }
  });

  it('accepts an existing sub: identity key as the requester', async () => {
    const h = harness();
    const argv = grantArgs().map((a) => (a === `--uid=${UID}` ? `--uid=${IDENTITY}` : a));
    expect(await runAppleOwnershipReview(argv, QA_ENV, h.deps)).toBe(0);
    expect(h.resolve.mock.calls[0]![0].requesterIdentityKey).toBe(IDENTITY);
  });

  it('audits every attempt with hashes only', async () => {
    const h = harness();
    await runAppleOwnershipReview(grantArgs(), QA_ENV, h.deps);
    expect(h.audits).toHaveLength(1);
    const a = h.audits[0]!;
    expect(a).toMatchObject({
      audit: 'apple_ownership_review',
      command: 'resolve',
      decision: 'grant',
      reasonCode: 'order_id_verified',
      operatorPrincipalHash: sha(PO),
      origHash: appleSubscriptionOwnerDocId(ORIG),
      requesterHash: sha(IDENTITY),
      dryRun: true,
      target: 'qa',
    });
    assertNoRawValues(h);
  });
});

describe('D-188 — status', () => {
  it('reports review state by orig hash without raw identities', async () => {
    const h = harness();
    const hash = appleSubscriptionOwnerDocId(ORIG);
    h.inner.docs.set(`${APPLE_SUBSCRIPTION_OWNERS_COLLECTION}/${hash}`, {
      identityKey: 'sub:someoneelse000000000000',
      proof: 'token',
      productId: PRODUCT,
      reviewState: 'needs_review',
      reviewReason: 'recreated_account',
      reviewRequesterHashes: [sha(IDENTITY)],
      reviewCount: 2,
      lastReviewAtMs: 5,
    });
    expect(await runAppleOwnershipReview(['status', ...QA_FLAGS, `--orig-hash=${hash}`], QA_ENV, h.deps)).toBe(0);
    expect(last(h)).toMatchObject({
      record: true,
      ownerPresent: true,
      proof: 'token',
      reviewState: 'needs_review',
      reviewReason: 'recreated_account',
      reviewCount: 2,
      requesterCount: 1,
    });
    expect(h.lines.join('\n')).not.toContain('sub:');
    expect(h.writes()).toBe(0);
  });

  it('refuses a malformed orig hash and an unauthorized operator', async () => {
    const h = harness();
    expect(await runAppleOwnershipReview(['status', ...QA_FLAGS, `--orig-hash=${ORIG}`], QA_ENV, h.deps)).toBe(2);
    expect(last(h).refusal).toBe('orig_hash_invalid');
    const h2 = harness({ principal: OTHER });
    const hash = appleSubscriptionOwnerDocId(ORIG);
    expect(await runAppleOwnershipReview(['status', ...QA_FLAGS, `--orig-hash=${hash}`], QA_ENV, h2.deps)).toBe(3);
  });

  it('prints usage for unknown commands', async () => {
    const h = harness();
    expect(await runAppleOwnershipReview(['transfer', ...QA_FLAGS], QA_ENV, h.deps)).toBe(2);
    expect(h.lines[0]).toMatch(/^usage:/);
  });
});
