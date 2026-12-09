/**
 * Aşama 4K/4L — deletion reconciliation CLI (compiled into the image so it
 * can run as a job under an environment-scoped service account).
 *
 * Target safety (4L): QA and production Firestore live in the SAME project,
 * so the project alone proves nothing. Every run — dry run included — needs
 * the database, bucket and project given EXPLICITLY in the environment AND
 * repeated as flags; nothing falls back to `(default)`. The Firestore and
 * Storage clients are built from that verified target only.
 *
 *   FIREBASE_PROJECT_ID=<p> FIRESTORE_DATABASE_ID=<db> READING_STAGING_BUCKET=<b> \
 *     node dist/account/deletion-reconcile-cli.js --project=<p> --database=<db> --bucket=<b>
 *   ... --apply --confirm-database=<db> --confirm-bucket=<b>
 *         (+ ORACLY_DELETION_RECONCILE_APPROVED=yes, --max-identities=N)
 *   WP6-a (D-199): the target pair is verified before any client (see
 *   resolveReconcileTarget); dry run is the default.
 *
 * Output: counts only — never an identity, document id or content.
 */
import { COMMERCE_DELETE_BY_OWNER } from './owner-commerce-sweep.js';
import { pathToFileURL } from 'node:url';
import { Firestore } from '@google-cloud/firestore';
import { Storage } from '@google-cloud/storage';
import {
  DELETE_COLLECTIONS,
  FirestoreAccountDeletionRepository,
  IDENTITY_COLLECTIONS,
  SPEECH_COLLECTIONS,
} from './account-deletion.js';
import { ACCOUNT_DELETION_RECEIPTS } from './deletion-barrier.js';
// D-221 Z2 — composition root of this CLI: the real review identity doc id is bound at the entry only.
import { reviewDocId } from '../review/review-access-repository.js';
import { bindReviewIdentityDocId } from './review-identity-port.js';
import {
  APPROVED_EMULATOR_PROJECTS,
  LIVE_PROJECT_ID,
  PLAY_QA_DATABASE_ID,
  PLAY_QA_SERVICE,
  PRODUCTION_DATABASE_ID,
  resolveFirestoreTarget,
  type FirestoreTarget,
} from '../firestore-target-policy.js';
import { constructionEnvMatches, readFirestoreEnvSnapshot } from '../firestore-target-startup-gate.js';
import { PLAY_QA_STAGING_BUCKET } from '../reading/reading-billing-qa.js';
import {
  applyDeletionReconcile,
  planDeletionReconcile,
  type OwnedRecord,
  type ReceiptState,
} from './deletion-reconcile-plan.js';

export type ReconcileTargetKind = 'production' | 'qa' | 'emulator';

export type ReconcileTarget = {
  kind: ReconcileTargetKind;
  project: string;
  database: string;
  bucket: string;
  apply: boolean;
  maxIdentities: number;
};

function flag(argv: readonly string[], name: string): string | undefined {
  const hit = argv.find((arg) => arg.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3).trim() : undefined;
}

function explicit(env: NodeJS.ProcessEnv, key: string): string {
  const value = (env[key] ?? '').trim();
  if (!value) throw new Error(`deletion_reconcile_${key.toLowerCase()}_not_explicit`);
  return value;
}

/**
 * D-200 — production apply gate (same model as the D-188 operator CLI,
 * review/apple-ownership-review-cli.ts): on the production target
 * (`oracly-7f613` / `(default)`) `--apply` is ALWAYS refused while this code
 * constant is false. No environment variable, flag or approval reference can
 * open it; it is not exported. Changing it requires explicit PO approval
 * (after IAM / operator authority is verified). Dry run, Play QA apply and
 * emulator apply are unchanged.
 */
const PRODUCTION_APPLY_ENABLED = false as boolean;

