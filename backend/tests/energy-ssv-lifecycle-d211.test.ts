/**
 * D-211 — rewarded-ad energy SSV: slot lifecycle + caller gates (PO D-211 §7 / §8) — LOCAL ONLY.
 *
 * StrictStore: in-memory, serialized, buffered transactions that REFUSE a
 * transactional read after a write. RacingStore: in-memory OPTIMISTIC
 * transactions that interleave and abort + retry on a conflicting commit.
 * Neither is evidence of real Firestore behaviour (no emulator, no
 * production). The AdMob signature verifier and the rate limiter are FAKES;
 * secrets, ad units, catalog, windows, ceilings, rate limits and ids are
 * SYNTHETIC test values, NOT product values. No route is registered.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId } from '../src/account/deletion-barrier.js';
import type { AdMobSsvInput } from '../src/ads/admob-ssv.js';
import { identityKeyFromIp, identityKeyFromOpaqueToken, identityKeyFromSubject } from '../src/auth/identity.js';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { createEnergyCatalog, type EnergyCatalog } from '../src/energy/energy-catalog.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import { ENERGY_AD_ATTEMPTS, type IssuedEnergyAdAttempt } from '../src/energy/ssv/energy-ad-attempts.js';
import {
  ENERGY_AD_DAILY,
  ENERGY_AD_DAILY_GLOBAL,
  EnergyAdError,
  resolveEnergyAdPolicy,
  type EnergyAdPolicyInput,
} from '../src/energy/ssv/energy-ad-caps.js';
import { createEnergyAdRewards, type EnergyAdRewards } from '../src/energy/ssv/energy-ad-credit.js';
import {
  createEnergyAdAttemptService,
  resolveEnergyAdGates,
  type EnergyAdCaller,
  type EnergyAdGateInput,
  type EnergyAdRateLimiter,
} from '../src/energy/ssv/energy-ad-gates.js';
import { FailClosedSharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { createSsvEnergyVerifier } from '../src/energy/verifiers/testing/energy-test-verifiers.js';

const A = identityKeyFromSubject('d211-subject-a');
const B = identityKeyFromSubject('d211-subject-b');
const C = identityKeyFromSubject('d211-subject-c');
const UNIT = 'synthetic-energy-unit-a';
const SECRET = 'd211-synthetic-claim-secret-0123456789abcdef';
const START = Date.UTC(2026, 11, 6, 12, 0, 0);
const MIN = 60_000;
/** SYNTHETIC windows (not product values): start 2 min, callback acceptance 60 min. */
const START_WINDOW = 2 * MIN;
const ACCEPT_WINDOW = 60 * MIN;
const GOOD_KEY = '7';
const GOOD_SIG = 'synthetic-good-signature';
const CATALOG: EnergyCatalog = createEnergyCatalog({ ad_ssv: { [UNIT]: 5 } }, { fortuneProductIds: [] });
const DAY = '2026-12-06';

type Doc = Record<string, unknown>;
type Snap = { exists: boolean; data: () => Doc | undefined };

class StrictStore implements FirestoreLike {
  readonly docs = new Map<string, Doc>();
  transactions = 0;
  readAfterWrite = 0;
  private queue: Promise<unknown> = Promise.resolve();

  private snap(path: string): Snap {
    const data = this.docs.get(path);
    return { exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined) };
  }

  collection(name: string) {
    const ref = (path: string) => ({ path, get: async () => this.snap(path) });
    return { doc: (id: string) => ref(`${name}/${id}`) };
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
    for (const [p, data] of pending) {
      if (data === null) this.docs.delete(p);
      else this.docs.set(p, data);
    }
    return result;
  }
}

class ConflictError extends Error {
  readonly code = 10;
}

/** Optimistic interleaving transactions (models contention, not Firestore itself). */
class RacingStore implements FirestoreLike {
  readonly docs = new Map<string, { data: Doc; v: number }>();
  conflicts = 0;

  private snap(path: string): Snap {
    const entry = this.docs.get(path);
    return { exists: entry !== undefined, data: () => (entry ? structuredClone(entry.data) : undefined) };
  }

  collection(name: string) {
    const ref = (path: string) => ({ path, get: async () => this.snap(path) });
    return { doc: (id: string) => ref(`${name}/${id}`) };
  }

