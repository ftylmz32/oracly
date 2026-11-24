#!/usr/bin/env -S npx tsx
/**
 * Gem → Deep Tarot pass migration — thin wrapper; logic and target checks live
 * in `src/reading/deep-tarot-pass-migration-cli.ts`. Dry run unless `--apply`.
 *
 *   FIREBASE_PROJECT_ID=<p> FIRESTORE_DATABASE_ID=<db> \
 *     npx tsx scripts/deep-tarot-pass-migration.ts <snapshot|apply|verify|rollback> \
 *       --project=<p> --database=<db> [--out=<plan.json>|--plan=<plan.json>] [--apply]
 */
import { runDeepTarotPassMigration } from '../src/reading/deep-tarot-pass-migration-cli.js';

runDeepTarotPassMigration(process.argv.slice(2), process.env)
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : 'deep_tarot_pass_migration_failed');
    process.exitCode = 1;
  });
