/**
 * Operator tool for reviewer access. DRY RUN by default; `--apply` writes.
 * Target must be explicit and match the environment (never the default DB):
 *
 *   FIREBASE_PROJECT_ID=<p> FIRESTORE_DATABASE_ID=<db> \
 *     npx tsx scripts/review-access-admin.ts --project=<p> --database=<db> \
 *       <status|revoke|disable|enable> [--uid=<firebase uid>] [--reason=<text>] [--apply]
 *
 *   status   --uid   show whether that account holds an active review grant
 *   revoke   --uid   revoke that account's grant (cannot be re-activated)
 *   disable          storage kill switch: every review grant stops working,
 *                    activation refused — no redeploy
 *   enable           lift the storage kill switch
 *
 * Never prints or accepts a raw review code. Never touches purchase data.
 */
import { Firestore } from '@google-cloud/firestore';
import type { FirestoreLike } from '../billing/entitlement-repository.js';
import { identityKeyFromSubject } from '../auth/identity.js';
import {
  REVIEW_COLLECTIONS,
  ReviewAccessRepository,
  isReviewEntitlementActive,
  reviewDocId,
} from './review-access-repository.js';

type Args = Record<string, string | boolean>;

function parseArgs(argv: string[]): { command: string | null; args: Args } {
  const args: Args = {};
  let command: string | null = null;
  for (const raw of argv) {
    if (raw.startsWith('--')) {
      const [k, ...rest] = raw.slice(2).split('=');
      args[k] = rest.length ? rest.join('=') : true;
    } else if (!command) {
      command = raw;
    }
  }
  return { command, args };
}

const POLICY_FOR_ADMIN = {
  ttlMs: 1,
  maxFailures: 1,
  failureWindowMs: 1,
  lockoutMs: 1,
  globalMaxFailuresPerHour: 5,
};

export async function runReviewAccessAdmin(
  argv: string[],
  env: NodeJS.ProcessEnv,
  deps: { store?: FirestoreLike; now?: () => number; out?: (line: string) => void } = {},
): Promise<number> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const now = deps.now ?? (() => Date.now());
  const { command, args } = parseArgs(argv);
  const apply = args.apply === true;

  if (!command || !['status', 'revoke', 'disable', 'enable'].includes(command)) {
    out('usage: <status|revoke|disable|enable> --project=<p> --database=<db> [--uid=<uid>] [--reason=<r>] [--apply]');
    return 2;
  }
  let store = deps.store;
  if (!store) {
    const project = typeof args.project === 'string' ? args.project : '';
    const database = typeof args.database === 'string' ? args.database : '';
    if (!project || !database) {
      out('refused: --project and --database are required (no default database)');
      return 2;
    }
    if (env.FIREBASE_PROJECT_ID !== project || env.FIRESTORE_DATABASE_ID !== database) {
      out('refused: --project/--database must match FIREBASE_PROJECT_ID/FIRESTORE_DATABASE_ID');
      return 2;
    }
    store = new Firestore({ projectId: project, databaseId: database }) as unknown as FirestoreLike;
  }
  const repo = new ReviewAccessRepository(store, POLICY_FOR_ADMIN);
  const actor = typeof args.actor === 'string' ? args.actor : 'review-access-admin';

  if (command === 'disable' || command === 'enable') {
    if (!apply) {
      out(`dry-run: would ${command} reviewer access (storage kill switch)`);
      return 0;
    }
    await repo.setDisabled(command === 'disable', now(), actor);
    out(`applied: reviewer access ${command}d`);
    return 0;
  }

  const uid = typeof args.uid === 'string' ? args.uid.trim() : '';
  if (!uid) {
    out('refused: --uid is required');
    return 2;
  }
  const identityKey = identityKeyFromSubject(uid);
  const snap = await store.collection(REVIEW_COLLECTIONS.entitlements).doc(reviewDocId(identityKey)).get();
  const data = snap.exists ? snap.data() : undefined;
  const active = isReviewEntitlementActive(data, identityKey, now());
  const disabled = await repo.isDisabledByControl();

  if (command === 'status') {
    out(
      JSON.stringify({
        grant: snap.exists,
        activeRecord: active,
        storageKillSwitch: disabled,
        expiresAtMs: data?.expiresAtMs ?? null,
        revokedAtMs: data?.revokedAtMs ?? null,
      }),
    );
    return 0;
  }

  // revoke
  if (!snap.exists) {
    out('nothing to revoke: no review grant for this account');
    return 0;
  }
  if (!apply) {
    out('dry-run: would revoke this account\'s review grant');
    return 0;
  }
  const reason = typeof args.reason === 'string' ? args.reason : 'operator_revoke';
  const revoked = await repo.revoke(identityKey, now(), reason);
  out(revoked ? 'applied: review grant revoked' : 'already revoked');
  return 0;
}
