/**
 * E-03. The Play QA service may not reach production storage, task targets,
 * the production task account or a real store key. `loadConfig` throws before
 * any Firestore client, queue or listener exists (see `src/index.ts`).
 * Production, iOS and local configs are unchanged. No network or provider call.
 */
import { describe, expect, it } from 'vitest';
import { loadConfig, playQaIsolationProblem } from '../src/config.js';
import {
  PRODUCTION_TASK_ACCOUNT,
  PRODUCTION_TASK_QUEUE,
  STABLE_SERVICE_ORIGIN,
} from '../src/reading/ios-release-worker.js';
import {
  PLAY_QA_DATABASE_ID,
  PLAY_QA_SERVICE,
  PLAY_QA_STAGING_BUCKET,
  PLAY_QA_TASK_QUEUE,
} from '../src/reading/reading-billing-qa.js';

const PRODUCTION_BUCKET = 'oracly-7f613-reading-staging-ew1';
const QA_ORIGIN = 'https://oracly-api-play-qa-uya7zqzwra-ew.a.run.app';
const QA_TAG_ORIGIN = 'https://secgate1126---oracly-api-play-qa-uya7zqzwra-ew.a.run.app';
const QA_TASK_ACCOUNT = 'oracly-api-qa-runtime@oracly-7f613.iam.gserviceaccount.com';
const FAKE_PLAY_JSON = '{"type":"service_account","client_email":"fake@example.test"}';

/** The live QA shape (Q-36): own database, bucket, queue, QA task URLs. */
function qaEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    APP_ENV: 'production',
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

function refusal(env: Record<string, string>): string {
  try {
    loadConfig(env);
  } catch (error) {
    return (error as Error).message;
  }
  return 'booted';
}

