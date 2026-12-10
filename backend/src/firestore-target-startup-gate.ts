/**
 * W-09 / WP2 — Firestore startup gate (M1; design d156 §2, d161 §6, d162 R11).
 *
 * Binds the WP1 target policy (firestore-target-policy.ts, FROZEN, unchanged)
 * to the real server entry point (index.ts). index.ts reads a raw snapshot of
 * eight environment keys after loadEnvFile() and before loadConfig(); after
 * loadConfig() it calls assertFirestoreStartupTarget() with a second snapshot
 * read inline. Only when the gate accepts may createProductionReadingWiring()
 * (the first SDK client) run. A refusal is a synchronous throw at the top
 * level of the ESM entry point: no SDK client, no buildServer, no listener.
 *
 * Fixed check order (Karar 08):
 *  0. config gates inside loadConfig (G10E etc.) — before this module runs;
 *  1. WP1 decision on snapshot S0 with the derived context;
 *  2. GOOGLE_CLOUD_UNIVERSE_DOMAIN present in S0 (empty counts) → refuse;
 *  3. any of the eight keys differs between S0 and S1 → refuse;
 *  4. the SDK target the process will use (config) equals the decision.
 *
 * The decision itself is pure (snapshots are parameters), the module never
 * logs, never writes to the environment and never builds an SDK client. A
 * refusal message is exactly `firestore_target:<code>` with a code from a
 * closed list (36 WP1 codes + 3 gate codes); anything else becomes
 * `firestore_target:firestore_target_gate_invariant`. No value, field name,
 * context or cause is attached.
 *
 * WP3 registration (D-196 E1, D-197): an accepted target is REGISTERED for
 * the client factory only when (a) both snapshots were produced by
 * readFirestoreEnvSnapshot from the real `process.env` object (identity
 * check only — the module never reads process.env values on its own; a
 * caller-built object, copy or Proxy never registers), (b) the config is
 * frozen (loadConfig freezes its result) and (c) no target was registered
 * before in this process (one-shot, first wins). Any other accepted call only
 * returns the decision and registers nothing. The factory accepts only the
 * registered target and, right before every construction, passes a LIVE
 * snapshot (read with readFirestoreEnvSnapshot) to constructionEnvMatches
 * (TOCTOU); the factory never names an environment key itself. There is no
 * reset and no setter.
 *
 * SECURITY NOTE: environment values are claims, not identity (WP1 header,
 * rules L / M). A local process that copies the full production claim set is
 * accepted by the policy (documented limitation; IAM stays the real control).
 */
import type { AppConfig } from './config.js';
import {
  FIRESTORE_TARGET_ERROR_CODES,
  IOS_REVIEW_SERVICE,
  PLAY_QA_SERVICE,
  resolveFirestoreTarget,
  type FirestoreRuntimeContext,
  type FirestoreTarget,
  type FirestoreTargetInput,
} from './firestore-target-policy.js';

/** K-10 positive runtime marker. Written by index.ts (never by this module). */
export const FIRESTORE_GATE_ACCEPTED_LINE =
  '{"severity":"INFO","event":"firestore_target_gate_accepted","gate":"oracly-wp2","schema":1}';

/** The eight raw keys the gate reads (Karar 07). */
export const FIRESTORE_ENV_SNAPSHOT_KEYS = Object.freeze([
  'APP_ENV',
  'NODE_ENV',
  'K_SERVICE',
  'CLOUD_RUN_JOB',
  'FIREBASE_PROJECT_ID',
  'FIRESTORE_DATABASE_ID',
  'FIRESTORE_EMULATOR_HOST',
  'GOOGLE_CLOUD_UNIVERSE_DOMAIN',
] as const);

export type FirestoreEnvSnapshot = Readonly<{
  APP_ENV: string | undefined;
  NODE_ENV: string | undefined;
  K_SERVICE: string | undefined;
  CLOUD_RUN_JOB: string | undefined;
  FIREBASE_PROJECT_ID: string | undefined;
  FIRESTORE_DATABASE_ID: string | undefined;
  FIRESTORE_EMULATOR_HOST: string | undefined;
  GOOGLE_CLOUD_UNIVERSE_DOMAIN: string | undefined;
}>;

