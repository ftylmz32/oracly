import type { AppConfig } from '../src/config.js';
import { buildServer, type ReviewAccessRouteRegistrar } from '../src/server.js';
import type { OpenAiFetch } from '../src/types.js';
import { MemorySharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { FirestoreResponseReplayRepository } from '../src/middleware/response-replay-repository.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import {
  AI_CONSENT_TEXT_VERSION,
  type AiConsentRecord,
  type AiConsentRecords,
} from '../src/privacy/ai-consent-record.js';

// D-222 B2: testApp and the helpers it needs moved verbatim from ./helpers.js (re-exported there).

/**
 * D-222 B2 — TEST ONLY. An explicit, verified synthetic review route registrar that
 * registers NO route at all. testApp passes it so buildServer's mandatory
 * `registerReviewAccess` is satisfied without loading the reviewer-access module.
 * Never imported by src. Not production evidence.
 */
export const testOnlyNoReviewAccessRoutes: ReviewAccessRouteRegistrar = async () => {};

/**
 * G10F-2 — controlled Premium ack sweep scheduler for tests. It never fires on
 * its own: no real Node interval is created, ticks run only through `fire()`.
 * Every setInterval / clearInterval call is recorded.
 */
export type FakePremiumAckTimer = {
  scheduler: import('../src/routes/billing.js').PremiumAckTimerScheduler;
  created: Array<{ handle: { id: number }; ms: number }>;
  cleared: unknown[];
  live: Map<number, () => void>;
  fire: () => void;
};

export function createFakePremiumAckTimer(): FakePremiumAckTimer {
  const live = new Map<number, () => void>();
  const created: FakePremiumAckTimer['created'] = [];
  const cleared: unknown[] = [];
  let next = 1;
  return {
    created,
    cleared,
    live,
    scheduler: {
      setInterval(tick, ms) {
        const handle = { id: next++ };
        live.set(handle.id, tick);
        created.push({ handle, ms });
        return handle;
      },
      clearInterval(handle) {
        cleared.push(handle);
        live.delete((handle as { id: number }).id);
      },
    },
    fire() {
      for (const tick of [...live.values()]) tick();
    },
  };
}

/**
 * G10F-CONSENT-HARDENING — test fixture: a non-memory consent store in which
 * every owner holds a current, allowed server record. A locked (production /
 * staging) buildServer refuses to start without a durable-shaped store, so
 * testApp supplies this one for locked configs unless the caller passes its
 * own `aiConsentRecords`. It only stands in for "the user already consented";
 * consent behaviour itself is tested with explicit stores in the consent
 * test files. Never imported by src. Not production evidence.
 */
export class GrantedAiConsentRecords implements AiConsentRecords {
  reads = 0;
  async get(ownerUid: string): Promise<AiConsentRecord | null> {
    this.reads += 1;
    return { ownerUid, allowed: true, textVersion: AI_CONSENT_TEXT_VERSION, updatedAtMs: 1 };
  }
  async save(): Promise<void> {}
}

const testAppAckTimers = new WeakMap<object, FakePremiumAckTimer>();

/** The fake ack scheduler testApp injected into `app` (undefined if a caller passed its own). */
export function testAppPremiumAckTimer(app: object): FakePremiumAckTimer | undefined {
  return testAppAckTimers.get(app);
}