describe('loadConfig on the Play QA service', () => {
  it('boots with the live QA configuration', () => {
    const config = loadConfig(qaEnv());
    expect(config.firestoreDatabaseId).toBe(PLAY_QA_DATABASE_ID);
    expect(config.readingStagingBucket).toBe(PLAY_QA_STAGING_BUCKET);
    expect(config.readingTaskQueue).toBe(PLAY_QA_TASK_QUEUE);
    expect(config.readingBillingQa).toBe(true);
  });

  it('boots when the reading pipeline values are unset (the feature stays off)', () => {
    const env = qaEnv();
    for (const key of ['READING_STAGING_BUCKET', 'READING_TASK_QUEUE', 'READING_TASK_TARGET_URL',
      'READING_TASK_AUDIENCE', 'READING_TASK_PINNED_TARGET_URL', 'READING_TASK_PINNED_AUDIENCE',
      'READING_TASK_SERVICE_ACCOUNT', 'GOOGLE_PLAY_USE_ADC']) delete env[key];
    expect(refusal(env)).toBe('booted');
  });

  it('keeps the QAP-DB-1 database refusal first', () => {
    const env = qaEnv({ READING_STAGING_BUCKET: PRODUCTION_BUCKET });
    delete env.FIRESTORE_DATABASE_ID;
    expect(refusal(env)).toBe('firestore_database:missing');
  });

  const cases: Array<{ label: string; extra: Record<string, string>; code: string; secret: string }> = [
    { label: 'production bucket', extra: { READING_STAGING_BUCKET: PRODUCTION_BUCKET }, code: 'storage', secret: PRODUCTION_BUCKET },
    { label: 'foreign bucket', extra: { READING_STAGING_BUCKET: 'some-other-bucket' }, code: 'storage', secret: 'some-other-bucket' },
    { label: 'production queue', extra: { READING_TASK_QUEUE: PRODUCTION_TASK_QUEUE }, code: 'task_queue', secret: PRODUCTION_TASK_QUEUE },
    { label: 'foreign queue', extra: { READING_TASK_QUEUE: 'oracly-reading-qa-2' }, code: 'task_queue', secret: 'oracly-reading-qa-2' },
    { label: 'production task target', extra: { READING_TASK_TARGET_URL: `${STABLE_SERVICE_ORIGIN}/internal/reading-tasks/process` }, code: 'task_target', secret: STABLE_SERVICE_ORIGIN },
    { label: 'production audience', extra: { READING_TASK_AUDIENCE: STABLE_SERVICE_ORIGIN }, code: 'task_target', secret: STABLE_SERVICE_ORIGIN },
    { label: 'tagged production pinned target', extra: { READING_TASK_PINNED_TARGET_URL: 'https://rc5c1090a0---oracly-api-uya7zqzwra-ew.a.run.app/internal/reading-tasks/process' }, code: 'task_target', secret: 'rc5c1090a0' },
    { label: 'production pinned audience', extra: { READING_TASK_PINNED_AUDIENCE: 'https://ios---oracly-api-uya7zqzwra-ew.a.run.app' }, code: 'task_target', secret: 'ios---' },
    { label: 'trailing-dot production host', extra: { READING_TASK_TARGET_URL: 'https://oracly-api-uya7zqzwra-ew.a.run.app./internal/reading-tasks/process' }, code: 'task_target', secret: 'uya7zqzwra' },
    { label: 'upper-case production host', extra: { READING_TASK_AUDIENCE: 'https://ORACLY-API-UYA7ZQZWRA-EW.A.RUN.APP' }, code: 'task_target', secret: 'UYA7ZQZWRA' },
    { label: 'schemeless production host', extra: { READING_TASK_AUDIENCE: 'oracly-api-uya7zqzwra-ew.a.run.app' }, code: 'task_target', secret: 'uya7zqzwra' },
    { label: 'production RTDN audience', extra: { ORACLY_PLAY_RTDN_AUDIENCE: `${STABLE_SERVICE_ORIGIN}/v1/billing/play-rtdn` }, code: 'task_target', secret: 'play-rtdn' },
    { label: 'production task account', extra: { READING_TASK_SERVICE_ACCOUNT: PRODUCTION_TASK_ACCOUNT }, code: 'task_account', secret: 'oracly-api-runtime' },
    { label: 'upper-case production task account', extra: { READING_TASK_SERVICE_ACCOUNT: PRODUCTION_TASK_ACCOUNT.toUpperCase() }, code: 'task_account', secret: 'ORACLY-API-RUNTIME' },
    { label: 'foreign task account', extra: { READING_TASK_SERVICE_ACCOUNT: 'other@oracly-7f613.iam.gserviceaccount.com' }, code: 'task_account', secret: 'other@' },
    { label: 'deterministic production host', extra: { READING_TASK_TARGET_URL: 'https://oracly-api-1075374196330.europe-west1.run.app/internal/reading-tasks/process' }, code: 'task_target', secret: '1075374196330' },
    { label: 'tagged deterministic production host', extra: { READING_TASK_PINNED_AUDIENCE: 'https://rc5c1090a0---oracly-api-1075374196330.europe-west1.run.app' }, code: 'task_target', secret: 'rc5c1090a0' },
    { label: 'production host with a port', extra: { READING_TASK_AUDIENCE: 'https://oracly-api-uya7zqzwra-ew.a.run.app:8443' }, code: 'task_target', secret: '8443' },
    { label: 'Play JSON key', extra: { GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: FAKE_PLAY_JSON }, code: 'store_credentials', secret: 'fake@example.test' },
    { label: 'unreadable GOOGLE_APPLICATION_CREDENTIALS path', extra: { GOOGLE_APPLICATION_CREDENTIALS: 'C:/no/such/dir/qa-key-file.json' }, code: 'store_credentials', secret: 'qa-key-file' },
    { label: 'malformed Play JSON setting', extra: { GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: 'not-json-not-a-path' }, code: 'store_credentials', secret: 'not-json' },
    { label: 'Apple private key', extra: { APPLE_IAP_PRIVATE_KEY: 'fake-apple-key-material' }, code: 'store_credentials', secret: 'fake-apple-key-material' },
    { label: 'ADC without billing QA', extra: { ORACLY_READING_BILLING_QA: 'false' }, code: 'store_credentials', secret: 'GOOGLE_PLAY_USE_ADC' },
  ];

  it('reports storage first when several rules are broken at once', () => {
    expect(refusal(qaEnv({
      READING_STAGING_BUCKET: PRODUCTION_BUCKET,
      READING_TASK_QUEUE: PRODUCTION_TASK_QUEUE,
      READING_TASK_AUDIENCE: STABLE_SERVICE_ORIGIN,
      READING_TASK_SERVICE_ACCOUNT: PRODUCTION_TASK_ACCOUNT,
      APPLE_IAP_PRIVATE_KEY: 'fake-apple-key-material',
    }))).toBe('play_qa_isolation:storage');
  });

  for (const c of cases) {
    it(`refuses ${c.label} without echoing the value`, () => {
      const message = refusal(qaEnv(c.extra));
      expect(message).toBe(`play_qa_isolation:${c.code}`);
      expect(message).not.toContain(c.secret);
    });
  }

  it('accepts its own tagged and deterministic QA origins and QA task account', () => {
    expect(refusal(qaEnv({
      READING_TASK_TARGET_URL: `${QA_TAG_ORIGIN}/internal/reading-tasks/process`,
      READING_TASK_AUDIENCE: QA_TAG_ORIGIN,
      READING_TASK_PINNED_AUDIENCE: 'https://oracly-api-play-qa-1075374196330.europe-west1.run.app',
      READING_TASK_SERVICE_ACCOUNT: QA_TASK_ACCOUNT.toUpperCase(),
    }))).toBe('booted');
  });
});

