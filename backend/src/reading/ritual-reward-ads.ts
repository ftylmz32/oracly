/**
 * Verified rewarded views for the daily free coffee/palm allowance.
 * Completions are day-scoped and idempotent. A failed ad load never writes.
 */
import type { FirestoreLike } from '../billing/entitlement-repository.js';
import { docId } from './ritual-daily-quota.js';
import { turkeyDayKey } from './ritual-day.js';

export const RITUAL_REWARD_ADS = 'ritualRewardAds';

export async function ritualRewardCount(
  store: FirestoreLike,
  identity: string,
  day: string,
): Promise<number> {
  const snap = await store.collection(RITUAL_REWARD_ADS).doc(docId(`${identity}\0${day}`)).get();
  const count = snap.data()?.count;
  return typeof count === 'number' && count > 0 ? count : 0;
}

export async function recordRitualReward(input: {
  store: FirestoreLike;
  identity: string;
  now: Date;
  correlationId: string;
}): Promise<{ day: string; count: number; created: boolean }> {
  const identity = input.identity.trim();
  const correlationId = input.correlationId.trim().slice(0, 128);
  if (!identity || correlationId.length < 8) {
    return { day: turkeyDayKey(input.now), count: 0, created: false };
  }
  const day = turkeyDayKey(input.now);
  const counterRef = input.store.collection(RITUAL_REWARD_ADS).doc(docId(`${identity}\0${day}`));
  const eventRef = input.store
    .collection(RITUAL_REWARD_ADS)
    .doc(docId(`${identity}\0${day}\0${correlationId}`));
  return input.store.runTransaction(async (tx) => {
    const [counterSnap, eventSnap] = await Promise.all([tx.get(counterRef), tx.get(eventRef)]);
    if (eventSnap.exists) {
      const count = typeof counterSnap.data()?.count === 'number' ? counterSnap.data()!.count as number : 0;
      return { day, count, created: false };
    }
    const count = (typeof counterSnap.data()?.count === 'number' ? counterSnap.data()!.count as number : 0) + 1;
    tx.set(eventRef, { identity, day, correlationId, atMs: input.now.getTime() });
    tx.set(counterRef, { identity, day, count });
    return { day, count, created: true };
  });
}
