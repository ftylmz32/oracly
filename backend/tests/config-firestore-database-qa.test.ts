/**
 * QAP-DB-1. The Play QA service must not fall back to the production
 * `(default)` database. `loadConfig` is the first call in `src/index.ts`
 * and Firestore clients are created lazily after it, so a throw here stops
 * the QA service before any database is touched. No provider or Firestore
 * call in this file.
 */
import { describe, expect, it } from 'vitest';
import { firestoreDatabaseProblem, loadConfig } from '../src/config.js';
import {
  PLAY_QA_DATABASE_ID,
  PLAY_QA_SERVICE,
} from '../src/reading/reading-billing-qa.js';

const baseEnv = {
  OPENAI_API_KEY: '',
  OPENAI_VISION: 'false',
};

const flagStates: Array<{ label: string; env: Record<string, string> }> = [
  { label: 'flag true', env: { ORACLY_READING_BILLING_QA: 'true' } },
  { label: 'flag false', env: { ORACLY_READING_BILLING_QA: 'false' } },
  { label: 'flag unset', env: {} },
];

const badDatabaseIds: Array<{ label: string; value: string | undefined; code: string }> = [
  { label: 'unset', value: undefined, code: 'missing' },
  { label: 'empty', value: '', code: 'missing' },
  { label: 'blank', value: '   ', code: 'missing' },
  { label: '(default)', value: '(default)', code: 'qa_mismatch' },
  { label: 'upper case', value: 'ORACLY-PLAY-QA', code: 'qa_mismatch' },
  { label: 'other qa-like name', value: 'oracly-play-qa-2', code: 'qa_mismatch' },
  { label: 'project id', value: 'oracly-7f613', code: 'qa_mismatch' },
  { label: 'invalid format', value: 'bad id!', code: 'qa_mismatch' },
];

function qaEnv(
  databaseId: string | undefined,
  extra: Record<string, string> = {},
  service = PLAY_QA_SERVICE,
): NodeJS.ProcessEnv {
  const env: Record<string, string> = { ...baseEnv, APP_ENV: 'production', K_SERVICE: service, ...extra };
  if (databaseId !== undefined) env.FIRESTORE_DATABASE_ID = databaseId;
  return env as NodeJS.ProcessEnv;
}

function thrownMessage(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected loadConfig to throw');
}

describe('firestoreDatabaseProblem', () => {
  it('accepts the QA service with the QA database', () => {
    expect(firestoreDatabaseProblem({
      serviceName: PLAY_QA_SERVICE,
      rawDatabaseId: PLAY_QA_DATABASE_ID,
    })).toBeNull();
    expect(firestoreDatabaseProblem({
      serviceName: PLAY_QA_SERVICE,
      rawDatabaseId: `  ${PLAY_QA_DATABASE_ID}  `,
    })).toBeNull();
  });

  it('reports missing and mismatched databases on the QA service', () => {
    for (const bad of badDatabaseIds) {
      expect(firestoreDatabaseProblem({
        serviceName: PLAY_QA_SERVICE,
        rawDatabaseId: bad.value,
      }), bad.label).toBe(bad.code);
    }
  });

  it('never reports a problem outside the QA service', () => {
    for (const serviceName of ['oracly-api', 'oracly-api-ios', null]) {
      for (const rawDatabaseId of [undefined, '', '(default)', PLAY_QA_DATABASE_ID, 'bad id!']) {
        expect(firestoreDatabaseProblem({ serviceName, rawDatabaseId })).toBeNull();
      }
    }
  });
});

describe('loadConfig on the Play QA service', () => {
  for (const flag of flagStates) {
    it(`boots with the QA database (${flag.label})`, () => {
      const config = loadConfig(qaEnv(PLAY_QA_DATABASE_ID, flag.env));
      expect(config.firestoreDatabaseId).toBe(PLAY_QA_DATABASE_ID);
    });

    it(`refuses a missing or wrong database (${flag.label})`, () => {
      for (const bad of badDatabaseIds) {
        const message = thrownMessage(() => loadConfig(qaEnv(bad.value, flag.env)));
        expect(message, bad.label).toBe(`firestore_database:${bad.code}`);
        const tried = bad.value?.trim();
        if (tried) expect(message, bad.label).not.toContain(tried);
      }
    });
  }

  it('treats a padded service name as the QA service', () => {
    const padded = ` ${PLAY_QA_SERVICE} `;
    expect(loadConfig(qaEnv(PLAY_QA_DATABASE_ID, {}, padded)).firestoreDatabaseId)
      .toBe(PLAY_QA_DATABASE_ID);
    expect(thrownMessage(() => loadConfig(qaEnv(undefined, {}, padded))))
      .toBe('firestore_database:missing');
    expect(thrownMessage(() => loadConfig(qaEnv('(default)', {}, padded))))
      .toBe('firestore_database:qa_mismatch');
  });
});

describe('loadConfig outside the Play QA service', () => {
  const productionEnv = {
    APP_ENV: 'production',
    OPENAI_API_KEY: 'sk-test',
    K_SERVICE: 'oracly-api',
  };

  it('keeps the production database behavior unchanged', () => {
    expect(loadConfig({ ...productionEnv }).firestoreDatabaseId).toBe('(default)');
    expect(loadConfig({
      ...productionEnv,
      FIRESTORE_DATABASE_ID: '(default)',
    }).firestoreDatabaseId).toBe('(default)');
    const named = loadConfig({
      ...productionEnv,
      ORACLY_READING_BILLING_QA: 'true',
      FIRESTORE_DATABASE_ID: PLAY_QA_DATABASE_ID,
    });
    expect(named.firestoreDatabaseId).toBe(PLAY_QA_DATABASE_ID);
    expect(named.readingBillingQa).toBe(false);
  });

  it('falls back to (default) locally when no service is named', () => {
    const config = loadConfig({ ...baseEnv } as NodeJS.ProcessEnv);
    expect(config.firestoreDatabaseId).toBe('(default)');
    expect(config.readingBillingQa).toBe(false);
  });
});
