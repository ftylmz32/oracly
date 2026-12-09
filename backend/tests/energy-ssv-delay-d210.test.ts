/**
 * D-210 — rewarded-ad energy SSV: delayed-reward safety (PO D-210 §7 / §10) — LOCAL ONLY.
 *
 * StrictStore: in-memory, serialized, buffered transactions that REFUSE a
 * transactional read after a write. RacingStore: in-memory OPTIMISTIC
 * transactions that interleave (every read yields) and abort + retry on a
 * conflicting commit. Neither is evidence of real Firestore behaviour (no
 * emulator, no production). The AdMob signature verifier is a FAKE; the claim
 * secret, ad units, catalog, windows, ceilings and ids are SYNTHETIC test
 * values, NOT product values. No AdMob key is fetched, no ad SDK is called,
 * no route is registered.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId } from '../src/account/deletion-barrier.js';
import type { CommerceSweepStore } from '../src/account/owner-commerce-sweep.js';
import type { AdMobSsvInput } from '../src/ads/admob-ssv.js';
import { RitualRewardClaims } from '../src/ads/ritual-reward-claim.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { createEnergyCatalog, type EnergyCatalog } from '../src/energy/energy-catalog.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import type { EnergySourceDecision, VerifiedEnergySource } from '../src/energy/energy-source.js';
import { ENERGY_AD_ATTEMPTS, newEnergyAdAttemptId } from '../src/energy/ssv/energy-ad-attempts.js';
import * as caps from '../src/energy/ssv/energy-ad-caps.js';
import {
  ENERGY_AD_DAILY,
  ENERGY_AD_DAILY_GLOBAL,
  EnergyAdError,
  MAX_ENERGY_AD_CALLBACK_ACCEPT_WINDOW_MS,
  resolveEnergyAdPolicy,
  type EnergyAdPolicyInput,
} from '../src/energy/ssv/energy-ad-caps.js';
import { EnergyAdClaims } from '../src/energy/ssv/energy-ad-claim.js';
import { createEnergyAdRewards, type EnergyAdRewards } from '../src/energy/ssv/energy-ad-credit.js';
import { sweepOwnerEnergyAdRecords } from '../src/energy/ssv/energy-ad-sweep.js';
import type { SsvConsumedAttemptReplay } from '../src/energy/verifiers/ssv-energy-verifier.js';
// TEST-branded SSV boundary from the test-only entry point (fake signature verifier).
import { createSsvEnergyVerifier } from '../src/energy/verifiers/testing/energy-test-verifiers.js';

const A = identityKeyFromSubject('d210-subject-a');
const B = identityKeyFromSubject('d210-subject-b');
const C = identityKeyFromSubject('d210-subject-c');
const UNIT = 'synthetic-energy-unit-a';
const SECRET = 'd210-synthetic-claim-secret-0123456789abcdef';
const START = Date.UTC(2026, 11, 6, 12, 0, 0);
const MIN = 60_000;
/** SYNTHETIC windows (not product values): start 1 min, callback acceptance 60 min. */
const START_WINDOW = 1 * MIN;
const ACCEPT_WINDOW = 60 * MIN;
const GOOD_KEY = '7';
const GOOD_SIG = 'synthetic-good-signature';
const CATALOG: EnergyCatalog = createEnergyCatalog({ ad_ssv: { [UNIT]: 5 } }, { fortuneProductIds: [] });

type Doc = Record<string, unknown>;
type Snap = { exists: boolean; data: () => Doc | undefined };

/** Serialized buffered transactions; refuses read-after-write. */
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

/**
 * Optimistic, INTERLEAVING transactions: every read yields to other
 * transactions; the commit is atomic and aborts (then retries) when any read
 * document changed meanwhile. Models contention, not Firestore itself.
 */
class RacingStore implements FirestoreLike {
  readonly docs = new Map<string, { data: Doc; v: number }>();
  commits = 0;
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
    for (let attempt = 0; attempt < 200; attempt++) {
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
    // atomic commit (no await between check and apply)
    for (const [p, v] of reads) if ((this.docs.get(p)?.v ?? 0) !== v) throw new ConflictError('conflict');
    for (const [p, data] of pending) {
      const v = (this.docs.get(p)?.v ?? 0) + 1;
      if (data === null) this.docs.delete(p);
      else this.docs.set(p, { data, v });
    }
    this.commits += 1;
    return result;
  }
}

