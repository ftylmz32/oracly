/**
 * D-189 — account deletion also removes the deleted account's requester hash
 * from `deniedRequesterHashes` (flat string SHA-256(identityKey) list, economy
 * contract) of the iOS ownership index (`appleSubscriptionOwners`).
 *
 * Isolation: the REAL FirestoreAccountDeletionRepository on the in-memory
 * MemoryDocumentStore plus the same local query shim as D-187 (`==`,
 * `array-contains`, `limit`, batch). No network, no credentials, no Firestore,
 * no production. Not device or production evidence.
 */
import { createHash } from 'node:crypto';
import type { Firestore } from '@google-cloud/firestore';
import { describe, expect, it } from 'vitest';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { identityKeyFromSubject as keyOf } from '../src/auth/identity.js';
import { FirestoreAccountDeletionRepository } from '../src/account/account-deletion.js';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

function shim(store: MemoryDocumentStore) {
  const ref = (name: string, id: string) => {
    const path = `${name}/${id}`;
    return {
      id,
      path,
      get: async () => store.read(path),
      set: async (data: Record<string, unknown>) => { store.docs.set(path, { ...data }); },
      update: async (patch: Record<string, unknown>) => {
        const current = store.docs.get(path);
        if (!current) throw new Error('document_missing');
        store.docs.set(path, { ...current, ...patch });
      },
      delete: async () => { store.docs.delete(path); },
    };
  };
  const query = (name: string, field: string, op: string, value: unknown) => {
    if (op !== '==' && op !== 'array-contains') throw new Error(`unsupported_op:${op}`);
    const run = (n = Number.POSITIVE_INFINITY) => {
      const docs = [...store.docs.entries()]
        .filter(([path]) => path.startsWith(`${name}/`) && !path.slice(name.length + 1).includes('/'))
        .filter(([, data]) => (op === '=='
          ? data[field] === value
          : Array.isArray(data[field]) && (data[field] as unknown[]).includes(value)))
        .slice(0, n)
        .map(([path, data]) => {
          const id = path.slice(name.length + 1);
          return { id, ref: ref(name, id), data: () => ({ ...data }) };
        });
      return { docs, empty: docs.length === 0, size: docs.length };
    };
    return { get: async () => run(), limit: (n: number) => ({ get: async () => run(n) }) };
  };
  return {
    collection: (name: string) => ({
      doc: (id: string) => ref(name, id),
      where: (field: string, op: string, value: unknown) => query(name, field, op, value),
    }),
    runTransaction: <T>(fn: (tx: never) => Promise<T>) => store.runTransaction(fn as never),
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        delete: (r: { path: string }) => { ops.push(() => { store.docs.delete(r.path); }); },
        set: (r: { path: string }, data: Record<string, unknown>) => { ops.push(() => { store.docs.set(r.path, { ...data }); }); },
        commit: async () => { for (const op of ops) op(); },
      };
    },
  };
}

function harness() {
  const store = new MemoryDocumentStore();
  const deletion = new FirestoreAccountDeletionRepository(shim(store) as unknown as Firestore, null, null);
  const doc = (id: string) => store.docs.get(`appleSubscriptionOwners/${id}`);
  const seed = (id: string, data: Record<string, unknown>) => store.docs.set(`appleSubscriptionOwners/${id}`, { ...data });
  return { store, deletion, doc, seed };
}

