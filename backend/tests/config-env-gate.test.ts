/**
 * G10E-ENV (RISK-DURABLE-ENV-GATED). On Cloud Run (K_SERVICE set) the
 * environment must be explicitly locked (production/prod/staging/stage);
 * otherwise `loadConfig` throws `app_env:<code>` before any client or
 * listener exists (src/index.ts calls loadConfig first). Outside Cloud Run
 * nothing changes. Pure config tests: no network, no Firestore, no provider.
 */
import { describe, expect, it } from 'vitest';
import { cloudRunAppEnvProblem, loadConfig } from '../src/config.js';
import {
  PLAY_QA_DATABASE_ID,
  PLAY_QA_SERVICE,
  PLAY_QA_STAGING_BUCKET,
  PLAY_QA_TASK_QUEUE,
} from '../src/reading/reading-billing-qa.js';

const PROD_SERVICE = 'oracly-api';
const QA_ORIGIN = 'https://oracly-api-play-qa-uya7zqzwra-ew.a.run.app';
const QA_TAG_ORIGIN = 'https://secgate1126---oracly-api-play-qa-uya7zqzwra-ew.a.run.app';
const QA_TASK_ACCOUNT = 'oracly-api-qa-runtime@oracly-7f613.iam.gserviceaccount.com';

function outcome(env: Record<string, string>): string {
  try {
    const config = loadConfig(env);
    return `booted:${config.appEnv}`;
  } catch (error) {
    return (error as Error).message;
  }
}

const base = { OPENAI_API_KEY: 'sk-test' };
const onCloudRun = (extra: Record<string, string>) => ({ ...base, K_SERVICE: PROD_SERVICE, ...extra });

describe('G10E-ENV Cloud Run (K_SERVICE set): APP_ENV set', () => {
  const accepted: Array<[string, string]> = [
    ['production', 'production'],
    ['prod', 'production'],
    ['PROD', 'production'],
    [' prod ', 'production'],
    ['staging', 'staging'],
    ['stage', 'staging'],
    ['Staging', 'staging'],
  ];
  for (const [value, appEnv] of accepted) {
    it(`APP_ENV '${value}' boots as ${appEnv}`, () => {
      expect(outcome(onCloudRun({ APP_ENV: value }))).toBe(`booted:${appEnv}`);
    });
  }

  const refused: Array<[string, string]> = [
    ['', 'app_env:cloud_run_app_env_empty'],
    ['   ', 'app_env:cloud_run_app_env_empty'],
    ['development', 'app_env:cloud_run_unlocked'],
    ['Development', 'app_env:cloud_run_unlocked'],
    ['dev', 'app_env:cloud_run_unlocked'],
    ['test', 'app_env:cloud_run_unlocked'],
    ['local', 'app_env:cloud_run_unlocked'],
    ['qa', 'app_env:cloud_run_app_env_unrecognized'],
    ['prd', 'app_env:cloud_run_app_env_unrecognized'],
    ['production-eu', 'app_env:cloud_run_app_env_unrecognized'],
    ['live', 'app_env:cloud_run_app_env_unrecognized'],
  ];
  for (const [value, code] of refused) {
    it(`APP_ENV '${value}' is refused with ${code}`, () => {
      expect(outcome(onCloudRun({ APP_ENV: value }))).toBe(code);
    });
  }

  it('APP_ENV wins over NODE_ENV: development + NODE_ENV production is refused (no silent upgrade)', () => {
    expect(outcome(onCloudRun({ APP_ENV: 'development', NODE_ENV: 'production' }))).toBe('app_env:cloud_run_unlocked');
  });

  it('APP_ENV empty + NODE_ENV production is refused (empty never falls back)', () => {
    expect(outcome(onCloudRun({ APP_ENV: '', NODE_ENV: 'production' }))).toBe('app_env:cloud_run_app_env_empty');
  });

  it('APP_ENV staging + NODE_ENV production boots as staging (not a conflict)', () => {
    expect(outcome(onCloudRun({ APP_ENV: 'staging', NODE_ENV: 'production' }))).toBe('booted:staging');
  });

  it('APP_ENV production + NODE_ENV test boots as production (NODE_ENV not consulted)', () => {
    expect(outcome(onCloudRun({ APP_ENV: 'production', NODE_ENV: 'test' }))).toBe('booted:production');
  });
});

