import { Timestamp } from '@google-cloud/firestore';
import { describe, expect, it } from 'vitest';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { ReadingResultRepository } from '../src/reading/reading-result-repository.js';

/**
 * D-180 / RISK-RESULT-TTL-LOSS — `readingOperationResults/{op}.expiresAt`
 * (Firestore TTL field, persistedAtMs + 30 days) must survive every later
 * whole-document rewrite in ReadingResultRepository, with the exact value
 * written by `persistOnce` (never extended, never restarted).
 *
 * In-memory only: MemoryDocumentStore `tx.set` replaces the whole document
 * (same as a Firestore `set` without `merge`), which is what reproduced the
 * field loss. No Firestore client, emulator, network or credential is used.
 */
const DAY_MS = 86_400_000;
const PERSISTED_AT_MS = 1_700_000_000_000;
const EXPECTED_EXPIRES_MS = PERSISTED_AT_MS + 30 * DAY_MS;

const recordFor = (operationId: string, readingType: 'coffee' | 'palm' | 'soulmate' = 'coffee') => ({
  schemaVersion: 1 as const,
  operationId,
  ownerUserId: 'owner-ttl',
  readingType,
  resultId: `${readingType}_${operationId}`,
  data: { overall: 'ready' },
  persistedAtMs: PERSISTED_AT_MS,
  notificationSentAtMs: null,
});

const docOf = (store: MemoryDocumentStore, id: string) => store.docs.get(`readingOperationResults/${id}`);

const expiresMsOf = (store: MemoryDocumentStore, id: string): number | undefined => {
  const value = docOf(store, id)?.expiresAt;
  return value instanceof Timestamp ? value.toMillis() : undefined;
};

describe('D-180 ReadingResultRepository keeps the result TTL field', () => {
  it.each(['coffee', 'palm', 'soulmate'] as const)(
    'persistOnce writes expiresAt = persistedAtMs + 30 days (%s)',
    async (readingType) => {
      const store = new MemoryDocumentStore();
      const results = new ReadingResultRepository(store);
      await results.persistOnce(recordFor('op-first', readingType));
      expect(expiresMsOf(store, 'op-first')).toBe(EXPECTED_EXPIRES_MS);
    },
  );

  it('claimNotificationDispatch rewrite keeps the original expiresAt unchanged', async () => {
    const store = new MemoryDocumentStore();
    const results = new ReadingResultRepository(store);
    await results.persistOnce(recordFor('op-claim'));

    await expect(results.claimNotificationDispatch('op-claim', PERSISTED_AT_MS + 20 * DAY_MS)).resolves.toBe('claimed');

    expect(docOf(store, 'op-claim')?.notificationDispatchClaimedAtMs).toBe(PERSISTED_AT_MS + 20 * DAY_MS);
    expect(expiresMsOf(store, 'op-claim')).toBe(EXPECTED_EXPIRES_MS);
  });

  it('markNotificationSent rewrite keeps the original expiresAt unchanged', async () => {
    const store = new MemoryDocumentStore();
    const results = new ReadingResultRepository(store);
    await results.persistOnce(recordFor('op-sent'));

    await expect(results.markNotificationSent('op-sent', PERSISTED_AT_MS + 25 * DAY_MS)).resolves.toBe(true);

    expect(docOf(store, 'op-sent')?.notificationSentAtMs).toBe(PERSISTED_AT_MS + 25 * DAY_MS);
    expect(expiresMsOf(store, 'op-sent')).toBe(EXPECTED_EXPIRES_MS);
  });

  it('full claim -> sent sequence, plus no-op repeats, never moves expiresAt', async () => {
    const store = new MemoryDocumentStore();
    const results = new ReadingResultRepository(store);
    await results.persistOnce(recordFor('op-seq'));
    const original = docOf(store, 'op-seq')?.expiresAt;

    await results.claimNotificationDispatch('op-seq', PERSISTED_AT_MS + 1_000);
    await results.markNotificationSent('op-seq', PERSISTED_AT_MS + 2_000);
    await expect(results.claimNotificationDispatch('op-seq', PERSISTED_AT_MS + 3_000)).resolves.toBe('already_sent');
    await expect(results.markNotificationSent('op-seq', PERSISTED_AT_MS + 4_000)).resolves.toBe(false);
    // A replayed persistOnce returns the first-writer record and must not rewrite.
    await results.persistOnce({ ...recordFor('op-seq'), persistedAtMs: PERSISTED_AT_MS + 40 * DAY_MS });

    expect(docOf(store, 'op-seq')?.expiresAt).toBe(original);
    expect(expiresMsOf(store, 'op-seq')).toBe(EXPECTED_EXPIRES_MS);
  });

  it('public get() shape is unchanged (no expiresAt leaks into ReadingOperationResult)', async () => {
    const store = new MemoryDocumentStore();
    const results = new ReadingResultRepository(store);
    await results.persistOnce(recordFor('op-get'));
    await results.claimNotificationDispatch('op-get', PERSISTED_AT_MS + 1_000);

    const read = await results.get('op-get');
    expect(read).not.toBeNull();
    expect(Object.prototype.hasOwnProperty.call(read, 'expiresAt')).toBe(false);
  });

  it('legacy document WITHOUT expiresAt: current behaviour kept — no field is invented by the rewrites', async () => {
    // Existing production rows that already lost the field are out of scope
    // for this code fix (separate, PO-approved migration plan). The rewrite
    // paths must neither add nor compute a TTL for them.
    const store = new MemoryDocumentStore();
    store.docs.set('readingOperationResults/legacy-no-ttl', { ...recordFor('legacy-no-ttl') });
    const results = new ReadingResultRepository(store);

    await expect(results.claimNotificationDispatch('legacy-no-ttl', PERSISTED_AT_MS + 1_000)).resolves.toBe('claimed');
    await expect(results.markNotificationSent('legacy-no-ttl', PERSISTED_AT_MS + 2_000)).resolves.toBe(true);

    const doc = docOf(store, 'legacy-no-ttl');
    expect(doc?.notificationSentAtMs).toBe(PERSISTED_AT_MS + 2_000);
    expect(doc && Object.prototype.hasOwnProperty.call(doc, 'expiresAt')).toBe(false);
  });
});
