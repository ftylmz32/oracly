import { describe, expect, it, vi } from 'vitest';

/**
 * D-196 (WP2 + WP3): `@google-cloud/firestore` is a zero-parameter factory
 * mock (no real module, no importOriginal) whose `Firestore` counts its
 * constructions; the live project id appears only under this mock. No
 * network, no credentials, no production.
 */
const sdk = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock('@google-cloud/firestore', () => {
  class Firestore {
    readonly __rpwMock = true;
    constructor(settings?: unknown) { sdk.calls.push(settings); }
    collection() { throw new Error('rpw-mock-io'); }
    runTransaction() { return Promise.reject(new Error('rpw-mock-io')); }
  }
  class Timestamp {
    static now() { return new Timestamp(); }
    static fromMillis() { return new Timestamp(); }
    static fromDate() { return new Timestamp(); }
    toMillis() { return 0; }
  }
  const FieldValue = { serverTimestamp: () => ({}), increment: () => ({}), arrayUnion: () => ({}), arrayRemove: () => ({}), delete: () => ({}) };
  class FieldPath { static documentId() { return new FieldPath(); } }
  return { Firestore, Timestamp, FieldValue, FieldPath, __rpwFactoryMock: true };
});

import { loadConfig } from '../src/config.js';
import { createProductionReadingWiring } from '../src/reading/production-wiring.js';
import { acceptedFirestoreTarget, assertFirestoreStartupTarget, readFirestoreEnvSnapshot } from '../src/firestore-target-startup-gate.js';
import { PROVISIONAL_WAIT_MS, SOULMATE_NO_COMMERCIAL_WAIT_MS } from '../src/reading/wait-policy.js';

describe('BATCH 5F — production reading wiring', () => {
  it('fails closed (no fake durability) when Firestore is not configured', () => {
    const config = loadConfig({ APP_ENV: 'development' });
    const wiring = createProductionReadingWiring(config);
    expect(wiring.readingFlow).toBeNull();
    expect(wiring.gemLedger).toBeNull();
    // The repository/operations service still exist (createReadingOperationRepository
    // itself fails closed internally), but never a fake standing in as durable.
    expect(wiring.repository).toBeDefined();
    expect(wiring.operations).toBeDefined();
  });

  it('constructs a real ReadingFlow + GemLedger when locked, the project id is present and the WP2 gate accepted the target (mocked SDK only)', () => {
    expect(process.env.FIRESTORE_EMULATOR_HOST).toBeUndefined();
    expect(process.env.GOOGLE_CLOUD_UNIVERSE_DOMAIN).toBeUndefined();
    const env = {
      K_SERVICE: 'oracly-api',
      APP_ENV: 'production',
      NODE_ENV: 'production',
      FIREBASE_PROJECT_ID: 'oracly-7f613',
      PORT: '8080',
    };
    const config = loadConfig(env);
    expect(config.entitlementDurableRequired).toBe(true);
    // D-196: before the gate decision no client may exist → fail closed.
    const ungated = createProductionReadingWiring(config);
    expect(ungated.readingFlow).toBeNull();
    expect(ungated.gemLedger).toBeNull();
    expect(sdk.calls).toHaveLength(0);
    // D-197: registration only on the real startup path — the eight keys on
    // process.env, read by the gate's reader, frozen config (loadConfig).
    const keys = ['APP_ENV', 'NODE_ENV', 'K_SERVICE', 'CLOUD_RUN_JOB', 'FIREBASE_PROJECT_ID', 'FIRESTORE_DATABASE_ID', 'FIRESTORE_EMULATOR_HOST', 'GOOGLE_CLOUD_UNIVERSE_DOMAIN'] as const;
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    try {
      for (const k of keys) {
        const value = (env as Record<string, string>)[k];
        if (value === undefined) delete process.env[k];
        else process.env[k] = value;
      }
      expect(Object.isFrozen(config)).toBe(true);
      const target = assertFirestoreStartupTarget({ snapshot: readFirestoreEnvSnapshot(process.env), config, recheck: readFirestoreEnvSnapshot(process.env) });
      expect(target).toMatchObject({ context: 'production', projectId: 'oracly-7f613', databaseId: '(default)', emulatorHost: null });
      expect(acceptedFirestoreTarget()).toBe(target);
      const wiring = createProductionReadingWiring(config);
      expect(wiring.readingFlow).not.toBeNull();
      expect(wiring.gemLedger).not.toBeNull();
      // The one client is the counting mock, built with the gate target only.
      expect((wiring.firestore as unknown as { __rpwMock?: boolean }).__rpwMock).toBe(true);
      expect(sdk.calls).toEqual([{ projectId: 'oracly-7f613', databaseId: '(default)' }]);
    } finally {
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });

  it('never constructs Firestore-backed objects when firebaseProjectId is missing even if locked', () => {
    const config = loadConfig({ APP_ENV: 'production', PORT: '8080' });
    expect(config.firebaseProjectId).toBeFalsy();
    const wiring = createProductionReadingWiring(config);
    expect(wiring.readingFlow).toBeNull();
    expect(wiring.gemLedger).toBeNull();
  });
});

describe('ORACLY_DEV_READING_WAIT_MS wiring', () => {
  it('uses the real commercial wait durations when unset', () => {
    const config = loadConfig({ APP_ENV: 'development' });
    const wiring = createProductionReadingWiring(config);
    expect(wiring.policy.durationMs('coffee')).toBe(PROVISIONAL_WAIT_MS.coffee);
    expect(wiring.policy.durationMs('palm')).toBe(PROVISIONAL_WAIT_MS.palm);
    expect(wiring.policy.durationMs('soulmate')).toBe(SOULMATE_NO_COMMERCIAL_WAIT_MS);
  });

  it('overrides only coffee/palm in development when set — soulmate untouched', () => {
    const config = loadConfig({
      APP_ENV: 'development',
      ORACLY_DEV_READING_WAIT_MS: '10000',
    });
    const wiring = createProductionReadingWiring(config);
    expect(wiring.policy.durationMs('coffee')).toBe(10000);
    expect(wiring.policy.durationMs('palm')).toBe(10000);
    expect(wiring.policy.durationMs('soulmate')).toBe(SOULMATE_NO_COMMERCIAL_WAIT_MS);
  });

  it('never overrides the real commercial wait in production, even if set', () => {
    const config = loadConfig({
      APP_ENV: 'production',
      PORT: '8080',
      ORACLY_DEV_READING_WAIT_MS: '10000',
    });
    const wiring = createProductionReadingWiring(config);
    expect(wiring.policy.durationMs('coffee')).toBe(PROVISIONAL_WAIT_MS.coffee);
    expect(wiring.policy.durationMs('palm')).toBe(PROVISIONAL_WAIT_MS.palm);
  });
});
