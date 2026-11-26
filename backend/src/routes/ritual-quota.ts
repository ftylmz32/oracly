/**
 * Reads today's free ritual allowance for the signed-in owner only.
 * Read-only. Reward progress is the verified SSV count, never a client watch. It reads the SAME
 * counters admitRitualQuota writes, keyed by the SAME day function, so the
 * number shown is the number the worker enforces. A missing store confirms
 * nothing, so the client never invents a balance.
 *
 * Auth is required. App Check is not: the shipped client calls this with a
 * Bearer token only, and the route exposes nothing but the caller's own counts.
 */
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import { createAuthenticationService } from '../auth/create-auth.js';
import type { FirestoreLike } from '../billing/entitlement-repository.js';
import { ErrorCode, errorEnvelope } from '../errors.js';
import { requireAuth } from '../middleware/auth.js';
import type { ServerClock } from '../reading/clock.js';
import { serverDayKey } from '../reading/gem-wallet-policy.js';
import {
  RITUAL_COUNTERS,
  RITUAL_DAILY_LIMIT,
  countOf,
  docId,
  type RitualKind,
} from '../reading/ritual-daily-quota.js';
import { emptyRitualReward, readRitualReward } from '../reading/ritual-reward-grant.js';

export async function registerRitualQuotaRoute(
  app: FastifyInstance,
  config: AppConfig,
  options: { store?: FirestoreLike; clock: ServerClock },
): Promise<void> {
  const authHook = requireAuth(createAuthenticationService(config));
  app.get('/v1/ritual-quota', { preHandler: [authHook] }, async (request, reply) => {
    const identity = request.identityKey?.trim() ?? '';
    if (!identity) return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
    const day = serverDayKey(options.clock.now());
    if (!options.store) return reply.code(200).send(unconfirmed(day));
    const coffee = await readKind(options.store, identity, day, 'coffee');
    const palm = await readKind(options.store, identity, day, 'palm');
    const coffeeReward = await readRitualReward(options.store, identity, day, 'coffee');
    const palmReward = await readRitualReward(options.store, identity, day, 'palm');
    return reply.code(200).send({
      confirmed: true,
      day,
      renews: 'UTC',
      rewardAds: config.freeReadingRewardAds,
      rewardCompleted: 0,
      coffee,
      palm,
      rewards: { coffee: coffeeReward, palm: palmReward },
    });
  });
}

function unconfirmed(day: string) {
  return {
    confirmed: false,
    day,
    renews: 'UTC',
    rewardAds: 0,
    rewardCompleted: 0,
    coffee: null,
    palm: null,
    rewards: {
      coffee: emptyRitualReward(false),
      palm: emptyRitualReward(false),
    },
  };
}

async function readKind(store: FirestoreLike, identity: string, day: string, kind: RitualKind) {
  const snap = await store.collection(RITUAL_COUNTERS).doc(docId(`${identity}\0${day}\0${kind}`)).get();
  const limit = RITUAL_DAILY_LIMIT[kind];
  const used = countOf(snap.data());
  return { limit, used, remaining: Math.max(0, limit - used) };
}
