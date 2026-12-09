/**
 * W-09 / WP6-c (D-202) — reviewer-access operator CLI: explicit verified
 * target before any SDK client, dry run by default, state changes need target
 * confirmation and are LOCKED in code on production; `status` stays
 * read-only. Existing reviewer-access behaviour (revoke / kill switch) is
 * unchanged.
 *
 * Secrets: NO review code and NO code hash is read, generated or used here.
 * Fixtures are synthetic uids and synthetic grant documents written straight
 * into the in-memory MemoryDocumentStore (no activation path).
 *
 * Isolation (positive): `@google-cloud/firestore` is a zero-parameter factory
 * mock with a constructor counter (no real module). Explicit argv / env
 * objects only. The live project id appears only under the mock. No network,
 * no credentials, no real CLI run.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({ ctor: [] as unknown[], writes: 0 }));

vi.mock('@google-cloud/firestore', () => {
  class Firestore {
    readonly __wp6cMock = true;
    constructor(settings?: unknown) { sdk.ctor.push(settings); }
    collection() {
      return { doc: () => ({ get: async () => ({ exists: false, data: () => undefined }) }) };
    }
    runTransaction() { sdk.writes += 1; return Promise.reject(new Error('wp6c-mock-write')); }
  }
  class Timestamp {
    static now() { return new Timestamp(); }
    static fromMillis() { return new Timestamp(); }
    static fromDate() { return new Timestamp(); }
    toMillis() { return 0; }
  }
  const FieldValue = { serverTimestamp: () => ({}), increment: () => ({}), arrayUnion: () => ({}), arrayRemove: () => ({}), delete: () => ({}) };
  class FieldPath { static documentId() { return new FieldPath(); } }
  return { Firestore, Timestamp, FieldValue, FieldPath, __wp6cFactoryMock: true };
});

import { runReviewAccessAdmin } from '../src/review/review-access-cli.js';
import {
  REVIEW_COLLECTIONS,
  REVIEW_ENTITLEMENT_KIND,
  ReviewAccessRepository,
  reviewDocId,
} from '../src/review/review-access-repository.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { PLAY_QA_DATABASE_ID, PLAY_QA_SERVICE } from '../src/reading/reading-billing-qa.js';
import type { FirestoreLike } from '../src/billing/entitlement-repository.js';

const LIVE = 'oracly-7f613';
const NOW = 1_800_000_000_000;
const UID = 'wp6c-synthetic-reviewer-uid';
type Env = Record<string, string>;
const prodEnv = (extra: Env = {}): Env => ({ FIREBASE_PROJECT_ID: LIVE, FIRESTORE_DATABASE_ID: '(default)', ...extra });
const qaEnv = (extra: Env = {}): Env => ({ FIREBASE_PROJECT_ID: LIVE, FIRESTORE_DATABASE_ID: PLAY_QA_DATABASE_ID, ...extra });
const target = (env: Env, ...extra: string[]) => [`--project=${env.FIREBASE_PROJECT_ID}`, `--database=${env.FIRESTORE_DATABASE_ID}`, ...extra];
const confirm = (env: Env) => [`--confirm-project=${env.FIREBASE_PROJECT_ID}`, `--confirm-database=${env.FIRESTORE_DATABASE_ID}`];

let lines: string[] = [];
async function run(argv: string[], env: Env, store?: MemoryDocumentStore) {
  return runReviewAccessAdmin(argv, env as NodeJS.ProcessEnv, {
    out: (l) => { lines.push(l); },
    now: () => NOW,
    ...(store ? { store: store as unknown as FirestoreLike } : {}),
  });
}

/** A synthetic, already-existing reviewer grant (no code involved). */
function storeWithGrant(): MemoryDocumentStore {
  const store = new MemoryDocumentStore();
  const identityKey = identityKeyFromSubject(UID);
  store.docs.set(`${REVIEW_COLLECTIONS.entitlements}/${reviewDocId(identityKey)}`, {
    kind: REVIEW_ENTITLEMENT_KIND,
    identityKey,
    grantedAtMs: NOW - 86_400_000,
    expiresAtMs: NOW + 86_400_000,
  });
  return store;
}

beforeEach(() => {
  sdk.ctor.length = 0;
  sdk.writes = 0;
  lines = [];
});

