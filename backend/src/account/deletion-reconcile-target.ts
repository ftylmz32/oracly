/**
 * IOS-REL-04D FINAL — pure target-kind decision of the deletion-reconcile CLI
 * (moved VERBATIM out of account/deletion-reconcile-cli.ts `verifiedKind`, after
 * its universe-domain refusal, which stays in the CLI on the registered WP2
 * gate contract). No SDK, no I/O, no process state: the caller passes the
 * explicit project / database / bucket and its own env object; the result is
 * the target kind or one of the existing `deletion_reconcile_*` refusals in the
 * same order. The CLI keeps argv / env parsing, the D-200 production apply
 * lock, the apply authority and every client construction.
 */
import {
  APPROVED_EMULATOR_PROJECTS,
  IOS_REVIEW_DATABASE_ID,
  IOS_REVIEW_SERVICE,
  LIVE_PROJECT_ID,
  PLAY_QA_DATABASE_ID,
  PLAY_QA_SERVICE,
  PRODUCTION_DATABASE_ID,
  resolveFirestoreTarget,
} from '../firestore-target-policy.js';
import { IOS_REVIEW_STAGING_BUCKET, PLAY_QA_STAGING_BUCKET } from '../reading/reading-billing-qa.js';

export type ReconcileTargetKind = 'production' | 'qa' | 'emulator';

/** Loopback `host:port` only (same three spellings as the WP1 policy). */
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\]):[1-9][0-9]{0,4}$/;

/**
 * Live / emulator pairing rules of WP6-a (D-199) and IOS-REL-04C B1; see the
 * resolveReconcileTarget comment in deletion-reconcile-cli.ts. Must only be
 * called after the CLI's universe-domain refusal.
 */
export function verifiedTargetKind(
  project: string,
  database: string,
  bucket: string,
  apply: boolean,
  env: NodeJS.ProcessEnv,
): ReconcileTargetKind {
  if (project === LIVE_PROJECT_ID) {
    if (env.FIRESTORE_EMULATOR_HOST !== undefined || env.STORAGE_EMULATOR_HOST !== undefined) {
      throw new Error('deletion_reconcile_emulator_host_with_live_project');
    }
    const service = (env.K_SERVICE ?? '').trim();
    const qaProcess = service === PLAY_QA_SERVICE || env.ORACLY_READING_BILLING_QA === 'true';
    // IOS-REL-04C B1 — the iOS review service is an isolated sandbox like Play QA.
    const reviewProcess = service === IOS_REVIEW_SERVICE;
    if (database === PLAY_QA_DATABASE_ID) {
      if (reviewProcess) throw new Error('deletion_reconcile_sandbox_cross_refused');
      if (bucket !== PLAY_QA_STAGING_BUCKET) throw new Error('deletion_reconcile_bucket_not_paired');
      return 'qa';
    }
    if (database === IOS_REVIEW_DATABASE_ID) {
      if (service === PLAY_QA_SERVICE) throw new Error('deletion_reconcile_sandbox_cross_refused');
      if (bucket !== IOS_REVIEW_STAGING_BUCKET) throw new Error('deletion_reconcile_bucket_not_paired');
      return 'qa';
    }
    if (database === PRODUCTION_DATABASE_ID) {
      if (qaProcess || reviewProcess) throw new Error('deletion_reconcile_qa_to_production_refused');
      if (bucket === PLAY_QA_STAGING_BUCKET || bucket === IOS_REVIEW_STAGING_BUCKET) {
        throw new Error('deletion_reconcile_bucket_not_paired');
      }
      return 'production';
    }
    throw new Error('deletion_reconcile_database_unapproved');
  }
  if (APPROVED_EMULATOR_PROJECTS.includes(project)) {
    const decision = resolveFirestoreTarget({
      context: 'emulator',
      appEnv: env.APP_ENV ?? null,
      nodeEnv: env.NODE_ENV ?? null,
      cloudRunService: env.K_SERVICE ?? null,
      cloudRunJob: env.CLOUD_RUN_JOB ?? null,
      projectId: project,
      databaseId: database,
      emulatorHost: env.FIRESTORE_EMULATOR_HOST ?? null,
    });
    if (!decision.ok) throw new Error(`deletion_reconcile_target_${decision.code}`);
    if (apply && !LOOPBACK_HOST.test(env.STORAGE_EMULATOR_HOST ?? '')) {
      throw new Error('deletion_reconcile_storage_emulator_required');
    }
    return 'emulator';
  }
  throw new Error('deletion_reconcile_project_unapproved');
}
