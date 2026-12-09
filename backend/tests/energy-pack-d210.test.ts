/**
 * D-210 — energy pack purchase infrastructure (PO D-210 §2 / §10) — LOCAL ONLY.
 *
 * StrictStore is an in-memory, serialized, buffered-transaction stand-in that
 * REFUSES a transactional read after a write (Firestore rule) and can observe /
 * fail a commit. It is NOT evidence of real Firestore behaviour (no emulator,
 * no production). The Play lookup, Play consume and Apple JWS decoder are
 * FAKES; product ids, amounts, tokens and account tokens are SYNTHETIC. The
 * production energy catalog stays empty; no route is registered.
 */
import { describe, expect, it } from 'vitest';
import { ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId } from '../src/account/deletion-barrier.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { androidAccountTag } from '../src/billing/fortune-account-tag.js';
import { createEnergyCatalog, productionEnergyCatalog, type EnergyCatalog } from '../src/energy/energy-catalog.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import { ENERGY_STORE_DELIVERIES, lotIdFor } from '../src/energy/energy-ledger-model.js';
import { sweepOwnerEnergyRecords } from '../src/energy/energy-owner-sweep.js';
import {
  classifyPlayConsume,
  createEnergyPackService,
  energyPackDeliveryIdFor,
  UNWIRED_PLAY_ENERGY_FINISHER,
  type EnergyPackPurchaseRequest,
  type PlayEnergyConsumeResult,
} from '../src/energy/energy-pack-service.js';
import type { AppleEnergyEnvironmentPolicy } from '../src/energy/verifiers/apple-energy-verifier.js';
import type { EnergyLedgerTarget } from '../src/energy/verifiers/energy-ledger-target.js';
import type { PlayProductPurchaseLookupResult } from '../src/energy/verifiers/play-energy-verifier.js';
// TEST-branded boundaries from the test-only entry point (fake lookup / decoder).
import { createAppleEnergyVerifier, createPlayEnergyVerifier } from '../src/energy/verifiers/testing/energy-test-verifiers.js';

const SUBJECT_A = 'd210-subject-a';
const SUBJECT_B = 'd210-subject-b';
const A = identityKeyFromSubject(SUBJECT_A);
const B = identityKeyFromSubject(SUBJECT_B);
const PKG = 'app.synthetic.d210';
const BUNDLE = 'app.synthetic.d210.ios';
const PACK = 'synthetic.energy.pack.small';
const PACK_BIG = 'synthetic.energy.pack.big';
const APPLE_TOKEN_A = '0f8fad5b-d9cb-469f-a165-70867728950e';
const APPLE_TOKEN_B = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const START = Date.UTC(2026, 11, 6, 12, 0, 0);

/** SYNTHETIC catalog (5 / 11 units) — not product values. */
const CATALOG = createEnergyCatalog(
  { play_purchase: { [PACK]: 5, [PACK_BIG]: 11 }, apple_purchase: { [PACK]: 5 } },
  { fortuneProductIds: [] },
);

type Doc = Record<string, unknown>;

/** Serialized buffered transactions; refuses read-after-write; commit observer / failure. */
class StrictStore implements FirestoreLike {
  readonly docs = new Map<string, Doc>();
  transactions = 0;
  readAfterWrite = 0;
  commits: string[][] = [];
  failCommit: ((paths: string[]) => boolean) | null = null;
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
    this.transactions += 1;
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
      update: (r, data) => {
        wrote = true;
        const current = pending.has(path(r)) ? pending.get(path(r)) : this.docs.get(path(r));
        if (!current) throw new Error('document_missing');
        pending.set(path(r), { ...current, ...structuredClone(data) });
      },
      delete: (r) => { wrote = true; pending.set(path(r), null); },
    };
    const result = await fn(tx);
    const paths = [...pending.keys()];
    if (this.failCommit?.(paths)) throw Object.assign(new Error('injected_commit_failure'), { code: 14 });
    if (paths.length > 0) this.commits.push(paths);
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

type PlayBody = Record<string, unknown>;
const playBody = (subject: string | null, over: PlayBody = {}): PlayBody => ({
  productId: PACK,
  purchaseState: 0,
  consumptionState: 0,
  quantity: 1,
  ...(subject === null ? {} : { obfuscatedExternalAccountId: androidAccountTag(subject) }),
  ...over,
});

type EnvOpts = {
  catalog?: EnergyCatalog;
  ledgerTarget?: EnergyLedgerTarget;
  applePolicy?: AppleEnergyEnvironmentPolicy;
  appleEnvironment?: string;
};

