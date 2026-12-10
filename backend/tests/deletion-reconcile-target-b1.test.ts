/**
 * IOS-REL-04D FINAL — IOS-REL-04C B1 (B1-R01..R06) on the pure target-kind
 * decision of the deletion-reconcile CLI (src/account/deletion-reconcile-
 * target.ts), ported from tests/deletion-reconcile-cli-wp6a.test.ts. That
 * file stays unchanged and outside the allowlist (the CLI entry binds the real
 * review identity doc id). Here only the pure decision is loaded: no SDK, no
 * mock, no I/O, explicit env objects only (the process environment is never
 * passed in). The CLI-runtime parts of B1-R01 / B1-R02 (dry-run scan, repository
 * bucket binding, SDK counters) are NOT covered here; they belong to the wp6a
 * file. Not production evidence.
 */
import { describe, expect, it } from 'vitest';
import { verifiedTargetKind } from '../src/account/deletion-reconcile-target.js';
import {
  IOS_REVIEW_DATABASE_ID,
  IOS_REVIEW_SERVICE,
  IOS_REVIEW_STAGING_BUCKET,
  PLAY_QA_DATABASE_ID,
  PLAY_QA_SERVICE,
  PLAY_QA_STAGING_BUCKET,
} from '../src/reading/reading-billing-qa.js';

const LIVE = 'oracly-7f613';
const PROD_BUCKET = 'b1-production-staging-test';

type Env = Record<string, string>;
const prodEnv = (extra: Env = {}): Env => ({ FIREBASE_PROJECT_ID: LIVE, FIRESTORE_DATABASE_ID: '(default)', READING_STAGING_BUCKET: PROD_BUCKET, ...extra });
const qaEnv = (extra: Env = {}): Env => ({ FIREBASE_PROJECT_ID: LIVE, FIRESTORE_DATABASE_ID: PLAY_QA_DATABASE_ID, READING_STAGING_BUCKET: PLAY_QA_STAGING_BUCKET, K_SERVICE: PLAY_QA_SERVICE, ...extra });
const reviewEnv = (extra: Env = {}): Env => ({ FIREBASE_PROJECT_ID: LIVE, FIRESTORE_DATABASE_ID: IOS_REVIEW_DATABASE_ID, READING_STAGING_BUCKET: IOS_REVIEW_STAGING_BUCKET, K_SERVICE: IOS_REVIEW_SERVICE, ...extra });

/** The CLI passes its explicit (env == flag) project / database / bucket and its env object. */
function decide(env: Env, apply = false): string {
  try {
    return `kind:${verifiedTargetKind(env.FIREBASE_PROJECT_ID, env.FIRESTORE_DATABASE_ID, env.READING_STAGING_BUCKET, apply, env as NodeJS.ProcessEnv)}`;
  } catch (error) {
    return (error as Error).message;
  }
}

describe('IOS-REL-04C B1 — iOS review target, pure decision (ported from the wp6a CLI file)', () => {
  it('B1-R01 review DB + review bucket from the review service → sandbox (qa) target', () => {
    expect(decide(reviewEnv())).toBe('kind:qa');
  });

  it('B1-R02 review apply → still the sandbox (qa) target (apply authority stays in the CLI)', () => {
    expect(decide(reviewEnv({ ORACLY_DELETION_RECONCILE_APPROVED: 'yes' }), true)).toBe('kind:qa');
  });

  it('B1-R03 review DB with a production / Play QA bucket → bucket_not_paired', () => {
    for (const bucket of [PROD_BUCKET, PLAY_QA_STAGING_BUCKET]) {
      expect(decide(reviewEnv({ READING_STAGING_BUCKET: bucket }))).toBe('deletion_reconcile_bucket_not_paired');
    }
  });

  it('B1-R04 production: the review bucket is refused; the review service cannot target production', () => {
    expect(decide(prodEnv({ READING_STAGING_BUCKET: IOS_REVIEW_STAGING_BUCKET }))).toBe('deletion_reconcile_bucket_not_paired');
    expect(decide(prodEnv({ K_SERVICE: IOS_REVIEW_SERVICE }))).toBe('deletion_reconcile_qa_to_production_refused');
  });

  it('B1-R05 Play QA and review reject each other: QA service → review DB, review service → QA DB, QA DB with the review bucket', () => {
    expect(decide(reviewEnv({ K_SERVICE: PLAY_QA_SERVICE }))).toBe('deletion_reconcile_sandbox_cross_refused');
    expect(decide(qaEnv({ K_SERVICE: IOS_REVIEW_SERVICE }))).toBe('deletion_reconcile_sandbox_cross_refused');
    expect(decide(qaEnv({ READING_STAGING_BUCKET: IOS_REVIEW_STAGING_BUCKET }))).toBe('deletion_reconcile_bucket_not_paired');
  });

  it('B1-R06 unchanged: production and Play QA targets keep their kinds', () => {
    expect(decide(prodEnv())).toBe('kind:production');
    expect(decide(qaEnv())).toBe('kind:qa');
  });
});