  async runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    for (let attempt = 0; attempt < 400; attempt++) {
      try {
        return await this.execute(fn);
      } catch (error) {
        if (!(error instanceof ConflictError)) throw error;
        this.conflicts += 1;
      }
    }
    throw new Error('racing_store_too_many_conflicts');
  }

  private async execute<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    const reads = new Map<string, number>();
    const pending = new Map<string, Doc | null>();
    let wrote = false;
    const path = (r: unknown) => (r as { path: string }).path;
    const tx: FirestoreTransactionLike = {
      get: async (r) => {
        if (wrote) throw new Error('racing_store_read_after_write');
        const p = path(r);
        if (!reads.has(p)) reads.set(p, this.docs.get(p)?.v ?? 0);
        const result = this.snap(p);
        await new Promise((resolve) => setTimeout(resolve, 0));
        return result;
      },
      set: (r, data) => { wrote = true; pending.set(path(r), structuredClone(data)); },
      update: (r, data) => {
        wrote = true;
        const current = pending.has(path(r)) ? pending.get(path(r)) : this.docs.get(path(r))?.data;
        if (!current) throw new Error('document_missing');
        pending.set(path(r), { ...current, ...structuredClone(data) });
      },
      delete: (r) => { wrote = true; pending.set(path(r), null); },
    };
    const result = await fn(tx);
    for (const [p, v] of reads) if ((this.docs.get(p)?.v ?? 0) !== v) throw new ConflictError('conflict');
    for (const [p, data] of pending) {
      const v = (this.docs.get(p)?.v ?? 0) + 1;
      if (data === null) this.docs.delete(p);
      else this.docs.set(p, { data, v });
    }
    return result;
  }
}

const snapshot = (store: StrictStore) => JSON.stringify([...store.docs.entries()].sort());
const reservedTotal = (doc: Doc | undefined) =>
  Object.values((doc?.reservations ?? {}) as Record<string, number>).reduce((a, b) => a + b, 0);
const racingDoc = (store: RacingStore, path: string) => store.docs.get(path)?.data;

const basePolicy = (over: Partial<EnergyAdPolicyInput> = {}): EnergyAdPolicyInput => ({
  claimSecret: SECRET,
  adUnitIds: [UNIT],
  catalog: CATALOG,
  catalogVersion: 'synthetic-catalog-v1',
  ledgerTarget: 'production',
  perUserDailyCap: 3,
  globalDailyCap: 10,
  startWindowMs: START_WINDOW,
  callbackAcceptWindowMs: ACCEPT_WINDOW,
  ...over,
});

type Enabled = Extract<EnergyAdRewards, { enabled: true }>;

function setup<S extends FirestoreLike>(store: S, over: Partial<EnergyAdPolicyInput> = {}, start = START) {
  let now = start;
  const clock = { now: () => new Date(now) };
  const ledger = new FirestoreEnergyLedger(store, clock);
  const r = createEnergyAdRewards({ firestore: store, ledger, clock, policy: basePolicy(over) });
  if (!r.enabled) throw new Error(`expected enabled rewards, got ${r.reason}`);
  const rewards: Enabled = r;
  const boundary = createSsvEnergyVerifier({
    signatureVerifier: { async verify(i: AdMobSsvInput) { return i.keyId === GOOD_KEY && i.signature === GOOD_SIG; } },
    claimVerifier: rewards.policy.claims,
    attempts: rewards.attempts,
    nowMs: () => now,
    catalog: CATALOG,
  });
  return { store, ledger, rewards, boundary, setNow: (ms: number) => { now = ms; } };
}
type Env<S extends FirestoreLike = StrictStore> = ReturnType<typeof setup<S>>;

function ssvUrl(transactionId: string, customData: string, timestamp = '1'): string {
  return `/v1/ads/energy-ssv?ad_network=synthetic&ad_unit=${UNIT}&custom_data=${customData}`
    + `&reward_amount=999&reward_item=energy&timestamp=${timestamp}&transaction_id=${transactionId}`
    + `&signature=${GOOD_SIG}&key_id=${GOOD_KEY}`;
}

const credit = <S extends FirestoreLike>(env: Env<S>, transactionId: string, customData: string, timestamp = '1') =>
  env.rewards.credit.creditFromSsv(env.boundary, { rawUrl: ssvUrl(transactionId, customData, timestamp) });

const balance = async <S extends FirestoreLike>(env: Env<S>, who: string) => (await env.ledger.getBalance(who)).available;

async function errorCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof EnergyAdError) return e.code;
    return `other:${e instanceof Error ? e.message : String(e)}`;
  }
}

const globalDoc = (env: Env, day = DAY) => env.store.docs.get(`${ENERGY_AD_DAILY_GLOBAL}/${day}`);
const attemptDoc = (env: Env, id: string) => env.store.docs.get(`${ENERGY_AD_ATTEMPTS}/${id}`);
/** First server time at which a reservation ending at `ms` is no longer active. */
const afterBucket = (ms: number) => Math.ceil(ms / MIN) * MIN + 1;