const snapshot = (store: StrictStore) => JSON.stringify([...store.docs.entries()].sort());
const inCollection = (store: StrictStore, name: string) =>
  [...store.docs.entries()].filter(([p]) => p.startsWith(`${name}/`)).map(([p, d]) => [p.slice(name.length + 1), d] as const);
const racingDocs = (store: RacingStore, name: string) =>
  [...store.docs.entries()].filter(([p]) => p.startsWith(`${name}/`)).map(([, e]) => e.data);

function fakeSignature(calls: AdMobSsvInput[] = []) {
  return {
    async verify(input: AdMobSsvInput): Promise<boolean> {
      calls.push(input);
      return input.keyId === GOOD_KEY && input.signature === GOOD_SIG;
    },
  };
}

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
  const sigCalls: AdMobSsvInput[] = [];
  const boundary = createSsvEnergyVerifier({
    signatureVerifier: fakeSignature(sigCalls),
    claimVerifier: rewards.policy.claims,
    attempts: rewards.attempts,
    nowMs: () => now,
    catalog: CATALOG,
  });
  return { store, ledger, rewards, boundary, sigCalls, setNow: (ms: number) => { now = ms; } };
}
type Env<S extends FirestoreLike = StrictStore> = ReturnType<typeof setup<S>>;

type UrlOpts = { timestamp?: string; unit?: string };
function ssvUrl(transactionId: string, customData: string, o: UrlOpts = {}): string {
  return `/v1/ads/energy-ssv?ad_network=synthetic&ad_unit=${o.unit ?? UNIT}&custom_data=${customData}`
    + `&reward_amount=999&reward_item=energy&timestamp=${o.timestamp ?? '1'}&transaction_id=${transactionId}`
    + `&signature=${GOOD_SIG}&key_id=${GOOD_KEY}`;
}

const credit = <S extends FirestoreLike>(env: Env<S>, transactionId: string, customData: string, o: UrlOpts = {}) =>
  env.rewards.credit.creditFromSsv(env.boundary, { rawUrl: ssvUrl(transactionId, customData, o) });

async function mint<S extends FirestoreLike>(env: Env<S>, transactionId: string, customData: string): Promise<VerifiedEnergySource> {
  const { decision } = await env.boundary.verify({ rawUrl: ssvUrl(transactionId, customData) });
  if (!('ok' in decision)) throw new Error(`expected ok, got ${JSON.stringify(decision)}`);
  return decision.ok;
}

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

const globalDoc = (env: Env, day: string) => env.store.docs.get(`${ENERGY_AD_DAILY_GLOBAL}/${day}`);
const reservedTotal = (doc: Doc | undefined) =>
  Object.values((doc?.reservations ?? {}) as Record<string, number>).reduce((a, b) => a + b, 0);

// ---------------------------------------------------------------- 1. delayed verified event

