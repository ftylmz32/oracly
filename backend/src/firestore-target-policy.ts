/**
 * W-09 / WP1 — central Firestore target policy (pure decision, no wiring).
 *
 * Decides which Firestore target (project, database, emulator host) a runtime
 * context may use, from EXPLICITLY passed inputs only. It never reads
 * `process.env`, never creates a Firestore / Storage client, never opens a
 * network connection, never reads credentials or files, never writes to the
 * environment or any global state, and never mutates its input. The same
 * input always yields the same, frozen decision.
 *
 * Not integrated yet (WP1): no existing client construction point calls this
 * module. `config.ts` (`firestoreDatabaseProblem`, `playQaIsolationProblem`,
 * `cloudRunAppEnvProblem`) stays the enforcing code until WP2 wires this in.
 *
 * SECURITY NOTE (rules L / M) — environment values are CLAIMS, not identity.
 * `APP_ENV`, `NODE_ENV`, `K_SERVICE`, `CLOUD_RUN_JOB`, `FIREBASE_PROJECT_ID`,
 * `FIRESTORE_DATABASE_ID` and `FIRESTORE_EMULATOR_HOST` can be set by anyone
 * who starts the process (a developer shell, a test, a mis-deployed job) and
 * can therefore be imitated. A decision of this policy is NOT a trusted
 * runtime identity and NOT an IAM authorization: it only refuses
 * combinations that are unsafe or contradictory. A local process that copies
 * the complete production (or QA) claim set is ALLOWED by this policy — that
 * is a documented limitation, not a protection (W09-LOCAL-NO-GATE stays open).
 * Real protection of live data still comes from IAM (which service account
 * may reach which database). This policy only narrows mistakes; it never
 * widens access.
 *
 * Contexts: local_development, unit_test, integration_test, emulator,
 * mutation_test (all "local": emulator only), qa, production (Cloud Run
 * services only), staging (fail-closed: no approved staging Firestore target
 * yet), maintenance (fail-closed: no live maintenance exception in this round).
 *
 * EXACT DUAL PRODUCTION CLAIM (PO D-150 P2-2, PO D-151 PROD-ALIAS) —
 * production and qa contexts only. A live target is accepted only when BOTH
 * RAW values are byte-for-byte `production`: APP_ENV === 'production' AND
 * NODE_ENV === 'production' (positive raw-string check in `resolveCloud`; no
 * trim, no lowercasing, no alias). One production claim is not enough, and no
 * other spelling is turned into production by normalisation: `prod`,
 * `Production`, `PRODUCTION`, ` production`, `production ` (any leading or
 * trailing whitespace) are refused. This is deliberately STRICTER than
 * config.ts parseEnv (:787-792), which trims, lowercases and accepts `prod`
 * (WP2-DEP-ENV-PARITY: intentional semantic difference). Refusal codes, in
 * this fixed order (APP_ENV examined before NODE_ENV in the first two steps):
 *  - a blank value (empty after trim)            -> app_env_blank / node_env_blank
 *  - an unrecognised value, which in a live context also covers every value
 *    that is production only after trim / lowercasing or via the alias
 *    `prod` (no new code; same step and code as e.g. `banana`)
 *                                                -> app_env_unrecognized / node_env_unrecognized
 *  - any present claim that is not production    -> env_claim_conflict
 *    (development / dev / local / test, or staging / stage, still recognised
 *    with trim + lowercase: they are refused either way), even when the
 *    other variable is absent: a contradicting value outranks a missing one
 *  - otherwise one or both claims absent         -> env_claim_missing
 * Two exact production values are still only CLAIMS (rules L / M): they are
 * not a trusted runtime identity or IAM evidence, a full imitation stays
 * ALLOWED (L01 / L02), and IAM plus W09-LOCAL-NO-GATE stay open. Local and
 * emulator contexts are NOT subject to this rule: they keep the trim +
 * lowercase classification (A15, A16, A22, A24) and keep refusing any
 * production / staging claim, in any spelling, as env_claim_conflict.
 *
 * Staging (PO D-149, A09): a `staging` / `stage` claim in APP_ENV or NODE_ENV
 * is refused for BOTH Cloud Run services — there is no QA staging exception.
 * A QA target is accepted only under the locked contract: service
 * `oracly-api-play-qa`, both raw env values exactly `production` (exact dual
 * rule above), the
 * live project and the explicit `oracly-play-qa` database. This module does
 * NOT claim that the live QA service matches that contract (separate
 * verification before WP2). A Cloud Run revision TAG named `staging`
 * (deploy-cloud-run.sh:19 `REVISION_TAG`) is a different concept: a tag only
 * adds a URL to a revision of the same service, it does not change K_SERVICE
 * or APP_ENV, so it can never select another target here (rule N). There is
 * no revision-tag input: a `revisionTag` field is refused as an unknown field
 * and carries no authority.
 *
 * UNTRUSTED OBJECTS — the input may be any JavaScript object, including a
 * Proxy. Reading it (prototype, own keys, own property descriptors) runs the
 * Proxy's traps, i.e. CALLER CODE, inside this function; that code may have
 * side effects this module cannot prevent. The purity guarantee above holds
 * for this module's own behaviour, not for traps the caller supplies. What
 * this module does guarantee: each reflective read happens exactly once per
 * key (a snapshot, so a trap cannot answer differently later), getters are
 * never invoked, a throwing or revoked Proxy yields the stable code
 * `input_invalid`, and the thrown value is discarded unread (no message is
 * exported). Only those built-in reflective reads are guarded; the policy's
 * own logic is not wrapped, so a programming error in it still throws.
 * NON-TERMINATION (documented risk, not solved here): a trap that never
 * returns (an endless loop, a blocking wait) blocks this synchronous call
 * forever. The module cannot bound caller code and deliberately adds no
 * timeout, worker or async machinery. Such a trap can never produce an
 * `ok: true` decision (fail-closed holds: no decision at all), but it is an
 * availability risk. Callers (WP2) must therefore pass a plain object they
 * build themselves from their own environment snapshot, never an object or
 * Proxy received from elsewhere.
 * Arrays are refused as `input_invalid` whatever their prototype (also an
 * array re-parented to `Object.prototype` or `null`, and a Proxy of an
 * array), before any key is read.
 *
 * Loopback (rule E) is validated by ADDRESS SHAPE only. `localhost` is
 * resolved later by the OS (DNS / hosts file) and may not mean 127.0.0.1;
 * nothing here proves that a Firestore emulator (rather than another
 * program) listens on the port, or that it is the `demo-oracly` emulator.
 *
 * WP3 cache-identity / TOCTOU contract (documented, not implemented here):
 *  - The only cache key a client factory may use is
 *    `decision.target.cacheIdentity` of an `ok: true` decision returned by
 *    `resolveFirestoreTarget`. No function that builds an identity from
 *    unvalidated parts is exported.
 *  - The decision is made from a snapshot. Between the decision and SDK
 *    client construction the environment can change, and the Firestore SDK
 *    reads `FIRESTORE_EMULATOR_HOST` (and project defaults / ADC) on its own.
 *    WP3 must build the client only from the decision's target, pass project
 *    and database explicitly, and fail closed if the environment the SDK
 *    would read no longer matches the decision (emulator host present for a
 *    live target, absent or different for an emulator target).
 *
 * Out of scope (documented for WP4): Firebase Auth. PO decision: deleting a
 * real Firebase Auth user from the QA environment is fully forbidden; there
 * is no test-UID allowlist exception for live Auth deletion. Nothing here
 * grants any Auth (or Storage) access.
 *
 * There is no bypass input (rule P): unknown input fields are refused.
 */
