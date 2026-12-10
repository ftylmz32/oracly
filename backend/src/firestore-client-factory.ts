/**
 * W-09 / WP3 — central Firestore client factory (D-196 / D-197, Security E1–E5).
 *
 * The ONLY production place where a Firestore SDK client is constructed for
 * the server (WP4–WP7 paths are listed exceptions, see the inventory test).
 * Before the SDK constructor runs, every check below must pass; any failure
 * throws `firestore_client:<code>` (fixed code, no value, no cause) and the
 * constructor is never called:
 *
 *  E1 the target must be THE target the WP2 startup gate registered on the
 *     real startup path (one-shot, see firestore-target-startup-gate.ts) and
 *     frozen; a hand-built, copied or proxied object is refused; its
 *     invariants are re-checked here (live: no emulator, live project,
 *     production `(default)` / QA `oracly-play-qa`; local: loopback emulator
 *     host present and an approved emulator project);
 *  -  the caller's project / database must equal the registered (frozen)
 *     config and the target (QA and production never mix);
 *  E2 one target and one client per process: the lock and the client are
 *     module state; there is no exported constructor of another factory, no
 *     setter and no reset. A failed construction is not cached (retried for
 *     the same target only);
 *  E3 project and database are always passed explicitly; right before every
 *     use a LIVE snapshot is read with the gate's reader and checked by the
 *     gate's constructionEnvMatches (emulator host equal to the target, no
 *     universe domain) — TOCTOU at construction time; this module never names
 *     an environment key;
 *  E4 the SDK constructor is the imported `Firestore` class (tests replace the
 *     module with a factory mock; nothing in production can swap it);
 *  E5 errors carry only a fixed code; the SDK's own error is never logged or
 *     attached.
 */
import { Firestore } from '@google-cloud/firestore';
import type { AppConfig } from './config.js';
import {
  APPROVED_EMULATOR_PROJECTS,
  IOS_REVIEW_DATABASE_ID,
  LIVE_PROJECT_ID,
  PLAY_QA_DATABASE_ID,
  PRODUCTION_DATABASE_ID,
  type FirestoreTarget,
} from './firestore-target-policy.js';
import {
  acceptedFirestoreConfig,
  acceptedFirestoreTarget,
  constructionEnvMatches,
  isGateIssuedFirestoreTarget,
  readFirestoreEnvSnapshot,
} from './firestore-target-startup-gate.js';

export const FIRESTORE_CLIENT_FACTORY_ERROR_CODES = Object.freeze([
  'target_missing',
  'target_unverified',
  'target_invariant',
  'config_mismatch',
  'env_changed',
  'construct_failed',
] as const);

export type FirestoreClientFactoryErrorCode = (typeof FIRESTORE_CLIENT_FACTORY_ERROR_CODES)[number];

type ConfigTarget = Pick<AppConfig, 'firebaseProjectId' | 'firestoreDatabaseId'>;

function refuse(code: FirestoreClientFactoryErrorCode): never {
  throw new Error('firestore_client:' + code);
}

const LOCAL_CONTEXTS: readonly string[] = Object.freeze([
  'local_development',
  'unit_test',
  'integration_test',
  'emulator',
  'mutation_test',
]);

function invariantHolds(target: FirestoreTarget): boolean {
  if (typeof target.cacheIdentity !== 'string' || target.cacheIdentity === '') return false;
  if (typeof target.projectId !== 'string' || typeof target.databaseId !== 'string') return false;
  if (target.context === 'production' || target.context === 'qa') {
    if (target.emulatorHost !== null) return false;
    if (target.projectId !== LIVE_PROJECT_ID) return false;
    return target.context === 'production'
      ? target.databaseId === PRODUCTION_DATABASE_ID
      : (target.databaseId === PLAY_QA_DATABASE_ID || target.databaseId === IOS_REVIEW_DATABASE_ID);
  }
  if (LOCAL_CONTEXTS.includes(target.context)) {
    if (typeof target.emulatorHost !== 'string' || target.emulatorHost === '') return false;
    return APPROVED_EMULATOR_PROJECTS.includes(target.projectId);
  }
  return false;
}

/** E2: module state — one client for the one registered target. */
let client: Firestore | null = null;

/**
 * Validated client for `target` (must be the registered startup target) and
 * the caller's configured project / database.
 */
export function firestoreClientFor(target: unknown, config: ConfigTarget): Firestore {
  if (target === null || target === undefined) refuse('target_missing');
  if (!isGateIssuedFirestoreTarget(target) || !Object.isFrozen(target)) refuse('target_unverified');
  const t = target as FirestoreTarget;
  if (!invariantHolds(t)) refuse('target_invariant');
  const frozen = acceptedFirestoreConfig();
  if (
    frozen === null ||
    !Object.isFrozen(frozen) ||
    frozen.firebaseProjectId !== t.projectId ||
    frozen.firestoreDatabaseId !== t.databaseId ||
    config.firebaseProjectId !== t.projectId ||
    config.firestoreDatabaseId !== t.databaseId
  ) {
    refuse('config_mismatch');
  }
  if (!constructionEnvMatches(t, readFirestoreEnvSnapshot(process.env))) refuse('env_changed');
  if (client !== null) return client;
  let built: Firestore;
  try {
    built = new Firestore({ projectId: t.projectId, databaseId: t.databaseId });
  } catch {
    refuse('construct_failed');
  }
  client = built;
  return client;
}

/**
 * The server's durable Firestore client: the target the WP2 gate registered
 * in this process, validated against `config`. Throws (fixed code) when no
 * registration exists (e.g. a unit test or tool that never ran the startup
 * gate) — every caller already turns a throw into its fail-closed store.
 */
export function durableFirestoreFor(config: ConfigTarget): Firestore {
  return firestoreClientFor(acceptedFirestoreTarget(), config);
}