export type FirestoreGateConfig = Pick<
  AppConfig,
  'firebaseProjectId' | 'firestoreDatabaseId' | 'playQaService' | 'appEnv' | 'entitlementDurableRequired'
> & { iosReviewService?: boolean };

const STARTUP_REJECTION_CODES: readonly string[] = Object.freeze([
  ...FIRESTORE_TARGET_ERROR_CODES,
  'sdk_target_mismatch',
  'env_snapshot_changed',
  'universe_domain_present',
]);

function fail(code: unknown): never {
  const known = typeof code === 'string' && STARTUP_REJECTION_CODES.includes(code);
  throw new Error('firestore_target:' + (known ? code : 'firestore_target_gate_invariant'));
}

/**
 * Named reads only (no spread / keys / JSON copy): exactly eight `get`s, the
 * same case-insensitive Windows lookup the SDK uses. Values are kept raw
 * (no trim; '' stays ''). Frozen plain object.
 */
export function readFirestoreEnvSnapshot(env: NodeJS.ProcessEnv): FirestoreEnvSnapshot {
  const snapshot = Object.freeze({
    APP_ENV: env.APP_ENV,
    NODE_ENV: env.NODE_ENV,
    K_SERVICE: env.K_SERVICE,
    CLOUD_RUN_JOB: env.CLOUD_RUN_JOB,
    FIREBASE_PROJECT_ID: env.FIREBASE_PROJECT_ID,
    FIRESTORE_DATABASE_ID: env.FIRESTORE_DATABASE_ID,
    FIRESTORE_EMULATOR_HOST: env.FIRESTORE_EMULATOR_HOST,
    GOOGLE_CLOUD_UNIVERSE_DOMAIN: env.GOOGLE_CLOUD_UNIVERSE_DOMAIN,
  });
  // Identity only: the real process environment object, read by this module.
  if (env === process.env) processEnvSnapshots.add(snapshot);
  return snapshot;
}

/** Snapshots this module read from the real process.env object. Never exported. */
const processEnvSnapshots = new WeakSet<object>();

function sameSnapshot(a: FirestoreEnvSnapshot, b: FirestoreEnvSnapshot): boolean {
  return (
    a.APP_ENV === b.APP_ENV &&
    a.NODE_ENV === b.NODE_ENV &&
    a.K_SERVICE === b.K_SERVICE &&
    a.CLOUD_RUN_JOB === b.CLOUD_RUN_JOB &&
    a.FIREBASE_PROJECT_ID === b.FIREBASE_PROJECT_ID &&
    a.FIRESTORE_DATABASE_ID === b.FIRESTORE_DATABASE_ID &&
    a.FIRESTORE_EMULATOR_HOST === b.FIRESTORE_EMULATOR_HOST &&
    a.GOOGLE_CLOUD_UNIVERSE_DOMAIN === b.GOOGLE_CLOUD_UNIVERSE_DOMAIN
  );
}

/**
 * Karar 02 (Option A): no K_SERVICE and no CLOUD_RUN_JOB → local_development;
 * otherwise Cloud Run: K_SERVICE (trimmed) equal to the Play QA service → qa,
 * anything else (unknown service, blank values, job only) → production, where
 * WP1 refuses it with its own code. Blank counts as defined.
 */
export function deriveFirestoreStartupContext(snapshot: FirestoreEnvSnapshot): FirestoreRuntimeContext {
  if (snapshot.K_SERVICE === undefined && snapshot.CLOUD_RUN_JOB === undefined) return 'local_development';
  const service = snapshot.K_SERVICE?.trim();
  if (service === PLAY_QA_SERVICE || service === IOS_REVIEW_SERVICE) return 'qa';
  return 'production';
}

