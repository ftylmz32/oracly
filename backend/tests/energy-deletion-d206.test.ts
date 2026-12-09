/**
 * D-206 — energy ledger × account deletion (PO §4) — LOCAL ONLY.
 *
 * FakeFirestore below is an in-memory stand-in (same approach as the fake in
 * account-deletion-owner-links.test.ts, plus transactions and failure
 * injection). OptimisticStore is a MOCK of Firestore's read-version conflict
 * + re-run model. Neither is evidence of real Firestore behaviour (no
 * emulator, no production). All amounts and ids are SYNTHETIC.
 */
import { describe, expect, it } from 'vitest';
import type { Firestore } from '@google-cloud/firestore';
import { FirestoreAccountDeletionRepository } from '../src/account/account-deletion.js';
import {
  ACCOUNT_DELETION_RECEIPTS,
  AccountDeletedError,
  accountDeletionReceiptId,
} from '../src/account/deletion-barrier.js';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { androidAccountTag } from '../src/billing/fortune-account-tag.js';
import type { CommerceSweepStore } from '../src/account/owner-commerce-sweep.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import { EnergyLedgerError } from '../src/energy/energy-ledger-errors.js';
import { balanceId, parseRetiredLot } from '../src/energy/energy-ledger-model.js';
import { sweepOwnerEnergyRecords } from '../src/energy/energy-owner-sweep.js';
import type { EnergyCatalog } from '../src/energy/energy-catalog.js';
import type { VerifiedEnergySource } from '../src/energy/energy-source.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';
// D-208 fixture: injectable (TEST-branded) constructors from the test-only entry point.
import { createPlayEnergyVerifier, createSsvEnergyVerifier } from '../src/energy/verifiers/testing/energy-test-verifiers.js';
import { bindReviewIdentityDocId } from '../src/account/review-identity-port.js';

// D-222 (D-221 Z2 follow-up, same pattern as protected-right-adapters-d208) — the owner-commerce
// sweep takes the review identity doc id from a port bound by the composition root (unbound →
// ReviewIdentityPortUnbound). TEST-ONLY binding: this file never seeds or asserts reviewer
// documents, so any deterministic non-empty id keeps the sweep assertions intact.
bindReviewIdentityDocId((identityKey: string) => `test-review-doc-${identityKey.length}`);

// D-207: Play sources need identityKey = identityKeyFromSubject(subject) (`sub:<hash>`).
const SUBJECT_A = 'energy-deletion-owner-a';
const SUBJECT_B = 'energy-deletion-owner-b';
const A = identityKeyFromSubject(SUBJECT_A);
const B = identityKeyFromSubject(SUBJECT_B);
const SUBJECTS = new Map<string, string>([[A, SUBJECT_A], [B, SUBJECT_B]]);
const PKG = 'app.synthetic.energy';

const catalog: EnergyCatalog = {
  resolve: (_kind, key) => {
    const m = /^synthetic[.-](?:energy|unit)[.-](\d+)$/.exec(key);
    return m ? Number(m[1]) : null;
  },
};

/** D-207: real boundaries with FAKE Play lookup / SSV signature + claim + attempt (no live call). */
async function src(identityKey: string, source: 'purchase' | 'ad_reward', ref: string, amount: number, orderId?: string): Promise<VerifiedEnergySource> {
  const subject = SUBJECTS.get(identityKey) ?? '';
  const productId = `synthetic.energy.${amount}`;
  const decision = source === 'purchase'
    ? (await createPlayEnergyVerifier({
      lookup: {
        getProductPurchase: async () => ({
          status: 'ok',
          body: {
            productId, purchaseState: 0, consumptionState: 0,
            obfuscatedExternalAccountId: androidAccountTag(subject || 'unbound-subject'),
            ...(orderId === undefined ? {} : { orderId }),
          },
        }),
      },
      packageName: PKG,
      catalog,
    }).verify({ identityKey, authSubject: subject, productId, purchaseToken: ref })).decision
    : (await createSsvEnergyVerifier({
      signatureVerifier: { verify: async () => true },
      claimVerifier: { verify: () => ({ purpose: 'energy', owner: identityKey, attempt: `att-${ref}` }) },
      attempts: { load: async () => ({ id: `att-${ref}`, identityKey, consumed: false }) },
      nowMs: () => 1_700_000_000_000,
      catalog,
    }).verify({
      rawUrl: `/v1/ads/energy-ssv?ad_unit=synthetic-unit-${amount}&custom_data=synthetic-claim&transaction_id=${ref}&signature=synthetic&key_id=1`,
    })).decision;
  if (!('ok' in decision)) throw new Error('fixture_not_minted');
  return decision.ok;
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof EnergyLedgerError) return e.code;
    if (e instanceof AccountDeletedError) return 'account_deleted';
    return `other:${e instanceof Error ? e.message : String(e)}`;
  }
}

