/**
 * W-09 / WP2 — M3: pure tests of the Firestore startup gate
 * (src/firestore-target-startup-gate.ts) and of the chain index.ts runs:
 * loadConfig(env) → assertFirestoreStartupTarget({ snapshot, config, recheck }).
 *
 * Catalog (FROZEN, d161 §4.2 / d160 4.C.6 / d162 R6 / d163 E2.4): A 9 · B 50 ·
 * C 18 · E 5 · O 2 · F 11 · J 3 · K 14 · L 7 · G 16 · H 5 · I 7 = 147.
 *
 * No SDK is imported, no vi.mock, no process.env input (explicit env objects
 * only), no network, no credentials. index.ts is never imported (it awaits
 * buildServer and listens); its order is checked as source text (I group).
 * Not production evidence.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type AppConfig } from '../src/config.js';
import { FIRESTORE_TARGET_ERROR_CODES } from '../src/firestore-target-policy.js';
import {
  FIRESTORE_ENV_SNAPSHOT_KEYS,
  assertFirestoreStartupTarget,
  deriveFirestoreStartupContext,
  firestoreTargetInputFor,
  readFirestoreEnvSnapshot,
  type FirestoreEnvSnapshot,
} from '../src/firestore-target-startup-gate.js';
import {
  PLAY_QA_DATABASE_ID,
  PLAY_QA_SERVICE,
  PLAY_QA_STAGING_BUCKET,
  PLAY_QA_TASK_QUEUE,
} from '../src/reading/reading-billing-qa.js';

type Env = Record<string, string>;
type Outcome =
  | { ok: true; target: ReturnType<typeof assertFirestoreStartupTarget> }
  | { ok: false; message: string; error: unknown };

const QA_ORIGIN = 'https://oracly-api-play-qa-uya7zqzwra-ew.a.run.app';
const QA_TAG_ORIGIN = 'https://secgate1126---oracly-api-play-qa-uya7zqzwra-ew.a.run.app';
const QA_TASK_ACCOUNT = 'oracly-api-qa-runtime@oracly-7f613.iam.gserviceaccount.com';

const PROD: Env = { K_SERVICE: 'oracly-api', APP_ENV: 'production', NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'oracly-7f613' };
const QA: Env = {
  OPENAI_API_KEY: '',
  OPENAI_VISION: 'false',
  K_SERVICE: PLAY_QA_SERVICE,
  FIRESTORE_DATABASE_ID: PLAY_QA_DATABASE_ID,
  ORACLY_READING_BILLING_QA: 'true',
  READING_STAGING_BUCKET: PLAY_QA_STAGING_BUCKET,
  READING_TASK_QUEUE: PLAY_QA_TASK_QUEUE,
  READING_TASK_TARGET_URL: `${QA_ORIGIN}/internal/reading-tasks/process`,
  READING_TASK_AUDIENCE: QA_ORIGIN,
  READING_TASK_PINNED_TARGET_URL: `${QA_TAG_ORIGIN}/internal/reading-tasks/process`,
  READING_TASK_PINNED_AUDIENCE: QA_ORIGIN,
  READING_TASK_SERVICE_ACCOUNT: QA_TASK_ACCOUNT,
  GOOGLE_PLAY_USE_ADC: 'true',
  APP_ENV: 'production',
  NODE_ENV: 'production',
  FIREBASE_PROJECT_ID: 'oracly-7f613',
};
const EMU: Env = { APP_ENV: 'development', FIRESTORE_EMULATOR_HOST: '127.0.0.1:9', FIREBASE_PROJECT_ID: 'demo-oracly', FIRESTORE_DATABASE_ID: '(default)' };

function without(env: Env, ...keys: string[]): Env {
  const copy = { ...env };
  for (const key of keys) delete copy[key];
  return copy;
}

function chain(env: Env, opts: { recheck?: Env; config?: Partial<AppConfig> } = {}): Outcome {
  let config: AppConfig;
  try {
    config = loadConfig(env);
  } catch (error) {
    return { ok: false, message: (error as Error).message, error };
  }
  const effective = { ...config, ...(opts.config ?? {}) } as AppConfig;
  try {
    const target = assertFirestoreStartupTarget({
      snapshot: readFirestoreEnvSnapshot(env),
      config: effective,
      recheck: readFirestoreEnvSnapshot(opts.recheck ?? env),
    });
    return { ok: true, target };
  } catch (error) {
    return { ok: false, message: (error as Error).message, error };
  }
}

const results: Array<{ id: string; outcome: Outcome }> = [];
function expectRefusal(id: string, outcome: Outcome, message: string) {
  results.push({ id, outcome });
  expect(outcome.ok, id).toBe(false);
  if (!outcome.ok) expect(outcome.message).toBe(message);
}
function expectAccepted(id: string, outcome: Outcome) {
  results.push({ id, outcome });
  expect(outcome.ok, id).toBe(true);
  return (outcome as Extract<Outcome, { ok: true }>).target;
}

const FT = (code: string) => `firestore_target:${code}`;

// ---------------------------------------------------------------------------
describe('A — context derivation (9)', () => {
  const snap = (env: Env) => readFirestoreEnvSnapshot(env);
  const rows: Array<[string, Env, string]> = [
    ['A01', { K_SERVICE: 'oracly-api' }, 'production'],
    ['A02', { K_SERVICE: 'oracly-api-play-qa' }, 'qa'],
    ['A03', { K_SERVICE: ' oracly-api-play-qa ' }, 'qa'],
    ['A04', { K_SERVICE: 'oracly-api-test' }, 'production'],
    ['A05', { K_SERVICE: '' }, 'production'],
    ['A06', { K_SERVICE: '   ' }, 'production'],
    ['A07', { CLOUD_RUN_JOB: 'oracly-job-test' }, 'production'],
    ['A08', { CLOUD_RUN_JOB: '' }, 'production'],
    ['A09', {}, 'local_development'],
  ];
  for (const [id, env, context] of rows) {
    it(`${id} ${JSON.stringify(env)} → ${context}`, () => {
      expect(deriveFirestoreStartupContext(snap(env))).toBe(context);
    });
  }
});

// ---------------------------------------------------------------------------
describe('B — matrix chain (50)', () => {
  it('B01 r1 production service, exact production claims, live project, DB unset → accepted (implicit default)', () => {
    const target = expectAccepted('B01', chain(PROD));
    expect(target).toEqual({
      context: 'production', projectId: 'oracly-7f613', databaseId: '(default)', databaseSource: 'production_implicit_default', emulatorHost: null,
      cacheIdentity: JSON.stringify(['firestore-target/v1', 'production', 'oracly-7f613', '(default)', 'live']),
    });
  });
  it('B02 r2 Play QA service + its own database → accepted qa explicit', () => {
    const target = expectAccepted('B02', chain(QA));
    expect(target).toMatchObject({ context: 'qa', projectId: 'oracly-7f613', databaseId: PLAY_QA_DATABASE_ID, databaseSource: 'explicit', emulatorHost: null });
  });
  const refusals: Array<[string, string, Env, string]> = [
    ['B03', 'r3 QA APP_ENV staging', { ...QA, APP_ENV: 'staging' }, FT('env_claim_conflict')],
    ['B04', 'r4 production APP_ENV staging', { ...PROD, APP_ENV: 'staging' }, FT('env_claim_conflict')],
    ['B05', 'r5 production / test', { ...PROD, NODE_ENV: 'test' }, FT('env_claim_conflict')],
    ['B06', 'r5 production / development', { ...PROD, NODE_ENV: 'development' }, FT('env_claim_conflict')],
    ['B07', 'r6 production / banana', { ...PROD, NODE_ENV: 'banana' }, FT('node_env_unrecognized')],
    ['B08', 'r7 APP_ENV absent / production', without(PROD, 'APP_ENV'), FT('env_claim_missing')],
    ['B09', 'r7b production / NODE_ENV absent', without(PROD, 'NODE_ENV'), FT('env_claim_missing')],
    ['B10', 'r7c prod / NODE_ENV absent', { ...without(PROD, 'NODE_ENV'), APP_ENV: 'prod' }, FT('app_env_unrecognized')],
    ['B11', 'r7d APP_ENV absent / prod', { ...without(PROD, 'APP_ENV'), NODE_ENV: 'prod' }, FT('node_env_unrecognized')],
    ['B12', 'r7d APP_ENV absent / Production', { ...without(PROD, 'APP_ENV'), NODE_ENV: 'Production' }, FT('node_env_unrecognized')],
    ['B13', 'r7d APP_ENV absent / PRODUCTION', { ...without(PROD, 'APP_ENV'), NODE_ENV: 'PRODUCTION' }, FT('node_env_unrecognized')],
    ['B14', "r7d APP_ENV absent / ' Production '", { ...without(PROD, 'APP_ENV'), NODE_ENV: ' Production ' }, FT('node_env_unrecognized')],
    ['B15', 'r7d APP_ENV absent / tab production', { ...without(PROD, 'APP_ENV'), NODE_ENV: '\tproduction' }, FT('node_env_unrecognized')],
    ['B16', 'r8 both absent (G10E first)', without(PROD, 'APP_ENV', 'NODE_ENV'), 'app_env:cloud_run_env_missing'],
    ['B17', "r9 '' / production", { ...PROD, APP_ENV: '' }, 'app_env:cloud_run_app_env_empty'],
    ['B18', 'r10 qa / -', { ...without(PROD, 'NODE_ENV'), APP_ENV: 'qa' }, 'app_env:cloud_run_app_env_unrecognized'],
    ['B19', 'r10b absent / qa', { ...without(PROD, 'APP_ENV'), NODE_ENV: 'qa' }, 'app_env:cloud_run_unlocked'],
    ['B20', 'r11 development / -', { ...without(PROD, 'NODE_ENV'), APP_ENV: 'development' }, 'app_env:cloud_run_unlocked'],
    ['B21', 'r12 absent / banana', { ...without(PROD, 'APP_ENV'), NODE_ENV: 'banana' }, 'app_env:cloud_run_unlocked'],
    ['B22', 'r14 production + emulator host', { ...PROD, FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' }, FT('cloud_run_emulator_host_present')],
    ['B23', 'r14 QA + emulator host', { ...QA, FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' }, FT('cloud_run_emulator_host_present')],
    ['B24', "r14 production + emulator host ''", { ...PROD, FIRESTORE_EMULATOR_HOST: '' }, FT('cloud_run_emulator_host_present')],
    ['B25', 'r15 local, live project, no emulator host', { APP_ENV: 'development', FIREBASE_PROJECT_ID: 'oracly-7f613' }, FT('live_target_forbidden_in_context')],
    ['B26', 'r16 local, APP_ENV production, no K_SERVICE', { APP_ENV: 'production', NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'oracly-7f613' }, FT('env_claim_conflict')],
    ['B28', 'r18 NODE_ENV test, APP_ENV absent, no host', { NODE_ENV: 'test' }, FT('live_target_forbidden_in_context')],
    ['B30', 'r19 production service + QA database', { ...PROD, FIRESTORE_DATABASE_ID: PLAY_QA_DATABASE_ID }, FT('production_rejects_qa_database')],
    ['B31', 'r20 emulator without database', without(EMU, 'FIRESTORE_DATABASE_ID'), FT('emulator_database_missing')],
    ['B33', 'r21 prod / production on production service', { ...PROD, APP_ENV: 'prod' }, FT('app_env_unrecognized')],
    ['B34', 'r21 prod / production on QA service', { ...QA, APP_ENV: 'prod' }, FT('app_env_unrecognized')],
    ['B35', 'r22 Production / production', { ...PROD, APP_ENV: 'Production' }, FT('app_env_unrecognized')],
    ['B36', 'r22 PRODUCTION / production', { ...PROD, APP_ENV: 'PRODUCTION' }, FT('app_env_unrecognized')],
    ['B37', "r23 ' production'", { ...PROD, APP_ENV: ' production' }, FT('app_env_unrecognized')],
    ['B38', "r23 'production '", { ...PROD, APP_ENV: 'production ' }, FT('app_env_unrecognized')],
    ['B39', 'r23 production + newline', { ...PROD, APP_ENV: 'production\n' }, FT('app_env_unrecognized')],
    ['B40', 'r24 production / prod', { ...PROD, NODE_ENV: 'prod' }, FT('node_env_unrecognized')],
    ['B41', 'r24 production / Production', { ...PROD, NODE_ENV: 'Production' }, FT('node_env_unrecognized')],
    ['B42', 'r24 production / PRODUCTION', { ...PROD, NODE_ENV: 'PRODUCTION' }, FT('node_env_unrecognized')],
    ['B43', 'r24 production / tab production', { ...PROD, NODE_ENV: '\tproduction' }, FT('node_env_unrecognized')],
    ['B44', 'r25 staging / prod', { ...PROD, APP_ENV: 'staging', NODE_ENV: 'prod' }, FT('node_env_unrecognized')],
    ['B45', 'r25 development / prod (G10E first)', { ...PROD, APP_ENV: 'development', NODE_ENV: 'prod' }, 'app_env:cloud_run_unlocked'],
    ['B46', 'r25 prod / staging', { ...PROD, APP_ENV: 'prod', NODE_ENV: 'staging' }, FT('app_env_unrecognized')],
    ['B47', 'r25 prod / development', { ...PROD, APP_ENV: 'prod', NODE_ENV: 'development' }, FT('app_env_unrecognized')],
    ['B48', 'r26 local emulator + Production', { ...EMU, APP_ENV: 'Production' }, FT('env_claim_conflict')],
    ['B49', "r26 local emulator + ' PROD '", { ...EMU, APP_ENV: ' PROD ' }, FT('env_claim_conflict')],
  ];
  for (const [id, label, env, message] of refusals) {
    it(`${id} ${label} → ${message}`, () => {
      expectRefusal(id, chain(env), message);
    });
  }
  it('B27 r17 local full imitation of the production claims → accepted (NOT identity / IAM evidence)', () => {
    const target = expectAccepted('B27', chain({ ...PROD }));
    expect(target.context).toBe('production');
  });
  it('B29 r18 emulator + NODE_ENV test → accepted', () => {
    expect(expectAccepted('B29', chain({ ...EMU, NODE_ENV: 'test' }))).toMatchObject({ context: 'local_development', projectId: 'demo-oracly', emulatorHost: '127.0.0.1:9' });
  });
  it("B32 r20 emulator + explicit '(default)' → accepted", () => {
    expect(expectAccepted('B32', chain(EMU))).toMatchObject({ databaseId: '(default)', databaseSource: 'explicit' });
  });
  it("B50 r26 emulator + ' Development ' → accepted", () => {
    expect(expectAccepted('B50', chain({ ...EMU, APP_ENV: ' Development ' }))).toMatchObject({ context: 'local_development' });
  });
});

// ---------------------------------------------------------------------------
describe('C — extra rows (18)', () => {
  const rows: Array<[string, string, Env, string]> = [
    ['C01', 'E-P1 production project absent', without(PROD, 'FIREBASE_PROJECT_ID'), FT('project_missing')],
    ['C02', "production project 'oracly-other1'", { ...PROD, FIREBASE_PROJECT_ID: 'oracly-other1' }, FT('project_mismatch')],
    ['C03', "production project 'BAD'", { ...PROD, FIREBASE_PROJECT_ID: 'BAD' }, FT('project_invalid')],
    ['C04', 'QA project absent', without(QA, 'FIREBASE_PROJECT_ID'), FT('project_missing')],
    ['C05', 'QA project wrong', { ...QA, FIREBASE_PROJECT_ID: 'oracly-other1' }, FT('project_mismatch')],
    ['C06', "production DB 'other-db'", { ...PROD, FIRESTORE_DATABASE_ID: 'other-db' }, FT('database_mismatch')],
    ['C07', "production DB 'bad id!'", { ...PROD, FIRESTORE_DATABASE_ID: 'bad id!' }, FT('database_invalid')],
    ['C09', "K_SERVICE ''", { ...PROD, K_SERVICE: '' }, FT('cloud_run_claim_blank')],
    ['C10', "K_SERVICE '   '", { ...PROD, K_SERVICE: '   ' }, FT('cloud_run_claim_blank')],
    ['C11', "K_SERVICE 'oracly-api-test' + locked", { ...PROD, K_SERVICE: 'oracly-api-test' }, FT('service_unknown')],
    ['C13', 'QA DB absent (config first)', without(QA, 'FIRESTORE_DATABASE_ID'), 'firestore_database:missing'],
    ['C14', "QA DB '(default)' (config first)", { ...QA, FIRESTORE_DATABASE_ID: '(default)' }, 'firestore_database:qa_mismatch'],
    ['C15', "QA DB 'other-db' (config first)", { ...QA, FIRESTORE_DATABASE_ID: 'other-db' }, 'firestore_database:qa_mismatch'],
    ['C16', 'QA bucket not QA (config first)', { ...QA, READING_STAGING_BUCKET: 'd161-sentinel-bucket' }, 'play_qa_isolation:storage'],
    ['C17', 'E-I1 a policy field longer than 256', { ...PROD, FIREBASE_PROJECT_ID: 'a'.repeat(300) }, FT('input_invalid')],
    ['C18', "QA project 'BAD'", { ...QA, FIREBASE_PROJECT_ID: 'BAD' }, FT('project_invalid')],
  ];
  for (const [id, label, env, message] of rows) {
    it(`${id} ${label} → ${message}`, () => {
      expectRefusal(id, chain(env), message);
    });
  }
  it("C08 production DB explicit '(default)' → accepted explicit", () => {
    expect(expectAccepted('C08', chain({ ...PROD, FIRESTORE_DATABASE_ID: '(default)' }))).toMatchObject({ databaseId: '(default)', databaseSource: 'explicit' });
  });
  it('C12 QA service name with surrounding spaces → accepted qa', () => {
    expect(expectAccepted('C12', chain({ ...QA, K_SERVICE: ` ${PLAY_QA_SERVICE} ` }))).toMatchObject({ context: 'qa' });
  });
});

// ---------------------------------------------------------------------------
describe('E — sdk_target_mismatch, injected config (5)', () => {
  const rows: Array<[string, string, Env, Partial<AppConfig>]> = [
    ['E01', 'project differs', PROD, { firebaseProjectId: 'oracly-other1' }],
    ['E02', 'database differs', PROD, { firestoreDatabaseId: PLAY_QA_DATABASE_ID }],
    ['E03', 'config.appEnv not production', PROD, { appEnv: 'development' }],
    ['E04', 'entitlementDurableRequired false', PROD, { entitlementDurableRequired: false }],
    ['E05', 'emulator target, config database differs', EMU, { firestoreDatabaseId: 'other-db' }],
  ];
  for (const [id, label, env, config] of rows) {
    it(`${id} ${label} → firestore_target:sdk_target_mismatch`, () => {
      expectRefusal(id, chain(env, { config }), FT('sdk_target_mismatch'));
    });
  }
});

describe('O — playQaService equality (2)', () => {
  it('O01 playQaService true in a production context → sdk_target_mismatch', () => {
    expectRefusal('O01', chain(PROD, { config: { playQaService: true } }), FT('sdk_target_mismatch'));
  });
  it('O02 playQaService false in a qa context → sdk_target_mismatch', () => {
    expectRefusal('O02', chain(QA, { config: { playQaService: false } }), FT('sdk_target_mismatch'));
  });
});

// ---------------------------------------------------------------------------
describe('F — env_snapshot_changed (11)', () => {
  const rows: Array<[string, string, Env, Env]> = [
    ['F01', 'APP_ENV production → staging', PROD, { ...PROD, APP_ENV: 'staging' }],
    ['F02', 'NODE_ENV production → development', PROD, { ...PROD, NODE_ENV: 'development' }],
    ['F03', 'K_SERVICE oracly-api → oracly-api-play-qa', PROD, { ...PROD, K_SERVICE: 'oracly-api-play-qa' }],
    ['F04', 'FIREBASE_PROJECT_ID → oracly-other1', PROD, { ...PROD, FIREBASE_PROJECT_ID: 'oracly-other1' }],
    ['F05', "FIRESTORE_DATABASE_ID undefined → '(default)'", PROD, { ...PROD, FIRESTORE_DATABASE_ID: '(default)' }],
    ['F06', 'CLOUD_RUN_JOB undefined → oracly-job-test (TOCTOU)', PROD, { ...PROD, CLOUD_RUN_JOB: 'oracly-job-test' }],
    ['F07', 'GOOGLE_CLOUD_UNIVERSE_DOMAIN undefined → sentinel', PROD, { ...PROD, GOOGLE_CLOUD_UNIVERSE_DOMAIN: 'sentinel-universe.invalid' }],
    ['F08', 'FIRESTORE_EMULATOR_HOST 127.0.0.1:9 → 127.0.0.1:10 (emulator base)', EMU, { ...EMU, FIRESTORE_EMULATOR_HOST: '127.0.0.1:10' }],
    ['F09', "GOOGLE_CLOUD_UNIVERSE_DOMAIN undefined → ''", PROD, { ...PROD, GOOGLE_CLOUD_UNIVERSE_DOMAIN: '' }],
    ['F10', "FIRESTORE_DATABASE_ID '(default)' → undefined", { ...PROD, FIRESTORE_DATABASE_ID: '(default)' }, PROD],
    ['F11', 'FIRESTORE_EMULATOR_HOST undefined → 127.0.0.9:65000 (TOCTOU)', PROD, { ...PROD, FIRESTORE_EMULATOR_HOST: '127.0.0.9:65000' }],
  ];
  for (const [id, label, s0, s1] of rows) {
    it(`${id} ${label} → firestore_target:env_snapshot_changed`, () => {
      expect(chain(s0).ok, `${id} S0 alone passes steps 0–3`).toBe(true);
      expectRefusal(id, chain(s0, { recheck: s1 }), FT('env_snapshot_changed'));
    });
  }
});

// ---------------------------------------------------------------------------
describe('J — universe domain, single violation (3)', () => {
  it('J01 production + universe set → universe_domain_present', () => {
    expectRefusal('J01', chain({ ...PROD, GOOGLE_CLOUD_UNIVERSE_DOMAIN: 'sentinel-universe.invalid' }), FT('universe_domain_present'));
  });
  it("J02 production + universe '' → universe_domain_present", () => {
    expectRefusal('J02', chain({ ...PROD, GOOGLE_CLOUD_UNIVERSE_DOMAIN: '' }), FT('universe_domain_present'));
  });
  it('J03 QA + universe set → universe_domain_present', () => {
    expectRefusal('J03', chain({ ...QA, GOOGLE_CLOUD_UNIVERSE_DOMAIN: 'sentinel-universe.invalid' }), FT('universe_domain_present'));
  });
});

// ---------------------------------------------------------------------------
describe('K — multiple violations: fixed priority (14)', () => {
  const U = 'sentinel-universe.invalid';
  it('K1 G10E refusal + universe → app_env:cloud_run_unlocked', () => {
    expectRefusal('K1', chain({ ...PROD, APP_ENV: 'development', GOOGLE_CLOUD_UNIVERSE_DOMAIN: U }), 'app_env:cloud_run_unlocked');
  });
  it('K2 G10E refusal + WP1 refusal → app_env:cloud_run_unlocked', () => {
    expectRefusal('K2', chain({ ...PROD, APP_ENV: 'development', NODE_ENV: 'banana' }), 'app_env:cloud_run_unlocked');
  });
  it('K3 QA DB missing + WP1 env refusal → firestore_database:missing', () => {
    expectRefusal('K3', chain({ ...without(QA, 'FIRESTORE_DATABASE_ID'), APP_ENV: 'prod' }), 'firestore_database:missing');
  });
  it('K4 WP1 refusal + universe → app_env_unrecognized', () => {
    expectRefusal('K4', chain({ ...PROD, APP_ENV: 'prod', GOOGLE_CLOUD_UNIVERSE_DOMAIN: U }), FT('app_env_unrecognized'));
  });
  it('K5 WP1 refusal + S0≠S1 → the WP1 code (on S0)', () => {
    expectRefusal('K5', chain({ ...PROD, APP_ENV: 'prod' }, { recheck: PROD }), FT('app_env_unrecognized'));
  });
  it('K6 universe in S0 + S0≠S1 → universe_domain_present', () => {
    expectRefusal('K6', chain({ ...PROD, GOOGLE_CLOUD_UNIVERSE_DOMAIN: U }, { recheck: PROD }), FT('universe_domain_present'));
  });
  it('K7 universe only in S1 → env_snapshot_changed', () => {
    expectRefusal('K7', chain(PROD, { recheck: { ...PROD, GOOGLE_CLOUD_UNIVERSE_DOMAIN: U } }), FT('env_snapshot_changed'));
  });
  it('K8 S0≠S1 + injected project mismatch → env_snapshot_changed', () => {
    expectRefusal('K8', chain(PROD, { recheck: { ...PROD, NODE_ENV: 'development' }, config: { firebaseProjectId: 'oracly-other1' } }), FT('env_snapshot_changed'));
  });
  it('K9 S0≠S1 + playQaService mismatch → env_snapshot_changed', () => {
    expectRefusal('K9', chain(PROD, { recheck: { ...PROD, APP_ENV: 'staging' }, config: { playQaService: true } }), FT('env_snapshot_changed'));
  });
  it('K10 emulator + universe → universe_domain_present (no local exception)', () => {
    expectRefusal('K10', chain({ ...EMU, GOOGLE_CLOUD_UNIVERSE_DOMAIN: U }), FT('universe_domain_present'));
  });
  it("K11 production + emulator host + APP_ENV 'Production' → cloud_run_emulator_host_present", () => {
    expectRefusal('K11', chain({ ...PROD, FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', APP_ENV: 'Production' }), FT('cloud_run_emulator_host_present'));
  });
  it("K12 unknown service + APP_ENV 'prod' → app_env_unrecognized", () => {
    expectRefusal('K12', chain({ ...PROD, K_SERVICE: 'oracly-api-test', APP_ENV: 'prod' }), FT('app_env_unrecognized'));
  });
  it('K13 job + unknown service → cloud_run_job_unsupported', () => {
    expectRefusal('K13', chain({ ...PROD, K_SERVICE: 'oracly-api-test', CLOUD_RUN_JOB: 'oracly-job-test' }), FT('cloud_run_job_unsupported'));
  });
  it('K14 injected project + playQaService mismatch → one code sdk_target_mismatch', () => {
    expectRefusal('K14', chain(PROD, { config: { firebaseProjectId: 'oracly-other1', playQaService: true } }), FT('sdk_target_mismatch'));
  });
});

// ---------------------------------------------------------------------------
describe('L — Cloud Run job (7)', () => {
  const JOB = { CLOUD_RUN_JOB: 'oracly-job-test' };
  const rows: Array<[string, string, Env, string]> = [
    ['L01', 'job only, full production claims', { ...without(PROD, 'K_SERVICE'), ...JOB }, FT('cloud_run_job_unsupported')],
    ['L02', "job only, APP_ENV 'prod'", { ...without(PROD, 'K_SERVICE'), ...JOB, APP_ENV: 'prod' }, FT('app_env_unrecognized')],
    ['L03', 'job only, APP_ENV development (G10E blind spot)', { ...JOB, APP_ENV: 'development', FIREBASE_PROJECT_ID: 'oracly-7f613' }, FT('cloud_run_job_unsupported')],
    ['L04', 'service + job, full production claims', { ...PROD, ...JOB }, FT('cloud_run_job_unsupported')],
    ['L05', "blank job ''", { ...without(PROD, 'K_SERVICE'), CLOUD_RUN_JOB: '' }, FT('cloud_run_claim_blank')],
    ['L06', 'blank job + service', { ...PROD, CLOUD_RUN_JOB: '  ' }, FT('cloud_run_claim_blank')],
    ['L07', 'job + emulator host', { ...without(PROD, 'K_SERVICE'), ...JOB, FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' }, FT('cloud_run_emulator_host_present')],
  ];
  for (const [id, label, env, message] of rows) {
    it(`${id} ${label} → ${message}`, () => {
      expectRefusal(id, chain(env), message);
    });
  }
});

// ---------------------------------------------------------------------------
const GATE_SOURCE_PATH = fileURLToPath(new URL('../src/firestore-target-startup-gate.ts', import.meta.url));
const INDEX_SOURCE_PATH = fileURLToPath(new URL('../src/index.ts', import.meta.url));
const SRC_DIR = fileURLToPath(new URL('../src/', import.meta.url));
const WP1_CODES = [
  'input_invalid', 'input_unknown_field', 'context_missing', 'context_unknown', 'cloud_run_claim_blank',
  'cloud_run_emulator_host_present', 'staging_target_unapproved', 'maintenance_live_access_unapproved',
  'app_env_blank', 'app_env_unrecognized', 'node_env_blank', 'node_env_unrecognized', 'env_claim_missing',
  'env_claim_conflict', 'context_cloud_run_conflict', 'cloud_run_service_missing', 'cloud_run_job_unsupported',
  'service_unknown', 'service_context_mismatch', 'project_missing', 'project_invalid', 'project_mismatch',
  'database_missing', 'database_invalid', 'database_mismatch', 'production_rejects_qa_database',
  'qa_rejects_production_database', 'live_target_forbidden_in_context', 'demo_project_requires_emulator',
  'emulator_host_missing', 'emulator_host_invalid', 'emulator_host_not_loopback', 'emulator_port_invalid',
  'emulator_project_not_demo', 'emulator_project_unapproved', 'emulator_database_missing',
];
const GATE_CODES = ['sdk_target_mismatch', 'env_snapshot_changed', 'universe_domain_present'];

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function refusalError(env: Env, opts: { recheck?: Env; config?: Partial<AppConfig> } = {}): Error {
  const outcome = chain(env, opts);
  expect(outcome.ok).toBe(false);
  return (outcome as Extract<Outcome, { ok: false }>).error as Error;
}

const SENTINELS = ['sentinel-proj-d160', 'sentinel-db-d160', '127.0.0.9:65000', 'sentinel-universe.invalid', 'sentinel-appenv-d160', 'sentinel-openai-d160', 'g04-sentinel-secret'];
const G5_CASES: Array<[string, () => Error]> = [
  ['sdk_target_mismatch', () => refusalError({ ...PROD, OPENAI_API_KEY: 'sentinel-openai-d160' }, { config: { firebaseProjectId: 'sentinel-proj-d160', firestoreDatabaseId: 'sentinel-db-d160' } })],
  ['env_snapshot_changed', () => refusalError(PROD, { recheck: { ...PROD, FIRESTORE_EMULATOR_HOST: '127.0.0.9:65000', FIREBASE_PROJECT_ID: 'sentinel-proj-d160' } })],
  ['universe_domain_present', () => refusalError({ ...PROD, GOOGLE_CLOUD_UNIVERSE_DOMAIN: 'sentinel-universe.invalid' })],
  ['service_unknown', () => refusalError({ ...PROD, K_SERVICE: 'oracly-api-test', OPENAI_API_KEY: 'sentinel-openai-d160', AI_JWT_SECRET: 'g04-sentinel-secret' })],
  ['app_env:cloud_run_unlocked', () => refusalError({ ...PROD, APP_ENV: 'development', NODE_ENV: 'sentinel-appenv-d160' })],
];

describe('G — error contract and closed code list (16)', () => {
  it('G01 source: one `…CODES = Object.freeze([` declaration, 36 WP1 codes + 3 gate codes, not exported, no invariant code inside', () => {
    const text = stripComments(readFileSync(GATE_SOURCE_PATH, 'utf8'));
    const declarations = text.match(/const\s+\w*CODES\b[^=]*=\s*Object\.freeze\(\[/g) ?? [];
    expect(declarations).toHaveLength(1);
    expect(declarations[0]).toContain('STARTUP_REJECTION_CODES');
    expect(text).not.toMatch(/export\s+const\s+STARTUP_REJECTION_CODES/);
    expect(text).not.toMatch(/export\s*\{[^}]*STARTUP_REJECTION_CODES/);
    const start = text.indexOf('STARTUP_REJECTION_CODES: readonly string[] = Object.freeze([');
    const block = text.slice(start, text.indexOf(']);', start));
    expect(block).toContain('...FIRESTORE_TARGET_ERROR_CODES,');
    for (const code of GATE_CODES) expect(block).toContain(`'${code}'`);
    expect(block.match(/'[a-z_]+'/g)).toEqual(GATE_CODES.map((c) => `'${c}'`));
    expect(block).not.toContain('firestore_target_gate_invariant');
    expect(FIRESTORE_TARGET_ERROR_CODES.length + GATE_CODES.length).toBe(39);
  });
  it('G02 WP1 FIRESTORE_TARGET_ERROR_CODES: exactly the pinned 36, frozen', () => {
    expect([...FIRESTORE_TARGET_ERROR_CODES]).toEqual(WP1_CODES);
    expect(FIRESTORE_TARGET_ERROR_CODES).toHaveLength(36);
    expect(Object.isFrozen(FIRESTORE_TARGET_ERROR_CODES)).toBe(true);
  });
  it('G03 every catalog refusal is `<scope>:<code>`; gate codes are in the closed 39, never the invariant code', () => {
    const refusals = results.filter((r) => !r.outcome.ok);
    expect(refusals.length).toBeGreaterThan(100);
    const allowed = new Set([...WP1_CODES, ...GATE_CODES]);
    for (const { id, outcome } of refusals) {
      const message = (outcome as Extract<Outcome, { ok: false }>).message;
      expect(message, id).toMatch(/^(firestore_target|app_env|firestore_database|play_qa_isolation):[a-z_]+$/);
      if (message.startsWith('firestore_target:')) {
        const code = message.slice('firestore_target:'.length);
        expect(allowed.has(code), `${id} ${code}`).toBe(true);
        expect(code).not.toBe('firestore_target_gate_invariant');
      }
    }
  });
  it('G04 secret-looking fixture values never appear in a refusal message', () => {
    const env = { ...PROD, K_SERVICE: 'oracly-api-test', AI_JWT_SECRET: 'g04-sentinel-secret', OPENAI_API_KEY: 'sentinel-openai-d160', FIRESTORE_DATABASE_ID: 'sentinel-db-d160' };
    const messages = [
      refusalError(env).message,
      refusalError({ ...PROD, FIREBASE_PROJECT_ID: 'sentinel-proj-d160' }).message,
      refusalError({ ...PROD, FIRESTORE_EMULATOR_HOST: '127.0.0.9:65000' }).message,
    ];
    for (const message of messages) for (const sentinel of SENTINELS) expect(message).not.toContain(sentinel);
    for (const message of messages) expect(message).not.toMatch(/oracly-7f613|oracly-api|production/);
  });
  for (const [code, make] of G5_CASES) {
    it(`G05 ${code}: no own enumerable keys, only stack/message, no cause`, () => {
      const error = make();
      expect(error.message.endsWith(code)).toBe(true);
      expect(Object.keys(error)).toEqual([]);
      expect(Object.getOwnPropertyNames(error).every((n) => n === 'stack' || n === 'message')).toBe(true);
      expect((error as { cause?: unknown }).cause).toBeUndefined();
    });
  }
  for (const [code, make] of G5_CASES) {
    it(`G06 ${code}: util.inspect and stack carry no sentinel value`, () => {
      const error = make();
      const text = `${inspect(error, { depth: 5, showHidden: true })}\n${error.stack ?? ''}`;
      for (const sentinel of SENTINELS) expect(text).not.toContain(sentinel);
    });
  }
  describe('G07', () => {
    afterEach(() => { vi.restoreAllMocks(); });
    it('G07 the gate MODULE writes nothing (console / stdout / stderr); index.ts writes the marker', () => {
      const spies = [
        vi.spyOn(console, 'log'), vi.spyOn(console, 'info'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error'), vi.spyOn(console, 'debug'),
        vi.spyOn(process.stdout, 'write'), vi.spyOn(process.stderr, 'write'),
      ];
      const config = loadConfig(PROD);
      assertFirestoreStartupTarget({ snapshot: readFirestoreEnvSnapshot(PROD), config, recheck: readFirestoreEnvSnapshot(PROD) });
      expect(() => assertFirestoreStartupTarget({ snapshot: readFirestoreEnvSnapshot(PROD), config, recheck: readFirestoreEnvSnapshot({ ...PROD, NODE_ENV: 'x' }) })).toThrow();
      readFirestoreEnvSnapshot(PROD);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      const text = stripComments(readFileSync(GATE_SOURCE_PATH, 'utf8'));
      expect(text).not.toMatch(/console\.|process\.std(out|err)/);
    });
  });
  it('G08 source: fail( only with decision.code or the 3 literals; one `new Error(\'firestore_target:\' +`; includes() membership; no Set', () => {
    const text = stripComments(readFileSync(GATE_SOURCE_PATH, 'utf8'));
    const calls = [...text.matchAll(/(?<![\w.])fail\(([^)]*)\)/g)].map((m) => m[1].trim()).filter((arg) => !arg.startsWith('code:'));
    expect(calls.length).toBeGreaterThan(0);
    for (const arg of calls) expect(['decision.code', ...GATE_CODES.map((c) => `'${c}'`)]).toContain(arg);
    expect(text.match(/new Error\('firestore_target:' \+/g)).toHaveLength(1);
    expect(text).toContain('STARTUP_REJECTION_CODES.includes(code)');
    expect(text).not.toMatch(/(?<![\w])new Set\(/);
    expect(text).not.toMatch(/(?<![\w])Set</);
    expect(text).toContain("'firestore_target_gate_invariant'");
  });
});

// ---------------------------------------------------------------------------
describe('H — purity / raw copy (5)', () => {
  it('H01 snapshot is frozen with exactly the 8 keys, raw values (no trim, empty kept)', () => {
    const s = readFirestoreEnvSnapshot({ ...PROD, FIRESTORE_DATABASE_ID: ' (default) ', GOOGLE_CLOUD_UNIVERSE_DOMAIN: '' });
    expect(Object.isFrozen(s)).toBe(true);
    expect(Object.keys(s)).toEqual([...FIRESTORE_ENV_SNAPSHOT_KEYS]);
    expect(FIRESTORE_ENV_SNAPSHOT_KEYS).toHaveLength(8);
    expect(s.FIRESTORE_DATABASE_ID).toBe(' (default) ');
    expect(s.GOOGLE_CLOUD_UNIVERSE_DOMAIN).toBe('');
    expect(s.CLOUD_RUN_JOB).toBeUndefined();
  });
  it('H02 process.env is unchanged by reading and asserting', () => {
    const before = JSON.stringify(Object.entries(process.env).sort());
    readFirestoreEnvSnapshot(process.env);
    const config = loadConfig(EMU);
    assertFirestoreStartupTarget({ snapshot: readFirestoreEnvSnapshot(EMU), config, recheck: readFirestoreEnvSnapshot(EMU) });
    expect(() => assertFirestoreStartupTarget({ snapshot: readFirestoreEnvSnapshot({ APP_ENV: 'development' }), config, recheck: readFirestoreEnvSnapshot({}) })).toThrow();
    expect(JSON.stringify(Object.entries(process.env).sort())).toBe(before);
  });
  it('H03 the policy input is a fresh plain 8-field literal built by the gate helper', () => {
    const s = readFirestoreEnvSnapshot({ ...PROD, FIRESTORE_DATABASE_ID: '(default)' });
    const input = firestoreTargetInputFor(s);
    expect(Object.getPrototypeOf(input)).toBe(Object.prototype);
    expect(Object.keys(input).sort()).toEqual(['appEnv', 'cloudRunJob', 'cloudRunService', 'context', 'databaseId', 'emulatorHost', 'nodeEnv', 'projectId']);
    expect(input).toEqual({ context: 'production', appEnv: 'production', nodeEnv: 'production', cloudRunService: 'oracly-api', cloudRunJob: undefined, projectId: 'oracly-7f613', databaseId: '(default)', emulatorHost: undefined });
    expect(firestoreTargetInputFor(s)).not.toBe(input);
  });
  it('H04 unrelated / secret keys are never copied', () => {
    const s = readFirestoreEnvSnapshot({ ...PROD, AI_JWT_SECRET: 'g04-sentinel-secret', GOOGLE_APPLICATION_CREDENTIALS: 'sentinel-proj-d160' } as NodeJS.ProcessEnv);
    expect(Object.keys(s)).toHaveLength(8);
    expect(JSON.stringify(s)).not.toContain('g04-sentinel-secret');
    expect(JSON.stringify(s)).not.toContain('sentinel-proj-d160');
  });
  it('H05 a Proxy env sees only the 8 named get traps (no ownKeys / getOwnPropertyDescriptor / has)', () => {
    const traps: string[] = [];
    const env = new Proxy({ ...PROD } as Record<string, string>, {
      get(target, key) { traps.push(`get:${String(key)}`); return Reflect.get(target, key); },
      ownKeys(target) { traps.push('ownKeys'); return Reflect.ownKeys(target); },
      getOwnPropertyDescriptor(target, key) { traps.push('getOwnPropertyDescriptor'); return Reflect.getOwnPropertyDescriptor(target, key); },
      has(target, key) { traps.push('has'); return Reflect.has(target, key); },
    });
    readFirestoreEnvSnapshot(env);
    expect(traps).toEqual(FIRESTORE_ENV_SNAPSHOT_KEYS.map((k) => `get:${k}`));
  });
});

// ---------------------------------------------------------------------------
describe('I — index.ts source order (7)', () => {
  const index = stripComments(readFileSync(INDEX_SOURCE_PATH, 'utf8'));
  const count = (needle: string) => index.split(needle).length - 1;
  const at = (needle: string) => index.indexOf(needle);

  it('I01 loadEnvFile < snapshot < loadConfig < gate < marker < wiring < wireAiConsent < buildServer', () => {
    const order = [
      'loadEnvFile()',
      'readFirestoreEnvSnapshot(process.env)',
      'loadConfig(',
      'assertFirestoreStartupTarget(',
      'console.info(FIRESTORE_GATE_ACCEPTED_LINE);',
      'createProductionReadingWiring(',
      'wireAiConsent(',
      'buildServer(',
    ].map(at);
    for (const position of order) expect(position).toBeGreaterThan(-1);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });
  it('I02 each call exactly once (snapshot twice: S0 and the inline recheck)', () => {
    expect(count('loadEnvFile(')).toBe(1);
    expect(count('readFirestoreEnvSnapshot(process.env)')).toBe(2);
    expect(count('loadConfig(')).toBe(1);
    expect(count('assertFirestoreStartupTarget(')).toBe(1);
    expect(count('console.info(FIRESTORE_GATE_ACCEPTED_LINE);')).toBe(1);
    expect(count('createProductionReadingWiring(')).toBe(1);
    expect(count('wireAiConsent(')).toBe(1);
    expect(count('buildServer(')).toBe(1);
  });
  it('I03 the recheck snapshot is read inline inside the gate call; S0 is the const read before loadConfig', () => {
    const start = at('assertFirestoreStartupTarget(');
    const call = index.slice(start, index.indexOf(');', start) + 2);
    expect(call).toBe('assertFirestoreStartupTarget({ snapshot: firestoreEnv, config, recheck: readFirestoreEnvSnapshot(process.env) });');
    expect(at('const firestoreEnv = readFirestoreEnvSnapshot(process.env);')).toBeGreaterThan(at('loadEnvFile()'));
    expect(at('const firestoreEnv = readFirestoreEnvSnapshot(process.env);')).toBeLessThan(at('loadConfig('));
  });
  it('I04 nothing before the gate builds an SDK client or calls a store factory', () => {
    const before = index.slice(0, at('assertFirestoreStartupTarget('));
    for (const needle of ['new Firestore', 'new Storage', 'new GoogleAuth', 'durableFirestoreFor(', 'createProductionReadingWiring(', 'createEntitlementRepository(', 'buildServer(']) {
      expect(before).not.toContain(needle);
    }
  });
  it('I05 GOOGLE_CLOUD_UNIVERSE_DOMAIN is read in src only by the gate module', () => {
    function walk(dir: string): string[] {
      return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));
    }
    const files = walk(SRC_DIR).map((p) => ({ rel: relative(SRC_DIR, p).replace(/\\/g, '/'), text: stripComments(readFileSync(p, 'utf8')) }));
    const naming = files.filter((f) => f.text.includes('GOOGLE_CLOUD_UNIVERSE_DOMAIN')).map((f) => f.rel).sort();
    expect(naming).toEqual(['firestore-target-startup-gate.ts']);
  });
  it('I06 consent wiring line and its buildServer hand-off are unchanged', () => {
    expect(count('const aiConsentRecords = wireAiConsent(config, readingWiring.firestore, readingProcessor);')).toBe(1);
    expect(count('aiConsentRecords: aiConsentRecords ?? undefined,')).toBe(1);
  });
  it('I07 top-level `const app = await buildServer({`; no process-level rejection handlers; no .catch after buildServer', () => {
    expect(index.match(/^const app = await buildServer\(\{/gm)).toHaveLength(1);
    expect(index).not.toContain("process.on('unhandledRejection'");
    expect(index).not.toContain("process.on('uncaughtException'");
    expect(index.slice(at('buildServer('))).not.toContain('.catch(');
  });
});

// Typed reference so the snapshot type is checked against the reader.
export type _SnapshotCheck = FirestoreEnvSnapshot;