function setup(o: EnvOpts = {}) {
  const store = new StrictStore();
  let now = START;
  const clock = { now: () => new Date((now += 1000)) };
  /** token → lookup answer (mutable per test). */
  const play = new Map<string, PlayProductPurchaseLookupResult>();
  const lookups: string[] = [];
  /** consume answers, FIFO; default consumed. */
  const consumeQueue: Array<PlayEnergyConsumeResult | 'throw'> = [];
  const consumeCalls: Array<{ productId: string; purchaseToken: string; lotCommitted: boolean; deliveryCommitted: boolean }> = [];
  const apple = new Map<string, Record<string, unknown>>();
  const catalog = o.catalog ?? CATALOG;
  const playVerifier = createPlayEnergyVerifier({
    lookup: {
      getProductPurchase: async ({ purchaseToken }) => {
        lookups.push(purchaseToken);
        return play.get(purchaseToken) ?? { status: 'not_found', httpStatus: 410 };
      },
    },
    packageName: PKG,
    catalog,
    ledgerTarget: o.ledgerTarget ?? 'production',
  });
  const appleVerifier = createAppleEnergyVerifier({
    decoder: {
      decode: async (jws: string) => {
        const payload = apple.get(jws);
        return payload
          ? { ok: true, payload, environment: o.appleEnvironment ?? 'Production' }
          : { ok: false, reason: 'invalid_signature' };
      },
    },
    bundleId: BUNDLE,
    environmentPolicy: o.applePolicy ?? { appEnv: 'production', applePreferEnvironment: 'Production' },
    appleAccountTokenFor: async (id: string) => (id === A ? APPLE_TOKEN_A : APPLE_TOKEN_B),
    catalog,
  });
  const service = createEnergyPackService({
    firestore: store,
    clock,
    verifiers: { play: playVerifier, apple: appleVerifier },
    playFinisher: {
      async consume({ productId, purchaseToken }) {
        const lotId = lotIdFor('purchase', `play\0${PKG}\0${purchaseToken}`);
        consumeCalls.push({
          productId,
          purchaseToken,
          lotCommitted: store.docs.has(`energyLots/${lotId}`),
          deliveryCommitted: store.docs.has(`${ENERGY_STORE_DELIVERIES}/${energyPackDeliveryIdFor(lotId)}`),
        });
        const next = consumeQueue.shift() ?? { status: 'consumed' };
        if (next === 'throw') throw new Error('synthetic_consume_network_failure');
        return next;
      },
    },
  });
  const ledger = new FirestoreEnergyLedger(store, clock);
  return { store, play, apple, lookups, consumeQueue, consumeCalls, service, ledger };
}

type Env = ReturnType<typeof setup>;

const androidReq = (subject: string, token: string, productId = PACK): EnergyPackPurchaseRequest =>
  ({ platform: 'android', authSubject: subject, productId, purchaseToken: token });
const iosReq = (subject: string, jws: string, productId = PACK): EnergyPackPurchaseRequest =>
  ({ platform: 'ios', authSubject: subject, productId, signedTransaction: jws });

const appleTx = (over: Record<string, unknown> = {}) => ({
  bundleId: BUNDLE,
  productId: PACK,
  transactionId: 'd210-apple-tx-1',
  originalTransactionId: 'd210-apple-tx-1',
  type: 'Consumable',
  revocationDate: null,
  appAccountToken: APPLE_TOKEN_A,
  inAppOwnershipType: 'PURCHASED',
  environment: 'Production',
  ...over,
});

const balanceOf = async (env: Env, who: string) => (await env.ledger.getBalance(who)).available;
const deliveryOf = (env: Env, token: string) =>
  env.store.docs.get(`${ENERGY_STORE_DELIVERIES}/${energyPackDeliveryIdFor(lotIdFor('purchase', `play\0${PKG}\0${token}`))}`);

// ---------------------------------------------------------------- valid purchase

