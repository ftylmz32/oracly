/**
 * D-189 — `reopen` command of the Apple ownership review CLI (controlled
 * appeal) and the count-only `status` additions.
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
const sha = (v: string) => createHash('sha256').update(v).digest('hex');

const reopenArgs = (database: string, apply: boolean, extra: string[] = []) => [
  'reopen',
  '--project=oracly-7f613',
  `--database=${database}`,
  `--orig=${ORIG}`,
  `--uid=${UID}`,
  '--reason=new_purchase_evidence',
  ...extra,
  ...(apply ? ['--apply'] : []),
];

const env = (database: string, operators = PO) =>
  ({
    FIREBASE_PROJECT_ID: 'oracly-7f613',
    FIRESTORE_DATABASE_ID: database,
    ORACLY_OWNERSHIP_REVIEW_OPERATORS: operators,
  }) as NodeJS.ProcessEnv;

function harness(principal = PO, kind: 'user' | 'service_account' = 'user') {
  const lines: string[] = [];
  const audits: Record<string, unknown>[] = [];
  const store = new MemoryDocumentStore();
  const reopen = vi.fn(async (input: { dryRun: boolean }) => ({
    outcome: 'reopened' as const,
    writes: input.dryRun ? 0 : 1,
  }));
  const resolve = vi.fn(async () => ({ outcome: 'granted' as const, writes: 1 }));
  const lookUp = vi.fn(async () => ({ result: 'not_found' as const }));
  const read = vi.fn(async () => ({ status: 'active' as const }));
  return {
    lines,
    audits,
    store,
    reopen,
    resolve,
    lookUp,
    read,
    last: () => JSON.parse(lines.at(-1)!) as Record<string, unknown>,
    deps: {
      store,
      now: () => 1_800_000_000_000,
      out: (l: string) => lines.push(l),
      audit: (r: Record<string, unknown>) => audits.push(r),
      resolveOperatorPrincipal: async () => ({ principal, kind }),
      lookUpAppleOrder: lookUp,
      readAppleSubscription: read,
      repository: { resolveAppleOwnershipReview: resolve, reopenAppleOwnershipReview: reopen },
    },
  };
}

describe('D-189 reopen — dry-run by default, zero writes', () => {
  it('dry-run forwards dryRun=true, writes nothing, calls no Apple and no resolve', async () => {
    const h = harness();
    expect(await runAppleOwnershipReview(reopenArgs('oracly-play-qa', false), env('oracly-play-qa'), h.deps)).toBe(0);
    expect(h.reopen).toHaveBeenCalledTimes(1);
    expect(h.reopen.mock.calls[0]![0]).toMatchObject({
      originalTransactionId: ORIG,
      requesterIdentityKey: identityKeyFromSubject(UID),
      operatorPrincipalHash: sha(PO),
      reasonCode: 'new_purchase_evidence',
      dryRun: true,
    });
    expect(h.last()).toMatchObject({ command: 'reopen', mode: 'dry-run', outcome: 'reopened', writes: 0 });
    expect(h.store.docs.size).toBe(0);
    expect(h.lookUp).not.toHaveBeenCalled();
    expect(h.read).not.toHaveBeenCalled();
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it('production dry-run is allowed and still dryRun=true', async () => {
    const h = harness();
    expect(await runAppleOwnershipReview(reopenArgs('(default)', false), env('(default)'), h.deps)).toBe(0);
    expect(h.reopen.mock.calls[0]![0].dryRun).toBe(true);
    expect(h.store.docs.size).toBe(0);
  });
});

describe('D-189 reopen — production apply stays locked', () => {
  it('production --apply refused before any repository call, for any apply env flag', async () => {
    for (const flag of ['true', '1', undefined]) {
      const h = harness();
      const e = { ...env('(default)'), ...(flag === undefined ? {} : { ORACLY_OWNERSHIP_REVIEW_APPLY_ENABLED: flag }) };
      expect(await runAppleOwnershipReview(reopenArgs('(default)', true), e, h.deps)).toBe(3);
      expect(h.last().refusal).toBe('apply_disabled_pending_audit_verification');
      expect(h.reopen).not.toHaveBeenCalled();
      expect(h.store.docs.size).toBe(0);
    }
  });
});

describe('D-189 reopen — operator gates', () => {
  it('operator not in the allowlist → refused (exit 3), no repository call', async () => {
    const h = harness('intruder@example.com');
    expect(await runAppleOwnershipReview(reopenArgs('oracly-play-qa', true), env('oracly-play-qa'), h.deps)).toBe(3);
    expect(h.last().refusal).toBe('operator_not_authorized');
    expect(h.reopen).not.toHaveBeenCalled();
  });

  it('empty allowlist → refused', async () => {
    const h = harness();
    expect(await runAppleOwnershipReview(reopenArgs('oracly-play-qa', true), env('oracly-play-qa', ''), h.deps)).toBe(3);
    expect(h.last().refusal).toBe('operator_allowlist_empty');
    expect(h.reopen).not.toHaveBeenCalled();
  });

  it('service-account principal → refused even if listed', async () => {
    const sa = 'runner@oracly-7f613.iam.gserviceaccount.com';
    const h = harness(sa, 'service_account');
    expect(await runAppleOwnershipReview(reopenArgs('oracly-play-qa', true), env('oracly-play-qa', sa), h.deps)).toBe(3);
    expect(h.last().refusal).toBe('operator_kind_not_allowed');
    expect(h.reopen).not.toHaveBeenCalled();
  });

  it('target missing / mismatched → refused (exit 2)', async () => {
    const h = harness();
    expect(await runAppleOwnershipReview(reopenArgs('oracly-play-qa', true), env('(default)'), h.deps)).toBe(2);
    expect(h.last().refusal).toBe('target_flag_env_mismatch');
    expect(h.reopen).not.toHaveBeenCalled();
  });

  it('invalid orig / uid / free-text reason → refused, no repository call', async () => {
    for (const [bad, refusal] of [
      [['--orig=abc'], 'orig_invalid'],
      [['--uid=sub:zz'], 'uid_invalid'],
      [['--reason=Free Text'], 'reason_invalid'],
    ] as const) {
      const h = harness();
      const args = reopenArgs('oracly-play-qa', true).map((a) => {
        const replacement = bad.find((b) => b.split('=')[0] === a.split('=')[0]);
        return replacement ?? a;
      });
      expect(await runAppleOwnershipReview(args, env('oracly-play-qa'), h.deps)).toBe(2);
      expect(h.last().refusal).toBe(refusal);
      expect(h.reopen).not.toHaveBeenCalled();
    }
  });
});

describe('D-189 reopen — QA apply reaches the repository', () => {
  it('QA --apply → reopenAppleOwnershipReview(dryRun=false); audit line hashed only', async () => {
    const h = harness();
    expect(await runAppleOwnershipReview(reopenArgs('oracly-play-qa', true), env('oracly-play-qa'), h.deps)).toBe(0);
    expect(h.reopen).toHaveBeenCalledTimes(1);
    expect(h.reopen.mock.calls[0]![0].dryRun).toBe(false);
    expect(h.last()).toMatchObject({ command: 'reopen', mode: 'apply', outcome: 'reopened', writes: 1, target: 'qa' });
    const audit = h.audits.at(-1)!;
    expect(audit).toMatchObject({
      audit: 'apple_ownership_review',
      command: 'reopen',
      dryRun: false,
      target: 'qa',
      origHash: sha(ORIG),
      requesterHash: sha(identityKeyFromSubject(UID)),
      operatorPrincipalHash: sha(PO),
      reasonCode: 'new_purchase_evidence',
      outcome: 'reopened',
    });
    const text = JSON.stringify(h.audits) + h.lines.join('\n');
    expect(text).not.toContain(ORIG);
    expect(text).not.toContain(UID);
    expect(text).not.toContain(PO);
    expect(h.lookUp).not.toHaveBeenCalled();
    expect(h.resolve).not.toHaveBeenCalled();
  });

  it('repository refusal → exit 4, pending message; unknown refusal text is masked', async () => {
    const h = harness();
    h.reopen.mockResolvedValueOnce({ outcome: 'refused', refusal: 'requester_not_denied' } as never);
    expect(await runAppleOwnershipReview(reopenArgs('oracly-play-qa', true), env('oracly-play-qa'), h.deps)).toBe(4);
    expect(h.last()).toMatchObject({ outcome: 'refused', refusal: 'requester_not_denied', userMessageKey: 'ownership_review_pending' });
    h.reopen.mockResolvedValueOnce({ outcome: 'refused', refusal: 'Raw Text abc@x' } as never);
    expect(await runAppleOwnershipReview(reopenArgs('oracly-play-qa', true), env('oracly-play-qa'), h.deps)).toBe(4);
    expect(h.last().refusal).toBe('repository_refused');
  });

  it('repository without reopen support → refused fail-closed', async () => {
    const h = harness();
    const deps = { ...h.deps, repository: { resolveAppleOwnershipReview: h.resolve } };
    expect(await runAppleOwnershipReview(reopenArgs('oracly-play-qa', true), env('oracly-play-qa'), deps)).toBe(4);
    expect(h.last().refusal).toBe('ownership_reopen_not_wired');
  });
});

describe('D-189 status — counts only', () => {
  it('prints deniedCount / reviewOverflowCount, never a raw hash', async () => {
    const h = harness();
    const docId = sha(ORIG);
    const deniedHash = sha('sub:aaaaaaaaaaaaaaaaaaaaaaaa');
    h.store.docs.set(`appleSubscriptionOwners/${docId}`, {
      identityKey: null,
      reviewState: 'denied',
      reviewRequesterHashes: [],
      deniedRequesterHashes: [deniedHash, sha('sub:bbbbbbbbbbbbbbbbbbbbbbbb')],
      reviewOverflowCount: 3,
    });
    expect(
      await runAppleOwnershipReview(
        ['status', '--project=oracly-7f613', '--database=oracly-play-qa', `--orig-hash=${docId}`],
        env('oracly-play-qa'),
        h.deps,
      ),
    ).toBe(0);
    expect(h.last()).toMatchObject({ outcome: 'status', deniedCount: 2, reviewOverflowCount: 3, requesterCount: 0 });
    expect(h.lines.join('\n')).not.toContain(deniedHash);
    expect(JSON.stringify(h.audits)).not.toContain(deniedHash);
  });

  it('absent fields → zero counts', async () => {
    const h = harness();
    expect(
      await runAppleOwnershipReview(
        ['status', '--project=oracly-7f613', '--database=oracly-play-qa', `--orig-hash=${sha(ORIG)}`],
        env('oracly-play-qa'),
        h.deps,
      ),
    ).toBe(0);
    expect(h.last()).toMatchObject({ deniedCount: 0, reviewOverflowCount: 0 });
  });
});
