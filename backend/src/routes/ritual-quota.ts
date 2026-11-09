/**
 * Reads today's ritual allowance. Does not create a second ledger.
 * A missing store confirms nothing, so the client cannot invent a balance.
 */
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import { createAuthenticationService } from '../auth/create-auth.js';
import type { FirestoreLike } from '../billing/entitlement-repository.js';
import { ErrorCode, errorEnvelope } from '../errors.js';
import { requireAuth } from '../middleware/auth.js';
import type { ServerClock } from '../reading/clock.js';
import {
  RITUAL_COUNTERS,
  RITUAL_DAILY_LIMIT,
  countOf,
  docId,
  type RitualKind,
} from '../reading/ritual-daily-quota.js';
import { turkeyDayKey } from '../reading/ritual-day.js';
import { recordRitualReward, ritualRewardCount } from '../reading/ritual-reward-ads.js';

export async function registerRitualQuotaRoute(
  app: FastifyInstance,
  config: AppConfig,
  options: { store?: FirestoreLike; clock: ServerClock },
): Promise<void> {
  // Always authenticate — same pattern as AI routes. Dev bypass still
  // stamps an identity; skipping the hook left every local balance unconfirmed.
  const authHook = requireAuth(createAuthenticationService(config));
  app.get('/v1/ritual-quota', { preHandler: [authHook] }, async (request, reply) => {
    const identity = request.identityKey?.trim() ?? '';
    const day = turkeyDayKey(options.clock.now());
    if (!identity) return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
    if (!options.store) {
      return reply.code(200).send(unconfirmed(day, config.freeReadingRewardAds));
    }
    const coffee = await readKind(options.store, identity, day, 'coffee');
    const palm = await readKind(options.store, identity, day, 'palm');
    const rewardCompleted = await ritualRewardCount(options.store, identity, day);
    return reply.code(200).send({
      confirmed: true,
      day,
      renews: 'Europe/Istanbul',
      rewardAds: config.freeReadingRewardAds,
      rewardCompleted,
      coffee,
      palm,
    });
  });

  // Local/dev completion only. Production ads still require AdMob SSV wiring.
  app.post(
    '/v1/ritual-quota/rewarded/complete',
    { preHandler: [authHook] },
    async (request, reply) => {
      const identity = request.identityKey?.trim() ?? '';
      if (!identity) return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
      if (!options.store) {
        return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
      }
      if (config.appEnv === 'production' || config.appEnv === 'staging') {
        return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
      }
      const body = request.body as { correlationId?: unknown } | null;
      const correlationId =
        typeof body?.correlationId === 'string' ? body.correlationId.trim() : '';
      if (correlationId.length < 8) {
        return reply.code(400).send(errorEnvelope(ErrorCode.invalidRequest));
      }
      const recorded = await recordRitualReward({
        store: options.store,
        identity,
        now: options.clock.now(),
        correlationId,
      });
      return reply.code(200).send({
        ok: true,
        day: recorded.day,
        rewardCompleted: recorded.count,
        rewardAds: config.freeReadingRewardAds,
        created: recorded.created,
      });
    },
  );
}

function unconfirmed(day: string, rewardAds: number) {
  return {
    confirmed: false,
    day,
    renews: 'Europe/Istanbul',
    rewardAds,
    rewardCompleted: 0,
    coffee: null,
    palm: null,
  };
}

async function readKind(store: FirestoreLike, identity: string, day: string, kind: RitualKind) {
  const snap = await store.collection(RITUAL_COUNTERS).doc(docId(`${identity}\0${day}\0${kind}`)).get();
  const limit = RITUAL_DAILY_LIMIT[kind];
  const used = countOf(snap.data());
  return { limit, used, remaining: Math.max(0, limit - used) };
}
