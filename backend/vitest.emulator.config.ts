import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ViteUserConfig } from 'vitest/config';

/**
 * D-221 — Firestore EMULATOR suite config (PO D-221 §1). Same file as before (not moved / not
 * deleted); it now loads the same security preflight as backend/vitest.config.ts, in a separate
 * `emulator` mode with its OWN list, manifest and fixed anchors (never mixed with d219):
 *
 *  - argv: exactly `vitest.mjs run --config vitest.emulator.config.ts emulator/<a>.test.ts …`
 *    (this single flag is accepted only here; the standard config keeps rejecting every flag);
 *  - OFF BY DEFAULT: EMULATOR_RUNS_ENABLED below is a constant. While false, every emulator run
 *    is refused before the runner starts. It cannot be turned on by an environment setting;
 *    changing it is a config change (PO decision) that changes this file's SHA-256;
 *  - when on: loopback emulator host only, `demo-` project id only, no credential / Cloud Run /
 *    proxy / NODE_OPTIONS / execArgv (checkEmulatorEnvironment);
 *  - emulator test files pass the same import-graph scanner; the network lockdown setupFile
 *    (loopback only) and the post-run reporter are the same as the standard config.
 *
 * Open (not closed by this file): another config file, a direct `vitest` binary with a different
 * config, the programmatic API, a direct `node` run — see the D-221 report.
 */
const EMULATOR_RUNS_ENABLED = false;
const EMULATOR_CONFIG_ARG = 'vitest.emulator.config.ts';
const EXPECTED_PACKAGE_NAME = 'oracly-ai-proxy';

const ROOT = realpathSync.native(fileURLToPath(new URL('.', import.meta.url)));

function guardFailure(reason: string): never {
  throw new Error(`oracly vitest guard: ${reason}; run the backend emulator tests from the backend package directory`);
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

const ROOT_POSIX = ROOT.replace(/\\/g, '/');
const WORKSPACE_POSIX = dirname(ROOT).replace(/\\/g, '/');

// Fixed anchors (SHA-256 of the exact file bytes) — emulator list and manifest are separate from d219.
const ANCHOR_ALLOWLIST = {
  path: `${WORKSPACE_POSIX}/artifacts/test-runs/d221-emulator-allowlist.txt`,
  sha: '9b8dcd9cd430dc6053fc7cfbb356a39f332014a2b4b1097a93e54470346f9072',
};
const ANCHOR_MANIFEST = {
  path: `${WORKSPACE_POSIX}/artifacts/test-runs/d221-emulator-allowlist.sha256`,
  sha: '241385c30ecdc1352a26c3f89e74cb1e8f160de23ab46e048817fca3a1e83476',
};
const ANCHOR_MODULES = [
  { path: `${ROOT_POSIX}/tests/test-allowlist-check.ts`, sha: '81b7086133ff5c48cb405e1c573d4ba6b7f56044bfe43dd861a1c8b73e5bd430' },
  { path: `${ROOT_POSIX}/tests/allowlist-run-reporter.ts`, sha: '1e7a6b428d9cefbe2c9b9eb051bc048f5b619a25256633a237167e521d981449' },
  { path: `${ROOT_POSIX}/tests/network-lockdown.setup.ts`, sha: '4bc6ed183fa0c90dbaa66fc6e42c608a1499e33922ec3571c8e6fe6259721650' },
];
const NETWORK_LOCKDOWN_SETUP = 'tests/network-lockdown.setup.ts';
const VITEST_ENTRY = `${ROOT_POSIX}/node_modules/vitest/vitest.mjs`;
const FORBIDDEN_AUTOLOAD = ['vitest.workspace', 'vitest.projects'].flatMap((n) =>
  ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json'].map((ext) => `${ROOT_POSIX}/${n}${ext}`),
);

function preflightReject(errors: readonly string[]): never {
  throw new Error(
    `ORACLY EMULATOR PREFLIGHT REJECTED - the test runner was NOT started (no plugin, globalSetup or test module loaded).\n` +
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

// 1) Mechanism modules: hash BEFORE their code is evaluated.
const moduleErrors: string[] = [];
for (const m of ANCHOR_MODULES) {
  const actual = sha256File(m.path);
  if (actual !== m.sha) moduleErrors.push(`mechanism module SHA anchor mismatch: ${m.path} expected ${m.sha} actual ${actual ?? '<unreadable>'}`);
}
if (moduleErrors.length) preflightReject(moduleErrors);

const check = await import('./tests/test-allowlist-check.js');
const { AllowlistRunReporter } = await import('./tests/allowlist-run-reporter.js');

// 2) argv: emulator mode only.
const argvResult = check.parseVitestArgv(process.argv, VITEST_ENTRY, (p: string) => realpathSync.native(p), {
  kind: 'emulator',
  configArg: EMULATOR_CONFIG_ARG,
});
if (!argvResult.ok) preflightReject(argvResult.errors);

// 3) Default-off switch + loopback / demo- target + no credentials.
const envErrors = check.checkEmulatorEnvironment(EMULATOR_RUNS_ENABLED, process.env, process.execArgv);
if (envErrors.length) preflightReject(envErrors);

// 4) Anchors, emulator list membership, manifest integrity, transitive import graph.
function declaredPackages(): Set<string> {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  return new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
}
const preflight = check.runPreflight({
  testDir: 'emulator',
  root: ROOT_POSIX,
  files: argvResult.files,
  allowlistPath: ANCHOR_ALLOWLIST.path,
  allowlistSha: ANCHOR_ALLOWLIST.sha,
  manifestPath: ANCHOR_MANIFEST.path,
  manifestSha: ANCHOR_MANIFEST.sha,
  modules: ANCHOR_MODULES,
  forbiddenFiles: FORBIDDEN_AUTOLOAD,
  allowedPackages: declaredPackages(),
  stringScanTrusted: [],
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
console.log(`ORACLY_EMULATOR_PREFLIGHT OK files=${EXPECTED_FILES.length} pinned=${PINNED.length} graphPinned=${preflight.graphPinned}`);

const config: ViteUserConfig = {
  root: ROOT,
  envDir: false,
  test: {
    root: ROOT,
    dir: ROOT,
    environment: 'node',
    include: [...argvResult.files],
    exclude: ['**/node_modules/**', '**/.git/**', '**/backend_candidate_*/**'],
    globalSetup: [],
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
