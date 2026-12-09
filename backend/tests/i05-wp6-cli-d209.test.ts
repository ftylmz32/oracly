/**
 * D-209 (KOL D) — I05 regression: the three WP6 CLIs no longer name the
 * universe-domain variable; they use the registered central read contract of
 * the WP2 startup gate (readFirestoreEnvSnapshot + constructionEnvMatches).
 *
 * Checks: (1) static — CLI sources (comments stripped) do not name the
 * variable, import the two gate functions, never call the startup gate
 * assertion, keep their production code locks verbatim; (2) behaviour — the
 * CLI refusal equals the central predicate for absent / '' / set values, on
 * production, QA and emulator targets; accepted targets keep their kind and
 * the production locks still refuse; no SDK client is constructed and the
 * gate registers nothing (no bypass). Explicit env objects only; process.env
 * is never modified. No network, no credentials. Not production evidence.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({ firestore: [] as unknown[], storage: [] as unknown[] }));

vi.mock('@google-cloud/firestore', () => {
  class Firestore {
    constructor(settings?: unknown) { sdk.firestore.push(settings); }
  }
  class Timestamp {
    static now() { return new Timestamp(); }
    static fromMillis() { return new Timestamp(); }
    static fromDate() { return new Timestamp(); }
    toMillis() { return 0; }
  }
  const FieldValue = { serverTimestamp: () => ({}), increment: () => ({}), arrayUnion: () => ({}), arrayRemove: () => ({}), delete: () => ({}) };
  class FieldPath { static documentId() { return new FieldPath(); } }
  return { Firestore, Timestamp, FieldValue, FieldPath };
});
vi.mock('@google-cloud/storage', () => {
  class Storage {
    constructor(settings?: unknown) { sdk.storage.push(settings); }
  }
  return { Storage };
});

import { resolveReconcileTarget } from '../src/account/deletion-reconcile-cli.js';
import { runDeepTarotPassMigration } from '../src/reading/deep-tarot-pass-migration-cli.js';
import { runReviewAccessAdmin } from '../src/review/review-access-cli.js';
import {
  acceptedFirestoreTarget,
  readFirestoreEnvSnapshot,
} from '../src/firestore-target-startup-gate.js';
import { PLAY_QA_DATABASE_ID, PLAY_QA_SERVICE, PLAY_QA_STAGING_BUCKET } from '../src/reading/reading-billing-qa.js';

const UNIVERSE_KEY = 'GOOGLE_CLOUD_UNIVERSE_DOMAIN';
const LIVE = 'oracly-7f613';
const PROD_BUCKET = 'd209-production-staging-test';

type Env = Record<string, string>;
const prodEnv = (extra: Env = {}): Env => ({ FIREBASE_PROJECT_ID: LIVE, FIRESTORE_DATABASE_ID: '(default)', READING_STAGING_BUCKET: PROD_BUCKET, ...extra });
const qaEnv = (extra: Env = {}): Env => ({ FIREBASE_PROJECT_ID: LIVE, FIRESTORE_DATABASE_ID: PLAY_QA_DATABASE_ID, READING_STAGING_BUCKET: PLAY_QA_STAGING_BUCKET, K_SERVICE: PLAY_QA_SERVICE, ...extra });
const emuEnv = (extra: Env = {}): Env => ({ FIREBASE_PROJECT_ID: 'demo-oracly', FIRESTORE_DATABASE_ID: '(default)', READING_STAGING_BUCKET: 'demo-bucket', FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', APP_ENV: 'development', ...extra });

const reconcileFlags = (env: Env, ...extra: string[]) => [`--project=${env.FIREBASE_PROJECT_ID}`, `--database=${env.FIRESTORE_DATABASE_ID}`, `--bucket=${env.READING_STAGING_BUCKET}`, ...extra];
const targetFlags = (env: Env, ...extra: string[]) => [`--project=${env.FIREBASE_PROJECT_ID}`, `--database=${env.FIRESTORE_DATABASE_ID}`, ...extra];

const CLI_FILES = [
  '../src/account/deletion-reconcile-cli.ts',
  '../src/reading/deep-tarot-pass-migration-cli.ts',
  '../src/review/review-access-cli.ts',
] as const;

function source(rel: string): string {
  return readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
}
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/** The central predicate: the gate's own snapshot says the variable is present. */
function centrallyPresent(env: Env): boolean {
  return readFirestoreEnvSnapshot(env as NodeJS.ProcessEnv).GOOGLE_CLOUD_UNIVERSE_DOMAIN !== undefined;
}

