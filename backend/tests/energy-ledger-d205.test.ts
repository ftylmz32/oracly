/**
 * D-205 — energy ledger (local infrastructure only, not wired to any flow).
 *
 * All amounts here are SYNTHETIC fixtures (7, 3, 11, 13 ...), not product
 * values. MemoryDocumentStore serializes transactions; it proves atomicity of
 * one transaction (buffered writes, nothing on throw) but NOT concurrency —
 * see energy-ledger-d205-race.test.ts for the (mock) race test.
 *
 * D-206 — `credit` only accepts a VerifiedEnergySource minted by
 * energy-source.ts; `src()` builds one through the real adapters from a
 * SYNTHETIC verification result and a SYNTHETIC catalog (no live store / SSV).
 * D-207: fixture only — results pass through the boundary modules in
 * src/energy/verifiers/ with FAKE lookup / signature / claim verifiers.
 */
import { describe, expect, it } from 'vitest';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import {
  ACCOUNT_DELETION_RECEIPTS,
  AccountDeletedError,
  accountDeletionReceiptId,
} from '../src/account/deletion-barrier.js';
import { androidAccountTag } from '../src/billing/fortune-account-tag.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import { EnergyLedgerError } from '../src/energy/energy-ledger-errors.js';
import { balanceId, eventIdFor, lotIdFor, reservationIdFor } from '../src/energy/energy-ledger-model.js';
import type { EnergyCatalog } from '../src/energy/energy-catalog.js';
import type { EnergySourceDecision, VerifiedEnergySource } from '../src/energy/energy-source.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';
// D-208 fixture: injectable (TEST-branded) constructors from the test-only entry point.
import { createPlayEnergyVerifier, createSsvEnergyVerifier } from '../src/energy/verifiers/testing/energy-test-verifiers.js';

// D-207: Play sources need identityKey = identityKeyFromSubject(subject).
const SUBJECT_A = 'energy-test-identity-a';
const SUBJECT_B = 'energy-test-identity-b';
const A = identityKeyFromSubject(SUBJECT_A);
const B = identityKeyFromSubject(SUBJECT_B);
const SUBJECTS = new Map<unknown, string>([[A, SUBJECT_A], [B, SUBJECT_B]]);
const PKG = 'app.synthetic.energy';

/** SYNTHETIC catalog: `synthetic.energy.<n>` / `synthetic-unit-<n>` → n units. */
const catalog: EnergyCatalog = {
  resolve: (_kind, key) => {
    const m = /^synthetic[.-](?:energy|unit)[.-](\d+)$/.exec(key);
    return m ? Number(m[1]) : null;
  },
};

/**
 * D-207: SYNTHETIC Play purchase through the real boundary with a FAKE lookup
 * (no Play call). The response omits packageName (ProductPurchase has none).
 */
async function playDecisionWith(identityKey: unknown, ref: unknown, productId: string, cat: EnergyCatalog, orderId?: string): Promise<EnergySourceDecision> {
  const subject = SUBJECTS.get(identityKey) ?? '';
  const verifier = createPlayEnergyVerifier({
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
    catalog: cat,
  });
  return (await verifier.verify({ identityKey: identityKey as string, authSubject: subject, productId, purchaseToken: ref as string })).decision;
}

function playDecision(identityKey: string, ref: unknown, amount: unknown): Promise<EnergySourceDecision> {
  return playDecisionWith(identityKey, ref, 'synthetic.energy.amount', { resolve: () => amount as number });
}

/** D-207: SYNTHETIC SSV callback through the real boundary with FAKE signature / claim / attempt. */
async function ssvDecision(identityKey: string, ref: string, amount: number, cat: EnergyCatalog): Promise<EnergySourceDecision> {
  const attemptId = `att-${ref.trim()}`;
  const verifier = createSsvEnergyVerifier({
    signatureVerifier: { verify: async () => true },
    claimVerifier: { verify: () => ({ purpose: 'energy', owner: identityKey, attempt: attemptId }) },
    attempts: { load: async () => ({ id: attemptId, identityKey, consumed: false }) },
    nowMs: () => 1_700_000_000_000,
    catalog: cat,
  });
  const rawUrl = `/v1/ads/energy-ssv?ad_unit=synthetic-unit-${amount}&custom_data=synthetic-claim`
    + `&transaction_id=${ref}&signature=synthetic&key_id=1`;
  return (await verifier.verify({ rawUrl })).decision;
}