// Side-effect-free import: reading-billing-qa.ts has no imports and only
// declares constants and pure functions.
import {
  IOS_REVIEW_DATABASE_ID,
  IOS_REVIEW_SERVICE,
  PLAY_QA_DATABASE_ID,
  PLAY_QA_SERVICE,
  expectedSandboxDatabaseFor,
  isSandboxLedgerService,
} from './reading/reading-billing-qa.js';

export { IOS_REVIEW_DATABASE_ID, IOS_REVIEW_SERVICE, PLAY_QA_DATABASE_ID, PLAY_QA_SERVICE };

/**
 * Production Cloud Run service name. Taken from verified code, not invented:
 * backend/scripts/deploy-cloud-run.sh:12 (`SERVICE` default `oracly-api`),
 * reading-billing-qa.ts:34 (deterministic host `oracly-api-<project number>`),
 * reading/ios-release-worker.ts:10 (stable origin `oracly-api-…`).
 */
export const PRODUCTION_SERVICE = 'oracly-api';

/**
 * The one live Firebase / GCP project. Production and Play QA Firestore
 * databases live in the SAME project (account/deletion-reconcile-cli.ts:5),
 * so the project alone never proves the target. Sources:
 * backend/scripts/deploy-cloud-run.sh:11,20, backend/README.md:31,
 * reading-billing-qa.ts:8,32.
 */