describe('D-210 valid verified purchase', () => {
  it('Android: verified purchase → catalog amount in ONE transaction, consume only after the commit', async () => {
    const env = setup();
    env.play.set('tok-1', { status: 'ok', body: playBody(SUBJECT_A, { orderId: 'GPA.d210-1' }) });
    // client-supplied amount / price / owner are ignored (not part of the contract)
    const req = { ...androidReq(SUBJECT_A, 'tok-1'), amount: 9999, price: 0.01, units: 9999, identityKey: B } as unknown as EnergyPackPurchaseRequest;
    const out = await env.service.deliver(req);
    expect(out).toEqual({
      status: 'delivered', created: true, lotId: lotIdFor('purchase', `play\0${PKG}\0tok-1`), amount: 5,
      storeFinish: 'done', storeFinishReason: null,
    });
    expect(await balanceOf(env, A)).toBe(5);
    expect(await balanceOf(env, B)).toBe(0);
    // the delivery transaction wrote lot + alias + balance + event + delivery record together
    const deliveryCommit = env.store.commits.find((paths) => paths.some((p) => p.startsWith(`${ENERGY_STORE_DELIVERIES}/`)))!;
    expect(deliveryCommit.map((p) => p.split('/')[0]).sort()).toEqual(
      ['energyBalances', 'energyEvents', 'energyLots', ENERGY_STORE_DELIVERIES, 'energySourceAliases'].sort(),
    );
    // consume happened strictly after the delivery commit
    expect(env.consumeCalls).toEqual([{ productId: PACK, purchaseToken: 'tok-1', lotCommitted: true, deliveryCommitted: true }]);
    expect(deliveryOf(env, 'tok-1')).toMatchObject({
      identityKey: A, platform: 'android', productId: PACK, amount: 5, storeFinish: 'done', storeFinishAttempts: 1,
      deliveryState: 'finished', lastStoreFinishReason: 'consumed', pendingPlayToken: null,
    });
    // Play token is cleared once consume finishes (held only while pending)
    expect(snapshot(env.store)).not.toContain('tok-1');
    expect(env.store.readAfterWrite).toBe(0);
    expect((await env.ledger.verifyInvariants(A)).ok).toBe(true);
  });

  it('iOS: signed transaction + appAccountToken of this identity → credit, storeFinish not_required (no server consume)', async () => {
    const env = setup();
    env.apple.set('jws-1', appleTx());
    const out = await env.service.deliver(iosReq(SUBJECT_A, 'jws-1'));
    expect(out).toMatchObject({ status: 'delivered', created: true, amount: 5, storeFinish: 'not_required' });
    expect(await balanceOf(env, A)).toBe(5);
    expect(env.consumeCalls).toEqual([]);
    // replay: no second credit
    expect(await env.service.deliver(iosReq(SUBJECT_A, 'jws-1'))).toMatchObject({ status: 'delivered', created: false });
    expect(await balanceOf(env, A)).toBe(5);
    expect(env.store.readAfterWrite).toBe(0);
  });
});

// ---------------------------------------------------------------- uid / product

describe('D-210 wrong uid and product', () => {
  it('Android purchase tagged for A, presented by B → account_mismatch; nothing written, no consume', async () => {
    const env = setup();
    env.play.set('tok-a', { status: 'ok', body: playBody(SUBJECT_A) });
    const before = snapshot(env.store);
    expect(await env.service.deliver(androidReq(SUBJECT_B, 'tok-a'))).toEqual({ status: 'rejected', reason: 'account_mismatch' });
    expect(snapshot(env.store)).toBe(before);
    expect(env.consumeCalls).toEqual([]);
  });

  it('untagged Android purchase → account_unbound (the reading-credit "untagged accepted" defect is not carried over)', async () => {
    const env = setup();
    env.play.set('tok-untagged', { status: 'ok', body: playBody(null) });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-untagged'))).toEqual({ status: 'rejected', reason: 'account_unbound' });
    env.play.set('tok-blank', { status: 'ok', body: playBody(null, { obfuscatedExternalAccountId: '   ' }) });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-blank'))).toEqual({ status: 'rejected', reason: 'account_unbound' });
    expect(env.store.docs.size).toBe(0);
    expect(env.consumeCalls).toEqual([]);
  });

  it('iOS: missing / other appAccountToken → refused', async () => {
    const env = setup();
    env.apple.set('jws-none', appleTx({ appAccountToken: undefined }));
    env.apple.set('jws-b', appleTx({ appAccountToken: APPLE_TOKEN_B }));
    expect(await env.service.deliver(iosReq(SUBJECT_A, 'jws-none'))).toEqual({ status: 'rejected', reason: 'account_unbound' });
    expect(await env.service.deliver(iosReq(SUBJECT_A, 'jws-b'))).toEqual({ status: 'rejected', reason: 'account_mismatch' });
    expect(env.store.docs.size).toBe(0);
  });

  it('same store transaction for another identity → purchase_bound_to_other_account (one owner per transaction)', async () => {
    const env = setup();
    env.play.set('tok-shared', { status: 'ok', body: playBody(SUBJECT_A) });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-shared'))).toMatchObject({ status: 'delivered', created: true });
    // even if the store answer were bound to B, the ledger lot belongs to A
    env.play.set('tok-shared', { status: 'ok', body: playBody(SUBJECT_B) });
    const before = snapshot(env.store);
    const calls = env.consumeCalls.length;
    expect(await env.service.deliver(androidReq(SUBJECT_B, 'tok-shared'))).toEqual({ status: 'rejected', reason: 'purchase_bound_to_other_account' });
    expect(snapshot(env.store)).toBe(before);
    expect(env.consumeCalls.length).toBe(calls);
    expect(await balanceOf(env, B)).toBe(0);
  });

  it('product: store product ≠ requested → product_mismatch; unknown product → product_unknown; empty production catalog → product_unknown', async () => {
    const env = setup();
    env.play.set('tok-p', { status: 'ok', body: playBody(SUBJECT_A, { productId: PACK_BIG }) });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-p', PACK))).toEqual({ status: 'rejected', reason: 'product_mismatch' });
    env.play.set('tok-u', { status: 'ok', body: playBody(SUBJECT_A, { productId: 'synthetic.not.energy' }) });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-u', 'synthetic.not.energy'))).toEqual({ status: 'rejected', reason: 'product_unknown' });
    expect(env.store.docs.size).toBe(0);

    const empty = setup({ catalog: productionEnergyCatalog() });
    empty.play.set('tok-e', { status: 'ok', body: playBody(SUBJECT_A) });
    empty.apple.set('jws-e', appleTx());
    expect(await empty.service.deliver(androidReq(SUBJECT_A, 'tok-e'))).toEqual({ status: 'rejected', reason: 'product_unknown' });
    expect(await empty.service.deliver(iosReq(SUBJECT_A, 'jws-e'))).toEqual({ status: 'rejected', reason: 'product_unknown' });
    expect(empty.store.docs.size).toBe(0);
    expect(empty.consumeCalls).toEqual([]);
  });

  it('invalid request shapes are refused before any store call', async () => {
    const env = setup();
    for (const bad of [
      { platform: 'web', authSubject: SUBJECT_A, productId: PACK, purchaseToken: 't' },
      { platform: 'android', authSubject: '', productId: PACK, purchaseToken: 't' },
      { platform: 'android', authSubject: SUBJECT_A, productId: ' x', purchaseToken: 't' },
      { platform: 'android', authSubject: SUBJECT_A, productId: PACK, purchaseToken: '   ' },
    ]) {
      expect((await env.service.deliver(bad as unknown as EnergyPackPurchaseRequest)).status).toBe('rejected');
    }
    expect(env.lookups).toEqual([]);
    expect(env.store.docs.size).toBe(0);
  });
});

