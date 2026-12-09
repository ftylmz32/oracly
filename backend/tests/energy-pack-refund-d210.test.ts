/**
 * D-210 — energy pack refund / revoke (PO D-210 §3 / §10, economy R-1..R-8,
 * S1) — LOCAL ONLY.
 *
 * StrictStore is an in-memory, serialized, buffered-transaction stand-in that
 * REFUSES a transactional read after a write. It is NOT evidence of real
 * Firestore behaviour (no emulator, no production). The store refund lookup,
 * Play lookup / consume, Apple decoder and SSV verifiers are FAKES; ids and
 * amounts are SYNTHETIC. No real refund and no real balance is touched.
 */
import { describe, expect, it } from 'vitest';
import { ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId } from '../src/account/deletion-barrier.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { androidAccountTag } from '../src/billing/fortune-account-tag.js';
import { createEnergyCatalog } from '../src/energy/energy-catalog.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import {
  balanceId,
  ENERGY_STORE_DELIVERIES,
  ENERGY_STORE_REFUNDS,
  ENERGY_REVOKED_SOURCES,
  ENERGY_STORE_NOTICES,
  lotIdFor,
} from '../src/energy/energy-ledger-model.js';
import { sweepOwnerEnergyRecords } from '../src/energy/energy-owner-sweep.js';
import {
  createEnergyPackRefundProcessor,
  UNWIRED_ENERGY_REFUND_LOOKUP,
  type EnergyRefundLookupResult,
} from '../src/energy/energy-pack-refund.js';
import { createEnergyPackService, energyPackDeliveryIdFor, type EnergyPackPurchaseRequest } from '../src/energy/energy-pack-service.js';
import type { EnergyLedgerTarget } from '../src/energy/verifiers/energy-ledger-target.js';
import type { PlayProductPurchaseLookupResult } from '../src/energy/verifiers/play-energy-verifier.js';
import {
  createAppleEnergyVerifier,
  createPlayEnergyVerifier,
  createSsvEnergyVerifier,
} from '../src/energy/verifiers/testing/energy-test-verifiers.js';

const SUBJECT_A = 'd210-refund-subject-a';
const SUBJECT_B = 'd210-refund-subject-b';
const A = identityKeyFromSubject(SUBJECT_A);
const B = identityKeyFromSubject(SUBJECT_B);
const PKG = 'app.synthetic.d210r';
const BUNDLE = 'app.synthetic.d210r.ios';
const PACK = 'synthetic.energy.pack.small';
const UNIT = 'synthetic-energy-ad-unit-3';
const APPLE_TOKEN_A = '0f8fad5b-d9cb-469f-a165-70867728950e';
const START = Date.UTC(2026, 11, 6, 12, 0, 0);

/** SYNTHETIC catalog (5 units / ad 3 units) — not product values. */
const CATALOG = createEnergyCatalog(
  { play_purchase: { [PACK]: 5 }, apple_purchase: { [PACK]: 5 }, ad_ssv: { [UNIT]: 3 } },
  { fortuneProductIds: [] },
);

type Doc = Record<string, unknown>;

class StrictStore implements FirestoreLike {
  readonly docs = new Map<string, Doc>();
  readAfterWrite = 0;
  private queue: Promise<unknown> = Promise.resolve();