// ---------------------------------------------------------------- 1. unused attempt frees its slot

describe('D-211 1. kullanılmayan attempt slotu serbest bırakır', () => {
  it('issue reserves in the START bucket; never started → slot free after the start window (person + global)', async () => {
    const env = setup(new StrictStore(), { perUserDailyCap: 1, globalDailyCap: 1 });
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    expect(attemptDoc(env, a1.attemptId)).toMatchObject({ schemaVersion: 3, startedAtMs: null, startExpiresAtMs: START + START_WINDOW, acceptUntilMs: START + ACCEPT_WINDOW });
    expect(Object.keys(globalDoc(env)!.reservations as object)).toEqual([String(Math.ceil((START + START_WINDOW) / MIN))]);
    // inside the start window: the slot is held (person open-attempt limit + global cap)
    env.setNow(a1.startExpiresAtMs);
    expect(await errorCode(env.rewards.attempts.issue(A, UNIT))).toBe('open_attempt_limit');
    expect(await errorCode(env.rewards.attempts.issue(B, UNIT))).toBe('global_cap_reached');
    // right after the start bucket: free again, long before acceptUntilMs (D-210 held it ~60 min)
    env.setNow(afterBucket(a1.startExpiresAtMs));
    const b1 = await env.rewards.attempts.issue(B, UNIT);
    // global counter: A's lapsed bucket pruned, only B's start bucket remains
    expect(reservedTotal(globalDoc(env))).toBe(1);
    expect(Object.keys(globalDoc(env)!.reservations as object)).toEqual([String(Math.ceil(b1.startExpiresAtMs / MIN))]);
    // after B's start window too: A's personal slot is also free (person + global counters drop)
    env.setNow(afterBucket(b1.startExpiresAtMs));
    const a2 = await env.rewards.attempts.issue(A, UNIT);
    const personalA = [...env.store.docs.entries()].find(([p, d]) => p.startsWith(`${ENERGY_AD_DAILY}/`) && d.identityKey === A)![1];
    expect(personalA).toMatchObject({ count: 0, reservations: { [String(Math.ceil(a2.startExpiresAtMs / MIN))]: 1 } });
    expect(reservedTotal(globalDoc(env))).toBe(1);
    expect(env.store.readAfterWrite).toBe(0);
  });

  it('start-ack after the start window → attempt_expired, nothing written', async () => {
    const env = setup(new StrictStore());
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    env.setNow(a1.startExpiresAtMs + 1);
    const before = snapshot(env.store);
    expect(await errorCode(env.rewards.attempts.start(A, a1.attemptId))).toBe('attempt_expired');
    expect(snapshot(env.store)).toBe(before);
  });
});

// ---------------------------------------------------------------- 2. delayed callback