// ---------------------------------------------------------------- environment

describe('D-210 test-environment separation', () => {
  it('production ledger: Play license-test / promo purchase → refused (no economic value)', async () => {
    const env = setup({ ledgerTarget: 'production' });
    for (const [token, purchaseType] of [['tok-test', 0], ['tok-promo', 1], ['tok-reward', 2]] as const) {
      env.play.set(token, { status: 'ok', body: playBody(SUBJECT_A, { purchaseType }) });
      expect(await env.service.deliver(androidReq(SUBJECT_A, token))).toEqual({ status: 'rejected', reason: 'purchase_type_not_allowed' });
    }
    expect(env.store.docs.size).toBe(0);
  });

  it('QA ledger: only license-test purchases; a regular purchase is refused', async () => {
    const env = setup({ ledgerTarget: 'qa' });
    env.play.set('tok-real', { status: 'ok', body: playBody(SUBJECT_A) });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-real'))).toEqual({ status: 'rejected', reason: 'purchase_type_not_allowed' });
    env.play.set('tok-test', { status: 'ok', body: playBody(SUBJECT_A, { purchaseType: 0 }) });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-test'))).toMatchObject({ status: 'delivered', created: true });
  });

  it('Apple: Sandbox on the production ledger → environment_not_allowed; QA ledger + Sandbox accepted', async () => {
    const prod = setup({ applePolicy: { appEnv: 'production', applePreferEnvironment: 'Sandbox' }, appleEnvironment: 'Sandbox' });
    prod.apple.set('jws-s', appleTx({ environment: 'Sandbox' }));
    expect(await prod.service.deliver(iosReq(SUBJECT_A, 'jws-s'))).toEqual({ status: 'rejected', reason: 'environment_not_allowed' });
    const prodSigned = setup();
    prodSigned.apple.set('jws-s2', appleTx({ environment: 'Sandbox' }));
    expect(await prodSigned.service.deliver(iosReq(SUBJECT_A, 'jws-s2'))).toEqual({ status: 'rejected', reason: 'environment_not_allowed' });
    expect(prod.store.docs.size + prodSigned.store.docs.size).toBe(0);
    const qa = setup({
      applePolicy: { appEnv: 'production', applePreferEnvironment: 'Sandbox', ledgerTarget: 'qa' }, appleEnvironment: 'Sandbox',
    });
    qa.apple.set('jws-q', appleTx({ environment: 'Sandbox' }));
    expect(await qa.service.deliver(iosReq(SUBJECT_A, 'jws-q'))).toMatchObject({ status: 'delivered', created: true });
  });

  it('P2: Apple Production transaction on the QA ledger → environment_not_allowed (real money never lands in QA)', async () => {
    const qaProd = setup({ applePolicy: { appEnv: 'production', applePreferEnvironment: 'Production', ledgerTarget: 'qa' } });
    qaProd.apple.set('jws-p', appleTx());
    expect(await qaProd.service.deliver(iosReq(SUBJECT_A, 'jws-p'))).toEqual({ status: 'rejected', reason: 'environment_not_allowed' });
    expect(qaProd.store.docs.size).toBe(0);
  });

  it('K2: Apple ownership type missing / FAMILY_SHARED → refused', async () => {
    const env = setup();
    env.apple.set('jws-o1', appleTx({ inAppOwnershipType: undefined }));
    env.apple.set('jws-o2', appleTx({ inAppOwnershipType: 'FAMILY_SHARED' }));
    expect(await env.service.deliver(iosReq(SUBJECT_A, 'jws-o1'))).toEqual({ status: 'rejected', reason: 'ownership_mismatch' });
    expect(await env.service.deliver(iosReq(SUBJECT_A, 'jws-o2'))).toEqual({ status: 'rejected', reason: 'ownership_mismatch' });
    expect(env.store.docs.size).toBe(0);
  });
});

