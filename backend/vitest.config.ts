import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ViteUserConfig } from 'vitest/config';

/**
 * G10F-CONSENT-HARDENING (D-102) — test discovery is pinned to this package.
 *
 * ROOT is the directory of THIS config file (never process.cwd()), so a run
 * started elsewhere cannot widen discovery to sibling trees (for example a
 * stale `backend_candidate_*` copy). The guard below runs when the config is
 * loaded and throws a fixed message (no paths, no env values) when:
 *  - the config directory is not named `backend`, or the package.json beside
 *    it is missing / not the `oracly-ai-proxy` package;
 *  - the real working directory is outside ROOT.
 *
 * D-219 — mandatory allowlist PREFLIGHT (this file is the standard backend test entry).
 *
 * Load order (verified in the installed sources, vitest 3.2.7 / vite 7.3.6):
 *   vitest CLI (cac) → createVitest → vite resolveConfig → loadConfigFromFile: this file is
 *   bundled by esbuild (relative imports inlined, bare imports external) and evaluated
 *   → only THEN user plugins are filtered/sorted and config hooks run → Vitest.start():
 *   reporters onInit → test file discovery → runFiles: globalSetup → pool → test modules.
 * The preflight below is top-level code of this file, so it runs before every one of those steps.
 * The only modules loaded before it are vitest/vite internals and node: built-ins; this file has
 * no runtime import of `vitest/config` (type-only import, erased) and loads the mechanism modules
 * with dynamic import() AFTER their SHA-256 matches the fixed anchors below.
 *
 * D-219 security fixes: any non-empty NODE_OPTIONS is rejected; requested files and modules must be
 * their own real path (no symlink / junction); every node read by the import-graph scan is pinned
 * and re-measured after the run; tests/network-lockdown.setup.ts (pinned) blocks non-local network
 * in every test worker before the test file is imported.
 *
 * Fixed SHA anchors: the allowlist, the manifest and the mechanism modules are pinned HERE.
 * The manifest therefore is not its own only source of trust; changing any anchor requires
 * changing this file, whose SHA-256 the coordinator records independently.
 *
 * Limitation (kept open, not hidden): a vitest command that never loads this config (another
 * `--config`, a config found first in another directory, `--config false` via the programmatic
 * API, a direct `node` run of a test file, an IDE runner with its own config) is not protected
 * by it. See the D-219 report for the bypass table.
 */
const EXPECTED_PACKAGE_NAME = 'oracly-ai-proxy';

const ROOT = realpathSync.native(fileURLToPath(new URL('.', import.meta.url)));

function guardFailure(reason: string): never {
  throw new Error(`oracly vitest guard: ${reason}; run the backend tests from the backend package directory with backend/vitest.config.ts`);
}

function assertOwnRoot(root: string): void {
  if (basename(root) !== 'backend') guardFailure('config root is not the backend directory');
  let packageName: unknown;
  try {
    packageName = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name?: unknown }).name;
  } catch {
    guardFailure('package.json beside the config is missing or unreadable');
  }
  if (packageName !== EXPECTED_PACKAGE_NAME) guardFailure('package.json beside the config is not the backend package');
  const cwd = realpathSync.native(process.cwd());
  const fromRoot = relative(root, cwd);
  if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    guardFailure('working directory is outside the backend root');
  }
}

assertOwnRoot(ROOT);

// ---------------------------------------------------------------------------------------------
// D-219 fixed anchors (SHA-256 of the exact file bytes)
// ---------------------------------------------------------------------------------------------
const ROOT_POSIX = ROOT.replace(/\\/g, '/');
const WORKSPACE_POSIX = dirname(ROOT).replace(/\\/g, '/');

const ANCHOR_ALLOWLIST = {
  path: `${WORKSPACE_POSIX}/artifacts/test-runs/d219-allowlist.txt`,
  sha: '125e3051b00514ed1a2739456d6a378c990cc823ec770e33a1b14b72ea710cae',
};
const ANCHOR_MANIFEST = {
  path: `${WORKSPACE_POSIX}/artifacts/test-runs/d219-allowlist.sha256`,
  sha: '9415533cc61570fc20f2f05062fcf4d7da76b5a2c420de946d8084d9ec2679a6',
};
const ANCHOR_MODULES = [
  { path: `${ROOT_POSIX}/tests/test-allowlist-check.ts`, sha: '81b7086133ff5c48cb405e1c573d4ba6b7f56044bfe43dd861a1c8b73e5bd430' },
  { path: `${ROOT_POSIX}/tests/allowlist-run-reporter.ts`, sha: '1e7a6b428d9cefbe2c9b9eb051bc048f5b619a25256633a237167e521d981449' },
  // D-219 network lockdown setupFile (loaded by vitest in every test worker before the test file).
  { path: `${ROOT_POSIX}/tests/network-lockdown.setup.ts`, sha: '4bc6ed183fa0c90dbaa66fc6e42c608a1499e33922ec3571c8e6fe6259721650' },
];
/** D-227 pins (used only for its single exact test, see step 2). */
const D227_ALLOWLIST = {
  path: `${WORKSPACE_POSIX}/artifacts/test-runs/d227-allowlist.txt`,
  sha: '34c0411019bc9c9e657aabd3cf092dc5a51f82976ddf76cbb5fdfd6594f90830',
};
const D227_MANIFEST = {
  path: `${WORKSPACE_POSIX}/artifacts/test-runs/d227-allowlist.sha256`,
  sha: '227a6ed90230f0763e19189b299f36840b5f174bd24de9dc70d4ba2f8941ab27',
};
const NETWORK_LOCKDOWN_SETUP = 'tests/network-lockdown.setup.ts';
/** String-literal scan exemption (only when the text hashes to the anchored manifest pin). */
const STRING_SCAN_TRUSTED = [
  `${ROOT_POSIX}/tests/test-allowlist-check.ts`,
  `${ROOT_POSIX}/tests/allowlist-run-reporter.ts`,
  `${ROOT_POSIX}/tests/test-allowlist-check.test.ts`,
];
const VITEST_ENTRY = `${ROOT_POSIX}/node_modules/vitest/vitest.mjs`;
/** Files vitest would auto-load beside this config (vitest 3.2 workspace / projects files). */
const FORBIDDEN_AUTOLOAD = ['vitest.workspace', 'vitest.projects'].flatMap((n) =>
  ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json'].map((ext) => `${ROOT_POSIX}/${n}${ext}`),
);

