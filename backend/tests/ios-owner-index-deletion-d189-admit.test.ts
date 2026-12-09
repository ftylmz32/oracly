/**
 * D-189 P1-ADMIT — account deletion clears `reviewAdmittedHash` (single
 * SHA-256(identityKey) string written by an operator `admit`) on the iOS
 * ownership index when it names the deleted account. The admit lock
 * (`reviewLockedUntilMs`) is NOT touched; other accounts' admitted hash,
 * owner, proof and lists stay as they were.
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
const LOCK = 1_900_000_000_000;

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
  return { deletion, doc, seed };
}

describe('D-189 deletion clears reviewAdmittedHash of the deleted account', () => {
  it('admitted-only document (hash not on any list): admitted hash → null, lock and everything else kept', async () => {
    const h = harness();
    const admitted = keyOf('d189-admitted');
    const owner = keyOf('d189-admit-owner');
    const denied = keyOf('d189-admit-denied');
    h.seed('idx-adm', {
      identityKey: owner,
      proof: 'token',
      reviewState: 'needs_review',
      reviewRequesterHashes: [],
      deniedRequesterHashes: [sha(denied)],
      reviewAdmittedHash: sha(admitted),
      reviewLockedUntilMs: LOCK,
      reviewOverflowCount: 4,
    });
    const keysBefore = Object.keys(h.doc('idx-adm')!).sort();

    const receipt = await h.deletion.deleteForIdentity(admitted);
    expect(receipt.status).toBe('accepted');

    expect(h.doc('idx-adm')).toMatchObject({
      identityKey: owner,
      proof: 'token',
      reviewState: 'needs_review',
      reviewRequesterHashes: [],
      deniedRequesterHashes: [sha(denied)],
      reviewAdmittedHash: null,
      reviewLockedUntilMs: LOCK,
      reviewOverflowCount: 4,
    });
    expect(h.doc('idx-adm')?.ownerDeleted).toBeUndefined();
    const added = Object.keys(h.doc('idx-adm')!).filter((k) => !keysBefore.includes(k) && k !== 'updatedAt');
    expect(added).toEqual([]);
    expect(JSON.stringify(h.doc('idx-adm'))).not.toContain(sha(admitted));
  });

  it('admitted hash also on the review list → cleared from both; lock kept', async () => {
    const h = harness();
    const admitted = keyOf('d189-admitted-listed');
    h.seed('idx-both', {
      identityKey: null,
      reviewRequesterHashes: [sha(admitted)],
      reviewAdmittedHash: sha(admitted),
      reviewLockedUntilMs: LOCK,
    });
    await h.deletion.deleteForIdentity(admitted);
    expect(h.doc('idx-both')).toMatchObject({
      identityKey: null,
      reviewRequesterHashes: [],
      reviewAdmittedHash: null,
      reviewLockedUntilMs: LOCK,
    });
  });

  it('another account admitted → untouched; repeat deletion idempotent', async () => {
    const h = harness();
    const deleted = keyOf('d189-admit-del');
    const other = keyOf('d189-admit-other');
    h.seed('idx-other', { identityKey: null, reviewRequesterHashes: [sha(other)], reviewAdmittedHash: sha(other), reviewLockedUntilMs: LOCK });
    h.seed('idx-mine', { identityKey: null, reviewRequesterHashes: [], reviewAdmittedHash: sha(deleted), reviewLockedUntilMs: LOCK });
    const otherBefore = JSON.stringify(h.doc('idx-other'));
    await h.deletion.deleteForIdentity(deleted);
    expect(h.doc('idx-mine')?.reviewAdmittedHash).toBeNull();
    const first = JSON.stringify(h.doc('idx-mine'));
    expect((await h.deletion.deleteForIdentity(deleted)).status).toBe('accepted');
    await Promise.all([h.deletion.deleteForIdentity(deleted), h.deletion.deleteForIdentity(deleted)]);
    expect(JSON.stringify(h.doc('idx-mine'))).toBe(first);
    expect(JSON.stringify(h.doc('idx-other'))).toBe(otherBefore);
  });
});