type Doc = Record<string, unknown>;

/** In-memory Firestore stand-in: refs, owner queries, batches, serialized buffered transactions. */
class FakeFirestore {
  readonly docs = new Map<string, Doc>();
  transactions = 0;
  /** Fails the commit of a transaction whose writes match (returns true → throw). */
  failCommit: ((writtenPaths: string[]) => boolean) | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  ref(path: string) {
    const self = this;
    return {
      path,
      id: path.slice(path.lastIndexOf('/') + 1),
      async get() { return self.snap(path); },
      async set(data: Doc) { self.docs.set(path, { ...data }); },
      async update(patch: Doc) {
        const current = self.docs.get(path);
        if (!current) throw new Error('document_missing');
        self.docs.set(path, { ...current, ...patch });
      },
    };
  }

  snap(path: string) {
    const data = this.docs.get(path);
    return { exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
  }

  collection(name: string) {
    const self = this;
    return {
      doc: (id: string) => self.ref(`${name}/${id}`),
      where(field: string, op: string, value: unknown) {
        return {
          async get() {
            const docs = [...self.docs.entries()]
              .filter(([path, data]) => path.startsWith(`${name}/`) && path.indexOf('/', name.length + 1) < 0)
              .filter(([, data]) => (op === 'array-contains'
                ? Array.isArray(data[field]) && (data[field] as unknown[]).includes(value)
                : data[field] === value))
              .map(([path]) => ({ ref: self.ref(path), data: () => ({ ...self.docs.get(path) }) }));
            return { docs, empty: docs.length === 0, size: docs.length };
          },
        };
      },
    };
  }

  batch() {
    const ops: Array<[string, Doc | null]> = [];
    return {
      set: (ref: { path: string }, data: Doc) => { ops.push([ref.path, { ...data }]); },
      delete: (ref: { path: string }) => { ops.push([ref.path, null]); },
      commit: async () => {
        for (const [path, data] of ops) {
          if (data === null) this.docs.delete(path);
          else this.docs.set(path, data);
        }
      },
    };
  }

  runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    const run = this.queue.then(() => this.execute(fn));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async execute<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    this.transactions += 1;
    const pending = new Map<string, Doc | null>();
    const path = (ref: unknown) => (ref as { path: string }).path;
    const tx: FirestoreTransactionLike = {
      get: async (ref) => {
        const p = path(ref);
        const data = pending.has(p) ? pending.get(p) : this.docs.get(p);
        return { exists: data != null, data: () => (data ? { ...data } : undefined) };
      },
      set: (ref, data) => { pending.set(path(ref), { ...data }); },
      update: (ref, data) => {
        const p = path(ref);
        const current = pending.has(p) ? pending.get(p) : this.docs.get(p);
        if (!current) throw new Error('document_missing');
        pending.set(p, { ...current, ...data });
      },
      delete: (ref) => { pending.set(path(ref), null); },
    };
    const result = await fn(tx);
    if (this.failCommit?.([...pending.keys()])) throw Object.assign(new Error('injected_tx_failure'), { code: 14 });
    for (const [p, data] of pending) {
      if (data === null) this.docs.delete(p);
      else this.docs.set(p, data);
    }
    return result;
  }
}