/** A fresh plain eight-field literal for the WP1 policy (never AppConfig values). */
export function firestoreTargetInputFor(snapshot: FirestoreEnvSnapshot): FirestoreTargetInput {
  return {
    context: deriveFirestoreStartupContext(snapshot),
    appEnv: snapshot.APP_ENV,
    nodeEnv: snapshot.NODE_ENV,
    cloudRunService: snapshot.K_SERVICE,
    cloudRunJob: snapshot.CLOUD_RUN_JOB,
    projectId: snapshot.FIREBASE_PROJECT_ID,
    databaseId: snapshot.FIRESTORE_DATABASE_ID,
    emulatorHost: snapshot.FIRESTORE_EMULATOR_HOST,
  };
}

/**
 * WP3 E1 registration (one-shot per process; never exported, never reset):
 * the registered target, the frozen config it was checked against and the
 * S0 snapshot the factory re-checks the live environment against.
 */
let registered: Readonly<{
  target: FirestoreTarget;
  config: FirestoreGateConfig;
}> | null = null;

/**
 * Throws `firestore_target:<code>` on refusal; returns the WP1 target on
 * acceptance. Registers it for the WP3 client factory only for the real
 * startup path (see the module header): both snapshots read from the real
 * process.env, a frozen config, and no earlier registration.
 */
export function assertFirestoreStartupTarget(args: {
  snapshot: FirestoreEnvSnapshot;
  config: FirestoreGateConfig;
  recheck: FirestoreEnvSnapshot;
}): FirestoreTarget {
  const s0 = args.snapshot;
  const s1 = args.recheck;
  const config = args.config;
  const decision = resolveFirestoreTarget(firestoreTargetInputFor(s0));
  if (!decision.ok) fail(decision.code);
  if (s0.GOOGLE_CLOUD_UNIVERSE_DOMAIN !== undefined) fail('universe_domain_present');
  if (!sameSnapshot(s0, s1)) fail('env_snapshot_changed');
  const target = decision.target;
  const live = target.context === 'production' || target.context === 'qa';
  const qaOrReviewService = config.playQaService || config.iosReviewService === true;
  if (
    target.projectId !== config.firebaseProjectId ||
    target.databaseId !== config.firestoreDatabaseId ||
    target.emulatorHost !== (s1.FIRESTORE_EMULATOR_HOST ?? null) ||
    qaOrReviewService !== (target.context === 'qa') ||
    (config.playQaService && config.iosReviewService === true) ||
    (live && !(config.appEnv === 'production' && config.entitlementDurableRequired === true))
  ) {
    fail('sdk_target_mismatch');
  }
  if (
    registered === null &&
    s0 !== s1 &&
    processEnvSnapshots.has(s0) &&
    processEnvSnapshots.has(s1) &&
    Object.isFrozen(config)
  ) {
    registered = Object.freeze({ target, config });
  }
  return target;
}

/** WP3 E1: true only for the target object registered by the startup path. */
export function isGateIssuedFirestoreTarget(value: unknown): boolean {
  return registered !== null && typeof value === 'object' && value !== null && value === registered.target;
}

/** WP3: the registered target of this process, or null (the startup gate never registered). */
export function acceptedFirestoreTarget(): FirestoreTarget | null {
  return registered?.target ?? null;
}

/**
 * WP3: the frozen config the registered target was checked against (its
 * security fields cannot change afterwards), or null.
 */
export function acceptedFirestoreConfig(): FirestoreGateConfig | null {
  return registered?.config ?? null;
}

/**
 * WP3 E3 (TOCTOU), pure: does the environment the SDK will read at
 * construction time (a LIVE snapshot the caller just read with
 * readFirestoreEnvSnapshot) still match the target? The emulator host must
 * equal target.emulatorHost (absent for a live target; '' counts as present)
 * and the universe domain must be absent. The caller never names a key.
 */
export function constructionEnvMatches(target: FirestoreTarget, live: FirestoreEnvSnapshot): boolean {
  return (live.FIRESTORE_EMULATOR_HOST ?? null) === target.emulatorHost
    && live.GOOGLE_CLOUD_UNIVERSE_DOMAIN === undefined;
}
