/**
 * Operator CLI for the Gem → Deep Tarot pass migration. Explicit target only
 * (never the default database by accident); every write needs `--apply`.
 *
 *   FIREBASE_PROJECT_ID=<p> FIRESTORE_DATABASE_ID=<db> \
 *     npx tsx scripts/deep-tarot-pass-migration.ts <command> --project=<p> --database=<db> ...
 *
 *   snapshot --out=<plan.json> --confirm-migration-pause
 *       Read-only. Reads all legacy Gem balances and freezes the plan
 *       (checksum). Only run while the server is in migration_pause.
 *       D-202: locked on production (PRODUCTION_SNAPSHOT_ENABLED); the file
 *       is a NEW file directly in the OS temp directory (plain file name).
 *   apply    --plan=<plan.json> [--apply]     dry run unless --apply; resumable
 *   verify   --plan=<plan.json>               read-only
 *   rollback --plan=<plan.json> [--apply]     removes only unused passes
 *
 * WP6-b (D-201): the target is verified before any SDK client; writes
 * (`apply --apply`, `rollback --apply`) need `--confirm-project=<p>
 * --confirm-database=<db>` and are LOCKED in code on production
 * (PRODUCTION_APPLY_ENABLED). Dry run stays the default.
 *
 * Prints counts only — never identity keys.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Firestore } from '@google-cloud/firestore';
import type { FirestoreLike } from '../billing/entitlement-repository.js';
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
import { DeepTarotPassLedger } from './deep-tarot-passes.js';
import {
  applyMigrationPlan,
  buildMigrationPlan,
  rollbackMigrationPlan,
  verifyMigrationPlan,
  type GemBalanceRow,
  type MigrationPlan,
} from './deep-tarot-pass-migration.js';

type Deps = {
  store?: FirestoreLike;
  listBalances?: () => Promise<GemBalanceRow[]>;
  liveBalance?: (identityKey: string) => Promise<number | null>;
  now?: () => number;
  out?: (line: string) => void;
  readFile?: (path: string) => string;
  writeFile?: (path: string, content: string, options: SnapshotWriteOptions) => void;
  /** D-202 — snapshot output root (default: the OS temp directory). Test seam. */
  snapshotRoot?: string;
  /** D-202 — realpath resolver (default fs.realpathSync). Test seam. */
  realpath?: (path: string) => string;
  /** D-202 — working directory (default process.cwd()). Test seam. */
  cwd?: () => string;
  /** D-202 — existence check before any personal data is read (default fs.existsSync). Test seam. */
  exists?: (path: string) => boolean;
};

/** Exclusive create (never follows / overwrites an existing file or link), owner-only on POSIX. */
type SnapshotWriteOptions = { encoding: 'utf8'; flag: 'wx'; mode: number };
const SNAPSHOT_WRITE_OPTIONS: SnapshotWriteOptions = { encoding: 'utf8', flag: 'wx', mode: 0o600 };

