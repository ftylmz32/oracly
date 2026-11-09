/**
 * Release gate for the paid coffee and palm cutover.
 * A client header, an account date, and a mobile feature flag are not
 * payment authorization. The stock observation cannot prove a store
 * release, so the current process stays blocked.
 */
import type { AppConfig } from '../config.js';
import { loadFortunePackCatalog } from '../billing/fortune-pack-catalog.js';

export type FortuneTransitionProof =
  | { kind: 'none' }
  | { kind: 'client_header' }
  | { kind: 'old_binary_unreachable' };

export type FortunePathGate = 'unproven' | 'open' | 'credit_required';

/** Observed credit gate for every coffee and palm provider entry. */
export type FortuneProviderPathProof = {
  aiComplete: FortunePathGate;
  readingOperations: FortunePathGate;
  worker: FortunePathGate;
  paidRoute: FortunePathGate;
};

export type FortuneOldClientUi = 'unproven' | 'not_shown' | 'shown';

/** Facts this process cannot read from env. Unset means unproven. */
export type FortuneReleaseObservation = {
  sourceCommit: string | null;
  workingTreeClean: boolean;
  paidGateInCommit: boolean;
  newClientPublished: boolean;
  transition: FortuneTransitionProof;
  purchaseVerificationObserved: boolean;
  firebaseAuthLookupVerified: boolean;
  isolatedTestPlanReady: boolean;
  rollbackPlanReady: boolean;
  providerPaths: FortuneProviderPathProof;
  oldClientUpdateUi: FortuneOldClientUi;
};

export type FortuneOldClientEffect =
  | 'unreachable'
  | 'update_screen'
  | 'locked_without_explanation';

export type FortuneReleaseVerdict = {
  verdict: 'PASS' | 'BLOCKED';
  missing: string[];
  oldClientEffect: FortuneOldClientEffect;
  poDecision: 'installed_client_loses_fortune_until_update' | null;
};

export type FortuneTransitionAssessment = {
  phaseA: {
    id: 'current';
    feasible: boolean;
    freeApi: 'open' | 'would_lock_installed_client';
    paidSales: 'closed' | 'listed';
    installedClient: 'kept' | 'locked';
  };
  phaseB: {
    id: 'client_distribution';
    ready: boolean;
    bypassRemains: true;
    missing: string[];
  };
  phaseC: FortuneReleaseVerdict;
};

const OPEN_PATHS: FortuneProviderPathProof = {
  aiComplete: 'unproven',
  readingOperations: 'unproven',
  worker: 'unproven',
  paidRoute: 'unproven',
};

export function currentFortuneReleaseObservation(): FortuneReleaseObservation {
  return {
    sourceCommit: null,
    workingTreeClean: false,
    paidGateInCommit: false,
    newClientPublished: false,
    transition: { kind: 'none' },
    purchaseVerificationObserved: false,
    firebaseAuthLookupVerified: false,
    isolatedTestPlanReady: false,
    rollbackPlanReady: false,
    providerPaths: { ...OPEN_PATHS },
    oldClientUpdateUi: 'unproven',
  };
}

export function assessFortuneTransition(
  config: AppConfig,
  observation: FortuneReleaseObservation = currentFortuneReleaseObservation(),
): FortuneTransitionAssessment {
  const paidFlag = config.paidReadingCreditsRequired;
  const listed = config.fortunePacksListed;
  return {
    phaseA: {
      id: 'current',
      feasible: !paidFlag && !listed,
      freeApi: paidFlag ? 'would_lock_installed_client' : 'open',
      paidSales: listed ? 'listed' : 'closed',
      installedClient: paidFlag ? 'locked' : 'kept',
    },
    phaseB: assessClientDistribution(config, observation),
    phaseC: assessFortuneRelease(config, observation),
  };
}