// ---------------------------------------------------------------- idempotency

describe('D-210 repeated purchase and double grant', () => {
  it('repeated delivery of the same purchase → created:false, one lot, no second consume', async () => {
    const env = setup();
    env.play.set('tok-r', { status: 'ok', body: playBody(SUBJECT_A, { orderId: 'GPA.d210-r' }) });
    const first = await env.service.deliver(androidReq(SUBJECT_A, 'tok-r'));
    expect(first).toMatchObject({ status: 'delivered', created: true, storeFinish: 'done' });
    const before = snapshot(env.store);
    const again = await env.service.deliver(androidReq(SUBJECT_A, ' tok-r '));
    expect(again).toMatchObject({ status: 'delivered', created: false, amount: 5, storeFinish: 'done' });
    expect(snapshot(env.store)).toBe(before);
    expect(env.consumeCalls.length).toBe(1);
    expect(inCollection(env.store, 'energyLots')).toHaveLength(1);
    expect(await balanceOf(env, A)).toBe(5);
  });

  it('concurrent deliveries of one purchase → exactly one energy grant', async () => {
    const env = setup();
    env.play.set('tok-c', { status: 'ok', body: playBody(SUBJECT_A) });
    const results = await Promise.all([1, 2, 3, 4].map(() => env.service.deliver(androidReq(SUBJECT_A, 'tok-c'))));
    expect(results.filter((r) => r.status === 'delivered' && r.created)).toHaveLength(1);
    expect(results.every((r) => r.status === 'delivered')).toBe(true);
    expect(await balanceOf(env, A)).toBe(5);
    expect(inCollection(env.store, 'energyLots')).toHaveLength(1);
    expect(inCollection(env.store, ENERGY_STORE_DELIVERIES)).toHaveLength(1);
    expect(env.store.readAfterWrite).toBe(0);
  });

  it('a second token carrying the same Play orderId → purchase_alias_conflict, no grant', async () => {
    const env = setup();
    env.play.set('tok-o1', { status: 'ok', body: playBody(SUBJECT_A, { orderId: 'GPA.d210-same' }) });
    env.play.set('tok-o2', { status: 'ok', body: playBody(SUBJECT_A, { orderId: 'GPA.d210-same' }) });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-o1'))).toMatchObject({ status: 'delivered', created: true });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-o2'))).toEqual({ status: 'rejected', reason: 'purchase_alias_conflict' });
    expect(await balanceOf(env, A)).toBe(5);
  });

  it('store already consumed and no lot of this owner → store_already_consumed (no grant)', async () => {
    const env = setup();
    env.play.set('tok-consumed', { status: 'ok', body: playBody(SUBJECT_A, { consumptionState: 1 }) });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-consumed'))).toEqual({ status: 'rejected', reason: 'store_already_consumed' });
    expect(env.store.docs.size).toBe(0);
  });
});

// ---------------------------------------------------------------- store finish ordering