describe('WP6-c — target verification before any SDK client', () => {
  it('C01 missing / mismatched / unapproved / QA→production / emulator+live / universe / emulator without host → refused, Firestore constructor 0', async () => {
    const cases: Array<[string[], Env, string]> = [
      [['status', `--uid=${UID}`], prodEnv(), 'refused: --project and --database are required (no default database)'],
      [target(prodEnv(), 'status', `--uid=${UID}`), qaEnv(), 'refused: --project/--database must match FIREBASE_PROJECT_ID/FIRESTORE_DATABASE_ID'],
      [target(prodEnv({ FIREBASE_PROJECT_ID: 'oracly-other1' }), 'status', `--uid=${UID}`), prodEnv({ FIREBASE_PROJECT_ID: 'oracly-other1' }), 'refused: project_unapproved'],
      [target(prodEnv({ FIRESTORE_DATABASE_ID: 'other-db' }), 'status', `--uid=${UID}`), prodEnv({ FIRESTORE_DATABASE_ID: 'other-db' }), 'refused: database_unapproved'],
      [target(prodEnv(), 'status', `--uid=${UID}`), prodEnv({ K_SERVICE: PLAY_QA_SERVICE }), 'refused: qa_to_production_refused'],
      [target(prodEnv(), 'disable'), prodEnv({ ORACLY_READING_BILLING_QA: 'true' }), 'refused: qa_to_production_refused'],
      [target(prodEnv(), 'status', `--uid=${UID}`), prodEnv({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' }), 'refused: emulator_host_with_live_project'],
      [target(qaEnv(), 'status', `--uid=${UID}`), qaEnv({ GOOGLE_CLOUD_UNIVERSE_DOMAIN: '' }), 'refused: universe_domain_present'],
      [['status', `--uid=${UID}`, '--project=demo-oracly', '--database=(default)'], { FIREBASE_PROJECT_ID: 'demo-oracly', FIRESTORE_DATABASE_ID: '(default)', APP_ENV: 'development' }, 'refused: target_emulator_host_missing'],
    ];
    for (const [argv, env, line] of cases) {
      lines = [];
      expect(await run(argv, env)).toBe(2);
      expect(lines).toEqual([line]);
    }
    expect(sdk.ctor).toHaveLength(0);
  });

  it('C02 inputs before the client: status / revoke without --uid → refused, Firestore 0', async () => {
    const env = qaEnv();
    expect(await run(target(env, 'status'), env)).toBe(2);
    expect(await run(target(env, 'revoke'), env)).toBe(2);
    expect(lines).toEqual(['refused: --uid is required', 'refused: --uid is required']);
    expect(sdk.ctor).toHaveLength(0);
  });
});

describe('WP6-c — production state-change lock (D-202)', () => {
  it('C03 production revoke / disable / enable --apply with every confirmation → production_apply_locked; Firestore 0, writes 0; an injected store stays unchanged', async () => {
    const env = prodEnv();
    const store = storeWithGrant();
    const before = JSON.stringify([...store.docs.entries()]);
    expect(await run(target(env, 'revoke', `--uid=${UID}`, '--apply', ...confirm(env)), env)).toBe(2);
    expect(await run(target(env, 'disable', '--apply', ...confirm(env)), env)).toBe(2);
    expect(await run(target(env, 'enable', '--apply', ...confirm(env)), env, store)).toBe(2);
    expect(lines).toEqual(['refused: production_apply_locked', 'refused: production_apply_locked', 'refused: production_apply_locked']);
    expect(JSON.stringify([...store.docs.entries()])).toBe(before);
    expect(sdk.ctor).toHaveLength(0);
    expect(sdk.writes).toBe(0);
  });

  it('C04 no environment variable, flag or approval reference opens the lock (Firestore 0)', async () => {
    const env = prodEnv({ PRODUCTION_APPLY_ENABLED: 'true', ORACLY_REVIEW_ACCESS_APPROVED: 'yes', ORACLY_PRODUCTION_APPLY_APPROVAL_REF: 'po-d202' });
    expect(await run(target(env, 'revoke', `--uid=${UID}`, '--apply', ...confirm(env), '--production-apply-enabled=true', '--PRODUCTION_APPLY_ENABLED=true', '--approval-ref=po-d202', '--force'), env)).toBe(2);
    expect(lines).toEqual(['refused: production_apply_locked']);
    expect(sdk.ctor).toHaveLength(0);
  });

  it('C05 production read-only stays available: status (flags / timestamps only, no uid) and every dry run; writes 0', async () => {
    const env = prodEnv();
    expect(await run(target(env, 'status', `--uid=${UID}`), env)).toBe(0);
    expect(await run(target(env, 'revoke', `--uid=${UID}`), env)).toBe(0);
    expect(await run(target(env, 'disable'), env)).toBe(0);
    expect(sdk.ctor).toEqual([{ projectId: LIVE, databaseId: '(default)' }, { projectId: LIVE, databaseId: '(default)' }, { projectId: LIVE, databaseId: '(default)' }]);
    expect(sdk.writes).toBe(0);
    expect(JSON.parse(lines[0])).toEqual({ grant: false, activeRecord: false, storageKillSwitch: false, expiresAtMs: null, revokedAtMs: null });
    expect(lines.slice(1)).toEqual(['nothing to revoke: no review grant for this account', 'dry-run: would disable reviewer access (storage kill switch)']);
    expect(lines.join('\n')).not.toContain(UID);
  });

  it('C06 static: the lock is a non-exported `false` code constant checked after target verification, before confirmation and before the client', () => {
    const src = readFileSync(fileURLToPath(new URL('../src/review/review-access-cli.ts', import.meta.url)), 'utf8');
    expect(src.match(/^(export\s+)?const PRODUCTION_APPLY_ENABLED\s*=\s*false as boolean;(?=\r?$)/gm)).toEqual(['const PRODUCTION_APPLY_ENABLED = false as boolean;']);
    expect(src).not.toMatch(/export\s+(const|let|var)\s+PRODUCTION_APPLY_ENABLED|export\s*\{[^}]*PRODUCTION_APPLY_ENABLED|env\.[A-Z_]*PRODUCTION_APPLY/);
    const body = src.slice(src.indexOf('export async function runReviewAccessAdmin('));
    const verify = body.indexOf('const target = verifiedTarget(args, env);');
    const lock = body.indexOf("if (writes && target.kind === 'production' && !PRODUCTION_APPLY_ENABLED)");
    const confirmAt = body.indexOf("args['confirm-project'] !== target.project");
    const ctor = body.indexOf('new Firestore(');
    expect(verify).toBeGreaterThan(-1);
    expect(lock).toBeGreaterThan(verify);
    expect(confirmAt).toBeGreaterThan(lock);
    expect(ctor).toBeGreaterThan(confirmAt);
    expect(src.match(/\bnew\s+Firestore\s*\(/g)).toHaveLength(1);
  });
});

describe('WP6-c — Play QA: confirmation required; existing behaviour unchanged (in-memory store)', () => {
  it('C07 QA state change without / with wrong --confirm-* → apply_not_confirmed; store unchanged', async () => {
    const env = qaEnv();
    const store = storeWithGrant();
    const before = JSON.stringify([...store.docs.entries()]);
    expect(await run(target(env, 'revoke', `--uid=${UID}`, '--apply'), env, store)).toBe(2);
    expect(await run(target(env, 'disable', '--apply', '--confirm-project=oracly-7f613', '--confirm-database=(default)'), env, store)).toBe(2);
    expect(lines.every((l) => l.startsWith('refused: apply_not_confirmed'))).toBe(true);
    expect(JSON.stringify([...store.docs.entries()])).toBe(before);
  });

  it('C08 QA dry runs change nothing; status reports the synthetic active grant', async () => {
    const env = qaEnv();
    const store = storeWithGrant();
    const before = JSON.stringify([...store.docs.entries()]);
    expect(await run(target(env, 'status', `--uid=${UID}`), env, store)).toBe(0);
    expect(await run(target(env, 'revoke', `--uid=${UID}`), env, store)).toBe(0);
    expect(await run(target(env, 'disable'), env, store)).toBe(0);
    expect(JSON.parse(lines[0])).toMatchObject({ grant: true, activeRecord: true, storageKillSwitch: false, revokedAtMs: null });
    expect(lines.slice(1)).toEqual(["dry-run: would revoke this account's review grant", 'dry-run: would disable reviewer access (storage kill switch)']);
    expect(JSON.stringify([...store.docs.entries()])).toBe(before);
    expect(sdk.ctor).toHaveLength(0);
  });

  it('C09 QA revoke --apply with confirmation: grant revoked once (repeat → already revoked); kill switch disable / enable round-trip; audit written', async () => {
    const env = qaEnv();
    const store = storeWithGrant();
    expect(await run(target(env, 'revoke', `--uid=${UID}`, '--reason=wp6c-test', '--apply', ...confirm(env)), env, store)).toBe(0);
    expect(await run(target(env, 'revoke', `--uid=${UID}`, '--apply', ...confirm(env)), env, store)).toBe(0);
    expect(lines).toEqual(['applied: review grant revoked', 'already revoked']);
    const identityKey = identityKeyFromSubject(UID);
    expect(store.docs.get(`${REVIEW_COLLECTIONS.entitlements}/${reviewDocId(identityKey)}`)).toMatchObject({ revokedAtMs: NOW, revokeReason: 'wp6c-test' });
    const repo = new ReviewAccessRepository(store as unknown as FirestoreLike, { ttlMs: 1, maxFailures: 1, failureWindowMs: 1, lockoutMs: 1, globalMaxFailuresPerHour: 5 });
    expect(await run(target(env, 'disable', '--apply', ...confirm(env)), env, store)).toBe(0);
    expect(await repo.isDisabledByControl()).toBe(true);
    expect(await run(target(env, 'enable', '--apply', ...confirm(env)), env, store)).toBe(0);
    expect(await repo.isDisabledByControl()).toBe(false);
    expect([...store.docs.keys()].filter((k) => k.startsWith(`${REVIEW_COLLECTIONS.audit}/`)).length).toBeGreaterThanOrEqual(3);
    expect(sdk.ctor).toHaveLength(0);
  });
});
