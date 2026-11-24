#!/usr/bin/env -S npx tsx
/**
 * Reviewer-access operator tool — thin wrapper; logic and target checks live
 * in `src/review/review-access-cli.ts`. Dry run by default; `--apply` writes.
 *
 *   FIREBASE_PROJECT_ID=<p> FIRESTORE_DATABASE_ID=<db> \
 *     npx tsx scripts/review-access-admin.ts <status|revoke|disable|enable> \
 *       --project=<p> --database=<db> [--uid=<uid>] [--reason=<r>] [--apply]
 */
import { runReviewAccessAdmin } from '../src/review/review-access-cli.js';

runReviewAccessAdmin(process.argv.slice(2), process.env)
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : 'review_access_admin_failed');
    process.exitCode = 1;
  });
