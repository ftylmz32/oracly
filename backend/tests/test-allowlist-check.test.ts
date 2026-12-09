/**
 * D-218 / D-219 — test allowlist enforcement: negative scenarios + in-run gate.
 *
 * D-219: the authoritative PRE-RUN check is the preflight in backend/vitest.config.ts (fixed SHA
 * anchors, argv / environment / manifest / import graph) and the authoritative POST-RUN check is
 * tests/allowlist-run-reporter.ts. The gate block (e) below repeats the allowlist checks inside the
 * run as defence in depth. It reads FIXED paths (no environment variables):
 *   artifacts/test-runs/d219-allowlist.txt      — explicit tests/<name>.test.ts list
 *   artifacts/test-runs/d219-allowlist.sha256   — sha256sum manifest (allowlist + modules + every listed file)
 *
 * Negative scenarios use in-memory fixtures only (synthetic module paths as strings); no real
 * review-access file is opened.
 */
import dns, { lookup as namedDnsLookup } from 'node:dns';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AllowlistRunReporter, evaluateRun, type RunModuleView } from './allowlist-run-reporter.js';
import {
  PREFLIGHT_FORBIDDEN_ENV,
  checkRunSet,
  checkTestEnvironment,
  extractModuleRefs,
  lexSource,
  nodeSourceView,
  normalizeKey,
  parseAllowlist,
  parseShaManifest,
  parseVitestArgv,
  recheckPinned,
  runPreflight,
  scanImportGraph,
  sha256Hex,
  toPosix,
  verifyIntegrity,
  type GraphResult,
  type PreflightInput,
  type SourceView,
} from './test-allowlist-check.js';

const BACKEND_ROOT = toPosix(fileURLToPath(new URL('..', import.meta.url))).replace(/\/+$/, '');
const WORKSPACE_ROOT = posix.dirname(BACKEND_ROOT);
const ALLOWLIST_PATH = `${WORKSPACE_ROOT}/artifacts/test-runs/d219-allowlist.txt`;
const MANIFEST_PATH = `${WORKSPACE_ROOT}/artifacts/test-runs/d219-allowlist.sha256`;
const MECHANISM_MODULES = [
  `${BACKEND_ROOT}/tests/test-allowlist-check.ts`,
  `${BACKEND_ROOT}/tests/allowlist-run-reporter.ts`,
  `${BACKEND_ROOT}/tests/network-lockdown.setup.ts`,
];
const STRING_SCAN_TRUSTED_PATHS = [
  `${BACKEND_ROOT}/tests/test-allowlist-check.ts`,
  `${BACKEND_ROOT}/tests/allowlist-run-reporter.ts`,
  `${BACKEND_ROOT}/tests/test-allowlist-check.test.ts`,
];

/** Trust map for the string-literal scan, taken from the (anchored) manifest pins. */
function manifestTrust(): Map<string, string> {
  let text = '';
  try {
    text = readFileSync(MANIFEST_PATH, 'utf8');
  } catch {
    text = '';
  }
  const m = parseShaManifest(text);
  const trust = new Map<string, string>();
  for (const p of STRING_SCAN_TRUSTED_PATHS) {
    const sha = m.entries.get(normalizeKey(p));
    if (sha) trust.set(normalizeKey(p), sha);
  }
  return trust;
}
const D217_ALLOWLIST_PATH = `${WORKSPACE_ROOT}/artifacts/test-runs/d217-allowlist.txt`;
const SELF_ENTRY = 'tests/test-allowlist-check.test.ts';

/** Historical run entries that are not in the D-217 list (d210–d216 evidence). */
const HISTORICAL_EXTRA_ENTRIES = [
  'tests/review-access-cli-wp6c.test.ts',
  'tests/i05-wp6-cli-d209.test.ts',
  'tests/paid-fortune-p0.test.ts',
];

function declaredPackages(): Set<string> {
  const pkg = JSON.parse(readFileSync(`${BACKEND_ROOT}/package.json`, 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  return new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
}

// ------------------------------------------------------------------------------------------
// In-memory fixture helpers
// ------------------------------------------------------------------------------------------

const VROOT = '/virtual/backend';
const VPKGS = new Set(['vitest', 'fastify', 'firebase-admin', '@google-cloud/firestore']);

function memView(files: Record<string, string>): SourceView & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    isFile: (p) => Object.prototype.hasOwnProperty.call(files, p.slice(VROOT.length + 1)),
    read: (p) => {
      reads.push(p.slice(VROOT.length + 1));
      const key = p.slice(VROOT.length + 1);
      if (!Object.prototype.hasOwnProperty.call(files, key)) throw new Error('missing');
      return files[key];
    },
  };
}

function scanMem(files: Record<string, string>, entry = 'tests/x.test.ts') {
  const view = memView(files);
  const result = scanImportGraph(entry, { root: VROOT, view, allowedPackages: VPKGS });
  return { result, reads: view.reads };
}

const BANNED_BODY = 'THIS FIXTURE MUST NEVER BE READ';

// ------------------------------------------------------------------------------------------
// (a) allowlist parsing — negative scenarios
// ------------------------------------------------------------------------------------------

