/**
 * W-09 / WP6-a (D-199) — deletion-reconcile CLI: explicit, verified target
 * before any SDK client; QA never reaches production; dry run by default;
 * apply keeps its existing authority plus `--confirm-*`.
 *
 * Isolation (positive): `@google-cloud/firestore` and `@google-cloud/storage`
 * are zero-parameter factory mocks with constructor counters; the Firestore
 * mock serves an in-memory scan (collection().select().get()). The deletion
 * repository class is replaced by a recorder (the real sweep, barrier and
 * receipt logic are covered unchanged by the account-deletion test family).
 * runDeletionReconcile is called in-process with explicit argv / env objects
 * (process.env is never read). The live project id appears only under the
 * mocks. No network, no credentials, no real CLI run.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({
  firestore: [] as unknown[],
  storage: [] as unknown[],
  data: new Map<string, Array<{ id: string; fields: Record<string, unknown> }>>(),
  repos: [] as Array<{ storage: unknown; bucket: unknown }>,
  reconciled: [] as string[],
}));

vi.mock('@google-cloud/firestore', () => {
  class Firestore {
    readonly __wp6aMock = true;
    constructor(settings?: unknown) { sdk.firestore.push(settings); }
    collection(name: string) {
      return {
        select: () => ({
          get: async () => ({
            docs: (sdk.data.get(name) ?? []).map((d) => ({ id: d.id, get: (f: string) => d.fields[f] })),
          }),
        }),
      };
    }
  }
  class Timestamp {
    static now() { return new Timestamp(); }
    static fromMillis() { return new Timestamp(); }
    static fromDate() { return new Timestamp(); }
    toMillis() { return 0; }
  }
  const FieldValue = { serverTimestamp: () => ({}), increment: () => ({}), arrayUnion: () => ({}), arrayRemove: () => ({}), delete: () => ({}) };
  class FieldPath { static documentId() { return new FieldPath(); } }
  return { Firestore, Timestamp, FieldValue, FieldPath, __wp6aFactoryMock: true };
});
vi.mock('@google-cloud/storage', () => {
  class Storage {
    readonly __wp6aMock = true;
    constructor(settings?: unknown) { sdk.storage.push(settings); }
  }
  return { Storage, __wp6aFactoryMock: true };
});
vi.mock('../src/account/account-deletion.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/account/account-deletion.js')>();
  class FirestoreAccountDeletionRepository {
    constructor(_firestore: unknown, storage: unknown, bucket: unknown) { sdk.repos.push({ storage, bucket }); }
    async reconcileDeletedIdentity(identity: string) {
      sdk.reconciled.push(identity);
      return { status: 'reconciled' as const, deletedDocuments: 2, deletedObjects: 1, anonymizedPurchaseBindings: 0 };
    }
  }
  return { ...actual, FirestoreAccountDeletionRepository };
});

import { accountDeletionReceiptId } from '../src/account/deletion-barrier.js';
import { resolveReconcileTarget, runDeletionReconcile } from '../src/account/deletion-reconcile-cli.js';
import {
  IOS_REVIEW_DATABASE_ID,
  IOS_REVIEW_SERVICE,
  IOS_REVIEW_STAGING_BUCKET,
  PLAY_QA_DATABASE_ID,
  PLAY_QA_SERVICE,
  PLAY_QA_STAGING_BUCKET,
} from '../src/reading/reading-billing-qa.js';

const LIVE = 'oracly-7f613';
const PROD_BUCKET = 'wp6a-production-staging-test';

type Env = Record<string, string>;
const prodEnv = (extra: Env = {}): Env => ({ FIREBASE_PROJECT_ID: LIVE, FIRESTORE_DATABASE_ID: '(default)', READING_STAGING_BUCKET: PROD_BUCKET, ...extra });
const qaEnv = (extra: Env = {}): Env => ({ FIREBASE_PROJECT_ID: LIVE, FIRESTORE_DATABASE_ID: PLAY_QA_DATABASE_ID, READING_STAGING_BUCKET: PLAY_QA_STAGING_BUCKET, K_SERVICE: PLAY_QA_SERVICE, ...extra });
const reviewEnv = (extra: Env = {}): Env => ({ FIREBASE_PROJECT_ID: LIVE, FIRESTORE_DATABASE_ID: IOS_REVIEW_DATABASE_ID, READING_STAGING_BUCKET: IOS_REVIEW_STAGING_BUCKET, K_SERVICE: IOS_REVIEW_SERVICE, ...extra });
const emuEnv = (extra: Env = {}): Env => ({ FIREBASE_PROJECT_ID: 'demo-oracly', FIRESTORE_DATABASE_ID: '(default)', READING_STAGING_BUCKET: 'demo-bucket', FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', APP_ENV: 'development', ...extra });
const flags = (env: Env, ...extra: string[]) => [`--project=${env.FIREBASE_PROJECT_ID}`, `--database=${env.FIRESTORE_DATABASE_ID}`, `--bucket=${env.READING_STAGING_BUCKET}`, ...extra];
const confirm = (env: Env) => [`--confirm-database=${env.FIRESTORE_DATABASE_ID}`, `--confirm-bucket=${env.READING_STAGING_BUCKET}`];

async function refusal(argv: string[], env: Env): Promise<string> {
  try {
    await runDeletionReconcile(argv, env as NodeJS.ProcessEnv);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected a refusal');
}

let logs: string[] = [];
beforeEach(() => {
  sdk.firestore.length = 0; sdk.storage.length = 0; sdk.repos.length = 0; sdk.reconciled.length = 0; sdk.data.clear();
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((line: unknown) => { logs.push(String(line)); });
});
afterEach(() => { vi.restoreAllMocks(); });

function seed() {
  // owner-a: accepted receipt + leftovers; owner-b: deleting receipt; owner-c: no receipt.
  sdk.data.set('accountDeletionReceipts', [
    { id: accountDeletionReceiptId('sub:owner-a'), fields: { status: 'accepted' } },
    { id: accountDeletionReceiptId('sub:owner-b'), fields: { status: 'deleting' } },
  ]);
  sdk.data.set('readingOperations', [
    { id: 'op1', fields: { ownerUserId: 'sub:owner-a' } },
    { id: 'op2', fields: { ownerUserId: 'sub:owner-b' } },
    { id: 'op3', fields: { ownerUserId: 'sub:owner-c' } },
  ]);
}

describe('WP6-a — missing / mismatched / unapproved target: SDK constructor 0', () => {
  it('R01 missing explicit target (env) → refused, Firestore 0, Storage 0', async () => {
    expect(await refusal(flags(prodEnv()), { FIRESTORE_DATABASE_ID: '(default)', READING_STAGING_BUCKET: PROD_BUCKET })).toBe('deletion_reconcile_firebase_project_id_not_explicit');
    expect(await refusal([], prodEnv())).toBe('deletion_reconcile_project_mismatch');
    expect(sdk.firestore).toHaveLength(0);
    expect(sdk.storage).toHaveLength(0);
  });

  it('R02 flag / env mismatch of project, database or bucket → refused, SDK 0', async () => {
    const env = prodEnv();
    expect(await refusal(['--project=oracly-other1', `--database=${env.FIRESTORE_DATABASE_ID}`, `--bucket=${PROD_BUCKET}`], env)).toBe('deletion_reconcile_project_mismatch');
    expect(await refusal([`--project=${LIVE}`, `--database=${PLAY_QA_DATABASE_ID}`, `--bucket=${PROD_BUCKET}`], env)).toBe('deletion_reconcile_database_mismatch');
    expect(await refusal([`--project=${LIVE}`, '--database=(default)', '--bucket=other'], env)).toBe('deletion_reconcile_bucket_mismatch');
    expect(sdk.firestore).toHaveLength(0);
  });

  it('R03 wrong pairs: QA database with a non-QA bucket, production database with the QA bucket, unknown database / project → refused, SDK 0', async () => {
    const qaWrongBucket = qaEnv({ READING_STAGING_BUCKET: PROD_BUCKET });
    expect(await refusal(flags(qaWrongBucket), qaWrongBucket)).toBe('deletion_reconcile_bucket_not_paired');
    const prodQaBucket = prodEnv({ READING_STAGING_BUCKET: PLAY_QA_STAGING_BUCKET });
    expect(await refusal(flags(prodQaBucket), prodQaBucket)).toBe('deletion_reconcile_bucket_not_paired');
    const otherDb = prodEnv({ FIRESTORE_DATABASE_ID: 'other-db' });
    expect(await refusal(flags(otherDb), otherDb)).toBe('deletion_reconcile_database_unapproved');
    const otherProject = prodEnv({ FIREBASE_PROJECT_ID: 'oracly-other1' });
    expect(await refusal(flags(otherProject), otherProject)).toBe('deletion_reconcile_project_unapproved');
    expect(sdk.firestore).toHaveLength(0);
    expect(sdk.storage).toHaveLength(0);
  });

  it('R04 QA process → production database / bucket refused (K_SERVICE QA service or billing-QA marker), SDK 0', async () => {
    const fromQaService = prodEnv({ K_SERVICE: PLAY_QA_SERVICE });
    expect(await refusal(flags(fromQaService), fromQaService)).toBe('deletion_reconcile_qa_to_production_refused');
    const fromQaMarker = prodEnv({ ORACLY_READING_BILLING_QA: 'true' });
    expect(await refusal(flags(fromQaMarker), fromQaMarker)).toBe('deletion_reconcile_qa_to_production_refused');
    expect(sdk.firestore).toHaveLength(0);
  });

  it('R05 live project with an emulator host / universe domain → refused; emulator project without a loopback emulator → refused (WP1 code); SDK 0', async () => {
    for (const extra of [{ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' }, { STORAGE_EMULATOR_HOST: '127.0.0.1:9199' }]) {
      const env = prodEnv(extra);
      expect(await refusal(flags(env), env)).toBe('deletion_reconcile_emulator_host_with_live_project');
    }
    const universe = prodEnv({ GOOGLE_CLOUD_UNIVERSE_DOMAIN: '' });
    expect(await refusal(flags(universe), universe)).toBe('deletion_reconcile_universe_domain_present');
    const emuNoHost = emuEnv();
    delete emuNoHost.FIRESTORE_EMULATOR_HOST;
    expect(await refusal(flags(emuNoHost), emuNoHost)).toBe('deletion_reconcile_target_emulator_host_missing');
    const emuRemote = emuEnv({ FIRESTORE_EMULATOR_HOST: '203.0.113.1:8080' });
    expect(await refusal(flags(emuRemote), emuRemote)).toBe('deletion_reconcile_target_emulator_host_not_loopback');
    expect(sdk.firestore).toHaveLength(0);
    expect(sdk.storage).toHaveLength(0);
  });

  it('R06 apply (non-production target) without approval or without matching --confirm-* → refused before any client; emulator apply without a loopback Storage emulator → refused', async () => {
    // D-200: production apply is locked before these checks (R12–R14); the
    // approval / confirm rules are exercised on the Play QA target.
    const env = qaEnv();
    expect(await refusal(flags(env, '--apply', ...confirm(env)), env)).toBe('deletion_reconcile_not_approved');
    const approved = qaEnv({ ORACLY_DELETION_RECONCILE_APPROVED: 'yes' });
    expect(await refusal(flags(approved, '--apply'), approved)).toBe('deletion_reconcile_apply_not_confirmed');
    expect(await refusal(flags(approved, '--apply', `--confirm-database=${PLAY_QA_DATABASE_ID}`, `--confirm-bucket=${PROD_BUCKET}`), approved)).toBe('deletion_reconcile_apply_not_confirmed');
    const emu = emuEnv({ ORACLY_DELETION_RECONCILE_APPROVED: 'yes' });
    expect(await refusal(flags(emu, '--apply', ...confirm(emu)), emu)).toBe('deletion_reconcile_storage_emulator_required');
    expect(sdk.firestore).toHaveLength(0);
    expect(sdk.storage).toHaveLength(0);
  });
});

describe('WP6-a — dry run by default; valid targets', () => {
  it('R07 production dry run (default): explicit Firestore target, scan + counts only, no Storage, no repository, no deletion', async () => {
    seed();
    const env = prodEnv();
    await runDeletionReconcile(flags(env), env as NodeJS.ProcessEnv);
    expect(sdk.firestore).toEqual([{ projectId: LIVE, databaseId: '(default)' }]);
    expect(sdk.storage).toHaveLength(0);
    expect(sdk.repos).toHaveLength(0);
    expect(sdk.reconciled).toEqual([]);
    const out = JSON.parse(logs[0]);
    expect(out).toMatchObject({ mode: 'dry-run', target: 'production', identitiesToReconcile: 1, ownersWithDeletingReceipt: 1 });
    expect(logs.join('\n')).not.toMatch(/owner-a|owner-b|owner-c|sub:/);
  });

  it('R08 Play QA dry run: QA database only (oracly-play-qa), QA bucket', async () => {
    seed();
    const env = qaEnv();
    await runDeletionReconcile(flags(env), env as NodeJS.ProcessEnv);
    expect(sdk.firestore).toEqual([{ projectId: LIVE, databaseId: PLAY_QA_DATABASE_ID }]);
    expect(JSON.parse(logs[0])).toMatchObject({ mode: 'dry-run', target: 'qa', bucket: PLAY_QA_STAGING_BUCKET });
    expect(sdk.storage).toHaveLength(0);
  });

  it('R09 Play QA apply (approval + confirm): one repository on the verified QA target; only the accepted-receipt identity is re-swept (uid scope unchanged)', async () => {
    seed();
    const env = qaEnv({ ORACLY_DELETION_RECONCILE_APPROVED: 'yes' });
    await runDeletionReconcile(flags(env, '--apply', ...confirm(env)), env as NodeJS.ProcessEnv);
    expect(sdk.firestore).toEqual([{ projectId: LIVE, databaseId: PLAY_QA_DATABASE_ID }]);
    expect(sdk.storage).toEqual([{ projectId: LIVE }]);
    expect(sdk.repos).toHaveLength(1);
    expect(sdk.repos[0].bucket).toBe(PLAY_QA_STAGING_BUCKET);
    expect(sdk.reconciled).toEqual(['sub:owner-a']);
    expect(JSON.parse(logs[1])).toEqual({ applied: { reconciled: 1, skipped: 0, deletedDocuments: 2, deletedObjects: 1 } });
  });

  it('R10 identity cap unchanged: a plan over --max-identities is refused before any deletion', async () => {
    seed();
    const env = qaEnv({ ORACLY_DELETION_RECONCILE_APPROVED: 'yes' });
    expect(await refusal(flags(env, '--apply', ...confirm(env), '--max-identities=0'), env)).toBe('deletion_reconcile_over_cap:1>0');
    expect(sdk.reconciled).toEqual([]);
    expect(await refusal(flags(env, '--max-identities=-1'), env)).toBe('deletion_reconcile_bad_cap');
  });

  it('R12 D-200 production apply is LOCKED in code: with every approval (env approval, matching --confirm-*, cap) → production_apply_locked; Firestore 0, Storage 0, repository 0, no deletion', async () => {
    seed();
    const env = prodEnv({ ORACLY_DELETION_RECONCILE_APPROVED: 'yes' });
    expect(await refusal(flags(env, '--apply', ...confirm(env), '--max-identities=25'), env)).toBe('deletion_reconcile_production_apply_locked');
    expect(sdk.firestore).toHaveLength(0);
    expect(sdk.storage).toHaveLength(0);
    expect(sdk.repos).toHaveLength(0);
    expect(sdk.reconciled).toEqual([]);
    expect(logs).toEqual([]);
  });

  it('R13 D-200 the lock is refused before approvals are read: production apply without approval / confirm is also production_apply_locked (SDK 0)', async () => {
    const env = prodEnv();
    expect(await refusal(flags(env, '--apply'), env)).toBe('deletion_reconcile_production_apply_locked');
    expect(sdk.firestore).toHaveLength(0);
    expect(sdk.storage).toHaveLength(0);
  });

  it('R14 D-200 no environment variable, flag or approval reference opens the lock (SDK 0)', async () => {
    seed();
    const env = prodEnv({
      ORACLY_DELETION_RECONCILE_APPROVED: 'yes',
      PRODUCTION_APPLY_ENABLED: 'true',
      ORACLY_DELETION_RECONCILE_PRODUCTION_APPLY: 'yes',
      ORACLY_PRODUCTION_APPLY_APPROVAL_REF: 'po-d200-approval',
    });
    const argv = flags(env, '--apply', ...confirm(env), '--production-apply-enabled=true', '--PRODUCTION_APPLY_ENABLED=true', '--approval-ref=po-d200', '--force', '--unlock-production');
    expect(await refusal(argv, env)).toBe('deletion_reconcile_production_apply_locked');
    expect(sdk.firestore).toHaveLength(0);
    expect(sdk.storage).toHaveLength(0);
    expect(sdk.repos).toHaveLength(0);
  });

  it('R15 D-200 production dry run is unchanged (read-only scan, mock): no Storage, no repository, no deletion', async () => {
    seed();
    const env = prodEnv({ ORACLY_DELETION_RECONCILE_APPROVED: 'yes', PRODUCTION_APPLY_ENABLED: 'true' });
    await runDeletionReconcile(flags(env, ...confirm(env)), env as NodeJS.ProcessEnv);
    expect(sdk.firestore).toEqual([{ projectId: LIVE, databaseId: '(default)' }]);
    expect(sdk.storage).toHaveLength(0);
    expect(sdk.repos).toHaveLength(0);
    expect(JSON.parse(logs[0])).toMatchObject({ mode: 'dry-run', target: 'production', identitiesToReconcile: 1 });
  });

  it('R16 D-200 static: the lock is a non-exported code constant `false`, checked before the approval checks', () => {
    const src = readFileSync(fileURLToPath(new URL('../src/account/deletion-reconcile-cli.ts', import.meta.url)), 'utf8');
    const declarations = src.match(/^(export\s+)?const PRODUCTION_APPLY_ENABLED\s*=\s*false as boolean;(?=\r?$)/gm) ?? [];
    expect(declarations).toEqual(['const PRODUCTION_APPLY_ENABLED = false as boolean;']);
    expect(src).not.toMatch(/export\s+(const|let|var)\s+PRODUCTION_APPLY_ENABLED|export\s*\{[^}]*PRODUCTION_APPLY_ENABLED/);
    expect(src.match(/PRODUCTION_APPLY_ENABLED\s*=/g)).toHaveLength(1);
    expect(src).not.toMatch(/env\.[A-Z_]*PRODUCTION_APPLY/);
    const lockAt = src.indexOf("if (apply && kind === 'production' && !PRODUCTION_APPLY_ENABLED)");
    expect(lockAt).toBeGreaterThan(-1);
    expect(lockAt).toBeLessThan(src.indexOf("env.ORACLY_DELETION_RECONCILE_APPROVED !== 'yes'"));
  });

  it('R11 resolveReconcileTarget: kinds and defaults (dry run, cap 25)', () => {
    expect(resolveReconcileTarget(flags(prodEnv()), prodEnv() as NodeJS.ProcessEnv)).toEqual({ kind: 'production', project: LIVE, database: '(default)', bucket: PROD_BUCKET, apply: false, maxIdentities: 25 });
    expect(resolveReconcileTarget(flags(qaEnv()), qaEnv() as NodeJS.ProcessEnv).kind).toBe('qa');
    expect(resolveReconcileTarget(flags(emuEnv()), emuEnv() as NodeJS.ProcessEnv).kind).toBe('emulator');
    expect(sdk.firestore).toHaveLength(0);
  });
});

describe('IOS-REL-04C B1 — iOS review target in the reconcile CLI (same rules as the server policy)', () => {
  it('B1-R01 review DB + review bucket from the review service → accepted as a sandbox (qa) target; dry run scans only the review DB', async () => {
    expect(resolveReconcileTarget(flags(reviewEnv()), reviewEnv() as NodeJS.ProcessEnv)).toEqual({ kind: 'qa', project: LIVE, database: IOS_REVIEW_DATABASE_ID, bucket: IOS_REVIEW_STAGING_BUCKET, apply: false, maxIdentities: 25 });
    seed();
    const env = reviewEnv();
    await runDeletionReconcile(flags(env), env as NodeJS.ProcessEnv);
    expect(sdk.firestore).toEqual([{ projectId: LIVE, databaseId: IOS_REVIEW_DATABASE_ID }]);
    expect(JSON.parse(logs[0])).toMatchObject({ mode: 'dry-run', target: 'qa', database: IOS_REVIEW_DATABASE_ID, bucket: IOS_REVIEW_STAGING_BUCKET });
    expect(sdk.storage).toHaveLength(0);
  });

  it('B1-R02 review apply (approval + confirm): repository bound to the review bucket only', async () => {
    seed();
    const env = reviewEnv({ ORACLY_DELETION_RECONCILE_APPROVED: 'yes' });
    await runDeletionReconcile(flags(env, '--apply', ...confirm(env)), env as NodeJS.ProcessEnv);
    expect(sdk.firestore).toEqual([{ projectId: LIVE, databaseId: IOS_REVIEW_DATABASE_ID }]);
    expect(sdk.repos).toHaveLength(1);
    expect(sdk.repos[0].bucket).toBe(IOS_REVIEW_STAGING_BUCKET);
    expect(sdk.reconciled).toEqual(['sub:owner-a']);
  });

  it('B1-R03 review DB with a production / Play QA bucket → bucket_not_paired, SDK 0', async () => {
    for (const bucket of [PROD_BUCKET, PLAY_QA_STAGING_BUCKET]) {
      const env = reviewEnv({ READING_STAGING_BUCKET: bucket });
      expect(await refusal(flags(env), env)).toBe('deletion_reconcile_bucket_not_paired');
    }
    expect(sdk.firestore).toHaveLength(0);
    expect(sdk.storage).toHaveLength(0);
  });

  it('B1-R04 production: the review bucket is refused; the review service cannot target production; SDK 0', async () => {
    const prodReviewBucket = prodEnv({ READING_STAGING_BUCKET: IOS_REVIEW_STAGING_BUCKET });
    expect(await refusal(flags(prodReviewBucket), prodReviewBucket)).toBe('deletion_reconcile_bucket_not_paired');
    const fromReviewService = prodEnv({ K_SERVICE: IOS_REVIEW_SERVICE });
    expect(await refusal(flags(fromReviewService), fromReviewService)).toBe('deletion_reconcile_qa_to_production_refused');
    expect(sdk.firestore).toHaveLength(0);
    expect(sdk.storage).toHaveLength(0);
  });

  it('B1-R05 Play QA and review reject each other: QA service → review DB, review service → QA DB, QA DB with the review bucket; SDK 0', async () => {
    const qaToReview = reviewEnv({ K_SERVICE: PLAY_QA_SERVICE });
    expect(await refusal(flags(qaToReview), qaToReview)).toBe('deletion_reconcile_sandbox_cross_refused');
    const reviewToQa = qaEnv({ K_SERVICE: IOS_REVIEW_SERVICE });
    expect(await refusal(flags(reviewToQa), reviewToQa)).toBe('deletion_reconcile_sandbox_cross_refused');
    const qaReviewBucket = qaEnv({ READING_STAGING_BUCKET: IOS_REVIEW_STAGING_BUCKET });
    expect(await refusal(flags(qaReviewBucket), qaReviewBucket)).toBe('deletion_reconcile_bucket_not_paired');
    expect(sdk.firestore).toHaveLength(0);
    expect(sdk.storage).toHaveLength(0);
  });

  it('B1-R06 unchanged: production and Play QA targets keep their kinds', () => {
    expect(resolveReconcileTarget(flags(prodEnv()), prodEnv() as NodeJS.ProcessEnv).kind).toBe('production');
    expect(resolveReconcileTarget(flags(qaEnv()), qaEnv() as NodeJS.ProcessEnv).kind).toBe('qa');
  });
});
