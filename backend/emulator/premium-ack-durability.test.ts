/**
 * G10C-DURABILITY — the REAL factories on the REAL Firestore emulator.
 *
 * PROVES (emulator only): `createEntitlementRepository` and
 * `createPremiumAckOutbox` build on ONE shared real Firestore client
 * (`sharedDurableFirestore`, keyed by projectId + databaseId); the verify
 * route (no repository override) commits the binding and the ack job in the
 * real transaction; a restart (shared clients reset and terminated, new
 * factories) sees the same job and binding, re-verify keeps the same job id
 * and never adds a second binding; a sweep on the restarted outbox finishes
 * the job; a different databaseId gets a different client object.
 * DOES NOT PROVE: production Firestore, IAM, PERMISSION_DENIED / UNAVAILABLE
 * behavior (injected failures are covered by the unit file
 * `tests/premium-ack-outbox-durability.test.ts`), Cloud Run, Cloud Tasks
 * retry or Scheduler settings. Play is a scripted fake.
 * Emulator only (FIRESTORE_EMULATOR_HOST on loopback, project demo-oracly);
 * per-run tokens and fake identities. Not production evidence.
 * Every step outcome is printed as `G10CD_RUN <step> <outcome>`.
 */
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { afterAll, describe, expect, it } from 'vitest';
import { Firestore } from '@google-cloud/firestore';
import type { AppConfig } from '../src/config.js';
import {
  FirestoreEntitlementRepository,
  createEntitlementRepository,
  purchaseBindingKey,
  resetSharedDurableFirestoresForTests,
  sharedDurableFirestore,
} from '../src/billing/entitlement-repository.js';
import {
  FirestorePlayAckOutbox,
  ackJobId,
  createPremiumAckOutbox,
  runPremiumAckSweep,
} from '../src/billing/premium-play-ack.js';
import type { PremiumAckTaskScheduler } from '../src/billing/premium-ack-wake.js';
import { billingResult } from '../src/billing/types.js';
import type { BillingVerifyResult, PlayAcknowledgeResult, StoreVerifier } from '../src/billing/types.js';
import { registerBillingRoutes } from '../src/routes/billing.js';
import { MemorySharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { identityKeyFromSubject as keyOf } from '../src/auth/identity.js';
import { signHs256, testConfig } from '../tests/helpers.js';

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\]):\d+$/;
const host = process.env.FIRESTORE_EMULATOR_HOST;
if (!host) throw new Error('firestore_emulator_required');
if (!LOOPBACK.test(host)) throw new Error('firestore_emulator_not_local');
const projectId = 'demo-oracly';

const run = `g10cd-${Date.now().toString(36)}`;
const token = (name: string) => `${run}-${name}`;
const LIFETIME = 'app.oracly.premium.lifetime';
const SECRET = 'g10cd-emulator-secret';
const ISSUER = 'https://issuer.example';
const AUDIENCE = 'g10cd-aud';

function mark(step: string, outcome: string) {
  console.log(`G10CD_RUN ${step} ${outcome}`);
}

function durableConfig(databaseId = '(default)'): AppConfig {
  return {
    ...testConfig({
      AI_DEV_AUTH_BYPASS: 'false',
      AI_AUTH_REQUIRED: 'true',
      AI_JWT_SECRET: SECRET,
      AI_JWT_ISSUER: ISSUER,
      AI_JWT_AUDIENCE: AUDIENCE,
      FIREBASE_PROJECT_ID: '',
      AI_JWKS_URL: '',
    }),
    entitlementDurableRequired: true,
    firebaseProjectId: projectId,
    firestoreDatabaseId: databaseId,
    readingTaskQueue: null,
  } as AppConfig;
}

const bearer = (sub: string) => `Bearer ${signHs256(SECRET, { sub, iss: ISSUER, aud: AUDIENCE })}`;
const quietTasks: PremiumAckTaskScheduler = { wake: async () => 'scheduled', recover: async () => 'scheduled' };
const activePending = (): BillingVerifyResult => ({ ...billingResult('active', 'product_purchased'), acknowledgementPending: true });

function play(mode: { ack: 'ok' | 'fail' }) {
  const counts = { acks: 0 };
  const verifier: StoreVerifier = {
    configured: true,
    verify: async () => activePending(),
    acknowledge: async (): Promise<PlayAcknowledgeResult> => {
      counts.acks += 1;
      return { ok: mode.ack === 'ok', permanent: false, already: false };
    },
  };
  return { verifier, counts };
}

