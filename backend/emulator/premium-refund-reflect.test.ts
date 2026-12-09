/**
 * G10B — Premium status reflection on the REAL Firestore emulator.
 *
 * PROVES (emulator only): with the real `FirestoreEntitlementRepository` and
 * separate Firestore clients (one per worker), the transactional
 * `recordStatus` / `claim` monotonic rule keeps the NEWEST store read when
 * reflections and verify claims race (an older read never overwrites a newer
 * one, whatever the commit order), including the verify route's
 * `claimWithPlayAck` ack-job path (one ack job, owner unchanged); repeated and reordered reflections settle
 * on the newest read and never change the owner; refunding an old token
 * leaves a newer binding of the same identity byte-for-byte unchanged; the
 * account-deletion barrier (real `accountDeletionReceipts` document) blocks
 * every reflection write inside the same transaction.
 * DOES NOT PROVE: production Firestore behaviour, Pub/Sub RTDN delivery or
 * redelivery, Google Play's real subscription/product states (Play is a
 * scripted fake here), OIDC push authentication, or clock agreement between
 * Cloud Run instances (`verifiedAtMs` is supplied by the test).
 * Emulator only (FIRESTORE_EMULATOR_HOST on loopback, project demo-oracly);
 * per-run collections and fake identities. Not production evidence.
 * Every worker outcome is printed as `G10B_REFLECT_RUN <worker> <outcome>`.
 */
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Firestore } from '@google-cloud/firestore';
import type { FirestoreLike } from '../src/billing/entitlement-repository.js';
import { FirestoreEntitlementRepository, purchaseBindingKey } from '../src/billing/entitlement-repository.js';
import { reflectPremiumStatus } from '../src/billing/premium-status-reflect.js';
import { FirestorePlayAckOutbox, ackJobId } from '../src/billing/premium-play-ack.js';
import { ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId } from '../src/account/deletion-barrier.js';
import { billingResult } from '../src/billing/types.js';
import type { BillingVerifyResult } from '../src/billing/types.js';

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\]):\d+$/;
const host = process.env.FIRESTORE_EMULATOR_HOST;
if (!host) throw new Error('firestore_emulator_required');
if (!LOOPBACK.test(host)) throw new Error('firestore_emulator_not_local');
const projectId = 'demo-oracly';

const run = `g10b-${Date.now().toString(36)}`;
const h = (v: string) => createHash('sha256').update(`${run}-${v}`).digest('hex');
const MONTHLY = 'app.oracly.premium.monthly';
const YEARLY = 'app.oracly.premium.yearly';
const LIFETIME = 'app.oracly.premium.lifetime';
const WORKERS = 6;
const T0 = Date.now();

const clients: Firestore[] = [];
function client(): Firestore {
  const firestore = new Firestore({ projectId, host, ssl: false });
  clients.push(firestore);
  return firestore;
}
const raw = (firestore: Firestore) => firestore as unknown as FirestoreLike;
const bindingsFor = (name: string) => `${run}-${name}-purchaseBindings`;
const identity = (name: string) => `sub:${h(name).slice(0, 24)}`;

function mark(worker: string, outcome: string) {
  console.log(`G10B_REFLECT_RUN ${worker} ${outcome}`);
}

async function seed(bindings: string, owner: string, token: string, productId: string, verifiedAtMs = T0) {
  const repo = new FirestoreEntitlementRepository(raw(client()), bindings);
  const kind = productId === LIFETIME ? 'lifetime' : 'subscription';
  const outcome = await repo.claim(purchaseBindingKey('android', token), owner, {
    platform: 'android',
    productId,
    entitlement: { status: 'active', expiryAtMs: kind === 'lifetime' ? null : T0 + 30 * 86_400_000, verifiedAtMs, kind },
  });
  expect(outcome).toBe('claimed');
}

async function stored(bindings: string, token: string) {
  return new FirestoreEntitlementRepository(raw(client()), bindings).peekBinding(purchaseBindingKey('android', token));
}