describe('D-210 consume / ACK only after durable delivery', () => {
  it('delivery commit fails → no consume, nothing written, retry', async () => {
    const env = setup();
    env.play.set('tok-f', { status: 'ok', body: playBody(SUBJECT_A) });
    env.store.failCommit = (paths) => paths.some((p) => p.startsWith(`${ENERGY_STORE_DELIVERIES}/`));
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-f'))).toEqual({ status: 'retry', reason: 'store_unavailable' });
    expect(env.consumeCalls).toEqual([]);
    expect(env.store.docs.size).toBe(0);
    env.store.failCommit = null;
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-f'))).toMatchObject({ status: 'delivered', created: true, storeFinish: 'done' });
    expect(env.consumeCalls).toHaveLength(1);
    expect(await balanceOf(env, A)).toBe(5);
  });

  it('deleted / deleting owner → account_deleted before any write, no consume', async () => {
    const env = setup();
    env.play.set('tok-d', { status: 'ok', body: playBody(SUBJECT_A) });
    setBarrier(env.store, A);
    const before = snapshot(env.store);
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-d'))).toEqual({ status: 'rejected', reason: 'account_deleted' });
    expect(snapshot(env.store)).toBe(before);
    expect(env.consumeCalls).toEqual([]);
  });

  it('barrier lands between the delivery commit and the consume → no consume; sweep deletes the record; nothing is recreated', async () => {
    const env = setup();
    env.play.set('tok-x', { status: 'ok', body: playBody(SUBJECT_A) });
    env.store.failCommit = (paths) => {
      if (paths.some((p) => p.startsWith(`${ENERGY_STORE_DELIVERIES}/`))) setBarrier(env.store, A);
      return false;
    };
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-x'))).toMatchObject({ status: 'delivered', created: true, storeFinish: 'pending' });
    env.store.failCommit = null;
    expect(env.consumeCalls).toEqual([]);
    expect(deliveryOf(env, 'tok-x')).toMatchObject({ storeFinish: 'pending', storeFinishAttempts: 0 });
    await sweepOwnerEnergyRecords(env.store, A, () => START);
    expect(inCollection(env.store, ENERGY_STORE_DELIVERIES)).toEqual([]);
    expect(inCollection(env.store, 'energyBalances')).toEqual([]);
    const before = snapshot(env.store);
    expect(await env.service.recoverPendingStoreFinish(androidReq(SUBJECT_A, 'tok-x'))).toEqual({ status: 'not_found' });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-x'))).toEqual({ status: 'rejected', reason: 'account_deleted' });
    expect(snapshot(env.store)).toBe(before);
    expect(env.consumeCalls).toEqual([]);
  });
});