describe('D-211 2. gecikmeli callback', () => {
  it('started (ack) attempt: others fill the ceiling, the late callback is still credited; global never exceeded', async () => {
    const env = setup(new StrictStore(), { perUserDailyCap: 1, globalDailyCap: 2 });
    const late = await env.rewards.attempts.issue(A, UNIT);
    env.setNow(START + MIN);
    const ack = await env.rewards.attempts.start(A, late.attemptId);
    expect(ack).toEqual({ attemptId: late.attemptId, startedAtMs: START + MIN, acceptUntilMs: late.acceptUntilMs, alreadyStarted: false });
    expect(Object.keys(globalDoc(env)!.reservations as object)).toEqual([String(Math.ceil(late.acceptUntilMs / MIN))]);
    // start window over: B takes the remaining slot, C is refused
    env.setNow(START + 10 * MIN);
    const b1 = await env.rewards.attempts.issue(B, UNIT);
    expect((await credit(env, 'd211-b', b1.customData)).ok).toBe(true);
    expect(await errorCode(env.rewards.attempts.issue(C, UNIT))).toBe('global_cap_reached');
    env.setNow(START + 55 * MIN);
    expect(await credit(env, 'd211-late', late.customData)).toMatchObject({ ok: true, amount: 5 });
    expect(globalDoc(env)).toMatchObject({ count: 2, reservations: {} });
    expect(await balance(env, A)).toBe(5);
  });

  it('NOT started, start reservation lapsed, capacity left → credited (no reservation consumed)', async () => {
    const env = setup(new StrictStore(), { perUserDailyCap: 1, globalDailyCap: 2 });
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    env.setNow(START + 40 * MIN);
    expect(await credit(env, 'd211-unacked-ok', a1.customData)).toMatchObject({ ok: true, amount: 5 });
    expect(globalDoc(env)).toMatchObject({ count: 1, reservations: {} });
    expect(attemptDoc(env, a1.attemptId)).toMatchObject({ startedAtMs: null, consumedAtMs: START + 40 * MIN });
  });

  it('NOT started, start reservation lapsed, ceiling full meanwhile → refused (documented loss risk), nothing written', async () => {
    const env = setup(new StrictStore(), { perUserDailyCap: 1, globalDailyCap: 1 });
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    env.setNow(afterBucket(a1.startExpiresAtMs));
    const b1 = await env.rewards.attempts.issue(B, UNIT);
    // B started its ad: B's slot is held for the whole acceptance window
    await env.rewards.attempts.start(B, b1.attemptId);
    env.setNow(START + 30 * MIN);
    const before = snapshot(env.store);
    expect(await credit(env, 'd211-unacked-full', a1.customData)).toEqual({ ok: false, reason: 'global_cap_reached' });
    expect(snapshot(env.store)).toBe(before);
    expect((await credit(env, 'd211-b-full', b1.customData)).ok).toBe(true);
    expect(globalDoc(env)).toMatchObject({ count: 1 });
    // personal ceiling refusal too (A credited once, a second unacked attempt lapses)
    const env2 = setup(new StrictStore(), { perUserDailyCap: 1, globalDailyCap: 5 });
    const x = await env2.rewards.attempts.issue(A, UNIT);
    env2.setNow(afterBucket(x.startExpiresAtMs));
    const y = await env2.rewards.attempts.issue(A, UNIT);
    expect((await credit(env2, 'd211-y', y.customData)).ok).toBe(true);
    const before2 = snapshot(env2.store);
    expect(await credit(env2, 'd211-x', x.customData)).toEqual({ ok: false, reason: 'daily_cap_reached' });
    expect(snapshot(env2.store)).toBe(before2);
    expect(await balance(env2, A)).toBe(5);
  });

  it('unstarted callback inside the start window consumes its own reservation', async () => {
    const env = setup(new StrictStore(), { perUserDailyCap: 1, globalDailyCap: 1 });
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    env.setNow(START + MIN);
    expect((await credit(env, 'd211-fast', a1.customData)).ok).toBe(true);
    expect(globalDoc(env)).toMatchObject({ count: 1, reservations: {} });
  });

  it('started attempt with a missing reservation → corrupt_state, nothing written', async () => {
    const env = setup(new StrictStore());
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    await env.rewards.attempts.start(A, a1.attemptId);
    const path = `${ENERGY_AD_DAILY_GLOBAL}/${DAY}`;
    env.store.docs.set(path, { ...env.store.docs.get(path)!, reservations: {} });
    env.setNow(START + 30 * MIN);
    const before = snapshot(env.store);
    expect(await credit(env, 'd211-corrupt', a1.customData)).toEqual({ ok: false, reason: 'corrupt_state' });
    expect(snapshot(env.store)).toBe(before);
  });
});

// ---------------------------------------------------------------- 3. start-ack rules