describe('services other than Play QA are unchanged', () => {
  const productionShape: Record<string, string> = {
    OPENAI_API_KEY: 'sk-test',
    READING_STAGING_BUCKET: PRODUCTION_BUCKET,
    READING_TASK_QUEUE: PRODUCTION_TASK_QUEUE,
    READING_TASK_TARGET_URL: `${STABLE_SERVICE_ORIGIN}/internal/reading-tasks/process`,
    READING_TASK_AUDIENCE: STABLE_SERVICE_ORIGIN,
    READING_TASK_PINNED_TARGET_URL: 'https://rc5c1090a0---oracly-api-uya7zqzwra-ew.a.run.app/internal/reading-tasks/process',
    READING_TASK_PINNED_AUDIENCE: 'https://rc5c1090a0---oracly-api-uya7zqzwra-ew.a.run.app',
    READING_TASK_SERVICE_ACCOUNT: PRODUCTION_TASK_ACCOUNT,
    GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: FAKE_PLAY_JSON,
    APPLE_IAP_PRIVATE_KEY: 'fake-apple-key-material',
  };

  it('keeps the production service booting with production resources', () => {
    const config = loadConfig({ ...productionShape, APP_ENV: 'production', K_SERVICE: 'oracly-api' });
    expect(config.readingStagingBucket).toBe(PRODUCTION_BUCKET);
    expect(config.readingTaskQueue).toBe(PRODUCTION_TASK_QUEUE);
    expect(config.firestoreDatabaseId).toBe('(default)');
  });

  it('keeps a local config with no service name booting', () => {
    expect(refusal({ ...productionShape })).toBe('booted');
  });

  it('never reports a problem outside the QA service', () => {
    for (const serviceName of ['oracly-api', 'oracly-api-ios', null]) {
      expect(playQaIsolationProblem({
        serviceName,
        stagingBucket: PRODUCTION_BUCKET,
        taskQueue: PRODUCTION_TASK_QUEUE,
        taskUrls: [STABLE_SERVICE_ORIGIN],
        taskServiceAccount: PRODUCTION_TASK_ACCOUNT,
        playCredentials: true,
        playUseAdc: true,
        applePrivateKey: true,
        billingQa: false,
      })).toBeNull();
    }
  });
});
