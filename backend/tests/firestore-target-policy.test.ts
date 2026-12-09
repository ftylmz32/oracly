/**
 * W-09 / WP1 — central Firestore target policy (pure). Table-driven.
 * Imports only vitest and the policy module: no Firestore / Storage SDK, no
 * config.ts (loadConfig), no network, no file system, no credentials and no
 * process.env access at all (neither read nor write). Every input below is a literal fixture; nothing here
 * is evidence about any live service, database or IAM binding. Proxy fixtures
 * run only trap code defined in this file.
 *
 * Expected cache identities are fixed literal strings written by hand from
 * the documented format — never computed by the module under test.
 *
 * Config parity (D-150 §5): this file deliberately does NOT import config.ts
 * to compare env name sets; that parity check is a WP2 integration
 * dependency, not a WP1 unit test.
 */
import { describe, expect, it } from 'vitest';
import {
  APPROVED_EMULATOR_PROJECTS,
  FIRESTORE_RUNTIME_CONTEXTS,
  FIRESTORE_TARGET_ERROR_CODES,
  LIVE_PROJECT_ID,
  PLAY_QA_DATABASE_ID,
  PLAY_QA_SERVICE,
  PRODUCTION_DATABASE_ID,
  PRODUCTION_SERVICE,
  resolveFirestoreTarget,
  type FirestoreTargetErrorCode,
  type FirestoreTargetInput,
} from '../src/firestore-target-policy.js';

type Input = FirestoreTargetInput;

const PROD: Input = {
  context: 'production',
  appEnv: 'production',
  nodeEnv: 'production',
  cloudRunService: 'oracly-api',
  projectId: 'oracly-7f613',
};
const QA: Input = {
  context: 'qa',
  appEnv: 'production',
  nodeEnv: 'production',
  cloudRunService: 'oracly-api-play-qa',
  projectId: 'oracly-7f613',
  databaseId: 'oracly-play-qa',
};
const EMU: Input = {
  context: 'emulator',
  projectId: 'demo-oracly',
  databaseId: '(default)',
  emulatorHost: '127.0.0.1:8080',
};

/** Fixed, independent expected identities (format: firestore-target/v1). */
const PROD_ID = '["firestore-target/v1","production","oracly-7f613","(default)","live"]';
const QA_ID = '["firestore-target/v1","qa","oracly-7f613","oracly-play-qa","live"]';
const EMU_ID = '["firestore-target/v1","emulator","demo-oracly","(default)","emulator:127.0.0.1:8080"]';

function without(input: Input, ...keys: Array<keyof Input>): Input {
  const copy: Record<string, unknown> = { ...input };
  for (const key of keys) delete copy[key];
  return copy as Input;
}

function codeOf(input: unknown): FirestoreTargetErrorCode | 'allowed' {
  const decision = resolveFirestoreTarget(input as Input);
  return decision.ok ? 'allowed' : decision.code;
}