describe('D-211 3. start-ack (sahiplik, idempotency, tek kullanım)', () => {
  it('owner only; idempotent; consumed / unknown / malformed refused; nothing written on refusal', async () => {
    const env = setup(new StrictStore());
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    const before = snapshot(env.store);
    expect(await errorCode(env.rewards.attempts.start(B, a1.attemptId))).toBe('owner_mismatch');
    expect(await errorCode(env.rewards.attempts.start(A, 'not-an-attempt'))).toBe('attempt_not_found');
    expect(await errorCode(env.rewards.attempts.start(A, 'A'.repeat(22)))).toBe('attempt_not_found');
    expect(await errorCode(env.rewards.attempts.start(' ', a1.attemptId))).toBe('invalid_input');
    expect(snapshot(env.store)).toBe(before);
    const first = await env.rewards.attempts.start(A, a1.attemptId);
    expect(first.alreadyStarted).toBe(false);
    const afterFirst = snapshot(env.store);
    env.setNow(START + MIN);
    expect(await env.rewards.attempts.start(A, a1.attemptId)).toEqual({ ...first, alreadyStarted: true });
    // idempotent even after the start window; nothing written
    env.setNow(START + 30 * MIN);
    expect((await env.rewards.attempts.start(A, a1.attemptId)).alreadyStarted).toBe(true);
    expect(snapshot(env.store)).toBe(afterFirst);
    expect((await credit(env, 'd211-ack-1', a1.customData)).ok).toBe(true);
    const afterCredit = snapshot(env.store);
    expect(await errorCode(env.rewards.attempts.start(A, a1.attemptId))).toBe('attempt_consumed');
    expect(snapshot(env.store)).toBe(afterCredit);
  });

  it('callback before the ack (fast ad): credited; the late ack is refused as consumed; replay → alreadyCredited', async () => {
    const env = setup(new StrictStore());
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    const first = await credit(env, 'd211-order', a1.customData);
    if (!first.ok) throw new Error('expected credit');
    expect(await errorCode(env.rewards.attempts.start(A, a1.attemptId))).toBe('attempt_consumed');
    env.setNow(START + 20 * MIN);
    expect(await credit(env, 'd211-order', a1.customData)).toEqual({ ok: true, alreadyCredited: true, lotId: first.lotId, attemptId: a1.attemptId });
    expect(await balance(env, A)).toBe(5);
  });

  it('account deletion barrier blocks the ack', async () => {
    const env = setup(new StrictStore());
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    env.store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(A)}`, { status: 'deleting' });
    const before = snapshot(env.store);
    expect(await errorCode(env.rewards.attempts.start(A, a1.attemptId))).toMatch(/^other:/);
    expect(snapshot(env.store)).toBe(before);
  });
});

// ---------------------------------------------------------------- 4. capacity under contention

describe('D-211 4. günlük kapasite (RacingStore eşzamanlı yarış)', () => {
  it('issue / ack / late callbacks racing: person + global ceilings never exceeded, every started ad credited', async () => {
    const env = setup(new RacingStore(), { perUserDailyCap: 1, globalDailyCap: 5 });
    const first = Array.from({ length: 10 }, (_, i) => identityKeyFromSubject(`d211-r1-${i}`));
    const r1 = await Promise.allSettled(first.map((id) => env.rewards.attempts.issue(id, UNIT)));
    const issued1 = r1.flatMap((r, i) => (r.status === 'fulfilled' ? [{ id: first[i], a: r.value }] : []));
    expect(issued1).toHaveLength(5);
    // 3 of them start (ack) concurrently
    const acked = issued1.slice(0, 3);
    const unacked = issued1.slice(3);
    await Promise.all(acked.map(({ id, a }) => env.rewards.attempts.start(id, a.attemptId)));
    // start window over: 2 unacked slots are free again → exactly 2 newcomers get in
    env.setNow(afterBucket(START + START_WINDOW));
    const second = Array.from({ length: 10 }, (_, i) => identityKeyFromSubject(`d211-r2-${i}`));
    const r2 = await Promise.allSettled(second.map((id) => env.rewards.attempts.issue(id, UNIT)));
    const issued2 = r2.flatMap((r, i) => (r.status === 'fulfilled' ? [{ id: second[i], a: r.value }] : []));
    expect(issued2).toHaveLength(2);
    for (const r of r2) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'global_cap_reached' });
    // everything credits at once: acked + newcomers (held slots) and the lapsed unacked ones (capacity only)
    const all: Array<{ a: IssuedEnergyAdAttempt; tag: string }> = [
      ...acked.map(({ a }, i) => ({ a, tag: `acked-${i}` })),
      ...issued2.map(({ a }, i) => ({ a, tag: `new-${i}` })),
      ...unacked.map(({ a }, i) => ({ a, tag: `lapsed-${i}` })),
    ];
    const results = await Promise.all(all.map(({ a, tag }) => credit(env, `d211-race-${tag}`, a.customData)));
    results.slice(0, 5).forEach((r) => expect(r).toMatchObject({ ok: true, amount: 5 }));
    results.slice(5).forEach((r) => expect(r).toEqual({ ok: false, reason: 'global_cap_reached' }));
    const g = racingDoc(env.store, `${ENERGY_AD_DAILY_GLOBAL}/${DAY}`)!;
    expect(g).toMatchObject({ count: 5, reservations: {} });
    expect(env.store.conflicts).toBeGreaterThan(0);
  });

  it('one identity racing issue against per-user cap 2 and open limit 1 → exactly one open slot', async () => {
    const env = setup(new RacingStore(), { perUserDailyCap: 2, globalDailyCap: 100, maxOpenAttemptsPerUser: 1 });
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => env.rewards.attempts.issue(A, UNIT)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'open_attempt_limit' });
  });
});

// ---------------------------------------------------------------- 5. open-attempt limit (policy)

describe('D-211 5. kişi başına eşzamanlı açık attempt limiti', () => {
  it('limit 1: second open attempt refused; after credit or lapse a new one is allowed', async () => {
    const env = setup(new StrictStore(), { perUserDailyCap: 3, maxOpenAttemptsPerUser: 1 });
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    const before = snapshot(env.store);
    expect(await errorCode(env.rewards.attempts.issue(A, UNIT))).toBe('open_attempt_limit');
    expect(snapshot(env.store)).toBe(before);
    expect((await env.rewards.attempts.issue(B, UNIT)).attemptId).toBeTruthy();
    expect((await credit(env, 'd211-open-1', a1.customData)).ok).toBe(true);
    const a2 = await env.rewards.attempts.issue(A, UNIT);
    env.setNow(afterBucket(a2.startExpiresAtMs));
    expect((await env.rewards.attempts.issue(A, UNIT)).attemptId).toBeTruthy();
  });

  it('absent → bound is the per-user ceiling; invalid / above per-user ceiling → disabled', () => {
    const ok = resolveEnergyAdPolicy(basePolicy());
    if (!ok.enabled) throw new Error('expected enabled');
    expect(ok.policy.maxOpenAttemptsPerUser).toBe(3);
    for (const v of [0, -1, 1.5, 4, Number.NaN, '1' as unknown as number]) {
      expect(resolveEnergyAdPolicy(basePolicy({ maxOpenAttemptsPerUser: v })), String(v)).toEqual({ enabled: false, reason: 'caps_unconfigured' });
    }
    const two = resolveEnergyAdPolicy(basePolicy({ maxOpenAttemptsPerUser: 2 }));
    expect(two.enabled && two.policy.maxOpenAttemptsPerUser).toBe(2);
  });
});

// ---------------------------------------------------------------- 6. caller gates

class FakeLimiter implements EnergyAdRateLimiter {
  readonly calls: Array<{ scope: string; key: string; max: number; windowMs: number }> = [];
  private readonly counts = new Map<string, number>();
  throws = false;
  async consume(scope: string, key: string, max: number, windowMs: number): Promise<boolean> {
    if (this.throws) throw new Error('limiter_down');
    this.calls.push({ scope, key, max, windowMs });
    const id = `${scope}|${key}`;
    const n = this.counts.get(id) ?? 0;
    if (n >= max) return false;
    this.counts.set(id, n + 1);
    return true;
  }
}

const caller = (over: Partial<Record<keyof EnergyAdCaller, unknown>> = {}): EnergyAdCaller =>
  ({ identityKey: A, signInProvider: 'google.com', appCheckVerified: true, ...over }) as EnergyAdCaller;

function gated(over: Partial<EnergyAdGateInput> = {}, policy: Partial<EnergyAdPolicyInput> = {}) {
  const env = setup(new StrictStore(), policy);
  const limiter = new FakeLimiter();
  const service = createEnergyAdAttemptService(env.rewards, { rateLimiter: limiter, accountMaxPerWindow: 3, rateWindowMs: MIN, ...over });
  return { env, limiter, service };
}

describe('D-211 6. güvenlik kapıları (servis girdisi, fail closed)', () => {
  it('happy path: verified subject, non-anonymous provider, App Check verified, under the limit → issue + start', async () => {
    const { env, limiter, service } = gated();
    const issued = await service.issue(caller(), UNIT);
    if (!issued.ok) throw new Error(issued.reason);
    const started = await service.start(caller(), issued.attempt.attemptId);
    expect(started).toMatchObject({ ok: true, started: { attemptId: issued.attempt.attemptId, alreadyStarted: false } });
    expect(limiter.calls.map((c) => c.scope)).toEqual(['energy-ad-issue:account', 'energy-ad-start:account']);
    expect(limiter.calls.every((c) => c.key === A && c.max === 3 && c.windowMs === MIN)).toBe(true);
    expect(attemptDoc(env, issued.attempt.attemptId)).toMatchObject({ startedAtMs: START });
  });

  it('unauthenticated / non-JWT identities → refused before rate limit, nothing written', async () => {
    const { env, limiter, service } = gated();
    for (const identityKey of [undefined, null, '', ' ', 'uid-123', identityKeyFromIp('1.2.3.4'), identityKeyFromOpaqueToken('t'), `${A} `]) {
      expect(await service.issue(caller({ identityKey }), UNIT), String(identityKey)).toEqual({ ok: false, reason: 'unauthenticated' });
      expect(await service.start(caller({ identityKey }), 'A'.repeat(22))).toEqual({ ok: false, reason: 'unauthenticated' });
    }
    expect(limiter.calls).toHaveLength(0);
    expect(env.store.docs.size).toBe(0);
  });

  it('anonymous (or unknown sign-in provider) → no issue, no start-ack', async () => {
    const { env, limiter, service } = gated();
    const real = await service.issue(caller(), UNIT);
    if (!real.ok) throw new Error(real.reason);
    const before = snapshot(env.store);
    const callsBefore = limiter.calls.length;
    for (const signInProvider of ['anonymous', ' anonymous ', '', '  ', undefined, null, 1, true]) {
      expect(await service.issue(caller({ signInProvider }), UNIT), String(signInProvider)).toEqual({ ok: false, reason: 'anonymous_not_allowed' });
      expect(await service.start(caller({ signInProvider }), real.attempt.attemptId)).toEqual({ ok: false, reason: 'anonymous_not_allowed' });
    }
    expect(snapshot(env.store)).toBe(before);
    expect(limiter.calls.length).toBe(callsBefore);
  });

  it('App Check not verified (missing / bypass / truthy non-true) → refused', async () => {
    const { env, limiter, service } = gated();
    for (const appCheckVerified of [undefined, null, false, 'true', 1, {}]) {
      expect(await service.issue(caller({ appCheckVerified }), UNIT), String(appCheckVerified)).toEqual({ ok: false, reason: 'app_check_required' });
      expect(await service.start(caller({ appCheckVerified }), 'A'.repeat(22))).toEqual({ ok: false, reason: 'app_check_required' });
    }
    expect(limiter.calls).toHaveLength(0);
    expect(env.store.docs.size).toBe(0);
  });

  it('rate limit exceeded → rate_limited (no attempt written); limiter failure → unavailable; FailClosed store → rate_limited', async () => {
    const { env, limiter, service } = gated({ accountMaxPerWindow: 2 }, { perUserDailyCap: 10, globalDailyCap: 10 });
    expect((await service.issue(caller(), UNIT)).ok).toBe(true);
    expect((await service.issue(caller(), UNIT)).ok).toBe(true);
    const before = snapshot(env.store);
    expect(await service.issue(caller(), UNIT)).toEqual({ ok: false, reason: 'rate_limited' });
    expect(snapshot(env.store)).toBe(before);
    // another account is not affected
    expect((await service.issue(caller({ identityKey: B }), UNIT)).ok).toBe(true);
    limiter.throws = true;
    expect(await service.issue(caller({ identityKey: C }), UNIT)).toEqual({ ok: false, reason: 'unavailable' });
    const failClosed = createEnergyAdAttemptService(env.rewards, { rateLimiter: new FailClosedSharedWindowStore(), accountMaxPerWindow: 5, rateWindowMs: MIN });
    expect(await failClosed.issue(caller({ identityKey: C }), UNIT)).toEqual({ ok: false, reason: 'rate_limited' });
  });

  it('device limit configured → device key required and limited per device', async () => {
    const { limiter, service } = gated({ deviceMaxPerWindow: 1, accountMaxPerWindow: 5 }, { perUserDailyCap: 10, globalDailyCap: 10 });
    expect(await service.issue(caller(), UNIT)).toEqual({ ok: false, reason: 'device_required' });
    expect(await service.issue(caller({ deviceKey: ' dev ' }), UNIT)).toEqual({ ok: false, reason: 'device_required' });
    expect((await service.issue(caller({ deviceKey: 'dev-1' }), UNIT)).ok).toBe(true);
    expect(await service.issue(caller({ identityKey: B, deviceKey: 'dev-1' }), UNIT)).toEqual({ ok: false, reason: 'rate_limited' });
    expect(limiter.calls.some((c) => c.scope === 'energy-ad-issue:device' && c.key === 'dev-1')).toBe(true);
  });

  it('gate parameters missing / invalid → disabled, nothing consumed or written; disabled rewards → disabled', async () => {
    const env = setup(new StrictStore());
    const limiter = new FakeLimiter();
    const bad: Array<EnergyAdGateInput | null | undefined> = [
      null, undefined, {}, { rateLimiter: limiter }, { rateLimiter: limiter, accountMaxPerWindow: 3 },
      { rateLimiter: limiter, rateWindowMs: MIN }, { rateLimiter: limiter, accountMaxPerWindow: 0, rateWindowMs: MIN },
      { rateLimiter: limiter, accountMaxPerWindow: 3, rateWindowMs: 999 }, { rateLimiter: null, accountMaxPerWindow: 3, rateWindowMs: MIN },
      { rateLimiter: limiter, accountMaxPerWindow: 3, rateWindowMs: MIN, deviceMaxPerWindow: 0 },
      { rateLimiter: limiter, accountMaxPerWindow: 1.5, rateWindowMs: MIN },
    ];
    for (const input of bad) {
      expect(resolveEnergyAdGates(input), JSON.stringify(input ?? null)).toEqual({ enabled: false, reason: 'rate_limit_unconfigured' });
      const service = createEnergyAdAttemptService(env.rewards, input);
      expect(await service.issue(caller(), UNIT)).toEqual({ ok: false, reason: 'disabled' });
      expect(await service.start(caller(), 'A'.repeat(22))).toEqual({ ok: false, reason: 'disabled' });
    }
    const off = createEnergyAdRewards({ firestore: null, ledger: null, clock: { now: () => new Date(START) }, policy: basePolicy() });
    const offService = createEnergyAdAttemptService(off, { rateLimiter: limiter, accountMaxPerWindow: 3, rateWindowMs: MIN });
    expect(await offService.issue(caller(), UNIT)).toEqual({ ok: false, reason: 'disabled' });
    expect(limiter.calls).toHaveLength(0);
    expect(env.store.docs.size).toBe(0);
  });

  it('store refusals surface as reasons (cap / unit / owner / deleted account)', async () => {
    const { env, service } = gated({}, { perUserDailyCap: 1, globalDailyCap: 1 });
    expect(await service.issue(caller(), 'synthetic-unknown-unit')).toEqual({ ok: false, reason: 'unit_not_allowed' });
    const issued = await service.issue(caller(), UNIT);
    if (!issued.ok) throw new Error(issued.reason);
    expect(await service.issue(caller({ identityKey: B }), UNIT)).toEqual({ ok: false, reason: 'global_cap_reached' });
    expect(await service.start(caller({ identityKey: B }), issued.attempt.attemptId)).toEqual({ ok: false, reason: 'owner_mismatch' });
    env.store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(A)}`, { status: 'deleting' });
    expect(await service.start(caller(), issued.attempt.attemptId)).toEqual({ ok: false, reason: 'account_deleted' });
  });
});

