/**
 * G10E-ENV — process-level fail-closed. The real entry point (`src/index.ts`,
 * the `dev` script's file, run through the tsx loader in ONE node process) is
 * started in an isolated child process:
 *  - explicit, minimal environment (process.env is NOT copied);
 *  - its own temporary folder: cwd (so `loadEnvFile` finds no `.env`), HOME,
 *    USERPROFILE, APPDATA, LOCALAPPDATA, CLOUDSDK_CONFIG, XDG_CONFIG_HOME,
 *    TEMP and TMP all point inside it; no GOOGLE_APPLICATION_CREDENTIALS;
 *    METADATA_SERVER_DETECTION=none (gcp-metadata never probes);
 *  - a test-only network guard preload (`support/startup-net-guard.mjs`):
 *    Node-level only, not OS-level isolation. Its `NETGUARD_ACTIVE` marker is
 *    required, and any `NETGUARD_BLOCKED` marker fails the test.
 * Cases:
 *  - Cloud Run (K_SERVICE set) with an unlocked / empty / unknown / missing
 *    environment: non-zero exit, exactly the expected `app_env:` code, no
 *    unrelated boot error, no listener, no value echoed.
 *  - Positive control: local development in the WP1 emulator shape listens
 *    (WP2 gate accepted; marker written once).
 *  - WP2 Firestore startup gate refusals (locked unknown service T6/T7,
 *    S1–S4): exactly one `firestore_target:` code, no listener. The former
 *    locked consent refusal is no longer reachable through index.ts.
 *  - Guard self-test: an outbound connect / fetch / lookup to a documentation
 *    address is caught and never leaves the process.
 * Each test removes only its own temporary folder after the child exited.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const BACKEND = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ENTRY = join(BACKEND, 'src', 'index.ts');
const TSX_LOADER = pathToFileURL(join(BACKEND, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
const NET_GUARD = pathToFileURL(join(BACKEND, 'tests', 'support', 'startup-net-guard.mjs')).href;
const TSCONFIG = join(BACKEND, 'tsconfig.json');
const TMP_PREFIX = 'g10e-startup-';
const RUN_TIMEOUT_MS = 20_000;
const TEST_TIMEOUT_MS = 60_000;
const SECRET = 'qa-secret-xyz';
const UNRELATED_BOOT_ERRORS = [
  'ERR_MODULE_NOT_FOUND', 'Cannot find module', 'SyntaxError', 'TypeError', 'ReferenceError', 'ERR_REQUIRE_ESM', 'EADDRINUSE',
];

/** OS variables node needs to run on this machine. Never user, cloud or secret variables. */
function osEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir']) {
    const value = process.env[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * D-58 ownership record: exactly the strings `mkdtempSync` returned in this
 * file. Only a path recorded here may ever be removed.
 */
const OWNED_SANDBOXES = new Set<string>();

/** The test's own folder and the identity folders inside it. */
function sandbox(): { root: string; env: Record<string, string> } {
  const root = mkdtempSync(join(tmpdir(), TMP_PREFIX));
  OWNED_SANDBOXES.add(root);
  const dirs = {
    HOME: join(root, 'home'),
    USERPROFILE: join(root, 'home'),
    APPDATA: join(root, 'appdata'),
    LOCALAPPDATA: join(root, 'localappdata'),
    CLOUDSDK_CONFIG: join(root, 'gcloud'),
    XDG_CONFIG_HOME: join(root, 'xdg'),
    TEMP: join(root, 'tmp'),
    TMP: join(root, 'tmp'),
  };
  for (const dir of new Set(Object.values(dirs))) mkdirSync(dir, { recursive: true });
  return { root, env: dirs };
}

/**
 * Removes ONLY the folder this test created, after checking it is that folder.
 * Every check runs before `rmSync`; any failure throws, so nothing is removed.
 */
function removeSandbox(root: string, created: string): void {
  const base = resolve(tmpdir());
  const full = resolve(root);
  // D-58: exactly this test's mkdtempSync return value, recorded at creation.
  expect(root).toBe(created);
  expect(OWNED_SANDBOXES.has(root)).toBe(true);
  // D-58: a real directory, never a symlink or junction.
  const stat = lstatSync(full);
  expect(stat.isSymbolicLink()).toBe(false);
  expect(stat.isDirectory()).toBe(true);
  expect(dirname(full)).toBe(base);
  expect(full.startsWith(base + sep)).toBe(true);
  expect(basename(full).startsWith(TMP_PREFIX)).toBe(true);
  rmSync(full, { recursive: true, force: true });
  OWNED_SANDBOXES.delete(root);
  expect(existsSync(full)).toBe(false);
}

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });
}