describe('G10E-ENV Cloud Run (K_SERVICE set): APP_ENV absent', () => {
  for (const [value, result] of [
    ['production', 'booted:production'],
    ['prod', 'booted:production'],
    ['staging', 'booted:staging'],
    ['stage', 'booted:staging'],
    [' Production ', 'booted:production'],
  ] as const) {
    it(`NODE_ENV '${value}' boots (${result})`, () => {
      expect(outcome(onCloudRun({ NODE_ENV: value }))).toBe(result);
    });
  }

  for (const [value, code] of [
    ['development', 'app_env:cloud_run_unlocked'],
    ['test', 'app_env:cloud_run_unlocked'],
    ['qa', 'app_env:cloud_run_unlocked'],
    ['', 'app_env:cloud_run_env_missing'],
    ['  ', 'app_env:cloud_run_env_missing'],
  ] as const) {
    it(`NODE_ENV '${value}' is refused with ${code}`, () => {
      expect(outcome(onCloudRun({ NODE_ENV: value }))).toBe(code);
    });
  }

  it('APP_ENV and NODE_ENV both absent is refused (never falls back to development)', () => {
    expect(outcome(onCloudRun({}))).toBe('app_env:cloud_run_env_missing');
  });
});

describe('G10E-ENV outside Cloud Run (no K_SERVICE): unchanged', () => {
  for (const [env, appEnv] of [
    [{}, 'development'],
    [{ APP_ENV: '' }, 'development'],
    [{ APP_ENV: 'qa' }, 'development'],
    [{ APP_ENV: 'test' }, 'development'],
    [{ APP_ENV: 'development', NODE_ENV: 'production' }, 'development'],
    [{ NODE_ENV: 'development' }, 'development'],
    [{ NODE_ENV: 'test' }, 'development'],
    [{ NODE_ENV: 'production' }, 'production'],
    [{ APP_ENV: 'production' }, 'production'],
    [{ APP_ENV: 'staging', NODE_ENV: 'production' }, 'staging'],
  ] as Array<[Record<string, string>, string]>) {
    it(`local ${JSON.stringify(env)} boots as ${appEnv}`, () => {
      expect(outcome({ ...base, ...env })).toBe(`booted:${appEnv}`);
    });
  }

  it('MN1 local APP_ENV empty with NODE_ENV production stays development and unlocked (APP_ENV ?? NODE_ENV)', () => {
    const config = loadConfig({ ...base, APP_ENV: '', NODE_ENV: 'production' });
    expect(config.appEnv).toBe('development');
    expect(config.entitlementDurableRequired).toBe(false);
    expect(config.appCheckRequired).toBe(false);
  });

  it('a blank K_SERVICE is not Cloud Run (local behavior)', () => {
    expect(outcome({ ...base, K_SERVICE: '   ', APP_ENV: 'development' })).toBe('booted:development');
  });

  it('local development with the Firestore emulator keeps today\'s durable switch', () => {
    const plain = loadConfig({ ...base, APP_ENV: 'development', FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' });
    expect(plain.appEnv).toBe('development');
    expect(plain.entitlementDurableRequired).toBe(false);
    const durable = loadConfig({
      ...base,
      APP_ENV: 'development',
      FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
      ORACLY_ENTITLEMENT_DURABLE: 'true',
      FIREBASE_PROJECT_ID: 'demo-oracly',
    });
    expect(durable.appEnv).toBe('development');
    expect(durable.entitlementDurableRequired).toBe(true);
  });

  it('local development keeps its dev switches (auth bypass, App Check off)', () => {
    const config = loadConfig({ ...base, APP_ENV: 'development', AI_DEV_AUTH_BYPASS: 'true' });
    expect(config.devAuthBypass).toBe(true);
    expect(config.authMode).toBe('bypass');
    expect(config.appCheckRequired).toBe(false);
  });
});

describe('G10E-ENV Play QA (live shape) and production', () => {
  function qaEnv(extra: Record<string, string> = {}): Record<string, string> {
    return {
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
      ...extra,
    };
  }

  it('the live Play QA configuration (APP_ENV production) boots, locked, own database', () => {
    const config = loadConfig(qaEnv({ APP_ENV: 'production', NODE_ENV: 'production' }));
    expect(config.appEnv).toBe('production');
    expect(config.firestoreDatabaseId).toBe(PLAY_QA_DATABASE_ID);
    expect(config.readingBillingQa).toBe(true);
    expect(config.entitlementDurableRequired).toBe(true);
  });

  it('Play QA without APP_ENV and NODE_ENV is refused', () => {
    expect(outcome(qaEnv())).toBe('app_env:cloud_run_env_missing');
  });

  it('Play QA isolation refusals keep their precedence over the env gate', () => {
    const env = qaEnv({ APP_ENV: 'development' });
    delete env.FIRESTORE_DATABASE_ID;
    expect(outcome(env)).toBe('firestore_database:missing');
    expect(outcome(qaEnv({ APP_ENV: 'development', READING_STAGING_BUCKET: 'some-other-bucket' }))).toBe('play_qa_isolation:storage');
  });

  it('locked on Cloud Run keeps durable storage, auth and App Check mandatory (dev switches ignored)', () => {
    const config = loadConfig(onCloudRun({
      APP_ENV: 'production',
      ORACLY_ENTITLEMENT_DURABLE: 'false',
      AI_DEV_AUTH_BYPASS: 'true',
      AI_AUTH_REQUIRED: 'false',
      AI_APP_CHECK_BYPASS: 'true',
      AI_APP_CHECK_REQUIRED: 'false',
    }));
    expect(config.entitlementDurableRequired).toBe(true);
    expect(config.authRequired).toBe(true);
    expect(config.devAuthBypass).toBe(false);
    expect(config.authMode).not.toBe('bypass');
    expect(config.authMode).not.toBe('opaque');
    expect(config.appCheckRequired).toBe(true);
    expect(config.appCheckBypass).toBe(false);
  });
});

describe('G10E-ENV error messages never carry the value', () => {
  const secrets = ['qa-secret-env-value', 'Development', 'prd-7f613', '  '];
  for (const value of secrets) {
    it(`APP_ENV ${JSON.stringify(value)} on Cloud Run: fixed code only`, () => {
      const message = outcome(onCloudRun({ APP_ENV: value, NODE_ENV: 'nodeenv-secret-value' }));
      expect(message).toMatch(/^app_env:cloud_run_[a-z_]+$/);
      if (value.trim()) expect(message).not.toContain(value);
      expect(message).not.toContain('nodeenv-secret-value');
      expect(message).not.toContain(PROD_SERVICE);
    });
  }

  it('NODE_ENV fallback refusal carries no value', () => {
    const message = outcome(onCloudRun({ NODE_ENV: 'nodeenv-secret-value' }));
    expect(message).toBe('app_env:cloud_run_unlocked');
  });
});

describe('G10E-ENV cloudRunAppEnvProblem (pure)', () => {
  it('null outside Cloud Run for any value', () => {
    for (const rawAppEnv of [undefined, '', 'qa', 'development', 'production']) {
      expect(cloudRunAppEnvProblem({ serviceName: null, rawAppEnv, rawNodeEnv: undefined })).toBeNull();
    }
  });

  it('codes on Cloud Run', () => {
    const at = (rawAppEnv: string | undefined, rawNodeEnv: string | undefined) =>
      cloudRunAppEnvProblem({ serviceName: PROD_SERVICE, rawAppEnv, rawNodeEnv });
    expect(at('production', undefined)).toBeNull();
    expect(at(undefined, 'stage')).toBeNull();
    expect(at('', 'production')).toBe('cloud_run_app_env_empty');
    expect(at('development', undefined)).toBe('cloud_run_unlocked');
    expect(at('qa', undefined)).toBe('cloud_run_app_env_unrecognized');
    expect(at(undefined, undefined)).toBe('cloud_run_env_missing');
    expect(at(undefined, 'development')).toBe('cloud_run_unlocked');
  });
});