export const LIVE_PROJECT_ID = 'oracly-7f613';

/**
 * Production database. config.ts:438 resolves an unset / blank
 * FIRESTORE_DATABASE_ID to this value and deploy-cloud-run.sh does not set
 * it, so the production service reaches it implicitly today.
 */
export const PRODUCTION_DATABASE_ID = '(default)';

/** Approved emulator projects (backend/emulator/*.test.ts use `demo-oracly`). */
export const APPROVED_EMULATOR_PROJECTS: readonly string[] = Object.freeze(['demo-oracly']);

export const FIRESTORE_RUNTIME_CONTEXTS = Object.freeze([
  'local_development',
  'unit_test',
  'integration_test',
  'emulator',
  'mutation_test',
  'qa',
  'staging',
  'production',
  'maintenance',
] as const);

export type FirestoreRuntimeContext = (typeof FIRESTORE_RUNTIME_CONTEXTS)[number];

/**
 * Stable refusal codes (rule O). A code never carries an input value, a
 * project, a database or a host — only which rule refused.
 */
export const FIRESTORE_TARGET_ERROR_CODES = Object.freeze([
  'input_invalid',
  'input_unknown_field',
  'context_missing',
  'context_unknown',
  'cloud_run_claim_blank',
  'cloud_run_emulator_host_present',
  'staging_target_unapproved',
  'maintenance_live_access_unapproved',
  'app_env_blank',
  'app_env_unrecognized',
  'node_env_blank',
  'node_env_unrecognized',
  'env_claim_missing',
  'env_claim_conflict',
  'context_cloud_run_conflict',
  'cloud_run_service_missing',
  'cloud_run_job_unsupported',
  'service_unknown',
  'service_context_mismatch',
  'project_missing',
  'project_invalid',
  'project_mismatch',
  'database_missing',
  'database_invalid',
  'database_mismatch',
  'production_rejects_qa_database',
  'qa_rejects_production_database',
  'live_target_forbidden_in_context',
  'demo_project_requires_emulator',
  'emulator_host_missing',
  'emulator_host_invalid',
  'emulator_host_not_loopback',
  'emulator_port_invalid',
  'emulator_project_not_demo',
  'emulator_project_unapproved',
  'emulator_database_missing',
] as const);

export type FirestoreTargetErrorCode = (typeof FIRESTORE_TARGET_ERROR_CODES)[number];

/**
 * Explicit inputs. The caller copies raw values (typically from its own
 * environment snapshot); the policy never looks them up itself.
 * `null`, `undefined` and a missing key all mean "absent": an own data
 * property whose value is explicitly `undefined` is treated exactly like a
 * missing key (so `{ appEnv: env.APP_ENV }` with APP_ENV unset is "absent",
 * not `input_invalid`). Absent is never "production" (dual rule above).
 */
export type FirestoreTargetInput = {
  /** Declared runtime context (one of FIRESTORE_RUNTIME_CONTEXTS, exact). */
  readonly context: string | null | undefined;
  /** Raw APP_ENV. */
  readonly appEnv?: string | null;
  /** Raw NODE_ENV. */
  readonly nodeEnv?: string | null;
  /** Raw K_SERVICE (set by Cloud Run on every service). */
  readonly cloudRunService?: string | null;
  /** Raw CLOUD_RUN_JOB (set by Cloud Run on every job). */
  readonly cloudRunJob?: string | null;
  /** Raw FIREBASE_PROJECT_ID. */
  readonly projectId?: string | null;
  /** Raw FIRESTORE_DATABASE_ID. */
  readonly databaseId?: string | null;
  /** Raw FIRESTORE_EMULATOR_HOST (an empty string counts as present). */
  readonly emulatorHost?: string | null;
};