function ledgerOn(store: FirestoreLike) {
  let t = 1_700_000_000_000;
  return new FirestoreEnergyLedger(store, { now: () => new Date((t += 1000)) });
}

const receiptPath = (key: string) => `${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(key)}`;
const inCollection = (db: FakeFirestore, name: string) =>
  [...db.docs.entries()].filter(([path]) => path.startsWith(`${name}/`));
const ownedBy = (db: FakeFirestore, key: string) =>
  JSON.stringify([...db.docs.entries()].filter(([, d]) => d.identityKey === key).sort());
const snapshot = (db: FakeFirestore) => JSON.stringify([...db.docs.entries()].sort());

/** A: ad lot fully spent + purchase lot with committed / reserved / remaining parts. B: unrelated owner. */
async function seed(db: FakeFirestore) {
  const ledger = ledgerOn(db);
  const adA = await ledger.credit(await src(A, 'ad_reward', 'ssv-a', 3));
  const buyA = await ledger.credit(await src(A, 'purchase', 'token-a', 7, 'order-a'));
  const r1 = await ledger.reserve({ identityKey: A, operationId: 'op-1', amount: 4 });
  await ledger.commit({ identityKey: A, reservationId: r1.reservationId });
  const r2 = await ledger.reserve({ identityKey: A, operationId: 'op-2', amount: 2 });
  const buyB = await ledger.credit(await src(B, 'purchase', 'token-b', 11, 'order-b'));
  const rB = await ledger.reserve({ identityKey: B, operationId: 'op-1', amount: 3 });
  return { ledger, adA, buyA, r1, r2, buyB, rB };
}