export async function testApp(
  config: AppConfig,
  fetchImpl: OpenAiFetch = defaultFetch,
  options: {
    appCheck?: import('../src/auth/app-check.js').AppCheckVerifier;
    billing?: import('../src/billing/types.js').BillingProviders;
    entitlementRepository?: import('../src/billing/entitlement-repository.js').EntitlementBindingRepository;
    readingOperationRepository?: import('../src/reading/operation-repository.js').ReadingOperationRepository;
    readingClock?: import('../src/reading/clock.js').ServerClock;
    readingWaitPolicy?: import('../src/reading/wait-policy.js').WaitPolicy;
    gemLedger?: import('../src/reading/gem-ledger.js').GemLedger;
    gemStore?: import('../src/billing/entitlement-repository.js').FirestoreLike;
    readingCommerceVerifier?: import('../src/reading/reading-commerce-verify.js').ConsumableVerifier;
    readingFlow?: import('../src/reading/reading-flow.js').ReadingFlow;
    readingOperationInputRepository?: import('../src/reading/operation-input-repository.js').ReadingOperationInputRepository;
    rewardedAds?: import('../src/server.js').BuildOptions['rewardedAds'];
    readingStagedImageRepository?: import('../src/reading/operation-staged-image-repository.js').ReadingStagedImageRepository;
    readingTaskScheduler?: import('../src/reading/reading-task-scheduler.js').ReadingTaskScheduler;
    sharedWindowStore?: import('../src/rate-limit/shared-window-store.js').SharedWindowStore;
    accountDeletionRepository?: import('../src/account/account-deletion.js').AccountDeletionRepository;
    responseReplayRepository?: import('../src/middleware/response-replay-repository.js').ResponseReplayRepository;
    contentReportRepository?: import('../src/content-reports/content-report-repository.js').ContentReportRepository;
    soulmateEntitlement?: import('../src/reading/soulmate-entitlement-guard.js').SoulmateEntitlementGuard;
    freeTextQuotaStore?: import('../src/billing/entitlement-repository.js').FirestoreLike;
    ritualQuotaStore?: import('../src/billing/entitlement-repository.js').FirestoreLike;
    ritualRewardVerifier?: import('../src/ads/admob-ssv.js').AdMobSsvVerifier;
    lunaAccessStore?: import('../src/billing/entitlement-repository.js').FirestoreLike;
    speechGrantStore?: import('../src/billing/entitlement-repository.js').FirestoreLike;
    speechObjectStore?: import('../src/reading/staged-object-store.js').ReadingStagedObjectStore;
    fortuneLedger?: import('../src/reading/reading-credit-ledger.js').FirestoreReadingCreditLedger | null;
    deepTarotPasses?: import('../src/reading/deep-tarot-passes.js').DeepTarotPassLedger;
    premiumAckTimer?: import('../src/routes/billing.js').PremiumAckTimerScheduler;
    aiConsentRecords?: AiConsentRecords;
  } = {},
) {
  const defaultAckTimer = options.premiumAckTimer ? undefined : createFakePremiumAckTimer();
  const locked = config.appEnv === 'production' || config.appEnv === 'staging';
  const app = await buildServer({
    aiConsentRecords: options.aiConsentRecords ?? (locked ? new GrantedAiConsentRecords() : undefined),
    config,
    fetchImpl,
    logger: false,
    appCheck: options.appCheck,
    billing: options.billing,
    entitlementRepository: options.entitlementRepository,
    readingOperationRepository: options.readingOperationRepository,
    readingClock: options.readingClock,
    readingWaitPolicy: options.readingWaitPolicy,
    gemLedger: options.gemLedger,
    gemStore: options.gemStore,
    readingCommerceVerifier: options.readingCommerceVerifier,
    readingFlow: options.readingFlow,
    readingOperationInputRepository: options.readingOperationInputRepository,
    rewardedAds: options.rewardedAds,
    readingStagedImageRepository: options.readingStagedImageRepository,
    readingTaskScheduler: options.readingTaskScheduler,
    sharedWindowStore: options.sharedWindowStore ?? new MemorySharedWindowStore(),
    accountDeletionRepository: options.accountDeletionRepository,
    responseReplayRepository: options.responseReplayRepository ?? new FirestoreResponseReplayRepository(new MemoryDocumentStore()),
    contentReportRepository: options.contentReportRepository,
    soulmateEntitlement: options.soulmateEntitlement,
    freeTextQuotaStore: options.freeTextQuotaStore,
    ritualQuotaStore: options.ritualQuotaStore,
    ritualRewardVerifier: options.ritualRewardVerifier,
    lunaAccessStore: options.lunaAccessStore,
    speechGrantStore: options.speechGrantStore,
    speechObjectStore: options.speechObjectStore,
    fortuneLedger: options.fortuneLedger,
    // D-222 B2: no reviewer-access route in testApp (explicit test-only registrar).
    registerReviewAccess: testOnlyNoReviewAccessRoutes,
    deepTarotPasses: options.deepTarotPasses,
    premiumAckTimer: options.premiumAckTimer ?? defaultAckTimer!.scheduler,
  });
  if (defaultAckTimer) testAppAckTimers.set(app, defaultAckTimer);
  return app;
}

export const defaultFetch: OpenAiFetch = async () =>
  jsonResponse({
    choices: [
      {
        message: {
          content: 'Sakin bir nefes al ve bugunu yumusak tut.',
        },
      },
    ],
  });

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