function reconcileOutcome(argv: string[], env: Env): string {
  try {
    return `kind:${resolveReconcileTarget(argv, env as NodeJS.ProcessEnv).kind}`;
  } catch (error) {
    return (error as Error).message;
  }
}

async function cliLines(run: (out: (l: string) => void) => Promise<number>): Promise<string[]> {
  const lines: string[] = [];
  await run((l) => lines.push(l));
  return lines;
}

const UNIVERSE_VALUES: Array<[string, Env]> = [
  ['absent', {}],
  ["''", { [UNIVERSE_KEY]: '' }],
  ['set', { [UNIVERSE_KEY]: 'sentinel-universe.invalid' }],
];

let envBefore = '';
beforeEach(() => {
  sdk.firestore.length = 0;
  sdk.storage.length = 0;
  envBefore = JSON.stringify(Object.entries(process.env).sort());
});
afterEach(() => {
  expect(JSON.stringify(Object.entries(process.env).sort())).toBe(envBefore);
  // Every case: no SDK client, no gate registration (no startup-gate bypass).
  expect(sdk.firestore).toHaveLength(0);
  expect(sdk.storage).toHaveLength(0);
  expect(acceptedFirestoreTarget()).toBeNull();
  vi.restoreAllMocks();
});

describe('D-209 I05 — static: CLIs use the registered gate contract', () => {
  for (const rel of CLI_FILES) {
    it(`S01 ${rel}: never names the universe variable (comments stripped)`, () => {
      expect(stripComments(source(rel))).not.toContain(UNIVERSE_KEY);
    });
    it(`S02 ${rel}: imports constructionEnvMatches + readFirestoreEnvSnapshot from the gate; no gate assertion call, no registration accessors`, () => {
      const text = stripComments(source(rel));
      expect(text).toContain("import { constructionEnvMatches, readFirestoreEnvSnapshot } from '../firestore-target-startup-gate.js';");
      expect(text).toMatch(/if \(!universeDomainAbsent\(env\)\)/);
      expect(text).not.toMatch(/assertFirestoreStartupTarget|isGateIssuedFirestoreTarget|acceptedFirestoreTarget|acceptedFirestoreConfig/);
    });
    it(`S03 ${rel}: production apply lock kept verbatim (false, not exported)`, () => {
      const text = source(rel);
      expect(text.match(/^const PRODUCTION_APPLY_ENABLED = false as boolean;$/gm)).toHaveLength(1);
      expect(text).not.toMatch(/export\s+(const\s+)?\{?[^;]*PRODUCTION_APPLY_ENABLED/);
    });
  }
  it('S04 deep-tarot: snapshot locks kept verbatim', () => {
    const text = source(CLI_FILES[1]);
    expect(text.match(/^const PRODUCTION_SNAPSHOT_ENABLED = false as boolean;$/gm)).toHaveLength(1);
    expect(text.match(/^const SNAPSHOT_OUTPUT_TARGET_APPROVED = false as boolean;$/gm)).toHaveLength(1);
  });
});

describe('D-209 I05 — behaviour: CLI refusal equals the central predicate', () => {
  for (const [label, extra] of UNIVERSE_VALUES) {
    it(`B01 reconcile (WP6-a), universe ${label}: production / QA / emulator`, () => {
      for (const [kind, env] of [['production', prodEnv(extra)], ['qa', qaEnv(extra)], ['emulator', emuEnv(extra)]] as const) {
        const outcome = reconcileOutcome(reconcileFlags(env), env);
        expect(outcome, `${kind} ${label}`).toBe(centrallyPresent(env) ? 'deletion_reconcile_universe_domain_present' : `kind:${kind}`);
      }
      // Production apply lock still first after the verified target.
      const prod = prodEnv(extra);
      expect(reconcileOutcome(reconcileFlags(prod, '--apply'), prod)).toBe(
        centrallyPresent(prod) ? 'deletion_reconcile_universe_domain_present' : 'deletion_reconcile_production_apply_locked',
      );
    });

    it(`B02 deep-tarot (WP6-b), universe ${label}`, async () => {
      const prod = prodEnv(extra);
      const qa = qaEnv(extra);
      const prodLines = await cliLines((out) => runDeepTarotPassMigration(['apply', ...targetFlags(prod), '--apply'], prod as NodeJS.ProcessEnv, { out }));
      const qaLines = await cliLines((out) => runDeepTarotPassMigration(['apply', ...targetFlags(qa), '--apply'], qa as NodeJS.ProcessEnv, { out }));
      const snapLines = await cliLines((out) => runDeepTarotPassMigration(['snapshot', ...targetFlags(prod)], prod as NodeJS.ProcessEnv, { out }));
      if (centrallyPresent(prod)) {
        expect(prodLines).toEqual(['refused: universe_domain_present']);
        expect(qaLines).toEqual(['refused: universe_domain_present']);
        expect(snapLines).toEqual(['refused: universe_domain_present']);
      } else {
        expect(prodLines).toEqual(['refused: production_apply_locked']);
        expect(qaLines[0]).toMatch(/^refused: apply_not_confirmed/);
        expect(snapLines).toEqual(['refused: production_snapshot_locked']);
      }
    });

    it(`B03 review-access (WP6-c), universe ${label}`, async () => {
      const prod = prodEnv(extra);
      const qa = qaEnv(extra);
      const prodLines = await cliLines((out) => runReviewAccessAdmin(['revoke', ...targetFlags(prod), '--uid=d209-uid', '--apply'], prod as NodeJS.ProcessEnv, { out }));
      const qaLines = await cliLines((out) => runReviewAccessAdmin(['revoke', ...targetFlags(qa), '--uid=d209-uid', '--apply'], qa as NodeJS.ProcessEnv, { out }));
      if (centrallyPresent(prod)) {
        expect(prodLines).toEqual(['refused: universe_domain_present']);
        expect(qaLines).toEqual(['refused: universe_domain_present']);
      } else {
        expect(prodLines).toEqual(['refused: production_apply_locked']);
        expect(qaLines[0]).toMatch(/^refused: apply_not_confirmed/);
      }
    });
  }

  it('B04 the universe check runs before the emulator-host check (unchanged order): live + emulator host + universe → universe code', async () => {
    const env = prodEnv({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', [UNIVERSE_KEY]: 'x' });
    expect(reconcileOutcome(reconcileFlags(env), env)).toBe('deletion_reconcile_universe_domain_present');
    expect(await cliLines((out) => runReviewAccessAdmin(['status', ...targetFlags(env), '--uid=u'], env as NodeJS.ProcessEnv, { out }))).toEqual(['refused: universe_domain_present']);
    expect(await cliLines((out) => runDeepTarotPassMigration(['verify', ...targetFlags(env), '--plan=p.json'], env as NodeJS.ProcessEnv, { out }))).toEqual(['refused: universe_domain_present']);
    // Without the universe value the emulator-host rule is still the refusal (masking does not hide it).
    const hostOnly = prodEnv({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' });
    expect(reconcileOutcome(reconcileFlags(hostOnly), hostOnly)).toBe('deletion_reconcile_emulator_host_with_live_project');
    expect(await cliLines((out) => runReviewAccessAdmin(['status', ...targetFlags(hostOnly), '--uid=u'], hostOnly as NodeJS.ProcessEnv, { out }))).toEqual(['refused: emulator_host_with_live_project']);
  });

  it('B05 no bypass: no SDK client constructed, the startup gate registered nothing', () => {
    expect(sdk.firestore).toHaveLength(0);
    expect(sdk.storage).toHaveLength(0);
    expect(acceptedFirestoreTarget()).toBeNull();
  });
});
