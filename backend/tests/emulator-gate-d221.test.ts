/**
 * D-221 — emulator gate (PO D-221 §1): synthetic negative tests only. No emulator run, no
 * Firestore, no network. The emulator config itself is NOT executed here (no CLI negative run);
 * its fixed anchors and its default-off switch are verified by reading its text.
 */
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  EMULATOR_HOST_SETTINGS,
  EMULATOR_PROJECT_SETTINGS,
  checkEmulatorEnvironment,
  checkTestEnvironment,
  normalizeKey,
  parseAllowlist,
  parseShaManifest,
  parseVitestArgv,
  runPreflight,
  scanImportGraph,
  sha256Hex,
  toPosix,
  type PreflightInput,
} from './test-allowlist-check.js';

const ENTRY = '/v/backend/node_modules/vitest/vitest.mjs';
const same = (p: string) => p;
const EMU = { kind: 'emulator' as const, configArg: 'vitest.emulator.config.ts' };
const SENTINEL = 'SENTINEL-NOT-PRINTED';

describe('D-221 argv: emulator mode and unit mode never mix', () => {
  it('emulator mode accepts exactly run --config vitest.emulator.config.ts emulator/<a>.test.ts', () => {
    expect(parseVitestArgv(['node', ENTRY, 'run', '--config', 'vitest.emulator.config.ts', 'emulator/a.test.ts'], ENTRY, same, EMU)).toEqual({
      ok: true,
      files: ['emulator/a.test.ts'],
      errors: [],
    });
    expect(parseVitestArgv(['node', ENTRY, 'run', '--config=vitest.emulator.config.ts', 'emulator/a.test.ts'], ENTRY, same, EMU).ok).toBe(true);
  });

  it.each([
    ['no --config', ['run', 'emulator/a.test.ts']],
    ['--config pointing at another file', ['run', '--config', 'other.config.ts', 'emulator/a.test.ts']],
    ['--config pointing at the unit config', ['run', '--config', 'vitest.config.ts', 'emulator/a.test.ts']],
    ['--config not directly after run', ['run', 'emulator/a.test.ts', '--config', 'vitest.emulator.config.ts']],
    ['empty emulator list', ['run', '--config', 'vitest.emulator.config.ts']],
    ['a unit test file under the emulator config', ['run', '--config', 'vitest.emulator.config.ts', 'tests/a.test.ts']],
    ['a second flag', ['run', '--config', 'vitest.emulator.config.ts', '--root', 'emulator/a.test.ts']],
    ['wildcard', ['run', '--config', 'vitest.emulator.config.ts', 'emulator/*.test.ts']],
    ['sub-directory', ['run', '--config', 'vitest.emulator.config.ts', 'emulator/x/a.test.ts']],
    ['watch', ['watch', '--config', 'vitest.emulator.config.ts', 'emulator/a.test.ts']],
  ])('emulator mode rejects %s', (_n, rest) => {
    const r = parseVitestArgv(['node', ENTRY, ...rest], ENTRY, same, EMU);
    expect(r.ok).toBe(false);
    expect(r.files).toEqual([]);
  });

  it('unit mode rejects --config (any target) and emulator files', () => {
    for (const rest of [
      ['run', '--config', 'vitest.emulator.config.ts', 'tests/a.test.ts'],
      ['run', '--config=vitest.emulator.config.ts', 'tests/a.test.ts'],
      ['run', 'emulator/a.test.ts'],
    ]) {
      expect(parseVitestArgv(['node', ENTRY, ...rest], ENTRY, same).ok).toBe(false);
    }
  });

  it('list parsing: emulator lists accept only emulator/…, unit lists only tests/…', () => {
    expect(parseAllowlist('emulator/a.test.ts\n', 'emulator')).toMatchObject({ ok: true, entries: ['emulator/a.test.ts'] });
    expect(parseAllowlist('tests/a.test.ts\n', 'emulator').ok).toBe(false);
    expect(parseAllowlist('emulator/a.test.ts\n').ok).toBe(false);
    expect(parseAllowlist('# comments only\n', 'emulator').errors).toContain('empty allowlist');
  });
});

