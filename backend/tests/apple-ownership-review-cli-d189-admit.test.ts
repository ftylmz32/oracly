/**
 * D-189 P1-DOS — `admit` command of the Apple ownership review CLI. Admit
 * never grants: after the same purchase-evidence flow as `resolve` grant
 * (Order ID lookup → original id / revoked / FAMILY_SHARED → fresh Apple
 * status active) the repository makes the requester the only reviewed one
 * and locks the review list. Also the boolean `reviewLocked` on `status`.
 * In-memory only (MemoryDocumentStore, injected fakes); no network, no
 * credentials, no Apple, no Firestore, no production. Not production evidence.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { runAppleOwnershipReview } from '../src/review/apple-ownership-review-cli.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';

const PO = 'po.owner@example.com';
const ORIG = '2000000912345678';
const UID = 'firebaseUidRequester123';
const ORDER = 'MK5TTTVWJH';
const PRODUCT = 'app.oracly.premium.monthly';
const NOW = 1_800_000_000_000;
const sha = (v: string) => createHash('sha256').update(v).digest('hex');

const admitArgs = (database: string, apply: boolean, extra: string[] = []) => {
  const base = [
    'admit',
    '--project=oracly-7f613',
    `--database=${database}`,
    `--orig=${ORIG}`,
    `--uid=${UID}`,
    `--order-id=${ORDER}`,
    '--reason=order_id_verified',
  ];
  const merged = base.map((a) => extra.find((e) => e.split('=')[0] === a.split('=')[0]) ?? a);
  return [...merged, ...(apply ? ['--apply'] : [])];
};

const env = (database: string, operators = PO) =>
  ({
    FIREBASE_PROJECT_ID: 'oracly-7f613',
    FIRESTORE_DATABASE_ID: database,
    ORACLY_OWNERSHIP_REVIEW_OPERATORS: operators,
  }) as NodeJS.ProcessEnv;

type Tx = { originalTransactionId: string; productId: string; revoked: boolean; inAppOwnershipType?: string };

function harness(principal = PO, kind: 'user' | 'service_account' = 'user') {
  const lines: string[] = [];
  const audits: Record<string, unknown>[] = [];
  const store = new MemoryDocumentStore();
  let transactions: Tx[] = [{ originalTransactionId: ORIG, productId: PRODUCT, revoked: false, inAppOwnershipType: 'PURCHASED' }];
  let fresh: Record<string, unknown> = { status: 'active', appleInAppOwnershipType: 'PURCHASED' };
  const lookUp = vi.fn(async () => ({ result: 'found' as const, transactions }));
  const read = vi.fn(async () => fresh as never);
  const admit = vi.fn(async (input: { dryRun: boolean }) => ({
    outcome: 'admitted' as const,
    writes: input.dryRun ? 0 : 1,
  }));
  const resolve = vi.fn(async () => ({ outcome: 'granted' as const, writes: 1 }));
  const reopen = vi.fn(async () => ({ outcome: 'reopened' as const, writes: 1 }));
  return {
    lines,
    audits,
    store,
    lookUp,
    read,
    admit,
    resolve,
    reopen,
    setTransactions: (t: Tx[]) => { transactions = t; },
    setFresh: (f: Record<string, unknown>) => { fresh = f; },
    last: () => JSON.parse(lines.at(-1)!) as Record<string, unknown>,
    deps: {
      store,
      now: () => NOW,
      out: (l: string) => lines.push(l),
      audit: (r: Record<string, unknown>) => audits.push(r),
      resolveOperatorPrincipal: async () => ({ principal, kind }),
      lookUpAppleOrder: lookUp,
      readAppleSubscription: read,
      repository: {
        resolveAppleOwnershipReview: resolve,
        reopenAppleOwnershipReview: reopen,
        admitAppleOwnershipRequester: admit,
      },
    },
  };
}

describe('D-189 admit — dry-run by default', () => {
  it('dry-run: evidence flow runs, repository gets dryRun=true, zero writes, no grant', async () => {
    const h = harness();
    expect(await runAppleOwnershipReview(admitArgs('oracly-play-qa', false), env('oracly-play-qa'), h.deps)).toBe(0);
    expect(h.lookUp).toHaveBeenCalledWith(ORDER);
    expect(h.read).toHaveBeenCalledWith(ORIG, PRODUCT);
    expect(h.admit).toHaveBeenCalledTimes(1);
    expect(h.admit.mock.calls[0]![0]).toEqual({
      originalTransactionId: ORIG,
      requesterIdentityKey: identityKeyFromSubject(UID),
      operatorPrincipalHash: sha(PO),
      reasonCode: 'order_id_verified',
      nowMs: NOW,
      dryRun: true,
      appleStatus: 'active',
      orderMatches: true,
      familyShared: false,
    });
    expect(h.last()).toMatchObject({ command: 'admit', mode: 'dry-run', outcome: 'admitted', writes: 0 });
    expect(h.store.docs.size).toBe(0);
    expect(h.resolve).not.toHaveBeenCalled();
    expect(h.reopen).not.toHaveBeenCalled();
  });
});

describe('D-189 admit — production apply stays locked', () => {
  it('production --apply refused before any Apple or repository call', async () => {
    for (const flag of ['true', '1', undefined]) {
      const h = harness();
      const e = { ...env('(default)'), ...(flag === undefined ? {} : { ORACLY_OWNERSHIP_REVIEW_APPLY_ENABLED: flag }) };
      expect(await runAppleOwnershipReview(admitArgs('(default)', true), e, h.deps)).toBe(3);
      expect(h.last().refusal).toBe('apply_disabled_pending_audit_verification');
      expect(h.lookUp).not.toHaveBeenCalled();
      expect(h.admit).not.toHaveBeenCalled();
      expect(h.store.docs.size).toBe(0);
    }
  });

  it('production dry-run allowed (dryRun=true)', async () => {
    const h = harness();
    expect(await runAppleOwnershipReview(admitArgs('(default)', false), env('(default)'), h.deps)).toBe(0);
    expect(h.admit.mock.calls[0]![0].dryRun).toBe(true);
  });
});

describe('D-189 admit — operator gates', () => {
  it('unauthorised operator / empty allowlist / service account → refused, nothing called', async () => {
    const cases: Array<[ReturnType<typeof harness>, NodeJS.ProcessEnv, string]> = [
      [harness('intruder@example.com'), env('oracly-play-qa'), 'operator_not_authorized'],
      [harness(), env('oracly-play-qa', ''), 'operator_allowlist_empty'],
      [
        harness('runner@oracly-7f613.iam.gserviceaccount.com', 'service_account'),
        env('oracly-play-qa', 'runner@oracly-7f613.iam.gserviceaccount.com'),
        'operator_kind_not_allowed',
      ],
    ];
    for (const [h, e, refusal] of cases) {
      expect(await runAppleOwnershipReview(admitArgs('oracly-play-qa', true), e, h.deps)).toBe(3);
      expect(h.last().refusal).toBe(refusal);
      expect(h.lookUp).not.toHaveBeenCalled();
      expect(h.admit).not.toHaveBeenCalled();
    }
  });

  it('invalid orig / uid / reason / order id → refused, repository not called', async () => {
    for (const [bad, refusal] of [
      ['--orig=abc', 'orig_invalid'],
      ['--uid=sub:zz', 'uid_invalid'],
      ['--reason=Free Text', 'reason_invalid'],
      ['--order-id=!!', 'order_id_invalid'],
    ] as const) {
      const h = harness();
      const code = await runAppleOwnershipReview(admitArgs('oracly-play-qa', true, [bad]), env('oracly-play-qa'), h.deps);
      expect(code === 2 || code === 4).toBe(true);
      expect(h.last().refusal).toBe(refusal);
      expect(h.admit).not.toHaveBeenCalled();
    }
  });
});

describe('D-189 admit — purchase evidence refusals never reach the repository', () => {
  it('order not found / mismatch / revoked / family shared / not active / Apple unavailable', async () => {
    const scenarios: Array<[string, (h: ReturnType<typeof harness>) => void]> = [
      ['order_not_found', (h) => h.lookUp.mockResolvedValueOnce({ result: 'not_found' } as never)],
      ['order_mismatch', (h) => h.setTransactions([{ originalTransactionId: '2000000999999999', productId: PRODUCT, revoked: false }])],
      ['order_revoked', (h) => h.setTransactions([{ originalTransactionId: ORIG, productId: PRODUCT, revoked: true }])],
      ['order_family_shared', (h) => h.setTransactions([{ originalTransactionId: ORIG, productId: PRODUCT, revoked: false, inAppOwnershipType: 'FAMILY_SHARED' }])],
      ['subscription_not_active', (h) => h.setFresh({ status: 'expired' })],
      ['apple_unavailable', (h) => h.setFresh({ status: 'error' })],
      ['apple_unavailable', (h) => h.lookUp.mockRejectedValueOnce(new Error('network'))],
    ];
    for (const [refusal, arrange] of scenarios) {
      const h = harness();
      arrange(h);
      expect(await runAppleOwnershipReview(admitArgs('oracly-play-qa', true), env('oracly-play-qa'), h.deps)).toBe(4);
      expect(h.last()).toMatchObject({ outcome: 'refused', refusal, userMessageKey: 'ownership_review_pending' });
      expect(h.admit).not.toHaveBeenCalled();
      expect(h.store.docs.size).toBe(0);
    }
  });

  it('fresh latest transaction FAMILY_SHARED is forwarded (familyShared=true) for the repository to refuse', async () => {
    const h = harness();
    h.setFresh({ status: 'active', appleInAppOwnershipType: 'FAMILY_SHARED' });
    h.admit.mockResolvedValueOnce({ outcome: 'refused', refusal: 'family_shared', writes: 0 } as never);
    expect(await runAppleOwnershipReview(admitArgs('oracly-play-qa', true), env('oracly-play-qa'), h.deps)).toBe(4);
    expect(h.admit.mock.calls[0]![0].familyShared).toBe(true);
    expect(h.last().refusal).toBe('family_shared');
  });
});

describe('D-189 admit — QA apply reaches the repository', () => {
  it('QA --apply → admitAppleOwnershipRequester(dryRun=false); audit hashed, no Order ID / raw values', async () => {
    const h = harness();
    expect(await runAppleOwnershipReview(admitArgs('oracly-play-qa', true), env('oracly-play-qa'), h.deps)).toBe(0);
    expect(h.admit).toHaveBeenCalledTimes(1);
    expect(h.admit.mock.calls[0]![0].dryRun).toBe(false);
    expect(h.last()).toMatchObject({ command: 'admit', mode: 'apply', outcome: 'admitted', writes: 1, target: 'qa' });
    expect(h.audits.at(-1)).toMatchObject({
      audit: 'apple_ownership_review',
      command: 'admit',
      dryRun: false,
      target: 'qa',
      origHash: sha(ORIG),
      requesterHash: sha(identityKeyFromSubject(UID)),
      operatorPrincipalHash: sha(PO),
      reasonCode: 'order_id_verified',
      outcome: 'admitted',
    });
    const text = JSON.stringify(h.audits) + h.lines.join('\n');
    for (const raw of [ORDER, ORIG, UID, PO, identityKeyFromSubject(UID)]) expect(text).not.toContain(raw);
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it('already_admitted is success; repository refusal / unknown text / missing method fail closed', async () => {
    const h = harness();
    h.admit.mockResolvedValueOnce({ outcome: 'already_admitted', writes: 0 } as never);
    expect(await runAppleOwnershipReview(admitArgs('oracly-play-qa', true), env('oracly-play-qa'), h.deps)).toBe(0);
    expect(h.last()).toMatchObject({ outcome: 'already_admitted', writes: 0 });

    h.admit.mockResolvedValueOnce({ outcome: 'refused', refusal: 'live_owner', writes: 0 } as never);
    expect(await runAppleOwnershipReview(admitArgs('oracly-play-qa', true), env('oracly-play-qa'), h.deps)).toBe(4);
    expect(h.last().refusal).toBe('live_owner');

    h.admit.mockResolvedValueOnce({ outcome: 'granted', writes: 1 } as never);
    expect(await runAppleOwnershipReview(admitArgs('oracly-play-qa', true), env('oracly-play-qa'), h.deps)).toBe(4);
    expect(h.last().refusal).toBe('repository_refused');

    const m = harness();
    const deps = { ...m.deps, repository: { resolveAppleOwnershipReview: m.resolve } };
    expect(await runAppleOwnershipReview(admitArgs('oracly-play-qa', true), env('oracly-play-qa'), deps)).toBe(4);
    expect(m.last().refusal).toBe('ownership_admit_not_wired');
  });
});

describe('D-189 status — reviewLocked boolean only', () => {
  const statusArgs = ['status', '--project=oracly-7f613', '--database=oracly-play-qa', `--orig-hash=${sha(ORIG)}`];

  it('lock in the future → true, raw time not printed', async () => {
    const h = harness();
    const until = NOW + 5 * 86_400_000;
    h.store.docs.set(`appleSubscriptionOwners/${sha(ORIG)}`, { identityKey: null, reviewLockedUntilMs: until });
    expect(await runAppleOwnershipReview(statusArgs, env('oracly-play-qa'), h.deps)).toBe(0);
    expect(h.last().reviewLocked).toBe(true);
    expect(h.lines.join('\n')).not.toContain(String(until));
  });

  it('lock expired or absent → false', async () => {
    const h = harness();
    h.store.docs.set(`appleSubscriptionOwners/${sha(ORIG)}`, { identityKey: null, reviewLockedUntilMs: NOW - 1 });
    expect(await runAppleOwnershipReview(statusArgs, env('oracly-play-qa'), h.deps)).toBe(0);
    expect(h.last().reviewLocked).toBe(false);
    const e = harness();
    expect(await runAppleOwnershipReview(statusArgs, env('oracly-play-qa'), e.deps)).toBe(0);
    expect(e.last().reviewLocked).toBe(false);
  });
});
