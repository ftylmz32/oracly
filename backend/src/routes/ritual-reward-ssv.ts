/**
 * AdMob calls the SSV route. The attempt route is the signed-in user.
 * Neither route trusts a client "I finished the ad" message.
 */
import type { FastifyInstance } from 'fastify';
import type { AppCheckVerifier } from '../auth/app-check.js';
import { createAppCheckVerifier } from '../auth/app-check.js';
import { createAuthenticationService } from '../auth/create-auth.js';
import {
  ADMOB_SSV_PROBE,
  GoogleAdMobSsvVerifier,
  isAdMobSsvKeysUnavailable,
  parseAdMobSsv,
  type AdMobSsvVerifier,
} from '../ads/admob-ssv.js';
import { newRitualAttemptId, RitualRewardClaims, type RitualRewardKind } from '../ads/ritual-reward-claim.js';
import { ritualRewardUnitAllowed } from '../ads/ritual-reward-units.js';
import type { FirestoreLike } from '../billing/entitlement-repository.js';
import type { AppConfig } from '../config.js';
import { ErrorCode, errorEnvelope } from '../errors.js';
import { requireAppCheck } from '../middleware/app-check.js';
import { requireAuth } from '../middleware/auth.js';
import type { ServerClock } from '../reading/clock.js';
import { toEpochMs } from '../reading/clock.js';
import { serverDayKey } from '../reading/gem-wallet-policy.js';
import { beginRitualAttempt, creditRitualReward } from '../reading/ritual-reward-grant.js';

export async function registerRitualRewardRoutes(
  app: FastifyInstance,
  config: AppConfig,
  options: { store?: FirestoreLike; clock: ServerClock; appCheck?: AppCheckVerifier; verifier?: AdMobSsvVerifier },
): Promise<void> {
  const auth = requireAuth(createAuthenticationService(config));
  const appCheck = requireAppCheck(options.appCheck ?? createAppCheckVerifier(config));
  const claims = new RitualRewardClaims(config.rewardedAdClaimSecret ?? '');
  const verifier = options.verifier ?? new GoogleAdMobSsvVerifier();
  app.post('/v1/ritual-quota/rewarded/attempt', { preHandler: [auth, appCheck] }, async (request, reply) => {
    const identity = request.identityKey?.trim() ?? '';
    const kind = kindOf((request.body as { kind?: unknown } | null)?.kind);
    if (!identity) return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
    if (!kind) return reply.code(400).send(errorEnvelope(ErrorCode.invalidRequest));
    if (!options.store || !claims.configured) return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
    const nowMs = toEpochMs(options.clock.now());
    const begun = await beginRitualAttempt({
      store: options.store,
      identity,
      day: serverDayKey(options.clock.now()),
      kind,
      attemptId: newRitualAttemptId(),
    });
    const custom = begun.created || (!begun.grantReady && !begun.reason && begun.completed < 6)
      ? claims.issue({ owner: identity, kind, attempt: begun.attemptId }, nowMs)
      : null;
    return reply.code(200).send({
      confirmed: true,
      kind,
      attemptId: begun.attemptId,
      completed: begun.completed,
      total: 6,
      grantReady: begun.grantReady,
      reason: begun.reason ?? null,
      customData: custom?.customData ?? null,
      expiresAtMs: custom?.expiresAtMs ?? null,
    });
  });
  app.get('/v1/ritual-quota/rewarded/ssv', async (request, reply) => {
    if (!options.store || !claims.configured) return reply.code(503).send('unavailable');
    const parsed = parseAdMobSsv(request.raw.url ?? '');
    if (!parsed) return reply.code(400).send('invalid');
    let signed: boolean;
    try {
      signed = await verifier.verify(parsed);
    } catch (error) {
      // Key outage must not look like a bad signature — AdMob stops retrying on 400.
      if (isAdMobSsvKeysUnavailable(error)) return reply.code(503).send('unavailable');
      throw error;
    }
    if (!signed) return reply.code(400).send('invalid');
    if (parsed.customData === ADMOB_SSV_PROBE) return reply.code(200).send('ok');
    if (!ritualRewardUnitAllowed(parsed.adUnit ?? null, config.ritualRewardUnitIds)) return reply.code(400).send('invalid');
    const claim = claims.verify(parsed.customData, toEpochMs(options.clock.now()));
    if (!claim) return reply.code(400).send('invalid');
    const credited = await creditRitualReward({
      store: options.store,
      transactionId: parsed.transactionId,
      owner: claim.owner,
      kind: claim.kind,
      attemptId: claim.attempt,
      nowMs: toEpochMs(options.clock.now()),
    });
    return credited.ok ? reply.code(200).send('ok') : reply.code(400).send('invalid');
  });
}

function kindOf(value: unknown): RitualRewardKind | null {
  return value === 'coffee' || value === 'palm' ? value : null;
}