describe('D-210 transient store error after delivery + recovery', () => {
  it('consume 5xx / network → credit kept, storeFinish pending; retry consumes once, never a second credit', async () => {
    const env = setup();
    env.play.set('tok-t', { status: 'ok', body: playBody(SUBJECT_A) });
    env.consumeQueue.push({ status: 'unavailable', reason: 'play_http_503' }, 'throw');
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-t'))).toMatchObject({
      status: 'delivered', created: true, storeFinish: 'pending', storeFinishReason: 'play_http_503',
    });
    expect(await balanceOf(env, A)).toBe(5);
    expect(deliveryOf(env, 'tok-t')).toMatchObject({
      storeFinish: 'pending', storeFinishAttempts: 1, deliveryState: 'delivered_unfinished',
      lastStoreFinishReason: 'play_http_503', pendingPlayToken: 'tok-t',
    });
    // client retry: same purchase, consume throws → still pending (reason recorded), still one credit
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-t'))).toMatchObject({
      status: 'delivered', created: false, storeFinish: 'pending', storeFinishReason: 'consume_failed',
    });
    expect(deliveryOf(env, 'tok-t')).toMatchObject({ storeFinishAttempts: 2, lastStoreFinishReason: 'consume_failed' });
    // recovery path (no credit path at all): lots / balance untouched
    const lotsBefore = JSON.stringify(inCollection(env.store, 'energyLots'));
    const balanceBefore = JSON.stringify(inCollection(env.store, 'energyBalances'));
    expect(await env.service.recoverPendingStoreFinish(androidReq(SUBJECT_A, 'tok-t')))
      .toEqual({ status: 'recovered', storeFinish: 'done', storeFinishReason: null });
    expect(JSON.stringify(inCollection(env.store, 'energyLots'))).toBe(lotsBefore);
    expect(JSON.stringify(inCollection(env.store, 'energyBalances'))).toBe(balanceBefore);
    expect(deliveryOf(env, 'tok-t')).toMatchObject({
      storeFinish: 'done', storeFinishAttempts: 3, deliveryState: 'finished', pendingPlayToken: null,
    });
    expect(env.consumeCalls).toHaveLength(3);
    // finished: further recoveries / deliveries never consume again
    expect(await env.service.recoverPendingStoreFinish(androidReq(SUBJECT_A, 'tok-t')))
      .toEqual({ status: 'recovered', storeFinish: 'done', storeFinishReason: null });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-t'))).toMatchObject({ created: false, storeFinish: 'done' });
    expect(env.consumeCalls).toHaveLength(3);
    expect(await balanceOf(env, A)).toBe(5);
    expect(inCollection(env.store, 'energyLots')).toHaveLength(1);
    expect(env.store.readAfterWrite).toBe(0);
  });

  it('pending record + store now reports consumed → done without another consume (replay, no second credit)', async () => {
    const env = setup();
    env.play.set('tok-k', { status: 'ok', body: playBody(SUBJECT_A) });
    env.consumeQueue.push({ status: 'unavailable', reason: 'play_http_500' });
    await env.service.deliver(androidReq(SUBJECT_A, 'tok-k'));
    env.play.set('tok-k', { status: 'ok', body: playBody(SUBJECT_A, { consumptionState: 1 }) });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-k'))).toMatchObject({ status: 'delivered', created: false, storeFinish: 'done' });
    expect(env.consumeCalls).toHaveLength(1);
    expect(await balanceOf(env, A)).toBe(5);
  });

  it('recovery for a purchase of another owner is refused; unknown purchase → not_found', async () => {
    const env = setup();
    env.play.set('tok-own', { status: 'ok', body: playBody(SUBJECT_A) });
    env.consumeQueue.push({ status: 'unavailable', reason: 'play_http_500' });
    await env.service.deliver(androidReq(SUBJECT_A, 'tok-own'));
    env.play.set('tok-own', { status: 'ok', body: playBody(SUBJECT_B) });
    expect(await env.service.recoverPendingStoreFinish(androidReq(SUBJECT_B, 'tok-own')))
      .toEqual({ status: 'rejected', reason: 'purchase_bound_to_other_account' });
    env.play.set('tok-none', { status: 'ok', body: playBody(SUBJECT_A) });
    expect(await env.service.recoverPendingStoreFinish(androidReq(SUBJECT_A, 'tok-none'))).toEqual({ status: 'not_found' });
    expect(env.consumeCalls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- transient vs permanent

describe('D-210 transient vs permanent (R1: 404 unconfirmed, 410 definitive)', () => {
  it('consume answers: 404 unconfirmed / applicationNotFound / no status / 409 / 5xx → pending (retry); 410 → store_gone', () => {
    const state = (r: PlayEnergyConsumeResult | null) => classifyPlayConsume(r).state;
    expect(state({ status: 'consumed' })).toBe('done');
    expect(state({ status: 'http_error', httpStatus: 204 })).toBe('done');
    expect(state({ status: 'not_found', httpStatus: 404 })).toBe('pending');
    expect(state({ status: 'not_found', httpStatus: 404, reasons: ['applicationNotFound'] })).toBe('pending');
    expect(state({ status: 'not_found' })).toBe('pending');
    expect(state({ status: 'not_found', httpStatus: 410 })).toBe('store_gone');
    expect(state({ status: 'http_error', httpStatus: 410 })).toBe('store_gone');
    expect(state({ status: 'not_found', httpStatus: 410, reasons: ['applicationNotFound'] })).toBe('pending');
    // K5: 409 concurrentUpdate is never "done"
    expect(classifyPlayConsume({ status: 'http_error', httpStatus: 409 })).toEqual({ state: 'pending', reason: 'consume_conflict_409' });
    expect(classifyPlayConsume({ status: 'http_error', httpStatus: 503 })).toEqual({ state: 'pending', reason: 'consume_http_503' });
    expect(state({ status: 'unavailable', reason: 'play_http_503' })).toBe('pending');
    expect(state(null)).toBe('pending');
  });

  it('K5: consume 409 keeps the delivery pending with the reason recorded; next retry finishes once', async () => {
    const env = setup();
    env.play.set('tok-409', { status: 'ok', body: playBody(SUBJECT_A) });
    env.consumeQueue.push({ status: 'http_error', httpStatus: 409 });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-409'))).toMatchObject({
      storeFinish: 'pending', storeFinishReason: 'consume_conflict_409',
    });
    expect(deliveryOf(env, 'tok-409')).toMatchObject({ storeFinish: 'pending', lastStoreFinishReason: 'consume_conflict_409' });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-409'))).toMatchObject({ created: false, storeFinish: 'done' });
    expect(await balanceOf(env, A)).toBe(5);
  });

  it('K3: Play quantity > 1 → multi_quantity_unsupported (no credit)', async () => {
    const env = setup();
    env.play.set('tok-q', { status: 'ok', body: playBody(SUBJECT_A, { quantity: 2 }) });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-q'))).toEqual({ status: 'rejected', reason: 'multi_quantity_unsupported' });
    expect(env.store.docs.size).toBe(0);
  });

  it('K4: Apple decoder failure (thrown / provider_unavailable) → retry, not rejected; bad signature → rejected', async () => {
    const store = new StrictStore();
    const clock = { now: () => new Date(START) };
    const appleWith = (decode: () => Promise<unknown>) => createAppleEnergyVerifier({
      decoder: { decode: decode as never },
      bundleId: BUNDLE,
      environmentPolicy: { appEnv: 'production', applePreferEnvironment: 'Production' },
      appleAccountTokenFor: async () => APPLE_TOKEN_A,
      catalog: CATALOG,
    });
    const svc = (decode: () => Promise<unknown>) => createEnergyPackService({
      firestore: store, clock, verifiers: { play: { verify: async () => { throw new Error('unused'); } }, apple: appleWith(decode) },
      playFinisher: UNWIRED_PLAY_ENERGY_FINISHER,
    });
    expect(await svc(async () => { throw new Error('synthetic_fetch_failure'); }).deliver(iosReq(SUBJECT_A, 'jws')))
      .toEqual({ status: 'retry', reason: 'provider_unavailable' });
    expect(await svc(async () => ({ ok: false, reason: 'provider_unavailable' })).deliver(iosReq(SUBJECT_A, 'jws')))
      .toEqual({ status: 'retry', reason: 'provider_unavailable' });
    expect(await svc(async () => ({ ok: false, reason: 'invalid_signature' })).deliver(iosReq(SUBJECT_A, 'jws')))
      .toEqual({ status: 'rejected', reason: 'signature_unverified' });
    expect(store.docs.size).toBe(0);
  });

  it('consume 404 keeps the record pending; consume 410 is terminal (no further consume), credit kept', async () => {
    const env = setup();
    env.play.set('tok-404', { status: 'ok', body: playBody(SUBJECT_A) });
    env.consumeQueue.push({ status: 'not_found', httpStatus: 404 });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-404'))).toMatchObject({ storeFinish: 'pending' });
    env.consumeQueue.push({ status: 'not_found', httpStatus: 410 });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-404'))).toMatchObject({ created: false, storeFinish: 'store_gone' });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-404'))).toMatchObject({ created: false, storeFinish: 'store_gone' });
    expect(env.consumeCalls).toHaveLength(2);
    expect(await balanceOf(env, A)).toBe(5);
  });

  it('verification lookup: 404 unconfirmed / applicationNotFound / 5xx / thrown → retry, no credit; 410 → rejected', async () => {
    const env = setup();
    env.play.set('tok-v404', { status: 'not_found', httpStatus: 404 });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-v404'))).toEqual({ status: 'retry', reason: 'play_not_found_unconfirmed' });
    env.play.set('tok-vbare', { status: 'not_found' });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-vbare'))).toEqual({ status: 'retry', reason: 'play_not_found_unconfirmed' });
    env.play.set('tok-vcfg', { status: 'not_found', httpStatus: 404, reasons: ['applicationNotFound'] });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-vcfg'))).toEqual({ status: 'retry', reason: 'play_application_not_found' });
    env.play.set('tok-v5xx', { status: 'unavailable', reason: 'play_http_503' });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-v5xx'))).toEqual({ status: 'retry', reason: 'play_http_503' });
    env.play.set('tok-v410', { status: 'not_found', httpStatus: 410 });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-v410'))).toEqual({ status: 'rejected', reason: 'purchase_inactive' });
    env.play.set('tok-pend', { status: 'ok', body: playBody(SUBJECT_A, { purchaseState: 2 }) });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-pend'))).toEqual({ status: 'pending', reason: 'product_pending' });
    env.play.set('tok-cancel', { status: 'ok', body: playBody(SUBJECT_A, { purchaseState: 1 }) });
    expect(await env.service.deliver(androidReq(SUBJECT_A, 'tok-cancel'))).toEqual({ status: 'rejected', reason: 'purchase_inactive' });
    expect(env.store.docs.size).toBe(0);
    expect(env.consumeCalls).toEqual([]);
  });

  it('a throwing verifier and a missing store → retry (never a credit)', async () => {
    const store = new StrictStore();
    const clock = { now: () => new Date(START) };
    const boom = { verify: async () => { throw new Error('synthetic'); } };
    const svc = createEnergyPackService({ firestore: store, clock, verifiers: { play: boom, apple: boom }, playFinisher: UNWIRED_PLAY_ENERGY_FINISHER });
    expect(await svc.deliver(androidReq(SUBJECT_A, 'tok'))).toEqual({ status: 'retry', reason: 'provider_unavailable' });
    const none = createEnergyPackService({ firestore: null, clock, verifiers: { play: boom, apple: boom }, playFinisher: UNWIRED_PLAY_ENERGY_FINISHER });
    expect(await none.deliver(androidReq(SUBJECT_A, 'tok'))).toEqual({ status: 'retry', reason: 'store_unavailable' });
    expect(store.docs.size).toBe(0);
  });

  it('production placeholder consume is fail-closed (pending, no network)', async () => {
    expect(await UNWIRED_PLAY_ENERGY_FINISHER.consume({ productId: PACK, purchaseToken: 't' }))
      .toEqual({ status: 'unavailable', reason: 'play_consume_unwired' });
  });
});