describe('D-206 energy × account deletion', () => {
  it('after the barrier: credit / reserve / commit / release / getBalance refused, nothing written', async () => {
    const db = new FakeFirestore();
    const { ledger, r2 } = await seed(db);
    db.docs.set(receiptPath(A), { status: 'deleting' });
    const before = snapshot(db);
    expect(await code(ledger.credit(await src(A, 'purchase', 'token-new', 7)))).toBe('account_deleted');
    expect(await code(ledger.credit(await src(A, 'ad_reward', 'ssv-new', 3)))).toBe('account_deleted');
    expect(await code(ledger.reserve({ identityKey: A, operationId: 'op-3', amount: 1 }))).toBe('account_deleted');
    expect(await code(ledger.commit({ identityKey: A, reservationId: r2.reservationId }))).toBe('account_deleted');
    expect(await code(ledger.release({ identityKey: A, reservationId: r2.reservationId }))).toBe('account_deleted');
    expect(await code(ledger.getBalance(A))).toBe('account_deleted');
    expect(snapshot(db)).toBe(before);
    // Another owner keeps working.
    expect(await ledger.getBalance(B)).toEqual({ available: 8, reserved: 3, version: 2 });
  });

  it('deleteForIdentity: events / reservations / balance deleted, lots → owner-less shells, aliases kept, B untouched, counters', async () => {
    const db = new FakeFirestore();
    const { ledger, adA, buyA, r2, buyB, rB } = await seed(db);
    const bBefore = ownedBy(db, B);
    const aliasesBefore = JSON.stringify(inCollection(db, 'energySourceAliases'));
    expect(inCollection(db, 'energySourceAliases')).toHaveLength(3);

    const repo = new FirestoreAccountDeletionRepository(db as unknown as Firestore, null, null);
    const receipt = await repo.deleteForIdentity(A);
    expect(receipt).toMatchObject({ status: 'accepted', deletedDocuments: 8, anonymizedCommerceRecords: 2 });
    expect(db.docs.get(receiptPath(A))?.status).toBe('accepted');

    // Nothing of A carries its identity any more.
    expect(ownedBy(db, A)).toBe('[]');
    expect(db.docs.has(`energyBalances/${balanceId(A)}`)).toBe(false);
    expect(inCollection(db, 'energyReservations').map(([, d]) => d.identityKey)).toEqual([B]);
    expect(new Set(inCollection(db, 'energyEvents').map(([, d]) => d.identityKey))).toEqual(new Set([B]));

    const adShell = parseRetiredLot(db.docs.get(`energyLots/${adA.lotId}`), adA.lotId);
    const buyShell = parseRetiredLot(db.docs.get(`energyLots/${buyA.lotId}`), buyA.lotId);
    expect(adShell).toMatchObject({ identityKey: null, ownerRemoved: true, amount: 3, committed: 3, forfeited: 0, remaining: 0, reserved: 0 });
    expect(buyShell).toMatchObject({ identityKey: null, ownerRemoved: true, amount: 7, committed: 1, forfeited: 6, remaining: 0, reserved: 0 });
    for (const shell of [adShell, buyShell]) {
      expect(shell.committed + shell.revoked + shell.forfeited).toBe(shell.amount);
      const keys = Object.keys(db.docs.get(`energyLots/${shell.lotId}`)!);
      expect(keys.some((k) => /owner(Hash|History)|previous/i.test(k))).toBe(false);
    }
    expect(JSON.stringify(inCollection(db, 'energySourceAliases'))).toBe(aliasesBefore);

    // B untouched, still consistent.
    expect(ownedBy(db, B)).toBe(bBefore);
    expect(await ledger.verifyInvariants(B, { lotIds: [buyB.lotId], reservationIds: [rB.reservationId] }))
      .toMatchObject({ ok: true, available: 8, reserved: 3 });

    // Repeat: accepted receipt answered again, re-sweep finds nothing (idempotent).
    const after = snapshot(db);
    const again = await repo.deleteForIdentity(A);
    expect(again).toMatchObject({ receiptId: receipt.receiptId, status: 'accepted', completedAt: receipt.completedAt });
    expect(snapshot(db)).toBe(after);

    // Late finalize / refund while the barrier exists → AccountDeletedError, no write.
    expect(await code(ledger.commit({ identityKey: A, reservationId: r2.reservationId }))).toBe('account_deleted');
    expect(await code(ledger.release({ identityKey: A, reservationId: r2.reservationId }))).toBe('account_deleted');
    expect(snapshot(db)).toBe(after);

    // After the receipt TTL: the reservation is gone → not_found, and no balance is created.
    db.docs.delete(receiptPath(A));
    const ttl = snapshot(db);
    expect(await code(ledger.commit({ identityKey: A, reservationId: r2.reservationId }))).toBe('not_found');
    expect(await code(ledger.release({ identityKey: A, reservationId: r2.reservationId }))).toBe('not_found');
    expect(db.docs.has(`energyBalances/${balanceId(A)}`)).toBe(false);
    expect(await ledger.getBalance(A)).toEqual({ available: 0, reserved: 0, version: 0 });
    // The shell blocks a second grant of the same store transaction (not corrupt).
    expect(await code(ledger.credit(await src(A, 'purchase', 'token-a', 7, 'order-a')))).toBe('source_owned_by_other');
    expect(await code(ledger.credit(await src(B, 'purchase', 'token-a', 7)))).toBe('source_owned_by_other');
    expect(await code(ledger.credit(await src(A, 'ad_reward', 'ssv-a', 3)))).toBe('source_owned_by_other');
    // Same store order under a new token still hits the kept alias.
    expect(await code(ledger.credit(await src(A, 'purchase', 'token-a2', 7, 'order-a')))).toBe('source_alias_conflict');
    expect(snapshot(db)).toBe(ttl);
  });

  it('sweep partial failure propagates (receipt stays deleting) and the retry completes', async () => {
    const db = new FakeFirestore();
    const { adA, buyA } = await seed(db);
    const bBefore = ownedBy(db, B);
    let fail = true;
    db.failCommit = (paths) => {
      if (fail && paths.some((p) => p.startsWith('energyLots/'))) { fail = false; return true; }
      return false;
    };
    const repo = new FirestoreAccountDeletionRepository(db as unknown as Firestore, null, null);
    await expect(repo.deleteForIdentity(A)).rejects.toThrow('injected_tx_failure');
    expect(db.docs.get(receiptPath(A))?.status).toBe('deleting');
    // Events / reservations were already removed; the lots still belong to A.
    expect(db.docs.get(`energyLots/${adA.lotId}`)?.identityKey).toBe(A);
    expect(db.docs.has(`energyBalances/${balanceId(A)}`)).toBe(true);

    const receipt = await repo.deleteForIdentity(A);
    expect(receipt.status).toBe('accepted');
    expect(ownedBy(db, A)).toBe('[]');
    expect(parseRetiredLot(db.docs.get(`energyLots/${buyA.lotId}`), buyA.lotId).forfeited).toBe(6);
    expect(ownedBy(db, B)).toBe(bBefore);
  });

  it('sweepOwnerEnergyRecords: order, idempotency, no transaction without energy data, foreign rows ignored', async () => {
    const db = new FakeFirestore();
    await seed(db);
    // A foreign event that merely mentions A elsewhere is not an owner row.
    db.docs.set('energyEvents/foreign', { schemaVersion: 1, action: 'credit', identityKey: B, note: A });
    const store = db as unknown as CommerceSweepStore;
    const writes: string[] = [];
    db.failCommit = (paths) => { writes.push(...paths.map((p) => p.slice(0, p.indexOf('/')))); return false; };
    const first = await sweepOwnerEnergyRecords(store, A, () => 42);
    expect(first).toEqual({ deletedDocuments: 8, anonymizedRecords: 2 });
    const order = writes.filter((c, i) => c !== writes[i - 1]);
    expect(order).toEqual(['energyEvents', 'energyReservations', 'energyLots', 'energyBalances']);
    expect(db.docs.has('energyEvents/foreign')).toBe(true);
    for (const [, d] of inCollection(db, 'energyLots')) {
      if (d.identityKey === null) expect(d.ownerRemovedAtMs).toBe(42);
    }
    const tx = db.transactions;
    expect(await sweepOwnerEnergyRecords(store, A)).toEqual({ deletedDocuments: 0, anonymizedRecords: 0 });
    expect(await sweepOwnerEnergyRecords(store, 'sub:never-had-energy')).toEqual({ deletedDocuments: 0, anonymizedRecords: 0 });
    expect(db.transactions).toBe(tx);
    await expect(sweepOwnerEnergyRecords(store, ' ')).rejects.toThrow('energy_sweep_owner_required');
  });

  it('corrupt owned lot stops the sweep (no silent drop); corrupt shell is corrupt_state on credit', async () => {
    const db = new FakeFirestore();
    const { ledger, buyA } = await seed(db);
    const path = `energyLots/${buyA.lotId}`;
    const good = db.docs.get(path)!;
    db.docs.set(path, { ...good, remaining: 99 });
    await expect(sweepOwnerEnergyRecords(db as unknown as CommerceSweepStore, A)).rejects.toMatchObject({ code: 'corrupt_state' });
    expect(db.docs.get(path)?.identityKey).toBe(A);
    db.docs.set(path, good);
    await sweepOwnerEnergyRecords(db as unknown as CommerceSweepStore, A);
    db.docs.set(path, { ...db.docs.get(path)!, previousOwnerHash: 'x'.repeat(64) });
    expect(await code(ledger.credit(await src(B, 'purchase', 'token-a', 7)))).toBe('corrupt_state');
  });

  it('transaction failure on credit → unavailable with no partial write; retry succeeds once', async () => {
    const db = new FakeFirestore();
    const ledger = ledgerOn(db);
    let fail = true;
    db.failCommit = (paths) => {
      if (fail && paths.some((p) => p.startsWith('energySourceAliases/'))) { fail = false; return true; }
      return false;
    };
    const source = await src(A, 'purchase', 'token-retry', 7, 'order-retry');
    expect(await code(ledger.credit(source))).toBe('unavailable');
    expect(db.docs.size).toBe(0);
    expect(await ledger.credit(source)).toMatchObject({ created: true });
    expect(await ledger.credit(source)).toMatchObject({ created: false });
    expect(await ledger.getBalance(A)).toEqual({ available: 7, reserved: 0, version: 1 });
  });

  it('lot schema: strict v1 still parses (rewritten as v2); malformed v1 / v2 are corrupt', async () => {
    const db = new FakeFirestore();
    const ledger = ledgerOn(db);
    const { lotId } = await ledger.credit(await src(A, 'purchase', 'token-v1', 7));
    const path = `energyLots/${lotId}`;
    const v2 = db.docs.get(path)!;
    const { forfeited: _f, ownerRemoved: _o, ...rest } = v2;
    db.docs.set(path, { ...rest, schemaVersion: 1 });
    const r = await ledger.reserve({ identityKey: A, operationId: 'op-v1', amount: 3 });
    expect(db.docs.get(path)).toMatchObject({ schemaVersion: 2, forfeited: 0, ownerRemoved: false, remaining: 4, reserved: 3 });
    await ledger.release({ identityKey: A, reservationId: r.reservationId });
    for (const broken of [
      { ...rest, schemaVersion: 1, forfeited: 0 },
      { ...v2, ownerRemoved: undefined },
      { ...v2, forfeited: 1, remaining: 6 },
      { ...v2, schemaVersion: 3 },
    ]) {
      db.docs.set(path, broken);
      expect(await code(ledger.reserve({ identityKey: A, operationId: 'op-broken', amount: 1 }))).toBe('corrupt_state');
    }
  });
});

