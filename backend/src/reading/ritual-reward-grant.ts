/**
 * One verified six-ad grant per free coffee or palm reading.
 * Documents live in the prior `ritualRewardAds` collection. A client watch is not a write.
 */
import { createHash } from 'node:crypto';
import type { FirestoreLike, FirestoreTransactionLike } from '../billing/entitlement-repository.js';
import type { RitualRewardKind } from '../ads/ritual-reward-claim.js';

const TOTAL = 6;
const LIMIT = { coffee: 1, palm: 2 } as const;
export const RITUAL_REWARD_ADS = 'ritualRewardAds';

type AttemptDoc = {
  identity?: unknown;
  kind?: unknown;
  day?: unknown;
  completed?: unknown;
  consumedBy?: unknown;
  finished?: unknown;
  providerStarted?: unknown;
};

function docId(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function ref(store: FirestoreLike, id: string) {
  return store.collection(RITUAL_REWARD_ADS).doc(docId(id));
}

function openId(identity: string, day: string, kind: RitualRewardKind): string {
  return `ssv-open\0${identity}\0${day}\0${kind}`;
}

function attemptKey(attemptId: string): string {
  return `ssv-attempt\0${attemptId}`;
}

function txKey(transactionId: string): string {
  return `ssv-tx\0${transactionId}`;
}

function usedId(identity: string, day: string, kind: RitualRewardKind): string {
  return `ssv-used\0${identity}\0${day}\0${kind}`;
}

function bindId(operationId: string): string {
  return `ssv-bind\0${operationId}`;
}

function numberOf(value: unknown): number {
  return typeof value === 'number' && value > 0 ? value : 0;
}

export type RitualRewardView = {
  confirmed: boolean;
  completed: number;
  total: number;
  grantReady: boolean;
};

export function emptyRitualReward(confirmed: boolean): RitualRewardView {
  return { confirmed, completed: 0, total: TOTAL, grantReady: false };
}

export async function readRitualReward(
  store: FirestoreLike,
  identity: string,
  day: string,
  kind: RitualRewardKind,
): Promise<RitualRewardView> {
  const open = await ref(store, openId(identity, day, kind)).get();
  const attemptId = open.data()?.attemptId;
  if (typeof attemptId !== 'string') return emptyRitualReward(true);
  const snap = await ref(store, attemptKey(attemptId)).get();
  const data = snap.data() as AttemptDoc | undefined;
  if (!data || data.identity !== identity || data.kind !== kind || data.finished === true) {
    return emptyRitualReward(true);
  }
  const completed = Math.min(TOTAL, numberOf(data.completed));
  return {
    confirmed: true,
    completed,
    total: TOTAL,
    grantReady: completed >= TOTAL && typeof data.consumedBy !== 'string',
  };
}

export async function beginRitualAttempt(input: {
  store: FirestoreLike;
  identity: string;
  day: string;
  kind: RitualRewardKind;
  attemptId: string;
}): Promise<{ attemptId: string; completed: number; grantReady: boolean; created: boolean; reason?: 'daily_quota' }> {
  const openRef = ref(input.store, openId(input.identity, input.day, input.kind));
  const usedRef = ref(input.store, usedId(input.identity, input.day, input.kind));
  return input.store.runTransaction(async (tx) => {
    const openSnap = await tx.get(openRef);
    const currentId = openSnap.data()?.attemptId;
    const attemptRef = ref(input.store, attemptKey(typeof currentId === 'string' ? currentId : input.attemptId));
    const [attemptSnap, usedSnap] = await Promise.all([tx.get(attemptRef), tx.get(usedRef)]);
    const attempt = attemptSnap.data() as AttemptDoc | undefined;
    const usable = attempt?.identity === input.identity && attempt?.kind === input.kind && attempt?.finished !== true;
    if (usable && typeof currentId === 'string') {
      const completed = Math.min(TOTAL, numberOf(attempt?.completed));
      return {
        attemptId: currentId,
        completed,
        grantReady: completed >= TOTAL && typeof attempt?.consumedBy !== 'string',
        created: false,
      };
    }
    if (numberOf(usedSnap.data()?.used) >= LIMIT[input.kind]) {
      return { attemptId: input.attemptId, completed: 0, grantReady: false, created: false, reason: 'daily_quota' as const };
    }
    const createdRef = ref(input.store, attemptKey(input.attemptId));
    tx.set(createdRef, {
      identity: input.identity, kind: input.kind, day: input.day, completed: 0, attemptId: input.attemptId,
    });
    tx.set(openRef, { attemptId: input.attemptId });
    return { attemptId: input.attemptId, completed: 0, grantReady: false, created: true };
  });
}

export async function creditRitualReward(input: {
  store: FirestoreLike;
  transactionId: string;
  owner: string;
  kind: RitualRewardKind;
  attemptId: string;
  nowMs: number;
}): Promise<{ ok: true; completed: number; created: boolean } | { ok: false }> {
  const txRef = ref(input.store, txKey(input.transactionId));
  const attemptRef = ref(input.store, attemptKey(input.attemptId));
  return input.store.runTransaction(async (tx) => {
    const [txSnap, attemptSnap] = await Promise.all([tx.get(txRef), tx.get(attemptRef)]);
    const attempt = attemptSnap.data() as AttemptDoc | undefined;
    if (txSnap.exists) {
      return { ok: true as const, completed: Math.min(TOTAL, numberOf(attempt?.completed)), created: false };
    }
    if (!attempt || attempt.identity !== input.owner || attempt.kind !== input.kind || attempt.finished === true) {
      return { ok: false as const };
    }
    if (typeof attempt.consumedBy === 'string' || numberOf(attempt.completed) >= TOTAL) {
      return { ok: true as const, completed: Math.min(TOTAL, numberOf(attempt.completed)), created: false };
    }
    const completed = numberOf(attempt.completed) + 1;
    tx.set(txRef, { attemptId: input.attemptId, transactionId: input.transactionId, atMs: input.nowMs });
    tx.set(attemptRef, { ...attempt, completed });
    return { ok: true as const, completed, created: true };
  });
}

export async function consumeRitualGrant(
  tx: FirestoreTransactionLike,
  store: FirestoreLike,
  input: { identity: string; day: string; kind: RitualRewardKind; operationId: string; required: number },
): Promise<boolean> {
  const openSnap = await tx.get(ref(store, openId(input.identity, input.day, input.kind)));
  const attemptId = openSnap.data()?.attemptId;
  if (typeof attemptId !== 'string') return false;
  const attemptRef = ref(store, attemptKey(attemptId));
  const usedRef = ref(store, usedId(input.identity, input.day, input.kind));
  const bindRef = ref(store, bindId(input.operationId));
  const [attemptSnap, usedSnap, bindSnap] = await Promise.all([tx.get(attemptRef), tx.get(usedRef), tx.get(bindRef)]);
  const attempt = attemptSnap.data() as AttemptDoc | undefined;
  if (!attempt || attempt.identity !== input.identity || attempt.kind !== input.kind || attempt.finished === true) return false;
  if (numberOf(attempt.completed) < input.required) return false;
  if (typeof attempt.consumedBy === 'string' && attempt.consumedBy !== input.operationId) return false;
  const already = attempt.consumedBy === input.operationId || bindSnap.exists;
  tx.set(attemptRef, { ...attempt, consumedBy: input.operationId });
  tx.set(bindRef, { attemptId, identity: input.identity, day: input.day, kind: input.kind });
  if (!already) tx.set(usedRef, { used: numberOf(usedSnap.data()?.used) + 1 });
  return true;
}

export async function finishRitualGrant(
  tx: FirestoreTransactionLike,
  store: FirestoreLike,
  operationId: string,
): Promise<void> {
  const bindSnap = await tx.get(ref(store, bindId(operationId)));
  const attemptId = bindSnap.data()?.attemptId;
  if (typeof attemptId !== 'string') return;
  const attemptRef = ref(store, attemptKey(attemptId));
  const attemptSnap = await tx.get(attemptRef);
  const attempt = attemptSnap.data();
  if (!attempt || attempt.consumedBy !== operationId) return;
  tx.set(attemptRef, { ...attempt, finished: true });
}

export async function releaseRitualGrant(
  tx: FirestoreTransactionLike,
  store: FirestoreLike,
  input: { identity: string; day: string; kind: RitualRewardKind; operationId: string },
): Promise<void> {
  const bindRef = ref(store, bindId(input.operationId));
  const bindSnap = await tx.get(bindRef);
  const attemptId = bindSnap.data()?.attemptId;
  if (typeof attemptId !== 'string') return;
  const attemptRef = ref(store, attemptKey(attemptId));
  const usedRef = ref(store, usedId(input.identity, input.day, input.kind));
  const [attemptSnap, usedSnap] = await Promise.all([tx.get(attemptRef), tx.get(usedRef)]);
  const attempt = attemptSnap.data();
  if (!attempt || attempt.consumedBy !== input.operationId || attempt.finished === true) return;
  if (attempt.providerStarted === true) return;
  const next = { ...attempt };
  delete next.consumedBy;
  tx.set(attemptRef, next);
  tx.set(usedRef, { used: Math.max(0, numberOf(usedSnap.data()?.used) - 1) });
  tx.delete(bindRef);
}