/** Mints a verified source through the real boundaries + adapters (synthetic inputs only). */
async function src(identityKey: string, source: 'purchase' | 'ad_reward', ref: string, amount: number): Promise<VerifiedEnergySource> {
  const decision = source === 'purchase'
    ? await playDecisionWith(identityKey, ref, `synthetic.energy.${amount}`, catalog)
    : await ssvDecision(identityKey, ref, amount, catalog);
  if (!('ok' in decision)) throw new Error(`fixture_not_minted:${JSON.stringify(decision)}`);
  return decision.ok;
}

const playRef = (token: string) => `play\0${PKG}\0${token}`;

function setup() {
  const store = new MemoryDocumentStore();
  let t = 1_700_000_000_000;
  const ledger = new FirestoreEnergyLedger(store, { now: () => new Date((t += 1000)) });
  return { store, ledger };
}

const snapshot = (store: MemoryDocumentStore) => JSON.stringify([...store.docs.entries()].sort());
const balancePath = (key: string) => `energyBalances/${balanceId(key)}`;
const countIn = (store: MemoryDocumentStore, prefix: string) =>
  [...store.docs.keys()].filter((k) => k.startsWith(`${prefix}/`)).length;

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof EnergyLedgerError) return e.code;
    if (e instanceof AccountDeletedError) return 'account_deleted';
    return `other:${String(e)}`;
  }
}

