/**
 * D-208 / D-209 A — which economic ledger a production energy verifier writes
 * into, derived from the REAL, verified Firestore connection of this process.
 *
 * D-209 A: the target is never taken from configuration fields, a caller
 * parameter or a hand-built object. It is derived from the WP2 startup-gate
 * registration that the WP3 central client factory (firestore-client-factory.ts
 * `durableFirestoreFor`) builds the process's ONE Firestore client from:
 *  - the caller must pass THE frozen configuration object the gate registered
 *    (`acceptedFirestoreConfig()`, identity check) — a copy, a spread, a
 *    `loadConfig` result that never went through the startup gate or a plain
 *    `Pick<AppConfig>` is refused;
 *  - the registered target (`acceptedFirestoreTarget()`) must be gate-issued
 *    (`isGateIssuedFirestoreTarget`), frozen and agree with that config;
 *  - QA ledger: context `qa`, live project, the Play QA database, no emulator,
 *    `playQaService === true`;
 *  - production ledger: context `production`, live project, the production
 *    database, no emulator, `playQaService === false`;
 *  - a gate-registered LOCAL emulator target (approved demo project) gets the
 *    production RULES (strictest: Sandbox / test purchases never create
 *    value); it can never be the QA ledger;
 *  - anything else → `EnergyLedgerTargetError('unverified_target')` (fail
 *    closed, fixed message, no value, no cause).
 * The WP2 / WP3 modules are only read (existing exports), never changed.
 *
 * Production ledger: Sandbox / TestFlight App Store transactions and Play
 * test / promo / rewarded purchases never create value.
 * QA ledger: only Sandbox (TestFlight) App Store transactions and Play
 * license-test purchases are accepted, so QA and store-review scenarios run
 * in their own ledger and real money never lands there.
 */
import {
  APPROVED_EMULATOR_PROJECTS,
  IOS_REVIEW_DATABASE_ID,
  LIVE_PROJECT_ID,
  PLAY_QA_DATABASE_ID,
  PRODUCTION_DATABASE_ID,
} from '../../firestore-target-policy.js';
import {
  acceptedFirestoreConfig,
  acceptedFirestoreTarget,
  isGateIssuedFirestoreTarget,
} from '../../firestore-target-startup-gate.js';

export type EnergyLedgerTarget = 'production' | 'qa';

export class EnergyLedgerTargetError extends Error {
  readonly code = 'unverified_target' as const;

  constructor() {
    super('energy_ledger_target:unverified_target');
    this.name = 'EnergyLedgerTargetError';
  }
}

const LOCAL_CONTEXTS: ReadonlySet<string> = new Set([
  'local_development',
  'unit_test',
  'integration_test',
  'emulator',
  'mutation_test',
]);

/**
 * `config` must be the gate-registered frozen configuration object itself
 * (the `loadConfig` result index.ts passed to the startup gate).
 */
export function energyLedgerTarget(config: unknown): EnergyLedgerTarget {
  const registeredConfig = acceptedFirestoreConfig();
  const target = acceptedFirestoreTarget();
  if (registeredConfig === null || target === null) throw new EnergyLedgerTargetError();
  if (config !== registeredConfig || !Object.isFrozen(registeredConfig)) throw new EnergyLedgerTargetError();
  if (!isGateIssuedFirestoreTarget(target) || !Object.isFrozen(target)) throw new EnergyLedgerTargetError();
  if (registeredConfig.firebaseProjectId !== target.projectId
    || registeredConfig.firestoreDatabaseId !== target.databaseId) {
    throw new EnergyLedgerTargetError();
  }
  const live = target.emulatorHost === null && target.projectId === LIVE_PROJECT_ID;
  if (target.context === 'qa') {
    if (live && target.databaseId === PLAY_QA_DATABASE_ID && registeredConfig.playQaService === true && registeredConfig.iosReviewService !== true) {
      return 'qa';
    }
    if (live && target.databaseId === IOS_REVIEW_DATABASE_ID && registeredConfig.iosReviewService === true && registeredConfig.playQaService === false) {
      return 'qa';
    }
    throw new EnergyLedgerTargetError();
  }
  if (target.context === 'production') {
    if (live && target.databaseId === PRODUCTION_DATABASE_ID && registeredConfig.playQaService === false && registeredConfig.iosReviewService !== true) {
      return 'production';
    }
    throw new EnergyLedgerTargetError();
  }
  if (LOCAL_CONTEXTS.has(target.context)
    && typeof target.emulatorHost === 'string' && target.emulatorHost !== ''
    && APPROVED_EMULATOR_PROJECTS.includes(target.projectId)
    && registeredConfig.playQaService === false
    && registeredConfig.iosReviewService !== true) {
    return 'production';
  }
  throw new EnergyLedgerTargetError();
}