/** Windows reserved device names (any case, any extension): `CON`, `con.json`, `COM1`, `LPT9`, … */
const RESERVED_DEVICE_NAME = /^(CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(\..*)?$/i;

/** This package's directory (`backend`, or the image's app root). */
const PACKAGE_DIR = fileURLToPath(new URL('../..', import.meta.url));

/**
 * D-202 (W09-MIGRATION-SNAPSHOT-PII-OUT) — a snapshot reads every account's
 * identity key and Gem balance; on the production target it is LOCKED in
 * code before any SDK client exists and before any personal data is read.
 * Separate from PRODUCTION_APPLY_ENABLED: reading production PII is a
 * different authority than writing passes (own future approval). Not
 * exported; no env / flag / approval reference opens it.
 */
const PRODUCTION_SNAPSHOT_ENABLED = false as boolean;

/**
 * D-203 (PO §5) — no snapshot output target is approved yet: writing the PII
 * plan under the OS temp directory (outside the workspace policy) is NOT
 * approved, so EVERY snapshot (Play QA and emulator included) is refused in
 * code right after target verification — before any client, balance read or
 * file. The path validation below stays (unit-tested) for the day a target
 * is approved; changing this constant requires explicit PO approval. Not
 * exported; no env / flag / approval reference opens it.
 */
const SNAPSHOT_OUTPUT_TARGET_APPROVED = false as boolean;

/**
 * D-202 — the snapshot file (QA / emulator only) may be written ONLY as a
 * NEW file directly inside the snapshot root (default `os.tmpdir()`: an
 * existing directory outside the repository, never committed; no new
 * directory is created). `--out` must be a plain file name: no absolute path,
 * no separator, no `..`; the root's real path (symlinks resolved) must equal
 * the resolved parent of the target; the existing exclusive-create (`wx`)
 * write keeps an existing file or symlink from being followed / overwritten.
 */
/**
 * Pure output-path validator (no I/O beyond the injected realpath / exists).
 * Exported for unit tests only; it cannot open the snapshot lock.
 */
export function validateSnapshotOutputPath(
  raw: string,
  root: string,
  realpath: (path: string) => string,
  cwd: string,
  exists: (path: string) => boolean,
): { ok: true; path: string } | { ok: false; code: string } {
  return snapshotOutputPath(raw, root, realpath, cwd, exists);
}

function snapshotOutputPath(
  raw: string,
  root: string,
  realpath: (path: string) => string,
  cwd: string,
  exists: (path: string) => boolean,
): { ok: true; path: string } | { ok: false; code: string } {
  if (!raw) return { ok: false, code: 'snapshot_out_missing' };
  if (isAbsolute(raw) || /^[A-Za-z]:/.test(raw)) return { ok: false, code: 'snapshot_out_absolute' };
  if (/[\\/]/.test(raw) || raw === '.' || raw === '..' || raw.includes('..')) return { ok: false, code: 'snapshot_out_traversal' };
  // D-202 P2 — `--out=CON` would send the PII plan to the console / a device.
  if (RESERVED_DEVICE_NAME.test(raw)) return { ok: false, code: 'snapshot_out_reserved_name' };
  // Windows silently drops a trailing dot / space (another file than named).
  if (/[. ]$/.test(raw)) return { ok: false, code: 'snapshot_out_invalid_name' };
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(raw)) return { ok: false, code: 'snapshot_out_invalid_name' };
  let realRoot: string;
  let workspace: string[];
  try {
    realRoot = realpath(resolve(root));
    // D-202 P2 — a redirected temp directory (TMP / TEMP / TMPDIR) must not
    // land in the working directory or this package / its parent (repository,
    // not git-ignored): filesystem roots are not "the repository".
    workspace = [cwd, PACKAGE_DIR, dirname(resolve(PACKAGE_DIR))]
      .map((p) => resolve(p))
      .filter((p) => dirname(p) !== p)
      .map((p) => { try { return realpath(p); } catch { return p; } });
  } catch {
    return { ok: false, code: 'snapshot_out_root_unavailable' };
  }
  if (workspace.some((w) => realRoot === w || realRoot.startsWith(w.endsWith(sep) ? w : w + sep))) {
    return { ok: false, code: 'snapshot_out_root_in_workspace' };
  }
  const target = resolve(realRoot, raw);
  if (dirname(target) !== realRoot) return { ok: false, code: 'snapshot_out_outside_root' };
  // Checked BEFORE any personal data is read; `wx` stays the last defence (race).
  if (exists(target)) return { ok: false, code: 'snapshot_out_exists' };
  return { ok: true, path: target };
}

function args(argv: string[]) {
  const a: Record<string, string | boolean> = {};
  let command: string | null = null;
  for (const raw of argv) {
    if (raw.startsWith('--')) {
      const [k, ...rest] = raw.slice(2).split('=');
      a[k] = rest.length ? rest.join('=') : true;
    } else if (!command) command = raw;
  }
  return { command, a };
}

async function firestoreBalances(db: Firestore): Promise<GemBalanceRow[]> {
  const snap = await db.collection('gemBalances').get();
  return snap.docs.map((d) => {
    const data = d.data() as { ownerUserId?: unknown; balance?: unknown };
    return {
      identityKey: typeof data.ownerUserId === 'string' ? data.ownerUserId : '',
      balance: typeof data.balance === 'number' ? data.balance : Number.NaN,
    };
  });
}

/**
 * WP6-b (D-201) — production write gate (same model as the D-188 operator CLI
 * and the WP6-a reconcile CLI): on the production target (`oracly-7f613` /
 * `(default)`) `apply --apply` and `rollback --apply` are ALWAYS refused
 * while this code constant is false. No environment variable, flag or
 * approval reference can open it; it is not exported. Changing it requires
 * explicit PO approval (after IAM / operator authority is verified).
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
 * WP6-b (D-201) — explicit, verified target, checked before any SDK client
 * (also when a test injects a store): flags and environment name exactly the
 * same project and database; the live project only with production
 * `(default)` or Play QA `oracly-play-qa`, without emulator / universe
 * variables, and a Play QA process (K_SERVICE = the Play QA service or the
 * billing-QA marker) can never target production; the emulator project only
 * through the WP1 policy's `emulator` context. Returns a fixed refusal code.
 */
function verifiedTarget(a: Record<string, string | boolean>, env: NodeJS.ProcessEnv):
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

