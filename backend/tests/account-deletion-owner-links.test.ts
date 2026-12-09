import { describe, expect, it } from 'vitest';
import type { Firestore } from '@google-cloud/firestore';
import {
  FirestoreAccountDeletionRepository,
  OWNER_LINK_COLLECTIONS,
} from '../src/account/account-deletion.js';
import {
  ACCOUNT_DELETION_RECEIPTS,
  AccountDeletedError,
  accountDeletionReceiptId,
} from '../src/account/deletion-barrier.js';
import type { FirestoreLike } from '../src/billing/entitlement-repository.js';
import { createAiConsentRecords } from '../src/privacy/ai-consent-record.js';
import { createBillingAccountTagStore } from '../src/billing/billing-account-tags.js';
import { androidAccountTag } from '../src/billing/fortune-account-tag.js';
import { bindReviewIdentityDocId } from '../src/account/review-identity-port.js';

// D-222 (D-221 Z2 follow-up, same pattern as protected-right-adapters-d208) — the owner-commerce
// sweep takes the review identity doc id from a port bound by the composition root (unbound →
// ReviewIdentityPortUnbound). TEST-ONLY binding: this file never seeds or asserts reviewer
// documents, so any deterministic non-empty id keeps the sweep assertions intact.
bindReviewIdentityDocId((identityKey: string) => `test-review-doc-${identityKey.length}`);

/**
 * E-06 / Q-27 — account deletion now also removes the third-party AI consent
 * record and the Play account tag of the deleting identity. Fake data only;
 * no real user, Firestore or storage call. Another account's consent, tag,
 * Premium binding, gems and fortune credits are never touched.
 */
class FakeFirestore {
  readonly store = new Map<string, Record<string, unknown>>();
  /** Collections whose next delete batch fails once (partial-failure test). */
  readonly failOnce = new Set<string>();

  seed(path: string, data: Record<string, unknown>): void {
    this.store.set(path, data);
  }

  collection(name: string) {
    const self = this;
    return {
      doc(id: string) {
        const path = `${name}/${id}`;
        return {
          id,
          async get() {
            const data = self.store.get(path);
            return { exists: data !== undefined, data: () => data };
          },
          async set(data: Record<string, unknown>) {
            self.store.set(path, data);
          },
          async update(patch: Record<string, unknown>) {
            self.store.set(path, { ...(self.store.get(path) ?? {}), ...patch });
          },
        };
      },
      where(field: string, _op: string, value: unknown) {
        return {
          async get() {
            const docs = [...self.store.entries()]
              .filter(([path, data]) => path.startsWith(`${name}/`) && data[field] === value)
              .map(([path, data]) => ({
                ref: { path, collection: name, delete: async () => { self.store.delete(path); } },
                data: () => data,
              }));
            return { docs, empty: docs.length === 0, size: docs.length };
          },
        };
      },
    };
  }

  batch() {
    const self = this;
    const refs: Array<{ collection: string; delete: () => Promise<void> }> = [];
    return {
      delete(ref: { collection: string; delete: () => Promise<void> }) {
        refs.push(ref);
      },
      set() {
        throw new Error('not exercised: no deletion codes seeded');
      },
      async commit() {
        const failing = refs.find((ref) => self.failOnce.has(ref.collection));
        if (failing) {
          self.failOnce.delete(failing.collection);
          throw new Error('injected_batch_failure');
        }
        for (const ref of refs) await ref.delete();
      },
    };
  }

  async runTransaction<T>(): Promise<T> {
    throw new Error('not exercised: no owner purchase bindings seeded');
  }
}

const OWNER = 'sub:0123456789abcdef01234567';
const OTHER = 'sub:fedcba9876543210fedcba98';

function seedBoth(db: FakeFirestore): void {
  for (const id of [OWNER, OTHER]) {
    const tag = id === OWNER ? 'tag-owner' : 'tag-other';
    db.seed(`aiConsentRecords/${id}`, { ownerUid: id, allowed: true, textVersion: '2026-11-26', updatedAtMs: 1 });
    db.seed(`billingAccountTags/${tag}`, { tag, subject: `subject-of-${tag}`, identityKey: id });
    db.seed(`readingNotificationTokens/${tag}`, { ownerUserId: id, token: `fcm-${tag}` });
  }
  // Another account's Premium binding, gems and fortune credit must survive.
  db.seed('purchaseBindings/other-binding', { identityKey: OTHER, productId: 'premium_monthly' });
  db.seed(`gemBalances/${OTHER}`, { ownerUserId: OTHER, balance: 40 });
  db.seed('readingCredits/other-credit', { ownerUserId: OTHER, state: 'available' });
}

function repository(db: FakeFirestore) {
  return new FirestoreAccountDeletionRepository(db as unknown as Firestore, null, null);
}

const receiptPath = (db: FakeFirestore) =>
  [...db.store.keys()].find((path) => path.startsWith('accountDeletionReceipts/'))!;

