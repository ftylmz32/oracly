/**
 * W-09 / WP6-b (D-201) — Deep Tarot pass migration CLI: explicit verified
 * target before any SDK client, dry run by default, writes (apply / rollback
 * with --apply) need target confirmation and are LOCKED in code on
 * production; the financial contract of the migration module is unchanged.
 *
 * Isolation (positive): `@google-cloud/firestore` is a zero-parameter factory
 * mock with a constructor counter and write counters (no real module). The
 * financial regression runs on the in-memory MemoryDocumentStore injected as
 * `deps.store` (target verification still runs first). Explicit argv / env
 * objects only; file I/O through injected readFile / writeFile. The live
 * project id appears only under the mock. No network, no real migration,
 * rollback or dry run against a live service.
 */
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({ ctor: [] as unknown[], writes: 0 }));

vi.mock('@google-cloud/firestore', () => {
  const write = () => { sdk.writes += 1; return Promise.resolve(); };
  class Firestore {
    readonly __wp6bMock = true;
    constructor(settings?: unknown) { sdk.ctor.push(settings); }
    collection() {
      return {
        get: async () => ({ docs: [] }),
        doc: () => ({ get: async () => ({ exists: false, data: () => undefined }), set: write, update: write, delete: write, create: write }),
      };
    }
    runTransaction() { sdk.writes += 1; return Promise.reject(new Error('wp6b-mock-write')); }
    batch() { sdk.writes += 1; throw new Error('wp6b-mock-write'); }
  }
  class Timestamp {
    static now() { return new Timestamp(); }
    static fromMillis() { return new Timestamp(); }
    static fromDate() { return new Timestamp(); }
    toMillis() { return 0; }
  }
  const FieldValue = { serverTimestamp: () => ({}), increment: () => ({}), arrayUnion: () => ({}), arrayRemove: () => ({}), delete: () => ({}) };
  class FieldPath { static documentId() { return new FieldPath(); } }
  return { Firestore, Timestamp, FieldValue, FieldPath, __wp6bFactoryMock: true };
});

import { runDeepTarotPassMigration, validateSnapshotOutputPath } from '../src/reading/deep-tarot-pass-migration-cli.js';
import { buildMigrationPlan } from '../src/reading/deep-tarot-pass-migration.js';
import { DeepTarotPassLedger, GEM_TO_TAROT_MIGRATION_ID } from '../src/reading/deep-tarot-passes.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { PLAY_QA_DATABASE_ID, PLAY_QA_SERVICE } from '../src/reading/reading-billing-qa.js';
import type { FirestoreLike } from '../src/billing/entitlement-repository.js';

const LIVE = 'oracly-7f613';
type Env = Record<string, string>;
const prodEnv = (extra: Env = {}): Env => ({ FIREBASE_PROJECT_ID: LIVE, FIRESTORE_DATABASE_ID: '(default)', ...extra });
const qaEnv = (extra: Env = {}): Env => ({ FIREBASE_PROJECT_ID: LIVE, FIRESTORE_DATABASE_ID: PLAY_QA_DATABASE_ID, ...extra });
const target = (env: Env, ...extra: string[]) => [`--project=${env.FIREBASE_PROJECT_ID}`, `--database=${env.FIRESTORE_DATABASE_ID}`, ...extra];
const confirm = (env: Env) => [`--confirm-project=${env.FIREBASE_PROJECT_ID}`, `--confirm-database=${env.FIRESTORE_DATABASE_ID}`];

const BALANCES = [
  { identityKey: 'sub:alice', balance: 45 }, // 2 passes, 5 left over
  { identityKey: 'sub:bob', balance: 19 }, // 0 passes
  { identityKey: 'sub:carol', balance: 100 }, // 5 passes
];
const NOW = 1_800_000_000_000;
const PLAN = buildMigrationPlan(BALANCES, NOW - 60_000);
const PLAN_JSON = JSON.stringify(PLAN);