function reflectWith(bindings: string, token: string, answer: BillingVerifyResult, readAtMs: number) {
  return reflectPremiumStatus({
    purchaseToken: token,
    repository: new FirestoreEntitlementRepository(raw(client()), bindings),
    verify: async () => answer,
    now: () => readAtMs,
  });
}

beforeAll(() => {
  console.log(`G10B_REFLECT_WINDOW start ${new Date().toISOString()} run=${run}`);
});

afterAll(async () => {
  console.log(`G10B_REFLECT_WINDOW end ${new Date().toISOString()} run=${run}`);
  await Promise.all(clients.map((c) => c.terminate().catch(() => undefined)));
});

describe('G10B emulator: monotonic reflection on the real FirestoreEntitlementRepository', () => {
  it(`${WORKERS} concurrent reflections + verify claims (separate clients): newest read wins, owner unchanged`, async () => {
    const bindings = bindingsFor('race');
    const owner = identity('race-owner');
    const token = `tok-${h('race')}`;
    await seed(bindings, owner, token, MONTHLY);
    // Read times interleaved; the newest (T0 + 1000 + WORKERS) is an expiry.
    const newest = T0 + 1_000 + WORKERS;
    const jobs = Array.from({ length: WORKERS }, (_, i) => {
      const readAt = T0 + 1_000 + i + 1;
      if (i % 2 === 0) {
        // Verify-route claim of an older active read (already owned).
        return (async () => {
          const repo = new FirestoreEntitlementRepository(raw(client()), bindings);
          const outcome = await repo.claim(purchaseBindingKey('android', token), owner, {
            platform: 'android',
            productId: MONTHLY,
            entitlement: { status: 'active', expiryAtMs: T0 + 86_400_000, verifiedAtMs: readAt, kind: 'subscription' },
          });
          mark(`race-claim-w${i}`, outcome);
          return outcome;
        })();
      }
      const answer = readAt === newest ? billingResult('expired', 'subscription_expired') : billingResult('active', 'subscription_active', T0 + 86_400_000);
      return reflectWith(bindings, token, answer, readAt).then((outcome) => {
        mark(`race-reflect-w${i}`, JSON.stringify(outcome));
        return outcome;
      });
    });
    await Promise.all(jobs);
    const final = await stored(bindings, token);
    mark('race-final', `${final?.status} ${final?.verifiedAtMs === newest ? 'newest' : 'NOT_NEWEST'}`);
    expect(final).toMatchObject({ identityKey: owner, status: 'expired', verifiedAtMs: newest });
    const docs = await client().collection(bindings).get();
    expect(docs.size).toBe(1);
  });

  it(`${WORKERS} concurrent claimWithPlayAck (ack-job path, older reads) vs a newer reflection: newest read wins, one ack job`, async () => {
    const bindings = bindingsFor('ackrace');
    const owner = identity('ackrace-owner');
    const token = `tok-${h('ackrace')}`;
    await seed(bindings, owner, token, LIFETIME);
    const newest = T0 + 9_000;
    const key = purchaseBindingKey('android', token);
    const claims = Array.from({ length: WORKERS }, async (_, i) => {
      const repo = new FirestoreEntitlementRepository(raw(client()), bindings);
      const readAt = T0 + 8_000 + i; // all older than the reflection
      const outcome = await repo.claimWithPlayAck(key, owner, {
        platform: 'android',
        productId: LIFETIME,
        entitlement: { status: 'active', expiryAtMs: null, verifiedAtMs: readAt, kind: 'lifetime' },
      }, {
        id: ackJobId('android', token),
        identityKey: owner,
        platform: 'android',
        productId: LIFETIME,
        purchaseToken: token,
        attempts: 0,
        createdAtMs: readAt,
        nextAttemptAtMs: readAt,
        status: 'pending',
        lastReason: 'awaiting_ack',
      });
      mark(`ackrace-claim-w${i}`, outcome);
      return outcome;
    });
    const reflection = reflectWith(bindings, token, billingResult('inactive', 'product_canceled'), newest).then((o) => {
      mark('ackrace-reflect', JSON.stringify(o));
      return o;
    });
    const outcomes = await Promise.all(claims);
    expect(await reflection).toEqual({ result: 'recorded', status: 'inactive' });
    for (const o of outcomes) expect(o).toBe('already_owned');
    expect(await stored(bindings, token)).toMatchObject({ identityKey: owner, status: 'inactive', verifiedAtMs: newest });
    const job = await new FirestorePlayAckOutbox(raw(client())).get(ackJobId('android', token));
    mark('ackrace-job', `${job?.status} owner=${job?.identityKey === owner ? 'same' : 'OTHER'}`);
    expect(job).toMatchObject({ status: 'pending', identityKey: owner });
    expect((await client().collection(bindings).get()).size).toBe(1);
  });

  it('repeated and reordered reflections settle on the newest read', async () => {
    const bindings = bindingsFor('order');
    const owner = identity('order-owner');
    const token = `tok-${h('order')}`;
    await seed(bindings, owner, token, LIFETIME);
    // Newest first, then older and duplicate deliveries.
    const newestAt = T0 + 5_000;
    expect(await reflectWith(bindings, token, billingResult('inactive', 'product_canceled'), newestAt)).toEqual({ result: 'recorded', status: 'inactive' });
    const late = await Promise.all([
      reflectWith(bindings, token, billingResult('active', 'product_purchased'), T0 + 4_000),
      reflectWith(bindings, token, billingResult('active', 'product_purchased'), T0 + 3_000),
      reflectWith(bindings, token, billingResult('inactive', 'product_canceled'), newestAt),
    ]);
    late.forEach((o, i) => mark(`order-late-${i}`, JSON.stringify(o)));
    expect(late[0]).toEqual({ result: 'stale' });
    expect(late[1]).toEqual({ result: 'stale' });
    expect(late[2]).toEqual({ result: 'recorded', status: 'inactive' });
    expect(await stored(bindings, token)).toMatchObject({ identityKey: owner, status: 'inactive', verifiedAtMs: newestAt });
  });

  it('old token refund leaves the newer binding of the same identity unchanged', async () => {
    const bindings = bindingsFor('two');
    const owner = identity('two-owner');
    const oldToken = `tok-${h('two-old')}`;
    const newToken = `tok-${h('two-new')}`;
    await seed(bindings, owner, oldToken, MONTHLY);
    await seed(bindings, owner, newToken, YEARLY);
    const before = await stored(bindings, newToken);
    const outcome = await reflectWith(bindings, oldToken, billingResult('expired', 'subscription_expired'), T0 + 10_000);
    mark('two-old', JSON.stringify(outcome));
    expect(outcome).toEqual({ result: 'recorded', status: 'expired' });
    expect(await stored(bindings, newToken)).toEqual(before);
    expect(await stored(bindings, oldToken)).toMatchObject({ status: 'expired' });
  });

  it('deletion barrier (real accountDeletionReceipts doc): concurrent reflections write nothing', async () => {
    const bindings = bindingsFor('delete');
    const owner = identity('delete-owner');
    const token = `tok-${h('delete')}`;
    await seed(bindings, owner, token, LIFETIME);
    await client().collection(ACCOUNT_DELETION_RECEIPTS).doc(accountDeletionReceiptId(owner))
      .set({ status: 'deleting', run });
    const before = await stored(bindings, token);
    const outcomes = await Promise.all(Array.from({ length: WORKERS }, (_, i) =>
      reflectWith(bindings, token, billingResult('inactive', 'product_canceled'), T0 + 20_000 + i)));
    outcomes.forEach((o, i) => mark(`delete-w${i}`, JSON.stringify(o)));
    for (const o of outcomes) expect(o).toEqual({ result: 'skipped', reason: 'account_deleted' });
    expect(await stored(bindings, token)).toEqual(before);
    await client().collection(ACCOUNT_DELETION_RECEIPTS).doc(accountDeletionReceiptId(owner)).delete();
  });
});