/** A separate raw client only for reading back what the factories wrote. */
const reader = new Firestore({ projectId, host, ssl: false });
const bindingId = (t: string) => createHash('sha256').update(purchaseBindingKey('android', t)).digest('hex');
const readJob = async (t: string) => (await reader.collection('billingAckOutbox').doc(ackJobId('android', t)).get()).data();
const readBinding = async (t: string) => (await reader.collection('purchaseBindings').doc(bindingId(t)).get()).data();

async function verifyApp(verifier: StoreVerifier): Promise<FastifyInstance> {
  const app = Fastify();
  // No repository override: the real factories build the repository and the outbox.
  await registerBillingRoutes(app, durableConfig(), { google: verifier }, undefined, new MemorySharedWindowStore(), undefined, { ackTasks: quietTasks });
  await app.ready();
  return app;
}

function verify(app: FastifyInstance, sub: string, t: string) {
  return app.inject().post('/v1/billing/verify').headers({ authorization: bearer(sub) }).payload({ platform: 'android', productId: LIFETIME, purchaseToken: t }).end();
}

const owned: Firestore[] = [];

afterAll(async () => {
  for (const client of owned) await client.terminate().catch(() => undefined);
  await reader.terminate().catch(() => undefined);
  resetSharedDurableFirestoresForTests();
});

describe('G10C-DURABILITY emulator: real factories, one shared client, restart', () => {
  it('entitlement and outbox factories share one real client per (project, database)', async () => {
    resetSharedDurableFirestoresForTests();
    const client = sharedDurableFirestore(durableConfig());
    owned.push(client);
    expect(sharedDurableFirestore(durableConfig())).toBe(client);
    const repository = createEntitlementRepository(durableConfig());
    expect(repository).toBeInstanceOf(FirestoreEntitlementRepository);
    expect((repository as FirestoreEntitlementRepository).durableStore).toBe(client);
    expect(createPremiumAckOutbox(durableConfig())).toBeInstanceOf(FirestorePlayAckOutbox);
    // No network call is needed for this: a different database is a different object.
    const other = sharedDurableFirestore(durableConfig('g10cd-other-db'));
    owned.push(other);
    expect(other).not.toBe(client);
    mark('shared-client', 'ok');
  });

  it('verify → binding + job in one real transaction; restart; re-verify same job; sweep finishes it', async () => {
    const t = token('restart');
    const first = play({ ack: 'fail' });
    const appA = await verifyApp(first.verifier);
    expect((await verify(appA, 'g10cd-emu-user', t)).json()).toMatchObject({ status: 'active' });
    const pending = await readJob(t);
    expect(pending).toMatchObject({ status: 'pending', attempts: 1, leaseOwner: null });
    expect(await readBinding(t)).toMatchObject({ identityKey: keyOf('g10cd-emu-user'), status: 'active' });
    mark('verify-commit', 'ok');
    await appA.close();

    // Restart: drop and terminate the shared clients, build everything again.
    for (const client of owned.splice(0)) await client.terminate().catch(() => undefined);
    resetSharedDurableFirestoresForTests();
    const second = play({ ack: 'ok' });
    const appB = await verifyApp(second.verifier);
    owned.push(sharedDurableFirestore(durableConfig()));
    expect((await verify(appB, 'g10cd-emu-user', t)).json()).toMatchObject({ status: 'active' });
    const after = await readJob(t);
    // Inside the backoff window: the same job, not rewritten.
    expect(after).toMatchObject({ id: ackJobId('android', t), attempts: pending?.attempts, createdAtMs: pending?.createdAtMs, nextAttemptAtMs: pending?.nextAttemptAtMs, status: 'pending' });
    expect((await verify(appB, 'g10cd-emu-other', t)).json()).toEqual({ status: 'unverified', reason: 'purchase_bound_to_other_account' });
    expect((await readBinding(t))?.identityKey).toBe(keyOf('g10cd-emu-user'));
    mark('restart-reverify', 'ok');

    const tally = await runPremiumAckSweep({
      outbox: createPremiumAckOutbox(durableConfig()),
      nowMs: Number(pending?.nextAttemptAtMs),
      reverify: async () => activePending(),
      acknowledge: second.verifier.acknowledge,
    });
    // The shared `index` document may list other runs' jobs; this run's job is done.
    expect(tally.done).toBeGreaterThanOrEqual(1);
    expect(await readJob(t)).toMatchObject({ status: 'done', lastReason: 'acknowledged' });
    expect(second.counts.acks).toBeGreaterThanOrEqual(1);
    mark('restart-sweep', 'done');
    await appB.close();
  });
});