  private snap(path: string) {
    const data = this.docs.get(path);
    return { exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined) };
  }

  collection(name: string) {
    const self = this;
    const ref = (path: string) => ({ path, get: async () => self.snap(path) });
    return {
      doc: (id: string) => ref(`${name}/${id}`),
      where(field: string, _op: '==', value: unknown) {
        return {
          async get() {
            const docs = [...self.docs.entries()]
              .filter(([path]) => path.startsWith(`${name}/`) && path.indexOf('/', name.length + 1) < 0)
              .filter(([, data]) => data[field] === value)
              .map(([path]) => ({ ref: ref(path), data: () => structuredClone(self.docs.get(path)) }));
            return { docs, empty: docs.length === 0, size: docs.length };
          },
        };
      },
    };
  }

  runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    const run = this.queue.then(() => this.execute(fn));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async execute<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    const pending = new Map<string, Doc | null>();
    let wrote = false;
    const path = (r: unknown) => (r as { path: string }).path;
    const tx: FirestoreTransactionLike = {
      get: async (r) => {
        if (wrote) {
          this.readAfterWrite += 1;
          throw new Error('strict_store_read_after_write');
        }
        return this.snap(path(r));
      },
      set: (r, data) => { wrote = true; pending.set(path(r), structuredClone(data)); },
      update: () => { throw new Error('update_not_used'); },
      delete: (r) => { wrote = true; pending.set(path(r), null); },
    };
    const result = await fn(tx);
    for (const [p, data] of pending) {
      if (data === null) this.docs.delete(p);
      else this.docs.set(p, data);
    }
    return result;
  }
}

const snapshot = (store: StrictStore) => JSON.stringify([...store.docs.entries()].sort());
const inCollection = (store: StrictStore, name: string) =>
  [...store.docs.entries()].filter(([p]) => p.startsWith(`${name}/`)).map(([, d]) => d);