describe('D-210 1. gecikmiş doğrulanmış olay (server clock windows)', () => {
  it('callback after the START window but inside the ACCEPT window → credited once', async () => {
    const env = setup(new StrictStore());
    const issued = await env.rewards.attempts.issue(A, UNIT);
    expect(issued.startExpiresAtMs).toBe(START + START_WINDOW);
    expect(issued.acceptUntilMs).toBe(START + ACCEPT_WINDOW);
    // D-211: the owner acknowledged the ad start inside the start window (slot held until acceptUntilMs)
    expect((await env.rewards.attempts.start(A, issued.attemptId)).alreadyStarted).toBe(false);
    // the provider callback arrives 45 minutes later (start window long gone)
    env.setNow(START + 45 * MIN);
    const r = await credit(env, 'd210-late-1', issued.customData);
    expect(r).toEqual({ ok: true, lotId: expect.stringMatching(/^[a-f0-9]{64}$/), amount: 5, attemptId: issued.attemptId });
    expect(await balance(env, A)).toBe(5);
    expect(env.store.readAfterWrite).toBe(0);
  });

  it('exactly at acceptUntilMs → accepted; 1 ms later → refused, nothing written', async () => {
    const env = setup(new StrictStore());
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    const a2 = await env.rewards.attempts.issue(A, UNIT);
    env.setNow(a1.acceptUntilMs);
    expect((await credit(env, 'd210-edge-1', a1.customData)).ok).toBe(true);
    env.setNow(a2.acceptUntilMs + 1);
    const before = snapshot(env.store);
    // boundary: claim exp = acceptUntilMs
    expect(await credit(env, 'd210-edge-2', a2.customData)).toEqual({ ok: false, reason: 'claim_unverified' });
    expect(snapshot(env.store)).toBe(before);
    expect(await balance(env, A)).toBe(5);
  });

  it('verified inside the window, credit transaction after it → attempt_expired, nothing written', async () => {
    const env = setup(new StrictStore());
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    env.setNow(a1.acceptUntilMs - 1);
    const source = await mint(env, 'd210-exp-tx', a1.customData);
    env.setNow(a1.acceptUntilMs + 1);
    const before = snapshot(env.store);
    expect(await env.rewards.credit.creditVerified(source)).toEqual({ ok: false, reason: 'attempt_expired' });
    expect(snapshot(env.store)).toBe(before);
  });

  it('a STARTED (D-211 start-ack) but unused attempt releases its reserved slot after the accept window (pruned on the next write)', async () => {
    const env = setup(new StrictStore(), { perUserDailyCap: 1, globalDailyCap: 1 });
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    await env.rewards.attempts.start(A, a1.attemptId);
    expect(reservedTotal(globalDoc(env, '2026-12-06'))).toBe(1);
    // still inside the window (and inside the rounded-up bucket): no new slot
    env.setNow(a1.acceptUntilMs);
    expect(await errorCode(env.rewards.attempts.issue(A, UNIT))).toBe('daily_cap_reached');
    expect(await errorCode(env.rewards.attempts.issue(B, UNIT))).toBe('global_cap_reached');
    // after the bucket end: the slot is free again, the stale bucket is pruned
    env.setNow(Math.ceil(a1.acceptUntilMs / MIN) * MIN + 1);
    const a2 = await env.rewards.attempts.issue(A, UNIT);
    await env.rewards.attempts.start(A, a2.attemptId);
    expect(reservedTotal(globalDoc(env, '2026-12-06'))).toBe(1);
    expect(Object.keys(globalDoc(env, '2026-12-06')!.reservations as object)).toEqual([String(Math.ceil(a2.acceptUntilMs / MIN))]);
    // the expired attempt itself can never be credited
    expect(await credit(env, 'd210-stale', a1.customData)).toEqual({ ok: false, reason: 'claim_unverified' });
    expect((await credit(env, 'd210-fresh', a2.customData)).ok).toBe(true);
  });
});

// ---------------------------------------------------------------- 2. repeated callback