function identityOf(input: unknown): string {
  const decision = resolveFirestoreTarget(input as Input);
  if (!decision.ok) throw new Error(`fixture refused: ${decision.code}`);
  return decision.target.cacheIdentity;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const key of Reflect.ownKeys(value)) deepFreeze((value as Record<PropertyKey, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

// ---------------------------------------------------------------- allow ---

type AllowRow = {
  label: string;
  input: Input;
  expected: {
    context: string;
    projectId: string;
    databaseId: string;
    databaseSource: 'explicit' | 'production_implicit_default';
    emulatorHost: string | null;
    cacheIdentity: string;
  };
};

const prodTarget = {
  context: 'production',
  projectId: 'oracly-7f613',
  databaseId: '(default)',
  emulatorHost: null,
  cacheIdentity: PROD_ID,
} as const;
const qaTarget = {
  context: 'qa',
  projectId: 'oracly-7f613',
  databaseId: 'oracly-play-qa',
  databaseSource: 'explicit',
  emulatorHost: null,
  cacheIdentity: QA_ID,
} as const;
const emuTarget = (context: string, cacheIdentity: string, emulatorHost = '127.0.0.1:8080') => ({
  context,
  projectId: 'demo-oracly',
  databaseId: '(default)',
  databaseSource: 'explicit' as const,
  emulatorHost,
  cacheIdentity,
});

const allowRows: AllowRow[] = [
  { label: 'A01 production, database unset -> implicit (default) (config.ts:438 today)', input: PROD,
    expected: { ...prodTarget, databaseSource: 'production_implicit_default' } },
  { label: 'A02 production, database blank -> implicit (default) like config nonEmpty', input: { ...PROD, databaseId: '   ' },
    expected: { ...prodTarget, databaseSource: 'production_implicit_default' } },
  { label: 'A03 production, explicit (default)', input: { ...PROD, databaseId: '(default)' },
    expected: { ...prodTarget, databaseSource: 'explicit' } },
  // A04 / A05 (single production claim allowed) were reversed by PO D-150
  // (dual production claim): see R86 / R87 and the env matrix E-*.
  // A06 (case-insensitive production names allowed) was reversed by PO D-151
  // (exact raw `production` only): see R90 and the env matrix E-*.
  { label: 'A07 production, project / service trimmed like config nonEmpty',
    input: { ...PROD, projectId: ' oracly-7f613 ', cloudRunService: ' oracly-api ' },
    expected: { ...prodTarget, databaseSource: 'production_implicit_default' } },
  { label: 'A08 qa, explicit oracly-play-qa (locked contract: both claims production)', input: QA, expected: qaTarget },
  // A09 (qa + APP_ENV=staging allowed) was reversed by PO D-149: see R75-R77.
  { label: 'A10 emulator 127.0.0.1', input: EMU, expected: emuTarget('emulator', EMU_ID) },
  { label: 'A11 emulator localhost', input: { ...EMU, emulatorHost: 'localhost:8080' },
    expected: emuTarget('emulator',
      '["firestore-target/v1","emulator","demo-oracly","(default)","emulator:localhost:8080"]', 'localhost:8080') },
  { label: 'A12 emulator [::1]', input: { ...EMU, emulatorHost: '[::1]:8080' },
    expected: emuTarget('emulator',
      '["firestore-target/v1","emulator","demo-oracly","(default)","emulator:[::1]:8080"]', '[::1]:8080') },
  { label: 'A13 emulator port 1', input: { ...EMU, emulatorHost: '127.0.0.1:1' },
    expected: emuTarget('emulator',
      '["firestore-target/v1","emulator","demo-oracly","(default)","emulator:127.0.0.1:1"]', '127.0.0.1:1') },
  { label: 'A14 emulator port 65535', input: { ...EMU, emulatorHost: '127.0.0.1:65535' },
    expected: emuTarget('emulator',
      '["firestore-target/v1","emulator","demo-oracly","(default)","emulator:127.0.0.1:65535"]', '127.0.0.1:65535') },
  { label: 'A15 local_development + emulator, APP_ENV=development',
    input: { ...EMU, context: 'local_development', appEnv: 'development' },
    expected: emuTarget('local_development',
      '["firestore-target/v1","local_development","demo-oracly","(default)","emulator:127.0.0.1:8080"]') },
  { label: 'A16 unit_test + emulator, NODE_ENV=test', input: { ...EMU, context: 'unit_test', nodeEnv: 'test' },
    expected: emuTarget('unit_test',
      '["firestore-target/v1","unit_test","demo-oracly","(default)","emulator:127.0.0.1:8080"]') },
  { label: 'A17 integration_test + emulator', input: { ...EMU, context: 'integration_test' },
    expected: emuTarget('integration_test',
      '["firestore-target/v1","integration_test","demo-oracly","(default)","emulator:127.0.0.1:8080"]') },
  { label: 'A18 mutation_test + emulator', input: { ...EMU, context: 'mutation_test', nodeEnv: 'test' },
    expected: emuTarget('mutation_test',
      '["firestore-target/v1","mutation_test","demo-oracly","(default)","emulator:127.0.0.1:8080"]') },
  // A20 / A21 (qa with a single production claim allowed) were reversed by
  // PO D-150 (dual production claim): see R88 / R89 and the env matrix E-*.
  // A23 (qa with alias / case / trimmed production claims allowed) was
  // reversed by PO D-151 (exact raw `production` only): see R91.
  { label: 'A22 emulator, unlocked aliases APP_ENV=dev + NODE_ENV=local', input: { ...EMU, appEnv: 'dev', nodeEnv: 'local' },
    expected: emuTarget('emulator', EMU_ID) },
  { label: 'A24 emulator keeps trim + lowercase normalisation (D-151 is live-only): APP_ENV=" Development " + NODE_ENV="TEST"',
    input: { ...EMU, appEnv: ' Development ', nodeEnv: 'TEST' }, expected: emuTarget('emulator', EMU_ID) },
];

describe('firestore target policy — allow matrix', () => {
  it.each(allowRows)('$label', ({ input, expected }) => {
    const decision = resolveFirestoreTarget(input);
    expect(decision.ok).toBe(true);
    if (!decision.ok) return;
    expect(decision.target).toEqual(expected);
  });

  it('A19 null-prototype input object is accepted like a plain object', () => {
    const input = Object.assign(Object.create(null) as Record<string, unknown>, EMU);
    expect(codeOf(input)).toBe('allowed');
  });
});

// ----------------------------------------- documented limitation (L, M) ---

describe('firestore target policy — documented limitation: env claims are not identity', () => {
  // These rows PASS because the policy ALLOWS them. They pin a known limit,
  // they are not a protection: a local process that copies the complete
  // production / QA claim set is indistinguishable from the real service at
  // this layer. Only IAM and runtime identity can tell them apart.
  // W09-LOCAL-NO-GATE is NOT closed by this test.
  it('L01 a fully imitated production runtime claim set is ALLOWED (limitation, not protection)', () => {
    const imitated: Input = {
      context: 'production',
      appEnv: 'production',
      nodeEnv: 'production',
      cloudRunService: 'oracly-api',
      projectId: 'oracly-7f613',
    };
    expect(identityOf(imitated)).toBe(PROD_ID);
  });

  it('L02 a fully imitated QA runtime claim set is ALLOWED (limitation, not protection)', () => {
    const imitated: Input = {
      context: 'qa',
      appEnv: 'production',
      nodeEnv: 'production',
      cloudRunService: 'oracly-api-play-qa',
      projectId: 'oracly-7f613',
      databaseId: 'oracly-play-qa',
    };
    expect(identityOf(imitated)).toBe(QA_ID);
  });
});

// -------------------------------------------------------------- refusal ---

type RefuseRow = { label: string; input: unknown; code: FirestoreTargetErrorCode };

const refuseRows: RefuseRow[] = [
  // Rule A — context
  { label: 'R01 context undefined', input: without(PROD, 'context'), code: 'context_missing' },
  { label: 'R02 context empty', input: { ...PROD, context: '' }, code: 'context_missing' },
  { label: 'R03 context blank', input: { ...PROD, context: '   ' }, code: 'context_missing' },
  { label: 'R04 context alias prod', input: { ...PROD, context: 'prod' }, code: 'context_unknown' },
  { label: 'R05 context wrong case', input: { ...PROD, context: 'Production' }, code: 'context_unknown' },
  { label: 'R06 context padded', input: { ...PROD, context: ' production' }, code: 'context_unknown' },
  { label: 'R07 context test', input: { ...EMU, context: 'test' }, code: 'context_unknown' },
  { label: 'R85 context null', input: { ...PROD, context: null }, code: 'context_missing' },
  // Rule K + PO staging lock / maintenance
  { label: 'R08 staging with a plausible live target', input: { ...PROD, context: 'staging', appEnv: 'staging' },
    code: 'staging_target_unapproved' },
  { label: 'R09 staging with an emulator target', input: { ...EMU, context: 'staging' }, code: 'staging_target_unapproved' },
  { label: 'R10 maintenance on the production service', input: { ...PROD, context: 'maintenance' },
    code: 'maintenance_live_access_unapproved' },
  { label: 'R11 maintenance with an emulator target', input: { ...EMU, context: 'maintenance' },
    code: 'maintenance_live_access_unapproved' },
  // Blank Cloud Run claims
  { label: 'R12 K_SERVICE blank', input: { ...PROD, cloudRunService: '  ' }, code: 'cloud_run_claim_blank' },
  { label: 'R13 CLOUD_RUN_JOB empty', input: { ...EMU, cloudRunJob: '' }, code: 'cloud_run_claim_blank' },
  // Rule G — Cloud Run + emulator host
  { label: 'R14 production service + emulator host', input: { ...PROD, emulatorHost: '127.0.0.1:8080' },
    code: 'cloud_run_emulator_host_present' },
  { label: 'R15 qa service + empty emulator host', input: { ...QA, emulatorHost: '' }, code: 'cloud_run_emulator_host_present' },
  { label: 'R16 emulator context on a Cloud Run service', input: { ...EMU, cloudRunService: 'oracly-api' },
    code: 'cloud_run_emulator_host_present' },
  { label: 'R17 emulator context in a Cloud Run job', input: { ...EMU, cloudRunJob: 'any-job' },
    code: 'cloud_run_emulator_host_present' },
  // Rules A / M — APP_ENV / NODE_ENV must be recognisable
  { label: 'R18 APP_ENV empty', input: { ...PROD, appEnv: '' }, code: 'app_env_blank' },
  { label: 'R19 APP_ENV unknown', input: { ...PROD, appEnv: 'banana' }, code: 'app_env_unrecognized' },
  { label: 'R20 NODE_ENV blank', input: { ...PROD, nodeEnv: ' ' }, code: 'node_env_blank' },
  { label: 'R21 NODE_ENV typo (local)', input: { ...EMU, nodeEnv: 'prodution' }, code: 'node_env_unrecognized' },
  // Cloud Run services — exact dual production claim (PO D-150, PO D-151).
  // Gate: the RAW APP_ENV and the RAW NODE_ENV must BOTH be exactly
  // `production`; every other pair is refused (removing the gate would let
  // every row below through: all other fields are valid). Codes:
  //   non-exact production (prod / case / whitespace) -> app_env_unrecognized
  //     / node_env_unrecognized (D-151, step 5: before the service checks)
  //   unlocked : any development / dev / test / local  -> env_claim_conflict
  //   staging  : any staging / stage (rule N, D-149)   -> env_claim_conflict
  //   missing  : otherwise (one or both claims absent) -> env_claim_missing
  // A contradicting claim outranks a missing one (R23, R73-R78).
  // The full APP_ENV x NODE_ENV matrix is in the E-* table below.
  { label: 'R86 production service, APP_ENV=prod only (former A04; D-150 one claim, D-151 alias is not production)',
    input: { ...without(PROD, 'nodeEnv'), appEnv: 'prod' }, code: 'app_env_unrecognized' },
  { label: 'R87 production service, NODE_ENV=production only (former A05, reversed by D-150)',
    input: without(PROD, 'appEnv'), code: 'env_claim_missing' },
  { label: 'R88 qa service, APP_ENV=" PROD " only (former A20; D-150 one claim, D-151 not exact)',
    input: { ...without(QA, 'nodeEnv'), appEnv: ' PROD ' }, code: 'app_env_unrecognized' },
  // PO D-151 — exact raw `production`: case and whitespace variants (targeted).
  { label: 'R90 production service, APP_ENV=PRODUCTION + NODE_ENV=" Prod " (former A06, reversed by D-151)',
    input: { ...PROD, appEnv: 'PRODUCTION', nodeEnv: ' Prod ' }, code: 'app_env_unrecognized' },
  { label: 'R91 qa service, APP_ENV=" PROD " + NODE_ENV=Production (former A23, reversed by D-151)',
    input: { ...QA, appEnv: ' PROD ', nodeEnv: 'Production' }, code: 'app_env_unrecognized' },
  { label: 'R92 production service, APP_ENV=prod + NODE_ENV=prod (alias in both)',
    input: { ...PROD, appEnv: 'prod', nodeEnv: 'prod' }, code: 'app_env_unrecognized' },
  { label: 'R93 production service, APP_ENV=Production (case)', input: { ...PROD, appEnv: 'Production' },
    code: 'app_env_unrecognized' },
  { label: 'R94 production service, APP_ENV=" production" (leading space)', input: { ...PROD, appEnv: ' production' },
    code: 'app_env_unrecognized' },
  { label: 'R95 production service, APP_ENV="production " (trailing space)', input: { ...PROD, appEnv: 'production ' },
    code: 'app_env_unrecognized' },
  { label: 'R96 production service, NODE_ENV=Production (case)', input: { ...PROD, nodeEnv: 'Production' },
    code: 'node_env_unrecognized' },
  { label: 'R97 production service, NODE_ENV=PRODUCTION (case)', input: { ...PROD, nodeEnv: 'PRODUCTION' },
    code: 'node_env_unrecognized' },
  { label: 'R98 qa service, NODE_ENV=prod (alias)', input: { ...QA, nodeEnv: 'prod' }, code: 'node_env_unrecognized' },
  { label: 'R99 qa service, APP_ENV="production\\n" (trailing newline)', input: { ...QA, appEnv: 'production\n' },
    code: 'app_env_unrecognized' },
  { label: 'R100 qa service, NODE_ENV="\\tproduction" (leading tab)', input: { ...QA, nodeEnv: '\tproduction' },
    code: 'node_env_unrecognized' },
  { label: 'R101 qa service, APP_ENV=" production " + NODE_ENV="production " (whitespace in both)',
    input: { ...QA, appEnv: ' production ', nodeEnv: 'production ' }, code: 'app_env_unrecognized' },
  { label: 'R102 production context, no K_SERVICE, APP_ENV=Production (step 5 runs before the service checks)',
    input: { ...without(PROD, 'cloudRunService'), appEnv: 'Production' }, code: 'app_env_unrecognized' },
  { label: 'R103 production service, APP_ENV=Staging (non-production families keep normalisation; refused anyway)',
    input: { ...PROD, appEnv: 'Staging' }, code: 'env_claim_conflict' },
  { label: 'R104 qa service, NODE_ENV=" TEST " (non-production families keep normalisation; refused anyway)',
    input: { ...QA, nodeEnv: ' TEST ' }, code: 'env_claim_conflict' },
  { label: 'R89 qa service, NODE_ENV=production only (former A21, reversed by D-150)',
    input: without(QA, 'appEnv'), code: 'env_claim_missing' },
  { label: 'R26 production service, no env claim at all (missing check)', input: without(PROD, 'appEnv', 'nodeEnv'),
    code: 'env_claim_missing' },
  { label: 'R82 qa service, no env claim at all (missing check)', input: without(QA, 'appEnv', 'nodeEnv'),
    code: 'env_claim_missing' },
  { label: 'R24 production service, APP_ENV=development + NODE_ENV=production (unlocked check)',
    input: { ...PROD, appEnv: 'development' }, code: 'env_claim_conflict' },
  { label: 'R25 production service, NODE_ENV=development + APP_ENV=production (unlocked check)',
    input: { ...PROD, nodeEnv: 'development' }, code: 'env_claim_conflict' },
  { label: 'R28 qa service, APP_ENV=test + NODE_ENV=production (unlocked check)', input: { ...QA, appEnv: 'test' },
    code: 'env_claim_conflict' },
  { label: 'R73 qa service, APP_ENV=development only (unlocked check, single claim)',
    input: { ...without(QA, 'nodeEnv'), appEnv: 'development' }, code: 'env_claim_conflict' },
  { label: 'R74 qa service, NODE_ENV=test only (unlocked check, single claim)',
    input: { ...without(QA, 'appEnv'), nodeEnv: 'test' }, code: 'env_claim_conflict' },
  { label: 'R79 production service, APP_ENV=dev alias (unlocked check)', input: { ...PROD, appEnv: 'dev' },
    code: 'env_claim_conflict' },
  { label: 'R80 qa service, NODE_ENV=local alias (unlocked check)', input: { ...QA, nodeEnv: 'local' },
    code: 'env_claim_conflict' },
  { label: 'R22 production service, APP_ENV=staging + NODE_ENV=production (staging check, rule N)',
    input: { ...PROD, appEnv: 'staging' }, code: 'env_claim_conflict' },
  { label: 'R23 production service, APP_ENV=staging only (staging check, rule N)',
    input: { ...without(PROD, 'nodeEnv'), appEnv: 'staging' }, code: 'env_claim_conflict' },
  { label: 'R78 production service, NODE_ENV=stage alias only (staging check, rule N)',
    input: { ...without(PROD, 'appEnv'), nodeEnv: 'stage' }, code: 'env_claim_conflict' },
  { label: 'R27 qa service, APP_ENV=staging + NODE_ENV=production (staging check, D-149)', input: { ...QA, appEnv: 'staging' },
    code: 'env_claim_conflict' },
  { label: 'R75 qa service, APP_ENV=staging only (former A09, reversed by D-149: no QA staging exception)',
    input: { ...without(QA, 'nodeEnv'), appEnv: 'staging' }, code: 'env_claim_conflict' },
  { label: 'R76 qa service, NODE_ENV=staging only (staging check, D-149)',
    input: { ...without(QA, 'appEnv'), nodeEnv: 'staging' }, code: 'env_claim_conflict' },
  { label: 'R77 qa service, APP_ENV=stage alias only (staging check, D-149)',
    input: { ...without(QA, 'nodeEnv'), appEnv: 'stage' }, code: 'env_claim_conflict' },
  // Local contexts never accept a locked claim
  { label: 'R29 local_development claiming APP_ENV=production',
    input: { ...EMU, context: 'local_development', appEnv: 'production' }, code: 'env_claim_conflict' },
  { label: 'R30 unit_test claiming NODE_ENV=production', input: { ...EMU, context: 'unit_test', nodeEnv: 'production' },
    code: 'env_claim_conflict' },
  { label: 'R31 emulator claiming APP_ENV=staging', input: { ...EMU, appEnv: 'staging' }, code: 'env_claim_conflict' },
  { label: 'R81 emulator claiming APP_ENV=stage alias', input: { ...EMU, appEnv: 'stage' }, code: 'env_claim_conflict' },
  // Local contexts keep the trim + lowercase rule (D-151 is live-only): any
  // production spelling is still recognised as a locked claim and refused.
  { label: 'R105 emulator claiming APP_ENV=Production (case, still a locked claim locally)',
    input: { ...EMU, appEnv: 'Production' }, code: 'env_claim_conflict' },
  { label: 'R106 local_development claiming NODE_ENV=" PROD " (alias + whitespace, still a locked claim locally)',
    input: { ...EMU, context: 'local_development', nodeEnv: ' PROD ' }, code: 'env_claim_conflict' },
  // Rules H / K / M / N — service identity claims
  { label: 'R32 production context without a K_SERVICE claim (absent claim only; an imitated K_SERVICE is NOT detected, see L01)',
    input: without(PROD, 'cloudRunService'), code: 'cloud_run_service_missing' },
  { label: 'R33 qa context off Cloud Run', input: without(QA, 'cloudRunService'), code: 'cloud_run_service_missing' },
  { label: 'R34 production context as a Cloud Run job', input: { ...without(PROD, 'cloudRunService'), cloudRunJob: 'oracly-api' },
    code: 'cloud_run_job_unsupported' },
  { label: 'R35 production service + job claim', input: { ...PROD, cloudRunJob: 'some-job' }, code: 'cloud_run_job_unsupported' },
  { label: 'R83 qa service + job claim', input: { ...QA, cloudRunJob: 'some-job' }, code: 'cloud_run_job_unsupported' },
  { label: 'R84 qa context as a Cloud Run job', input: { ...without(QA, 'cloudRunService'), cloudRunJob: 'oracly-api-play-qa' },
    code: 'cloud_run_job_unsupported' },
  { label: 'R36 production context on the QA service', input: { ...PROD, cloudRunService: 'oracly-api-play-qa' },
    code: 'service_context_mismatch' },
  { label: 'R37 qa context on the production service', input: { ...QA, cloudRunService: 'oracly-api' },
    code: 'service_context_mismatch' },
  { label: 'R38 production context, unknown service', input: { ...PROD, cloudRunService: 'oracly-api-staging' },
    code: 'service_unknown' },
  { label: 'R39 qa context, renamed QA service', input: { ...QA, cloudRunService: 'oracly-api-play-qa-2' },
    code: 'service_unknown' },
  { label: 'R40 production context, service wrong case', input: { ...PROD, cloudRunService: 'ORACLY-API' },
    code: 'service_unknown' },
  { label: 'R41 revision-tag-like service name is not a service (rule N)', input: { ...PROD, cloudRunService: 'ios---oracly-api' },
    code: 'service_unknown' },
  { label: 'R42 local_development on a Cloud Run service', input: { context: 'local_development', cloudRunService: 'oracly-api' },
    code: 'context_cloud_run_conflict' },
  { label: 'R43 unit_test inside a Cloud Run job', input: { context: 'unit_test', cloudRunJob: 'any-job' },
    code: 'context_cloud_run_conflict' },
  // Rule Q — project
  { label: 'R44 production, project missing', input: without(PROD, 'projectId'), code: 'project_missing' },
  { label: 'R45 production, demo project', input: { ...PROD, projectId: 'demo-oracly' }, code: 'project_mismatch' },
  { label: 'R46 production, project wrong case', input: { ...PROD, projectId: 'Oracly-7f613' }, code: 'project_invalid' },
  { label: 'R47 production, project with a path', input: { ...PROD, projectId: 'oracly-7f613/databases/x' },
    code: 'project_invalid' },
  { label: 'R48 qa, project missing', input: without(QA, 'projectId'), code: 'project_missing' },
  { label: 'R49 qa, demo project', input: { ...QA, projectId: 'demo-oracly' }, code: 'project_mismatch' },
  // Rules H / I / J — database pairing
  { label: 'R50 production service + QA database (rule I)', input: { ...PROD, databaseId: 'oracly-play-qa' },
    code: 'production_rejects_qa_database' },
  { label: 'R51 QA service + production database (rule J)', input: { ...QA, databaseId: '(default)' },
    code: 'qa_rejects_production_database' },
  { label: 'R52 QA service, database unset', input: without(QA, 'databaseId'), code: 'database_missing' },
  { label: 'R53 QA service, database blank', input: { ...QA, databaseId: '  ' }, code: 'database_missing' },
  { label: 'R54 QA service, other database', input: { ...QA, databaseId: 'other-db' }, code: 'database_mismatch' },
  { label: 'R55 production service, other database', input: { ...PROD, databaseId: 'other-db' }, code: 'database_mismatch' },
  { label: 'R56 production, (DEFAULT) spelling', input: { ...PROD, databaseId: '(DEFAULT)' }, code: 'database_invalid' },
  { label: 'R57 qa, database wrong case', input: { ...QA, databaseId: 'ORACLY-PLAY-QA' }, code: 'database_invalid' },
  // Rule B — no live target from local / test contexts
  { label: 'R58 local_development -> production project', input: { context: 'local_development', projectId: 'oracly-7f613' },
    code: 'live_target_forbidden_in_context' },
  { label: 'R59 unit_test -> production project + QA database',
    input: { context: 'unit_test', nodeEnv: 'test', projectId: 'oracly-7f613', databaseId: 'oracly-play-qa' },
    code: 'live_target_forbidden_in_context' },
  { label: 'R60 integration_test with nothing set (no emulator host = an SDK would use live defaults)',
    input: { context: 'integration_test' }, code: 'live_target_forbidden_in_context' },
  { label: 'R61 mutation_test -> production project', input: { context: 'mutation_test', projectId: 'oracly-7f613' },
    code: 'live_target_forbidden_in_context' },
  { label: 'R62 demo project without an emulator', input: { context: 'local_development', projectId: 'demo-oracly' },
    code: 'demo_project_requires_emulator' },
  { label: 'R63 emulator context, host missing', input: without(EMU, 'emulatorHost'), code: 'emulator_host_missing' },
  { label: 'R64 emulator context, host null', input: { ...EMU, emulatorHost: null }, code: 'emulator_host_missing' },
  // Rules C / D — emulator project
  { label: 'R65 emulator -> production project', input: { ...EMU, projectId: 'oracly-7f613' }, code: 'emulator_project_not_demo' },
  { label: 'R66 unit_test emulator -> production project', input: { ...EMU, context: 'unit_test', projectId: 'oracly-7f613' },
    code: 'emulator_project_not_demo' },
  { label: 'R67 emulator -> unapproved demo project', input: { ...EMU, projectId: 'demo-other' }, code: 'emulator_project_unapproved' },
  { label: 'R68 emulator -> demo project wrong case', input: { ...EMU, projectId: 'DEMO-ORACLY' }, code: 'project_invalid' },
  { label: 'R69 emulator -> project missing', input: without(EMU, 'projectId'), code: 'project_missing' },
  // Rule F — explicit emulator database
  { label: 'R70 emulator, database unset (no silent default)', input: without(EMU, 'databaseId'),
    code: 'emulator_database_missing' },
  { label: 'R71 emulator, database empty', input: { ...EMU, databaseId: '' }, code: 'emulator_database_missing' },
  { label: 'R72 emulator, database path-like', input: { ...EMU, databaseId: '../x' }, code: 'database_invalid' },
];

describe('firestore target policy — refusal matrix', () => {
  it.each(refuseRows)('$label', ({ input, code }) => {
    expect(codeOf(input)).toBe(code);
  });
});

// ------------------- exact dual production env matrix (D-150, D-151) ---

/** Raw values for each env state; `absent` removes the key. D-151 added the
 * four non-exact production spellings (case and leading / trailing space):
 * 15 states, 15 x 15 = 225 cells per context, 450 cases in total. */
const ENV_STATES = [
  ['absent', undefined],
  ['production', 'production'],
  ['prod', 'prod'],
  ['Production', 'Production'],
  ['PRODUCTION', 'PRODUCTION'],
  ['lead_space_production', ' production'],
  ['trail_space_production', 'production '],
  ['staging', 'staging'],
  ['stage', 'stage'],
  ['development', 'development'],
  ['dev', 'dev'],
  ['local', 'local'],
  ['test', 'test'],
  ['blank', '   '],
  ['unrecognized', 'banana'],
] as const;

const ENV_CODE = {
  OK: 'allowed',
  MIS: 'env_claim_missing',
  CON: 'env_claim_conflict',
  AB: 'app_env_blank',
  AU: 'app_env_unrecognized',
  NB: 'node_env_blank',
  NU: 'node_env_unrecognized',
} as const;
type EnvCell = keyof typeof ENV_CODE;

/**
 * Expected outcome per cell, written by hand from the D-150 + D-151 contract
 * (not computed by the module). Rows: APP_ENV; columns: NODE_ENV, both in
 * ENV_STATES order. The same contract applies to the production and the qa
 * service, so each cell runs once per context (two independent cases).
 * Precedence: blank / unrecognised APP_ENV, then NODE_ENV — in a live context
 * every non-exact production spelling (prod, Production, PRODUCTION, leading /
 * trailing space) is unrecognised (D-151); then a present non-production
 * claim (CON); then an absent claim (MIS); OK only for the raw pair
 * production x production.
 * Column key: abs=absent prd=production prod Prd=Production PRD=PRODUCTION
 * lsp=lead_space_production tsp=trail_space_production stg=staging stage
 * devl=development dev local test blank unrec=unrecognized.
 */
const ENV_GRID: Record<(typeof ENV_STATES)[number][0], readonly EnvCell[]> = {
  //                       abs    prd    prod  Prd   PRD   lsp   tsp   stg    stage  devl   dev    local  test   blank unrec
  absent:                 ['MIS', 'MIS', 'NU', 'NU', 'NU', 'NU', 'NU', 'CON', 'CON', 'CON', 'CON', 'CON', 'CON', 'NB', 'NU'],
  production:             ['MIS', 'OK',  'NU', 'NU', 'NU', 'NU', 'NU', 'CON', 'CON', 'CON', 'CON', 'CON', 'CON', 'NB', 'NU'],
  prod:                   ['AU',  'AU',  'AU', 'AU', 'AU', 'AU', 'AU', 'AU',  'AU',  'AU',  'AU',  'AU',  'AU',  'AU', 'AU'],
  Production:             ['AU',  'AU',  'AU', 'AU', 'AU', 'AU', 'AU', 'AU',  'AU',  'AU',  'AU',  'AU',  'AU',  'AU', 'AU'],
  PRODUCTION:             ['AU',  'AU',  'AU', 'AU', 'AU', 'AU', 'AU', 'AU',  'AU',  'AU',  'AU',  'AU',  'AU',  'AU', 'AU'],
  lead_space_production:  ['AU',  'AU',  'AU', 'AU', 'AU', 'AU', 'AU', 'AU',  'AU',  'AU',  'AU',  'AU',  'AU',  'AU', 'AU'],
  trail_space_production: ['AU',  'AU',  'AU', 'AU', 'AU', 'AU', 'AU', 'AU',  'AU',  'AU',  'AU',  'AU',  'AU',  'AU', 'AU'],
  staging:                ['CON', 'CON', 'NU', 'NU', 'NU', 'NU', 'NU', 'CON', 'CON', 'CON', 'CON', 'CON', 'CON', 'NB', 'NU'],
  stage:                  ['CON', 'CON', 'NU', 'NU', 'NU', 'NU', 'NU', 'CON', 'CON', 'CON', 'CON', 'CON', 'CON', 'NB', 'NU'],
  development:            ['CON', 'CON', 'NU', 'NU', 'NU', 'NU', 'NU', 'CON', 'CON', 'CON', 'CON', 'CON', 'CON', 'NB', 'NU'],
  dev:                    ['CON', 'CON', 'NU', 'NU', 'NU', 'NU', 'NU', 'CON', 'CON', 'CON', 'CON', 'CON', 'CON', 'NB', 'NU'],
  local:                  ['CON', 'CON', 'NU', 'NU', 'NU', 'NU', 'NU', 'CON', 'CON', 'CON', 'CON', 'CON', 'CON', 'NB', 'NU'],
  test:                   ['CON', 'CON', 'NU', 'NU', 'NU', 'NU', 'NU', 'CON', 'CON', 'CON', 'CON', 'CON', 'CON', 'NB', 'NU'],
  blank:                  ['AB',  'AB',  'AB', 'AB', 'AB', 'AB', 'AB', 'AB',  'AB',  'AB',  'AB',  'AB',  'AB',  'AB', 'AB'],
  unrecognized:           ['AU',  'AU',  'AU', 'AU', 'AU', 'AU', 'AU', 'AU',  'AU',  'AU',  'AU',  'AU',  'AU',  'AU', 'AU'],
};

type EnvRow = { label: string; input: Input; expected: (typeof ENV_CODE)[EnvCell] };

function envRows(context: 'production' | 'qa', base: Input): EnvRow[] {
  const rows: EnvRow[] = [];
  for (const [appName, appValue] of ENV_STATES) {
    ENV_STATES.forEach(([nodeName, nodeValue], column) => {
      const cell = ENV_GRID[appName][column];
      if (cell === undefined) throw new Error(`ENV_GRID row ${appName} is too short`);
      const input: Record<string, unknown> = { ...without(base, 'appEnv', 'nodeEnv') };
      if (appValue !== undefined) input.appEnv = appValue;
      if (nodeValue !== undefined) input.nodeEnv = nodeValue;
      rows.push({
        label: `E-${context} APP_ENV=${appName} NODE_ENV=${nodeName} -> ${ENV_CODE[cell]}`,
        input: input as Input,
        expected: ENV_CODE[cell],
      });
    });
  }
  return rows;
}

const envMatrixRows: EnvRow[] = [...envRows('production', PROD), ...envRows('qa', QA)];

describe('firestore target policy — exact dual production env matrix (D-150, D-151, production + qa)', () => {
  it('E00 the matrix has 15 x 15 cells per context and exactly 1 allowed cell per context (raw production x production)', () => {
    expect(ENV_STATES).toHaveLength(15);
    expect(Object.keys(ENV_GRID)).toHaveLength(ENV_STATES.length);
    for (const row of Object.values(ENV_GRID)) expect(row).toHaveLength(ENV_STATES.length);
    expect(envMatrixRows).toHaveLength(2 * 15 * 15);
    expect(new Set(envMatrixRows.map((row) => row.label)).size).toBe(envMatrixRows.length);
    const allowed = envMatrixRows.filter((row) => row.expected === 'allowed');
    expect(allowed).toHaveLength(2 * 1);
    for (const row of allowed) {
      expect(row.input.appEnv).toBe('production');
      expect(row.input.nodeEnv).toBe('production');
    }
  });

  it.each(envMatrixRows)('$label', ({ input, expected }) => {
    expect(codeOf(input)).toBe(expected);
  });
});

// ------------------------------------------------------- loopback (E) ---

type HostRow = { host: string; code: FirestoreTargetErrorCode };

const hostRows: HostRow[] = [
  { host: 'http://127.0.0.1:8080', code: 'emulator_host_invalid' },
  { host: 'user@127.0.0.1:8080', code: 'emulator_host_invalid' },
  { host: 'user:pw@localhost:8080', code: 'emulator_host_invalid' },
  { host: '127.0.0.1:8080/v1', code: 'emulator_host_invalid' },
  { host: '127.0.0.1:8080?x=1', code: 'emulator_host_invalid' },
  { host: '127.0.0.1:8080#f', code: 'emulator_host_invalid' },
  { host: ' 127.0.0.1:8080', code: 'emulator_host_invalid' },
  { host: '127.0.0.1:8080 ', code: 'emulator_host_invalid' },
  { host: '127.0.0.1:8080\n', code: 'emulator_host_invalid' },
  { host: '127.0.0.1', code: 'emulator_host_invalid' },
  { host: 'localhost', code: 'emulator_host_invalid' },
  { host: '[::1]', code: 'emulator_host_invalid' },
  { host: '::1:8080', code: 'emulator_host_invalid' },
  { host: '', code: 'emulator_host_invalid' },
  // 64-character limit: 65 characters fail the length gate; exactly 64 pass it
  // and reach the shape checks (no loopback spelling is that long, so the
  // 64-character value is refused by shape, not length — see H64 below).
  { host: `${'a'.repeat(60)}:8080`, code: 'emulator_host_invalid' },
  { host: `${'a'.repeat(59)}:8080`, code: 'emulator_host_not_loopback' },
  { host: '127.0.0.1:123456', code: 'emulator_host_invalid' },
  { host: '127.0.0.1:-1', code: 'emulator_host_invalid' },
  { host: '127.0.0.1:+80', code: 'emulator_host_invalid' },
  { host: '127.0.0.1:80:80', code: 'emulator_host_invalid' },
  { host: '[::1%lo0]:8080', code: 'emulator_host_invalid' },
  { host: '127.0.0.1:８０８０', code: 'emulator_host_invalid' },
  { host: 'ｌocalhost:8080', code: 'emulator_host_invalid' },
  { host: '127.0.0.1\\:8080', code: 'emulator_host_invalid' },
  { host: 'localhost.:8080', code: 'emulator_host_not_loopback' },
  { host: '127.0.0.1.:8080', code: 'emulator_host_not_loopback' },
  { host: 'localhost.evil.com:8080', code: 'emulator_host_not_loopback' },
  { host: '127.0.0.1.nip.io:8080', code: 'emulator_host_not_loopback' },
  { host: '0.0.0.0:8080', code: 'emulator_host_not_loopback' },
  { host: '2130706433:8080', code: 'emulator_host_not_loopback' },
  { host: '0x7f000001:8080', code: 'emulator_host_not_loopback' },
  { host: '0177.0.0.1:8080', code: 'emulator_host_not_loopback' },
  { host: '127.1:8080', code: 'emulator_host_not_loopback' },
  { host: '127.0.0.2:8080', code: 'emulator_host_not_loopback' },
  { host: '[::ffff:127.0.0.1]:8080', code: 'emulator_host_not_loopback' },
  { host: '[0:0:0:0:0:0:0:1]:8080', code: 'emulator_host_not_loopback' },
  { host: 'LOCALHOST:8080', code: 'emulator_host_not_loopback' },
  { host: 'Localhost:8080', code: 'emulator_host_not_loopback' },
  { host: 'example.com:8080', code: 'emulator_host_not_loopback' },
  { host: '127.0.0.1:0', code: 'emulator_port_invalid' },
  { host: '127.0.0.1:65536', code: 'emulator_port_invalid' },
  { host: '127.0.0.1:99999', code: 'emulator_port_invalid' },
  { host: 'localhost:08080', code: 'emulator_port_invalid' },
];

describe('firestore target policy — loopback boundaries (rule E)', () => {
  // Address SHAPE only: an accepted `localhost:8080` is not proof that
  // localhost resolves to loopback or that a Firestore emulator listens there.
  it.each(hostRows)('refuses $host -> $code', ({ host, code }) => {
    expect(codeOf({ ...EMU, emulatorHost: host })).toBe(code);
  });

  it('H64 host length boundary: 64 characters pass the length gate, 65 do not', () => {
    const at64 = `${'a'.repeat(59)}:8080`;
    const at65 = `${'a'.repeat(60)}:8080`;
    expect(at64).toHaveLength(64);
    expect(at65).toHaveLength(65);
    expect(codeOf({ ...EMU, emulatorHost: at64 })).toBe('emulator_host_not_loopback');
    expect(codeOf({ ...EMU, emulatorHost: at65 })).toBe('emulator_host_invalid');
  });
});

// ------------------------------------------------ bypass / input shape ---

const bypassRows: RefuseRow[] = [
  { label: 'B01 generic bypass flag', input: { ...PROD, bypass: true }, code: 'input_unknown_field' },
  { label: 'B02 allowLiveFirestore', input: { context: 'unit_test', projectId: 'oracly-7f613', allowLiveFirestore: 'true' },
    code: 'input_unknown_field' },
  { label: 'B03 env-named bypass', input: { ...EMU, ORACLY_FIRESTORE_TARGET_BYPASS: '1' }, code: 'input_unknown_field' },
  { label: 'B04 raw env key instead of field', input: { ...PROD, FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' },
    code: 'input_unknown_field' },
  { label: 'B05 forceTarget', input: { ...QA, forceTarget: { databaseId: '(default)' } }, code: 'input_unknown_field' },
  { label: 'B06 maintenance override', input: { ...PROD, context: 'maintenance', maintenanceOverride: 'yes' },
    code: 'input_unknown_field' },
  { label: 'B07 symbol key', input: { ...PROD, [Symbol('bypass')]: true }, code: 'input_unknown_field' },
  { label: 'S01 null input', input: null, code: 'input_invalid' },
  { label: 'S02 undefined input', input: undefined, code: 'input_invalid' },
  { label: 'S03 string input', input: 'production', code: 'input_invalid' },
  { label: 'S04 array input', input: [], code: 'input_invalid' },
  { label: 'S05 inherited (non-plain) object', input: Object.create({ ...PROD }) as unknown, code: 'input_invalid' },
  { label: 'S06 non-string database id', input: { ...PROD, databaseId: 0 }, code: 'input_invalid' },
  { label: 'S07 non-string emulator host', input: { ...EMU, emulatorHost: true }, code: 'input_invalid' },
  { label: 'S08 accessor property', input: Object.defineProperty({ ...without(PROD, 'context') }, 'context', {
    enumerable: true, get: () => 'production' }), code: 'input_invalid' },
  { label: 'S09 oversized value', input: { ...PROD, projectId: 'a'.repeat(257) }, code: 'input_invalid' },
  // Arrays are refused by the array check itself, not by the prototype check:
  // these three pass the prototype check and, without the array check, would
  // fall through to input_unknown_field via their own `length` key.
  { label: 'S10 array re-parented to Object.prototype',
    input: Object.setPrototypeOf([], Object.prototype) as unknown, code: 'input_invalid' },
  { label: 'S11 array with a null prototype', input: Object.setPrototypeOf([], null) as unknown, code: 'input_invalid' },
  { label: 'S12 Proxy of an array whose getPrototypeOf trap answers Object.prototype',
    input: new Proxy([], { getPrototypeOf: () => Object.prototype }), code: 'input_invalid' },
  // REVISION_TAG (deploy-cloud-run.sh:19) is not an input and has no
  // authority: a tag never selects a target (rule N, P).
  { label: 'B08 REVISION_TAG is not an input / no authority (revisionTag=staging)',
    input: { ...PROD, revisionTag: 'staging' }, code: 'input_unknown_field' },
  { label: 'B09 REVISION_TAG is not an input / no authority (raw REVISION_TAG on an otherwise valid QA input)',
    input: { ...QA, REVISION_TAG: 'qa' }, code: 'input_unknown_field' },
];

describe('firestore target policy — bypass attempts and input shape (rule P)', () => {
  it.each(bypassRows)('$label', ({ input, code }) => {
    expect(codeOf(input)).toBe(code);
  });
});

// -------------------------------------------- input length boundary ---

describe('firestore target policy — 256-character input limit', () => {
  // A local context keeps the trim rule (D-151 is live-only): `development`
  // padded with spaces trims to `development`, so a value that passes the
  // length gate reaches the normal decision and is allowed. In a live context
  // the same padding is NOT exact `production` and is refused by the exact
  // rule, not by the length gate (N05).
  it('N01 a 255-character value is read (local context, allowed after trim)', () => {
    expect(identityOf({ ...EMU, appEnv: 'development'.padEnd(255, ' ') })).toBe(EMU_ID);
  });

  it('N02 a 256-character value (the limit) is still read (local context, allowed after trim)', () => {
    expect(identityOf({ ...EMU, appEnv: 'development'.padEnd(256, ' ') })).toBe(EMU_ID);
  });

  it('N05 a 256-character padded production value in a live context is read and refused by the exact rule (D-151)', () => {
    expect(codeOf({ ...PROD, appEnv: 'production'.padEnd(256, ' ') })).toBe('app_env_unrecognized');
  });

  it('N03 a 257-character value is refused as input_invalid', () => {
    expect(codeOf({ ...PROD, appEnv: 'production'.padEnd(257, ' ') })).toBe('input_invalid');
  });

  it('N04 a 256-character project id passes the length gate and is refused by shape, not length', () => {
    expect(codeOf({ ...PROD, projectId: 'a'.repeat(256) })).toBe('project_invalid');
  });
});

// -------------------------------------- explicitly undefined fields ---

/** An own data property whose value is `undefined` means "absent", exactly
 * like a missing key (FirestoreTargetInput contract). Each row has the key
 * present with the value `undefined`; refusing it as input_invalid instead
 * would be a different (stricter) contract. */
const undefinedRows: Array<{ label: string; input: unknown; expected: FirestoreTargetErrorCode | 'allowed' }> = [
  { label: 'U01 context: undefined -> context_missing', input: { ...PROD, context: undefined }, expected: 'context_missing' },
  { label: 'U02 production, databaseId: undefined -> allowed (implicit default, like a missing key)',
    input: { ...PROD, databaseId: undefined }, expected: 'allowed' },
  { label: 'U03 emulator, appEnv / nodeEnv / cloudRunService / cloudRunJob: undefined -> allowed',
    input: { ...EMU, appEnv: undefined, nodeEnv: undefined, cloudRunService: undefined, cloudRunJob: undefined },
    expected: 'allowed' },
  { label: 'U04 production, nodeEnv: undefined -> env_claim_missing (absent is not production)',
    input: { ...PROD, nodeEnv: undefined }, expected: 'env_claim_missing' },
  { label: 'U05 qa, appEnv: undefined -> env_claim_missing (absent is not production)',
    input: { ...QA, appEnv: undefined }, expected: 'env_claim_missing' },
  { label: 'U06 emulator, emulatorHost: undefined -> emulator_host_missing', input: { ...EMU, emulatorHost: undefined },
    expected: 'emulator_host_missing' },
  { label: 'U07 emulator, projectId: undefined -> project_missing', input: { ...EMU, projectId: undefined },
    expected: 'project_missing' },
];

describe('firestore target policy — explicitly undefined fields mean absent', () => {
  it.each(undefinedRows)('$label', ({ input, expected }) => {
    expect(Object.values(input as object)).toContain(undefined);
    expect(codeOf(input)).toBe(expected);
  });

  it('U08 an explicit undefined field gives the same decision as the missing key', () => {
    expect(resolveFirestoreTarget({ ...PROD, databaseId: undefined })).toEqual(resolveFirestoreTarget(PROD));
    expect(resolveFirestoreTarget({ ...EMU, appEnv: undefined })).toEqual(resolveFirestoreTarget(EMU));
  });
});

// ----------------------------------------- untrusted objects / Proxy ---

const MARKER = 'zq7mk3x9-trap-marker';

// Not testable here and deliberately not solved (PO D-150): a trap that never
// returns would block resolveFirestoreTarget forever. It can never yield an
// allowed decision; the risk is documented in the module header (no timeout
// or worker infrastructure is added).
describe('firestore target policy — Proxy and reflective-read safety', () => {
  it('P01 a Proxy whose ownKeys trap throws -> input_invalid', () => {
    const input = new Proxy({}, { ownKeys: () => { throw new Error(MARKER); } });
    expect(codeOf(input)).toBe('input_invalid');
  });

  it('P02 a revoked Proxy -> input_invalid (no TypeError escapes)', () => {
    const { proxy, revoke } = Proxy.revocable({ ...EMU }, {});
    revoke();
    expect(() => resolveFirestoreTarget(proxy)).not.toThrow();
    expect(codeOf(proxy)).toBe('input_invalid');
  });

  it('P03 a Proxy whose getPrototypeOf trap throws -> input_invalid', () => {
    const input = new Proxy({ ...EMU }, { getPrototypeOf: () => { throw new Error(MARKER); } });
    expect(codeOf(input)).toBe('input_invalid');
  });

  it('P04 a Proxy whose getOwnPropertyDescriptor trap throws -> input_invalid', () => {
    const input = new Proxy({ ...EMU }, { getOwnPropertyDescriptor: () => { throw new Error(MARKER); } });
    expect(codeOf(input)).toBe('input_invalid');
  });

  it('P05 a trap that throws a non-Error value -> input_invalid', () => {
    const input = new Proxy({ ...EMU }, { ownKeys: () => { throw MARKER; } });
    expect(codeOf(input)).toBe('input_invalid');
  });

  it('P06 the thrown message is never exported: the decision is exactly { ok: false, code }', () => {
    const input = new Proxy({ ...EMU }, { getOwnPropertyDescriptor: () => { throw new Error(MARKER); } });
    const decision = resolveFirestoreTarget(input);
    expect(decision).toEqual({ ok: false, code: 'input_invalid' });
    expect(Object.keys(decision).sort()).toEqual(['code', 'ok']);
    expect(JSON.stringify(decision)).not.toContain(MARKER);
  });

  it('P07 duplicate keys from an ownKeys trap (engine TypeError) -> input_invalid', () => {
    const input = new Proxy({}, { ownKeys: () => ['context', 'context'] });
    expect(codeOf(input)).toBe('input_invalid');
  });

  it('P08 an accessor reported by a descriptor trap -> input_invalid, getter never called', () => {
    let getterCalls = 0;
    const input = new Proxy({}, {
      ownKeys: () => ['context'],
      getOwnPropertyDescriptor: () => ({
        configurable: true,
        enumerable: true,
        get: () => { getterCalls += 1; return 'emulator'; },
      }),
    });
    expect(codeOf(input)).toBe('input_invalid');
    expect(getterCalls).toBe(0);
  });

  it('P09 descriptors are read once per key (snapshot): a trap that changes its answer later has no effect', () => {
    const source: Record<string, string> = {
      context: 'emulator',
      projectId: 'demo-oracly',
      databaseId: '(default)',
      emulatorHost: '127.0.0.1:8080',
    };
    const reads: Record<string, number> = {};
    const input = new Proxy({}, {
      ownKeys: () => Object.keys(source),
      getOwnPropertyDescriptor: (_target, key) => {
        const name = String(key);
        reads[name] = (reads[name] ?? 0) + 1;
        const value = reads[name] === 1 ? source[name] : 'oracly-7f613';
        return { configurable: true, enumerable: true, writable: true, value };
      },
    });
    expect(identityOf(input)).toBe(EMU_ID);
    expect(reads).toEqual({ context: 1, projectId: 1, databaseId: 1, emulatorHost: 1 });
  });

  it('P10 a transparent (non-throwing) Proxy is accepted as its snapshot (documented: traps are caller code)', () => {
    expect(identityOf(new Proxy({ ...EMU }, {}))).toBe(EMU_ID);
  });

  it('P11 a listed key whose descriptor trap reports no property -> input_invalid', () => {
    const input = new Proxy({}, { ownKeys: () => ['context'], getOwnPropertyDescriptor: () => undefined });
    expect(codeOf(input)).toBe('input_invalid');
  });
});

// --------------------------------------------------- stable codes (O) ---

/** Two unrelated markers per row: a refusal that does not depend on the value
 * (identical decisions) and contains neither marker cannot carry the value. */
const MARKER_A = 'zq7mk3x9';
const MARKER_B = 'vy4wb2tn';

const markerRows: Array<{ field: keyof Input; build: (marker: string) => Input; code: FirestoreTargetErrorCode }> = [
  { field: 'context', build: (m) => ({ ...PROD, context: m }), code: 'context_unknown' },
  { field: 'appEnv', build: (m) => ({ ...PROD, appEnv: m }), code: 'app_env_unrecognized' },
  { field: 'nodeEnv', build: (m) => ({ ...PROD, nodeEnv: m }), code: 'node_env_unrecognized' },
  { field: 'cloudRunService', build: (m) => ({ ...PROD, cloudRunService: m }), code: 'service_unknown' },
  { field: 'cloudRunJob', build: (m) => ({ ...PROD, cloudRunJob: m }), code: 'cloud_run_job_unsupported' },
  { field: 'projectId', build: (m) => ({ ...PROD, projectId: `${m}-p1` }), code: 'project_mismatch' },
  { field: 'databaseId', build: (m) => ({ ...PROD, databaseId: `${m}-db` }), code: 'database_mismatch' },
  { field: 'emulatorHost', build: (m) => ({ ...EMU, emulatorHost: `${m}:8080` }), code: 'emulator_host_not_loopback' },
];

describe('firestore target policy — stable, non-sensitive codes (rule O)', () => {
  it('O01 code list has exactly 36 unique, snake_case codes and is frozen', () => {
    expect(FIRESTORE_TARGET_ERROR_CODES).toHaveLength(36);
    expect(new Set(FIRESTORE_TARGET_ERROR_CODES).size).toBe(FIRESTORE_TARGET_ERROR_CODES.length);
    for (const code of FIRESTORE_TARGET_ERROR_CODES) expect(code).toMatch(/^[a-z][a-z0-9_]*$/);
    expect(Object.isFrozen(FIRESTORE_TARGET_ERROR_CODES)).toBe(true);
  });

  it('O02 the tables cover every listed code and nothing else', () => {
    const covered = new Set<string>([
      ...refuseRows.map((row) => row.code),
      ...hostRows.map((row) => row.code),
      ...bypassRows.map((row) => row.code),
    ]);
    expect([...covered].sort()).toEqual([...FIRESTORE_TARGET_ERROR_CODES].sort());
  });

  it.each(markerRows)('O03 refusal for a $field value is value-independent and carries no part of it', ({ build, code }) => {
    const first = resolveFirestoreTarget(build(MARKER_A));
    const second = resolveFirestoreTarget(build(MARKER_B));
    expect(first).toEqual({ ok: false, code });
    expect(second).toEqual(first);
    expect(Object.keys(first).sort()).toEqual(['code', 'ok']);
    expect(JSON.stringify(first)).not.toContain(MARKER_A);
    expect(JSON.stringify(second)).not.toContain(MARKER_B);
    expect(Object.isFrozen(first)).toBe(true);
  });

  it('O04 allow decisions and targets are frozen', () => {
    for (const input of [PROD, QA, EMU]) {
      const decision = resolveFirestoreTarget(input);
      expect(Object.isFrozen(decision)).toBe(true);
      if (decision.ok) expect(Object.isFrozen(decision.target)).toBe(true);
      else expect.unreachable('expected an allowed decision');
    }
  });
});

// --------------------------------------------- immutability / determinism ---

const immutableRows: Array<{ label: string; input: Input }> = [
  { label: 'production allow', input: PROD },
  { label: 'qa allow', input: QA },
  { label: 'emulator allow', input: EMU },
  { label: 'refusal', input: { ...QA, databaseId: '(default)' } },
];

describe('firestore target policy — inputs are not mutated', () => {
  it.each(immutableRows)('I01 deep-frozen $label input is read without change', ({ input }) => {
    const snapshot = JSON.stringify(input);
    const frozen = deepFreeze({ ...input });
    expect(() => resolveFirestoreTarget(frozen)).not.toThrow();
    expect(JSON.stringify(frozen)).toBe(snapshot);
  });
});

describe('firestore target policy — deterministic decisions and cache identity', () => {
  it('D01 same input, repeated calls and equal copies give equal decisions', () => {
    for (const input of [PROD, QA, EMU, { ...QA, databaseId: '(default)' }]) {
      const first = resolveFirestoreTarget(input);
      expect(resolveFirestoreTarget(input)).toEqual(first);
      expect(resolveFirestoreTarget({ ...input })).toEqual(first);
    }
  });

  it('D02 key order does not change the decision', () => {
    const reversed = Object.fromEntries(Object.entries(QA).reverse()) as Input;
    expect(resolveFirestoreTarget(reversed)).toEqual(resolveFirestoreTarget(QA));
  });

  it('D03 production cache identity is the exact documented string, implicit or explicit (default)', () => {
    expect(identityOf(PROD)).toBe('["firestore-target/v1","production","oracly-7f613","(default)","live"]');
    expect(identityOf({ ...PROD, databaseId: '(default)' }))
      .toBe('["firestore-target/v1","production","oracly-7f613","(default)","live"]');
  });

  it('D05 QA cache identity is the exact documented string', () => {
    expect(identityOf(QA)).toBe('["firestore-target/v1","qa","oracly-7f613","oracly-play-qa","live"]');
  });

  it('D06 emulator cache identity is the exact documented string', () => {
    expect(identityOf(EMU))
      .toBe('["firestore-target/v1","emulator","demo-oracly","(default)","emulator:127.0.0.1:8080"]');
  });

  it('D04 different runtimes, projects, databases and emulator targets never share a cache identity', () => {
    const rows: Array<{ input: Input; identity: string }> = [
      { input: PROD, identity: '["firestore-target/v1","production","oracly-7f613","(default)","live"]' },
      { input: QA, identity: '["firestore-target/v1","qa","oracly-7f613","oracly-play-qa","live"]' },
      { input: EMU, identity: '["firestore-target/v1","emulator","demo-oracly","(default)","emulator:127.0.0.1:8080"]' },
      { input: { ...EMU, emulatorHost: 'localhost:8080' },
        identity: '["firestore-target/v1","emulator","demo-oracly","(default)","emulator:localhost:8080"]' },
      { input: { ...EMU, emulatorHost: '[::1]:8080' },
        identity: '["firestore-target/v1","emulator","demo-oracly","(default)","emulator:[::1]:8080"]' },
      { input: { ...EMU, emulatorHost: '127.0.0.1:8081' },
        identity: '["firestore-target/v1","emulator","demo-oracly","(default)","emulator:127.0.0.1:8081"]' },
      { input: { ...EMU, databaseId: 'oracly-play-qa' },
        identity: '["firestore-target/v1","emulator","demo-oracly","oracly-play-qa","emulator:127.0.0.1:8080"]' },
      { input: { ...EMU, context: 'unit_test' },
        identity: '["firestore-target/v1","unit_test","demo-oracly","(default)","emulator:127.0.0.1:8080"]' },
      { input: { ...EMU, context: 'integration_test' },
        identity: '["firestore-target/v1","integration_test","demo-oracly","(default)","emulator:127.0.0.1:8080"]' },
      { input: { ...EMU, context: 'local_development' },
        identity: '["firestore-target/v1","local_development","demo-oracly","(default)","emulator:127.0.0.1:8080"]' },
      { input: { ...EMU, context: 'mutation_test' },
        identity: '["firestore-target/v1","mutation_test","demo-oracly","(default)","emulator:127.0.0.1:8080"]' },
    ];
    for (const row of rows) expect(identityOf(row.input)).toBe(row.identity);
    expect(new Set(rows.map((row) => row.identity)).size).toBe(rows.length);
  });
});

// ------------------------------------------------- traceable constants (Q) ---

describe('firestore target policy — constants come from verified code (rule Q)', () => {
  it('Q01 live pairings, approved demo project and contexts equal independent contract literals', () => {
    // Literals copied from the verified sources, not from the module:
    // backend/scripts/deploy-cloud-run.sh:12 SERVICE default 'oracly-api'
    expect(PRODUCTION_SERVICE).toBe('oracly-api');
    // backend/src/reading/reading-billing-qa.ts:6
    expect(PLAY_QA_SERVICE).toBe('oracly-api-play-qa');
    // backend/scripts/deploy-cloud-run.sh:11,20,38 (project / FIREBASE_PROJECT_ID pinned)
    expect(LIVE_PROJECT_ID).toBe('oracly-7f613');
    // backend/src/config.ts:438 unset FIRESTORE_DATABASE_ID -> '(default)'
    expect(PRODUCTION_DATABASE_ID).toBe('(default)');
    // backend/src/reading/reading-billing-qa.ts:5
    expect(PLAY_QA_DATABASE_ID).toBe('oracly-play-qa');
    // backend/emulator/reading-transaction-f15.test.ts:67, reading-credit-ledger.test.ts:52
    expect([...APPROVED_EMULATOR_PROJECTS]).toEqual(['demo-oracly']);
    expect(Object.isFrozen(APPROVED_EMULATOR_PROJECTS)).toBe(true);
    // W-09 / WP1 context contract (D-146 / D-147 PO decisions)
    expect([...FIRESTORE_RUNTIME_CONTEXTS]).toEqual([
      'local_development', 'unit_test', 'integration_test', 'emulator', 'mutation_test',
      'qa', 'staging', 'production', 'maintenance',
    ]);
    expect(Object.isFrozen(FIRESTORE_RUNTIME_CONTEXTS)).toBe(true);
    // The two live services and the two live databases are distinct.
    expect(PRODUCTION_SERVICE).not.toBe(PLAY_QA_SERVICE);
    expect(PRODUCTION_DATABASE_ID).not.toBe(PLAY_QA_DATABASE_ID);
  });
});