const setBarrier = (store: StrictStore, who: string) =>
  store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(who)}`, { status: 'deleting' });
const playLot = (token: string) => lotIdFor('purchase', `play\0${PKG}\0${token}`);

function setup(o: { ledgerTarget?: EnergyLedgerTarget } = {}) {
  const store = new StrictStore();
  let now = START;
  const clock = { now: () => new Date((now += 1000)) };
  const play = new Map<string, PlayProductPurchaseLookupResult>();
  const apple = new Map<string, Record<string, unknown>>();
  /** refund lookup answers per store transaction id (default: refunded, production). */
  const refunds = new Map<string, EnergyRefundLookupResult | 'throw'>();
  const refundLookups: string[] = [];
  const service = createEnergyPackService({
    firestore: store,
    clock,
    verifiers: {
      play: createPlayEnergyVerifier({
        lookup: { getProductPurchase: async ({ purchaseToken }) => play.get(purchaseToken) ?? { status: 'not_found', httpStatus: 410 } },
        packageName: PKG,
        catalog: CATALOG,
      }),
      apple: createAppleEnergyVerifier({
        decoder: {
          decode: async (jws: string) => {
            const payload = apple.get(jws);
            return payload ? { ok: true, payload, environment: 'Production' } : { ok: false, reason: 'invalid_signature' };
          },
        },
        bundleId: BUNDLE,
        environmentPolicy: { appEnv: 'production', applePreferEnvironment: 'Production' },
        appleAccountTokenFor: async () => APPLE_TOKEN_A,
        catalog: CATALOG,
      }),
    },
    playFinisher: { consume: async () => ({ status: 'consumed' }) },
  });
  const refund = createEnergyPackRefundProcessor({
    firestore: store,
    clock,
    ledgerTarget: o.ledgerTarget ?? 'production',
    playPackageName: PKG,
    appleBundleId: BUNDLE,
    lookup: {
      async check({ storeTransactionId }) {
        refundLookups.push(storeTransactionId);
        const answer = refunds.get(storeTransactionId) ?? { status: 'refunded', ledgerTarget: 'production' };
        if (answer === 'throw') throw new Error('synthetic_refund_lookup_failure');
        return answer;
      },
    },
  });
  const ledger = new FirestoreEnergyLedger(store, clock);
  const buy = async (subject: string, token: string) => {
    play.set(token, {
      status: 'ok',
      body: { productId: PACK, purchaseState: 0, consumptionState: 0, quantity: 1, obfuscatedExternalAccountId: androidAccountTag(subject) },
    });
    const req: EnergyPackPurchaseRequest = { platform: 'android', authSubject: subject, productId: PACK, purchaseToken: token };
    const out = await service.deliver(req);
    if (out.status !== 'delivered') throw new Error(`fixture_delivery_failed:${JSON.stringify(out)}`);
    return out;
  };
  /** SYNTHETIC ad reward credited through the real SSV boundary (fake signature / claim / attempt). */
  const adReward = async (who: string, transactionId: string) => {
    const attemptId = `att-${transactionId}`;
    const verifier = createSsvEnergyVerifier({
      signatureVerifier: { verify: async () => true },
      claimVerifier: { verify: () => ({ purpose: 'energy', owner: who, attempt: attemptId }) },
      attempts: { load: async () => ({ id: attemptId, identityKey: who, consumed: false }) },
      nowMs: () => START,
      catalog: CATALOG,
    });
    const { decision } = await verifier.verify({
      rawUrl: `/v1/ads/energy-ssv?ad_unit=${UNIT}&custom_data=synthetic-claim&transaction_id=${transactionId}&signature=s&key_id=1`,
    });
    if (!('ok' in decision)) throw new Error(`fixture_ad_failed:${JSON.stringify(decision)}`);
    return ledger.credit(decision.ok);
  };
  const androidRefund = (token: string, noticeId?: string) =>
    refund.process({ platform: 'android', productId: PACK, storeTransactionId: token, ...(noticeId ? { noticeId } : {}) });
  const available = async (who: string) => (await ledger.getBalance(who)).available;
  return { store, play, apple, refunds, refundLookups, service, refund, ledger, buy, adReward, androidRefund, available };
}

const lotDoc = (env: ReturnType<typeof setup>, lotId: string) => env.store.docs.get(`energyLots/${lotId}`);

describe('D-210 refund of an unspent / partially spent lot', () => {
  it('unspent lot: remaining → revoked, balance 0, identity-free refund record, delivery state revoked_after_delivery', async () => {
    const env = setup();
    await env.buy(SUBJECT_A, 'tok-1');
    expect(await env.androidRefund('tok-1', 'notice-1')).toEqual({
      status: 'revoked', replayed: false, revokedNow: 5, shortfall: 0, heldAtRefund: 0,
    });
    expect(await env.available(A)).toBe(0);
    expect(lotDoc(env, playLot('tok-1'))).toMatchObject({ remaining: 0, revoked: 5, committed: 0, reserved: 0, pendingRevocation: false });
    const [record] = inCollection(env.store, ENERGY_STORE_REFUNDS);
    expect(record).toMatchObject({ outcome: 'revoked_after_delivery', revokedAtRefund: 5, shortfall: 0, heldAtRefund: 0 });
    expect(record).not.toHaveProperty('identityKey');
    const [notice] = inCollection(env.store, ENERGY_STORE_NOTICES);
    expect(notice).toMatchObject({ status: 'applied', outcome: 'revoked_after_delivery' });
    expect(notice).not.toHaveProperty('identityKey');
    expect(env.store.docs.get(`${ENERGY_STORE_DELIVERIES}/${energyPackDeliveryIdFor(playLot('tok-1'))}`))
      .toMatchObject({ deliveryState: 'revoked_after_delivery', storeFinish: 'done' });
    expect((await env.ledger.verifyInvariants(A, { lotIds: [playLot('tok-1')] })).ok).toBe(true);
    expect(env.store.readAfterWrite).toBe(0);
  });

  it('partially spent lot: only unused energy revoked; spent part recorded as shortfall only (no debt, never negative)', async () => {
    const env = setup();
    await env.buy(SUBJECT_A, 'tok-p');
    const res = await env.ledger.reserve({ identityKey: A, operationId: 'op-spend-2', amount: 2 });
    await env.ledger.commit({ identityKey: A, reservationId: res.reservationId });
    expect(await env.available(A)).toBe(3);
    expect(await env.androidRefund('tok-p')).toEqual({ status: 'revoked', replayed: false, revokedNow: 3, shortfall: 2, heldAtRefund: 0 });
    expect(await env.available(A)).toBe(0);
    expect(lotDoc(env, playLot('tok-p'))).toMatchObject({ remaining: 0, revoked: 3, committed: 2 });
    expect(inCollection(env.store, ENERGY_STORE_REFUNDS)[0]).toMatchObject({ shortfall: 2 });
    expect((await env.ledger.verifyInvariants(A, { lotIds: [playLot('tok-p')] })).ok).toBe(true);
  });

  it('fully spent lot: nothing revoked, shortfall = amount, other energy of the owner untouched', async () => {
    const env = setup();
    await env.buy(SUBJECT_A, 'tok-full');
    const res = await env.ledger.reserve({ identityKey: A, operationId: 'op-spend-5', amount: 5 });
    await env.ledger.commit({ identityKey: A, reservationId: res.reservationId });
    await env.buy(SUBJECT_A, 'tok-other');
    await env.adReward(A, 'ad-tx-1');
    expect(await env.available(A)).toBe(8);
    expect(await env.androidRefund('tok-full')).toEqual({ status: 'revoked', replayed: false, revokedNow: 0, shortfall: 5, heldAtRefund: 0 });
    // no charge against the other purchase lot or the ad lot
    expect(await env.available(A)).toBe(8);
    expect(lotDoc(env, playLot('tok-other'))).toMatchObject({ remaining: 5, revoked: 0 });
  });

  it('ad-reward and unrelated purchase lots are unaffected', async () => {
    const env = setup();
    await env.buy(SUBJECT_A, 'tok-r');
    await env.buy(SUBJECT_A, 'tok-keep');
    await env.buy(SUBJECT_B, 'tok-b');
    const ad = await env.adReward(A, 'ad-tx-2');
    const before = {
      ad: JSON.stringify(lotDoc(env, ad.lotId)),
      keep: JSON.stringify(lotDoc(env, playLot('tok-keep'))),
      b: JSON.stringify(lotDoc(env, playLot('tok-b'))),
      balanceB: JSON.stringify(env.store.docs.get(`energyBalances/${balanceId(B)}`)),
    };
    await env.androidRefund('tok-r');
    expect(JSON.stringify(lotDoc(env, ad.lotId))).toBe(before.ad);
    expect(JSON.stringify(lotDoc(env, playLot('tok-keep')))).toBe(before.keep);
    expect(JSON.stringify(lotDoc(env, playLot('tok-b')))).toBe(before.b);
    expect(JSON.stringify(env.store.docs.get(`energyBalances/${balanceId(B)}`))).toBe(before.balanceB);
    expect(await env.available(A)).toBe(5 + 3);
  });
});

describe('D-210 reserved share at refund time (pendingRevocation)', () => {
  it('reserved share: release goes to revoked (not back to the balance); the owner can still spend other lots', async () => {
    const env = setup();
    await env.buy(SUBJECT_A, 'tok-h');
    const held = await env.ledger.reserve({ identityKey: A, operationId: 'op-held', amount: 2 });
    expect(await env.androidRefund('tok-h')).toEqual({ status: 'revoked', replayed: false, revokedNow: 3, shortfall: 0, heldAtRefund: 2 });
    expect(lotDoc(env, playLot('tok-h'))).toMatchObject({ remaining: 0, reserved: 2, revoked: 3, pendingRevocation: true });
    // another lot remains spendable (the refunded lot never blocks the owner)
    await env.buy(SUBJECT_A, 'tok-h2');
    const other = await env.ledger.reserve({ identityKey: A, operationId: 'op-other', amount: 4 });
    expect(other.state).toBe('reserved');
    await env.ledger.release({ identityKey: A, reservationId: other.reservationId });
    // releasing the held share of the refunded lot revokes it
    await env.ledger.release({ identityKey: A, reservationId: held.reservationId });
    expect(lotDoc(env, playLot('tok-h'))).toMatchObject({ remaining: 0, reserved: 0, revoked: 5, pendingRevocation: true });
    expect(await env.available(A)).toBe(5);
    expect((await env.ledger.getBalance(A)).reserved).toBe(0);
    expect((await env.ledger.verifyInvariants(A, { lotIds: [playLot('tok-h'), playLot('tok-h2')] })).ok).toBe(true);
    expect(env.store.readAfterWrite).toBe(0);
  });

  it('reserved share committed after the refund counts as spent (no debt, balance never negative)', async () => {
    const env = setup();
    await env.buy(SUBJECT_A, 'tok-c');
    const held = await env.ledger.reserve({ identityKey: A, operationId: 'op-c', amount: 4 });
    await env.androidRefund('tok-c');
    await env.ledger.commit({ identityKey: A, reservationId: held.reservationId });
    expect(lotDoc(env, playLot('tok-c'))).toMatchObject({ remaining: 0, reserved: 0, committed: 4, revoked: 1 });
    expect(await env.ledger.getBalance(A)).toMatchObject({ available: 0, reserved: 0 });
    expect((await env.ledger.verifyInvariants(A, { lotIds: [playLot('tok-c')] })).ok).toBe(true);
  });
});

describe('D-210 repeated refund (two-level idempotency)', () => {
  it('same notice redelivered → notice_replayed, nothing written', async () => {
    const env = setup();
    await env.buy(SUBJECT_A, 'tok-n');
    await env.androidRefund('tok-n', 'notice-n');
    const before = snapshot(env.store);
    expect(await env.androidRefund('tok-n', 'notice-n')).toEqual({ status: 'notice_replayed', outcome: 'revoked_after_delivery' });
    expect(snapshot(env.store)).toBe(before);
  });

  it('same refund under another notice id / without notice → one effect only', async () => {
    const env = setup();
    await env.buy(SUBJECT_A, 'tok-m');
    await env.buy(SUBJECT_A, 'tok-m2');
    await env.androidRefund('tok-m', 'notice-m1');
    const lotBefore = JSON.stringify(lotDoc(env, playLot('tok-m')));
    const availableBefore = await env.available(A);
    expect(await env.androidRefund('tok-m', 'notice-m2')).toEqual({ status: 'revoked', replayed: true, revokedNow: 0, shortfall: 0, heldAtRefund: 0 });
    expect(await env.androidRefund('tok-m')).toMatchObject({ status: 'revoked', replayed: true, revokedNow: 0 });
    expect(JSON.stringify(lotDoc(env, playLot('tok-m')))).toBe(lotBefore);
    expect(await env.available(A)).toBe(availableBefore);
    expect(inCollection(env.store, ENERGY_STORE_REFUNDS)).toHaveLength(1);
    expect(inCollection(env.store, ENERGY_STORE_NOTICES).map((n) => n.outcome).sort()).toEqual(['refund_replayed', 'revoked_after_delivery']);
  });

  it('concurrent refunds of one purchase → revoked once', async () => {
    const env = setup();
    await env.buy(SUBJECT_A, 'tok-cc');
    const out = await Promise.all(['n1', 'n2', 'n3'].map((n) => env.androidRefund('tok-cc', n)));
    expect(out.filter((o) => o.status === 'revoked' && !o.replayed)).toHaveLength(1);
    expect(lotDoc(env, playLot('tok-cc'))).toMatchObject({ revoked: 5 });
    expect(await env.available(A)).toBe(0);
  });
});

describe('D-210 deleted account / shells / before delivery', () => {
  it('barrier present → owner_deleted: no owner document written, balance not recreated', async () => {
    const env = setup();
    await env.buy(SUBJECT_A, 'tok-d');
    setBarrier(env.store, A);
    const ownerDocs = JSON.stringify([
      lotDoc(env, playLot('tok-d')),
      env.store.docs.get(`energyBalances/${balanceId(A)}`),
      inCollection(env.store, ENERGY_STORE_DELIVERIES),
    ]);
    expect(await env.androidRefund('tok-d', 'notice-d')).toEqual({ status: 'owner_deleted' });
    expect(JSON.stringify([
      lotDoc(env, playLot('tok-d')),
      env.store.docs.get(`energyBalances/${balanceId(A)}`),
      inCollection(env.store, ENERGY_STORE_DELIVERIES),
    ])).toBe(ownerDocs);
    expect(inCollection(env.store, ENERGY_STORE_REFUNDS)).toEqual([]);
    expect(inCollection(env.store, ENERGY_STORE_NOTICES)[0]).toMatchObject({ outcome: 'owner_deleted' });
  });

  it('after the sweep: shell unchanged (shell_noop), no balance / delivery recreated, identity-free record only', async () => {
    const env = setup();
    await env.buy(SUBJECT_A, 'tok-s');
    setBarrier(env.store, A);
    await sweepOwnerEnergyRecords(env.store, A, () => START);
    const shell = JSON.stringify(lotDoc(env, playLot('tok-s')));
    expect(await env.androidRefund('tok-s')).toEqual({ status: 'shell_noop', replayed: false });
    expect(JSON.stringify(lotDoc(env, playLot('tok-s')))).toBe(shell);
    expect(inCollection(env.store, 'energyBalances')).toEqual([]);
    expect(inCollection(env.store, ENERGY_STORE_DELIVERIES)).toEqual([]);
    expect(inCollection(env.store, 'energyEvents')).toEqual([]);
    const [record] = inCollection(env.store, ENERGY_STORE_REFUNDS);
    expect(record).toMatchObject({ outcome: 'shell_noop' });
    expect(JSON.stringify(record)).not.toContain(A);
    expect(await env.androidRefund('tok-s')).toEqual({ status: 'shell_noop', replayed: true });
  });

  it('refund before delivery → identity-free tombstone; a later delivery is refused (no energy)', async () => {
    const env = setup();
    expect(await env.androidRefund('tok-early', 'notice-e')).toEqual({ status: 'revoked_before_delivery', replayed: false });
    expect(env.store.docs.get(`${ENERGY_REVOKED_SOURCES}/${playLot('tok-early')}`)).toEqual({
      schemaVersion: 1, lotId: playLot('tok-early'), createdAtMs: expect.any(Number),
    });
    env.play.set('tok-early', {
      status: 'ok',
      body: { productId: PACK, purchaseState: 0, consumptionState: 0, quantity: 1, obfuscatedExternalAccountId: androidAccountTag(SUBJECT_A) },
    });
    const before = snapshot(env.store);
    expect(await env.service.deliver({ platform: 'android', authSubject: SUBJECT_A, productId: PACK, purchaseToken: 'tok-early' }))
      .toEqual({ status: 'rejected', reason: 'purchase_refunded' });
    expect(snapshot(env.store)).toBe(before);
    expect(inCollection(env.store, 'energyLots')).toEqual([]);
    expect(await env.androidRefund('tok-early')).toEqual({ status: 'revoked_before_delivery', replayed: true });
  });
});

describe('D-210 refund evidence (R-1 / R-2 / R-8)', () => {
  it('transient provider errors are never a refund: nothing written', async () => {
    const env = setup();
    await env.buy(SUBJECT_A, 'tok-t');
    const before = snapshot(env.store);
    const cases: Array<[EnergyRefundLookupResult | 'throw', string]> = [
      ['throw', 'provider_unavailable'],
      [{ status: 'unavailable', reason: 'play_http_503' }, 'provider_unavailable'],
      [{ status: 'not_found' }, 'play_not_found_unconfirmed'],
      [{ status: 'not_found', httpStatus: 404 }, 'play_not_found_unconfirmed'],
      [{ status: 'not_found', httpStatus: 404, reasons: ['applicationNotFound'] }, 'play_application_not_found'],
    ];
    for (const [answer, reason] of cases) {
      env.refunds.set('tok-t', answer);
      expect(await env.androidRefund('tok-t', 'notice-t')).toEqual({ status: 'retry', reason });
    }
    expect(snapshot(env.store)).toBe(before);
    expect(await env.available(A)).toBe(5);
  });

  it('410 Gone and "not refunded" are not refund evidence; environment mismatch refused', async () => {
    const env = setup();
    await env.buy(SUBJECT_A, 'tok-e');
    const before = snapshot(env.store);
    env.refunds.set('tok-e', { status: 'not_found', httpStatus: 410 });
    expect(await env.androidRefund('tok-e')).toEqual({ status: 'not_refunded', reason: 'store_gone_not_refund_proof' });
    env.refunds.set('tok-e', { status: 'not_refunded' });
    expect(await env.androidRefund('tok-e')).toEqual({ status: 'not_refunded', reason: 'store_not_refunded' });
    env.refunds.set('tok-e', { status: 'refunded', ledgerTarget: 'qa' });
    expect(await env.androidRefund('tok-e')).toEqual({ status: 'rejected', reason: 'environment_mismatch' });
    expect(snapshot(env.store)).toBe(before);
  });

  it('refund reversal is recorded only (no automatic restore)', async () => {
    const env = setup();
    await env.buy(SUBJECT_A, 'tok-rr');
    await env.androidRefund('tok-rr', 'notice-refund');
    env.refunds.set('tok-rr', { status: 'refund_reversed', ledgerTarget: 'production' });
    expect(await env.androidRefund('tok-rr', 'notice-reversal')).toEqual({ status: 'refund_reversed_recorded' });
    expect(await env.available(A)).toBe(0);
    expect(lotDoc(env, playLot('tok-rr'))).toMatchObject({ remaining: 0, revoked: 5 });
  });

  it('product mismatch with the delivery record → rejected; production lookup placeholder → retry', async () => {
    const env = setup();
    await env.buy(SUBJECT_A, 'tok-pm');
    const before = snapshot(env.store);
    expect(await env.refund.process({ platform: 'android', productId: 'synthetic.other.product', storeTransactionId: 'tok-pm' }))
      .toEqual({ status: 'rejected', reason: 'product_mismatch' });
    expect(snapshot(env.store)).toBe(before);
    expect(await UNWIRED_ENERGY_REFUND_LOOKUP.check({ platform: 'android', productId: PACK, storeTransactionId: 'x' }))
      .toEqual({ status: 'unavailable', reason: 'refund_lookup_unwired' });
  });

  it('Apple refund keyed by the transaction id revokes the Apple lot', async () => {
    const env = setup();
    env.apple.set('jws-a', {
      bundleId: BUNDLE, productId: PACK, transactionId: 'apple-tx-9', originalTransactionId: 'apple-tx-9', type: 'Consumable',
      revocationDate: null, appAccountToken: APPLE_TOKEN_A, inAppOwnershipType: 'PURCHASED', environment: 'Production',
    });
    expect(await env.service.deliver({ platform: 'ios', authSubject: SUBJECT_A, productId: PACK, signedTransaction: 'jws-a' }))
      .toMatchObject({ status: 'delivered', created: true });
    expect(await env.refund.process({ platform: 'ios', productId: PACK, storeTransactionId: 'apple-tx-9' }))
      .toMatchObject({ status: 'revoked', revokedNow: 5 });
    expect(lotDoc(env, lotIdFor('purchase', `apple\0${BUNDLE}\0apple-tx-9`))).toMatchObject({ revoked: 5 });
    expect(await env.available(A)).toBe(0);
  });
});