describe('D-189 deletion removes the account hash from deniedRequesterHashes', () => {
  it('denied-only document: hash removed; owner, proof, review list and other denied hashes kept', async () => {
    const h = harness();
    const asker = keyOf('d189-denied-asker');
    const owner = keyOf('d189-live-owner');
    const other = keyOf('d189-other-review');
    const otherDenied = keyOf('d189-other-denied');
    // Document 1: live owner, asker only on the denied list (not on review list).
    h.seed('idx-owned', {
      identityKey: owner,
      proof: 'token',
      reviewState: 'needs_review',
      reviewRequesterHashes: [sha(other)],
      deniedRequesterHashes: [sha(asker), sha(otherDenied)],
      lastDeniedAtMs: 1_700_000_000_000,
      reviewOverflowCount: 2,
    });
    // Document 2: no owner, asker only on the denied list.
    h.seed('idx-solo', {
      identityKey: null,
      reviewState: 'denied',
      reviewRequesterHashes: [],
      deniedRequesterHashes: [sha(asker)],
      lastDeniedAtMs: 1_700_000_000_000,
    });
    const keysBefore = {
      owned: Object.keys(h.doc('idx-owned')!).sort(),
      solo: Object.keys(h.doc('idx-solo')!).sort(),
    };

    const receipt = await h.deletion.deleteForIdentity(asker);
    expect(receipt.status).toBe('accepted');

    expect(h.doc('idx-owned')).toMatchObject({
      identityKey: owner,
      proof: 'token',
      reviewState: 'needs_review',
      reviewRequesterHashes: [sha(other)],
      deniedRequesterHashes: [sha(otherDenied)],
      lastDeniedAtMs: 1_700_000_000_000,
      reviewOverflowCount: 2,
    });
    expect(h.doc('idx-owned')?.ownerDeleted).toBeUndefined();
    expect(h.doc('idx-solo')).toMatchObject({ identityKey: null, reviewRequesterHashes: [], deniedRequesterHashes: [] });
    expect(h.doc('idx-solo')?.ownerDeleted).toBeUndefined();

    // No new hash / identity field: only `updatedAt` may be added.
    const added = (before: string[], id: string) =>
      Object.keys(h.doc(id)!).filter((k) => !before.includes(k)).filter((k) => k !== 'updatedAt');
    expect(added(keysBefore.owned, 'idx-owned')).toEqual([]);
    expect(added(keysBefore.solo, 'idx-solo')).toEqual([]);
    for (const id of ['idx-owned', 'idx-solo']) {
      const text = JSON.stringify(h.doc(id));
      expect(text).not.toContain(sha(asker));
      expect(text).not.toContain(asker);
    }
  });

  it('hash on both review and denied lists → removed from both', async () => {
    const h = harness();
    const asker = keyOf('d189-both');
    const keep = keyOf('d189-both-keep');
    h.seed('idx-both', {
      identityKey: null,
      reviewRequesterHashes: [sha(asker), sha(keep)],
      deniedRequesterHashes: [sha(keep), sha(asker)],
    });
    await h.deletion.deleteForIdentity(asker);
    expect(h.doc('idx-both')).toMatchObject({
      reviewRequesterHashes: [sha(keep)],
      deniedRequesterHashes: [sha(keep)],
    });
  });

  it('repeat deletion is idempotent; unrelated documents untouched', async () => {
    const h = harness();
    const asker = keyOf('d189-repeat');
    const stranger = keyOf('d189-stranger');
    h.seed('idx-r', { identityKey: null, reviewRequesterHashes: [], deniedRequesterHashes: [sha(asker), sha(stranger)] });
    h.seed('idx-unrelated', { identityKey: stranger, proof: 'token', reviewRequesterHashes: [], deniedRequesterHashes: [sha(stranger)] });
    const unrelated = JSON.stringify(h.doc('idx-unrelated'));
    await h.deletion.deleteForIdentity(asker);
    const first = JSON.stringify(h.doc('idx-r'));
    expect(h.doc('idx-r')?.deniedRequesterHashes).toEqual([sha(stranger)]);
    expect((await h.deletion.deleteForIdentity(asker)).status).toBe('accepted');
    await Promise.all([h.deletion.deleteForIdentity(asker), h.deletion.deleteForIdentity(asker)]);
    expect(JSON.stringify(h.doc('idx-r'))).toBe(first);
    expect(JSON.stringify(h.doc('idx-unrelated'))).toBe(unrelated);
  });
});