describe('account deletion owner links (Q-27)', () => {
  it('lists exactly the consent record and the Play account tag', () => {
    expect(OWNER_LINK_COLLECTIONS).toEqual([
      { collection: 'aiConsentRecords', field: 'ownerUid' },
      { collection: 'billingAccountTags', field: 'identityKey' },
    ]);
  });

  it('deletes the owner consent record and account tag and keeps every other account intact', async () => {
    const db = new FakeFirestore();
    seedBoth(db);
    const receipt = await repository(db).deleteForIdentity(OWNER);

    expect(receipt.status).toBe('accepted');
    expect(db.store.has(`aiConsentRecords/${OWNER}`)).toBe(false);
    expect(db.store.has('billingAccountTags/tag-owner')).toBe(false);
    expect(db.store.has('readingNotificationTokens/tag-owner')).toBe(false); // existing sweep kept

    expect(db.store.get(`aiConsentRecords/${OTHER}`)?.allowed).toBe(true);
    expect(db.store.get('billingAccountTags/tag-other')?.identityKey).toBe(OTHER);
    expect(db.store.has('readingNotificationTokens/tag-other')).toBe(true);
    expect(db.store.get('purchaseBindings/other-binding')?.identityKey).toBe(OTHER);
    expect(db.store.get(`gemBalances/${OTHER}`)?.balance).toBe(40);
    expect(db.store.get('readingCredits/other-credit')?.state).toBe('available');
  });

  it('is idempotent and removes a consent record written again after acceptance', async () => {
    const db = new FakeFirestore();
    seedBoth(db);
    const repo = repository(db);
    const first = await repo.deleteForIdentity(OWNER);
    db.seed(`aiConsentRecords/${OWNER}`, { ownerUid: OWNER, allowed: true, textVersion: '2026-11-26', updatedAtMs: 2 });

    const second = await repo.deleteForIdentity(OWNER);
    // The stored receipt is answered again (it also carries its TTL field).
    expect(second).toMatchObject({ receiptId: first.receiptId, status: 'accepted', completedAt: first.completedAt });
    expect(db.store.has(`aiConsentRecords/${OWNER}`)).toBe(false);
    expect(db.store.get(receiptPath(db))?.reconciledDocuments).toBe(1);
    expect(db.store.get(`aiConsentRecords/${OTHER}`)?.allowed).toBe(true);
  });

  it('keeps the receipt in deleting after a partial failure and completes on retry', async () => {
    const db = new FakeFirestore();
    seedBoth(db);
    db.failOnce.add('billingAccountTags');
    const repo = repository(db);

    await expect(repo.deleteForIdentity(OWNER)).rejects.toThrow('injected_batch_failure');
    expect(db.store.get(receiptPath(db))?.status).toBe('deleting');
    expect(db.store.has('billingAccountTags/tag-owner')).toBe(true);

    const receipt = await repo.deleteForIdentity(OWNER);
    expect(receipt.status).toBe('accepted');
    expect(db.store.has(`aiConsentRecords/${OWNER}`)).toBe(false);
    expect(db.store.has('billingAccountTags/tag-owner')).toBe(false);
    expect(db.store.get('billingAccountTags/tag-other')?.identityKey).toBe(OTHER);
  });

  it('two concurrent deletions of the same account both finish with the data gone', async () => {
    const db = new FakeFirestore();
    seedBoth(db);
    const repo = repository(db);
    const [a, b] = await Promise.all([repo.deleteForIdentity(OWNER), repo.deleteForIdentity(OWNER)]);
    expect(a.status).toBe('accepted');
    expect(b.status).toBe('accepted');
    expect(db.store.has(`aiConsentRecords/${OWNER}`)).toBe(false);
    expect(db.store.has('billingAccountTags/tag-owner')).toBe(false);
    expect(db.store.get(`aiConsentRecords/${OTHER}`)?.allowed).toBe(true);
  });
});

/** Minimal transactional store for the two writers (fake data only). */
function writerStore() {
  const rows = new Map<string, Record<string, unknown>>();
  const ref = (collection: string, id: string) => ({ path: `${collection}/${id}` });
  return {
    rows,
    collection: (name: string) => ({ doc: (id: string) => ref(name, id) }),
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const pending: Array<[string, Record<string, unknown>]> = [];
      const tx = {
        async get(r: { path: string }) {
          const data = rows.get(r.path);
          return { exists: data !== undefined, data: () => data };
        },
        set(r: { path: string }, data: Record<string, unknown>) { pending.push([r.path, data]); },
      };
      const result = await fn(tx);
      for (const [path, data] of pending) rows.set(path, data);
      return result;
    },
  };
}

function barrier(store: ReturnType<typeof writerStore>, identity: string): void {
  store.rows.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(identity)}`, { status: 'deleting' });
}

describe('writers respect the deletion barrier (no row comes back after deletion)', () => {
  it('consent record: refused for a deleted account, written for a live one', async () => {
    const store = writerStore();
    barrier(store, OWNER);
    const records = createAiConsentRecords(store as unknown as FirestoreLike);
    await expect(records.save({ ownerUid: OWNER, allowed: true, textVersion: '2026-11-26', updatedAtMs: 3 }))
      .rejects.toBeInstanceOf(AccountDeletedError);
    expect(store.rows.has(`aiConsentRecords/${OWNER}`)).toBe(false);

    await records.save({ ownerUid: OTHER, allowed: true, textVersion: '2026-11-26', updatedAtMs: 3 });
    expect(store.rows.get(`aiConsentRecords/${OTHER}`)?.allowed).toBe(true);
  });

  it('Play account tag: refused for a deleted account, written for a live one', async () => {
    const store = writerStore();
    barrier(store, OWNER);
    const tags = createBillingAccountTagStore(store as unknown as FirestoreLike);
    const ownerTag = androidAccountTag('owner-subject') ?? '';
    expect(ownerTag).not.toBe('');
    await expect(tags.remember({ tag: ownerTag, subject: 'owner-subject', identityKey: OWNER, atMs: 3 }))
      .rejects.toBeInstanceOf(AccountDeletedError);
    expect(store.rows.has(`billingAccountTags/${ownerTag}`)).toBe(false);

    const otherTag = androidAccountTag('other-subject') ?? '';
    await tags.remember({ tag: otherTag, subject: 'other-subject', identityKey: OTHER, atMs: 3 });
    expect(store.rows.get(`billingAccountTags/${otherTag}`)?.identityKey).toBe(OTHER);
  });
});