// ---------------------------------------------------------------- 7. issue day / provider timestamp

describe('D-211 7. issue günü ve sağlayıcı zamanı kuralları korunur', () => {
  it('23:59 issue + ack, 00:30 callback → issue-day counters; unacked midnight callback also on the issue day', async () => {
    const LATE = Date.UTC(2026, 11, 6, 23, 59, 0);
    const env = setup(new StrictStore(), { perUserDailyCap: 1, globalDailyCap: 2 }, LATE);
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    await env.rewards.attempts.start(A, a1.attemptId);
    const b1 = await env.rewards.attempts.issue(B, UNIT);
    env.setNow(Date.UTC(2026, 11, 7, 0, 30, 0));
    expect((await credit(env, 'd211-mid-a', a1.customData)).ok).toBe(true);
    expect((await credit(env, 'd211-mid-b', b1.customData)).ok).toBe(true);
    expect(globalDoc(env, '2026-12-06')).toMatchObject({ count: 2, reservations: {} });
    expect(globalDoc(env, '2026-12-07')).toBeUndefined();
  });

  it('provider timestamp never changes the decision (acked and unacked)', async () => {
    for (const [i, ts] of ['0', '99999999999999', String(START + 59 * MIN), 'x'].entries()) {
      const env = setup(new StrictStore());
      const acked = await env.rewards.attempts.issue(A, UNIT);
      await env.rewards.attempts.start(A, acked.attemptId);
      const unacked = await env.rewards.attempts.issue(B, UNIT);
      env.setNow(START + 30 * MIN);
      expect(await credit(env, `d211-ts-a-${i}`, acked.customData, ts)).toMatchObject({ ok: true });
      expect(await credit(env, `d211-ts-b-${i}`, unacked.customData, ts)).toMatchObject({ ok: true });
      env.setNow(acked.acceptUntilMs + 1);
      const late = await env.rewards.attempts.issue(C, UNIT);
      env.setNow(late.acceptUntilMs + 1);
      expect(await credit(env, `d211-ts-c-${i}`, late.customData, String(START))).toEqual({ ok: false, reason: 'claim_unverified' });
    }
  });

  it('static: no provider timestamp read in the D-211 files; only the PO FIX 21 energy wallet wires energy/ssv', () => {
    const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const rel of ['../src/energy/ssv/energy-ad-gates.ts', '../src/energy/ssv/energy-ad-attempts.ts', '../src/energy/ssv/energy-ad-credit.ts']) {
      expect(strip(readFileSync(new URL(rel, import.meta.url), 'utf8')), rel).not.toMatch(/timestamp|Date\.parse/i);
    }
    const routesDir = new URL('../src/routes/', import.meta.url);
    const wiring: string[] = [];
    for (const name of readdirSync(routesDir)) {
      if (!name.endsWith('.ts')) continue;
      if (/energy\/ssv\//.test(readFileSync(new URL(name, routesDir), 'utf8'))) wiring.push(name);
    }
    expect(wiring.sort()).toEqual(['energy-wallet-wiring.ts', 'energy-wallet.ts']);
  });
});