export function assessFortuneRelease(
  config: AppConfig,
  observation: FortuneReleaseObservation = currentFortuneReleaseObservation(),
): FortuneReleaseVerdict {
  const missing: string[] = [];
  const oldClientEffect = clientEffect(observation);
  if (!/^[0-9a-f]{40}$/.test(observation.sourceCommit ?? '')) missing.push('source_commit');
  if (!observation.workingTreeClean) missing.push('working_tree');
  if (!observation.paidGateInCommit) missing.push('paid_gate_commit');
  if (!observation.newClientPublished) missing.push('new_client_published');
  if (observation.transition.kind === 'client_header') missing.push('client_header_not_proof');
  if (oldClientEffect === 'locked_without_explanation') missing.push('old_client_update_ui');
  if (!sixProductIds(config)) missing.push('store_product_ids');
  else if (!catalogReady(config)) missing.push('catalog');
  if (!purchaseConfigPresent(config) || !observation.purchaseVerificationObserved) {
    missing.push('purchase_verification');
  }
  if (!budgetReady(config)) missing.push('budget');
  if (!observation.firebaseAuthLookupVerified) missing.push('firebase_auth_lookup');
  if (!observation.isolatedTestPlanReady) missing.push('isolated_test_plan');
  if (!observation.rollbackPlanReady) missing.push('rollback_plan');
  for (const [path, gate] of pathEntries(observation.providerPaths)) {
    if (gate !== 'credit_required') missing.push(`${path}_credit_gate`);
  }
  return {
    verdict: missing.length === 0 ? 'PASS' : 'BLOCKED',
    missing,
    oldClientEffect,
    poDecision: oldClientEffect === 'locked_without_explanation'
      ? 'installed_client_loses_fortune_until_update'
      : null,
  };
}

function assessClientDistribution(
  config: AppConfig,
  observation: FortuneReleaseObservation,
): FortuneTransitionAssessment['phaseB'] {
  const missing: string[] = [];
  if (!/^[0-9a-f]{40}$/.test(observation.sourceCommit ?? '')) missing.push('source_commit');
  if (!observation.workingTreeClean) missing.push('working_tree');
  if (!observation.paidGateInCommit) missing.push('paid_client_commit');
  if (!observation.newClientPublished) missing.push('new_client_published');
  if (config.paidReadingCreditsRequired) missing.push('paid_flag_must_stay_off');
  if (config.fortunePacksListed) missing.push('store_products_must_stay_off');
  return { id: 'client_distribution', ready: missing.length === 0, bypassRemains: true, missing };
}

function clientEffect(observation: FortuneReleaseObservation): FortuneOldClientEffect {
  if (observation.transition.kind === 'old_binary_unreachable') return 'unreachable';
  if (observation.oldClientUpdateUi === 'shown') return 'update_screen';
  return 'locked_without_explanation';
}

function pathEntries(paths: FortuneProviderPathProof): Array<[string, FortunePathGate]> {
  return [
    ['ai_complete', paths.aiComplete],
    ['reading_operations', paths.readingOperations],
    ['worker', paths.worker],
    ['paid_route', paths.paidRoute],
  ];
}

function sixProductIds(config: AppConfig): boolean {
  const ids = config.fortunePackIds;
  return [
    ids.singleAndroid,
    ids.singleIos,
    ids.tripleAndroid,
    ids.tripleIos,
    ids.tenAndroid,
    ids.tenIos,
  ].every((id) => typeof id === 'string' && id.trim().length > 0);
}

function catalogReady(config: AppConfig): boolean {
  const catalog = loadFortunePackCatalog(config.fortunePackIds, {
    listed: config.fortunePacksListed,
  });
  return catalog.activatable && catalog.reason === 'ready';
}

function budgetReady(config: AppConfig): boolean {
  const daily = config.paidFortuneDailyBudgetUsdMicros;
  const reserve = config.paidFortuneCallReserveUsdMicros;
  return daily != null && reserve != null && reserve <= daily;
}

function purchaseConfigPresent(config: AppConfig): boolean {
  const play = config.googlePlayUseAdc || config.googlePlayCredentials != null;
  const apple = Boolean(
    config.appleBundleId &&
    config.appleIssuerId &&
    config.appleKeyId &&
    config.applePrivateKey &&
    config.appleRootCertificates.length > 0,
  );
  const notices = Boolean(config.playRtdnAudience && config.playRtdnPushServiceAccount);
  return play && apple && notices;
}