let lines: string[] = [];
const files = new Map<string, string>();
/** Synthetic snapshot root outside the workspace (never touched on disk: realpath / exists / writeFile are injected). */
const SNAP_ROOT = join(tmpdir(), 'wp6b-synthetic-snapshot-root');
const writeOptions: unknown[] = [];
function deps(extra: Record<string, unknown> = {}) {
  return {
    out: (l: string) => { lines.push(l); },
    now: () => NOW,
    readFile: (p: string) => {
      const v = files.get(p);
      if (v === undefined) throw new Error('missing');
      return v;
    },
    writeFile: (p: string, c: string, o: unknown) => {
      writeOptions.push(o);
      if (files.has(p)) throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' }); // same as `wx`
      files.set(p, c);
    },
    snapshotRoot: SNAP_ROOT,
    realpath: (p: string) => p,
    exists: (p: string) => files.has(p),
    ...extra,
  };
}
async function run(argv: string[], env: Env, extra: Record<string, unknown> = {}) {
  return runDeepTarotPassMigration(argv, env as NodeJS.ProcessEnv, deps(extra));
}

beforeEach(() => {
  sdk.ctor.length = 0;
  sdk.writes = 0;
  lines = [];
  files.clear();
  writeOptions.length = 0;
  files.set('plan.json', PLAN_JSON);
});