/**
 * D-209 (I05) — the universe-domain refusal uses the registered central read
 * contract of the WP2 startup gate: readFirestoreEnvSnapshot (the only src
 * module that names the variable) + constructionEnvMatches (key-free
 * predicate, the same one the WP3 factory uses). This CLI never names the
 * variable itself. The expectation is a comparison input only: the emulator
 * host is masked on both sides, so the predicate answers exactly "universe
 * domain absent" ('' counts as present). It is never registered, never a
 * client target (isGateIssuedFirestoreTarget is identity-based) and can only
 * add a refusal; the emulator-host rules stay in the explicit checks below.
 */
const UNIVERSE_CHECK_EXPECTATION = Object.freeze({ emulatorHost: null as string | null }) as FirestoreTarget;

function universeDomainAbsent(env: NodeJS.ProcessEnv): boolean {
  return constructionEnvMatches(UNIVERSE_CHECK_EXPECTATION, {
    ...readFirestoreEnvSnapshot(env),
    FIRESTORE_EMULATOR_HOST: undefined,
  });
}

/** Loopback `host:port` only (same three spellings as the WP1 policy). */
const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\]):[1-9][0-9]{0,4}$/;

/**
 * WP6-a (D-199) — explicit, verified target. Every run (dry run included)
 * needs project, database and bucket in the environment AND repeated as flags
 * (4L, unchanged), then the pair is verified before any SDK client exists:
 *  - live project `oracly-7f613`: no Firestore / Storage emulator host and no
 *    universe domain; database is either production `(default)` or Play QA
 *    `oracly-play-qa`; the bucket must match the database: QA ⇔ the Play QA
 *    staging bucket, production never the Play QA bucket. A QA process
 *    (K_SERVICE = the Play QA service, or the billing-QA marker) can never
 *    target the production database / bucket;
 *  - approved emulator project (`demo-oracly`): only through the WP1 policy's
 *    `emulator` context (loopback Firestore emulator, explicit database);
 *    apply additionally needs a loopback Storage emulator host;
 *  - anything else is refused.
 * Same model as the accepted D-188 operator CLI (review/apple-ownership-
 * review-cli.ts). The server startup gate (WP2) is NOT used or relaxed: a
 * Cloud Run Job / CLI is refused there by design.
 * Apply keeps the existing authority (approval variable + identity cap) and
 * additionally needs `--confirm-database=<db>` and `--confirm-bucket=<b>`
 * naming the same target (D-146 `--confirm-*`); on production it is locked
 * in code (D-200, PRODUCTION_APPLY_ENABLED). Dry run is the default.
 */
export function resolveReconcileTarget(argv: readonly string[], env: NodeJS.ProcessEnv): ReconcileTarget {
  const project = explicit(env, 'FIREBASE_PROJECT_ID');
  const database = explicit(env, 'FIRESTORE_DATABASE_ID');
  const bucket = explicit(env, 'READING_STAGING_BUCKET');
  if (flag(argv, 'project') !== project) throw new Error('deletion_reconcile_project_mismatch');
  if (flag(argv, 'database') !== database) throw new Error('deletion_reconcile_database_mismatch');
  if (flag(argv, 'bucket') !== bucket) throw new Error('deletion_reconcile_bucket_mismatch');
  const apply = argv.includes('--apply');
  const kind = verifiedKind(project, database, bucket, apply, env);
  // D-200 — production apply is locked in code (see PRODUCTION_APPLY_ENABLED);
  // refused before approvals are read and before any SDK client exists.
  if (apply && kind === 'production' && !PRODUCTION_APPLY_ENABLED) {
    throw new Error('deletion_reconcile_production_apply_locked');
  }
  if (apply) {
    if (env.ORACLY_DELETION_RECONCILE_APPROVED !== 'yes') throw new Error('deletion_reconcile_not_approved');
    if (flag(argv, 'confirm-database') !== database || flag(argv, 'confirm-bucket') !== bucket) {
      throw new Error('deletion_reconcile_apply_not_confirmed');
    }
  }
  const maxIdentities = Number(flag(argv, 'max-identities') ?? '25');
  if (!Number.isInteger(maxIdentities) || maxIdentities < 0) throw new Error('deletion_reconcile_bad_cap');
  return { kind, project, database, bucket, apply, maxIdentities };
}