describe('D-221 environment: default off, loopback + demo- only, no credentials', () => {
  const good = { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', GCLOUD_PROJECT: 'demo-oracly' };

  it('disabled (the default) rejects even a perfect emulator environment', () => {
    const errors = checkEmulatorEnvironment(false, good, []);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/emulator runs are disabled/);
  });

  it('a truthy non-boolean switch is not "enabled"', () => {
    expect(checkEmulatorEnvironment('true' as unknown as boolean, good, [])[0]).toMatch(/disabled/);
  });

  it('enabled + loopback host + demo- project + nothing else → accepted', () => {
    expect(checkEmulatorEnvironment(true, good, [])).toEqual([]);
    expect(checkEmulatorEnvironment(true, { FIRESTORE_EMULATOR_HOST: 'localhost:8080', GOOGLE_CLOUD_PROJECT: 'demo-x', FIREBASE_AUTH_EMULATOR_HOST: '[::1]:9099' }, [])).toEqual([]);
  });

  it.each([
    ['missing emulator host', { GCLOUD_PROJECT: 'demo-oracly' }],
    ['remote emulator host', { FIRESTORE_EMULATOR_HOST: '10.0.0.5:8080', GCLOUD_PROJECT: 'demo-oracly' }],
    ['host name that is not loopback', { FIRESTORE_EMULATOR_HOST: 'firestore.googleapis.com:443', GCLOUD_PROJECT: 'demo-oracly' }],
    ['host without port', { FIRESTORE_EMULATOR_HOST: '127.0.0.1', GCLOUD_PROJECT: 'demo-oracly' }],
    ['remote auth emulator', { ...good, FIREBASE_AUTH_EMULATOR_HOST: '192.0.2.1:9099' }],
    ['no project id', { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' }],
    ['real project id', { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', GCLOUD_PROJECT: 'oracly-prod' }],
    ['one demo + one real project id', { ...good, FIREBASE_PROJECT_ID: 'oracly-prod' }],
    ['credential file path', { ...good, GOOGLE_APPLICATION_CREDENTIALS: SENTINEL }],
    ['cloud SDK config dir', { ...good, CLOUDSDK_CONFIG: SENTINEL }],
    ['firebase token', { ...good, FIREBASE_TOKEN: SENTINEL }],
    ['database id (real target)', { ...good, FIRESTORE_DATABASE_ID: SENTINEL }],
    ['Cloud Run runtime', { ...good, K_SERVICE: SENTINEL }],
    ['proxy', { ...good, HTTPS_PROXY: SENTINEL }],
    ['NODE_OPTIONS', { ...good, NODE_OPTIONS: '--require x' }],
  ])('enabled but %s → rejected (value never printed)', (_n, env) => {
    const errors = checkEmulatorEnvironment(true, env as Record<string, string>, []);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join(' ')).not.toContain(SENTINEL);
  });

  it('execArgv is rejected in emulator mode too', () => {
    expect(checkEmulatorEnvironment(true, good, ['--inspect']).length).toBeGreaterThan(0);
  });

  it('the unit preflight still rejects every emulator host / project setting (permissions never mix)', () => {
    for (const name of [...EMULATOR_HOST_SETTINGS, ...EMULATOR_PROJECT_SETTINGS]) {
      expect(checkTestEnvironment({ [name]: SENTINEL }, []), name).toHaveLength(1);
    }
  });
});

// In-memory preflight for the emulator suite.
function emulatorScenario(listText: string, files: string[]) {
  const docs: Record<string, string> = {
    '/v/backend/emulator/a.test.ts': "import { describe } from 'vitest';\nexport const a = 1;\n",
    '/v/backend/tests/t.test.ts': "import { describe } from 'vitest';\nexport const t = 1;\n",
    '/v/art/emu.txt': listText,
  };
  const manifest = ['/v/art/emu.txt', '/v/backend/emulator/a.test.ts'].map((p) => `${sha256Hex(docs[p])}  ${p}`).join('\n') + '\n';
  docs['/v/art/emu.sha256'] = manifest;
  const has = (p: string) => Object.prototype.hasOwnProperty.call(docs, p);
  const input: PreflightInput = {
    testDir: 'emulator',
    root: '/v/backend',
    files,
    allowlistPath: '/v/art/emu.txt',
    allowlistSha: sha256Hex(listText),
    manifestPath: '/v/art/emu.sha256',
    manifestSha: sha256Hex(manifest),
    modules: [],
    forbiddenFiles: [],
    allowedPackages: new Set(['vitest']),
    stringScanTrusted: [],
    io: {
      readBytes: (p: string) => {
        if (!has(p)) throw new Error('missing');
        return new TextEncoder().encode(docs[p]);
      },
      isFile: has,
      realpath: (p: string) => p,
      view: { isFile: has, read: (p: string) => docs[p] },
    },
  };
  return input;
}

describe('D-221 emulator preflight: separate list, no mixing', () => {
  it('a listed emulator file passes', () => {
    expect(runPreflight(emulatorScenario('emulator/a.test.ts\n', ['emulator/a.test.ts'])).errors).toEqual([]);
  });
  it('an emulator file outside the emulator list is rejected', () => {
    const r = runPreflight(emulatorScenario('emulator/a.test.ts\n', ['emulator/b.test.ts']));
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/not in the allowlist/);
  });
  it('a unit-suite entry in the emulator list is rejected', () => {
    expect(runPreflight(emulatorScenario('tests/t.test.ts\n', ['tests/t.test.ts'])).ok).toBe(false);
  });
  it('the empty emulator list (current D-221 state) is rejected', () => {
    const r = runPreflight(emulatorScenario('# empty\n', ['emulator/a.test.ts']));
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/empty allowlist/);
  });
});

// ------------------------------------------------------------------------------------------
// The real emulator config: default-off switch and fixed anchors, verified from its text.
// ------------------------------------------------------------------------------------------

const BACKEND_ROOT = toPosix(fileURLToPath(new URL('..', import.meta.url))).replace(/\/+$/, '');
const WORKSPACE_ROOT = posix.dirname(BACKEND_ROOT);

function anchorsOf(configText: string): Map<string, string> {
  const anchors = new Map<string, string>();
  for (const m of configText.matchAll(/path: `\$\{(WORKSPACE_POSIX|ROOT_POSIX)\}\/([^`]+)`,\s*sha: '([0-9a-f]{64})'/g)) {
    const base = m[1] === 'WORKSPACE_POSIX' ? WORKSPACE_ROOT : BACKEND_ROOT;
    anchors.set(`${base}/${m[2]}`, m[3]);
  }
  return anchors;
}

describe('D-221 backend/vitest.emulator.config.ts (text): off by default, anchored, separate', () => {
  const emuText = readFileSync(`${BACKEND_ROOT}/vitest.emulator.config.ts`, 'utf8');
  const unitText = readFileSync(`${BACKEND_ROOT}/vitest.config.ts`, 'utf8');

  it('EMULATOR_RUNS_ENABLED is the literal false constant', () => {
    expect(emuText).toMatch(/^const EMULATOR_RUNS_ENABLED = false;$/m);
  });

  it('every fixed anchor matches the file bytes; the list and manifest are not the d219 ones', () => {
    const anchors = anchorsOf(emuText);
    expect([...anchors.keys()].sort()).toEqual([
      `${WORKSPACE_ROOT}/artifacts/test-runs/d221-emulator-allowlist.sha256`,
      `${WORKSPACE_ROOT}/artifacts/test-runs/d221-emulator-allowlist.txt`,
      `${BACKEND_ROOT}/tests/allowlist-run-reporter.ts`,
      `${BACKEND_ROOT}/tests/network-lockdown.setup.ts`,
      `${BACKEND_ROOT}/tests/test-allowlist-check.ts`,
    ].sort());
    for (const [path, sha] of anchors) {
      let actual: string;
      try {
        actual = sha256Hex(readFileSync(path));
      } catch {
        actual = '<unreadable>';
      }
      console.log(`D221_EMULATOR_SHA ${actual}  ${path}`);
      expect(actual, path).toBe(sha);
    }
  });

  it('the emulator manifest pins its list and the same mechanism modules as the unit config', () => {
    const manifest = parseShaManifest(readFileSync(`${WORKSPACE_ROOT}/artifacts/test-runs/d221-emulator-allowlist.sha256`, 'utf8'));
    expect(manifest.errors).toEqual([]);
    const emuAnchors = anchorsOf(emuText);
    const unitAnchors = anchorsOf(unitText);
    for (const mod of ['tests/test-allowlist-check.ts', 'tests/allowlist-run-reporter.ts', 'tests/network-lockdown.setup.ts']) {
      const p = `${BACKEND_ROOT}/${mod}`;
      expect(emuAnchors.get(p), mod).toBe(unitAnchors.get(p));
      expect(manifest.entries.get(normalizeKey(p)), mod).toBe(emuAnchors.get(p));
    }
    const listPath = `${WORKSPACE_ROOT}/artifacts/test-runs/d221-emulator-allowlist.txt`;
    expect(manifest.entries.get(normalizeKey(listPath))).toBe(emuAnchors.get(listPath));
  });
});

// ------------------------------------------------------------------------------------------
// D-221 ADIM D (auditor P1) — emulator coverage: the 9 files under backend/emulator (enumerated by
// the coordinator with `git ls-files`; no directory listing here) are classified by the SAME
// import-graph scanner in emulator mode. Scan only: no emulator file is imported or executed.
// ------------------------------------------------------------------------------------------

const EMULATOR_FILES = [
  'account-deletion-owner-links',
  'firestore-security',
  'premium-ack-durability',
  'premium-ack-index',
  'premium-ack-lease',
  'premium-ack-schedule',
  'premium-refund-reflect',
  'reading-credit-ledger',
  'reading-transaction-f15',
].map((name) => `emulator/${name}.test.ts`);

function declaredPackages(): Set<string> {
  const pkg = JSON.parse(readFileSync(`${BACKEND_ROOT}/package.json`, 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  return new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
}

describe('D-221 emulator files: import-graph classification (scan only, never run)', () => {
  const packages = declaredPackages();
  const scanned = EMULATOR_FILES.map((file) => ({
    file,
    result: scanImportGraph(file, { root: BACKEND_ROOT, allowedPackages: packages }),
  }));

  it('every emulator file is classified; the verdict and the first finding chain are reported', () => {
    for (const { file, result } of scanned) {
      const first = result.findings.find((x) => x.kind === 'forbidden')
        ?? result.findings.find((x) => x.kind === 'unverifiable')
        ?? result.findings.find((x) => x.kind === 'isolation');
      console.log(
        `D221_EMULATOR_GRAPH ${result.verdict} ${file} sha=${sha256Hex(readFileSync(`${BACKEND_ROOT}/${file}`))}` +
          (first ? ` | ${first.reason} :: ${first.chain.join(' -> ')}` : ''),
      );
      expect(['CLEAN', 'ISOLATION_REVIEW', 'FORBIDDEN', 'UNVERIFIABLE']).toContain(result.verdict);
    }
  });

  const listText = readFileSync(`${WORKSPACE_ROOT}/artifacts/test-runs/d221-emulator-allowlist.txt`, 'utf8');
  const list = parseAllowlist(listText, 'emulator');
  const manifest = parseShaManifest(
    readFileSync(`${WORKSPACE_ROOT}/artifacts/test-runs/d221-emulator-allowlist.sha256`, 'utf8'),
  );

  it('the real emulator list is not empty and parses in emulator mode only', () => {
    expect(list.errors).toEqual([]);
    expect(list.ok).toBe(true);
    expect(list.entries.length).toBeGreaterThan(0);
    expect(parseAllowlist(listText).ok).toBe(false);
  });

  it('every listed entry is pinned in the emulator manifest with its current SHA-256', () => {
    expect(manifest.errors).toEqual([]);
    for (const entry of list.entries) {
      const path = `${BACKEND_ROOT}/${entry}`;
      expect(manifest.entries.get(normalizeKey(path)), entry).toBe(sha256Hex(readFileSync(path)));
    }
  });

  it('only CLEAN / ISOLATION_REVIEW files are listed; FORBIDDEN / UNVERIFIABLE ones never are', () => {
    const byFile = new Map(scanned.map(({ file, result }) => [file, result.verdict]));
    for (const entry of list.entries) {
      expect(['CLEAN', 'ISOLATION_REVIEW'], entry).toContain(byFile.get(entry));
    }
    for (const { file, result } of scanned) {
      if (result.verdict === 'FORBIDDEN' || result.verdict === 'UNVERIFIABLE') {
        expect(list.entries, file).not.toContain(file);
      }
    }
  });

  it('with the switch as written in the config (false), a listed file is still refused before any run', () => {
    const emuText = readFileSync(`${BACKEND_ROOT}/vitest.emulator.config.ts`, 'utf8');
    const match = emuText.match(/^const EMULATOR_RUNS_ENABLED = (true|false);$/m);
    expect(match?.[1]).toBe('false');
    const enabled = match?.[1] === 'true';
    const good = { FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', GCLOUD_PROJECT: 'demo-oracly' };
    const errors = checkEmulatorEnvironment(enabled, good, []);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/emulator runs are disabled/);
    // The argv of a listed file is otherwise well-formed: the refusal comes from the switch alone.
    expect(parseVitestArgv(['node', ENTRY, 'run', '--config', 'vitest.emulator.config.ts', list.entries[0]!], ENTRY, same, EMU).ok)
      .toBe(true);
  });
});
