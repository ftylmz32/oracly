/**
 * E-06 — account deletion against the real Firestore emulator (real queries
 * and transactions). Not part of the mock suite. Fails closed unless the
 * emulator is local and the project is a `demo-` project, so it can never
 * reach a real Firestore. Fake identities only.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Firestore } from '@google-cloud/firestore';
import { FirestoreAccountDeletionRepository } from '../src/account/account-deletion.js';
import {
  ACCOUNT_DELETION_RECEIPTS,
  AccountDeletedError,
  accountDeletionReceiptId,
} from '../src/account/deletion-barrier.js';
import type { FirestoreLike } from '../src/billing/entitlement-repository.js';
import { createAiConsentRecords } from '../src/privacy/ai-consent-record.js';
import { createBillingAccountTagStore } from '../src/billing/billing-account-tags.js';
import { androidAccountTag } from '../src/billing/fortune-account-tag.js';

const host = process.env.FIRESTORE_EMULATOR_HOST;
if (!host) throw new Error('firestore_emulator_required');
if (!/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(host)) throw new Error('firestore_emulator_not_local');
const projectId = 'demo-oracly';
const firestore = new Firestore({ projectId, host, ssl: false });

const run = `e06-${Date.now().toString(36)}`;
// Distinct verified-shape identity per run and name (hash, so no suffix is cut).
const id = (n: string) => `sub:${createHash('sha256').update(`${run}-${n}`).digest('hex').slice(0, 24)}`;
const doc = (c: string, d: string) => firestore.collection(c).doc(d);
const exists = async (c: string, d: string) => (await doc(c, d).get()).exists;

async function seed(owner: string, subject: string): Promise<string> {
  const tag = tagOf(subject);
  await doc('aiConsentRecords', owner).set({ ownerUid: owner, allowed: true, textVersion: '2026-11-26', updatedAtMs: 1 });
  await doc('billingAccountTags', tag).set({ tag, subject, identityKey: owner, atMs: 1 });
  await doc('readingNotificationTokens', `${run}-${subject}`).set({ ownerUserId: owner, token: `fcm-${run}-${subject}` });
  await doc('gemBalances', `${run}-${subject}`).set({ ownerUserId: owner, balance: 40 });
  await doc('purchaseBindings', `${run}-${subject}`).set({ identityKey: owner, productId: 'premium_monthly' });
  await doc('billingAckOutbox', `${run}-${subject}`).set({ identityKey: owner, status: 'pending', purchaseToken: `tok-${run}-${subject}` });
  return tag;
}

const repo = () => new FirestoreAccountDeletionRepository(firestore, null, null);

function tagOf(subject: string): string {
  const tag = androidAccountTag(subject);
  if (!tag) throw new Error('account_tag_unavailable');
  return tag;
}

describe('account deletion on the Firestore emulator (E-06)', () => {
  it('deletes A\'s consent record and account tag, keeps every B record, keeps financial retention', async () => {
    const a = id('a1');
    const b = id('b1');
    expect(a).not.toBe(b);
    expect(new Set(['a1', 'b1', 'a2', 'a3', 'a4', 'a5'].map(id)).size).toBe(6);
    const tagA = await seed(a, `${run}-subject-a1`);
    const tagB = await seed(b, `${run}-subject-b1`);
    expect(tagA).not.toBe(tagB);

    const receipt = await repo().deleteForIdentity(a);
    expect(receipt.status).toBe('accepted');

    expect(await exists('aiConsentRecords', a)).toBe(false);
    expect(await exists('billingAccountTags', tagA)).toBe(false);
    expect(await exists('readingNotificationTokens', `${run}-${run}-subject-a1`)).toBe(false);
    expect(await exists('gemBalances', `${run}-${run}-subject-a1`)).toBe(false);

    // Retention unchanged: A's purchase binding loses the owner link but stays;
    // the Play acknowledge job is not touched by deletion.
    const bindingA = (await doc('purchaseBindings', `${run}-${run}-subject-a1`).get()).data();
    expect(bindingA?.identityKey).toBeNull();
    expect(typeof bindingA?.previousOwnerHash).toBe('string');
    expect(bindingA?.productId).toBe('premium_monthly');
    const ackA = (await doc('billingAckOutbox', `${run}-${run}-subject-a1`).get()).data();
    expect(ackA?.status).toBe('pending');
    expect(ackA?.purchaseToken).toBe(`tok-${run}-${run}-subject-a1`);

    // B untouched.
    expect((await doc('aiConsentRecords', b).get()).data()?.allowed).toBe(true);
    expect((await doc('billingAccountTags', tagB).get()).data()?.identityKey).toBe(b);
    expect(await exists('readingNotificationTokens', `${run}-${run}-subject-b1`)).toBe(true);
    expect((await doc('gemBalances', `${run}-${run}-subject-b1`).get()).data()?.balance).toBe(40);
    expect((await doc('purchaseBindings', `${run}-${run}-subject-b1`).get()).data()?.identityKey).toBe(b);
  });

  // Best effort only: Promise.allSettled does not force an interleaving. It
  // proves "nothing remains and later writes are refused"; the mid-deletion
  // window is proven deterministically by the next test.
  it('concurrent consent and tag writes during deletion are refused or swept; nothing remains', async () => {
    const a = id('a2');
    await seed(a, `${run}-subject-a2`);
    const consent = createAiConsentRecords(firestore as unknown as FirestoreLike);
    const tags = createBillingAccountTagStore(firestore as unknown as FirestoreLike);
    const subject = `${run}-subject-a2`;
    const tag = tagOf(subject);

    const writes = Array.from({ length: 8 }, (_, i) => (i % 2 === 0
      ? consent.save({ ownerUid: a, allowed: true, textVersion: '2026-11-26', updatedAtMs: 10 + i })
      : tags.remember({ tag, subject, identityKey: a, atMs: 10 + i })));
    const [deletion, ...results] = await Promise.allSettled([repo().deleteForIdentity(a), ...writes]);
    expect(deletion.status).toBe('fulfilled');
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(AccountDeletedError);
    }
    // Any write that committed before the barrier was swept; any later one was refused.
    expect(await exists('aiConsentRecords', a)).toBe(false);
    expect(await exists('billingAccountTags', tag)).toBe(false);

    // After acceptance a new write is refused by the barrier.
    await expect(consent.save({ ownerUid: a, allowed: true, textVersion: '2026-11-26', updatedAtMs: 99 }))
      .rejects.toBeInstanceOf(AccountDeletedError);
    await expect(tags.remember({ tag, subject, identityKey: a, atMs: 99 }))
      .rejects.toBeInstanceOf(AccountDeletedError);
  });

  it('mid-deletion window: once the barrier exists and before the sweep, writes are refused', async () => {
    const a = id('a5');
    const subject = `${run}-subject-a5`;
    const tag = await seed(a, subject);
    // Deterministic step: the barrier as deleteForIdentity writes it first.
    await doc(ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId(a)).set({
      receiptId: accountDeletionReceiptId(a), status: 'deleting', deletionStartedAt: new Date().toISOString(),
    });
    const consent = createAiConsentRecords(firestore as unknown as FirestoreLike);
    const tags = createBillingAccountTagStore(firestore as unknown as FirestoreLike);
    await expect(consent.save({ ownerUid: a, allowed: false, textVersion: '2026-11-26', updatedAtMs: 50 }))
      .rejects.toBeInstanceOf(AccountDeletedError);
    await expect(tags.remember({ tag, subject, identityKey: a, atMs: 50 }))
      .rejects.toBeInstanceOf(AccountDeletedError);
    // The pre-existing rows are unchanged by the refused writes, then swept.
    expect((await doc('aiConsentRecords', a).get()).data()?.updatedAtMs).toBe(1);
    expect((await doc('billingAccountTags', tag).get()).data()).toMatchObject({ identityKey: a, atMs: 1 });
    const receipt = await repo().deleteForIdentity(a);
    expect(receipt.status).toBe('accepted');
    expect(await exists('aiConsentRecords', a)).toBe(false);
    expect(await exists('billingAccountTags', tag)).toBe(false);
  });

  it('a partial failure leaves the deleting barrier, and a retry completes the sweep', async () => {
    const a = id('a3');
    const tag = await seed(a, `${run}-subject-a3`);
    let failed = false;
    // Same real Firestore; only the first billingAccountTags query fails once.
    const flaky = new Proxy(firestore, {
      get(target, prop, receiver) {
        if (prop !== 'collection') return Reflect.get(target, prop, receiver);
        return (name: string) => {
          const real = target.collection(name);
          if (name !== 'billingAccountTags' || failed) return real;
          return new Proxy(real, {
            get(t, p, r) {
              if (p !== 'where') return Reflect.get(t, p, r);
              return () => ({ get: async () => { failed = true; throw new Error('injected_query_failure'); } });
            },
          });
        };
      },
    });

    await expect(new FirestoreAccountDeletionRepository(flaky as Firestore, null, null).deleteForIdentity(a))
      .rejects.toThrow('injected_query_failure');
    const barrier = await doc(ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId(a)).get();
    expect(barrier.data()?.status).toBe('deleting');
    expect(await exists('billingAccountTags', tag)).toBe(true);

    const receipt = await repo().deleteForIdentity(a);
    expect(receipt.status).toBe('accepted');
    expect(await exists('aiConsentRecords', a)).toBe(false);
    expect(await exists('billingAccountTags', tag)).toBe(false);
  });

  it('a repeated deletion is idempotent and answers the original receipt', async () => {
    const a = id('a4');
    await seed(a, `${run}-subject-a4`);
    const first = await repo().deleteForIdentity(a);
    const second = await repo().deleteForIdentity(a);
    expect(second).toMatchObject({ receiptId: first.receiptId, status: 'accepted', completedAt: first.completedAt });
  });
});