export async function runDeepTarotPassMigration(argv: string[], env: NodeJS.ProcessEnv, deps: Deps = {}): Promise<number> {
  const out = deps.out ?? ((l: string) => console.log(l));
  const now = deps.now ?? (() => Date.now());
  const read = deps.readFile ?? ((p: string) => readFileSync(p, 'utf8'));
  const write = deps.writeFile ?? ((p: string, c: string, o: SnapshotWriteOptions) => writeFileSync(p, c, o));
  const { command, a } = args(argv);
  if (!command || !['snapshot', 'apply', 'verify', 'rollback'].includes(command)) {
    out('usage: <snapshot|apply|verify|rollback> --project=<p> --database=<db> [--plan=<file>|--out=<file>] [--apply]');
    return 2;
  }
  // 1. Target (always, before any client).
  const target = verifiedTarget(a, env);
  if (!target.ok) {
    out(target.code === 'target_not_explicit'
      ? 'refused: --project and --database are required (no default database)'
      : target.code === 'target_flag_env_mismatch'
        ? 'refused: --project/--database must match FIREBASE_PROJECT_ID/FIRESTORE_DATABASE_ID'
        : `refused: ${target.code}`);
    return 2;
  }
  // D-202: production snapshot (reads every account's PII) locked in code,
  // before any client and before any balance is read.
  if (command === 'snapshot' && target.kind === 'production' && !PRODUCTION_SNAPSHOT_ENABLED) {
    out('refused: production_snapshot_locked');
    return 2;
  }
  // D-203: every other snapshot too, until a safe output target is approved.
  if (command === 'snapshot' && !SNAPSHOT_OUTPUT_TARGET_APPROVED) {
    out('refused: snapshot_output_target_unapproved');
    return 2;
  }
  // 2. Write gate: production locked in code; elsewhere explicit target confirmation.
  const writes = (command === 'apply' || command === 'rollback') && a.apply === true;
  if (writes && target.kind === 'production' && !PRODUCTION_APPLY_ENABLED) {
    out('refused: production_apply_locked');
    return 2;
  }
  if (writes && (a['confirm-project'] !== target.project || a['confirm-database'] !== target.database)) {
    out('refused: apply_not_confirmed (--confirm-project=<p> --confirm-database=<db>)');
    return 2;
  }
  // 3. Command inputs (before any client).
  if (command === 'snapshot') {
    if (a['confirm-migration-pause'] !== true) {
      out('refused: snapshot only while the server runs DEEP_TAROT_ACCESS_MODE=migration_pause (--confirm-migration-pause)');
      return 2;
    }
    if (typeof a.out !== 'string' || !a.out) {
      out('refused: --out=<plan.json> is required');
      return 2;
    }
  }
  let snapshotPath = '';
  if (command === 'snapshot') {
    const resolved = snapshotOutputPath(
      String(a.out),
      deps.snapshotRoot ?? tmpdir(),
      deps.realpath ?? realpathSync,
      (deps.cwd ?? (() => process.cwd()))(),
      deps.exists ?? existsSync,
    );
    if (!resolved.ok) {
      out(`refused: ${resolved.code}`);
      return 2;
    }
    snapshotPath = resolved.path;
  }
  let plan: MigrationPlan | null = null;
  if (command !== 'snapshot') {
    const planPath = typeof a.plan === 'string' ? a.plan : '';
    if (!planPath) {
      out('refused: --plan=<plan.json> is required');
      return 2;
    }
    try {
      plan = JSON.parse(read(planPath)) as MigrationPlan;
    } catch {
      out('refused: plan file unreadable');
      return 2;
    }
  }
  // 4. Only now an SDK client (unless a store is injected).
  let store = deps.store;
  let listBalances = deps.listBalances;
  let liveBalance = deps.liveBalance;
  if (!store) {
    const project = target.project;
    const database = target.database;
    const db = new Firestore({ projectId: project, databaseId: database });
    store = db as unknown as FirestoreLike;
    listBalances = () => firestoreBalances(db);
    liveBalance = async (identityKey: string) => {
      const id = createHash('sha256').update(identityKey).digest('hex');
      const snap = await db.collection('gemBalances').doc(id).get();
      const data = snap.data() as { ownerUserId?: unknown; balance?: unknown } | undefined;
      if (!snap.exists) return 0;
      if (data?.ownerUserId !== identityKey || typeof data.balance !== 'number') return null;
      return data.balance;
    };
  }
  const ledger = new DeepTarotPassLedger(store);

  if (command === 'snapshot') {
    const outPath = snapshotPath;
    if (!outPath || !listBalances) {
      out('refused: --out=<plan.json> is required');
      return 2;
    }
    const frozen = buildMigrationPlan(await listBalances(), now());
    try {
      write(outPath, JSON.stringify(frozen, null, 1), SNAPSHOT_WRITE_OPTIONS);
    } catch (error) {
      // Fixed code only (no path, no stack). Created in between (race) → `wx` refused it.
      out((error as { code?: unknown }).code === 'EEXIST' ? 'refused: snapshot_out_exists' : 'refused: snapshot_write_failed');
      return 2;
    }
    out(JSON.stringify({ snapshotAtMs: frozen.snapshotAtMs, checksum: frozen.checksum, ...frozen.summary }));
    return 0;
  }
  if (!plan) {
    out('refused: --plan=<plan.json> is required');
    return 2;
  }
  try {
    if (command === 'verify') {
      out(JSON.stringify(await verifyMigrationPlan(ledger, plan)));
      return 0;
    }
    const dryRun = a.apply !== true;
    if (command === 'apply' && !liveBalance) {
      out('refused: apply needs live balance verification');
      return 2;
    }
    const result = command === 'apply'
      ? await applyMigrationPlan(ledger, plan, now, { dryRun, liveBalance })
      : await rollbackMigrationPlan(ledger, plan, now, { dryRun });
    out(JSON.stringify({ command, dryRun, ...result }));
    return 0;
  } catch (error) {
    out(`refused: ${error instanceof Error ? error.message : 'migration_failed'}`);
    return 2;
  }
}
