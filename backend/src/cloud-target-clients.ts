/**
 * W-09 / WP4 + WP5 (D-198) — target policy for the server's Cloud Storage
 * client and for Firebase Auth user deletion. Same model as the WP3 Firestore
 * factory (firestore-client-factory.ts): nothing is constructed and no
 * destructive capability is handed out unless the WP2 startup gate REGISTERED
 * a target in this process (firestore-target-startup-gate.ts).
 *
 * Cloud Storage (WP5):
 *  - only for a registered LIVE target (production or Play QA); a local /
 *    emulator target has no approved bucket → refused (no default bucket,
 *    no ADC-project fallback: the project is always the target's project);
 *  - the bucket is the configured staging bucket of the frozen startup
 *    config; the caller's bucket must equal it;
 *  - Play QA may use ONLY the Play QA staging bucket; production may NEVER
 *    use it (existing constant, reading-billing-qa.ts) — QA can therefore not
 *    reach a production object and production not a QA object;
 *  - construction-time environment: the gate's live re-read must still match
 *    (no emulator host for a live target, no universe domain) and no storage
 *    emulator host is set;
 *  - one client per process (module state), no reset, no setter.
 *
 * Firebase Auth deletion (WP4, PO D-147): deleting a real Firebase Auth user
 * is allowed ONLY for a registered production target. Play QA shares the
 * Firebase project with production, so QA is refused outright — there is no
 * test-UID exception. Local / emulator targets are refused (no live Identity
 * Toolkit from a local process).
 *
 * Errors carry only `cloud_target:<code>`.
 */
import { Storage } from '@google-cloud/storage';
import type { AppConfig } from './config.js';
import type { FirestoreTarget } from './firestore-target-policy.js';
import { PLAY_QA_STAGING_BUCKET } from './reading/reading-billing-qa.js';
import {
  acceptedFirestoreConfig,
  acceptedFirestoreTarget,
  constructionEnvMatches,
  isGateIssuedFirestoreTarget,
  readFirestoreEnvSnapshot,
} from './firestore-target-startup-gate.js';

export const CLOUD_TARGET_ERROR_CODES = Object.freeze([
  'target_missing',
  'target_not_live',
  'config_mismatch',
  'bucket_missing',
  'bucket_mismatch',
  'env_changed',
  'construct_failed',
  'auth_delete_forbidden',
] as const);

export type CloudTargetErrorCode = (typeof CLOUD_TARGET_ERROR_CODES)[number];

type TargetConfig = Pick<AppConfig, 'firebaseProjectId' | 'firestoreDatabaseId' | 'playQaService'>;

function refuse(code: CloudTargetErrorCode): never {
  throw new Error('cloud_target:' + code);
}

/** The registered live target, checked against the caller's and the frozen config. */
function registeredLiveTarget(config: TargetConfig): FirestoreTarget {
  const target = acceptedFirestoreTarget();
  const frozen = acceptedFirestoreConfig();
  if (target === null || frozen === null || !isGateIssuedFirestoreTarget(target) || !Object.isFrozen(target) || !Object.isFrozen(frozen)) {
    refuse('target_missing');
  }
  if (target.context !== 'production' && target.context !== 'qa') refuse('target_not_live');
  if (
    config.firebaseProjectId !== target.projectId ||
    config.firestoreDatabaseId !== target.databaseId ||
    config.playQaService !== (target.context === 'qa') ||
    frozen.firebaseProjectId !== target.projectId ||
    frozen.playQaService !== (target.context === 'qa')
  ) {
    refuse('config_mismatch');
  }
  if (!constructionEnvMatches(target, readFirestoreEnvSnapshot(process.env))) refuse('env_changed');
  return target;
}

/** WP5: one Storage client per process, for the registered target's project. */
let storageClient: Storage | null = null;

export function stagingStorageFor(
  config: TargetConfig & Pick<AppConfig, 'readingStagingBucket'>,
): { storage: Storage; bucket: string } {
  const target = registeredLiveTarget(config);
  const frozenBucket = (acceptedFirestoreConfig() as Partial<AppConfig> | null)?.readingStagingBucket ?? null;
  const bucket = config.readingStagingBucket;
  if (!bucket || !frozenBucket) refuse('bucket_missing');
  if (bucket !== frozenBucket) refuse('config_mismatch');
  const qa = target.context === 'qa';
  if (qa ? bucket !== PLAY_QA_STAGING_BUCKET : bucket === PLAY_QA_STAGING_BUCKET) refuse('bucket_mismatch');
  if (process.env.STORAGE_EMULATOR_HOST !== undefined) refuse('env_changed');
  if (storageClient === null) {
    try {
      storageClient = new Storage({ projectId: target.projectId });
    } catch {
      refuse('construct_failed');
    }
  }
  return { storage: storageClient, bucket };
}

/**
 * WP4: the Firebase project whose Auth users may be deleted — only a
 * registered PRODUCTION target. Play QA (shared Firebase project) and local
 * targets are refused (PO D-147: no test-UID exception).
 */
export function firebaseAuthDeletionProjectFor(config: TargetConfig): string {
  const target = registeredLiveTarget(config);
  if (target.context !== 'production') refuse('auth_delete_forbidden');
  return target.projectId;
}