describe('D-210 2. tekrarlanan callback', () => {
  it('same ad event + same attempt → already_credited (idempotent, no transaction, no write); other event → attempt_consumed', async () => {
    const env = setup(new StrictStore());
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    env.setNow(START + 10 * MIN);
    const first = await credit(env, 'd210-rep-1', a1.customData);
    if (!first.ok) throw new Error('expected credit');
    const before = snapshot(env.store);
    const txBefore = env.store.transactions;
    for (let i = 0; i < 3; i++) {
      env.setNow(START + (20 + i) * MIN);
      expect(await credit(env, 'd210-rep-1', a1.customData)).toEqual({ ok: true, alreadyCredited: true, lotId: first.lotId, attemptId: a1.attemptId });
    }
    // whitespace-padded transaction id normalises to the same ad event (as fromAdSsv does)
    expect(await credit(env, '%20d210-rep-1', a1.customData)).toMatchObject({ ok: true, alreadyCredited: true });
    expect(env.store.transactions).toBe(txBefore);
    expect(await credit(env, 'd210-rep-2', a1.customData)).toEqual({ ok: false, reason: 'attempt_consumed' });
    expect(snapshot(env.store)).toBe(before);
    expect(await balance(env, A)).toBe(5);
    // after the acceptance window even the same event is refused (claim expired), still no write
    env.setNow(a1.acceptUntilMs + 1);
    expect(await credit(env, 'd210-rep-1', a1.customData)).toEqual({ ok: false, reason: 'claim_unverified' });
    expect(snapshot(env.store)).toBe(before);
  });

  it('two verified copies of the same event racing into the credit → one credit, the other already_credited in-transaction', async () => {
    const env = setup(new StrictStore());
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    const s1 = await mint(env, 'd210-race-1', a1.customData);
    const s2 = await mint(env, 'd210-race-1', a1.customData);
    const [r1, r2] = await Promise.all([env.rewards.credit.creditVerified(s1), env.rewards.credit.creditVerified(s2)]);
    if (!r1.ok || 'alreadyCredited' in r1) throw new Error('expected fresh credit first');
    expect(r2).toEqual({ ok: true, alreadyCredited: true, lotId: r1.lotId, attemptId: a1.attemptId });
    expect(await balance(env, A)).toBe(5);
    const counter = inCollection(env.store, ENERGY_AD_DAILY_GLOBAL)[0][1];
    expect(counter).toMatchObject({ count: 1, reservations: {} });
  });

  it('forged replay identifiers from an untrusted boundary never credit or write', async () => {
    const env = setup(new StrictStore());
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    const first = await credit(env, 'd210-forge-1', a1.customData);
    if (!first.ok) throw new Error('expected credit');
    const consumed: EnergySourceDecision = { rejected: true, reason: 'attempt_consumed' };
    const fake = (consumedReplay: SsvConsumedAttemptReplay) => ({ async verify() { return { decision: consumed, consumedReplay }; } });
    const before = snapshot(env.store);
    const req = { rawUrl: 'ignored' };
    const ref = (tx: string) => `admob\0${tx}`;
    // sanity: the genuine identifiers ARE accepted as already credited (so the refusals below are meaningful)
    expect(await env.rewards.credit.creditFromSsv(fake({ attemptId: a1.attemptId, identityKey: A, sourceRef: ref('d210-forge-1') }), req))
      .toEqual({ ok: true, alreadyCredited: true, lotId: first.lotId, attemptId: a1.attemptId });
    expect(await env.rewards.credit.creditFromSsv(fake({ attemptId: a1.attemptId, identityKey: B, sourceRef: ref('d210-forge-1') }), req))
      .toEqual({ ok: false, reason: 'attempt_consumed' });
    expect(await env.rewards.credit.creditFromSsv(fake({ attemptId: a1.attemptId, identityKey: A, sourceRef: ref('d210-forge-x') }), req))
      .toEqual({ ok: false, reason: 'attempt_consumed' });
    expect(await env.rewards.credit.creditFromSsv(fake({ attemptId: newEnergyAdAttemptId(), identityKey: A, sourceRef: ref('d210-forge-1') }), req))
      .toEqual({ ok: false, reason: 'attempt_consumed' });
    expect(await env.rewards.credit.creditFromSsv(fake({ attemptId: 'not-an-id', identityKey: A, sourceRef: ref('d210-forge-1') }), req))
      .toEqual({ ok: false, reason: 'attempt_consumed' });
    expect(await env.rewards.credit.creditFromSsv(fake({ attemptId: a1.attemptId, identityKey: A, sourceRef: '' }), req))
      .toEqual({ ok: false, reason: 'attempt_consumed' });
    // a replay hint without an attempt_consumed decision is ignored
    const other = { async verify() { return { decision: { rejected: true as const, reason: 'owner_mismatch' as const }, consumedReplay: { attemptId: a1.attemptId, identityKey: A, sourceRef: ref('d210-forge-1') } }; } };
    expect(await env.rewards.credit.creditFromSsv(other, req)).toEqual({ ok: false, reason: 'owner_mismatch' });
    // an unconsumed attempt is never reported as already credited
    const a2 = await env.rewards.attempts.issue(A, UNIT);
    const before2 = snapshot(env.store);
    expect(await env.rewards.credit.creditFromSsv(fake({ attemptId: a2.attemptId, identityKey: A, sourceRef: ref('d210-forge-1') }), req))
      .toEqual({ ok: false, reason: 'attempt_consumed' });
    expect(snapshot(env.store)).toBe(before2);
    expect(before2).not.toBe(before);
    expect(await balance(env, A)).toBe(5);
    expect(await balance(env, B)).toBe(0);
  });

  it('boundary only emits replay identifiers for a verified consumed attempt of the claim owner', async () => {
    const env = setup(new StrictStore());
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    expect((await env.boundary.verify({ rawUrl: ssvUrl('d210-b-1', a1.customData) })).consumedReplay).toBeUndefined();
    expect((await credit(env, 'd210-b-1', a1.customData)).ok).toBe(true);
    const replayed = await env.boundary.verify({ rawUrl: ssvUrl('d210-b-1', a1.customData) });
    expect(replayed.decision).toEqual({ rejected: true, reason: 'attempt_consumed' });
    expect(replayed.consumedReplay).toEqual({ attemptId: a1.attemptId, identityKey: A, sourceRef: 'admob\0d210-b-1' });
    // forged signature → no replay identifiers
    const forged = await env.boundary.verify({ rawUrl: ssvUrl('d210-b-1', a1.customData).replace(GOOD_SIG, 'forged') });
    expect(forged).toEqual({ decision: { rejected: true, reason: 'signature_unverified' }, verification: null });
    // claim of B pointing at A's consumed attempt → owner_mismatch, no replay identifiers
    const forB = env.rewards.policy.claims.issue({ owner: B, attempt: a1.attemptId, adUnitId: UNIT, expiresAtMs: a1.acceptUntilMs }, START);
    const other = await env.boundary.verify({ rawUrl: ssvUrl('d210-b-1', forB) });
    expect(other.decision).toEqual({ rejected: true, reason: 'owner_mismatch' });
    expect(other.consumedReplay).toBeUndefined();
  });
});