describe('D-218 (a) parseAllowlist', () => {
  it('accepts an explicit list and ignores # comment lines', () => {
    const r = parseAllowlist('# header\ntests/a.test.ts\ntests/b-c_d.1.test.ts\n');
    expect(r.ok).toBe(true);
    expect(r.entries).toEqual(['tests/a.test.ts', 'tests/b-c_d.1.test.ts']);
  });
  it.each([
    ['empty text', ''],
    ['only comments', '# a\n# b\n'],
    ['only blank lines', '\n\n'],
  ])('rejects an empty list (%s)', (_n, text) => {
    const r = parseAllowlist(text);
    expect(r.ok).toBe(false);
    expect(r.entries).toEqual([]);
    expect(r.errors).toContain('empty allowlist');
  });
  it.each([
    ['wildcard *', 'tests/*.test.ts'],
    ['wildcard ?', 'tests/a?.test.ts'],
    ['brace glob', 'tests/{a,b}.test.ts'],
    ['directory', 'tests/'],
    ['bare directory', 'tests'],
    ['sub-directory', 'tests/e/a.test.ts'],
    ['dot-dot', 'tests/../src/a.test.ts'],
    ['absolute posix', '/tests/a.test.ts'],
    ['absolute windows', 'C:/ORACLY/WORKSPACE/backend/tests/a.test.ts'],
    ['backslash', 'tests\\a.test.ts'],
    ['not a test file', 'tests/a.ts'],
    ['inner whitespace', 'tests/a b.test.ts'],
    ['trailing whitespace', 'tests/a.test.ts '],
    ['review-access name', 'tests/review-access-cli-wp6c.test.ts'],
    ['e2e name', 'tests/e2e-flow.test.ts'],
    ['ai_proxy name', 'tests/ai_proxy_production.test.ts'],
    ['live-eval name', 'tests/e1-live-eval-plan.test.ts'],
    ['src path', 'src/a.test.ts'],
  ])('rejects %s and returns no entries (fail-closed)', (_n, bad) => {
    const r = parseAllowlist(`tests/ok.test.ts\n${bad}\n`);
    expect(r.ok).toBe(false);
    expect(r.entries).toEqual([]);
    expect(r.errors.length).toBeGreaterThan(0);
  });
  it('rejects duplicates (also case-insensitive)', () => {
    expect(parseAllowlist('tests/a.test.ts\ntests/a.test.ts\n').ok).toBe(false);
    expect(parseAllowlist('tests/a.test.ts\ntests/A.test.ts\n').ok).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------
// (b) import graph — negative scenarios (synthetic paths, banned fixtures never read)
// ------------------------------------------------------------------------------------------

describe('D-218 (b) scanImportGraph', () => {
  it('clean graph: static, re-export, type and side-effect imports resolve .js → .ts', () => {
    const { result } = scanMem({
      'tests/x.test.ts': "import { describe } from 'vitest';\nimport { a } from '../src/a.js';\nimport type { T } from '../src/t.js';\nimport './helper.js';\n",
      'src/a.ts': "export * from './b.js';\nexport { c } from './c.js';\nimport Fastify from 'fastify';\n",
      'src/b.ts': 'export const b = 1;\n',
      'src/c.ts': 'export const c = 2;\n',
      'src/t.ts': 'export type T = 1;\n',
      'tests/helper.ts': 'export {};\n',
    });
    expect(result.verdict).toBe('CLEAN');
    expect(result.scannedNodes.sort()).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/t.ts', 'tests/helper.ts', 'tests/x.test.ts']);
    expect(result.packages).toEqual(['fastify', 'vitest']);
  });

  it('entry whose name contains review-access is FORBIDDEN and never read', () => {
    const { result, reads } = scanMem({ 'tests/review-access-cli.test.ts': BANNED_BODY }, 'tests/review-access-cli.test.ts');
    expect(result.verdict).toBe('FORBIDDEN');
    expect(reads).toEqual([]);
  });

  it('direct banned import is FORBIDDEN and the banned module is never read', () => {
    const { result, reads } = scanMem({
      'tests/x.test.ts': "import { gate } from '../src/review/review-access.js';\n",
      'src/review/review-access.ts': BANNED_BODY,
    });
    expect(result.verdict).toBe('FORBIDDEN');
    expect(reads).toEqual(['tests/x.test.ts']);
    expect(result.findings[0].chain).toEqual(['tests/x.test.ts', '../src/review/review-access.js']);
  });

  it('two-level indirect banned import is FORBIDDEN with the full chain', () => {
    const { result, reads } = scanMem({
      'tests/x.test.ts': "import { a } from '../src/a.js';\n",
      'src/a.ts': "import { b } from './b.js';\nexport const a = b;\n",
      'src/b.ts': "import { r } from './routes/review-access.js';\nexport const b = r;\n",
      'src/routes/review-access.ts': BANNED_BODY,
    });
    expect(result.verdict).toBe('FORBIDDEN');
    const f = result.findings.find((x) => x.kind === 'forbidden')!;
    expect(f.chain).toEqual(['tests/x.test.ts', 'src/a.ts', 'src/b.ts', './routes/review-access.js']);
    expect(reads).not.toContain('src/routes/review-access.ts');
  });

  it('banned review/review-* directory specifier is FORBIDDEN and its index is never read', () => {
    const { result, reads } = scanMem({
      'tests/x.test.ts': "import { a } from '../src/review/review-tools/index.js';\n",
      'src/review/review-tools/index.ts': BANNED_BODY,
    });
    expect(result.verdict).toBe('FORBIDDEN');
    expect(reads).toEqual(['tests/x.test.ts']);
  });

  it("vi.mock('…review-access…') counts as a banned edge", () => {
    const { result } = scanMem({
      'tests/x.test.ts': "import { vi } from 'vitest';\nvi.mock('../src/routes/review-access.js', () => ({}));\n",
    });
    expect(result.verdict).toBe('FORBIDDEN');
  });

  it('vi.importActual with generic type argument is followed', () => {
    const { result } = scanMem({
      'tests/x.test.ts': "import { vi } from 'vitest';\nconst m = await vi.importActual<typeof import('../src/a.js')>('../src/review-access-repository.js');\n",
      'src/a.ts': 'export {};\n',
    });
    expect(result.verdict).toBe('FORBIDDEN');
  });

  it.each([
    ['variable dynamic import', "const p = '../src/a.js';\nawait import(p);\n"],
    ['template dynamic import', "const n = 'a';\nawait import(`../src/${n}.js`);\n"],
    ['concatenated dynamic import', "await import('../src/' + 'a.js');\n"],
    ['non-literal require', "const r = require(name);\n"],
    ['non-literal vi.mock', "import { vi } from 'vitest';\nvi.mock(path, () => ({}));\n"],
    ['eval', "eval('1');\n"],
    ['Function constructor', "const f = new Function('return 1');\n"],
    ['createRequire', "import { createRequire } from 'node:module';\nconst r = createRequire(import.meta.url);\n"],
    ['import.meta.glob', "const all = import.meta.glob('../src/**/*.ts');\n"],
    ['unterminated string', "import { a } from '../src/a.js;\n"],
    ['worker_threads', "import { Worker } from 'node:worker_threads';\n"],
    ['vm', "import vm from 'vm';\n"],
  ])('%s → UNVERIFIABLE (fail-closed)', (_n, body) => {
    const { result } = scanMem({ 'tests/x.test.ts': body, 'src/a.ts': 'export {};\n' });
    expect(result.verdict).toBe('UNVERIFIABLE');
  });

  it('unresolvable relative import → UNVERIFIABLE', () => {
    const { result } = scanMem({ 'tests/x.test.ts': "import { a } from '../src/missing.js';\n" });
    expect(result.verdict).toBe('UNVERIFIABLE');
    expect(result.findings[0].reason).toMatch(/cannot be resolved/);
  });

  it('import leaving the package root → UNVERIFIABLE', () => {
    const { result } = scanMem({ 'tests/x.test.ts': "import { a } from '../../tool/x.js';\n" });
    expect(result.verdict).not.toBe('CLEAN');
  });

  it('undeclared package → UNVERIFIABLE', () => {
    const { result } = scanMem({ 'tests/x.test.ts': "import x from 'left-pad';\n" });
    expect(result.verdict).toBe('UNVERIFIABLE');
  });

  it.each([
    ['node:child_process', "import { spawn } from 'node:child_process';\n"],
    ['child_process', "import cp from 'child_process';\n"],
    ['require child_process', "const cp = require('child_process');\n"],
    ['scripts/', "import '../scripts/smoke.mjs';\n"],
  ])('%s → FORBIDDEN', (_n, body) => {
    const { result } = scanMem({ 'tests/x.test.ts': body });
    expect(result.verdict).toBe('FORBIDDEN');
  });

  it('child_process reached indirectly from src is FORBIDDEN', () => {
    const { result } = scanMem({
      'tests/x.test.ts': "import { a } from '../src/a.js';\n",
      'src/a.ts': "import { execFile } from 'node:child_process';\nexport const a = execFile;\n",
    });
    expect(result.verdict).toBe('FORBIDDEN');
    expect(result.findings[0].chain).toEqual(['tests/x.test.ts', 'src/a.ts', 'node:child_process']);
  });

  it('imports inside comments and string literals are not edges', () => {
    const { result } = scanMem({
      'tests/x.test.ts': [
        "// import { r } from '../src/review/review-access.js';",
        "/* await import(p); require(x) */",
        // D-219: a banned PATH inside a string is now FORBIDDEN on its own (P2-3); this fixture keeps a
        // non-banned, non-existent target, so CLEAN proves that the string did not become an edge.
        "const s = \"import('../src/not-existing.js')\";",
        "const re = /import\\(x\\)/;",
        'export const ok = s.length;',
      ].join('\n'),
    });
    expect(result.verdict).toBe('CLEAN');
  });

  it('direct firebase-admin / network builtin / fs write in the test → ISOLATION_REVIEW (not auto-reject)', () => {
    const { result } = scanMem({
      'tests/x.test.ts': "import admin from 'firebase-admin';\nimport { writeFileSync } from 'node:fs';\nimport http from 'node:http';\nwriteFileSync('a', 'b');\n",
    });
    expect(result.verdict).toBe('ISOLATION_REVIEW');
    expect(result.isolationDirect).toEqual(['firebase-admin', 'fs-write@tests/x.test.ts', 'node:http']);
  });

  it('@google-cloud/* only reached through src is labelled transitive, verdict stays CLEAN', () => {
    const { result } = scanMem({
      'tests/x.test.ts': "import { a } from '../src/a.js';\n",
      'src/a.ts': "import { Firestore } from '@google-cloud/firestore';\nexport const a = Firestore;\n",
    });
    expect(result.verdict).toBe('CLEAN');
    expect(result.isolationTransitive).toEqual(['@google-cloud/firestore']);
  });

  it('extractModuleRefs lists every reference kind', () => {
    const ex = extractModuleRefs(
      "import a from './a.js';\nimport './b.js';\nexport * from './c.js';\nawait import('./d.js');\nrequire('./e.js');\nvi.mock('./f.js');\n",
    );
    expect(ex.unverifiable).toEqual([]);
    expect(ex.refs.map((r) => `${r.kind}:${r.spec}`).sort()).toEqual([
      'dynamic-import:./d.js',
      're-export:./c.js',
      'require:./e.js',
      'side-effect-import:./b.js',
      'static-import:./a.js',
      'vi-mock:./f.js',
    ]);
  });
});

// ------------------------------------------------------------------------------------------
// (c) integrity
// ------------------------------------------------------------------------------------------

describe('D-218 (c) verifyIntegrity / parseShaManifest', () => {
  const files: Record<string, string> = { '/v/list.txt': 'tests/a.test.ts\n', '/v/a.test.ts': 'body-a' };
  const reader = (p: string) => {
    if (!(p in files)) throw new Error('missing');
    return new TextEncoder().encode(files[p]);
  };
  const good = new Map([
    [normalizeKey('/v/list.txt'), sha256Hex('tests/a.test.ts\n')],
    [normalizeKey('/v/a.test.ts'), sha256Hex('body-a')],
  ]);

  it('matching SHA-256 values pass', () => {
    const r = verifyIntegrity(['/v/list.txt', '/v/a.test.ts'], good, reader);
    expect(r.ok).toBe(true);
    expect(r.checked).toBe(2);
  });
  it('SHA mismatch is rejected', () => {
    const bad = new Map(good);
    bad.set(normalizeKey('/v/a.test.ts'), sha256Hex('tampered'));
    const r = verifyIntegrity(['/v/list.txt', '/v/a.test.ts'], bad, reader);
    expect(r.ok).toBe(false);
    expect(r.mismatched).toEqual(['/v/a.test.ts']);
  });
  it('a required file without an expected value is rejected', () => {
    const partial = new Map([[normalizeKey('/v/list.txt'), sha256Hex('tests/a.test.ts\n')]]);
    const r = verifyIntegrity(['/v/list.txt', '/v/a.test.ts'], partial, reader);
    expect(r.ok).toBe(false);
    expect(r.missingExpected).toEqual(['/v/a.test.ts']);
  });
  it('an unreadable file is rejected', () => {
    const m = new Map(good);
    m.set(normalizeKey('/v/gone.ts'), sha256Hex('x'));
    const r = verifyIntegrity(['/v/list.txt', '/v/a.test.ts', '/v/gone.ts'], m, reader);
    expect(r.ok).toBe(false);
    expect(r.unreadable).toEqual(['/v/gone.ts']);
  });
  it('no required paths is rejected', () => {
    expect(verifyIntegrity([], good, reader).ok).toBe(false);
  });
  it('manifest parsing: sha256sum formats accepted; malformed, duplicate and empty rejected', () => {
    const h = sha256Hex('x');
    expect(parseShaManifest(`${h}  C:/a/b.ts\n${h} *C:/a/c.ts\n`).ok).toBe(true);
    expect(parseShaManifest(`${h} C:/a/b.ts\n`).ok).toBe(false);
    expect(parseShaManifest(`abc  C:/a/b.ts\n`).ok).toBe(false);
    expect(parseShaManifest(`${h}  C:/a/b.ts\n${h}  c:/A/B.ts\n`).ok).toBe(false);
    expect(parseShaManifest('# only comment\n').ok).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------
// (d) post-run file set
// ------------------------------------------------------------------------------------------

describe('D-218 (d) checkRunSet', () => {
  const allow = ['tests/a.test.ts', 'tests/b.test.ts'];
  const run = (lines: string[]) => lines.join('\n');

  it('exact set, all passing, EXIT=0 → accepted', () => {
    const r = checkRunSet(
      allow,
      run([
        ' RUN  v3.2.7 C:/x/backend',
        ' \u001b[32m✓\u001b[39m tests/a.test.ts (3 tests) 5ms',
        '   ✓ suite > case  1ms',
        ' ✓ tests/b.test.ts (2 tests) 3ms',
        ' Test Files  2 passed (2)',
        '      Tests  5 passed (5)',
        'EXIT=0',
      ]),
    );
    expect(r.accepted).toBe(true);
    expect(r.tests).toEqual({ passed: 5, failed: 0, skipped: 0, todo: 0, total: 5 });
    expect(r.files).toEqual({ passed: 2, failed: 0, skipped: 0, todo: 0, total: 2 });
    expect(r.exit).toBe(0);
  });
  it('extra file in the run → rejected', () => {
    const r = checkRunSet(allow, run([' ✓ tests/a.test.ts (1 test) 1ms', ' ✓ tests/b.test.ts (1 test) 1ms', ' ✓ tests/review-x.test.ts (1 test) 1ms', ' Test Files  3 passed (3)', '      Tests  3 passed (3)', 'EXIT=0']));
    expect(r.accepted).toBe(false);
    expect(r.extra).toEqual(['tests/review-x.test.ts']);
  });
  it('missing file in the run → rejected', () => {
    const r = checkRunSet(allow, run([' ✓ tests/a.test.ts (1 test) 1ms', ' Test Files  1 passed (1)', '      Tests  1 passed (1)', 'EXIT=0']));
    expect(r.accepted).toBe(false);
    expect(r.missing).toEqual(['tests/b.test.ts']);
  });
  it('FAIL / SKIP / TODO are counted separately and a failure is rejected', () => {
    const r = checkRunSet(
      allow,
      run([
        ' ❯ tests/a.test.ts (4 tests | 1 failed | 1 skipped) 9ms',
        '   × suite > broken 2ms',
        ' ↓ tests/b.test.ts (2 tests | 1 skipped | 1 todo)',
        ' FAIL  tests/a.test.ts > suite > broken',
        ' ❯ tests/a.test.ts:12:7',
        ' Test Files  1 failed | 1 skipped (2)',
        '      Tests  1 failed | 2 passed | 2 skipped | 1 todo (6)',
        'EXIT=1',
      ]),
    );
    expect(r.accepted).toBe(false);
    expect(r.setMatches).toBe(true);
    expect(r.duplicates).toEqual([]);
    expect(r.tests).toEqual({ passed: 2, failed: 1, skipped: 2, todo: 1, total: 6 });
    expect(r.files).toEqual({ passed: 0, failed: 1, skipped: 1, todo: 0, total: 2 });
    expect(r.fileStatus).toEqual({ 'tests/a.test.ts': 'fail', 'tests/b.test.ts': 'skip' });
    expect(r.exit).toBe(1);
  });
  it('missing EXIT line or summary → rejected', () => {
    expect(checkRunSet(allow, run([' ✓ tests/a.test.ts (1 test)', ' ✓ tests/b.test.ts (1 test)', ' Test Files  2 passed (2)', '      Tests  2 passed (2)'])).accepted).toBe(false);
    expect(checkRunSet(allow, run([' ✓ tests/a.test.ts (1 test)', ' ✓ tests/b.test.ts (1 test)', 'EXIT=0'])).accepted).toBe(false);
  });
  it('empty allowlist → rejected even for an empty run', () => {
    expect(checkRunSet([], run([' Test Files  0 passed (0)', '      Tests  0 passed (0)', 'EXIT=0'])).accepted).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------
// (e) pre-run gate on the fixed allowlist
// ------------------------------------------------------------------------------------------

function summarize(r: GraphResult): string {
  const first = r.findings.find((f) => f.kind === 'forbidden') ?? r.findings.find((f) => f.kind === 'unverifiable');
  const detail = first ? `${first.reason} :: ${first.chain.join(' -> ')}` : '';
  const iso = r.isolationDirect.length ? ` direct=[${r.isolationDirect.join(',')}]` : '';
  return `${r.verdict.padEnd(16)} ${r.entry} nodes=${r.scannedNodes.length}${iso}${detail ? ` | ${detail}` : ''}`;
}

describe('D-219 (e) in-run gate — artifacts/test-runs/d219-allowlist.txt', () => {
  const packages = declaredPackages();

  it('allowlist is explicit, non-empty, contains this gate, and every listed file exists', () => {
    const parsed = parseAllowlist(readFileSync(ALLOWLIST_PATH, 'utf8'));
    expect(parsed.errors).toEqual([]);
    expect(parsed.ok).toBe(true);
    expect(parsed.entries).toContain(SELF_ENTRY);
    const view = { isFile: (p: string) => { try { readFileSync(p); return true; } catch { return false; } } };
    const missing = parsed.entries.filter((e) => !view.isFile(`${BACKEND_ROOT}/${e}`));
    expect(missing).toEqual([]);
  });

  it('every listed test has a verified import graph (no banned / unverifiable node)', () => {
    const parsed = parseAllowlist(readFileSync(ALLOWLIST_PATH, 'utf8'));
    expect(parsed.ok).toBe(true);
    const cache = new Map();
    const trust = manifestTrust();
    const results = parsed.entries.map((e) => scanImportGraph(e, { root: BACKEND_ROOT, allowedPackages: packages, cache, stringScanTrusted: trust }));
    for (const r of results) console.log(`D219_GATE ${summarize(r)}`);
    const bad = results.filter((r) => r.verdict === 'FORBIDDEN' || r.verdict === 'UNVERIFIABLE').map(summarize);
    expect(bad).toEqual([]);
  });

  it('allowlist and every listed file match the SHA-256 manifest', () => {
    const parsed = parseAllowlist(readFileSync(ALLOWLIST_PATH, 'utf8'));
    expect(parsed.ok).toBe(true);
    // The mechanism modules are pinned too (they are not *.test.ts files, so they cannot be listed).
    const required = [ALLOWLIST_PATH, ...MECHANISM_MODULES, ...parsed.entries.map((e) => `${BACKEND_ROOT}/${e}`)];
    for (const p of required) {
      let line: string;
      try {
        line = `D219_SHA ${sha256Hex(readFileSync(p))}  ${p}`;
      } catch {
        line = `D219_SHA <unreadable>  ${p}`;
      }
      console.log(line);
    }
    let manifestText = '';
    try {
      manifestText = readFileSync(MANIFEST_PATH, 'utf8');
    } catch {
      manifestText = '';
    }
    const manifest = parseShaManifest(manifestText);
    expect(manifest.errors).toEqual([]);
    const integrity = verifyIntegrity(required, manifest.entries);
    expect({ mismatched: integrity.mismatched, missingExpected: integrity.missingExpected, unreadable: integrity.unreadable }).toEqual({
      mismatched: [],
      missingExpected: [],
      unreadable: [],
    });
    expect(integrity.ok).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------
// Informational: the same scan over the D-217 list + historical run extras (d210–d216)
// ------------------------------------------------------------------------------------------

describe('D-218 historical scan (informational report)', () => {
  it('scans D-217 list + historical extras; a review-access entry is FORBIDDEN without being read', () => {
    const d217 = parseAllowlist(readFileSync(D217_ALLOWLIST_PATH, 'utf8'));
    expect(d217.ok).toBe(true);
    const reads: string[] = [];
    const cache = new Map();
    const entries = [...d217.entries, ...HISTORICAL_EXTRA_ENTRIES];
    const results = entries.map((e) =>
      scanImportGraph(e, { root: BACKEND_ROOT, allowedPackages: declaredPackages(), cache, onRead: (p) => reads.push(p), stringScanTrusted: manifestTrust() }),
    );
    for (const r of results) console.log(`D218_HIST ${summarize(r)}`);
    const counts = results.reduce<Record<string, number>>((acc, r) => ({ ...acc, [r.verdict]: (acc[r.verdict] ?? 0) + 1 }), {});
    console.log(`D218_HIST_COUNTS ${JSON.stringify(counts)} total=${results.length}`);
    const wp6c = results.find((r) => r.entry === 'tests/review-access-cli-wp6c.test.ts')!;
    expect(wp6c.verdict).toBe('FORBIDDEN');
    expect(reads.some((p) => /review[-_]?access/i.test(p))).toBe(false);
  });
});

// ==========================================================================================
// D-219 — mechanism tests (lexer P3, preflight, post-run reporter)
// ==========================================================================================

describe('D-219 P3 lexer: hidden code and loader aliases are UNVERIFIABLE (fail-closed)', () => {
  it.each([
    ['postfix ++ then non-literal import (regex heuristic)', "let n = 0;\nn++ / 1; await import(p); const k = 2 / 1;\n"],
    ['postfix -- then non-literal import', "let n = 0;\nn-- / 1; await import(p); const k = 2 / 1;\n"],
    ['TS non-null ! then hidden import', "const y = 2;\nconst x = y! / 1; await import(p); const k = 2 / 1;\n"],
    ['contextual keyword `of` as identifier hides module.require', "const of = 4;\nconst z = of / 1; module.require(p); const k = 2 / 1;\n"],
    ['ambiguous `/` after `)` whose regex reading holds a quote', "if (a) /'/.test(s); import(p); const t = \"'\";\n"],
    ['module.require', "module.require('../src/a.js');\n"],
    ['optional member require', "const m = module?.require('../src/a.js');\n"],
    ['process.getBuiltinModule', "const os = process.getBuiltinModule('os');\n"],
    ['process.binding', "const b = process.binding('fs');\n"],
    ['(0, eval) alias', "(0, eval)('1');\n"],
    ['eval assigned to a variable', "const e = eval;\ne('1');\n"],
    ['globalThis computed access', "globalThis['ev' + 'al']('1');\n"],
    ['globalThis as a value', "const g = globalThis;\ng.x = 1;\n"],
    ['global as a ternary value', "const g = ok ? global : null;\n"],
    ['global shorthand property value', "const o = { global };\n"],
    ['object key global next to a global alias', "const o = { global: true };\nconst g = global;\n"],
    ["vi.spyOn(globalThis, 'process')", "vi.spyOn(globalThis, 'process');\n"],
    ['vi.spyOn(globalThis, non-literal key)', 'vi.spyOn(globalThis, key);\n'],
    ['global computed access', "global['req' + 'uire']('x');\n"],
    ['Function alias', "const F = Function;\nF('return 1')();\n"],
    ['constructor call (Function via prototype chain)', "const f = (() => 1).constructor('return 1');\n"],
    ["computed 'constructor' key", "const f = obj['constructor'];\n"],
    ['require alias', "const r = require;\nr('../src/a.js');\n"],
    ['require.resolve / require.cache', "const p = require.resolve('../src/a.js');\n"],
    ['vite-node internal dynamic import', "await __vite_ssr_dynamic_import__('../src/a.js');\n"],
    ['Module internals', "const M = module.constructor;\nM._load('x');\n"],
    ['process aliased then computed binding', "const p = process;\nconst b = p['binding']('fs');\n"],
    ['process passed as a value', "use(process);\n"],
  ])('%s → UNVERIFIABLE', (_n, body) => {
    const { result } = scanMem({ 'tests/x.test.ts': body, 'src/a.ts': 'export {};\n' });
    expect(result.verdict).toBe('UNVERIFIABLE');
  });

  it('postfix ++ no longer hides a banned dynamic import: FORBIDDEN, banned module never read', () => {
    const { result, reads } = scanMem({
      'tests/x.test.ts': "let n = 0;\nn++ / 1; await import('../src/review/review-access.js'); const k = 2 / 1;\n",
      'src/review/review-access.ts': BANNED_BODY,
    });
    expect(result.verdict).toBe('FORBIDDEN');
    expect(reads).toEqual(['tests/x.test.ts']);
  });

  it('lexSource keeps the code after `n++ /` visible (division) and reports no ambiguity', () => {
    const lex = lexSource('n++ / 1; await import(p); k = 2 / 1;');
    expect(lex.error).toBeNull();
    expect(lex.skeleton).toContain('import(p)');
    expect(lex.ambiguities).toEqual([]);
  });

  it.each([
    ['certain regex after return', 'export function f(s: string) {\n  return /import\\(x\\)/.test(s);\n}\n'],
    ['property named like a keyword', 'const obj = { return: 4 };\nconst r = obj.return / 2 / 1;\nexport { r };\n'],
    ['postfix ++ followed by division', 'let i = 0;\ni++;\nconst k = i++ / 2 / 1;\nexport { k };\n'],
    ['declare global block', 'declare global {\n  interface X { a: number }\n}\nexport {};\n'],
    ['globalThis member access', 'const v = globalThis.process?.version;\nexport { v };\n'],
    ['object-literal key named global', 'export const opts = { global: true, other: 1 };\n'],
    ["vi.spyOn(globalThis, 'fetch')", "export const s = vi.spyOn(globalThis, 'fetch');\n"],
    ['arrow returning a regex', "export const t = (s: string) => /a'b/.test(s);\n"],
    ['division after a call without quotes', 'const half = Math.floor(10) / 2;\nexport { half };\n'],
    ["TS indexed-access type with key 'binding'", "type Q = { context: Array<{ binding: string }> };\ntype Binding = Q['context'][number]['binding'];\nexport type { Binding };\n"],
    ['typeof process and process member access', "const ok = typeof process !== 'undefined' && process.version.length > 0;\nexport { ok };\n"],
    ['method named process', 'export class P {\n  async process(job: string): Promise<string> {\n    return job;\n  }\n}\n'],
  ])('no false positive: %s → CLEAN', (_n, body) => {
    const { result } = scanMem({ 'tests/x.test.ts': body });
    expect(result.findings).toEqual([]);
    expect(result.verdict).toBe('CLEAN');
  });
});

describe('D-219 (e) parseVitestArgv — only `vitest run tests/<a>.test.ts …` from the package binary', () => {
  const ENTRY = '/v/backend/node_modules/vitest/vitest.mjs';
  const same = (p: string) => p;
  const ok = (...rest: string[]) => parseVitestArgv(['node', ENTRY, ...rest], ENTRY, same);

  it('accepts an explicit file list', () => {
    const r = ok('run', 'tests/a.test.ts', 'tests/b-c.test.ts');
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.files).toEqual(['tests/a.test.ts', 'tests/b-c.test.ts']);
  });

  it('rejects an empty list (file-less `npm run test`)', () => {
    const r = ok('run');
    expect(r.ok).toBe(false);
    expect(r.files).toEqual([]);
    expect(r.errors.join(' ')).toMatch(/empty file list/);
  });

  it.each([
    ['default command (no run)', ['tests/a.test.ts']],
    ['watch', ['watch', 'tests/a.test.ts']],
    ['dev', ['dev', 'tests/a.test.ts']],
    ['related', ['related', 'src/a.ts']],
    ['bench', ['bench', 'tests/a.test.ts']],
    ['list', ['list', 'tests/a.test.ts']],
    ['nothing', []],
  ])('rejects sub-command: %s', (_n, rest) => {
    expect(ok(...rest).ok).toBe(false);
  });

  it('rejects another runner entry (other binary / programmatic API / node test file)', () => {
    expect(parseVitestArgv(['node', '/v/other/node_modules/vitest/vitest.mjs', 'run', 'tests/a.test.ts'], ENTRY, same).ok).toBe(false);
    expect(parseVitestArgv(['node', '/v/backend/run-tests.mjs', 'run', 'tests/a.test.ts'], ENTRY, same).ok).toBe(false);
    expect(parseVitestArgv(['node', '/v/backend/tests/a.test.ts'], ENTRY, same).ok).toBe(false);
    expect(parseVitestArgv(['node'], ENTRY, same).ok).toBe(false);
    const throwing = () => {
      throw new Error('ENOENT');
    };
    expect(parseVitestArgv(['node', ENTRY, 'run', 'tests/a.test.ts'], ENTRY, throwing).ok).toBe(false);
  });

  it('entry comparison is case / slash insensitive (Windows realpath)', () => {
    const r = parseVitestArgv(['node', 'C:\\V\\Backend\\node_modules\\vitest\\vitest.mjs', 'run', 'tests/a.test.ts'], 'c:/v/backend/node_modules/vitest/vitest.mjs', same);
    expect(r.ok).toBe(true);
  });

  it.each([
    '--config=other.config.ts', '--config', '-c', '--root', '--root=..', '--dir', '--project', '-t', '--testNamePattern=x',
    '--changed', '--related', '--watch', '-w', '--reporter=dot', '--configLoader=runner', '--globals', '--no-file-parallelism',
    '-u', '--update', '--pool=threads', '--typecheck', '--passWithNoTests', '--allowOnly', '--exclude', '--shard=1/2',
    '--mergeReports', '--standalone', '--inspect', '--api', '--ui', '--coverage', '--environment=jsdom', '--silent', '--', '-',
  ])('rejects CLI flag %s', (flag) => {
    const r = ok('run', 'tests/a.test.ts', flag);
    expect(r.ok).toBe(false);
    expect(r.files).toEqual([]);
  });

  it.each([
    ['wildcard *', 'tests/*.test.ts'],
    ['wildcard ?', 'tests/a?.test.ts'],
    ['brace glob', 'tests/{a,b}.test.ts'],
    ['negation', '!tests/a.test.ts'],
    ['directory', 'tests/'],
    ['bare directory', 'tests'],
    ['sub-directory', 'tests/e/a.test.ts'],
    ['dot-dot', '../backend/tests/a.test.ts'],
    ['absolute windows', 'C:/ORACLY/WORKSPACE/backend/tests/a.test.ts'],
    ['absolute posix', '/tests/a.test.ts'],
    ['backslash', 'tests\\a.test.ts'],
    ['file:line filter', 'tests/a.test.ts:12'],
    ['not a test file', 'tests/a.ts'],
    ['bare name filter', 'a.test.ts'],
    ['src path', 'src/a.test.ts'],
    ['review-access name', 'tests/review-access-cli-wp6c.test.ts'],
    ['e2e name', 'tests/e2e-flow.test.ts'],
    ['empty string', ''],
    ['blank', ' '],
  ])('rejects file argument: %s', (_n, bad) => {
    const r = ok('run', 'tests/ok.test.ts', bad);
    expect(r.ok).toBe(false);
    expect(r.files).toEqual([]);
  });

  it('rejects duplicates (case-insensitive)', () => {
    expect(ok('run', 'tests/a.test.ts', 'tests/a.test.ts').ok).toBe(false);
    expect(ok('run', 'tests/a.test.ts', 'tests/A.test.ts').ok).toBe(false);
  });
});

describe('D-219 (e) checkTestEnvironment — no real credential / emulator / production target', () => {
  const SENTINEL = 'SENTINEL-VALUE-NOT-PRINTED';

  it('accepts a neutral environment (empty NODE_OPTIONS allowed)', () => {
    expect(checkTestEnvironment({ PATH: 'x' }, [])).toEqual([]);
    expect(checkTestEnvironment({ PATH: 'x', NODE_OPTIONS: '' }, [])).toEqual([]);
  });

  it('P2-4: ANY non-empty NODE_OPTIONS is rejected, value never printed', () => {
    const errors = checkTestEnvironment({ NODE_OPTIONS: '--max-old-space-size=4096' }, []);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/NODE_OPTIONS/);
    expect(errors[0]).not.toContain('4096');
  });

  it('P2-2: the additional names are in the list', () => {
    const names = PREFLIGHT_FORBIDDEN_ENV.map((e) => e.name);
    for (const n of [
      'CLOUDSDK_CONFIG', 'GOOGLE_CLOUD_QUOTA_PROJECT', 'GCE_METADATA_HOST', 'GCE_METADATA_IP', 'METADATA_SERVER_DETECTION',
      'GOOGLE_API_KEY', 'FIREBASE_TOKEN', 'FIREBASE_DATABASE_EMULATOR_HOST', 'FIREBASE_EMULATOR_HUB', 'HTTP_PROXY',
      'HTTPS_PROXY', 'NODE_EXTRA_CA_CERTS', 'NODE_PATH',
    ]) {
      expect(names).toContain(n);
    }
  });

  it.each(PREFLIGHT_FORBIDDEN_ENV.map((e) => e.name))('rejects %s (name reported, value never printed)', (name) => {
    const errors = checkTestEnvironment({ [name]: SENTINEL }, []);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(name);
    expect(errors.join(' ')).not.toContain(SENTINEL);
  });

  it('a defined but empty setting is rejected too', () => {
    expect(checkTestEnvironment({ FIRESTORE_EMULATOR_HOST: '' }, [])).toHaveLength(1);
  });

  it.each(['--require ./x.cjs', '-r x', '--import=./x.mjs', '--loader ./l.mjs', '--max-old-space-size=1 --experimental-loader=./l.mjs'])(
    'rejects NODE_OPTIONS preload %s (value not printed)',
    (v) => {
      const errors = checkTestEnvironment({ NODE_OPTIONS: v }, []);
      expect(errors).toHaveLength(1);
      expect(errors[0]).not.toContain(v);
    },
  );

  it('rejects node runtime flags (execArgv)', () => {
    expect(checkTestEnvironment({}, ['--inspect'])).toHaveLength(1);
  });
});

// In-memory file system for runPreflight (absolute posix paths).
function preflightFs(files: Record<string, string>) {
  const reads: string[] = [];
  const enc = new TextEncoder();
  const has = (p: string) => Object.prototype.hasOwnProperty.call(files, p);
  return {
    reads,
    files,
    io: {
      readBytes: (p: string) => {
        if (!has(p)) throw new Error('missing');
        return enc.encode(files[p]);
      },
      isFile: has,
      realpath: (p: string) => {
        if (!has(p)) throw new Error('missing');
        return p;
      },
      view: {
        isFile: has,
        read: (p: string) => {
          reads.push(p);
          if (!has(p)) throw new Error('missing');
          return files[p];
        },
      },
    },
  };
}

const PF_ROOT = '/v/backend';
const PF_ALLOW = '/v/art/allow.txt';
const PF_MANIFEST = '/v/art/manifest.sha256';
const PF_MODULE = '/v/backend/tests/check.ts';

function preflightScenario(over: { files?: Record<string, string>; manifestOverride?: (m: string) => string } = {}) {
  const base: Record<string, string> = {
    [`${PF_ROOT}/tests/a.test.ts`]: "import { describe } from 'vitest';\nimport { x } from '../src/x.js';\nexport const a = x;\n",
    [`${PF_ROOT}/tests/b.test.ts`]: "import { describe } from 'vitest';\nexport const b = 1;\n",
    [`${PF_ROOT}/src/x.ts`]: 'export const x = 1;\n',
    [PF_MODULE]: 'export {};\n',
    [PF_ALLOW]: '# list\ntests/a.test.ts\ntests/b.test.ts\n',
    ...(over.files ?? {}),
  };
  const manifestPaths = [PF_ALLOW, PF_MODULE, `${PF_ROOT}/tests/a.test.ts`, `${PF_ROOT}/tests/b.test.ts`];
  let manifest = manifestPaths.map((p) => `${sha256Hex(base[p])}  ${p}`).join('\n') + '\n';
  if (over.manifestOverride) manifest = over.manifestOverride(manifest);
  const all = { ...base, [PF_MANIFEST]: manifest };
  const fs = preflightFs(all);
  const input: PreflightInput = {
    root: PF_ROOT,
    files: ['tests/a.test.ts', 'tests/b.test.ts'],
    allowlistPath: PF_ALLOW,
    allowlistSha: sha256Hex(base[PF_ALLOW]),
    manifestPath: PF_MANIFEST,
    manifestSha: sha256Hex(manifest),
    modules: [{ path: PF_MODULE, sha: sha256Hex(base[PF_MODULE]) }],
    forbiddenFiles: [`${PF_ROOT}/vitest.workspace.ts`, `${PF_ROOT}/vitest.projects.json`],
    allowedPackages: new Set(['vitest']),
    stringScanTrusted: [],
    io: fs.io,
  };
  return { input, fs, base, manifest };
}

describe('D-219 (e) runPreflight — anchors, membership, manifest, graph', () => {
  it('consistent scenario passes and pins allowlist + manifest + module + requested files', () => {
    const { input } = preflightScenario();
    const r = runPreflight(input);
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.pinned.map((p) => p.path)).toEqual([
      PF_ALLOW,
      PF_MANIFEST,
      PF_MODULE,
      `${PF_ROOT}/tests/a.test.ts`,
      `${PF_ROOT}/tests/b.test.ts`,
      `${PF_ROOT}/src/x.ts`, // P3-2: transitively scanned node pinned too
    ]);
    expect(r.graphPinned).toBe(1);
    expect(r.graph.map((g) => g.verdict)).toEqual(['CLEAN', 'CLEAN']);
  });

  it('P3-1: a requested file whose real path differs (symlink / junction) is rejected', () => {
    const { input } = preflightScenario();
    const io = { ...input.io, realpath: (p: string) => (p.endsWith('/tests/a.test.ts') ? '/v/elsewhere/a.test.ts' : p) };
    const r = runPreflight({ ...input, io });
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/real path differs .*tests\/a\.test\.ts/);
  });

  it('P3-1: an unresolvable real path is rejected', () => {
    const { input } = preflightScenario();
    const io = {
      ...input.io,
      realpath: (p: string): string => {
        throw new Error(`ENOENT ${p}`);
      },
    };
    expect(runPreflight({ ...input, io }).ok).toBe(false);
  });

  it('P3-2: a transitively scanned src file changed during the run fails the post-run recheck', () => {
    const { input, fs } = preflightScenario();
    const r = runPreflight(input);
    expect(r.ok).toBe(true);
    fs.files[`${PF_ROOT}/src/x.ts`] = 'export const x = 2;\n';
    expect(recheckPinned(r.pinned, (p) => fs.io.readBytes(p))).toEqual({ ok: false, mismatched: [`${PF_ROOT}/src/x.ts`] });
  });

  it('P2-3: a banned path in a string literal of a listed file is rejected; trust needs the anchored manifest pin', () => {
    const body = "import { describe } from 'vitest';\nexport const p = '../src/review/review-access-repository.ts';\n";
    const { input } = preflightScenario({ files: { [`${PF_ROOT}/tests/b.test.ts`]: body } });
    const r = runPreflight(input);
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/import graph FORBIDDEN: tests\/b\.test\.ts \| string literal names a banned path/);
    // Exempt only via the anchored manifest pin of exactly this text …
    const trustedRun = runPreflight({ ...input, stringScanTrusted: [`${PF_ROOT}/tests/b.test.ts`] });
    expect(trustedRun.errors).toEqual([]);
    // … and never when the manifest anchor does not match.
    const forgedAnchor = runPreflight({ ...input, stringScanTrusted: [`${PF_ROOT}/tests/b.test.ts`], manifestSha: sha256Hex('x') });
    expect(forgedAnchor.errors.join('\n')).toMatch(/string literal names a banned path/);
  });

  it('empty file list is rejected', () => {
    const { input } = preflightScenario();
    expect(runPreflight({ ...input, files: [] }).ok).toBe(false);
  });

  it('a file outside the allowlist is rejected and not scanned', () => {
    const { input, fs } = preflightScenario({ files: { [`${PF_ROOT}/tests/c.test.ts`]: 'export {};\n' } });
    const r = runPreflight({ ...input, files: ['tests/a.test.ts', 'tests/c.test.ts'] });
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/not in the allowlist/);
    expect(fs.reads).not.toContain(`${PF_ROOT}/tests/c.test.ts`);
  });

  it('allowlist anchor mismatch is rejected and reports the measured SHA', () => {
    const { input, base } = preflightScenario();
    const r = runPreflight({ ...input, allowlistSha: sha256Hex('other') });
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toContain(`allowlist SHA anchor mismatch: ${PF_ALLOW} expected ${sha256Hex('other')} actual ${sha256Hex(base[PF_ALLOW])}`);
  });

  it('manifest anchor mismatch is rejected', () => {
    const { input } = preflightScenario();
    const r = runPreflight({ ...input, manifestSha: sha256Hex('other') });
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/manifest SHA anchor mismatch/);
  });

  it('module anchor that differs from the manifest pin is rejected', () => {
    const { input } = preflightScenario();
    const r = runPreflight({ ...input, modules: [{ path: PF_MODULE, sha: sha256Hex('other module') }] });
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/manifest pin for .*check\.ts .* != config anchor/);
  });

  it('a tampered test file (manifest unchanged) is rejected with expected + actual SHA', () => {
    const { input, fs } = preflightScenario();
    fs.files[`${PF_ROOT}/tests/b.test.ts`] = 'export const b = 2;\n';
    const r = runPreflight(input);
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toContain(`manifest SHA mismatch: ${PF_ROOT}/tests/b.test.ts`);
  });

  it('manifest is not its own only source of trust: a self-consistent forged manifest fails the config anchor', () => {
    const { input, fs } = preflightScenario();
    const forgedBody = 'export const b = 666;\n';
    fs.files[`${PF_ROOT}/tests/b.test.ts`] = forgedBody;
    fs.files[PF_MANIFEST] = fs.files[PF_MANIFEST].replace(sha256Hex("import { describe } from 'vitest';\nexport const b = 1;\n"), sha256Hex(forgedBody));
    const r = runPreflight(input);
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/manifest SHA anchor mismatch/);
    expect(r.errors.join('\n')).not.toMatch(/manifest SHA mismatch:/);
  });

  it('a listed file without a manifest entry is rejected', () => {
    const { input } = preflightScenario({ manifestOverride: (m) => m.split('\n').filter((l) => !l.endsWith('tests/b.test.ts')).join('\n') });
    const r = runPreflight(input);
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/manifest has no SHA for .*b\.test\.ts/);
  });

  it('an auto-loaded vitest.workspace / vitest.projects file is rejected', () => {
    const { input, fs } = preflightScenario();
    fs.files[`${PF_ROOT}/vitest.workspace.ts`] = 'export default [];\n';
    const r = runPreflight(input);
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/auto-loaded file present/);
  });

  it('a listed file whose graph reaches a banned module is rejected; the banned module is never read', () => {
    const body = "import { describe } from 'vitest';\nimport { r } from '../src/review/review-access.js';\nexport const a = r;\n";
    const { input, fs } = preflightScenario({
      files: { [`${PF_ROOT}/tests/a.test.ts`]: body, [`${PF_ROOT}/src/review/review-access.ts`]: BANNED_BODY },
    });
    const r = runPreflight(input);
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/import graph FORBIDDEN: tests\/a\.test\.ts/);
    expect(fs.reads.some((p) => /review-access/.test(p))).toBe(false);
  });

  it('a listed file with an unverifiable loader (module.require) is rejected', () => {
    const { input } = preflightScenario({
      files: { [`${PF_ROOT}/tests/b.test.ts`]: "import { describe } from 'vitest';\nmodule.require('../src/x.js');\n" },
    });
    const r = runPreflight(input);
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/import graph UNVERIFIABLE: tests\/b\.test\.ts/);
  });

  it('post-run recheck: unchanged pins pass, a file changed during the run fails', () => {
    const { input, fs } = preflightScenario();
    const r = runPreflight(input);
    expect(r.ok).toBe(true);
    const read = (p: string) => fs.io.readBytes(p);
    expect(recheckPinned(r.pinned, read)).toEqual({ ok: true, mismatched: [] });
    fs.files[`${PF_ROOT}/tests/a.test.ts`] += '// changed during the run\n';
    expect(recheckPinned(r.pinned, read)).toEqual({ ok: false, mismatched: [`${PF_ROOT}/tests/a.test.ts`] });
    expect(recheckPinned([], read).ok).toBe(false);
  });
});

describe('D-219 post-run reporter — structured result, not text', () => {
  const A = 'C:/X/backend/tests/a.test.ts';
  const B = 'C:/X/backend/tests/b.test.ts';
  const OK_INTEGRITY = { ok: true, mismatched: [] as string[] };
  const mod = (moduleId: string, state: string, tests: Array<[string, string]>): RunModuleView => ({
    moduleId,
    state,
    tests: tests.map(([s, mode]) => ({ state: s, mode })),
  });
  const passing = (id: string) => mod(id, 'passed', [['passed', 'run'], ['passed', 'run']]);
  const run = (modules: RunModuleView[], extra: Partial<{ unhandledErrors: number; reason: string; integrity: { ok: boolean; mismatched: string[] }; expected: string[] }> = {}) =>
    evaluateRun({
      expected: extra.expected ?? [A, B],
      modules,
      unhandledErrors: extra.unhandledErrors ?? 0,
      reason: extra.reason ?? 'passed',
      integrity: extra.integrity ?? OK_INTEGRITY,
    });

  it('exact set, all passing → ACCEPTED with a single summary line', () => {
    const ev = run([passing(A), passing(B)]);
    expect(ev.accepted).toBe(true);
    expect(ev.counts).toEqual({ pass: 4, fail: 0, skip: 0, todo: 0, pending: 0 });
    expect(ev.summary).toBe(
      'ORACLY_ALLOWLIST_RUN ACCEPTED files=2/2 PASS=4 FAIL=0 SKIP=0 TODO=0 extra=0 missing=0 dup=0 unhandled=0 integrity=OK reason=passed',
    );
  });

  it('module ids are compared case / slash insensitively (Windows)', () => {
    expect(run([passing('c:/x/backend/tests/a.test.ts'), passing('C:\\X\\backend\\tests\\b.test.ts')]).accepted).toBe(true);
  });

  it('extra module → REJECTED', () => {
    const ev = run([passing(A), passing(B), passing('C:/X/backend/tests/review-x.test.ts')]);
    expect(ev.accepted).toBe(false);
    expect(ev.extra).toEqual(['c:/x/backend/tests/review-x.test.ts']);
  });

  it('missing module → REJECTED', () => {
    const ev = run([passing(A)]);
    expect(ev.accepted).toBe(false);
    expect(ev.missing).toEqual([B]);
  });

  it('duplicate module → REJECTED', () => {
    expect(run([passing(A), passing(B), passing(A)]).accepted).toBe(false);
  });

  it('FAIL / SKIP / TODO are counted separately and each one rejects', () => {
    const f = run([mod(A, 'failed', [['passed', 'run'], ['failed', 'run']]), passing(B)]);
    expect(f.accepted).toBe(false);
    expect(f.counts).toMatchObject({ pass: 3, fail: 1, skip: 0, todo: 0 });
    const s = run([mod(A, 'passed', [['passed', 'run'], ['skipped', 'skip']]), passing(B)]);
    expect(s.accepted).toBe(false);
    expect(s.counts).toMatchObject({ pass: 3, fail: 0, skip: 1, todo: 0 });
    const t = run([mod(A, 'passed', [['passed', 'run'], ['skipped', 'todo']]), passing(B)]);
    expect(t.accepted).toBe(false);
    expect(t.counts).toMatchObject({ pass: 3, fail: 0, skip: 0, todo: 1 });
    expect(t.summary).toMatch(/ SKIP=0 TODO=1 /);
  });

  it('unfinished test, module failing at import (no tests), unhandled error, interrupted run → REJECTED', () => {
    expect(run([mod(A, 'passed', [['pending', 'run']]), passing(B)]).accepted).toBe(false);
    expect(run([mod(A, 'failed', []), passing(B)]).accepted).toBe(false);
    expect(run([passing(A), passing(B)], { unhandledErrors: 1 }).accepted).toBe(false);
    expect(run([passing(A), passing(B)], { reason: 'interrupted' }).accepted).toBe(false);
  });

  it('post-run integrity mismatch → REJECTED', () => {
    const ev = run([passing(A), passing(B)], { integrity: { ok: false, mismatched: [A] } });
    expect(ev.accepted).toBe(false);
    expect(ev.summary).toMatch(/integrity=MISMATCH/);
  });

  it('empty expected set → REJECTED', () => {
    expect(run([], { expected: [] }).accepted).toBe(false);
  });

  // Fake vitest TestModule objects for the reporter adapter.
  const fakeModule = (moduleId: string, state: string, tests: Array<[string, string]>) => ({
    moduleId,
    state: () => state,
    children: {
      *allTests() {
        for (const [s, mode] of tests) yield { result: () => ({ state: s }), options: { mode } };
      },
    },
  });

  function makeReporter(recheck: () => { ok: boolean; mismatched: string[] } = () => OK_INTEGRITY) {
    const lines: string[] = [];
    const exitCodes: number[] = [];
    const reporter = new AllowlistRunReporter({ expected: [A, B], recheck, write: (l) => lines.push(l), setExitCode: (c) => exitCodes.push(c) });
    return { reporter, lines, exitCodes };
  }

  it('adapter: accepted run writes one ACCEPTED line and leaves the exit code alone', () => {
    const { reporter, lines, exitCodes } = makeReporter();
    reporter.onInit({ state: { getTestModules: () => [] } } as never);
    reporter.onTestRunEnd([fakeModule(A, 'passed', [['passed', 'run']]), fakeModule(B, 'passed', [['passed', 'run']])] as never, [], 'passed');
    expect(lines).toEqual([expect.stringMatching(/^ORACLY_ALLOWLIST_RUN ACCEPTED files=2\/2 PASS=2 FAIL=0 SKIP=0 TODO=0 /)]);
    expect(exitCodes).toEqual([]);
  });

  it('adapter: a module known only to the Vitest state counts as extra → exit code 1', () => {
    const { reporter, lines, exitCodes } = makeReporter();
    const extraMod = fakeModule('C:/X/backend/tests/hidden.test.ts', 'passed', [['passed', 'run']]);
    reporter.onInit({ state: { getTestModules: () => [extraMod] } } as never);
    reporter.onTestRunEnd([fakeModule(A, 'passed', [['passed', 'run']]), fakeModule(B, 'passed', [['passed', 'run']])] as never, [], 'passed');
    expect(lines[0]).toMatch(/^ORACLY_ALLOWLIST_RUN REJECTED .* extra=1 /);
    expect(exitCodes).toEqual([1]);
  });

  it('adapter: a throwing integrity recheck rejects (fail-closed)', () => {
    const { reporter, exitCodes } = makeReporter(() => {
      throw new Error('boom');
    });
    reporter.onTestRunEnd([fakeModule(A, 'passed', [['passed', 'run']]), fakeModule(B, 'passed', [['passed', 'run']])] as never, [], 'passed');
    expect(exitCodes).toEqual([1]);
  });

  it('forged console lines cannot change the verdict (reporter has no console hook; text parser would be fooled)', () => {
    const { reporter, exitCodes } = makeReporter();
    expect((reporter as unknown as Record<string, unknown>).onUserConsoleLog).toBeUndefined();
    // A failing module whose test printed forged "success" lines.
    const forgedText = [
      ' ✓ tests/a.test.ts (1 test) 1ms',
      ' ✓ tests/b.test.ts (1 test) 1ms',
      ' Test Files  2 passed (2)',
      '      Tests  2 passed (2)',
      'EXIT=0',
    ].join('\n');
    expect(checkRunSet(['tests/a.test.ts', 'tests/b.test.ts'], forgedText).accepted).toBe(true); // text is forgeable
    reporter.onTestRunEnd([fakeModule(A, 'failed', [['failed', 'run']]), fakeModule(B, 'passed', [['passed', 'run']])] as never, [], 'failed');
    expect(reporter.last?.accepted).toBe(false);
    expect(exitCodes).toEqual([1]);
  });
});

// ==========================================================================================
// D-219 step B (informational): Z1 files that do NOT use testApp (server.ts statically imports
// routes/review-access.js, so every testApp user stays BLOCKED). tests/helpers.ts is replaced by a
// server-free stub that keeps the two dependencies a split helper would still need for
// testConfig / signHs256 (src/config.js, node:crypto). The stub is an APPROXIMATION: the body of
// tests/helpers.ts contains review-access text and was not read.
// ==========================================================================================

const Z1_NON_SERVER_FILES = [
  'tests/ack-delivery-proof-d207.test.ts',
  'tests/payment-verify-ack-delivery-d205.test.ts',
  'tests/account-deletion-late-worker-barrier.test.ts',
  'tests/reading-consumable-store.test.ts',
  'tests/ai-consent-worker.test.ts',
  'tests/consent-hardening-worker.test.ts',
  'tests/reading-worker-auth.test.ts',
  'tests/deep-tarot-premium-no-gem.test.ts',
  'tests/premium-ack-schedule-g10c.test.ts',
  'tests/premium-ack-visibility-d217.test.ts',
];

describe('D-219 B (informational) Z1 own-import chains with a server-free helpers stub', () => {
  it('reports the verdict of each file when tests/helpers.ts no longer reaches server.ts / review', () => {
    const helpersAbs = `${BACKEND_ROOT}/tests/helpers.ts`;
    const stub = "import { loadConfig } from '../src/config.js';\nimport { createHmac } from 'node:crypto';\nexport { loadConfig, createHmac };\n";
    const reads: string[] = [];
    const view: SourceView = {
      isFile: (p) => p === helpersAbs || nodeSourceView.isFile(p),
      read: (p) => {
        if (p === helpersAbs) return stub;
        reads.push(p);
        return nodeSourceView.read(p);
      },
    };
    const cache = new Map();
    const trust = manifestTrust();
    const results = Z1_NON_SERVER_FILES.map((e) =>
      scanImportGraph(e, { root: BACKEND_ROOT, view, allowedPackages: declaredPackages(), cache, stringScanTrusted: trust }),
    );
    for (const r of results) console.log(`D219_Z1 ${summarize(r)}`);
    expect(results).toHaveLength(Z1_NON_SERVER_FILES.length);
    expect(reads.some((p) => /review[-_]?access/i.test(p))).toBe(false);
    expect(reads).not.toContain(helpersAbs);
  });
});

// ==========================================================================================
// D-219 security fixes (P2-1, P2-3, P3-3) — scanner
// ==========================================================================================

function scanMemWith(files: Record<string, string>, pkgs: string[], trust?: Map<string, string>) {
  const view = memView(files);
  const result = scanImportGraph('tests/x.test.ts', {
    root: VROOT,
    view,
    allowedPackages: new Set([...VPKGS, ...pkgs]),
    stringScanTrusted: trust,
  });
  return { result, reads: view.reads };
}

describe('D-219 P2-1: process loaders through any receiver → UNVERIFIABLE', () => {
  it.each([
    ['named import from node:process', "import { binding } from 'node:process';\nexport const b = binding;\n"],
    ['default import from node:process then .binding()', "import p from 'node:process';\np.binding('x');\n"],
    ['bare process builtin import', "import p from 'process';\nexport { p };\n"],
    ['globalThis.process alias then computed binding', "const p = globalThis.process;\np['binding']();\n"],
    ['global.process alias', "const r = global.process;\nexport { r };\n"],
    ['.dlopen() on any receiver', "const q = obj;\nq.dlopen(m, 'x');\n"],
    ['._linkedBinding() on any receiver', "const q = obj;\nq._linkedBinding('x');\n"],
    ["computed ['dlopen'](…) call", "x['dlopen']('a');\n"],
    ['computed ["binding"]?.(…) call', 'x["binding"]?.("a");\n'],
    ['mainModule access', 'const m = y.mainModule;\n'],
  ])('%s → UNVERIFIABLE', (_n, body) => {
    const { result } = scanMem({ 'tests/x.test.ts': body });
    expect(result.verdict).toBe('UNVERIFIABLE');
  });

  it('type-only import from node:process is erased at runtime → CLEAN', () => {
    const { result } = scanMem({ 'tests/x.test.ts': "import type { Process } from 'node:process';\nexport type P = Process;\n" });
    expect(result.findings).toEqual([]);
  });
});

describe('D-219 P3-3: code-loading built-ins → UNVERIFIABLE', () => {
  it.each(['inspector', 'repl', 'sqlite', 'vm', 'worker_threads', 'wasi', 'module', 'process', 'cluster'])('node:%s', (b) => {
    const { result } = scanMem({ 'tests/x.test.ts': `import * as m from 'node:${b}';\nexport { m };\n` });
    expect(result.verdict).toBe('UNVERIFIABLE');
    expect(result.findings[0].reason).toMatch(/can load code dynamically/);
  });
});

describe('D-219 P2-3: runtime tooling imports and banned string literals', () => {
  const TOOL_PKGS = ['tsx', 'typescript', 'vite-node'];

  it.each([
    ['vitest/node runtime import', "import { startVitest } from 'vitest/node';\nexport { startVitest };\n"],
    ['vitest/config runtime import', "import { defineConfig } from 'vitest/config';\nexport { defineConfig };\n"],
    ['dynamic vitest/node import', "export const v = await import('vitest/node');\n"],
    ['tsx', "import 'tsx';\n"],
    ['tsx sub-path', "import { tsImport } from 'tsx/esm/api';\nexport { tsImport };\n"],
    ['typescript', "import ts from 'typescript';\nexport { ts };\n"],
    ['typescript sub-path', "import x from 'typescript/lib/typescript.js';\nexport { x };\n"],
    ['vite-node sub-path', "import { ViteNodeRunner } from 'vite-node/client';\nexport { ViteNodeRunner };\n"],
  ])('%s → UNVERIFIABLE', (_n, body) => {
    const { result } = scanMemWith({ 'tests/x.test.ts': body }, TOOL_PKGS);
    expect(result.verdict).toBe('UNVERIFIABLE');
    expect(result.findings.map((f) => f.reason).join(' ')).toMatch(/runtime import of tooling/);
  });

  it('type-only vitest/node import and the vitest test API stay CLEAN', () => {
    const { result } = scanMemWith(
      { 'tests/x.test.ts': "import { describe } from 'vitest';\nimport type { Reporter } from 'vitest/node';\nexport type R = Reporter;\nexport const d = describe;\n" },
      TOOL_PKGS,
    );
    expect(result.findings).toEqual([]);
    expect(result.verdict).toBe('CLEAN');
  });

  it.each([
    ['review-access path string', "export const p = '../src/review/review-access-repository.ts';\n"],
    ['review/review- path', "export const p = 'src/review/review-tools.ts';\n"],
    ['scripts/ path in a template literal', "const d = 'x';\nexport const p = `${d}/scripts/smoke.mjs`;\n"],
    ['.env path', "export const p = '../.env';\n"],
    ['GIZLI directory', "export const p = 'C:/ORACLY/GIZLI_REVIEW_ACCESS/x.txt';\n"],
    ['child_process name', "export const n = 'child_process';\n"],
  ])('%s → FORBIDDEN', (_n, body) => {
    const { result } = scanMem({ 'tests/x.test.ts': body });
    expect(result.verdict).toBe('FORBIDDEN');
    expect(result.findings[0].reason).toMatch(/string literal names a banned path/);
  });

  it('banned path inside a transitively imported src module and inside a JSON node → FORBIDDEN', () => {
    expect(
      scanMem({
        'tests/x.test.ts': "import { a } from '../src/a.js';\nexport { a };\n",
        'src/a.ts': "export const a = 'scripts/run.mjs';\n",
      }).result.verdict,
    ).toBe('FORBIDDEN');
    expect(
      scanMem({
        'tests/x.test.ts': "import data from '../src/data.json';\nexport { data };\n",
        'src/data.json': '{ "path": "../.env" }',
      }).result.verdict,
    ).toBe('FORBIDDEN');
  });

  it('review-access: path-shaped strings are FORBIDDEN, identifier-like labels are not paths (D-219 decision point)', () => {
    for (const p of ['review-access-repository.js', 'routes/reviewAccess', 'C:\\x\\review_access\\a']) {
      expect(scanMem({ 'tests/x.test.ts': `export const p = ${JSON.stringify(p)};\n` }).result.verdict).toBe('FORBIDDEN');
    }
    expect(scanMem({ 'tests/x.test.ts': "export const tag = 'review_access_grant';\n" }).result.findings).toEqual([]);
  });

  it('ordinary words are not paths (no false positive)', () => {
    const { result } = scanMem({ 'tests/x.test.ts': "export const s = 'gizli kahve falı, set it in your .env file, run the scripts';\n" });
    expect(result.findings).toEqual([]);
  });

  it('string exemption only for the exact pinned text', () => {
    const body = "export const p = '../src/review/review-access.ts';\n";
    const key = normalizeKey(`${VROOT}/tests/x.test.ts`);
    expect(scanMemWith({ 'tests/x.test.ts': body }, [], new Map([[key, sha256Hex(body)]])).result.verdict).toBe('CLEAN');
    expect(scanMemWith({ 'tests/x.test.ts': body }, [], new Map([[key, sha256Hex('other')]])).result.verdict).toBe('FORBIDDEN');
  });
});

// ==========================================================================================
// D-219 network lockdown — REAL behaviour inside this test worker (setupFile)
// Targets are TEST-NET-1 (192.0.2.0/24, RFC 5737) and an .invalid name (RFC 2606); the
// lockdown marker is asserted first so no outbound attempt is made if the setupFile is absent.
// ==========================================================================================

describe('D-219 network lockdown (tests/network-lockdown.setup.ts, real worker)', () => {
  const marker = () => globalThis.__oraclyNetworkLockdown;

  it('setupFile marker is installed', () => {
    expect(marker()).toEqual({ socket: true, fetch: true, dns: true, dgram: true });
  });

  it('fetch to a non-local host rejects before any connection', async () => {
    expect(marker()).toBeTruthy();
    await expect(fetch('http://192.0.2.1:9/')).rejects.toThrow(/ORACLY network lockdown/);
  });

  it('net.connect / createConnection to a non-local host throw synchronously', () => {
    expect(marker()).toBeTruthy();
    expect(() => net.connect({ host: '192.0.2.1', port: 9 })).toThrow(/ORACLY network lockdown/);
    expect(() => net.createConnection(9, '192.0.2.1')).toThrow(/ORACLY network lockdown/);
  });

  it('dns lookup of a non-local name and every resolver call throw (default and named ESM import)', () => {
    expect(marker()).toBeTruthy();
    expect(() => dns.lookup('example.invalid', () => undefined)).toThrow(/ORACLY network lockdown/);
    expect(() => namedDnsLookup('example.invalid', () => undefined)).toThrow(/ORACLY network lockdown/);
    expect(() => dns.promises.resolve4('localhost')).toThrow(/ORACLY network lockdown/);
  });

  it('a loopback connection to an in-process server is not blocked (local servers stay usable)', async () => {
    expect(marker()).toBeTruthy();
    const server = net.createServer((s) => s.end());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const connected = await new Promise<boolean>((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port }, () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
    });
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(connected).toBe(true);
  });
});
