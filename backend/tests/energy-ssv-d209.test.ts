/**
 * D-209 — rewarded-ad energy SSV infrastructure (PO D-209 §3 / §10) — LOCAL ONLY.
 *
 * StrictStore below is an in-memory, serialized, buffered-transaction stand-in
 * that REFUSES a transactional read after a write (Firestore rule) and can
 * fail a commit on demand. It is NOT evidence of real Firestore behaviour
 * (no emulator, no production). The AdMob signature verifier is a FAKE; the
 * claim secret, ad units, catalog, ceilings and ids are SYNTHETIC. No AdMob
 * key is fetched, no ad SDK is called, no route is registered.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  ACCOUNT_DELETION_RECEIPTS,
  AccountDeletedError,
  accountDeletionReceiptId,
} from '../src/account/deletion-barrier.js';
import type { CommerceSweepStore } from '../src/account/owner-commerce-sweep.js';
import type { AdMobSsvInput } from '../src/ads/admob-ssv.js';
import { RitualRewardClaims } from '../src/ads/ritual-reward-claim.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { createEnergyCatalog, productionEnergyCatalog, type EnergyCatalog } from '../src/energy/energy-catalog.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import { sweepOwnerEnergyRecords } from '../src/energy/energy-owner-sweep.js';
import type { VerifiedEnergySource } from '../src/energy/energy-source.js';
import {
  ENERGY_AD_ATTEMPTS,
  newEnergyAdAttemptId,
} from '../src/energy/ssv/energy-ad-attempts.js';
import {
  ENERGY_AD_DAILY,
  ENERGY_AD_DAILY_GLOBAL,
  EnergyAdError,
  resolveEnergyAdPolicy,
  type EnergyAdPolicyInput,
} from '../src/energy/ssv/energy-ad-caps.js';
import { ENERGY_AD_ATTEMPT_ID, EnergyAdClaims } from '../src/energy/ssv/energy-ad-claim.js';
import {
  createEnergyAdRewards,
  type EnergyAdLedger,
  type EnergyAdRewards,
} from '../src/energy/ssv/energy-ad-credit.js';
import { sweepOwnerEnergyAdRecords } from '../src/energy/ssv/energy-ad-sweep.js';
import { createProductionSsvEnergyVerifier } from '../src/energy/verifiers/ssv-energy-verifier.js';
// TEST-branded SSV boundary from the test-only entry point (fake signature verifier).
import { createSsvEnergyVerifier } from '../src/energy/verifiers/testing/energy-test-verifiers.js';

const A = identityKeyFromSubject('d209-subject-a');
const B = identityKeyFromSubject('d209-subject-b');
const UNIT = 'synthetic-energy-unit-a';
const UNIT2 = 'synthetic-energy-unit-b';
const RITUAL_UNIT = 'ca-app-pub-3940256099942544/5224354917';
const SECRET = 'd209-synthetic-claim-secret-0123456789abcdef';
const OTHER_SECRET = 'd209-synthetic-other-secret-0123456789abcdef';
const START = Date.UTC(2026, 11, 6, 12, 0, 0);
const GOOD_KEY = '7';
const GOOD_SIG = 'synthetic-good-signature';

const catalogOf = (amounts: Record<string, number>): EnergyCatalog =>
  createEnergyCatalog({ ad_ssv: amounts }, { fortuneProductIds: [] });
const CATALOG = catalogOf({ [UNIT]: 5, [UNIT2]: 2 });

type Doc = Record<string, unknown>;

/** Serialized buffered transactions; refuses read-after-write; optional commit failure. */
class StrictStore implements FirestoreLike {
  readonly docs = new Map<string, Doc>();
  transactions = 0;
  readAfterWrite = 0;
  lastCommitPaths: string[] = [];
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
    this.lastCommitPaths = paths;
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

type SigOpts = { throws?: boolean };
function fakeSignature(calls: AdMobSsvInput[], o: SigOpts = {}) {
  return {
    async verify(input: AdMobSsvInput): Promise<boolean> {
      calls.push(input);
      if (o.throws) throw new Error('synthetic_key_fetch_failure');
      return input.keyId === GOOD_KEY && input.signature === GOOD_SIG;
    },
  };
}

const basePolicy = (over: Partial<EnergyAdPolicyInput> = {}): EnergyAdPolicyInput => ({
  claimSecret: SECRET,
  adUnitIds: [UNIT, UNIT2],
  catalog: CATALOG,
  catalogVersion: 'synthetic-catalog-v1',
  ledgerTarget: 'production',
  perUserDailyCap: 3,
  globalDailyCap: 10,
  // D-210: both windows are mandatory (no default); D-209 cases keep one 10-minute window.
  startWindowMs: 600_000,
  callbackAcceptWindowMs: 600_000,
  ...over,
});

type Env = {
  store: StrictStore;
  clock: { now(): Date };
  setNow(ms: number): void;
  nowMs(): number;
  ledger: FirestoreEnergyLedger;
  rewards: Extract<EnergyAdRewards, { enabled: true }>;
  sigCalls: AdMobSsvInput[];
  boundary: ReturnType<typeof createSsvEnergyVerifier>;
  rewardsFor(policy: Partial<EnergyAdPolicyInput>, ledger?: EnergyAdLedger): Extract<EnergyAdRewards, { enabled: true }>;
};

function setup(over: Partial<EnergyAdPolicyInput> = {}, sig: SigOpts = {}, boundaryCatalog: EnergyCatalog = CATALOG): Env {
  const store = new StrictStore();
  let now = START;
  const clock = { now: () => new Date(now) };
  const ledger = new FirestoreEnergyLedger(store, clock);
  const rewardsFor = (policy: Partial<EnergyAdPolicyInput>, l: EnergyAdLedger = ledger) => {
    const r = createEnergyAdRewards({ firestore: store, ledger: l, clock, policy: basePolicy({ ...over, ...policy }) });
    if (!r.enabled) throw new Error(`expected enabled rewards, got ${r.reason}`);
    return r;
  };
  const rewards = rewardsFor({});
  const sigCalls: AdMobSsvInput[] = [];
  const boundary = createSsvEnergyVerifier({
    signatureVerifier: fakeSignature(sigCalls, sig),
    claimVerifier: rewards.policy.claims,
    attempts: rewards.attempts,
    nowMs: () => now,
    catalog: boundaryCatalog,
  });
  return { store, clock, setNow: (ms) => { now = ms; }, nowMs: () => now, ledger, rewards, sigCalls, boundary, rewardsFor };
}

type UrlOpts = { unit?: string; sig?: string; key?: string };
function ssvUrl(transactionId: string, customData: string, o: UrlOpts = {}): string {
  return `/v1/ads/energy-ssv?ad_network=synthetic&ad_unit=${o.unit ?? UNIT}&custom_data=${customData}`
    + `&reward_amount=999&reward_item=energy&timestamp=1&transaction_id=${transactionId}`
    + `&signature=${o.sig ?? GOOD_SIG}&key_id=${o.key ?? GOOD_KEY}`;
}

async function credit(env: Env, transactionId: string, customData: string, o: UrlOpts = {}, rewards = env.rewards) {
  return rewards.credit.creditFromSsv(env.boundary, { rawUrl: ssvUrl(transactionId, customData, o) });
}

async function mint(env: Env, transactionId: string, customData: string, o: UrlOpts = {}): Promise<VerifiedEnergySource> {
  const { decision } = await env.boundary.verify({ rawUrl: ssvUrl(transactionId, customData, o) });
  if (!('ok' in decision)) throw new Error(`expected ok, got ${JSON.stringify(decision)}`);
  return decision.ok;
}

async function balance(env: Env, who: string) {
  return (await env.ledger.getBalance(who)).available;
}

function setBarrier(store: StrictStore, who: string) {
  store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(who)}`, { status: 'deleting' });
}

async function errorCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof EnergyAdError) return e.code;
    if (e instanceof AccountDeletedError) return 'account_deleted';
    return `other:${e instanceof Error ? e.message : String(e)}`;
  }
}

// ---------------------------------------------------------------- happy path

describe('D-209 baseline (single transaction)', () => {
  it('issues a server attempt, verifies SSV and credits catalog energy in ONE transaction', async () => {
    const env = setup();
    const issued = await env.rewards.attempts.issue(A, UNIT);
    expect(issued.attemptId).toMatch(ENERGY_AD_ATTEMPT_ID);
    expect(issued.startExpiresAtMs).toBe(START + 10 * 60_000);
    expect(issued.acceptUntilMs).toBe(START + 10 * 60_000);
    const attemptDoc = env.store.docs.get(`${ENERGY_AD_ATTEMPTS}/${issued.attemptId}`)!;
    expect(attemptDoc).toMatchObject({
      schemaVersion: 3, identityKey: A, purpose: 'energy', adUnitId: UNIT, catalogVersion: 'synthetic-catalog-v1',
      ledgerTarget: 'production', day: '2026-12-06', createdAtMs: START, startExpiresAtMs: START + 600_000,
      acceptUntilMs: START + 600_000, startedAtMs: null, consumedAtMs: null, lotId: null,
    });
    const before = env.store.transactions;
    const r = await credit(env, 'd209-tx-1', issued.customData);
    expect(r).toEqual({ ok: true, lotId: expect.stringMatching(/^[a-f0-9]{64}$/), amount: 5, attemptId: issued.attemptId });
    // exactly one transaction for the whole credit; reward_amount=999 ignored
    expect(env.store.transactions - before).toBe(1);
    expect(env.store.readAfterWrite).toBe(0);
    const paths = env.store.lastCommitPaths.map((p) => p.slice(0, p.indexOf('/'))).sort();
    expect(paths).toEqual(
      [ENERGY_AD_ATTEMPTS, ENERGY_AD_DAILY, ENERGY_AD_DAILY_GLOBAL, 'energyBalances', 'energyEvents', 'energyLots', 'energySourceAliases'].sort(),
    );
    expect(await balance(env, A)).toBe(5);
    expect(env.store.docs.get(`${ENERGY_AD_ATTEMPTS}/${issued.attemptId}`)).toMatchObject({ consumedAtMs: START, lotId: r.ok ? r.lotId : '' });
    // D-210: reservation moved to the count (no open reservation left)
    expect(inCollection(env.store, ENERGY_AD_DAILY)).toEqual([{ schemaVersion: 2, identityKey: A, day: '2026-12-06', count: 1, reservations: {}, updatedAtMs: START }]);
    expect(inCollection(env.store, ENERGY_AD_DAILY_GLOBAL)).toEqual([{ schemaVersion: 2, day: '2026-12-06', count: 1, reservations: {}, updatedAtMs: START }]);
    // raw SSV material is never stored
    const all = snapshot(env.store);
    for (const secretish of [issued.customData, GOOD_SIG, 'd209-tx-1', SECRET]) expect(all).not.toContain(secretish);
  });

  it('attempt ids are 128-bit, server-generated and unique', () => {
    const ids = new Set(Array.from({ length: 2000 }, () => newEnergyAdAttemptId()));
    expect(ids.size).toBe(2000);
    for (const id of ids) expect(id).toMatch(ENERGY_AD_ATTEMPT_ID);
    expect(Buffer.from([...ids][0], 'base64url')).toHaveLength(16);
  });
});

// ---------------------------------------------------------------- PO §10 SSV tests

describe('D-209 PO §10 SSV tests', () => {
  it('1. sahte imza / yanlış doğrulama anahtarı / sahte claim → fail closed, nothing written', async () => {
    const env = setup();
    const issued = await env.rewards.attempts.issue(A, UNIT);
    const before = snapshot(env.store);
    expect(await credit(env, 'd209-tx-sig', issued.customData, { sig: 'forged-signature' })).toEqual({ ok: false, reason: 'signature_unverified' });
    expect(await credit(env, 'd209-tx-sig', issued.customData, { key: '8' })).toEqual({ ok: false, reason: 'signature_unverified' });
    // forged claim: tampered payload, foreign secret, ritual claim
    const [payload, sig] = issued.customData.split('.');
    const tampered = `${Buffer.from(Buffer.from(payload, 'base64url').toString('utf8').replace(A, B)).toString('base64url')}.${sig}`;
    const foreign = new EnergyAdClaims(OTHER_SECRET, 600_000).issue({ owner: A, attempt: issued.attemptId, adUnitId: UNIT, expiresAtMs: START + 60_000 }, START);
    const ritual = new RitualRewardClaims(SECRET).issue({ owner: A, kind: 'coffee', attempt: 'a'.repeat(24) }, START).customData;
    for (const cd of [tampered, foreign, ritual, 'not-a-claim']) {
      expect(await credit(env, 'd209-tx-claim', cd)).toEqual({ ok: false, reason: 'claim_unverified' });
    }
    // energy claim is not a ritual claim either (domain separation)
    expect(new RitualRewardClaims(SECRET).verify(issued.customData, START)).toBeNull();
    expect(snapshot(env.store)).toBe(before);
    expect(await balance(env, A)).toBe(0);
  });

  it('1b. signature key fetch failure → unavailable (fail closed), no Firestore write', async () => {
    const env = setup({}, { throws: true });
    const issued = await env.rewards.attempts.issue(A, UNIT);
    const before = snapshot(env.store);
    expect(await credit(env, 'd209-tx-key', issued.customData)).toEqual({ ok: false, reason: 'provider_unavailable' });
    expect(snapshot(env.store)).toBe(before);
  });

  it('2. yanlış reklam birimi: ritual unit / other energy unit than the attempt → refused', async () => {
    const env = setup();
    const issued = await env.rewards.attempts.issue(A, UNIT);
    const before = snapshot(env.store);
    expect(await credit(env, 'd209-tx-unit', issued.customData, { unit: RITUAL_UNIT })).toEqual({ ok: false, reason: 'unit_not_allowed' });
    expect(await credit(env, 'd209-tx-unit', issued.customData, { unit: 'synthetic-unknown-unit' })).toEqual({ ok: false, reason: 'unit_not_allowed' });
    expect(await credit(env, 'd209-tx-unit', issued.customData, { unit: UNIT2 })).toEqual({ ok: false, reason: 'unit_mismatch' });
    expect(snapshot(env.store)).toBe(before);
    // issuing on a non-authorised unit is refused before any write
    expect(await errorCode(env.rewards.attempts.issue(A, RITUAL_UNIT))).toBe('unit_not_allowed');
    expect(await errorCode(env.rewards.attempts.issue(A, 'synthetic-unknown-unit'))).toBe('unit_not_allowed');
    expect(snapshot(env.store)).toBe(before);
  });

  it('3. yanlış uid: a claim of B pointing at A\'s attempt is refused; energy never lands with B', async () => {
    const env = setup();
    const issued = await env.rewards.attempts.issue(A, UNIT);
    const forgedForB = env.rewards.policy.claims.issue({ owner: B, attempt: issued.attemptId, adUnitId: UNIT, expiresAtMs: issued.acceptUntilMs }, START);
    const before = snapshot(env.store);
    expect(await credit(env, 'd209-tx-uid', forgedForB)).toEqual({ ok: false, reason: 'owner_mismatch' });
    expect(snapshot(env.store)).toBe(before);
    // A's genuine claim used from "B's device" still credits A (the claim owner), never B
    expect((await credit(env, 'd209-tx-uid', issued.customData)).ok).toBe(true);
    expect(await balance(env, A)).toBe(5);
    expect(await balance(env, B)).toBe(0);
  });

  it('4. tekrarlanan reklam işlemi: same transaction_id via same attempt / other attempt / other uid → nothing more', async () => {
    const env = setup();
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    const first = await credit(env, 'd209-tx-dup', a1.customData);
    if (!first.ok) throw new Error('expected first credit');
    const a2 = await env.rewards.attempts.issue(A, UNIT);
    const b1 = await env.rewards.attempts.issue(B, UNIT);
    const before = snapshot(env.store);
    // D-210: same ad event + same attempt → idempotent already-credited (nothing written)
    expect(await credit(env, 'd209-tx-dup', a1.customData)).toEqual({ ok: true, alreadyCredited: true, lotId: first.lotId, attemptId: a1.attemptId });
    expect(await credit(env, 'd209-tx-dup', a2.customData)).toEqual({ ok: false, reason: 'duplicate_ad_event' });
    expect(await credit(env, 'd209-tx-dup', b1.customData)).toEqual({ ok: false, reason: 'source_owned_by_other' });
    expect(snapshot(env.store)).toBe(before);
    expect(await balance(env, A)).toBe(5);
    expect(await balance(env, B)).toBe(0);
  });

  it('5. tekrarlanan attempt: one attempt funds one ad event only (pre-check AND in-transaction)', async () => {
    const env = setup();
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    // both verified while the attempt is still unconsumed (race through the boundary)
    const s1 = await mint(env, 'd209-tx-att-1', a1.customData);
    const s2 = await mint(env, 'd209-tx-att-2', a1.customData);
    expect((await env.rewards.credit.creditVerified(s1)).ok).toBe(true);
    const before = snapshot(env.store);
    expect(await env.rewards.credit.creditVerified(s2)).toEqual({ ok: false, reason: 'attempt_consumed' });
    expect(await credit(env, 'd209-tx-att-3', a1.customData)).toEqual({ ok: false, reason: 'attempt_consumed' });
    expect(snapshot(env.store)).toBe(before);
    expect(await balance(env, A)).toBe(5);
  });

  it('6. geçersiz veya süresi dolmuş attempt → refused, nothing written', async () => {
    const env = setup();
    // unknown attempt id (a genuine claim for an attempt the server never stored)
    const ghost = env.rewards.policy.claims.issue({ owner: A, attempt: newEnergyAdAttemptId(), adUnitId: UNIT, expiresAtMs: START + 60_000 }, START);
    let before = snapshot(env.store);
    expect(await credit(env, 'd209-tx-ghost', ghost)).toEqual({ ok: false, reason: 'owner_mismatch' });
    expect(snapshot(env.store)).toBe(before);
    // expired: the claim and the attempt share the expiry
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    env.setNow(a1.acceptUntilMs + 1);
    before = snapshot(env.store);
    expect(await credit(env, 'd209-tx-exp', a1.customData)).toEqual({ ok: false, reason: 'claim_unverified' });
    // verified just before expiry, credited after → the transaction refuses it
    env.setNow(START + 1000);
    const a2 = await env.rewards.attempts.issue(A, UNIT);
    const source = await mint(env, 'd209-tx-exp-2', a2.customData);
    env.setNow(a2.acceptUntilMs + 1);
    before = snapshot(env.store);
    expect(await env.rewards.credit.creditVerified(source)).toEqual({ ok: false, reason: 'attempt_expired' });
    expect(snapshot(env.store)).toBe(before);
    // corrupt attempt document → fail closed
    env.setNow(START + 2000);
    const a3 = await env.rewards.attempts.issue(A, UNIT);
    const s3 = await mint(env, 'd209-tx-corrupt', a3.customData);
    env.store.docs.set(`${ENERGY_AD_ATTEMPTS}/${a3.attemptId}`, { ...env.store.docs.get(`${ENERGY_AD_ATTEMPTS}/${a3.attemptId}`), purpose: 'ritual' });
    before = snapshot(env.store);
    expect(await env.rewards.credit.creditVerified(s3)).toEqual({ ok: false, reason: 'corrupt_state' });
    expect(snapshot(env.store)).toBe(before);
    expect(await balance(env, A)).toBe(0);
  });

  it('7. günlük kişi tavanı: in-transaction ceiling + issue pre-check; resets next server day', async () => {
    const env = setup({ perUserDailyCap: 2, globalDailyCap: 10 });
    const attempts = [];
    for (let i = 0; i < 2; i++) attempts.push(await env.rewards.attempts.issue(A, UNIT));
    // D-210: issuing reserves a slot, so the third attempt is refused at issue (nothing written)
    let before = snapshot(env.store);
    expect(await errorCode(env.rewards.attempts.issue(A, UNIT))).toBe('daily_cap_reached');
    expect(snapshot(env.store)).toBe(before);
    expect((await credit(env, 'd209-cap-1', attempts[0].customData)).ok).toBe(true);
    // in-transaction authoritative ceiling (here: a lowered cap) → refused, nothing written
    const lowered = env.rewardsFor({ perUserDailyCap: 1 });
    before = snapshot(env.store);
    expect(await credit(env, 'd209-cap-2', attempts[1].customData, {}, lowered)).toEqual({ ok: false, reason: 'daily_cap_reached' });
    expect(snapshot(env.store)).toBe(before);
    expect((await credit(env, 'd209-cap-2', attempts[1].customData)).ok).toBe(true);
    before = snapshot(env.store);
    expect(await errorCode(env.rewards.attempts.issue(A, UNIT))).toBe('daily_cap_reached');
    expect(snapshot(env.store)).toBe(before);
    expect(await balance(env, A)).toBe(10);
    // B is not affected by A's ceiling
    const b = await env.rewards.attempts.issue(B, UNIT);
    expect((await credit(env, 'd209-cap-b', b.customData)).ok).toBe(true);
    // next UTC day: A may earn again
    env.setNow(Date.UTC(2026, 11, 7, 0, 0, 1));
    const next = await env.rewards.attempts.issue(A, UNIT2);
    expect(await credit(env, 'd209-cap-4', next.customData, { unit: UNIT2 })).toMatchObject({ ok: true, amount: 2 });
  });

  it('8. küresel günlük tavan: shared by all identities, identity-free document', async () => {
    const env = setup({ perUserDailyCap: 2, globalDailyCap: 3 });
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    const a2 = await env.rewards.attempts.issue(A, UNIT);
    const b1 = await env.rewards.attempts.issue(B, UNIT);
    // D-210: the 4th attempt is refused at issue (3 global slots reserved)
    let before = snapshot(env.store);
    expect(await errorCode(env.rewards.attempts.issue(B, UNIT))).toBe('global_cap_reached');
    expect(snapshot(env.store)).toBe(before);
    for (const [tx, at] of [['g1', a1], ['g2', a2]] as const) expect((await credit(env, `d209-${tx}`, at.customData)).ok).toBe(true);
    // in-transaction authoritative global ceiling (lowered cap) → refused, nothing written
    const lowered = env.rewardsFor({ perUserDailyCap: 2, globalDailyCap: 2 });
    before = snapshot(env.store);
    expect(await credit(env, 'd209-g3', b1.customData, {}, lowered)).toEqual({ ok: false, reason: 'global_cap_reached' });
    expect(snapshot(env.store)).toBe(before);
    expect((await credit(env, 'd209-g3', b1.customData)).ok).toBe(true);
    before = snapshot(env.store);
    expect(await errorCode(env.rewards.attempts.issue(B, UNIT))).toBe('global_cap_reached');
    expect(snapshot(env.store)).toBe(before);
    expect(inCollection(env.store, ENERGY_AD_DAILY_GLOBAL)).toEqual([{ schemaVersion: 2, day: '2026-12-06', count: 3, reservations: {}, updatedAtMs: START }]);
    for (const d of inCollection(env.store, ENERGY_AD_DAILY_GLOBAL)) expect('identityKey' in d).toBe(false);
  });

  it('9. katalog eksikliği: missing unit amount / empty production catalog / changed catalog → closed', async () => {
    expect(resolveEnergyAdPolicy(basePolicy({ catalog: catalogOf({ [UNIT]: 5 }) }))).toEqual({ enabled: false, reason: 'catalog_unconfigured' });
    expect(resolveEnergyAdPolicy(basePolicy({ catalog: productionEnergyCatalog() }))).toEqual({ enabled: false, reason: 'catalog_unconfigured' });
    expect(resolveEnergyAdPolicy(basePolicy({ catalog: null }))).toEqual({ enabled: false, reason: 'catalog_unconfigured' });
    expect(resolveEnergyAdPolicy(basePolicy({ catalogVersion: null }))).toEqual({ enabled: false, reason: 'catalog_version_unconfigured' });
    // boundary catalog has no amount for the unit → nothing minted
    const empty = setup({}, {}, productionEnergyCatalog());
    const e1 = await empty.rewards.attempts.issue(A, UNIT);
    expect(await credit(empty, 'd209-cat-0', e1.customData)).toEqual({ ok: false, reason: 'unit_not_allowed' });
    // catalog version changed between issue and credit
    const env = setup();
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    const v2 = env.rewardsFor({ catalogVersion: 'synthetic-catalog-v2' });
    let before = snapshot(env.store);
    expect(await credit(env, 'd209-cat-1', a1.customData, {}, v2)).toEqual({ ok: false, reason: 'catalog_mismatch' });
    // same version label but a different amount in this process' catalog
    const other = env.rewardsFor({ catalog: catalogOf({ [UNIT]: 6, [UNIT2]: 2 }) });
    expect(await credit(env, 'd209-cat-2', a1.customData, {}, other)).toEqual({ ok: false, reason: 'catalog_mismatch' });
    expect(snapshot(env.store)).toBe(before);
    before = snapshot(env.store);
    expect((await credit(env, 'd209-cat-3', a1.customData)).ok).toBe(true);
  });

  it('10. QA/production ayrımı: an attempt of one ledger target never credits the other', async () => {
    const env = setup();
    const qa = env.rewardsFor({ ledgerTarget: 'qa' });
    const qaAttempt = await qa.attempts.issue(A, UNIT);
    expect(env.store.docs.get(`${ENERGY_AD_ATTEMPTS}/${qaAttempt.attemptId}`)).toMatchObject({ ledgerTarget: 'qa' });
    const prodAttempt = await env.rewards.attempts.issue(A, UNIT);
    const before = snapshot(env.store);
    expect(await credit(env, 'd209-env-1', qaAttempt.customData)).toEqual({ ok: false, reason: 'environment_mismatch' });
    expect(await credit(env, 'd209-env-2', prodAttempt.customData, {}, qa)).toEqual({ ok: false, reason: 'environment_mismatch' });
    expect(snapshot(env.store)).toBe(before);
    expect((await credit(env, 'd209-env-3', qaAttempt.customData, {}, qa)).ok).toBe(true);
    expect(resolveEnergyAdPolicy(basePolicy({ ledgerTarget: null }))).toEqual({ enabled: false, reason: 'ledger_target_unconfigured' });
  });

  it('11. silinmiş hesap: barrier refuses issue and credit; sweep deletes attempts + personal counters only', async () => {
    const env = setup();
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    expect((await credit(env, 'd209-del-1', a1.customData)).ok).toBe(true);
    const a2 = await env.rewards.attempts.issue(A, UNIT);
    const b1 = await env.rewards.attempts.issue(B, UNIT);
    expect((await credit(env, 'd209-del-b', b1.customData)).ok).toBe(true);
    setBarrier(env.store, A);
    let before = snapshot(env.store);
    expect(await errorCode(env.rewards.attempts.issue(A, UNIT))).toBe('account_deleted');
    expect(await credit(env, 'd209-del-2', a2.customData)).toEqual({ ok: false, reason: 'account_deleted' });
    expect(snapshot(env.store)).toBe(before);
    // sweep (after the barrier): A's attempts + day counter deleted, B and the global counter kept
    const store = env.store as unknown as CommerceSweepStore;
    expect(await sweepOwnerEnergyAdRecords(store, A)).toEqual({ deletedDocuments: 3 });
    await sweepOwnerEnergyRecords(store, A, () => START);
    expect(await sweepOwnerEnergyAdRecords(store, A)).toEqual({ deletedDocuments: 0 });
    expect(snapshot(env.store)).not.toContain(A);
    expect(inCollection(env.store, ENERGY_AD_ATTEMPTS).map((d) => d.identityKey)).toEqual([B]);
    expect(inCollection(env.store, ENERGY_AD_DAILY).map((d) => d.identityKey)).toEqual([B]);
    expect(inCollection(env.store, ENERGY_AD_DAILY_GLOBAL)).toHaveLength(1);
    // late SSV callbacks after deletion write nothing
    before = snapshot(env.store);
    expect(await credit(env, 'd209-del-2', a2.customData)).toEqual({ ok: false, reason: 'owner_mismatch' });
    expect(await credit(env, 'd209-del-1', a1.customData)).toEqual({ ok: false, reason: 'owner_mismatch' });
    expect(snapshot(env.store)).toBe(before);
    expect(await balance(env, B)).toBe(5);
    await expect(sweepOwnerEnergyAdRecords(store, ` ${A}`)).rejects.toThrow('energy_ad_sweep_owner_required');
  });

  it('11b. account deletion calls the energy-ad sweep (static)', () => {
    const source = readFileSync(new URL('../src/account/account-deletion.ts', import.meta.url), 'utf8');
    expect(source).toContain("import { sweepOwnerEnergyAdRecords } from '../energy/ssv/energy-ad-sweep.js';");
    expect(source).toMatch(/const energyAd = await sweepOwnerEnergyAdRecords\(\s*this\.firestore as unknown as CommerceSweepStore, identityKey\);\s*deletedDocuments \+= energyAd\.deletedDocuments;/);
  });

  it('12. transaction başarısızlığı: commit failure / injected error → nothing written; retry succeeds once', async () => {
    const env = setup();
    const a1 = await env.rewards.attempts.issue(A, UNIT);
    let before = snapshot(env.store);
    env.store.failCommit = (paths) => paths.some((p) => p.startsWith(`${ENERGY_AD_ATTEMPTS}/`));
    expect(await credit(env, 'd209-fail-1', a1.customData)).toEqual({ ok: false, reason: 'unavailable' });
    expect(snapshot(env.store)).toBe(before);
    env.store.failCommit = null;
    // error after every write was buffered (ledger apply throws) → whole transaction discarded
    const throwing: EnergyAdLedger = {
      async prepareCreditWithin(tx, s) {
        const p = await env.ledger.prepareCreditWithin(tx, s);
        return { result: p.result, apply() { p.apply(); throw new Error('synthetic_apply_failure'); } };
      },
    };
    const broken = env.rewardsFor({}, throwing);
    expect(await credit(env, 'd209-fail-1', a1.customData, {}, broken)).toEqual({ ok: false, reason: 'unavailable' });
    expect(snapshot(env.store)).toBe(before);
    expect(await balance(env, A)).toBe(0);
    // corrupt global counter read inside the same transaction → fail closed
    const globalPath = `${ENERGY_AD_DAILY_GLOBAL}/2026-12-06`;
    const savedGlobal = env.store.docs.get(globalPath)!;
    env.store.docs.set(globalPath, { ...savedGlobal, count: -1 });
    before = snapshot(env.store);
    expect(await credit(env, 'd209-fail-1', a1.customData)).toEqual({ ok: false, reason: 'corrupt_state' });
    expect(snapshot(env.store)).toBe(before);
    // D-210: a missing reservation of an open attempt is corrupt state too (fail closed)
    env.store.docs.delete(globalPath);
    before = snapshot(env.store);
    expect(await credit(env, 'd209-fail-1', a1.customData)).toEqual({ ok: false, reason: 'corrupt_state' });
    expect(snapshot(env.store)).toBe(before);
    env.store.docs.set(globalPath, savedGlobal);
    // the retry of the same callback succeeds exactly once
    const retried = await credit(env, 'd209-fail-1', a1.customData);
    if (!retried.ok) throw new Error('expected retry credit');
    before = snapshot(env.store);
    // D-210: a further retry of the same ad event is idempotent (already credited, nothing written)
    expect(await credit(env, 'd209-fail-1', a1.customData)).toEqual({ ok: true, alreadyCredited: true, lotId: retried.lotId, attemptId: a1.attemptId });
    expect(snapshot(env.store)).toBe(before);
    expect(await balance(env, A)).toBe(5);
    expect(env.store.readAfterWrite).toBe(0);
  });
});

// ---------------------------------------------------------------- fail-closed configuration

describe('D-209 fail-closed configuration', () => {
  it('no default ceiling / unit / secret / target: missing or invalid parameter → disabled', () => {
    const cases: Array<[Partial<EnergyAdPolicyInput>, string]> = [
      [{ claimSecret: null }, 'claim_secret_unconfigured'],
      [{ claimSecret: 'too-short-secret' }, 'claim_secret_unconfigured'],
      [{ adUnitIds: [] }, 'ad_units_unconfigured'],
      [{ adUnitIds: null }, 'ad_units_unconfigured'],
      [{ adUnitIds: [' padded-unit'] }, 'ad_units_unconfigured'],
      [{ adUnitIds: [UNIT, RITUAL_UNIT] }, 'ad_unit_overlap'],
      [{ adUnitIds: [UNIT, 'ca-app-pub-8094570449180229/7167622036'], otherAdUnitIds: ['ca-app-pub-8094570449180229/7167622036'] }, 'ad_unit_overlap'],
      [{ adUnitIds: [UNIT, 'synthetic-extra-ritual'], ritualExtraUnitIds: ['synthetic-extra-ritual'] }, 'ad_unit_overlap'],
      // gem unit without the overlap list: still closed (no catalog amount for it)
      [{ adUnitIds: [UNIT, 'ca-app-pub-8094570449180229/7167622036'] }, 'catalog_unconfigured'],
      [{ perUserDailyCap: null }, 'caps_unconfigured'],
      [{ globalDailyCap: null }, 'caps_unconfigured'],
      [{ perUserDailyCap: 0 }, 'caps_unconfigured'],
      [{ perUserDailyCap: 1.5 }, 'caps_unconfigured'],
      [{ perUserDailyCap: 11, globalDailyCap: 10 }, 'caps_unconfigured'],
      // D-210: both windows mandatory, no default (D-209 `attemptTtlMs` 10-minute default removed)
      [{ startWindowMs: null }, 'attempt_window_unconfigured'],
      [{ callbackAcceptWindowMs: null }, 'attempt_window_unconfigured'],
      [{ startWindowMs: undefined, callbackAcceptWindowMs: undefined }, 'attempt_window_unconfigured'],
      [{ startWindowMs: 0 }, 'attempt_window_unconfigured'],
      [{ startWindowMs: 31 * 60_000, callbackAcceptWindowMs: 60 * 60_000 }, 'attempt_window_unconfigured'],
      [{ callbackAcceptWindowMs: 6 * 60 * 60_000 + 1 }, 'attempt_window_unconfigured'],
      [{ startWindowMs: 600_000, callbackAcceptWindowMs: 599_999 }, 'attempt_window_unconfigured'],
    ];
    for (const [over, reason] of cases) expect(resolveEnergyAdPolicy(basePolicy(over)), reason).toEqual({ enabled: false, reason });
    expect(resolveEnergyAdPolicy({})).toEqual({ enabled: false, reason: 'claim_secret_unconfigured' });
    expect(resolveEnergyAdPolicy(null)).toEqual({ enabled: false, reason: 'claim_secret_unconfigured' });
    // only secret given (no units / catalog / caps) → closed
    expect(resolveEnergyAdPolicy({ claimSecret: SECRET }).enabled).toBe(false);
    expect(resolveEnergyAdPolicy(basePolicy()).enabled).toBe(true);
  });

  it('production-like inputs stay closed (no store write, no network)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const store = new StrictStore();
    const clock = { now: () => new Date(START) };
    const ledger = new FirestoreEnergyLedger(store, clock);
    expect(createEnergyAdRewards({ firestore: null, ledger, clock, policy: basePolicy() })).toEqual({ enabled: false, reason: 'store_unconfigured' });
    expect(createEnergyAdRewards({ firestore: store, ledger: null, clock, policy: basePolicy() })).toEqual({ enabled: false, reason: 'store_unconfigured' });
    // today's production: no secret, empty catalog, no ceilings
    expect(createEnergyAdRewards({ firestore: store, ledger, clock, policy: { catalog: productionEnergyCatalog() } }).enabled).toBe(false);
    expect(createEnergyAdRewards({ firestore: store, ledger, clock, policy: basePolicy({ catalog: productionEnergyCatalog() }) }))
      .toEqual({ enabled: false, reason: 'catalog_unconfigured' });
    expect(createEnergyAdRewards({ firestore: store, ledger, clock, policy: undefined }).enabled).toBe(false);
    expect(store.docs.size).toBe(0);
    expect(store.transactions).toBe(0);
    // the production SSV boundary constructor still has no claim issuer → fail closed before any key fetch
    const prod = createProductionSsvEnergyVerifier({ appEnv: 'production' } as Parameters<typeof createProductionSsvEnergyVerifier>[0]);
    expect(await prod.verify({ rawUrl: ssvUrl('x', 'c') })).toEqual({ decision: { unavailable: true, reason: 'ssv_claim_issuer_unavailable' } });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('claim: unconfigured issuer throws / verifies nothing; secret never serialised', () => {
    const none = new EnergyAdClaims('', 600_000);
    expect(none.configured).toBe(false);
    expect(() => none.issue({ owner: A, attempt: newEnergyAdAttemptId(), adUnitId: UNIT, expiresAtMs: START + 1000 }, START)).toThrow('energy_ad_claim_unconfigured');
    const claims = new EnergyAdClaims(SECRET, 600_000);
    const token = claims.issue({ owner: A, attempt: newEnergyAdAttemptId(), adUnitId: UNIT, expiresAtMs: START + 1000 }, START);
    expect(none.verify(token, START)).toBeNull();
    expect(claims.verify(token, START)).toMatchObject({ v: 1, purpose: 'energy', owner: A, adUnitId: UNIT, exp: START + 1000 });
    expect(claims.verify(token, START + 1001)).toBeNull();
    expect(JSON.stringify(claims)).not.toContain(SECRET);
    expect(Object.keys(claims)).toEqual([]);
    // the claim TTL cannot exceed the configured maximum
    expect(() => claims.issue({ owner: A, attempt: newEnergyAdAttemptId(), adUnitId: UNIT, expiresAtMs: START + 600_001 }, START)).toThrow();
    expect(() => claims.issue({ owner: A, attempt: 'short', adUnitId: UNIT, expiresAtMs: START + 1000 }, START)).toThrow();
  });
});

// ---------------------------------------------------------------- static boundaries

describe('D-209 static boundaries', () => {
  const SRC = fileURLToPath(new URL('../src/', import.meta.url));
  const files: Array<{ rel: string; code: string }> = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith('.ts')) {
        const code = readFileSync(full, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
        files.push({ rel: full.slice(SRC.length).split('\\').join('/'), code });
      }
    }
  };
  walk(SRC);
  const ssvFiles = files.filter((f) => f.rel.startsWith('energy/ssv/'));

  it('importers of energy/ssv are exact; the only route is the PO FIX 21 Play QA energy wallet', () => {
    expect(ssvFiles.map((f) => f.rel).sort()).toEqual([
      'energy/ssv/energy-ad-attempts.ts', 'energy/ssv/energy-ad-caps.ts', 'energy/ssv/energy-ad-claim.ts',
      'energy/ssv/energy-ad-credit.ts', 'energy/ssv/energy-ad-gates.ts', 'energy/ssv/energy-ad-sweep.ts',
    ]);
    const importers = files.filter((f) => !f.rel.startsWith('energy/ssv/') && /energy\/ssv\/|energy-ad-/.test(f.code)).map((f) => f.rel);
    // PO FIX 21: the Play QA wallet (two route files), the production SSV boundary's registration
    // check (real classes only) and the catalog's approved ad amount (ads/, not energy/ssv).
    expect(importers.sort()).toEqual([
      'account/account-deletion.ts', 'energy/energy-catalog.ts', 'energy/verifiers/ssv-energy-verifier.ts',
      'routes/energy-wallet-wiring.ts', 'routes/energy-wallet.ts',
    ]);
    const code = (rel: string) => files.find((f) => f.rel === rel)!.code;
    const ssvImports = (rel: string) => code(rel).match(/energy\/ssv\/[\w-]+\.js/g) ?? [];
    expect(ssvImports('account/account-deletion.ts')).toEqual(['energy/ssv/energy-ad-sweep.js']);
    expect(ssvImports('energy/energy-catalog.ts')).toEqual([]);
    expect(code('energy/energy-catalog.ts').match(/[\w./-]*energy-ad-[\w-]+\.js/g)).toEqual(['../ads/energy-ad-reward.js']);
    expect(code('energy/verifiers/ssv-energy-verifier.ts').match(/ssv\/energy-ad-[\w-]+\.js/g)?.sort())
      .toEqual(['ssv/energy-ad-attempts.js', 'ssv/energy-ad-claim.js']);
    expect(ssvImports('routes/energy-wallet.ts')).toEqual(['energy/ssv/energy-ad-gates.js']);
    expect(ssvImports('routes/energy-wallet-wiring.ts')).toEqual(['energy/ssv/energy-ad-credit.js', 'energy/ssv/energy-ad-gates.js']);
    const wallet = new Set(['routes/energy-wallet.ts', 'routes/energy-wallet-wiring.ts']);
    for (const f of files.filter((x) => x.rel.startsWith('routes/') || x.rel === 'server.ts' || x.rel === 'index.ts')) {
      if (!wallet.has(f.rel)) expect(f.code, f.rel).not.toMatch(/energy\/ssv|EnergyAd|energyAd/);
    }
  });

  it('no ad SDK, no key fetch, no logging, no mint / brand in energy/ssv', () => {
    for (const f of ssvFiles) {
      expect(f.code, f.rel).not.toMatch(/console\.|logger|\.log\(|fetch\(|gstatic|GoogleAdMobSsvVerifier|google-mobile-ads|admob/i);
      expect(f.code, f.rel).not.toMatch(/mintVerifiedEnergySource|issued\.add|productionBranded|testBranded|brand\.add|fromAdSsv/);
      expect(f.code, f.rel).not.toMatch(/createSsvEnergyVerifier|createProductionSsvEnergyVerifier|energy-test-verifiers/);
      expect(f.code, f.rel).not.toMatch(/reward_amount|rewardAmount|reward_item/);
    }
  });
});