// ---------------------------------------------------------------- 3. day boundary

describe('D-210 3. gün sınırını geçen reklam (issue day counts)', () => {
  const LATE = Date.UTC(2026, 11, 6, 23, 59, 0);
  const AFTER_MIDNIGHT = Date.UTC(2026, 11, 7, 0, 5, 0);

  it('23:59 issue, 00:05 callback → credited on the ISSUE day counters; next day ceiling untouched', async () => {
    const env = setup(new StrictStore(), { perUserDailyCap: 1, globalDailyCap: 1 }, LATE);
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    expect(env.store.docs.get(`${ENERGY_AD_ATTEMPTS}/${a1.attemptId}`)).toMatchObject({ day: '2026-12-06', createdAtMs: LATE });
    env.setNow(AFTER_MIDNIGHT);
    expect((await credit(env, 'd210-midnight', a1.customData)).ok).toBe(true);
    expect(inCollection(env.store, ENERGY_AD_DAILY_GLOBAL)).toEqual([
      ['2026-12-06', { schemaVersion: 2, day: '2026-12-06', count: 1, reservations: {}, updatedAtMs: AFTER_MIDNIGHT }],
    ]);
    expect(inCollection(env.store, ENERGY_AD_DAILY).map(([, d]) => d)).toEqual([
      { schemaVersion: 2, identityKey: A, day: '2026-12-06', count: 1, reservations: {}, updatedAtMs: AFTER_MIDNIGHT },
    ]);
    // 2026-12-07: A (per-user 1) and the global ceiling (1) are both still fully available
    const next = await env.rewards.attempts.issue(A, UNIT);
    expect((await credit(env, 'd210-next-day', next.customData)).ok).toBe(true);
    expect(globalDoc(env, '2026-12-07')).toMatchObject({ count: 1, reservations: {} });
    expect(globalDoc(env, '2026-12-06')).toMatchObject({ count: 1 });
    expect(await balance(env, A)).toBe(10);
  });

  it('the issue day of an attempt cannot be shifted: a day field not matching createdAtMs is corrupt', async () => {
    const env = setup(new StrictStore(), {}, LATE);
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    const source = await mint(env, 'd210-day-forge', a1.customData);
    const path = `${ENERGY_AD_ATTEMPTS}/${a1.attemptId}`;
    env.store.docs.set(path, { ...env.store.docs.get(path), day: '2026-12-07' });
    env.setNow(AFTER_MIDNIGHT);
    const before = snapshot(env.store);
    expect(await env.rewards.credit.creditVerified(source)).toEqual({ ok: false, reason: 'corrupt_state' });
    expect(snapshot(env.store)).toBe(before);
  });
});

// ---------------------------------------------------------------- 4. forged / invalid attempt

