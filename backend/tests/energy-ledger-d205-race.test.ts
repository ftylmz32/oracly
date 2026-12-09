/**
 * D-205 — energy ledger: concurrency (MOCK), transaction failure, corrupt
 * data fail-closed, fail-closed factory and static source guards.
 *
 * MOCK — the race test uses a local optimistic store that imitates Firestore's
 * read-version conflict + re-run model. It is NOT evidence of real Firestore
 * race behaviour (no emulator, no production).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { createEnergyLedger, FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import { EnergyLedgerError } from '../src/energy/energy-ledger-errors.js';
import { balanceId, reservationIdFor } from '../src/energy/energy-ledger-model.js';
import { androidAccountTag } from '../src/billing/fortune-account-tag.js';
import type { EnergyCatalog } from '../src/energy/energy-catalog.js';
import type { VerifiedEnergySource } from '../src/energy/energy-source.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';
// D-208 fixture: injectable (TEST-branded) constructors from the test-only entry point.
import { createPlayEnergyVerifier, createSsvEnergyVerifier } from '../src/energy/verifiers/testing/energy-test-verifiers.js';

// D-207: Play sources need identityKey = identityKeyFromSubject(subject).
const SUBJECT_A = 'energy-test-identity-a';
const SUBJECT_B = 'energy-test-identity-b';
const A = identityKeyFromSubject(SUBJECT_A);
const B = identityKeyFromSubject(SUBJECT_B);
const SUBJECTS = new Map<string, string>([[A, SUBJECT_A], [B, SUBJECT_B]]);

/** D-206 — SYNTHETIC catalog + verification results; credit needs a minted source. */
const catalog: EnergyCatalog = {
  resolve: (_kind, key) => {
    const m = /^synthetic[.-](?:energy|unit)[.-](\d+)$/.exec(key);
    return m ? Number(m[1]) : null;
  },
};
/** D-207: real boundaries with FAKE Play lookup / SSV signature + claim + attempt (no live call). */
async function src(identityKey: string, source: 'purchase' | 'ad_reward', ref: string, amount: number): Promise<VerifiedEnergySource> {
  const subject = SUBJECTS.get(identityKey) ?? '';
  const productId = `synthetic.energy.${amount}`;
  const decision = source === 'purchase'
    ? (await createPlayEnergyVerifier({
      lookup: {
        getProductPurchase: async () => ({
          status: 'ok',
          body: { productId, purchaseState: 0, consumptionState: 0, obfuscatedExternalAccountId: androidAccountTag(subject || 'unbound-subject') },
        }),
      },
      packageName: 'app.synthetic.energy',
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
  if (!('ok' in decision)) throw new Error(`fixture_not_minted:${JSON.stringify(decision)}`);
  return decision.ok;
}
const clock = () => {
  let t = 1_700_000_000_000;
  return { now: () => new Date((t += 1000)) };
};

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof EnergyLedgerError ? e.code : `other:${String(e)}`;
  }
}

/** MOCK optimistic store: N first attempts all finish their reads before any commits. */
class RacingStore implements FirestoreLike {
  readonly data = new Map<string, Record<string, unknown>>();
  private readonly versions = new Map<string, number>();
  attempts = 0;
  private gate: { expected: number; arrived: number; open: Promise<void>; release: () => void } | null = null;

  armRace(expected: number) {
    let release = () => {};
    const open = new Promise<void>((r) => { release = r; });
    this.gate = { expected, arrived: 0, open, release };
  }

  collection(name: string) {
    return {
      doc: (id: string) => {
        const path = `${name}/${id}`;
        return { path, get: async () => this.snap(path) };
      },
    };
  }

  private snap(path: string) {
    const value = this.data.get(path);
    return { exists: value !== undefined, data: () => (value ? structuredClone(value) : undefined) };
  }

  async runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    for (;;) {
      this.attempts += 1;
      const read = new Map<string, number>();
      const writes: Array<[string, Record<string, unknown>]> = [];
      const pathOf = (ref: unknown) => (ref as { path: string }).path;
      const tx: FirestoreTransactionLike = {
        get: async (ref) => {
          read.set(pathOf(ref), this.versions.get(pathOf(ref)) ?? 0);
          return this.snap(pathOf(ref));
        },
        set: (ref, value) => { writes.push([pathOf(ref), structuredClone(value)]); },
        update: () => { throw new Error('update_not_used'); },
        delete: () => { throw new Error('delete_not_used'); },
      };
      const gate = this.gate;
      let result: T;
      try {
        result = await fn(tx);
      } finally {
        if (gate) {
          gate.arrived += 1;
          if (gate.arrived === gate.expected) { this.gate = null; gate.release(); }
          await gate.open;
        }
      }
      const conflict = [...read].some(([p, v]) => (this.versions.get(p) ?? 0) !== v);
      if (conflict) continue;
      for (const [p, v] of writes) {
        this.data.set(p, v);
        this.versions.set(p, (this.versions.get(p) ?? 0) + 1);
      }
      return result;
    }
  }
}