export type FirestoreTarget = Readonly<{
  context: FirestoreRuntimeContext;
  projectId: string;
  databaseId: string;
  /** `production_implicit_default`: production service with the database
   * unset, resolved to `(default)` exactly as config.ts:438 does today. */
  databaseSource: 'explicit' | 'production_implicit_default';
  /** Validated loopback `host:port`, or null for a live target. */
  emulatorHost: string | null;
  /** WP3 client-cache key: context + project + database + emulator target.
   * Only ever produced for an allowed decision (see the WP3 contract above). */
  cacheIdentity: string;
}>;

export type FirestoreTargetDecision =
  | Readonly<{ ok: true; target: FirestoreTarget }>
  | Readonly<{ ok: false; code: FirestoreTargetErrorCode }>;

const INPUT_FIELDS = [
  'context',
  'appEnv',
  'nodeEnv',
  'cloudRunService',
  'cloudRunJob',
  'projectId',
  'databaseId',
  'emulatorHost',
] as const;
type InputField = (typeof INPUT_FIELDS)[number];
type RawValues = { [K in InputField]: string | null };

const INPUT_FIELD_SET: ReadonlySet<string> = new Set(INPUT_FIELDS);
const CONTEXT_SET: ReadonlySet<string> = new Set(FIRESTORE_RUNTIME_CONTEXTS);
const LOCAL_CONTEXTS: ReadonlySet<string> = new Set([
  'local_development',
  'unit_test',
  'integration_test',
  'emulator',
  'mutation_test',
]);
const APPROVED_EMULATOR_PROJECT_SET: ReadonlySet<string> = new Set(APPROVED_EMULATOR_PROJECTS);
/** Bounded work on hostile input; no real value comes near this. A value of
 * exactly 256 UTF-16 code units is still read; 257 is `input_invalid`. */
const MAX_INPUT_LENGTH = 256;

/** Same names and trim + lowercase rule as config.ts:704,706 / parseEnv :787-792
 * (duplicated: config.ts does not export them and is not imported here).
 * Used as-is for local / emulator contexts. In production / qa contexts only
 * EXACT_PRODUCTION_ENV is production (see classifyLiveEnv, PO D-151). */
const PRODUCTION_ENV_NAMES: ReadonlySet<string> = new Set(['production', 'prod']);
const STAGING_ENV_NAMES: ReadonlySet<string> = new Set(['staging', 'stage']);
const UNLOCKED_ENV_NAMES: ReadonlySet<string> = new Set(['development', 'dev', 'test', 'local']);
/** PO D-151: the only raw APP_ENV / NODE_ENV value a live context accepts. */
const EXACT_PRODUCTION_ENV = 'production';

/** GCP project id shape: 6-30 chars, lowercase letter first, no trailing hyphen. */
const PROJECT_ID_SHAPE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
/** Firestore database id: `(default)` or 4-63 chars [a-z0-9-], letter first. */
const DATABASE_ID_SHAPE = /^(?:\(default\)|[a-z][a-z0-9-]{2,61}[a-z0-9])$/;

/** Rule E. Exactly one of three loopback spellings, then `:` and a decimal
 * port. Same three hosts as backend/emulator/*.test.ts (e.g.
 * reading-transaction-f15.test.ts:63), but stricter on the port. Shape only:
 * see the loopback note in the module header. */
const APPROVED_LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})$/;
/** A well-formed `host:port` that is NOT an approved loopback spelling. */
const HOST_PORT_SHAPE = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\]):[0-9]{1,5}$/;
/** Length gate before any pattern runs: 64 UTF-16 code units still reach
 * the shape checks, 65 is `emulator_host_invalid`. No approved loopback
 * spelling comes near it (longest: `[::1]:65535`, 11), so the gate only
 * bounds work on hostile values. */