describe('D-210 4. süresi geçmiş veya sahte attempt', () => {
  it('ghost / other uid / tampered / ritual / over-long claim / corrupt windows → refused, nothing written', async () => {
    const env = setup(new StrictStore());
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    const claims = env.rewards.policy.claims;
    const before = snapshot(env.store);
    const ghost = claims.issue({ owner: A, attempt: newEnergyAdAttemptId(), adUnitId: UNIT, expiresAtMs: START + MIN }, START);
    expect(await credit(env, 'd210-f-1', ghost)).toEqual({ ok: false, reason: 'owner_mismatch' });
    const forB = claims.issue({ owner: B, attempt: a1.attemptId, adUnitId: UNIT, expiresAtMs: a1.acceptUntilMs }, START);
    expect(await credit(env, 'd210-f-2', forB)).toEqual({ ok: false, reason: 'owner_mismatch' });
    const [payload, sig] = a1.customData.split('.');
    const tampered = `${Buffer.from(Buffer.from(payload, 'base64url').toString('utf8').replace(String(a1.acceptUntilMs), String(a1.acceptUntilMs + 10 * MIN))).toString('base64url')}.${sig}`;
    expect(await credit(env, 'd210-f-3', tampered)).toEqual({ ok: false, reason: 'claim_unverified' });
    const ritual = new RitualRewardClaims(SECRET).issue({ owner: A, kind: 'coffee', attempt: 'a'.repeat(24) }, START).customData;
    expect(await credit(env, 'd210-f-4', ritual)).toEqual({ ok: false, reason: 'claim_unverified' });
    // same secret, but an exp beyond this policy's acceptance window → refused by the claim verifier
    const longLived = new EnergyAdClaims(SECRET, MAX_ENERGY_AD_CALLBACK_ACCEPT_WINDOW_MS)
      .issue({ owner: A, attempt: a1.attemptId, adUnitId: UNIT, expiresAtMs: START + 2 * ACCEPT_WINDOW }, START);
    expect(await credit(env, 'd210-f-5', longLived)).toEqual({ ok: false, reason: 'claim_unverified' });
    expect(snapshot(env.store)).toBe(before);
    // stored windows widened beyond the technical bound → corrupt (fail closed)
    const s1 = await mint(env, 'd210-f-6', a1.customData);
    const path = `${ENERGY_AD_ATTEMPTS}/${a1.attemptId}`;
    const saved = env.store.docs.get(path)!;
    for (const patch of [
      { acceptUntilMs: START + MAX_ENERGY_AD_CALLBACK_ACCEPT_WINDOW_MS + 1 },
      { startExpiresAtMs: START + ACCEPT_WINDOW + 1 },
      { schemaVersion: 1 },
      { schemaVersion: 2 },
      { startedAtMs: undefined },
      { startedAtMs: START - 1 },
      { startedAtMs: START + START_WINDOW + 1 },
      { acceptUntilMs: undefined },
    ]) {
      env.store.docs.set(path, { ...saved, ...patch });
      const snap = snapshot(env.store);
      expect(await env.rewards.credit.creditVerified(s1)).toEqual({ ok: false, reason: 'corrupt_state' });
      expect(snapshot(env.store)).toBe(snap);
    }
    env.store.docs.set(path, saved);
    expect(await balance(env, A)).toBe(0);
  });
});

// ---------------------------------------------------------------- 5. daily limit, single use, reservation