/** MOCK optimistic store: read versions are checked at commit; a hook may interleave a foreign write. */
class OptimisticStore implements FirestoreLike {
  readonly data = new Map<string, Doc>();
  private readonly versions = new Map<string, number>();
  interleave: (() => void) | null = null;
  attempts = 0;

  put(path: string, value: Doc) {
    this.data.set(path, value);
    this.versions.set(path, (this.versions.get(path) ?? 0) + 1);
  }

  collection(name: string) {
    return { doc: (id: string) => ({ path: `${name}/${id}`, get: async () => this.snap(`${name}/${id}`) }) };
  }

  private snap(path: string) {
    const value = this.data.get(path);
    return { exists: value !== undefined, data: () => (value ? { ...value } : undefined) };
  }

  async runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    for (;;) {
      this.attempts += 1;
      const read = new Map<string, number>();
      const writes: Array<[string, Doc]> = [];
      const p = (ref: unknown) => (ref as { path: string }).path;
      const result = await fn({
        get: async (ref) => { read.set(p(ref), this.versions.get(p(ref)) ?? 0); return this.snap(p(ref)); },
        set: (ref, value) => { writes.push([p(ref), { ...value }]); },
        update: () => { throw new Error('update_not_used'); },
        delete: () => { throw new Error('delete_not_used'); },
      });
      const hook = this.interleave;
      this.interleave = null;
      hook?.();
      if ([...read].some(([path, v]) => (this.versions.get(path) ?? 0) !== v)) continue;
      for (const [path, value] of writes) this.put(path, value);
      return result;
    }
  }
}

