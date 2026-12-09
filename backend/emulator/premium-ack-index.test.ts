/**
 * G10C-INDEX Faz 1 — paged Premium acknowledge listing on the REAL Firestore emulator.
 *
 * PROVES (emulator only): the real `FirestorePlayAckOutbox` in `query` mode
 * runs its real query shape (status == · nextAttemptAtMs <= · orderBy
 * nextAttemptAtMs · orderBy documentId · startAfter · limit) against the
 * emulator and pages in (nextAttemptAtMs, id) order without repeat or gap;
 * records carrying only status + nextAttemptAtMs are listed and the `index`
 * document is never listed; the due listing returns only the due jobs for
 * 1k and 10k history jobs (100k behind G10CI_EMU_100K=1); concurrent sweeps
 * on separate clients acknowledge once; a new client after a terminated one
 * (restart) finishes the jobs.
 * DOES NOT PROVE: the emulator does NOT enforce composite indexes, so this
 * is NOT evidence that `firestore.indexes.json` is required, sufficient or
 * deployed; no production Firestore cost, latency or limits; Play is a
 * scripted fake; Cloud Tasks are not involved.
 * Emulator only (FIRESTORE_EMULATOR_HOST on loopback, project demo-oracly);
 * per-run collections and fake identities. Not production evidence.
 * Every worker outcome is printed as `G10CI_RUN <worker> <outcome>`; every
 * measurement as `G10CI_MEASURE ...`.
 */
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Firestore } from '@google-cloud/firestore';
import type { FirestoreLike } from '../src/billing/entitlement-repository.js';
import {
  FirestorePlayAckOutbox,
  PLAY_ACK_LIST_PAGE_SIZE,
  ackJobId,
  runPremiumAckSweep,
  runPremiumAckSweepDetailed,
} from '../src/billing/premium-play-ack.js';
import type { AckCursor, AckJob, AckPageRequest } from '../src/billing/premium-play-ack.js';
import type { BillingVerifyRequest, BillingVerifyResult, PlayAcknowledgeResult } from '../src/billing/types.js';

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\]):\d+$/;
const host = process.env.FIRESTORE_EMULATOR_HOST;
if (!host) throw new Error('firestore_emulator_required');
if (!LOOPBACK.test(host)) throw new Error('firestore_emulator_not_local');
const projectId = 'demo-oracly';

const run = `g10ci-${Date.now().toString(36)}`;
const h = (v: string) => createHash('sha256').update(`${run}-${v}`).digest('hex');
const MONTHLY = 'app.oracly.premium.monthly';
const WORKERS = 5;
const T0 = Date.now();
const DAY = 24 * 60 * 60 * 1000;
const BATCH = 400;

const clients: Firestore[] = [];
function client(): Firestore {
  const firestore = new Firestore({ projectId, host, ssl: false });
  clients.push(firestore);
  return firestore;
}
const raw = (firestore: Firestore) => firestore as unknown as FirestoreLike;
const collectionFor = (name: string) => `${run}-${name}-billingAckOutbox`;

function mark(worker: string, outcome: string) {
  console.log(`G10CI_RUN ${worker} ${outcome}`);
}

function measure(fields: Record<string, number | string>) {
  console.log(`G10CI_MEASURE ${Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(' ')}`);
}

function job(token: string, overrides: Partial<AckJob> = {}): AckJob {
  return {
    id: ackJobId('android', token),
    identityKey: `sub:${h('owner').slice(0, 24)}`,
    platform: 'android',
    productId: MONTHLY,
    purchaseToken: token,
    attempts: 0,
    createdAtMs: T0,
    nextAttemptAtMs: T0,
    status: 'pending',
    lastReason: 'awaiting_ack',
    ...overrides,
  };
}

/** Batched seed (production writers append to `index`; seeded here with the same ids). */
async function seed(firestore: Firestore, collection: string, docs: Array<[string, Record<string, unknown>]>) {
  for (let offset = 0; offset < docs.length; offset += BATCH) {
    const batch = firestore.batch();
    for (const [id, data] of docs.slice(offset, offset + BATCH)) batch.set(firestore.collection(collection).doc(id), data);
    await batch.commit();
  }
}

const activePending = async (): Promise<BillingVerifyResult> => ({
  status: 'active',
  reason: 'subscription_active',
  acknowledgementPending: true,
});