const EMULATOR_HOST_MAX_LENGTH = 64;
const MAX_PORT = 65535;

type EnvClaim = 'absent' | 'production' | 'staging' | 'unlocked';

function refuse(code: FirestoreTargetErrorCode): FirestoreTargetDecision {
  return Object.freeze({ ok: false as const, code });
}

/**
 * Deterministic, injective cache identity (JSON array of strings): two
 * targets share an identity only if context, project, database and emulator
 * target are all equal. `live` and `emulator:<host:port>` cannot collide.
 * `localhost` and `127.0.0.1` stay distinct (no DNS assumption).
 * Module-private on purpose: it is only ever applied to values that
 * `resolveFirestoreTarget` has already validated (WP3 contract).
 */
function cacheIdentityOf(
  context: FirestoreRuntimeContext,
  projectId: string,
  databaseId: string,
  emulatorHost: string | null,
): string {
  return JSON.stringify([
    'firestore-target/v1',
    context,
    projectId,
    databaseId,
    emulatorHost === null ? 'live' : `emulator:${emulatorHost}`,
  ]);
}

function allow(
  context: FirestoreRuntimeContext,
  projectId: string,
  databaseId: string,
  databaseSource: FirestoreTarget['databaseSource'],
  emulatorHost: string | null,
): FirestoreTargetDecision {
  const target: FirestoreTarget = Object.freeze({
    context,
    projectId,
    databaseId,
    databaseSource,
    emulatorHost,
    cacheIdentity: cacheIdentityOf(context, projectId, databaseId, emulatorHost),
  });
  return Object.freeze({ ok: true as const, target });
}

/** Result of a guarded reflective read that threw. Never exported. */
const READ_FAILED: unique symbol = Symbol('firestore-target-read-failed');

/**
 * Runs exactly ONE built-in reflective operation on the caller's object. For a
 * Proxy that operation runs a trap (caller code), which may throw anything,
 * and a revoked Proxy throws a TypeError. Any throw becomes READ_FAILED; the
 * thrown value is never bound, read or exported. Callers pass only a single
 * built-in call, so this module's own logic is never inside the try.
 */
function guardedRead<T>(read: () => T): T | typeof READ_FAILED {
  try {
    return read();
  } catch {
    return READ_FAILED;
  }
}

/** Snapshots own data properties: each reflective read happens once.
 * Non-objects, arrays, revoked or throwing Proxies, non-plain prototypes,
 * unknown or symbol keys, accessors (never invoked), non-string values and
 * oversized values are refused. */
function readInput(input: unknown): RawValues | FirestoreTargetErrorCode {
  if (typeof input !== 'object' || input === null) return 'input_invalid';
  const object: object = input;
  // Arrays first, independent of the prototype check below: an array
  // re-parented to Object.prototype / null (or a Proxy of an array whose
  // getPrototypeOf trap answers Object.prototype) would otherwise pass that
  // check and fall through to `input_unknown_field` via its own `length` key.
  // READ_FAILED (revoked Proxy) is refused explicitly, not via truthiness.
  const isArray = guardedRead(() => Array.isArray(object));
  if (isArray === READ_FAILED || isArray) return 'input_invalid';
  const proto = guardedRead((): unknown => Object.getPrototypeOf(object));
  if (proto === READ_FAILED) return 'input_invalid';
  if (proto !== Object.prototype && proto !== null) return 'input_invalid';
  // The engine returns a fresh array (duplicate keys from a Proxy trap already
  // throw there), so a trap cannot change the key list while we iterate it.
  const keys = guardedRead(() => Reflect.ownKeys(object));
  if (keys === READ_FAILED) return 'input_invalid';
  const values: RawValues = {
    context: null,
    appEnv: null,
    nodeEnv: null,
    cloudRunService: null,
    cloudRunJob: null,
    projectId: null,
    databaseId: null,
    emulatorHost: null,
  };
  for (const key of keys) {
    if (typeof key !== 'string' || !INPUT_FIELD_SET.has(key)) return 'input_unknown_field';
    // One read per key. The engine copies the trap's answer into a fresh
    // descriptor object, so reading `.value` below runs no caller code and a
    // getter is never called. `Object.hasOwn` (not `in`): an accessor
    // descriptor has no own `value`, and an inherited `value` (a polluted
    // Object.prototype) must not make it look like a data property.
    // DEFENCE LAYER, NOT TESTED (PO D-151 §3): the descriptor is always a fresh
    // ordinary object built by this realm's FromPropertyDescriptor with
    // %Object.prototype% as its prototype (a Proxy trap's own return value is
    // normalised through ToPropertyDescriptor first and never reaches here).
    // `Object.hasOwn` and `in` can therefore only differ when this realm's
    // Object.prototype carries a `value` property, which no test may create
    // (global prototype mutation). Kept as a hardening layer on purpose.
    const descriptor = guardedRead(() => Object.getOwnPropertyDescriptor(object, key));
    if (descriptor === READ_FAILED || descriptor === undefined || !Object.hasOwn(descriptor, 'value')) {
      return 'input_invalid';
    }
    const value: unknown = descriptor.value;
    // Explicit `undefined` and `null` mean "absent" (see FirestoreTargetInput).
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' || value.length > MAX_INPUT_LENGTH) return 'input_invalid';
    values[key as InputField] = value;
  }
  return values;
}