describe('D-206 MOCK concurrency — credit / reserve vs deletion barrier (not real Firestore evidence)', () => {
  it('barrier committed between the reads and the commit of a credit → re-run sees it, nothing written', async () => {
    const store = new OptimisticStore();
    const ledger = ledgerOn(store);
    store.interleave = () => store.put(receiptPath(A), { status: 'deleting' });
    expect(await code(ledger.credit(await src(A, 'purchase', 'token-race', 7)))).toBe('account_deleted');
    expect(store.attempts).toBe(2);
    expect([...store.data.keys()]).toEqual([receiptPath(A)]);
  });

  it('barrier committed between the reads and the commit of a reserve → re-run sees it, balance unchanged', async () => {
    const store = new OptimisticStore();
    const ledger = ledgerOn(store);
    await ledger.credit(await src(A, 'ad_reward', 'ssv-race', 3));
    const before = JSON.stringify([...store.data.entries()].sort());
    store.interleave = () => store.put(receiptPath(A), { status: 'deleting' });
    expect(await code(ledger.reserve({ identityKey: A, operationId: 'op-race', amount: 2 }))).toBe('account_deleted');
    store.data.delete(receiptPath(A));
    expect(JSON.stringify([...store.data.entries()].sort())).toBe(before);
  });
});