describe('D-210 5. günlük limit ve tek kullanım (reservation)', () => {
  it('issue reserves: count + active reservations never exceed the person / global ceilings', async () => {
    const env = setup(new StrictStore(), { perUserDailyCap: 2, globalDailyCap: 3 });
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    const a2 = await env.rewards.attempts.issue(A, UNIT);
    expect(await errorCode(env.rewards.attempts.issue(A, UNIT))).toBe('daily_cap_reached');
    const b1 = await env.rewards.attempts.issue(B, UNIT);
    let before = snapshot(env.store);
    expect(await errorCode(env.rewards.attempts.issue(C, UNIT))).toBe('global_cap_reached');
    expect(snapshot(env.store)).toBe(before);
    const g = globalDoc(env, '2026-12-06')!;
    expect(g.count as number + reservedTotal(g)).toBe(3);
    // single use: one attempt funds one ad event
    expect((await credit(env, 'd210-l-1', a1.customData)).ok).toBe(true);
    expect(await credit(env, 'd210-l-1b', a1.customData)).toEqual({ ok: false, reason: 'attempt_consumed' });
    expect((await credit(env, 'd210-l-2', a2.customData)).ok).toBe(true);
    expect((await credit(env, 'd210-l-3', b1.customData)).ok).toBe(true);
    expect(globalDoc(env, '2026-12-06')).toMatchObject({ count: 3, reservations: {} });
    before = snapshot(env.store);
    expect(await errorCode(env.rewards.attempts.issue(C, UNIT))).toBe('global_cap_reached');
    expect(snapshot(env.store)).toBe(before);
  });

  it('reservation protects a delayed user: others fill the ceiling meanwhile, the late callback is still credited, global never exceeded', async () => {
    const env = setup(new StrictStore(), { perUserDailyCap: 1, globalDailyCap: 2 });
    const late = await env.rewards.attempts.issue(A, UNIT);
    await env.rewards.attempts.start(A, late.attemptId);
    const b1 = await env.rewards.attempts.issue(B, UNIT);
    expect((await credit(env, 'd210-p-b', b1.customData)).ok).toBe(true);
    expect(await errorCode(env.rewards.attempts.issue(C, UNIT))).toBe('global_cap_reached');
    env.setNow(START + 50 * MIN);
    expect((await credit(env, 'd210-p-late', late.customData)).ok).toBe(true);
    expect(globalDoc(env, '2026-12-06')).toMatchObject({ count: 2, reservations: {} });
    expect(await balance(env, A)).toBe(5);
  });

  it('RacingStore: 20 identities issue concurrently against global cap 5 → exactly 5 reservations', async () => {
    const env = setup(new RacingStore(), { perUserDailyCap: 1, globalDailyCap: 5 });
    const ids = Array.from({ length: 20 }, (_, i) => identityKeyFromSubject(`d210-race-${i}`));
    const results = await Promise.allSettled(ids.map((id) => env.rewards.attempts.issue(id, UNIT)));
    const ok = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r) => r.status === 'rejected');
    expect(ok).toHaveLength(5);
    for (const r of refused) expect((r as PromiseRejectedResult).reason).toMatchObject({ code: 'global_cap_reached' });
    expect(env.store.conflicts).toBeGreaterThan(0);
    const globals = racingDocs(env.store, ENERGY_AD_DAILY_GLOBAL);
    expect(globals).toHaveLength(1);
    expect(reservedTotal(globals[0])).toBe(5);
    expect(racingDocs(env.store, ENERGY_AD_ATTEMPTS)).toHaveLength(5);
    // all reserved attempts credit concurrently; count reaches exactly the cap
    const issued = ok.map((r) => (r as PromiseFulfilledResult<Awaited<ReturnType<typeof env.rewards.attempts.issue>>>).value);
    const credits = await Promise.all(issued.map((a, i) => credit(env, `d210-race-tx-${i}`, a.customData)));
    expect(credits.every((c) => c.ok && !('alreadyCredited' in c))).toBe(true);
    const after = racingDocs(env.store, ENERGY_AD_DAILY_GLOBAL)[0];
    expect(after).toMatchObject({ count: 5, reservations: {} });
  });

  it('RacingStore: one identity issues 10 concurrently against per-user cap 3 → exactly 3', async () => {
    const env = setup(new RacingStore(), { perUserDailyCap: 3, globalDailyCap: 100 });
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => env.rewards.attempts.issue(A, UNIT)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(3);
    for (const r of results.filter((x) => x.status === 'rejected')) expect((r as PromiseRejectedResult).reason).toMatchObject({ code: 'daily_cap_reached' });
    expect(reservedTotal(racingDocs(env.store, ENERGY_AD_DAILY)[0])).toBe(3);
    expect(reservedTotal(racingDocs(env.store, ENERGY_AD_DAILY_GLOBAL)[0])).toBe(3);
  });

  it('RacingStore: duplicate callbacks of the same event race → exactly one credit', async () => {
    const env = setup(new RacingStore());
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    const results = await Promise.all(Array.from({ length: 5 }, () => credit(env, 'd210-dup-race', a1.customData)));
    const fresh = results.filter((r) => r.ok && !('alreadyCredited' in r));
    expect(fresh).toHaveLength(1);
    for (const r of results) expect(r.ok).toBe(true);
    expect(await balance(env, A)).toBe(5);
    expect(racingDocs(env.store, ENERGY_AD_DAILY_GLOBAL)[0]).toMatchObject({ count: 1, reservations: {} });
  });

  it('account deletion: attempts + personal counter removed; the global reservation simply expires', async () => {
    const env = setup(new StrictStore(), { perUserDailyCap: 1, globalDailyCap: 1 });
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    env.store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(A)}`, { status: 'deleting' });
    expect(await sweepOwnerEnergyAdRecords(env.store as unknown as CommerceSweepStore, A)).toEqual({ deletedDocuments: 2 });
    expect(snapshot(env.store)).not.toContain(A);
    expect(await credit(env, 'd210-del', a1.customData)).toEqual({ ok: false, reason: 'owner_mismatch' });
    expect(await errorCode(env.rewards.attempts.issue(B, UNIT))).toBe('global_cap_reached');
    env.setNow(Math.ceil(a1.acceptUntilMs / MIN) * MIN + 1);
    expect((await credit(env, 'd210-del-b', (await env.rewards.attempts.issue(B, UNIT)).customData)).ok).toBe(true);
  });
});

// ---------------------------------------------------------------- 6. provider timestamp

describe('D-210 6. doğrulanmamış sağlayıcı zamanı karar değiştirmez', () => {
  it('provider timestamp manipulation never changes the decision', async () => {
    const stamps = ['1', '0', '99999999999999', String(START), String(START + 59 * MIN), 'not-a-time'];
    // inside the window: accepted whatever the provider claims
    for (const [i, ts] of stamps.entries()) {
      const env = setup(new StrictStore());
      const a = await env.rewards.attempts.issue(A, UNIT);
      env.setNow(START + 30 * MIN);
      expect(await credit(env, `d210-ts-in-${i}`, a.customData, { timestamp: ts }), ts).toMatchObject({ ok: true, amount: 5 });
    }
    // after the window: refused even when the provider claims an in-window time
    for (const [i, ts] of stamps.entries()) {
      const env = setup(new StrictStore());
      const a = await env.rewards.attempts.issue(A, UNIT);
      const source = await mint(env, `d210-ts-out-${i}`, a.customData);
      env.setNow(a.acceptUntilMs + 1);
      const before = snapshot(env.store);
      expect(await credit(env, `d210-ts-out-${i}`, a.customData, { timestamp: ts }), ts).toEqual({ ok: false, reason: 'claim_unverified' });
      expect(await env.rewards.credit.creditVerified(source), ts).toEqual({ ok: false, reason: 'attempt_expired' });
      expect(snapshot(env.store)).toBe(before);
    }
  });

  it('static: no provider timestamp is read in energy/ssv or the SSV boundary code', () => {
    const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const rel of [
      '../src/energy/ssv/energy-ad-attempts.ts', '../src/energy/ssv/energy-ad-caps.ts', '../src/energy/ssv/energy-ad-claim.ts',
      '../src/energy/ssv/energy-ad-credit.ts', '../src/energy/ssv/energy-ad-sweep.ts', '../src/energy/verifiers/ssv-energy-verifier.ts',
    ]) {
      const code = strip(readFileSync(new URL(rel, import.meta.url), 'utf8'));
      expect(code, rel).not.toMatch(/timestamp|Date\.parse|new Date\(\s*parsed/i);
    }
  });
});

// ---------------------------------------------------------------- 7. fail-closed parameters

describe('D-210 7. parametre eksikse disabled; değer etkinleştirilmez', () => {
  it('windows are mandatory, bounded, accept >= start; no default window constant exists', () => {
    const cases: Array<Partial<EnergyAdPolicyInput>> = [
      { startWindowMs: null }, { callbackAcceptWindowMs: null }, { startWindowMs: undefined }, { callbackAcceptWindowMs: undefined },
      { startWindowMs: 999 }, { startWindowMs: 30 * MIN + 1, callbackAcceptWindowMs: 60 * MIN },
      { callbackAcceptWindowMs: MAX_ENERGY_AD_CALLBACK_ACCEPT_WINDOW_MS + 1 }, { startWindowMs: 10 * MIN, callbackAcceptWindowMs: 9 * MIN },
      { startWindowMs: 1.5 * MIN + 0.5 }, { callbackAcceptWindowMs: Number.NaN },
    ];
    for (const over of cases) {
      expect(resolveEnergyAdPolicy(basePolicy(over)), JSON.stringify(over)).toEqual({ enabled: false, reason: 'attempt_window_unconfigured' });
    }
    const store = new StrictStore();
    const clock = { now: () => new Date(START) };
    const ledger = new FirestoreEnergyLedger(store, clock);
    const { startWindowMs: _s, callbackAcceptWindowMs: _c, ...noWindows } = basePolicy();
    expect(createEnergyAdRewards({ firestore: store, ledger, clock, policy: noWindows })).toEqual({ enabled: false, reason: 'attempt_window_unconfigured' });
    expect(store.docs.size).toBe(0);
    expect('ENERGY_AD_ATTEMPT_TTL_MS' in caps).toBe(false);
    expect('MAX_ENERGY_AD_ATTEMPT_TTL_MS' in caps).toBe(false);
    // equal windows are allowed (accept == start)
    expect(resolveEnergyAdPolicy(basePolicy({ startWindowMs: 5 * MIN, callbackAcceptWindowMs: 5 * MIN })).enabled).toBe(true);
    const enabled = resolveEnergyAdPolicy(basePolicy());
    if (!enabled.enabled) throw new Error('expected enabled');
    expect(enabled.policy).toMatchObject({ startWindowMs: START_WINDOW, callbackAcceptWindowMs: ACCEPT_WINDOW });
  });

  it('single global counter document per day (no sharding)', async () => {
    const env = setup(new StrictStore(), { perUserDailyCap: 1, globalDailyCap: 50 });
    for (let i = 0; i < 12; i++) await env.rewards.attempts.issue(identityKeyFromSubject(`d210-shard-${i}`), UNIT);
    expect(inCollection(env.store, ENERGY_AD_DAILY_GLOBAL).map(([id]) => id)).toEqual(['2026-12-06']);
  });
});