/** Same trimming as config.ts `nonEmpty` (:905-908). */
function trimmedOrNull(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function classifyEnv(raw: string | null): EnvClaim | 'blank' | 'unrecognized' {
  if (raw === null) return 'absent';
  const name = raw.trim().toLowerCase();
  if (name === '') return 'blank';
  if (PRODUCTION_ENV_NAMES.has(name)) return 'production';
  if (STAGING_ENV_NAMES.has(name)) return 'staging';
  if (UNLOCKED_ENV_NAMES.has(name)) return 'unlocked';
  return 'unrecognized';
}

/**
 * Production / qa contexts (PO D-151). Identical to classifyEnv except that a
 * value is production only when the RAW string is exactly `production`; a
 * value that classifyEnv would turn into production by trimming, lowercasing
 * or the alias `prod` is 'unrecognized' here (existing code, no new one).
 * Staging / unlocked / blank keep the classifyEnv result: those are refused
 * in a live context anyway, so normalising them never widens acceptance.
 */
function classifyLiveEnv(raw: string | null): EnvClaim | 'blank' | 'unrecognized' {
  const claim = classifyEnv(raw);
  if (claim !== 'production') return claim;
  return raw === EXACT_PRODUCTION_ENV ? 'production' : 'unrecognized';
}

function emulatorHostProblem(raw: string): FirestoreTargetErrorCode | null {
  if (raw.length === 0 || raw.length > EMULATOR_HOST_MAX_LENGTH) return 'emulator_host_invalid';
  const match = APPROVED_LOOPBACK.exec(raw);
  if (match === null) {
    return HOST_PORT_SHAPE.test(raw) ? 'emulator_host_not_loopback' : 'emulator_host_invalid';
  }
  const port = match[2] ?? '';
  if (port.startsWith('0') || Number(port) > MAX_PORT) return 'emulator_port_invalid';
  return null;
}

/** Local contexts: never Cloud Run, never a locked env claim, emulator only. */
function resolveLocal(
  context: FirestoreRuntimeContext,
  raw: RawValues,
  onCloudRun: boolean,
  appEnv: EnvClaim,
  nodeEnv: EnvClaim,
): FirestoreTargetDecision {
  if (onCloudRun) return refuse('context_cloud_run_conflict');
  const locked = (claim: EnvClaim) => claim === 'production' || claim === 'staging';
  if (locked(appEnv) || locked(nodeEnv)) return refuse('env_claim_conflict');
  const project = trimmedOrNull(raw.projectId);
  if (raw.emulatorHost === null) {
    if (context === 'emulator') return refuse('emulator_host_missing');
    if (project !== null && project.startsWith('demo-')) return refuse('demo_project_requires_emulator');
    // No emulator host means an SDK would fall back to live defaults (ADC
    // project, `(default)` database), so this is a live target even when no
    // project is named. The code names the rule, not a concrete target.
    return refuse('live_target_forbidden_in_context');
  }
  const hostProblem = emulatorHostProblem(raw.emulatorHost);
  if (hostProblem !== null) return refuse(hostProblem);
  if (project === null) return refuse('project_missing');
  if (!PROJECT_ID_SHAPE.test(project)) return refuse('project_invalid');
  if (!project.startsWith('demo-')) return refuse('emulator_project_not_demo');
  if (!APPROVED_EMULATOR_PROJECT_SET.has(project)) return refuse('emulator_project_unapproved');
  const database = trimmedOrNull(raw.databaseId);
  if (database === null) return refuse('emulator_database_missing');
  if (!DATABASE_ID_SHAPE.test(database)) return refuse('database_invalid');
  return allow(context, project, database, 'explicit', raw.emulatorHost);
}

/**
 * Code for a production / qa env claim pair whose raw values are NOT both
 * exactly `production` (only called after the positive raw check failed).
 * Claims come from classifyLiveEnv, so blank / unrecognised / non-exact
 * production spellings never reach here. It selects the code only; it never
 * allows. A present non-production claim contradicts a
 * live service and outranks a missing one:
 *  - unlocked (development / dev / test / local) in either variable;
 *  - staging / stage in either variable: PO D-149 (A09) — no QA staging
 *    exception — and rule N — APP_ENV=staging is never "production"; a
 *    revision tag does not change K_SERVICE or APP_ENV;
 *  -> env_claim_conflict. Otherwise at least one claim is absent (the
 *  remaining EnvClaim value) -> env_claim_missing.
 */
function envClaimRefusal(appEnv: EnvClaim, nodeEnv: EnvClaim): FirestoreTargetErrorCode {
  const contradicts = (claim: EnvClaim) => claim === 'unlocked' || claim === 'staging';
  if (contradicts(appEnv) || contradicts(nodeEnv)) return 'env_claim_conflict';
  return 'env_claim_missing';
}

/** Cloud Run service contexts: exact service <-> database pairing (rules H, I, J). */
function resolveCloud(
  context: 'production' | 'qa',
  raw: RawValues,
  service: string | null,
  job: string | null,
  appEnv: EnvClaim,
  nodeEnv: EnvClaim,
): FirestoreTargetDecision {
  if (job !== null) return refuse('cloud_run_job_unsupported');
  if (service === null) return refuse('cloud_run_service_missing');
  if (context === 'production') {
    if (isSandboxLedgerService(service)) return refuse('service_context_mismatch');
    if (service !== PRODUCTION_SERVICE) return refuse('service_unknown');
  } else {
    if (service === PRODUCTION_SERVICE) return refuse('service_context_mismatch');
    if (!isSandboxLedgerService(service)) return refuse('service_unknown');
  }

  // Exact dual production claim (PO D-150 P2-2, PO D-151) for BOTH services:
  // an explicit, positive check of each RAW value on its own (no trim, no
  // lowercasing, no alias). This is the gate; nothing below runs unless the
  // raw APP_ENV and the raw NODE_ENV are both exactly `production`. The
  // classified claims only select the refusal code. (Blank, unrecognised and
  // non-exact production spellings were already refused in
  // resolveFirestoreTarget via classifyLiveEnv.)
  if (raw.appEnv !== EXACT_PRODUCTION_ENV || raw.nodeEnv !== EXACT_PRODUCTION_ENV) {
    return refuse(envClaimRefusal(appEnv, nodeEnv));
  }
  // Verified above, not assumed: raw APP_ENV === 'production' && raw NODE_ENV === 'production'.

  const project = trimmedOrNull(raw.projectId);
  if (project === null) return refuse('project_missing');
  if (!PROJECT_ID_SHAPE.test(project)) return refuse('project_invalid');
  if (project !== LIVE_PROJECT_ID) return refuse('project_mismatch');

  const database = trimmedOrNull(raw.databaseId);
  if (context === 'production') {
    if (database === null) {
      return allow(context, project, PRODUCTION_DATABASE_ID, 'production_implicit_default', null);
    }
    if (!DATABASE_ID_SHAPE.test(database)) return refuse('database_invalid');
    if (database === PLAY_QA_DATABASE_ID || database === IOS_REVIEW_DATABASE_ID) {
      return refuse('production_rejects_qa_database');
    }
    if (database !== PRODUCTION_DATABASE_ID) return refuse('database_mismatch');
    return allow(context, project, database, 'explicit', null);
  }
  // QA / isolated review services must name their own paired database.
  if (database === null) return refuse('database_missing');
  if (!DATABASE_ID_SHAPE.test(database)) return refuse('database_invalid');
  if (database === PRODUCTION_DATABASE_ID) return refuse('qa_rejects_production_database');
  if (database !== expectedSandboxDatabaseFor(service)) return refuse('database_mismatch');
  return allow(context, project, database, 'explicit', null);
}

/**
 * The single decision function. Evaluation order is fixed (first matching
 * refusal wins), so the code for a given input is stable:
 *  1. input shape and fields (no bypass fields; Proxy-safe snapshot);
 *  2. context declared and known (rule A);
 *  3. blank Cloud Run claim; Cloud Run + FIRESTORE_EMULATOR_HOST (rule G);
 *  4. staging and maintenance are fail-closed (PO decisions, rule K);
 *  5. APP_ENV / NODE_ENV must be recognisable (rule A, M); in production / qa
 *     a non-exact production spelling is unrecognisable (D-151);
 *  6. local contexts: emulator only (rules B, C, D, E, F);
 *     production / qa: exact service, BOTH raw env values exactly
 *     `production` (D-150, D-151; no staging claim), project, database
 *     (rules H-K, N, Q).
 */
export function resolveFirestoreTarget(input: FirestoreTargetInput): FirestoreTargetDecision {
  const raw = readInput(input as unknown);
  if (typeof raw === 'string') return refuse(raw);

  const declared = raw.context;
  if (declared === null || declared.trim() === '') return refuse('context_missing');
  if (!CONTEXT_SET.has(declared)) return refuse('context_unknown');
  const context = declared as FirestoreRuntimeContext;

  if (raw.cloudRunService !== null && raw.cloudRunService.trim() === '') return refuse('cloud_run_claim_blank');
  if (raw.cloudRunJob !== null && raw.cloudRunJob.trim() === '') return refuse('cloud_run_claim_blank');
  const service = trimmedOrNull(raw.cloudRunService);
  const job = trimmedOrNull(raw.cloudRunJob);
  const onCloudRun = service !== null || job !== null;
  if (onCloudRun && raw.emulatorHost !== null) return refuse('cloud_run_emulator_host_present');

  if (context === 'staging') return refuse('staging_target_unapproved');
  if (context === 'maintenance') return refuse('maintenance_live_access_unapproved');

  // Live contexts classify strictly (PO D-151): a non-exact production
  // spelling is unrecognised there. Local contexts keep the normalisation.
  const classify = context === 'production' || context === 'qa' ? classifyLiveEnv : classifyEnv;
  const appEnv = classify(raw.appEnv);
  if (appEnv === 'blank') return refuse('app_env_blank');
  if (appEnv === 'unrecognized') return refuse('app_env_unrecognized');
  const nodeEnv = classify(raw.nodeEnv);
  if (nodeEnv === 'blank') return refuse('node_env_blank');
  if (nodeEnv === 'unrecognized') return refuse('node_env_unrecognized');

  if (LOCAL_CONTEXTS.has(context)) return resolveLocal(context, raw, onCloudRun, appEnv, nodeEnv);
  if (context === 'production' || context === 'qa') {
    return resolveCloud(context, raw, service, job, appEnv, nodeEnv);
  }
  // Unreachable today: CONTEXT_SET (checked above) holds exactly the five
  // local contexts, staging, maintenance, production and qa, and each one is
  // handled above. Kept as a fail-closed defence in case a context is added
  // to FIRESTORE_RUNTIME_CONTEXTS without a branch. Documented COVERAGE
  // EXCEPTION: no test can reach it; do not remove it to raise coverage.
  return refuse('context_unknown');
}