function portAccepts(port: number): Promise<boolean> {
  return new Promise((resolveOpen) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.setTimeout(500);
    socket.once('connect', () => { socket.destroy(); resolveOpen(true); });
    socket.once('timeout', () => { socket.destroy(); resolveOpen(false); });
    socket.once('error', () => { socket.destroy(); resolveOpen(false); });
  });
}

type Run = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; accepted: boolean; timedOut: boolean };

function waitExit(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolveExit) => child.once('exit', (code, signal) => resolveExit({ code, signal })));
}

function childEnv(box: { env: Record<string, string> }, extra: Record<string, string>): Record<string, string> {
  return {
    ...osEnv(),
    ...box.env,
    METADATA_SERVER_DETECTION: 'none',
    ORACLY_SKIP_DOTENV: '1',
    TSX_TSCONFIG_PATH: TSCONFIG,
    HOST: '127.0.0.1',
    ...extra,
  };
}

/**
 * Starts the entry point in the sandbox. `until`: 'exit' waits for the process
 * to end on its own (polling the port meanwhile); 'listen' waits until the
 * port accepts. The child is always killed and its exit awaited; then the
 * sandbox is removed.
 */
async function start(env: Record<string, string>, port: number, until: 'exit' | 'listen'): Promise<Run> {
  const box = sandbox();
  const created = box.root;
  let child: ChildProcess | null = null;
  try {
    child = spawn(process.execPath, ['--import', NET_GUARD, '--import', TSX_LOADER, ENTRY], {
      cwd: box.root,
      env: childEnv(box, { PORT: String(port), ...env }),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    const exited = waitExit(child);
    let done = false;
    void exited.then(() => { done = true; });
    let accepted = false;
    let timedOut = false;
    const deadline = Date.now() + RUN_TIMEOUT_MS;
    try {
      while (!done) {
        if (Date.now() > deadline) { timedOut = true; break; }
        if (await portAccepts(port)) {
          accepted = true;
          if (until === 'listen') break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
    const { code, signal } = await exited;
    return { code, signal, stdout, stderr, accepted, timedOut };
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill();
      await waitExit(child);
    }
    expect(child === null || child.exitCode !== null || child.signalCode !== null).toBe(true);
    removeSandbox(box.root, created);
  }
}

function appEnvCodes(text: string): string[] {
  return [...new Set([...text.matchAll(/app_env:cloud_run_[a-z_]+/g)].map((m) => m[0]))];
}

/** WP2 (d160 4.B.2): unique `firestore_target:<code>` matches, sorted. */
function firestoreTargetCodes(text: string): string[] {
  return [...new Set([...text.matchAll(/firestore_target:[a-z_]+/g)].map((m) => m[0]))].sort();
}

/** WP2 K-10 positive runtime marker (written by index.ts after the gate accepts). */
const GATE_ACCEPTED_EVENT = 'firestore_target_gate_accepted';

function expectGuardClean(run: Run): void {
  expect(run.stderr).toContain('NETGUARD_ACTIVE');
  expect(run.stderr).not.toContain('NETGUARD_BLOCKED');
}

describe('G10E-ENV startup fail-closed (real entry point, child process)', () => {
  const refusals: Array<{ label: string; env: Record<string, string>; code: string }> = [
    { label: 'APP_ENV development', env: { APP_ENV: 'development' }, code: 'app_env:cloud_run_unlocked' },
    { label: 'APP_ENV empty', env: { APP_ENV: '' }, code: 'app_env:cloud_run_app_env_empty' },
    { label: 'APP_ENV unknown (secret-looking)', env: { APP_ENV: SECRET }, code: 'app_env:cloud_run_app_env_unrecognized' },
    { label: 'APP_ENV and NODE_ENV absent', env: {}, code: 'app_env:cloud_run_env_missing' },
  ];

  for (const r of refusals) {
    it(`Cloud Run with ${r.label}: non-zero exit, ${r.code} on stderr, never listens, no value echoed`, async () => {
      const port = await freePort();
      const run = await start({ K_SERVICE: 'oracly-api-test', ...r.env }, port, 'exit');
      expect(run.timedOut).toBe(false);
      expect(run.code).not.toBe(0);
      expect(run.code).not.toBeNull();
      expect(appEnvCodes(run.stderr)).toEqual([r.code]);
      for (const unrelated of UNRELATED_BOOT_ERRORS) expect(run.stderr).not.toContain(unrelated);
      expect(run.accepted).toBe(false);
      expect(await portAccepts(port)).toBe(false);
      expect(run.stdout).not.toContain('oracly-ai-proxy listening');
      expect(run.stdout + run.stderr).not.toContain(SECRET);
      // WP2: G10E refuses inside loadConfig, before the Firestore gate.
      expect(firestoreTargetCodes(run.stdout + run.stderr)).toEqual([]);
      expect(run.stdout + run.stderr).not.toContain(GATE_ACCEPTED_EVENT);
      expectGuardClean(run);
    }, TEST_TIMEOUT_MS);
  }

  // WP2 (d160 4.B.2 T5): local positive control uses the WP1 emulator shape
  // (loopback host on an unused port, demo-oracly, explicit database). No
  // emulator is started; the claim is only "the gate accepted the shape and the
  // entry point listened" — NOT "no connection to the emulator at startup".
  it('positive control: no K_SERVICE, APP_ENV development: the same entry point listens (WP1 emulator shape)', async () => {
    const port = await freePort();
    const emulatorPort = await freePort();
    const run = await start({
      APP_ENV: 'development',
      FIRESTORE_EMULATOR_HOST: `127.0.0.1:${emulatorPort}`,
      FIREBASE_PROJECT_ID: 'demo-oracly',
      FIRESTORE_DATABASE_ID: '(default)',
    }, port, 'listen');
    expect(run.timedOut).toBe(false);
    expect(run.accepted).toBe(true);
    expect(appEnvCodes(run.stderr)).toEqual([]);
    expect(run.stderr).not.toContain('app_env:');
    expect(run.stdout).not.toContain('app_env:');
    expect(run.stdout + run.stderr).not.toContain('firestore_target:');
    expect((run.stdout + run.stderr).split(GATE_ACCEPTED_EVENT).length - 1).toBe(1);
    expectGuardClean(run);
  }, TEST_TIMEOUT_MS);

  // WP2 (d160 4.B.2 T6–T7) — formerly the G10F-CONSENT-HARDENING process-level
  // refusal (`ai_consent_store_unavailable`). With the Firestore startup gate
  // in index.ts, the unknown service `oracly-api-test` is refused by the gate
  // (`firestore_target:service_unknown`) BEFORE any store or buildServer: the
  // consent gate is NOT exercised in this test any more. The process-level
  // consent evidence (T-B73 / T-B78) is structurally unreachable through
  // index.ts after WP2 — recorded as a PO risk decision, not accepted here.
  // Compensation: M7 (firestore-target-startup-wiring.test.ts) and the
  // in-process control in consent-hardening-startup.test.ts.
  for (const appEnv of ['production', 'staging'] as const) {
    it(`locked refusal: K_SERVICE + APP_ENV ${appEnv} + hs256 → Firestore startup gate refusal (firestore_target:service_unknown); the consent gate is NOT exercised in this test`, async () => {
      const port = await freePort();
      const run = await start({
        K_SERVICE: 'oracly-api-test',
        APP_ENV: appEnv,
        NODE_ENV: 'production',
        AI_JWT_SECRET: 'g10e-startup-test-secret',
        AI_JWT_ISSUER: 'https://issuer.example',
        AI_JWT_AUDIENCE: 'g10e-aud',
      }, port, 'exit');
      expect(run.timedOut).toBe(false);
      // Refused: the process ended on its own with a non-zero code.
      expect(run.signal).toBeNull();
      expect(run.code).not.toBeNull();
      expect(run.code).not.toBe(0);
      // The Firestore startup gate is the reason (exactly one code); no consent
      // code at all — the consent gate is never reached (visible, not silent).
      expect(firestoreTargetCodes(run.stdout + run.stderr)).toEqual(['firestore_target:service_unknown']);
      expect(run.stdout + run.stderr).not.toContain('ai_consent');
      expect(run.stdout + run.stderr).not.toContain('ai_consent_worker_gate_missing');
      expect(run.stdout + run.stderr).not.toContain(GATE_ACCEPTED_EVENT);
      for (const unrelated of UNRELATED_BOOT_ERRORS) expect(run.stderr).not.toContain(unrelated);
      // Never listened.
      expect(run.accepted).toBe(false);
      expect(await portAccepts(port)).toBe(false);
      expect(run.stdout).not.toContain('oracly-ai-proxy listening');
      // G10E guarantees kept: K_SERVICE + locked APP_ENV is classified locked (no app_env: problem).
      expect(appEnvCodes(run.stderr)).toEqual([]);
      expect(appEnvCodes(run.stdout)).toEqual([]);
      expect(run.stderr).not.toContain('app_env:');
      expect(run.stdout).not.toContain('app_env:');
      // No secret reflection.
      expect(run.stderr).not.toContain('g10e-startup-test-secret');
      expect(run.stdout).not.toContain('g10e-startup-test-secret');
      // No provider / outbound call: the network guard is active and clean.
      expectGuardClean(run);
    }, TEST_TIMEOUT_MS);
  }

  // WP2 (d161 §4.4 S1–S4) — process-level Firestore gate refusals at the real
  // entry point, before any SDK client and any listener. No live project id
  // in any fixture (D161-BE-9). The process test cannot observe "no SDK
  // constructor"; that is shown in-process by M3b.
  const gateRefusals: Array<{ id: string; env: Record<string, string>; code: string; sentinels: string[] }> = [
    {
      id: 'S1',
      env: {
        K_SERVICE: 'oracly-api', APP_ENV: 'production', NODE_ENV: 'production', FIRESTORE_EMULATOR_HOST: '127.0.0.9:65000',
        AI_JWT_SECRET: 'd161-s-sentinel-secret', AI_JWT_ISSUER: 'https://issuer.example', AI_JWT_AUDIENCE: 'd161-aud',
      },
      code: 'firestore_target:cloud_run_emulator_host_present',
      sentinels: ['d161-s-sentinel-secret', '127.0.0.9:65000'],
    },
    {
      id: 'S2',
      env: {
        APP_ENV: 'development', FIRESTORE_EMULATOR_HOST: '127.0.0.1:9', FIREBASE_PROJECT_ID: 'demo-oracly', FIRESTORE_DATABASE_ID: '(default)',
        GOOGLE_CLOUD_UNIVERSE_DOMAIN: 'sentinel-universe.invalid',
      },
      code: 'firestore_target:universe_domain_present',
      sentinels: ['sentinel-universe.invalid', '127.0.0.1:9'],
    },
    {
      id: 'S3',
      env: { APP_ENV: 'development' },
      code: 'firestore_target:live_target_forbidden_in_context',
      sentinels: [],
    },
    {
      id: 'S4',
      env: {
        CLOUD_RUN_JOB: 'oracly-job-test', APP_ENV: 'production', NODE_ENV: 'production',
        AI_JWT_SECRET: 'd161-s-sentinel-secret', AI_JWT_ISSUER: 'https://issuer.example', AI_JWT_AUDIENCE: 'd161-aud',
      },
      code: 'firestore_target:cloud_run_job_unsupported',
      sentinels: ['d161-s-sentinel-secret', 'oracly-job-test'],
    },
  ];
  for (const g of gateRefusals) {
    it(`${g.id} Firestore startup gate: ${g.code}, non-zero exit, never listens, no value echoed, no network`, async () => {
      const port = await freePort();
      const run = await start(g.env, port, 'exit');
      expect(run.timedOut).toBe(false);
      expect(run.signal).toBeNull();
      expect(run.code).not.toBeNull();
      expect(run.code).not.toBe(0);
      expect(firestoreTargetCodes(run.stdout + run.stderr)).toEqual([g.code]);
      expect(appEnvCodes(run.stdout + run.stderr)).toEqual([]);
      expect(run.stdout + run.stderr).not.toContain('ai_consent');
      for (const unrelated of UNRELATED_BOOT_ERRORS) expect(run.stderr).not.toContain(unrelated);
      expect(run.accepted).toBe(false);
      expect(await portAccepts(port)).toBe(false);
      expect(run.stdout).not.toContain('listening');
      expect(run.stdout + run.stderr).not.toContain(GATE_ACCEPTED_EVENT);
      for (const sentinel of g.sentinels) expect(run.stdout + run.stderr).not.toContain(sentinel);
      expectGuardClean(run);
    }, TEST_TIMEOUT_MS);
  }
});

describe('G10E-ENV network guard self-test (no real network)', () => {
  it('catches connect, fetch and lookup to a documentation address (203.0.113.1) and lets nothing out', async () => {
    const box = sandbox();
    const created = box.root;
    let child: ChildProcess | null = null;
    try {
      const script = [
        "const net = require('node:net');",
        "const dns = require('node:dns');",
        "const results = [];",
        "const s = net.connect(9, '203.0.113.1');",
        "s.on('connect', () => results.push('CONNECTED'));",
        "s.on('error', (e) => results.push('NET_ERROR ' + e.code));",
        "dns.lookup('example.invalid', (e) => results.push('DNS_ERROR ' + (e && e.code)));",
        // Port 8080: the fetch spec refuses port 9 itself ("bad port") before any connect.
        "fetch('http://203.0.113.1:8080/').then(() => results.push('FETCHED'), () => results.push('FETCH_ERROR'));",
        "setTimeout(() => { console.log(JSON.stringify(results)); process.exit(0); }, 1500);",
      ].join('\n');
      child = spawn(process.execPath, ['--import', NET_GUARD, '-e', script], {
        cwd: box.root,
        env: childEnv(box, {}),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
      child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
      const timer = setTimeout(() => child?.kill(), RUN_TIMEOUT_MS);
      const { code } = await waitExit(child);
      clearTimeout(timer);
      expect(code).toBe(0);
      expect(stderr).toContain('NETGUARD_ACTIVE');
      expect(stderr).toContain('NETGUARD_BLOCKED net 203.0.113.1');
      expect(stderr).toContain('NETGUARD_BLOCKED dns example.invalid');
      const results = JSON.parse(stdout.trim().split('\n').pop() ?? '[]') as string[];
      expect(results).toContain('NET_ERROR ENETGUARD');
      expect(results).toContain('DNS_ERROR ENETGUARD');
      expect(results).toContain('FETCH_ERROR');
      expect(results).not.toContain('CONNECTED');
      expect(results).not.toContain('FETCHED');
      // fetch (undici) goes through net.Socket#connect: at least two net blocks (direct + fetch).
      expect((stderr.match(/NETGUARD_BLOCKED net 203\.0\.113\.1/g) ?? []).length).toBeGreaterThanOrEqual(2);
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill();
        await waitExit(child);
      }
      removeSandbox(box.root, created);
    }
  }, TEST_TIMEOUT_MS);
});
