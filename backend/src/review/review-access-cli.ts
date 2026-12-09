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
 *
 * WP6-c (D-202): the target is verified before any SDK client; state changes
 * (`revoke|disable|enable --apply`) need `--confirm-project=<p>
 * --confirm-database=<db>` and are LOCKED in code on production
 * (PRODUCTION_APPLY_ENABLED). Dry run stays the default; `status` is read-only.
 */
import { Firestore } from '@google-cloud/firestore';
import type { FirestoreLike } from '../billing/entitlement-repository.js';
import { identityKeyFromSubject } from '../auth/identity.js';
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

/**
 * WP6-c (D-202) — production state-change gate (same model as the D-188
 * operator CLI and WP6-a / WP6-b): on the production target (`oracly-7f613`
 * / `(default)`) `revoke --apply`, `disable --apply` and `enable --apply` are
 * ALWAYS refused while this code constant is false. No environment variable,
 * flag or approval reference can open it; it is not exported. Changing it
 * requires explicit PO approval and the authorised operator procedure.
 * `status` (read-only, prints flags / timestamps only) and every dry run stay
 * available.
 */
const PRODUCTION_APPLY_ENABLED = false as boolean;

type TargetKind = 'production' | 'qa' | 'emulator';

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

/**
 * WP6-c — explicit, verified target before any SDK client: flags and
 * environment name exactly the same project and database; the live project
 * only with production `(default)` or Play QA `oracly-play-qa`, without
 * emulator / universe variables; a Play QA process (K_SERVICE = the Play QA
 * service or the billing-QA marker) never targets production; the emulator
 * project only through the WP1 policy's `emulator` context.
 */
function verifiedTarget(a: Args, env: NodeJS.ProcessEnv):
  | { ok: true; kind: TargetKind; project: string; database: string }
  | { ok: false; code: string } {
  const project = typeof a.project === 'string' ? a.project : '';
  const database = typeof a.database === 'string' ? a.database : '';
  if (!project || !database) return { ok: false, code: 'target_not_explicit' };
  if (env.FIREBASE_PROJECT_ID !== project || env.FIRESTORE_DATABASE_ID !== database) {
    return { ok: false, code: 'target_flag_env_mismatch' };
  }
  if (!universeDomainAbsent(env)) return { ok: false, code: 'universe_domain_present' };
  if (project === LIVE_PROJECT_ID) {
    if (env.FIRESTORE_EMULATOR_HOST !== undefined) return { ok: false, code: 'emulator_host_with_live_project' };
    if (database === PLAY_QA_DATABASE_ID) return { ok: true, kind: 'qa', project, database };
    if (database === PRODUCTION_DATABASE_ID) {
      const qaProcess = (env.K_SERVICE ?? '').trim() === PLAY_QA_SERVICE || env.ORACLY_READING_BILLING_QA === 'true';
      if (qaProcess) return { ok: false, code: 'qa_to_production_refused' };
      return { ok: true, kind: 'production', project, database };
    }
    return { ok: false, code: 'database_unapproved' };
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
    if (!decision.ok) return { ok: false, code: `target_${decision.code}` };
    return { ok: true, kind: 'emulator', project, database };
  }
  return { ok: false, code: 'project_unapproved' };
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
  // WP6-c (D-202) 1. Target (always — also with an injected store — before any client).
  const target = verifiedTarget(args, env);
  if (!target.ok) {
    out(target.code === 'target_not_explicit'
      ? 'refused: --project and --database are required (no default database)'
      : target.code === 'target_flag_env_mismatch'
        ? 'refused: --project/--database must match FIREBASE_PROJECT_ID/FIRESTORE_DATABASE_ID'
        : `refused: ${target.code}`);
    return 2;
  }
  // 2. State-changing commands: production locked in code; elsewhere explicit target confirmation.
  const writes = apply && command !== 'status';
  if (writes && target.kind === 'production' && !PRODUCTION_APPLY_ENABLED) {
    out('refused: production_apply_locked');
    return 2;
  }
  if (writes && (args['confirm-project'] !== target.project || args['confirm-database'] !== target.database)) {
    out('refused: apply_not_confirmed (--confirm-project=<p> --confirm-database=<db>)');
    return 2;
  }
  // 3. Command inputs (before any client).
  if ((command === 'status' || command === 'revoke') && !(typeof args.uid === 'string' && args.uid.trim())) {
    out('refused: --uid is required');
    return 2;
  }
  // 4. Only now an SDK client (unless a store is injected).
  let store = deps.store;
  if (!store) {
    store = new Firestore({ projectId: target.project, databaseId: target.database }) as unknown as FirestoreLike;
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