function acker() {
  const tokens: string[] = [];
  const acknowledge = async (request: BillingVerifyRequest): Promise<PlayAcknowledgeResult> => {
    tokens.push(request.purchaseToken);
    return { ok: true, permanent: false, already: tokens.filter((t) => t === request.purchaseToken).length > 1 };
  };
  return { tokens, acknowledge };
}

beforeAll(() => {
  console.log(`G10CI_WINDOW start ${new Date().toISOString()} run=${run}`);
});

afterAll(async () => {
  console.log(`G10CI_WINDOW end ${new Date().toISOString()} run=${run}`);
  await Promise.all(clients.map((c) => c.terminate().catch(() => undefined)));
});

describe('G10CI emulator: paged listing on the real FirestorePlayAckOutbox (query mode)', () => {
  it('equality + range + two orderBy + startAfter + limit: pages in (nextAttemptAtMs, id) order, no repeat, no gap', async () => {
    const collection = collectionFor('paging');
    const db = client();
    const jobs = Array.from({ length: 23 }, (_, i) => job(`tok-${h(`page-${i}`)}`, { nextAttemptAtMs: T0 - (i % 4) * 1000 }));
    const docs: Array<[string, Record<string, unknown>]> = jobs.map((j) => [j.id, j as unknown as Record<string, unknown>]);
    docs.push([ackJobId('android', `tok-${h('future')}`), job(`tok-${h('future')}`, { nextAttemptAtMs: T0 + DAY }) as unknown as Record<string, unknown>]);
    docs.push([ackJobId('android', `tok-${h('done')}`), job(`tok-${h('done')}`, { status: 'done' }) as unknown as Record<string, unknown>]);
    docs.push(['index', { ids: docs.map(([id]) => id) }]);
    await seed(db, collection, docs);
    const outbox = new FirestorePlayAckOutbox(raw(client()), collection, { mode: 'query' });
    expect(outbox.listMode).toBe('query');
    const ids: string[] = [];
    const sizes: number[] = [];
    let after: AckCursor | undefined;
    for (let n = 0; n < 20; n += 1) {
      const page = await outbox.listDuePage(T0, { limit: 5, ...(after ? { after } : {}) });
      expect(page.source).toBe('query');
      expect(page.fallback).toBeUndefined();
      sizes.push(page.jobs.length);
      ids.push(...page.jobs.map((j) => j.id));
      if (!page.hasMore || !page.next) break;
      after = page.next;
    }
    const expected = [...jobs]
      .sort((a, b) => a.nextAttemptAtMs - b.nextAttemptAtMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((j) => j.id);
    mark('paging', JSON.stringify(sizes));
    expect(sizes).toEqual([5, 5, 5, 5, 3]);
    expect(ids).toEqual(expected);
    expect(new Set(ids).size).toBe(23);
  });

  it('legacy-shaped records (status + nextAttemptAtMs only) are listed; the index document never is', async () => {
    const collection = collectionFor('legacy');
    const db = client();
    const a = ackJobId('android', `tok-${h('legacy-a')}`);
    const b = ackJobId('android', `tok-${h('legacy-b')}`);
    const s = ackJobId('android', `tok-${h('legacy-s')}`);
    await seed(db, collection, [
      [a, { status: 'pending', nextAttemptAtMs: T0 - 2 }],
      [b, { status: 'pending', nextAttemptAtMs: T0 - 1 }],
      [s, { status: 'closed', recoverable: true }],
      // adversarial index document with matching fields
      ['index', { ids: [a, b, s, 'index'], status: 'pending', nextAttemptAtMs: 0, recoverable: true }],
    ]);
    const outbox = new FirestorePlayAckOutbox(raw(client()), collection, { mode: 'query' });
    const due = await outbox.listDue(T0);
    const recoverable = await outbox.listRecoverable();
    mark('legacy-due', String(due.length));
    mark('legacy-recoverable', String(recoverable.length));
    expect(due.map((j) => j.id)).toEqual([a, b]);
    expect(recoverable.map((j) => j.id)).toEqual([s]);
  });

  const volumes = process.env.G10CI_EMU_100K === '1' ? [1_000, 10_000, 100_000] : [1_000, 10_000];
  for (const history of volumes) {
    it(`history volume ${history}: the due listing returns only the 20 due jobs; the sweep processes 20`, async () => {
      const collection = collectionFor(`volume-${history}`);
      const db = client();
      const docs: Array<[string, Record<string, unknown>]> = [];
      for (let i = 0; i < history; i += 1) {
        const j = job(`tok-${h(`hist-${history}-${i}`)}`, {
          status: i % 2 === 0 ? 'done' : 'closed',
          recoverable: false,
          nextAttemptAtMs: T0 - DAY - i,
        });
        docs.push([j.id, j as unknown as Record<string, unknown>]);
      }
      for (let i = 0; i < 20; i += 1) {
        const j = job(`tok-${h(`due-${history}-${i}`)}`, { nextAttemptAtMs: T0 - i * 1000 });
        docs.push([j.id, j as unknown as Record<string, unknown>]);
      }
      const seedStart = performance.now();
      await seed(db, collection, docs);
      const seedMs = performance.now() - seedStart;
      const outbox = new FirestorePlayAckOutbox(raw(client()), collection, { mode: 'query' });
      let pages = 0;
      let returned = 0;
      const listDuePage = outbox.listDuePage.bind(outbox);
      outbox.listDuePage = async (dueAtMs: number, page: AckPageRequest) => {
        const result = await listDuePage(dueAtMs, page);
        pages += 1;
        returned += result.jobs.length;
        return result;
      };
      const { acknowledge, tokens } = acker();
      const started = performance.now();
      const { tally, signals } = await runPremiumAckSweepDetailed({ outbox, nowMs: T0, reverify: activePending, acknowledge });
      const sweepMs = performance.now() - started;
      measure({ env: 'emulator', history, seedMs: seedMs.toFixed(0), listingPages: pages, listedJobs: returned, sweepMs: sweepMs.toFixed(0), done: tally.done });
      mark(`volume-${history}`, JSON.stringify(tally));
      expect(pages).toBe(1);
      expect(returned).toBe(20);
      expect(tokens).toHaveLength(20);
      expect(tally).toEqual({ done: 20, closed: 0, pending: 0, attention: 0 });
      expect(signals).toMatchObject({ indexFallback: 0, legacyIndex: 0, failedJobs: 0, deferred: 0 });
    }, 600_000);
  }

  it(`${WORKERS} concurrent sweeps (separate clients) over one page: one ack per job`, async () => {
    const collection = collectionFor('concurrent');
    const seedOutbox = new FirestorePlayAckOutbox(raw(client()), collection, { mode: 'query' });
    const tokensSeeded = Array.from({ length: 4 }, (_, i) => `tok-${h(`conc-${i}`)}`);
    for (const [i, t] of tokensSeeded.entries()) expect(await seedOutbox.enqueue(job(t, { nextAttemptAtMs: T0 - i }))).toBe('enqueued');
    const { tokens, acknowledge } = acker();
    const tallies = await Promise.all(Array.from({ length: WORKERS }, async (_, w) => {
      const outbox = new FirestorePlayAckOutbox(raw(client()), collection, { mode: 'query' });
      const tally = await runPremiumAckSweep({ outbox, nowMs: T0, reverify: activePending, acknowledge });
      mark(`concurrent-w${w}`, JSON.stringify(tally));
      return tally;
    }));
    expect(tallies.reduce((s, t) => s + t.done, 0)).toBe(4);
    expect([...tokens].sort()).toEqual([...tokensSeeded].sort());
    for (const t of tokensSeeded) {
      expect(await seedOutbox.get(ackJobId('android', t))).toMatchObject({ status: 'done', attempts: 0, leaseOwner: null });
    }
  });

  it('restart: jobs enqueued by a terminated client are listed and finished by a new client', async () => {
    const collection = collectionFor('restart');
    const first = client();
    const seeded = Array.from({ length: 3 }, (_, i) => `tok-${h(`restart-${i}`)}`);
    const firstOutbox = new FirestorePlayAckOutbox(raw(first), collection, { mode: 'query' });
    for (const [i, t] of seeded.entries()) expect(await firstOutbox.enqueue(job(t, { nextAttemptAtMs: T0 - i }))).toBe('enqueued');
    await first.terminate();
    mark('restart-w0', 'enqueued-then-terminated');
    const second = new FirestorePlayAckOutbox(raw(client()), collection, { mode: 'query' });
    const page = await second.listDuePage(T0, { limit: PLAY_ACK_LIST_PAGE_SIZE });
    expect(page.jobs.map((j) => j.purchaseToken).sort()).toEqual([...seeded].sort());
    const { tokens, acknowledge } = acker();
    const tally = await runPremiumAckSweep({ outbox: second, nowMs: T0, reverify: activePending, acknowledge });
    mark('restart-w1', JSON.stringify(tally));
    expect(tally.done).toBe(3);
    expect([...tokens].sort()).toEqual([...seeded].sort());
  });
});