function verifiedKind(
  project: string,
  database: string,
  bucket: string,
  apply: boolean,
  env: NodeJS.ProcessEnv,
): ReconcileTargetKind {
  if (!universeDomainAbsent(env)) throw new Error('deletion_reconcile_universe_domain_present');
  if (project === LIVE_PROJECT_ID) {
    if (env.FIRESTORE_EMULATOR_HOST !== undefined || env.STORAGE_EMULATOR_HOST !== undefined) {
      throw new Error('deletion_reconcile_emulator_host_with_live_project');
    }
    const qaProcess = (env.K_SERVICE ?? '').trim() === PLAY_QA_SERVICE || env.ORACLY_READING_BILLING_QA === 'true';
    if (database === PLAY_QA_DATABASE_ID) {
      if (bucket !== PLAY_QA_STAGING_BUCKET) throw new Error('deletion_reconcile_bucket_not_paired');
      return 'qa';
    }
    if (database === PRODUCTION_DATABASE_ID) {
      if (qaProcess) throw new Error('deletion_reconcile_qa_to_production_refused');
      if (bucket === PLAY_QA_STAGING_BUCKET) throw new Error('deletion_reconcile_bucket_not_paired');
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

export async function runDeletionReconcile(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<void> {
  // Verification first; no SDK client exists before it returned.
  const target = resolveReconcileTarget(argv, env);
  const firestore = new Firestore({ projectId: target.project, databaseId: target.database });
  const receipts = new Map<string, ReceiptState>();
  for (const doc of (await firestore.collection(ACCOUNT_DELETION_RECEIPTS).select('status').get()).docs) {
    const status = doc.get('status');
    receipts.set(doc.id, status === 'accepted' ? 'accepted' : status === 'deleting' ? 'deleting' : 'other');
  }
  const records: OwnedRecord[] = [];
  const scan = async (collection: string, field: string) => {
    for (const doc of (await firestore.collection(collection).select(field).get()).docs) {
      const owner = doc.get(field);
      if (typeof owner === 'string') records.push({ collection, owner });
    }
  };
  for (const c of DELETE_COLLECTIONS) await scan(c, 'ownerUserId');
  for (const c of [...IDENTITY_COLLECTIONS, ...SPEECH_COLLECTIONS]) await scan(c, 'identity');
  // v12 — commerce / access records of already-deleted identities.
  for (const { collection, field } of COMMERCE_DELETE_BY_OWNER) await scan(collection, field);
  await scan('readingCreditPurchases', 'ownerUserId');
  await scan('readingEntitlementPurchases', 'ownerUserId');
  await scan('reviewAccessCodeClaims', 'identityKey');

  const plan = planDeletionReconcile({ records, receipts });
  console.log(JSON.stringify({
    mode: target.apply ? 'apply' : 'dry-run',
    target: target.kind,
    database: target.database,
    bucket: target.bucket,
    receipts: { total: receipts.size, accepted: [...receipts.values()].filter((s) => s === 'accepted').length },
    ownersScanned: plan.ownersScanned,
    identitiesToReconcile: plan.identities.length,
    leftoverRecordsByCollection: plan.leftoverByCollection,
    ownersWithDeletingReceipt: plan.ownersWithDeletingReceipt,
  }));
  if (!target.apply) return;
  const repository = new FirestoreAccountDeletionRepository(
    firestore, new Storage({ projectId: target.project }), target.bucket,
  );
  const result = await applyDeletionReconcile(plan, repository, { maxIdentities: target.maxIdentities });
  console.log(JSON.stringify({ applied: result }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  bindReviewIdentityDocId(reviewDocId);
  runDeletionReconcile(process.argv.slice(2), process.env).catch((error) => {
    console.error(error instanceof Error ? error.message : 'deletion_reconcile_failed');
    process.exitCode = 1;
  });
}