describe('D-205 energy ledger — concurrency, failure, corruption', () => {
  it('4 MOCK concurrent spend: two parallel reserves exceeding the balance → one wins, one insufficient', async () => {
    const store = new RacingStore();
    const ledger = new FirestoreEnergyLedger(store, clock());
    await ledger.credit(await src(A, 'purchase', 'p-1', 11));
    store.armRace(2);
    const attemptsBefore = store.attempts;
    const results = await Promise.all([
      code(ledger.reserve({ identityKey: A, operationId: 'op-1', amount: 7 })),
      code(ledger.reserve({ identityKey: A, operationId: 'op-2', amount: 7 })),
    ]);
    expect(results.sort()).toEqual(['insufficient_energy', 'ok']);
    expect(store.attempts - attemptsBefore).toBe(3); // the loser was re-run once after a conflict
    expect(await ledger.getBalance(A)).toEqual({ available: 4, reserved: 7, version: 2 });
    const report = await ledger.verifyInvariants(A, {
      reservationIds: [reservationIdFor(A, 'op-1'), reservationIdFor(A, 'op-2')].filter((id) => store.data.has(`energyReservations/${id}`)),
    });
    expect(report).toMatchObject({ ok: true, available: 4, reserved: 7 });
    expect([...store.data.keys()].filter((k) => k.startsWith('energyEvents/'))).toHaveLength(2);
  });

  it('4b MOCK concurrent duplicate reserve (same operationId) charges once', async () => {
    const store = new RacingStore();
    const ledger = new FirestoreEnergyLedger(store, clock());
    await ledger.credit(await src(A, 'ad_reward', 'ssv-1', 11));
    store.armRace(2);
    const [x, y] = await Promise.all([
      ledger.reserve({ identityKey: A, operationId: 'op-dup', amount: 7 }),
      ledger.reserve({ identityKey: A, operationId: 'op-dup', amount: 7 }),
    ]);
    expect(x.reservationId).toBe(y.reservationId);
    expect([x.replayed, y.replayed].sort()).toEqual([false, true]);
    expect(await ledger.getBalance(A)).toEqual({ available: 4, reserved: 7, version: 2 });
  });

  it('10 transaction failure: injected error → unavailable, no partial write', async () => {
    const inner = new MemoryDocumentStore();
    let failOn: string | null = null;
    const store: FirestoreLike = {
      collection: (n) => inner.collection(n),
      runTransaction: (fn) => inner.runTransaction((tx) => fn({
        get: (r) => tx.get(r),
        set: (r, d) => {
          if (failOn && (r as { path: string }).path.startsWith(failOn)) throw Object.assign(new Error('boom'), { code: 14 });
          return tx.set(r, d);
        },
        update: (r, d) => tx.update(r, d),
        delete: (r) => tx.delete(r),
      })),
    };
    const ledger = new FirestoreEnergyLedger(store, clock());
    await ledger.credit(await src(A, 'purchase', 'p-1', 11));
    const r = await ledger.reserve({ identityKey: A, operationId: 'op-1', amount: 3 });
    const before = JSON.stringify([...inner.docs.entries()].sort());
    failOn = 'energyEvents/';
    expect(await code(ledger.credit(await src(A, 'purchase', 'p-2', 7)))).toBe('unavailable');
    expect(await code(ledger.reserve({ identityKey: A, operationId: 'op-2', amount: 3 }))).toBe('unavailable');
    expect(await code(ledger.commit({ identityKey: A, reservationId: r.reservationId }))).toBe('unavailable');
    expect(await code(ledger.release({ identityKey: A, reservationId: r.reservationId }))).toBe('unavailable');
    expect(JSON.stringify([...inner.docs.entries()].sort())).toBe(before);

    const aborted: FirestoreLike = {
      collection: (n) => inner.collection(n),
      runTransaction: () => Promise.reject(Object.assign(new Error('10 ABORTED'), { code: 10 })),
    };
    const l2 = new FirestoreEnergyLedger(aborted, clock());
    expect(await code(l2.reserve({ identityKey: A, operationId: 'op-3', amount: 3 }))).toBe('unavailable');
    const brokenRead: FirestoreLike = {
      collection: () => ({ doc: () => ({ get: () => Promise.reject(new Error('read failed')) }) }),
      runTransaction: (fn) => inner.runTransaction(fn),
    };
    expect(await code(new FirestoreEnergyLedger(brokenRead, clock()).getBalance(A))).toBe('unavailable');
    expect(JSON.stringify([...inner.docs.entries()].sort())).toBe(before);
  });

  it('12 corrupt data → corrupt_state, never masked to 0', async () => {
    const corruptBalance: Array<(d: Record<string, unknown>) => void> = [
      (d) => { delete d.available; },
      (d) => { d.available = '7'; },
      (d) => { d.reserved = Number.NaN; },
      (d) => { d.available = 1.5; },
      (d) => { d.identityKey = B; },
      (d) => { d.schemaVersion = 2; },
      (d) => { d.version = 0; },
      (d) => { d.openLots = 'x'; },
      (d) => { d.openLots = [...(d.openLots as unknown[]), ...(d.openLots as unknown[])]; },
      (d) => { d.openLots = [...(d.openLots as unknown[])].reverse(); },
    ];
    for (const mutate of corruptBalance) {
      const store = new MemoryDocumentStore();
      const ledger = new FirestoreEnergyLedger(store, clock());
      await ledger.credit(await src(A, 'purchase', 'p-1', 7));
      await ledger.credit(await src(A, 'ad_reward', 'a-1', 3));
      const path = `energyBalances/${balanceId(A)}`;
      const doc = structuredClone(store.docs.get(path)!);
      mutate(doc);
      store.docs.set(path, doc);
      expect(await code(ledger.getBalance(A))).toBe('corrupt_state');
      expect(await code(ledger.reserve({ identityKey: A, operationId: 'op-1', amount: 3 }))).toBe('corrupt_state');
    }

    const lotCases: Array<(d: Record<string, unknown>) => void> = [
      (d) => { d.amount = 13; },
      (d) => { d.remaining = '7'; },
      (d) => { d.identityKey = B; },
      (d) => { d.source = 'gem_conversion'; },
      (d) => { d.expiresAtMs = 1; },
      (d) => { d.pendingRevocation = true; },
    ];
    for (const mutate of [...lotCases, null]) {
      const store = new MemoryDocumentStore();
      const ledger = new FirestoreEnergyLedger(store, clock());
      const { lotId } = await ledger.credit(await src(A, 'purchase', 'p-1', 7));
      if (mutate) {
        const doc = structuredClone(store.docs.get(`energyLots/${lotId}`)!);
        mutate(doc);
        store.docs.set(`energyLots/${lotId}`, doc);
      } else {
        store.docs.delete(`energyLots/${lotId}`); // balance points to a missing lot
      }
      const before = JSON.stringify([...store.docs.entries()].sort());
      expect(await code(ledger.reserve({ identityKey: A, operationId: 'op-1', amount: 3 }))).toBe('corrupt_state');
      expect(JSON.stringify([...store.docs.entries()].sort())).toBe(before);
    }

    const resCases: Array<(d: Record<string, unknown>) => void> = [
      (d) => { d.allocations = [{ ...(d.allocations as Array<Record<string, unknown>>)[0], amount: 2 }]; },
      (d) => { d.state = 'held_unknown'; },
      (d) => { d.amount = '3'; },
      (d) => { d.settledAtMs = 5_000; },
    ];
    for (const mutate of resCases) {
      const store = new MemoryDocumentStore();
      const ledger = new FirestoreEnergyLedger(store, clock());
      await ledger.credit(await src(A, 'purchase', 'p-1', 7));
      const r = await ledger.reserve({ identityKey: A, operationId: 'op-1', amount: 3 });
      const path = `energyReservations/${r.reservationId}`;
      const doc = structuredClone(store.docs.get(path)!);
      mutate(doc);
      store.docs.set(path, doc);
      expect(await code(ledger.commit({ identityKey: A, reservationId: r.reservationId }))).toBe('corrupt_state');
      expect(await code(ledger.release({ identityKey: A, reservationId: r.reservationId }))).toBe('corrupt_state');
      expect(await code(ledger.reserve({ identityKey: A, operationId: 'op-1', amount: 3 }))).toBe('corrupt_state');
    }
  });

  it('no Firestore → fail-closed ledger (unavailable, never a zero balance)', async () => {
    const ledger = createEnergyLedger(null, clock());
    expect(ledger.mode).toBe('fail_closed');
    expect(await code(ledger.getBalance(A))).toBe('unavailable');
    expect(await code(ledger.credit(await src(A, 'purchase', 'p', 7)))).toBe('unavailable');
    expect(await code(ledger.reserve({ identityKey: A, operationId: 'op', amount: 3 }))).toBe('unavailable');
    expect(await code(ledger.commit({ identityKey: A, reservationId: 'a'.repeat(64) }))).toBe('unavailable');
    expect(await code(ledger.release({ identityKey: A, reservationId: 'a'.repeat(64) }))).toBe('unavailable');
    expect(createEnergyLedger(new MemoryDocumentStore(), clock()).mode).toBe('enforced');
  });

  it('static: no direct SDK client and no commercial pilot constants in src/energy', () => {
    const dir = new URL('../src/energy/', import.meta.url);
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const file of files) {
      const source = readFileSync(new URL(file, dir), 'utf8');
      expect(source, file).not.toMatch(/new\s+Firestore\b/);
      expect(source, file).not.toMatch(/@google-cloud\/firestore/);
      const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(code, file).not.toMatch(/(?<![\w.])(20|5)(?![\w.])/);
      for (const m of code.matchAll(/export\s+const\s+(\w+)/g)) {
        expect(m[1], file).not.toMatch(/PILOT|PRICE|COST|PACK|REWARD_AMOUNT|PER_AD|PER_READING|DAILY/);
      }
      expect(source.includes('\r\n'), `${file} must use LF`).toBe(false);
    }
  });
});