function preflightReject(errors: readonly string[]): never {
  throw new Error(
    `ORACLY TEST PREFLIGHT REJECTED - the test runner was NOT started (no plugin, globalSetup or test module loaded).\n` +
      errors.map((e) => `  - ${e}`).join('\n'),
  );
}

function sha256File(p: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(p)).digest('hex');
  } catch {
    return null;
  }
}

// 0) IOS-REL-04D FINAL — anchor uniqueness: no two anchor fields may carry the same SHA-256 (catches a
//    SHA copied into another anchor, the ace141f3 class). Only adds a rejection.
const ANCHOR_SHAS = [ANCHOR_ALLOWLIST, ANCHOR_MANIFEST, ...ANCHOR_MODULES, D227_ALLOWLIST, D227_MANIFEST].map((a) => a.sha.toLowerCase());
if (new Set(ANCHOR_SHAS).size !== ANCHOR_SHAS.length) preflightReject(['SHA anchors are not unique: two anchor fields carry the same SHA-256']);

// 1) Mechanism modules: hash BEFORE their code is evaluated (dynamic import below).
const moduleErrors: string[] = [];
for (const m of ANCHOR_MODULES) {
  const actual = sha256File(m.path);
  if (actual !== m.sha) moduleErrors.push(`mechanism module SHA anchor mismatch: ${m.path} expected ${m.sha} actual ${actual ?? '<unreadable>'}`);
}
if (moduleErrors.length) preflightReject(moduleErrors);

const check = await import('./tests/test-allowlist-check.js');
const { AllowlistRunReporter } = await import('./tests/allowlist-run-reporter.js');

// 2) argv: exact `vitest run tests/<a>.test.ts …` from this package's vitest binary.
const argvResult = check.parseVitestArgv(process.argv, VITEST_ENTRY, (p: string) => realpathSync.native(p));
if (!argvResult.ok) preflightReject(argvResult.errors);

// The D-227 pins apply only to its single exact test. Mixed selections stay fail-closed.
const d227 = argvResult.files.length === 1 && argvResult.files[0] === 'tests/luna-prompt-integrity-d227.test.ts';
const allowlist = d227 ? D227_ALLOWLIST : ANCHOR_ALLOWLIST;
const manifest = d227 ? D227_MANIFEST : ANCHOR_MANIFEST;

// 3) Test environment: no real credential / emulator / production target, no preload flags.
const envErrors = check.checkTestEnvironment(process.env, process.execArgv);
if (envErrors.length) preflightReject(envErrors);

// 4) Anchors, allowlist membership, manifest integrity, transitive import graph.
function declaredPackages(): Set<string> {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  return new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
}
const preflight = check.runPreflight({
  root: ROOT_POSIX,
  files: argvResult.files,
  allowlistPath: allowlist.path,
  allowlistSha: allowlist.sha,
  manifestPath: manifest.path,
  manifestSha: manifest.sha,
  modules: ANCHOR_MODULES,
  forbiddenFiles: FORBIDDEN_AUTOLOAD,
  allowedPackages: declaredPackages(),
  stringScanTrusted: STRING_SCAN_TRUSTED,
  io: {
    readBytes: (p: string) => readFileSync(p),
    realpath: (p: string) => realpathSync.native(p),
    isFile: (p: string) => {
      try {
        return statSync(p).isFile();
      } catch {
        return false;
      }
    },
  },
});
if (!preflight.ok) preflightReject(preflight.errors);

const PINNED = preflight.pinned;
const EXPECTED_FILES = argvResult.files.map((f: string) => `${ROOT_POSIX}/${f}`);

// eslint-disable-next-line no-console
console.log(
  `ORACLY_PREFLIGHT OK files=${EXPECTED_FILES.length} anchors=allowlist,manifest,${ANCHOR_MODULES.length} modules pinned=${PINNED.length} graphPinned=${preflight.graphPinned} networkLockdown=${NETWORK_LOCKDOWN_SETUP}`,
);

const config: ViteUserConfig = {
  root: ROOT,
  // Do not let vite read .env files for the test run.
  envDir: false,
  test: {
    root: ROOT,
    // Scan only inside ROOT; `include` is exactly the preflight-verified file list.
    dir: ROOT,
    environment: 'node',
    include: [...argvResult.files],
    exclude: ['**/node_modules/**', '**/.git/**', '**/backend_candidate_*/**'],
    globalSetup: [],
    // Pinned (anchor above + manifest + post-run recheck); blocks non-local network in every worker.
    setupFiles: [NETWORK_LOCKDOWN_SETUP],
    fileParallelism: false,
    allowOnly: false,
    passWithNoTests: false,
    reporters: [
      'default',
      new AllowlistRunReporter({
        expected: EXPECTED_FILES,
        recheck: () => check.recheckPinned(PINNED, (p: string) => readFileSync(p)),
      }),
    ],
  },
};

export default config;