describe('WP6-b — target verification before any SDK client', () => {
  it('T01 missing / mismatched / unapproved / QA→production / emulator+live / universe / emulator without host → refused, Firestore constructor 0', async () => {
    const cases: Array<[string[], Env, string]> = [
      [['verify', '--plan=plan.json'], prodEnv(), 'refused: --project and --database are required (no default database)'],
      [target(prodEnv(), 'verify', '--plan=plan.json'), prodEnv({ FIRESTORE_DATABASE_ID: PLAY_QA_DATABASE_ID }), 'refused: --project/--database must match FIREBASE_PROJECT_ID/FIRESTORE_DATABASE_ID'],
      [target(prodEnv({ FIREBASE_PROJECT_ID: 'oracly-other1' }), 'verify', '--plan=plan.json'), prodEnv({ FIREBASE_PROJECT_ID: 'oracly-other1' }), 'refused: project_unapproved'],
      [target(prodEnv({ FIRESTORE_DATABASE_ID: 'other-db' }), 'verify', '--plan=plan.json'), prodEnv({ FIRESTORE_DATABASE_ID: 'other-db' }), 'refused: database_unapproved'],
      [target(prodEnv(), 'verify', '--plan=plan.json'), prodEnv({ K_SERVICE: PLAY_QA_SERVICE }), 'refused: qa_to_production_refused'],
      [target(prodEnv(), 'verify', '--plan=plan.json'), prodEnv({ ORACLY_READING_BILLING_QA: 'true' }), 'refused: qa_to_production_refused'],
      [target(prodEnv(), 'verify', '--plan=plan.json'), prodEnv({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' }), 'refused: emulator_host_with_live_project'],
      [target(qaEnv(), 'verify', '--plan=plan.json'), qaEnv({ GOOGLE_CLOUD_UNIVERSE_DOMAIN: '' }), 'refused: universe_domain_present'],
      [['verify', '--plan=plan.json', '--project=demo-oracly', '--database=(default)'], { FIREBASE_PROJECT_ID: 'demo-oracly', FIRESTORE_DATABASE_ID: '(default)', APP_ENV: 'development' }, 'refused: target_emulator_host_missing'],
    ];
    for (const [argv, env, line] of cases) {
      lines = [];
      expect(await run(argv, env)).toBe(2);
      expect(lines).toEqual([line]);
    }
    expect(sdk.ctor).toHaveLength(0);
  });

  it('T02 command inputs are checked before the client: snapshot without --confirm-migration-pause / --out, apply without / with unreadable plan → refused, Firestore 0', async () => {
    const env = qaEnv();
    expect(await run(target(env, 'snapshot', '--out=p.json'), env)).toBe(2);
    expect(await run(target(env, 'snapshot', '--confirm-migration-pause'), env)).toBe(2);
    expect(await run(target(env, 'apply'), env)).toBe(2);
    expect(await run(target(env, 'apply', '--plan=missing.json'), env)).toBe(2);
    expect(lines).toEqual([
      // D-203: every snapshot is refused by the output-target lock before its own input checks.
      'refused: snapshot_output_target_unapproved',
      'refused: snapshot_output_target_unapproved',
      'refused: --plan=<plan.json> is required',
      'refused: plan file unreadable',
    ]);
    expect(sdk.ctor).toHaveLength(0);
  });

  it('T03 writes on a non-production target need --confirm-project / --confirm-database naming the same target (Firestore 0 when missing)', async () => {
    const env = qaEnv();
    expect(await run(target(env, 'apply', '--plan=plan.json', '--apply'), env)).toBe(2);
    expect(await run(target(env, 'rollback', '--plan=plan.json', '--apply', '--confirm-project=oracly-7f613', '--confirm-database=(default)'), env)).toBe(2);
    expect(lines.every((l) => l.startsWith('refused: apply_not_confirmed'))).toBe(true);
    expect(sdk.ctor).toHaveLength(0);
  });
});

describe('WP6-b — production write lock (D-201)', () => {
  it('T04 production apply --apply and rollback --apply with every confirmation → production_apply_locked; Firestore 0, writes 0', async () => {
    const env = prodEnv();
    expect(await run(target(env, 'apply', '--plan=plan.json', '--apply', ...confirm(env)), env)).toBe(2);
    expect(await run(target(env, 'rollback', '--plan=plan.json', '--apply', ...confirm(env)), env)).toBe(2);
    expect(lines).toEqual(['refused: production_apply_locked', 'refused: production_apply_locked']);
    expect(sdk.ctor).toHaveLength(0);
    expect(sdk.writes).toBe(0);
  });

  it('T05 no environment variable, flag or approval reference opens the lock (Firestore 0); an injected store is not reached either', async () => {
    const env = prodEnv({ PRODUCTION_APPLY_ENABLED: 'true', ORACLY_DEEP_TAROT_MIGRATION_APPROVED: 'yes', ORACLY_PRODUCTION_APPLY_APPROVAL_REF: 'po-d201' });
    const argv = target(env, 'apply', '--plan=plan.json', '--apply', ...confirm(env), '--production-apply-enabled=true', '--PRODUCTION_APPLY_ENABLED=true', '--approval-ref=po-d201', '--force');
    const store = new MemoryDocumentStore();
    expect(await run(argv, env, { store })).toBe(2);
    expect(lines).toEqual(['refused: production_apply_locked']);
    expect(store.docs.size).toBe(0);
    expect(sdk.ctor).toHaveLength(0);
  });

  it('T06 production dry run (no --apply) stays possible and writes nothing (mock client, read-only)', async () => {
    const env = prodEnv();
    expect(await run(target(env, 'apply', '--plan=plan.json'), env)).toBe(0);
    expect(await run(target(env, 'rollback', '--plan=plan.json'), env)).toBe(0);
    expect(sdk.ctor).toEqual([{ projectId: LIVE, databaseId: '(default)' }, { projectId: LIVE, databaseId: '(default)' }]);
    expect(sdk.writes).toBe(0);
    expect(JSON.parse(lines[0])).toMatchObject({ command: 'apply', dryRun: true, accountsGranted: 0 });
    expect(JSON.parse(lines[1])).toMatchObject({ command: 'rollback', dryRun: true });
  });

  it('T07 static: the lock is a non-exported code constant `false`, checked before the confirmation check and before the client', () => {
    const src = readFileSync(fileURLToPath(new URL('../src/reading/deep-tarot-pass-migration-cli.ts', import.meta.url)), 'utf8');
    expect(src.match(/^(export\s+)?const PRODUCTION_APPLY_ENABLED\s*=\s*false as boolean;(?=\r?$)/gm)).toEqual(['const PRODUCTION_APPLY_ENABLED = false as boolean;']);
    expect(src).not.toMatch(/export\s+(const|let|var)\s+PRODUCTION_APPLY_ENABLED|export\s*\{[^}]*PRODUCTION_APPLY_ENABLED/);
    expect(src.match(/PRODUCTION_APPLY_ENABLED\s*=/g)).toHaveLength(1);
    expect(src).not.toMatch(/env\.[A-Z_]*PRODUCTION_APPLY/);
    const body = src.slice(src.indexOf('export async function runDeepTarotPassMigration('));
    const verify = body.indexOf('const target = verifiedTarget(a, env);');
    const lock = body.indexOf("if (writes && target.kind === 'production' && !PRODUCTION_APPLY_ENABLED)");
    const confirmAt = body.indexOf("a['confirm-project'] !== target.project");
    const ctor = body.indexOf('new Firestore(');
    expect(verify).toBeGreaterThan(-1);
    expect(lock).toBeGreaterThan(verify);
    expect(confirmAt).toBeGreaterThan(lock);
    expect(ctor).toBeGreaterThan(confirmAt);
    expect(src.match(/\bnew\s+Firestore\s*\(/g)).toHaveLength(1);
  });
});

describe('WP6-b — financial contract unchanged (Play QA target, in-memory store)', () => {
  function liveFrom(rows: typeof BALANCES) {
    return async (identityKey: string) => rows.find((r) => r.identityKey === identityKey)?.balance ?? 0;
  }

  it('T08 dry run writes nothing; apply grants floor(balance/20) per owner, once (idempotent re-run); verify ok; Gem balances never written', async () => {
    const env = qaEnv();
    const store = new MemoryDocumentStore();
    const extra = { store: store as unknown as FirestoreLike, liveBalance: liveFrom(BALANCES) };
    expect(await run(target(env, 'apply', '--plan=plan.json'), env, extra)).toBe(0);
    expect(store.docs.size).toBe(0);
    expect(JSON.parse(lines[0])).toMatchObject({ command: 'apply', dryRun: true, accountsGranted: 2, passesGranted: 7, skippedNoPass: 1 });

    expect(await run(target(env, 'apply', '--plan=plan.json', '--apply', ...confirm(env)), env, extra)).toBe(0);
    expect(JSON.parse(lines[1])).toMatchObject({ command: 'apply', dryRun: false, accountsGranted: 2, passesGranted: 7, alreadyMigrated: 0, failed: 0 });
    expect(await run(target(env, 'apply', '--plan=plan.json', '--apply', ...confirm(env)), env, extra)).toBe(0);
    expect(JSON.parse(lines[2])).toMatchObject({ accountsGranted: 0, passesGranted: 0, alreadyMigrated: 2 });

    const ledger = new DeepTarotPassLedger(store as unknown as FirestoreLike);
    expect((await ledger.balance('sub:alice', NOW)).available).toBe(2);
    expect((await ledger.balance('sub:carol', NOW)).available).toBe(5);
    expect((await ledger.balance('sub:bob', NOW)).available).toBe(0);
    expect((await ledger.migrationRecord('sub:alice', GEM_TO_TAROT_MIGRATION_ID))?.granted).toBe(2);
    expect([...store.docs.keys()].some((k) => k.startsWith('gemBalances/'))).toBe(false);

    expect(await run(target(env, 'verify', '--plan=plan.json'), env, extra)).toBe(0);
    expect(JSON.parse(lines[3])).toEqual({ ok: 2, missing: 0, mismatched: 0, rolledBack: 0 });
    expect(sdk.ctor).toHaveLength(0);
  });

  it('T09 drift guard unchanged: a live balance below the snapshot is not granted', async () => {
    const env = qaEnv();
    const store = new MemoryDocumentStore();
    const drifted = [{ identityKey: 'sub:alice', balance: 10 }, { identityKey: 'sub:carol', balance: 100 }, { identityKey: 'sub:bob', balance: 19 }];
    expect(await run(target(env, 'apply', '--plan=plan.json', '--apply', ...confirm(env)), env, { store: store as unknown as FirestoreLike, liveBalance: liveFrom(drifted) })).toBe(0);
    expect(JSON.parse(lines[0])).toMatchObject({ accountsGranted: 1, passesGranted: 5, driftedDown: 1 });
    expect((await new DeepTarotPassLedger(store as unknown as FirestoreLike).balance('sub:alice', NOW)).available).toBe(0);
  });

  it('T10 rollback: dry run removes nothing; --apply removes only the unused grant of each owner; tampered plan refused', async () => {
    const env = qaEnv();
    const store = new MemoryDocumentStore();
    const extra = { store: store as unknown as FirestoreLike, liveBalance: liveFrom(BALANCES) };
    expect(await run(target(env, 'apply', '--plan=plan.json', '--apply', ...confirm(env)), env, extra)).toBe(0);
    const before = JSON.stringify([...store.docs.entries()]);
    expect(await run(target(env, 'rollback', '--plan=plan.json'), env, extra)).toBe(0);
    expect(JSON.stringify([...store.docs.entries()])).toBe(before);
    expect(JSON.parse(lines[1])).toMatchObject({ command: 'rollback', dryRun: true, accounts: 2 });
    expect(await run(target(env, 'rollback', '--plan=plan.json', '--apply', ...confirm(env)), env, extra)).toBe(0);
    expect(JSON.parse(lines[2])).toMatchObject({ command: 'rollback', dryRun: false, passesRemoved: 7 });
    const ledger = new DeepTarotPassLedger(store as unknown as FirestoreLike);
    expect((await ledger.balance('sub:alice', NOW)).available).toBe(0);
    expect((await ledger.balance('sub:carol', NOW)).available).toBe(0);

    files.set('tampered.json', JSON.stringify({ ...PLAN, rows: PLAN.rows.map((r) => ({ ...r, passes: r.passes + 1 })) }));
    expect(await run(target(env, 'apply', '--plan=tampered.json', '--apply', ...confirm(env)), env, extra)).toBe(2);
    expect(lines.at(-1)).toBe('refused: migration_plan_tampered');
    expect(sdk.ctor).toHaveLength(0);
  });

  it('T11 D-203: Play QA and emulator snapshots are fail-closed (no approved output target): refused before any client, balance read or file; the plan arithmetic itself is unchanged', async () => {
    let calls = 0;
    const listBalances = async () => { calls += 1; return BALANCES; };
    const emu = { FIREBASE_PROJECT_ID: 'demo-oracly', FIRESTORE_DATABASE_ID: '(default)', FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', APP_ENV: 'development' };
    for (const env of [qaEnv(), emu]) {
      lines = [];
      expect(await run(target(env, 'snapshot', '--confirm-migration-pause', '--out=snap.json'), env, { store: new MemoryDocumentStore() as unknown as FirestoreLike, listBalances })).toBe(2);
      expect(lines).toEqual(['refused: snapshot_output_target_unapproved']);
    }
    expect(calls).toBe(0);
    expect(sdk.ctor).toHaveLength(0);
    expect(writeOptions).toHaveLength(0);
    expect([...files.keys()]).toEqual(['plan.json']);
    // Migration module unchanged: the frozen plan arithmetic (pure).
    expect(buildMigrationPlan(BALANCES, NOW).summary).toMatchObject({ accounts: 3, totalGems: 164, totalPasses: 7, leftoverGems: 24 });
  });
});

describe('D-202 — snapshot lock and output path safety (W09-MIGRATION-SNAPSHOT-PII-OUT)', () => {
  function counting() {
    let calls = 0;
    return { listBalances: async () => { calls += 1; return BALANCES; }, calls: () => calls };
  }

  it('T12 production snapshot → production_snapshot_locked before any client and before any balance is read (also with env / flag / approval attempts); no file', async () => {
    const env = prodEnv({ PRODUCTION_SNAPSHOT_ENABLED: 'true', PRODUCTION_APPLY_ENABLED: 'true', ORACLY_PRODUCTION_APPLY_APPROVAL_REF: 'po-d202' });
    const c = counting();
    expect(await run(target(env, 'snapshot', '--confirm-migration-pause', '--out=snap.json', '--production-snapshot-enabled=true', '--approval-ref=po-d202', ...confirm(env)), env)).toBe(2);
    expect(await run(target(env, 'snapshot', '--confirm-migration-pause', '--out=snap.json'), env, { listBalances: c.listBalances })).toBe(2);
    expect(lines).toEqual(['refused: production_snapshot_locked', 'refused: production_snapshot_locked']);
    expect(sdk.ctor).toHaveLength(0);
    expect(c.calls()).toBe(0);
    expect([...files.keys()]).toEqual(['plan.json']);
  });

  // D-203: the snapshot command is fail-closed in every context, so the path
  // rules below are unit-tested on the pure validator (the lock is never
  // opened by a seam). Same inputs and codes as before (D-202).
  const V = (raw: string, o: { root?: string; realpath?: (p: string) => string; cwd?: string; exists?: (p: string) => boolean } = {}) =>
    validateSnapshotOutputPath(raw, o.root ?? SNAP_ROOT, o.realpath ?? ((p) => p), o.cwd ?? process.cwd(), o.exists ?? ((p) => files.has(p)));

  it('T13 --out absolute, traversal, separator or invalid name → refused by the validator; via the CLI the lock refuses first (no read)', async () => {
    const cases: Array<[string, string]> = [
      ['C:\\Windows\\Temp\\snap.json', 'snapshot_out_absolute'],
      ['/tmp/snap.json', 'snapshot_out_absolute'],
      ['../snap.json', 'snapshot_out_traversal'],
      ['sub/../../snap.json', 'snapshot_out_traversal'],
      ['sub\\snap.json', 'snapshot_out_traversal'],
      ['..', 'snapshot_out_traversal'],
      ['snap json', 'snapshot_out_invalid_name'],
      ['', 'snapshot_out_missing'],
    ];
    for (const [out, code] of cases) expect(V(out)).toEqual({ ok: false, code });
    expect(V('snap.json')).toEqual({ ok: true, path: join(SNAP_ROOT, 'snap.json') });
    const c = counting();
    expect(await run(target(qaEnv(), 'snapshot', '--confirm-migration-pause', '--out=../snap.json'), qaEnv(), { listBalances: c.listBalances })).toBe(2);
    expect(lines).toEqual(['refused: snapshot_output_target_unapproved']);
    expect(c.calls()).toBe(0);
    expect(sdk.ctor).toHaveLength(0);
  });

  it('T14 symlinked root: the path is under the REAL root (never under the link); unresolvable root → snapshot_out_root_unavailable', () => {
    const realRoot = join(tmpdir(), 'wp6b-synthetic-real-root');
    expect(V('snap.json', { realpath: (p) => (p === SNAP_ROOT ? realRoot : p) })).toEqual({ ok: true, path: join(realRoot, 'snap.json') });
    expect(V('snap.json', { realpath: () => { throw new Error('ENOENT'); } })).toEqual({ ok: false, code: 'snapshot_out_root_unavailable' });
  });

  it('T15 an existing file (or symlink) is never overwritten: snapshot_out_exists before any read; a race is caught from the exclusive create with the same fixed code (static)', () => {
    files.set(join(SNAP_ROOT, 'snap.json'), 'existing');
    expect(V('snap.json')).toEqual({ ok: false, code: 'snapshot_out_exists' });
    expect(files.get(join(SNAP_ROOT, 'snap.json'))).toBe('existing');
    const src = readFileSync(fileURLToPath(new URL('../src/reading/deep-tarot-pass-migration-cli.ts', import.meta.url)), 'utf8');
    expect(src).toContain("out((error as { code?: unknown }).code === 'EEXIST' ? 'refused: snapshot_out_exists' : 'refused: snapshot_write_failed');");
  });

  it('T17 Windows reserved device names and trailing dot / space → refused by the validator', () => {
    const cases: Array<[string, string]> = [
      ['CON', 'snapshot_out_reserved_name'],
      ['con.json', 'snapshot_out_reserved_name'],
      ['NUL', 'snapshot_out_reserved_name'],
      ['COM1', 'snapshot_out_reserved_name'],
      ['lpt9.txt', 'snapshot_out_reserved_name'],
      ['aux', 'snapshot_out_reserved_name'],
      ['plan.', 'snapshot_out_invalid_name'],
      ['plan ', 'snapshot_out_invalid_name'],
    ];
    for (const [out, code] of cases) expect(V(out)).toEqual({ ok: false, code });
    expect(writeOptions).toHaveLength(0);
  });

  it('T18 static: the snapshot write options are exclusive create with owner-only POSIX mode (flag wx, mode 0o600) and are the ones passed to the writer', () => {
    const src = readFileSync(fileURLToPath(new URL('../src/reading/deep-tarot-pass-migration-cli.ts', import.meta.url)), 'utf8');
    expect(src).toContain("const SNAPSHOT_WRITE_OPTIONS: SnapshotWriteOptions = { encoding: 'utf8', flag: 'wx', mode: 0o600 };");
    expect(src).toContain('write(outPath, JSON.stringify(frozen, null, 1), SNAPSHOT_WRITE_OPTIONS);');
  });

  it('T19 a snapshot root inside the working directory or the package (not git-ignored) → snapshot_out_root_in_workspace', () => {
    const workspace = join(tmpdir(), 'wp6b-synthetic-workspace');
    expect(V('snap.json', { root: workspace, cwd: workspace })).toEqual({ ok: false, code: 'snapshot_out_root_in_workspace' });
    expect(V('snap.json', { root: join(workspace, 'artifacts'), cwd: workspace })).toEqual({ ok: false, code: 'snapshot_out_root_in_workspace' });
    const packageDir = fileURLToPath(new URL('..', import.meta.url));
    expect(V('snap.json', { root: join(packageDir, 'tmp') })).toEqual({ ok: false, code: 'snapshot_out_root_in_workspace' });
  });

  it('T16 static: the snapshot lock is a separate non-exported `false` constant checked right after target verification and before the client; the default root is the OS temp directory and the write stays exclusive (wx)', () => {
    const src = readFileSync(fileURLToPath(new URL('../src/reading/deep-tarot-pass-migration-cli.ts', import.meta.url)), 'utf8');
    expect(src.match(/^(export\s+)?const PRODUCTION_SNAPSHOT_ENABLED\s*=\s*false as boolean;(?=\r?$)/gm)).toEqual(['const PRODUCTION_SNAPSHOT_ENABLED = false as boolean;']);
    expect(src).not.toMatch(/export\s+(const|let|var)\s+PRODUCTION_SNAPSHOT_ENABLED|env\.[A-Z_]*PRODUCTION_SNAPSHOT/);
    const body = src.slice(src.indexOf('export async function runDeepTarotPassMigration('));
    const verify = body.indexOf('const target = verifiedTarget(a, env);');
    const lock = body.indexOf("if (command === 'snapshot' && target.kind === 'production' && !PRODUCTION_SNAPSHOT_ENABLED)");
    expect(lock).toBeGreaterThan(verify);
    expect(body.indexOf('new Firestore(')).toBeGreaterThan(body.indexOf('snapshotOutputPath('));
    expect(src).toContain('deps.snapshotRoot ?? tmpdir()');
    expect(src).toContain("flag: 'wx'");
  });

  it('T20 D-203 static: SNAPSHOT_OUTPUT_TARGET_APPROVED is a non-exported `false` constant, checked right after the production lock and before inputs, path, balance read and client', () => {
    const src = readFileSync(fileURLToPath(new URL('../src/reading/deep-tarot-pass-migration-cli.ts', import.meta.url)), 'utf8');
    expect(src.match(/^(export\s+)?const SNAPSHOT_OUTPUT_TARGET_APPROVED\s*=\s*false as boolean;(?=\r?$)/gm)).toEqual(['const SNAPSHOT_OUTPUT_TARGET_APPROVED = false as boolean;']);
    expect(src).not.toMatch(/export\s+(const|let|var)\s+SNAPSHOT_OUTPUT_TARGET_APPROVED|env\.[A-Z_]*SNAPSHOT/);
    expect(src.match(/SNAPSHOT_OUTPUT_TARGET_APPROVED\s*=/g)).toHaveLength(1);
    const body = src.slice(src.indexOf('export async function runDeepTarotPassMigration('));
    const prodLock = body.indexOf('!PRODUCTION_SNAPSHOT_ENABLED)');
    const lock = body.indexOf("if (command === 'snapshot' && !SNAPSHOT_OUTPUT_TARGET_APPROVED)");
    expect(lock).toBeGreaterThan(prodLock);
    for (const later of ["a['confirm-migration-pause'] !== true", 'snapshotOutputPath(', 'await listBalances()', 'new Firestore(']) {
      expect(body.indexOf(later), later).toBeGreaterThan(lock);
    }
  });
});