function markDeleted(store: MemoryDocumentStore, key: string) {
  store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(key)}`, { status: 'deleting' });
}

describe('D-205 energy ledger', () => {
  it('1 repeated credit: one lot, created:false, different amount → replay_mismatch', async () => {
    const { store, ledger } = setup();
    const first = await ledger.credit(await src(A, 'purchase', 'store-tx-1', 7));
    expect(first).toEqual({ lotId: lotIdFor('purchase', playRef('store-tx-1')), created: true });
    const before = snapshot(store);
    const again = await ledger.credit(await src(A, 'purchase', ' store-tx-1 ', 7));
    expect(again).toEqual({ lotId: first.lotId, created: false });
    expect(snapshot(store)).toBe(before);
    expect(countIn(store, 'energyLots')).toBe(1);
    expect(await ledger.getBalance(A)).toEqual({ available: 7, reserved: 0, version: 1 });
    expect(await code(ledger.credit(await src(A, 'purchase', 'store-tx-1', 11))))
      .toBe('replay_mismatch');
    expect(snapshot(store)).toBe(before);
  });

  it('2 repeated spend: same operationId → same reservation, charged once; commit/release idempotent', async () => {
    const { store, ledger } = setup();
    await ledger.credit(await src(A, 'purchase', 'p-1', 11));
    const r1 = await ledger.reserve({ identityKey: A, operationId: 'op-1', amount: 3 });
    const r1b = await ledger.reserve({ identityKey: A, operationId: 'op-1', amount: 3 });
    expect(r1).toEqual({ reservationId: reservationIdFor(A, 'op-1'), state: 'reserved', replayed: false });
    expect(r1b).toEqual({ ...r1, replayed: true });
    expect(await ledger.getBalance(A)).toEqual({ available: 8, reserved: 3, version: 2 });
    expect(await ledger.commit({ identityKey: A, reservationId: r1.reservationId })).toMatchObject({ state: 'committed', replayed: false });
    expect(await ledger.commit({ identityKey: A, reservationId: r1.reservationId })).toMatchObject({ state: 'committed', replayed: true });
    expect(await ledger.getBalance(A)).toEqual({ available: 8, reserved: 0, version: 3 });

    const r2 = await ledger.reserve({ identityKey: A, operationId: 'op-2', amount: 3 });
    expect(await ledger.release({ identityKey: A, reservationId: r2.reservationId })).toMatchObject({ state: 'released', replayed: false });
    expect(await ledger.release({ identityKey: A, reservationId: r2.reservationId })).toMatchObject({ state: 'released', replayed: true });
    const afterRelease = await ledger.getBalance(A);
    expect(afterRelease).toEqual({ available: 8, reserved: 0, version: 5 });
    const before = snapshot(store);
    // A released reservation is final: replaying it does NOT reserve again.
    expect(await ledger.reserve({ identityKey: A, operationId: 'op-2', amount: 3 }))
      .toEqual({ reservationId: r2.reservationId, state: 'released', replayed: true });
    expect(await code(ledger.reserve({ identityKey: A, operationId: 'op-2', amount: 7 }))).toBe('replay_mismatch');
    expect(snapshot(store)).toBe(before);
  });

  it('3 insufficient balance: nothing written, version unchanged', async () => {
    const { store, ledger } = setup();
    await ledger.credit(await src(A, 'ad_reward', 'ssv-1', 3));
    const before = snapshot(store);
    expect(await code(ledger.reserve({ identityKey: A, operationId: 'op-big', amount: 7 }))).toBe('insufficient_energy');
    expect(snapshot(store)).toBe(before);
    expect(await ledger.getBalance(A)).toEqual({ available: 3, reserved: 0, version: 1 });
    expect(await code(ledger.reserve({ identityKey: B, operationId: 'op-x', amount: 3 }))).toBe('insufficient_energy');
    expect(snapshot(store)).toBe(before);
  });

  it('5 successful commit keeps invariants; spent lot leaves openLots', async () => {
    const { store, ledger } = setup();
    const ad = await ledger.credit(await src(A, 'ad_reward', 'ssv-1', 3));
    const buy = await ledger.credit(await src(A, 'purchase', 'p-1', 7));
    const r = await ledger.reserve({ identityKey: A, operationId: 'op-1', amount: 7 });
    await ledger.commit({ identityKey: A, reservationId: r.reservationId });
    expect(await ledger.getBalance(A)).toEqual({ available: 3, reserved: 0, version: 4 });
    expect(store.docs.get(`energyLots/${ad.lotId}`)).toMatchObject({ remaining: 0, reserved: 0, committed: 3 });
    expect(store.docs.get(`energyLots/${buy.lotId}`)).toMatchObject({ remaining: 3, reserved: 0, committed: 4 });
    const bal = store.docs.get(balancePath(A)) as { openLots: Array<{ lotId: string }> };
    expect(bal.openLots.map((e) => e.lotId)).toEqual([buy.lotId]);
    const report = await ledger.verifyInvariants(A, { lotIds: [ad.lotId, buy.lotId], reservationIds: [r.reservationId] });
    expect(report).toMatchObject({ ok: true, violations: [], available: 3, reserved: 0 });
  });

  it('6 release returns to the SAME lots in consumption order; committed cannot be released', async () => {
    const { store, ledger } = setup();
    const buy = await ledger.credit(await src(A, 'purchase', 'p-1', 7));
    const ad = await ledger.credit(await src(A, 'ad_reward', 'ssv-1', 3));
    const r = await ledger.reserve({ identityKey: A, operationId: 'op-1', amount: 7 });
    expect((store.docs.get(`energyReservations/${r.reservationId}`) as { allocations: unknown }).allocations)
      .toEqual([{ lotId: ad.lotId, amount: 3 }, { lotId: buy.lotId, amount: 4 }]);
    await ledger.release({ identityKey: A, reservationId: r.reservationId });
    expect(store.docs.get(`energyLots/${ad.lotId}`)).toMatchObject({ remaining: 3, reserved: 0, committed: 0 });
    expect(store.docs.get(`energyLots/${buy.lotId}`)).toMatchObject({ remaining: 7, reserved: 0, committed: 0 });
    const bal = store.docs.get(balancePath(A)) as { openLots: Array<{ lotId: string }> };
    expect(bal.openLots.map((e) => e.lotId)).toEqual([ad.lotId, buy.lotId]);
    expect(await ledger.getBalance(A)).toEqual({ available: 10, reserved: 0, version: 4 });

    const c = await ledger.reserve({ identityKey: A, operationId: 'op-2', amount: 3 });
    await ledger.commit({ identityKey: A, reservationId: c.reservationId });
    expect(await code(ledger.release({ identityKey: A, reservationId: c.reservationId }))).toBe('reservation_committed');
    expect(await code(ledger.commit({ identityKey: A, reservationId: r.reservationId }))).toBe('reservation_released');
    expect((await ledger.verifyInvariants(A, { reservationIds: [r.reservationId, c.reservationId] })).ok).toBe(true);
  });

  it('7 deleted account: every operation throws AccountDeletedError and writes nothing', async () => {
    const { store, ledger } = setup();
    await ledger.credit(await src(A, 'purchase', 'p-1', 11));
    const r = await ledger.reserve({ identityKey: A, operationId: 'op-1', amount: 3 });
    markDeleted(store, A);
    const before = snapshot(store);
    expect(await code(ledger.credit(await src(A, 'purchase', 'p-2', 7)))).toBe('account_deleted');
    expect(await code(ledger.credit(await src(A, 'purchase', 'p-1', 11)))).toBe('account_deleted');
    expect(await code(ledger.reserve({ identityKey: A, operationId: 'op-2', amount: 3 }))).toBe('account_deleted');
    expect(await code(ledger.commit({ identityKey: A, reservationId: r.reservationId }))).toBe('account_deleted');
    expect(await code(ledger.release({ identityKey: A, reservationId: r.reservationId }))).toBe('account_deleted');
    expect(await code(ledger.getBalance(A))).toBe('account_deleted');
    expect(snapshot(store)).toBe(before);
  });

  it('8 other user: foreign reservation → not_found, foreign sourceRef → source_owned_by_other', async () => {
    const { store, ledger } = setup();
    await ledger.credit(await src(B, 'purchase', 'ref-b', 7));
    const rB = await ledger.reserve({ identityKey: B, operationId: 'op-b', amount: 3 });
    const before = snapshot(store);
    expect(await code(ledger.commit({ identityKey: A, reservationId: rB.reservationId }))).toBe('not_found');
    expect(await code(ledger.release({ identityKey: A, reservationId: rB.reservationId }))).toBe('not_found');
    expect(await code(ledger.commit({ identityKey: A, reservationId: 'f'.repeat(64) }))).toBe('not_found');
    expect(await code(ledger.credit(await src(A, 'purchase', 'ref-b', 7))))
      .toBe('source_owned_by_other');
    // Same operationId under A is a different reservation (id derives from the owner).
    expect(reservationIdFor(A, 'op-b')).not.toBe(rB.reservationId);
    expect(snapshot(store)).toBe(before);
    expect(await ledger.getBalance(B)).toEqual({ available: 4, reserved: 3, version: 2 });
  });

  it('9 invalid source and input', async () => {
    const { store, ledger } = setup();
    // D-206: a hand-built credit input (any source, valid or not) is never a verified source.
    const credit = (source: unknown, sourceRef: unknown, amount: unknown, identityKey: unknown = A) =>
      code(ledger.credit({ identityKey, source, sourceRef, amount } as never));
    for (const source of ['free_grant', 'premium_grant', 'gem_conversion', 'admin_adjust', 'bogus', '', null, 'purchase', 'ad_reward']) {
      expect(await credit(source, 'r-1', 7)).toBe('invalid_source');
    }
    // D-206: reference / amount / identity are validated where the verified source is minted.
    const reason = (d: EnergySourceDecision) => ('rejected' in d ? d.reason : 'not_rejected');
    for (const ref of ['', '   ', 'x'.repeat(513), 'a\0b', 7, null]) {
      expect(reason(await playDecision(A, ref, 7))).toBe('invalid_token');
      expect(await credit('purchase', ref, 7)).toBe('invalid_source');
    }
    for (const amount of [0, -3, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '7']) {
      expect(reason(await playDecision(A, 'r-1', amount))).toBe('invalid_amount');
      expect(await code(ledger.reserve({ identityKey: A, operationId: 'op-1', amount } as never))).toBe('invalid_input');
    }
    expect(reason(await playDecision(A, 'r-1', null))).toBe('unknown_product');
    expect(await code(ledger.reserve({ identityKey: A, operationId: 'op-1', amount: null } as never))).toBe('invalid_input');
    for (const key of ['', ' a', 'a\0b', 'k'.repeat(513), 7]) {
      expect(reason(await playDecision(key as string, 'r-1', 7))).toBe('invalid_identity');
    }
    expect(await code(ledger.reserve({ identityKey: A, operationId: 'bad op/id', amount: 3 }))).toBe('invalid_input');
    expect(await code(ledger.commit({ identityKey: A, reservationId: 'abc' }))).toBe('invalid_input');
    expect(store.docs.size).toBe(0);
  });

  it('11 random operation sequence never goes negative; manual negative → corrupt_state', async () => {
    const { store, ledger } = setup();
    let seed = 13;
    const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648) % n);
    const open: string[] = [];
    const all: string[] = [];
    for (let i = 0; i < 300; i++) {
      const op = rand(4);
      if (op === 0) {
        await ledger.credit(await src(A, rand(2) ? 'purchase' : 'ad_reward', `s-${i}`, 1 + rand(13)));
      } else if (op === 1) {
        const c = await code(ledger.reserve({ identityKey: A, operationId: `op-${i}`, amount: 1 + rand(13) }).then((r) => {
          open.push(r.reservationId);
          all.push(r.reservationId);
        }));
        expect(['ok', 'insufficient_energy']).toContain(c);
      } else if (open.length > 0) {
        const id = open.splice(rand(open.length), 1)[0];
        if (op === 2) await ledger.commit({ identityKey: A, reservationId: id });
        else await ledger.release({ identityKey: A, reservationId: id });
      }
      const report = await ledger.verifyInvariants(A, { reservationIds: all });
      expect(report.violations).toEqual([]);
      expect(report.available).toBeGreaterThanOrEqual(0);
      expect(report.reserved).toBeGreaterThanOrEqual(0);
    }
    const doc = store.docs.get(balancePath(A))!;
    store.docs.set(balancePath(A), { ...doc, available: -1 });
    expect(await code(ledger.getBalance(A))).toBe('corrupt_state');
    expect(await code(ledger.reserve({ identityKey: A, operationId: 'op-neg', amount: 1 }))).toBe('corrupt_state');
  });

  it('consumption order: ad_reward first even when purchase is older; FIFO inside a class', async () => {
    const { store, ledger } = setup();
    await ledger.credit(await src(A, 'purchase', 'p-old', 7));
    const ad1 = await ledger.credit(await src(A, 'ad_reward', 'ssv-1', 3));
    const ad2 = await ledger.credit(await src(A, 'ad_reward', 'ssv-2', 3));
    const r = await ledger.reserve({ identityKey: A, operationId: 'op-1', amount: 4 });
    expect((store.docs.get(`energyReservations/${r.reservationId}`) as { allocations: unknown }).allocations)
      .toEqual([{ lotId: ad1.lotId, amount: 3 }, { lotId: ad2.lotId, amount: 1 }]);
  });

  it('same sourceRef under two sources → two lots; raw sourceRef never stored', async () => {
    const { store, ledger } = setup();
    const raw = 'raw-store-token-do-not-store';
    const p = await ledger.credit(await src(A, 'purchase', raw, 7));
    const a = await ledger.credit(await src(A, 'ad_reward', raw, 3));
    expect(p.lotId).not.toBe(a.lotId);
    expect(await ledger.getBalance(A)).toEqual({ available: 10, reserved: 0, version: 2 });
    expect(snapshot(store)).not.toContain(raw);
  });

  it('events are deterministic and not duplicated by replays', async () => {
    const { store, ledger } = setup();
    const lot = await ledger.credit(await src(A, 'purchase', 'p-1', 7));
    await ledger.credit(await src(A, 'purchase', 'p-1', 7));
    const r = await ledger.reserve({ identityKey: A, operationId: 'op-1', amount: 3 });
    await ledger.reserve({ identityKey: A, operationId: 'op-1', amount: 3 });
    await ledger.commit({ identityKey: A, reservationId: r.reservationId });
    await ledger.commit({ identityKey: A, reservationId: r.reservationId });
    expect(countIn(store, 'energyEvents')).toBe(3);
    for (const [subject, action] of [[lot.lotId, 'credit'], [r.reservationId, 'reserve'], [r.reservationId, 'commit']] as const) {
      expect(store.docs.has(`energyEvents/${eventIdFor(subject, action)}`)).toBe(true);
    }
  });
});
