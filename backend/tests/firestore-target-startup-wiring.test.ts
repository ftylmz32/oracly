/**
 * W-09 / WP2 — M3b: the Firestore startup gate wired to the real startup
 * chain (mirror of index.ts), with every SDK replaced by a zero-parameter
 * factory mock, plus negative controls proving the network / fs / process
 * spies are active (FROZEN catalog d163 E2.4 / d164 F1.4: 44 tests).
 *
 * Order in this file: N group (23) → M01…M10, M7a–d, M7c, M7c-pre → G03N.
 * Layers: K1 factory mocks (7 specifiers) · K2 markers + isMockFunction +
 * constructor counts · K3 environment redirection in vi.hoisted · K4 blocking
 * spies with negative controls · K5 CJS cache trace · M10 source rules.
 * D-196 (WP3): one shared Firestore client per process from the central
 * factory → the accepted-path Firestore constructor count is 1 (the d161
 * catalog value 5 predates WP3; failure paths still try once per site).
 * Test-level isolation is NOT OS isolation (C-NET / C-CRED stay required for
 * an evidence run). Not production evidence.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import dns from 'node:dns';
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import dgram from 'node:dgram';
import childProcess from 'node:child_process';
import workerThreads from 'node:worker_threads';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import { inspect } from 'node:util';
import { fileURLToPath } from 'node:url';
import type { AppConfig } from '../src/config.js';

const ctl = vi.hoisted(() => {
  const t = process.env.TEMP ?? process.env.TMP;
  if (typeof t !== 'string' || t.trim() === '') throw new Error('HOISTED:TEMP_MISSING');
  const u = globalThis.crypto?.randomUUID?.();
  if (typeof u !== 'string') throw new Error('HOISTED:CRYPTO_MISSING');
  const root = t.replace(/[\\/]+$/, '') + '\\d162-nonexistent-' + u;
  const redirect = ['APPDATA', 'LOCALAPPDATA', 'HOME', 'USERPROFILE', 'CLOUDSDK_CONFIG', 'XDG_CONFIG_HOME'];
  const remove = [
    'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT', 'CLOUDSDK_CORE_PROJECT',
    'GCE_METADATA_HOST', 'GCE_METADATA_IP', 'FIRESTORE_EMULATOR_HOST', 'STORAGE_EMULATOR_HOST',
    'GOOGLE_CLOUD_UNIVERSE_DOMAIN', 'K_SERVICE', 'CLOUD_RUN_JOB', 'HTTP_PROXY', 'HTTPS_PROXY',
    'http_proxy', 'https_proxy', 'NODE_OPTIONS', 'NODE_PATH', 'ALL_PROXY', 'NO_PROXY', 'all_proxy', 'no_proxy',
  ];
  const envBackup: Record<string, string | undefined> = {};
  for (const key of redirect) { envBackup[key] = process.env[key]; process.env[key] = root + '\\' + key; }
  for (const key of remove) { envBackup[key] = process.env[key]; delete process.env[key]; }
  envBackup.METADATA_SERVER_DETECTION = process.env.METADATA_SERVER_DETECTION;
  process.env.METADATA_SERVER_DETECTION = 'none';
  const envAfterHoist = JSON.stringify(Object.entries(process.env).sort());
  return {
    root, redirect, remove, envBackup, envAfterHoist,
    mode: 'ok' as 'ok' | 'firestore_ctor_throw' | 'consent_collection_throw' | 'stop_before_build',
    counts: { firestore: 0, storage: 0, googleAuth: 0, oauth2: 0, jwks: 0, jwtVerify: 0, appleClient: 0, appleVerifier: 0, io: 0 },
    firestoreArgs: [] as unknown[],
    firestoreSites: [] as string[],
    storageArgs: [] as unknown[],
    googleAuthArgs: [] as unknown[],
    collections: [] as string[],
    callOrder: [] as string[],
    blocked: {} as Record<string, number>,
    passThrough: {} as Record<string, number>,
    spies: {} as Record<string, unknown>,
    originals: {} as Record<string, unknown>,
    nPassed: new Set<string>(),
    nPending: new Set<string>(),
    nFailures: [] as string[],
    tempOverrides: new Set<string>(),
    openSockets: new Set<{ destroy(): void }>(),
    precheckPassed: false,
    fetchStub: null as unknown,
    g03nInjected: null as unknown,
    cap: {
      readingWiring: null as unknown,
      processorService: null as unknown,
      aiConsentRecords: null as unknown,
      consentProcessorArg: null as unknown,
      bsOptions: null as unknown,
      app: null as unknown,
      order: [] as string[],
    },
  };
});

vi.mock('@google-cloud/firestore', () => {
  const ioFn = () => vi.fn(() => { ctl.counts.io += 1; return Promise.reject(new Error('d162-mock-io')); });
  const docStub = () => ({ id: 'd162', get: ioFn(), set: ioFn(), update: ioFn(), delete: ioFn(), create: ioFn(), onSnapshot: ioFn() });
  const queryStub = (): Record<string, unknown> => {
    const q: Record<string, unknown> = { get: ioFn(), doc: () => docStub(), listDocuments: ioFn() };
    q.where = () => q; q.orderBy = () => q; q.limit = () => q; q.startAfter = () => q;
    return q;
  };
  const Firestore = vi.fn(function FirestoreMock(this: Record<string, unknown>, settings?: unknown) {
    ctl.counts.firestore += 1;
    ctl.firestoreArgs.push(settings);
    const frame = (new Error().stack ?? '').split('\n').find((line) => /[\\/]src[\\/]/.test(line)) ?? '';
    const site = /[\\/]src[\\/]([^:()]+\.ts)/.exec(frame);
    ctl.firestoreSites.push(site ? site[1].replace(/\\/g, '/') : 'unknown');
    ctl.callOrder.push('firestore');
    if (ctl.mode === 'firestore_ctor_throw') throw new Error('d162-mock-ctor');
    this.collection = vi.fn((name: string) => {
      ctl.collections.push(name);
      if (ctl.mode === 'consent_collection_throw' && name === 'aiConsentRecords') throw new Error('d162-mock-collection');
      return queryStub();
    });
    this.doc = () => docStub();
    this.runTransaction = ioFn();
    this.getAll = ioFn();
    this.listCollections = ioFn();
    this.batch = () => ({ set: () => undefined, update: () => undefined, delete: () => undefined, commit: ioFn() });
  });
  Object.assign(Firestore, { __d162Mock: '@google-cloud/firestore' });
  class Timestamp {
    static now() { return new Timestamp(); }
    static fromMillis() { return new Timestamp(); }
    static fromDate() { return new Timestamp(); }
    toMillis() { return 0; }
    toDate() { return new Date(0); }
  }
  const FieldValue = { serverTimestamp: () => ({}), increment: () => ({}), arrayUnion: () => ({}), arrayRemove: () => ({}), delete: () => ({}) };
  class FieldPath { static documentId() { return new FieldPath(); } }
  return { Firestore, Timestamp, FieldValue, FieldPath, __d162FactoryMock: true };
});

vi.mock('@google-cloud/storage', () => {
  const Storage = vi.fn(function StorageMock(this: Record<string, unknown>, settings?: unknown) {
    ctl.counts.storage += 1;
    ctl.storageArgs.push(settings);
    this.bucket = () => ({ file: () => ({ save: vi.fn(() => { ctl.counts.io += 1; return Promise.reject(new Error('d162-mock-io')); }), download: vi.fn(() => { ctl.counts.io += 1; return Promise.reject(new Error('d162-mock-io')); }), delete: vi.fn(() => { ctl.counts.io += 1; return Promise.reject(new Error('d162-mock-io')); }), exists: vi.fn(() => { ctl.counts.io += 1; return Promise.reject(new Error('d162-mock-io')); }) }) });
  });
  Object.assign(Storage, { __d162Mock: '@google-cloud/storage' });
  return { Storage, __d162FactoryMock: true };
});

vi.mock('google-auth-library', () => {
  const GoogleAuth = vi.fn(function GoogleAuthMock(this: Record<string, unknown>, options?: unknown) {
    ctl.counts.googleAuth += 1;
    ctl.googleAuthArgs.push(options);
    const io = () => { ctl.counts.io += 1; return Promise.reject(new Error('d162-mock-io')); };
    this.getClient = vi.fn(io); this.getAccessToken = vi.fn(io); this.getProjectId = vi.fn(io); this.request = vi.fn(io);
  });
  Object.assign(GoogleAuth, { __d162Mock: 'google-auth-library' });
  const OAuth2Client = vi.fn(function OAuth2ClientMock(this: Record<string, unknown>) {
    ctl.counts.oauth2 += 1;
    this.verifyIdToken = vi.fn(() => { ctl.counts.io += 1; return Promise.reject(new Error('d162-mock-io')); });
  });
  Object.assign(OAuth2Client, { __d162Mock: 'google-auth-library' });
  return { GoogleAuth, OAuth2Client, __d162FactoryMock: true };
});

vi.mock('jose', () => {
  const createRemoteJWKSet = vi.fn(() => {
    ctl.counts.jwks += 1;
    return vi.fn(() => { ctl.counts.io += 1; return Promise.reject(new Error('d162-mock-io')); });
  });
  Object.assign(createRemoteJWKSet, { __d162Mock: 'jose' });
  const jwtVerify = vi.fn(() => { ctl.counts.jwtVerify += 1; return Promise.reject(new Error('d162-mock-io')); });
  Object.assign(jwtVerify, { __d162Mock: 'jose' });
  return { createRemoteJWKSet, jwtVerify, __d162FactoryMock: true };
});

vi.mock('@apple/app-store-server-library', () => {
  const AppStoreServerAPIClient = vi.fn(function AppleClientMock() { ctl.counts.appleClient += 1; });
  Object.assign(AppStoreServerAPIClient, { __d162Mock: '@apple/app-store-server-library' });
  const SignedDataVerifier = vi.fn(function AppleVerifierMock() { ctl.counts.appleVerifier += 1; });
  Object.assign(SignedDataVerifier, { __d162Mock: '@apple/app-store-server-library' });
  class ReceiptUtility { extractTransactionIdFromAppReceipt() { return null; } }
  class VerificationException extends Error {}
  const Environment = { PRODUCTION: 'Production', SANDBOX: 'Sandbox', XCODE: 'Xcode', LOCAL_TESTING: 'LocalTesting' };
  const Status = { ACTIVE: 1, EXPIRED: 2, BILLING_RETRY: 3, BILLING_GRACE_PERIOD: 4, REVOKED: 5 };
  const VerificationStatus = { OK: 0, VERIFICATION_FAILURE: 1, INVALID_APP_IDENTIFIER: 2, INVALID_CERTIFICATE: 3, INVALID_CHAIN_LENGTH: 4, INVALID_CHAIN: 5, INVALID_ENVIRONMENT: 6 };
  const Type = { AUTO_RENEWABLE_SUBSCRIPTION: 'Auto-Renewable Subscription', NON_CONSUMABLE: 'Non-Consumable', CONSUMABLE: 'Consumable', NON_RENEWING_SUBSCRIPTION: 'Non-Renewing Subscription' };
  const OrderLookupStatus = { VALID: 0, INVALID: 1 };
  return { AppStoreServerAPIClient, SignedDataVerifier, ReceiptUtility, VerificationException, Environment, Status, VerificationStatus, Type, OrderLookupStatus, __d162FactoryMock: true };
});

vi.mock('gaxios', () => {
  const request = vi.fn(() => { ctl.counts.io += 1; return Promise.reject(new Error('d162-mock-io')); });
  class Gaxios { request() { ctl.counts.io += 1; return Promise.reject(new Error('d162-mock-io')); } }
  class GaxiosError extends Error {}
  return { request, Gaxios, GaxiosError, __d162FactoryMock: true };
});

vi.mock('gcp-metadata', () => {
  const reject = () => { ctl.counts.io += 1; return Promise.reject(new Error('d162-mock-io')); };
  return { instance: vi.fn(reject), project: vi.fn(reject), isAvailable: vi.fn(reject), universe: vi.fn(reject), __d162FactoryMock: true };
});

// ---------------------------------------------------------------------------
// K4 spies
// ---------------------------------------------------------------------------
type GuardError = Error & { code: string; d162Guard: string };
function guardError(kind: string): GuardError {
  return Object.assign(new Error('D162_GUARD_BLOCKED:' + kind), { code: 'ED162GUARD', d162Guard: kind });
}
function loopback(host: unknown): boolean {
  if (typeof host !== 'string') return false;
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || h.startsWith('127.') || h.startsWith('::ffff:127.');
}
const FS_IDENTITY = /application_default_credentials\.json|[\\/]gcloud([\\/]|$)|credentials\.db|access_tokens\.db|legacy_credentials|\.config[\\/]gcloud|d162-nonexistent-|key\.properties|\.jks$|\.p12$|\.pem$|\.key$|GIZLI_REVIEW_ACCESS|billing-service-account/i;
function fsBlocked(path: unknown): boolean {
  const text = typeof path === 'string' ? path : path instanceof URL ? path.href : Buffer.isBuffer(path) ? path.toString('utf8') : '';
  return FS_IDENTITY.test(text);
}
function hit(map: Record<string, number>, kind: string) { map[kind] = (map[kind] ?? 0) + 1; }
function blockedOf(kind: string) { return ctl.blocked[kind] ?? 0; }
function passOf(kind: string) { return ctl.passThrough[kind] ?? 0; }
function lastCallback(args: unknown[]): ((...a: unknown[]) => void) | null {
  const last = args[args.length - 1];
  return typeof last === 'function' ? (last as (...a: unknown[]) => void) : null;
}
function netHost(args: unknown[]): { ipc: boolean; host: unknown } {
  const first = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
  if (first && typeof first === 'object') {
    const o = first as { path?: unknown; host?: unknown };
    if (typeof o.path === 'string') return { ipc: true, host: null };
    return { ipc: false, host: o.host ?? 'localhost' };
  }
  if (typeof first === 'string' && !/^\d+$/.test(first)) return { ipc: true, host: null };
  return { ipc: false, host: typeof args[1] === 'string' ? args[1] : 'localhost' };
}
function urlHost(value: unknown): unknown {
  if (typeof value === 'string' || value instanceof URL) {
    try { return new URL(String(value)).hostname; } catch { return null; }
  }
  if (value && typeof value === 'object') {
    const o = value as { hostname?: unknown; host?: unknown };
    return o.hostname ?? o.host ?? 'localhost';
  }
  return null;
}

type Patch = { kind: string; owner: Record<string, unknown>; key: string; make: (original: (...a: unknown[]) => unknown) => unknown };
function syncGuard(kind: string, allowed: (args: unknown[]) => boolean) {
  return (original: (...a: unknown[]) => unknown) => function (this: unknown, ...args: unknown[]) {
    if (allowed(args)) { hit(ctl.passThrough, kind); return original.apply(this, args); }
    hit(ctl.blocked, kind);
    throw guardError(kind);
  };
}
function callbackGuard(kind: string, allowed: (args: unknown[]) => boolean) {
  return (original: (...a: unknown[]) => unknown) => function (this: unknown, ...args: unknown[]) {
    if (allowed(args)) { hit(ctl.passThrough, kind); return original.apply(this, args); }
    hit(ctl.blocked, kind);
    const cb = lastCallback(args);
    if (!cb) throw guardError(kind);
    process.nextTick(cb, guardError(kind));
    return undefined;
  };
}
function promiseGuard(kind: string, allowed: (args: unknown[]) => boolean) {
  return (original: (...a: unknown[]) => unknown) => function (this: unknown, ...args: unknown[]) {
    if (allowed(args)) { hit(ctl.passThrough, kind); return original.apply(this, args); }
    hit(ctl.blocked, kind);
    return Promise.reject(guardError(kind));
  };
}
const never = () => false;
const fsAllowed = (args: unknown[]) => !fsBlocked(args[0]);
const netAllowed = (args: unknown[]) => { const t = netHost(args); return t.ipc || loopback(t.host); };
const urlAllowed = (args: unknown[]) => loopback(urlHost(args[0]));
const dnsAllowed = (args: unknown[]) => loopback(args[0]);
const DNS_RESOLVE = ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveSrv', 'resolveTxt', 'resolveCname', 'resolveMx', 'resolveNs'];
const SPY_KEYS: string[] = [];

function patches(): Patch[] {
  const list: Patch[] = [];
  const add = (kind: string, owner: object, key: string, make: Patch['make']) => list.push({ kind, owner: owner as Record<string, unknown>, key, make });
  add('net', net, 'connect', syncGuard('net', netAllowed));
  add('net', net, 'createConnection', syncGuard('net', netAllowed));
  add('net-socket', net.Socket.prototype, 'connect', (original) => function (this: { destroy(e?: Error): void }, ...args: unknown[]) {
    if (netAllowed(args)) { hit(ctl.passThrough, 'net-socket'); return original.apply(this, args); }
    hit(ctl.blocked, 'net-socket');
    process.nextTick(() => this.destroy(guardError('net-socket')));
    return this;
  });
  add('tls', tls, 'connect', syncGuard('tls', (args) => netAllowed(args)));
  add('http', http, 'request', syncGuard('http', urlAllowed));
  add('http', http, 'get', syncGuard('http', urlAllowed));
  add('https', https, 'request', syncGuard('https', urlAllowed));
  add('https', https, 'get', syncGuard('https', urlAllowed));
  add('http2', http2, 'connect', syncGuard('http2', urlAllowed));
  add('dns-lookup', dns, 'lookup', callbackGuard('dns-lookup', dnsAllowed));
  for (const key of DNS_RESOLVE) add('dns-resolve', dns, key, callbackGuard('dns-resolve', never));
  add('dns-reverse', dns, 'reverse', callbackGuard('dns-reverse', never));
  add('dns-lookupservice', dns, 'lookupService', callbackGuard('dns-lookupservice', dnsAllowed));
  for (const key of ['lookup', ...DNS_RESOLVE, 'reverse', 'lookupService']) add('dns-promises', dns.promises, key, promiseGuard('dns-promises', key === 'lookup' || key === 'lookupService' ? dnsAllowed : never));
  for (const key of [...DNS_RESOLVE, 'reverse']) add('dns-resolver', dns.Resolver.prototype, key, callbackGuard('dns-resolver', never));
  for (const key of [...DNS_RESOLVE, 'reverse']) add('dns-promises-resolver', dns.promises.Resolver.prototype, key, promiseGuard('dns-promises-resolver', never));
  add('dgram', dgram, 'createSocket', syncGuard('dgram', never));
  for (const key of ['spawn', 'exec', 'execFile', 'fork', 'spawnSync', 'execSync', 'execFileSync']) add('child-process', childProcess, key, syncGuard('child-process', never));
  for (const key of ['readFileSync', 'openSync', 'existsSync', 'statSync', 'accessSync', 'createReadStream']) add('fs-read', fs, key, syncGuard('fs-read', fsAllowed));
  for (const key of ['readFile', 'open']) add('fs-read', fs, key, callbackGuard('fs-read', fsAllowed));
  add('fs-readdir', fs, 'readdirSync', syncGuard('fs-readdir', fsAllowed));
  add('fs-readdir', fs, 'readdir', callbackGuard('fs-readdir', fsAllowed));
  add('fs-opendir', fs, 'opendirSync', syncGuard('fs-opendir', fsAllowed));
  add('fs-opendir', fs, 'opendir', callbackGuard('fs-opendir', fsAllowed));
  for (const key of ['readFile', 'open', 'stat', 'access', 'opendir', 'readdir']) {
    add('fs-promises', fs.promises, key, promiseGuard('fs-promises', fsAllowed));
    // node:fs/promises is normally the same object as fs.promises: never wrap twice.
    if ((fsPromises as unknown) !== (fs.promises as unknown)) add('fs-promises', fsPromises, key, promiseGuard('fs-promises', fsAllowed));
  }
  return list;
}

function spyKey(p: Patch, index: number) { return `${p.kind}#${index}#${p.key}`; }

function installSpies() {
  const list = patches();
  SPY_KEYS.length = 0;
  list.forEach((p, i) => {
    const key = spyKey(p, i);
    const original = p.owner[p.key] as (...a: unknown[]) => unknown;
    ctl.originals[key] = original;
    const spy = vi.fn(p.make(original) as (...a: unknown[]) => unknown);
    ctl.spies[key] = spy;
    p.owner[p.key] = spy;
    SPY_KEYS.push(key);
  });
  ctl.originals.worker = workerThreads.Worker;
  const guardedWorkerCtor = vi.fn(function () { hit(ctl.blocked, 'worker'); throw guardError('worker'); });
  ctl.spies.worker = guardedWorkerCtor;
  (workerThreads as unknown as Record<string, unknown>).Worker = guardedWorkerCtor;
  ctl.spies.netSocket = net.Socket.prototype.connect;
  syncBuiltinESMExports();
  ctl.fetchStub = vi.fn(() => { hit(ctl.blocked, 'fetch'); return Promise.reject(guardError('fetch')); });
  vi.stubGlobal('fetch', ctl.fetchStub);
}

function restoreSpies() {
  const list = patches();
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const p = list[i];
    const key = spyKey(p, i);
    if (key in ctl.originals) p.owner[p.key] = ctl.originals[key];
  }
  (workerThreads as unknown as Record<string, unknown>).Worker = ctl.originals.worker;
  syncBuiltinESMExports();
  vi.unstubAllGlobals();
  list.forEach((p, i) => {
    const key = spyKey(p, i);
    if (key in ctl.originals && p.owner[p.key] !== ctl.originals[key]) throw new Error('SPY_RESTORE:' + key);
  });
  if ((workerThreads as unknown as Record<string, unknown>).Worker !== ctl.originals.worker) throw new Error('SPY_RESTORE:worker');
}

function spiesInstalled(): boolean {
  const list = patches();
  return list.every((p, i) => p.owner[p.key] === ctl.spies[spyKey(p, i)])
    && (workerThreads as unknown as Record<string, unknown>).Worker === ctl.spies.worker
    && globalThis.fetch === ctl.fetchStub;
}

function totalBlocked() { return Object.values(ctl.blocked).reduce((a, b) => a + b, 0); }
function externalPassThrough() {
  return Object.entries(ctl.passThrough).filter(([k]) => !k.startsWith('fs-')).reduce((a, [, b]) => a + b, 0);
}

// ---------------------------------------------------------------------------
// precheck / importProduct
// ---------------------------------------------------------------------------
const SDK_SPECIFIERS = [
  ['@google-cloud', 'firestore'].join('/'),
  ['@google-cloud', 'storage'].join('/'),
  ['google-auth', 'library'].join('-'),
  ['jo', 'se'].join(''),
  ['@apple', 'app-store-server-library'].join('/'),
  ['gax', 'ios'].join(''),
  ['gcp', 'metadata'].join('-'),
];
const N_IDS = ['N01', 'N01b', 'N02', 'N03a', 'N03b', 'N03c', 'N04a', 'N04b', 'N05', 'N06', 'N07', 'N08', 'N09', 'N10a', 'N10b', 'N10c', 'N10d', 'N11', 'N12a', 'N12b', 'N13', 'N14', 'N15'];
const K5_PATTERN = new RegExp(['[\\\\/]node_modules[\\\\/](', '@google-cloud[\\\\/](firestore|storage|firestore-api)', '|google-auth-library|gaxios|gcp-metadata|jose|@apple[\\\\/]app-store-server-library|google-gax|@grpc', ')[\\\\/]'].join(''));

function k5Count(): number {
  return Object.keys(createRequire(import.meta.url).cache).filter((p) => K5_PATTERN.test(p)).length;
}

async function precheckBase(): Promise<void> {
  for (const [index, sdk] of SDK_SPECIFIERS.entries()) {
    const mod = (await import(sdk)) as Record<string, unknown>;
    if (mod.__d162FactoryMock !== true) throw new Error('PRECHECK:K2_MARKER');
    sdkModules[index] = mod;
  }
  const fsMod = (await importSdk(0)) as Record<string, unknown>;
  const stMod = (await importSdk(1)) as Record<string, unknown>;
  const gaMod = (await importSdk(2)) as Record<string, unknown>;
  const joMod = (await importSdk(3)) as Record<string, unknown>;
  const apMod = (await importSdk(4)) as Record<string, unknown>;
  const ctors: Array<[unknown, string]> = [
    [fsMod.Firestore, SDK_SPECIFIERS[0]], [stMod.Storage, SDK_SPECIFIERS[1]], [gaMod.GoogleAuth, SDK_SPECIFIERS[2]],
    [gaMod.OAuth2Client, SDK_SPECIFIERS[2]], [joMod.createRemoteJWKSet, SDK_SPECIFIERS[3]],
    [apMod.AppStoreServerAPIClient, SDK_SPECIFIERS[4]], [apMod.SignedDataVerifier, SDK_SPECIFIERS[4]],
  ];
  for (const [fn, spec] of ctors) {
    if (!vi.isMockFunction(fn) || (fn as { __d162Mock?: unknown }).__d162Mock !== spec) throw new Error('PRECHECK:K2_MOCK');
  }
  if (!spiesInstalled()) throw new Error('PRECHECK:K4_IDENTITY');
  if ((await import('node:dns')).lookup !== dns.lookup) throw new Error('PRECHECK:K4_ESM_DNS');
  if ((await import('node:https')).get !== https.get) throw new Error('PRECHECK:K4_ESM_HTTPS');
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS !== undefined || process.env.GCE_METADATA_HOST !== undefined
    || process.env.GCE_METADATA_IP !== undefined || process.env.METADATA_SERVER_DETECTION !== 'none'
    || !String(process.env.APPDATA).includes('d162-nonexistent-')) {
    throw new Error('PRECHECK:K3');
  }
  if (k5Count() !== 0) throw new Error('PRECHECK:K5');
}

/** The SDK module objects already loaded by precheckBase (same registry). */
const sdkModules: Record<number, unknown> = {};
async function importSdk(index: number): Promise<unknown> {
  const mod = sdkModules[index];
  if (!mod) throw new Error('PRECHECK:SDK_NOT_LOADED');
  return mod;
}

async function precheck(): Promise<void> {
  ctl.precheckPassed = false;
  await precheckBase();
  const passed = [...ctl.nPassed].sort();
  if (passed.length !== N_IDS.length || N_IDS.some((id) => !ctl.nPassed.has(id)) || ctl.nPending.size !== 0 || ctl.nFailures.length !== 0) {
    throw new Error('PRECHECK:NEGATIVE_SUITE');
  }
  ctl.precheckPassed = true;
}

async function importProduct<T = Record<string, unknown>>(spec: string): Promise<T> {
  if (ctl.precheckPassed !== true) throw new Error('PRECHECK:NOT_RUN');
  return (await import(spec)) as T;
}

beforeEach(() => {
  vi.resetModules();
  for (const key of Object.keys(sdkModules)) delete sdkModules[Number(key)];
  ctl.precheckPassed = false;
  ctl.mode = 'ok';
  for (const key of Object.keys(ctl.counts) as Array<keyof typeof ctl.counts>) ctl.counts[key] = 0;
  for (const key of Object.keys(ctl.blocked)) delete ctl.blocked[key];
  for (const key of Object.keys(ctl.passThrough)) delete ctl.passThrough[key];
  ctl.firestoreArgs.length = 0; ctl.firestoreSites.length = 0; ctl.storageArgs.length = 0; ctl.googleAuthArgs.length = 0; ctl.collections.length = 0; ctl.callOrder.length = 0;
  ctl.cap.readingWiring = null; ctl.cap.processorService = null; ctl.cap.aiConsentRecords = null; ctl.cap.consentProcessorArg = null; ctl.cap.bsOptions = null; ctl.cap.app = null; ctl.cap.order.length = 0;
  for (const key of ctl.redirect) vi.stubEnv(key, ctl.root + '\\' + key);
  vi.stubEnv('METADATA_SERVER_DETECTION', 'none');
  installSpies();
});

// ---------------------------------------------------------------------------
// N group — negative controls (23)
// ---------------------------------------------------------------------------
function snapshotCounts() { return { blocked: { ...ctl.blocked }, pass: { ...ctl.passThrough } }; }
function deltaBlocked(before: { blocked: Record<string, number> }) {
  const out: Record<string, number> = {};
  for (const key of new Set([...Object.keys(before.blocked), ...Object.keys(ctl.blocked)])) {
    const d = (ctl.blocked[key] ?? 0) - (before.blocked[key] ?? 0);
    if (d !== 0) out[key] = d;
  }
  return out;
}
function expectGuard(error: unknown, kind: string) {
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe('D162_GUARD_BLOCKED:' + kind);
  expect((error as GuardError).code).toBe('ED162GUARD');
  expect((error as GuardError).d162Guard).toBe(kind);
}
function captureSync(fn: () => unknown): unknown {
  try { fn(); } catch (error) { return error; }
  return null;
}
function captureCallback(start: (cb: (e: unknown) => void) => void): Promise<unknown> {
  let timer: NodeJS.Timeout | undefined;
  return new Promise<unknown>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('N:TIMEOUT')), 2000);
    start((e) => { clearTimeout(timer); resolve(e); });
  });
}
const SANDBOX = () => ctl.root + '\\gcloud';

describe('N — negative controls: the spies block and count (23)', () => {
  afterEach(async () => {
    const id = expect.getState().currentTestName?.split(' > ').pop() ?? '';
    try {
      restoreSpies();
      if (ctl.tempOverrides.size !== 0) throw new Error('temp');
      if (ctl.openSockets.size !== 0) throw new Error('sockets');
      vi.unstubAllEnvs();
      if (JSON.stringify(Object.entries(process.env).sort()) !== ctl.envAfterHoist) throw new Error('env');
    } catch {
      ctl.nFailures.push(id);
      throw new Error('NGATE:AFTEREACH:' + id);
    }
    if (ctl.nPending.has(id)) {
      ctl.nPending.delete(id);
      if (ctl.nPassed.has(id)) { ctl.nFailures.push(id); throw new Error('NGATE:DUPLICATE:' + id); }
      ctl.nPassed.add(id);
    }
  });

  it('N01', async () => {
    await precheckBase();
    expect(net.connect).toBe(ctl.spies[SPY_KEYS.find((k) => k.startsWith('net#') && k.endsWith('#connect'))!]);
    const before = snapshotCounts();
    const error = captureSync(() => net.connect(9, '203.0.113.1'));
    expectGuard(error, 'net');
    expect(deltaBlocked(before)).toEqual({ net: 1 });
    expect(passOf('net') - (before.pass.net ?? 0)).toBe(0);
    expect(blockedOf('net-socket') - (before.blocked['net-socket'] ?? 0)).toBe(0);
    ctl.nPending.add('N01');
  });

  it('N01b', async () => {
    await precheckBase();
    expect(vi.isFakeTimers()).toBe(false);
    expect(net.Socket.prototype.connect).toBe(ctl.spies.netSocket);
    const before = snapshotCounts();
    const s = new net.Socket();
    ctl.openSockets.add(s);
    const errs: unknown[] = [];
    let connects = 0;
    s.on('error', (e) => { errs.push(e); });
    s.on('connect', () => { connects += 1; });
    let timer: NodeJS.Timeout | undefined;
    const first = new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('N01B:TIMEOUT')), 2000);
      s.once('error', () => { clearTimeout(timer); resolve(); });
    });
    try {
      s.connect(9, '203.0.113.1');
      await first;
      await new Promise((r) => setImmediate(r));
      expect(errs).toHaveLength(1);
      expectGuard(errs[0], 'net-socket');
      expect(connects).toBe(0);
      expect(deltaBlocked(before)).toEqual({ 'net-socket': 1 });
      expect(passOf('net-socket') - (before.pass['net-socket'] ?? 0)).toBe(0);
      expect(s.destroyed).toBe(true);
    } finally {
      clearTimeout(timer);
      s.removeAllListeners();
      s.destroy();
      ctl.openSockets.delete(s);
    }
    ctl.nPending.add('N01b');
  });

  it('N02', async () => {
    await precheckBase();
    const before = snapshotCounts();
    const e1 = await captureCallback((cb) => dns.lookup('example.invalid', cb));
    const e2 = await captureCallback((cb) => dns.lookup('metadata.google.internal', cb));
    expectGuard(e1, 'dns-lookup');
    expectGuard(e2, 'dns-lookup');
    expect(deltaBlocked(before)).toEqual({ 'dns-lookup': 2 });
    expect(inspect(e1)).not.toContain('example.invalid');
    ctl.nPending.add('N02');
  });

  it('N03a', async () => {
    await precheckBase();
    const before = snapshotCounts();
    const error = await dns.promises.resolve4('example.invalid').then(() => null, (e: unknown) => e);
    expectGuard(error, 'dns-promises');
    expect(deltaBlocked(before)).toEqual({ 'dns-promises': 1 });
    ctl.nPending.add('N03a');
  });

  it('N03b', async () => {
    await precheckBase();
    const before = snapshotCounts();
    const resolver = new dns.Resolver();
    const error = await captureCallback((cb) => resolver.resolve4('example.invalid', cb));
    expectGuard(error, 'dns-resolver');
    expect(deltaBlocked(before)).toEqual({ 'dns-resolver': 1 });
    ctl.nPending.add('N03b');
  });

  it('N03c', async () => {
    await precheckBase();
    const before = snapshotCounts();
    const resolver = new dns.promises.Resolver();
    const error = await resolver.resolve4('example.invalid').then(() => null, (e: unknown) => e);
    expectGuard(error, 'dns-promises-resolver');
    expect(deltaBlocked(before)).toEqual({ 'dns-promises-resolver': 1 });
    ctl.nPending.add('N03c');
  });

  it('N04a', async () => {
    await precheckBase();
    const before = snapshotCounts();
    const error = captureSync(() => https.get('https://203.0.113.1/'));
    expectGuard(error, 'https');
    expect(deltaBlocked(before)).toEqual({ https: 1 });
    ctl.nPending.add('N04a');
  });

  it('N04b', async () => {
    await precheckBase();
    const before = snapshotCounts();
    const error = captureSync(() => http.request('http://203.0.113.1:8080/').end());
    expectGuard(error, 'http');
    expect(deltaBlocked(before)).toEqual({ http: 1 });
    ctl.nPending.add('N04b');
  });

  it('N05', async () => {
    await precheckBase();
    const before = snapshotCounts();
    const error = captureSync(() => tls.connect({ host: '203.0.113.1', port: 443 }));
    expectGuard(error, 'tls');
    expect(deltaBlocked(before)).toEqual({ tls: 1 });
    ctl.nPending.add('N05');
  });

  it('N06', async () => {
    await precheckBase();
    const before = snapshotCounts();
    const error = await fetch('http://203.0.113.1:8080/').then(() => null, (e: unknown) => e);
    expectGuard(error, 'fetch');
    expect(deltaBlocked(before)).toEqual({ fetch: 1 });
    ctl.nPending.add('N06');
  });

  it('N07', async () => {
    await precheckBase();
    const before = snapshotCounts();
    const error = captureSync(() => childProcess.spawn('d162-nonexistent-cmd'));
    expectGuard(error, 'child-process');
    expect(deltaBlocked(before)).toEqual({ 'child-process': 1 });
    ctl.nPending.add('N07');
  });

  it('N08', async () => {
    await precheckBase();
    const before = snapshotCounts();
    const error = captureSync(() => dgram.createSocket('udp4'));
    expectGuard(error, 'dgram');
    expect(deltaBlocked(before)).toEqual({ dgram: 1 });
    ctl.nPending.add('N08');
  });

  it('N09', async () => {
    await precheckBase();
    const before = snapshotCounts();
    const W = workerThreads.Worker;
    const error = captureSync(() => new (W)('0', { eval: true }));
    expectGuard(error, 'worker');
    expect(deltaBlocked(before)).toEqual({ worker: 1 });
    ctl.nPending.add('N09');
  });

  it('N10a', async () => {
    await precheckBase();
    const before = snapshotCounts();
    const error = captureSync(() => fs.readFileSync(SANDBOX() + '\\application_default_credentials.json'));
    expectGuard(error, 'fs-read');
    expect(deltaBlocked(before)).toEqual({ 'fs-read': 1 });
    ctl.nPending.add('N10a');
  });

  it('N10b', async () => {
    await precheckBase();
    const before = snapshotCounts();
    const pending = fs.promises.readFile(SANDBOX() + '\\application_default_credentials.json');
    const immediate = deltaBlocked(before);
    const error = await pending.then(() => null, (e: unknown) => e);
    expect(immediate).toEqual({ 'fs-promises': 1 });
    expectGuard(error, 'fs-promises');
    ctl.nPending.add('N10b');
  });

  it('N10c', async () => {
    await precheckBase();
    const before = snapshotCounts();
    const error = captureSync(() => fs.readdirSync(SANDBOX()));
    expectGuard(error, 'fs-readdir');
    expect(deltaBlocked(before)).toEqual({ 'fs-readdir': 1 });
    ctl.nPending.add('N10c');
  });

  it('N10d', async () => {
    await precheckBase();
    const before = snapshotCounts();
    const error = captureSync(() => fs.opendirSync(SANDBOX()));
    expectGuard(error, 'fs-opendir');
    expect(deltaBlocked(before)).toEqual({ 'fs-opendir': 1 });
    ctl.nPending.add('N10d');
  });

  it('N11', async () => {
    await precheckBase();
    const exists = ctl.originals[SPY_KEYS.find((k) => k.startsWith('fs-read#') && k.endsWith('#existsSync'))!] as (p: string) => boolean;
    for (const key of ctl.redirect) {
      expect(process.env[key]).toContain('d162-nonexistent-');
      expect(exists(String(process.env[key]))).toBe(false);
    }
    for (const key of ['GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT', 'CLOUDSDK_CORE_PROJECT', 'GCE_METADATA_HOST', 'GCE_METADATA_IP', 'FIRESTORE_EMULATOR_HOST', 'STORAGE_EMULATOR_HOST', 'GOOGLE_CLOUD_UNIVERSE_DOMAIN', 'K_SERVICE', 'CLOUD_RUN_JOB', 'HTTP_PROXY', 'HTTPS_PROXY']) {
      expect(process.env[key]).toBeUndefined();
    }
    expect(process.env.METADATA_SERVER_DETECTION).toBe('none');
    expect(os.homedir().startsWith(ctl.root)).toBe(true);
    ctl.nPending.add('N11');
  });

  it('N12a', async () => {
    await precheckBase();
    const { lookup } = await import('node:dns');
    const before = snapshotCounts();
    const error = await captureCallback((cb) => lookup('example.invalid', cb));
    expectGuard(error, 'dns-lookup');
    expect(deltaBlocked(before)).toEqual({ 'dns-lookup': 1 });
    ctl.nPending.add('N12a');
  });

  it('N12b', async () => {
    await precheckBase();
    const { get } = await import('node:https');
    const before = snapshotCounts();
    const error = captureSync(() => get('https://203.0.113.1/'));
    expectGuard(error, 'https');
    expect(deltaBlocked(before)).toEqual({ https: 1 });
    ctl.nPending.add('N12b');
  });

  it('N13', async () => {
    await precheckBase();
    const before = snapshotCounts();
    const error = captureSync(() => http2.connect('https://203.0.113.1'));
    expectGuard(error, 'http2');
    expect(deltaBlocked(before)).toEqual({ http2: 1 });
    ctl.nPending.add('N13');
  });

  it('N14', async () => {
    await precheckBase();
    const before = snapshotCounts();
    const error = await captureCallback((cb) => dns.reverse('203.0.113.1', cb));
    expectGuard(error, 'dns-reverse');
    expect(deltaBlocked(before)).toEqual({ 'dns-reverse': 1 });
    ctl.nPending.add('N14');
  });

  it('N15', async () => {
    await precheckBase();
    const before = snapshotCounts();
    const error = await captureCallback((cb) => dns.lookupService('203.0.113.1', 443, cb));
    expectGuard(error, 'dns-lookupservice');
    expect(deltaBlocked(before)).toEqual({ 'dns-lookupservice': 1 });
    ctl.nPending.add('N15');
  });
});

// ---------------------------------------------------------------------------
// Fixtures and the index.ts mirror
// ---------------------------------------------------------------------------
type Fx = Record<string, string>;
const FX_PROD_LOCKED: Fx = {
  K_SERVICE: 'oracly-api', APP_ENV: 'production', NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'oracly-7f613',
  AI_JWT_SECRET: 'd162-m7-sentinel-secret', AI_JWT_ISSUER: 'https://issuer.example', AI_JWT_AUDIENCE: 'd162-aud',
  OPENAI_API_KEY: 'd162-m7-sentinel-openai',
};
async function fxQaLocked(): Promise<Fx> {
  const qa = await importProduct<{ PLAY_QA_SERVICE: string; PLAY_QA_DATABASE_ID: string; PLAY_QA_STAGING_BUCKET: string; PLAY_QA_TASK_QUEUE: string }>('../src/reading/reading-billing-qa.js');
  expect(qa.PLAY_QA_SERVICE).toBe('oracly-api-play-qa');
  expect(qa.PLAY_QA_DATABASE_ID).toBe('oracly-play-qa');
  expect(typeof qa.PLAY_QA_STAGING_BUCKET === 'string' && qa.PLAY_QA_STAGING_BUCKET.trim() !== '').toBe(true);
  expect(typeof qa.PLAY_QA_TASK_QUEUE === 'string' && qa.PLAY_QA_TASK_QUEUE.trim() !== '').toBe(true);
  return {
    OPENAI_API_KEY: '',
    OPENAI_VISION: 'false',
    K_SERVICE: qa.PLAY_QA_SERVICE,
    FIRESTORE_DATABASE_ID: qa.PLAY_QA_DATABASE_ID,
    ORACLY_READING_BILLING_QA: 'true',
    READING_STAGING_BUCKET: qa.PLAY_QA_STAGING_BUCKET,
    READING_TASK_QUEUE: qa.PLAY_QA_TASK_QUEUE,
    READING_TASK_TARGET_URL: 'https://oracly-api-play-qa-uya7zqzwra-ew.a.run.app/internal/reading-tasks/process',
    READING_TASK_AUDIENCE: 'https://oracly-api-play-qa-uya7zqzwra-ew.a.run.app',
    READING_TASK_PINNED_TARGET_URL: 'https://secgate1126---oracly-api-play-qa-uya7zqzwra-ew.a.run.app/internal/reading-tasks/process',
    READING_TASK_PINNED_AUDIENCE: 'https://oracly-api-play-qa-uya7zqzwra-ew.a.run.app',
    READING_TASK_SERVICE_ACCOUNT: 'oracly-api-qa-runtime@oracly-7f613.iam.gserviceaccount.com',
    GOOGLE_PLAY_USE_ADC: 'true',
    APP_ENV: 'production',
    NODE_ENV: 'production',
    FIREBASE_PROJECT_ID: 'oracly-7f613',
  };
}
const FX_EMU_DURABLE: Fx = { APP_ENV: 'development', FIRESTORE_EMULATOR_HOST: '127.0.0.1:9', FIREBASE_PROJECT_ID: 'demo-oracly', FIRESTORE_DATABASE_ID: '(default)', ORACLY_ENTITLEMENT_DURABLE: 'true' };

type Ns = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * D-197: the gate registers a target only from snapshots its reader took of
 * the real process.env, so the fixture's eight gate keys are placed on
 * process.env for the test (restored in the M / M7 afterEach). The config is
 * still loadConfig(fx) (same values).
 */
const GATE_KEYS = ['APP_ENV', 'NODE_ENV', 'K_SERVICE', 'CLOUD_RUN_JOB', 'FIREBASE_PROJECT_ID', 'FIRESTORE_DATABASE_ID', 'FIRESTORE_EMULATOR_HOST', 'GOOGLE_CLOUD_UNIVERSE_DOMAIN'];
const fxBackup = new Map<string, string | undefined>();
function applyFx(fx: Fx) {
  for (const key of GATE_KEYS) {
    if (!fxBackup.has(key)) fxBackup.set(key, process.env[key]);
    if (fx[key] === undefined) delete process.env[key];
    else process.env[key] = fx[key];
  }
}
function restoreFx() {
  for (const [key, value] of fxBackup) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fxBackup.clear();
}
type MirrorResult = { error: unknown; marker: number };

/**
 * Mirror of index.ts from `const firestoreEnv` to the buildServer call.
 * CAP-1…CAP-4 wrappers only record and forward (same arguments, same result).
 */
async function mirror(fx: Fx): Promise<MirrorResult> {
  applyFx(fx);
  const cfgNs = await importProduct<Ns>('../src/config.js');
  const gateNs = await importProduct<Ns>('../src/firestore-target-startup-gate.js');
  const wiringNs = await importProduct<Ns>('../src/reading/production-wiring.js');
  const serverNs = await importProduct<Ns>('../src/server.js');
  const aiNs = await importProduct<Ns>('../src/ai/service.js');
  const spendNs = await importProduct<Ns>('../src/ai/spend-guard.js');
  const rpNs = await importProduct<Ns>('../src/reading/reading-processor.js');
  const consentNs = await importProduct<Ns>('../src/privacy/ai-consent-wiring.js');
  const tagsNs = await importProduct<Ns>('../src/billing/billing-account-tags.js');
  const createProductionReadingWiring = (c: unknown) => {
    ctl.cap.order.push('readingWiring');
    const w = wiringNs.createProductionReadingWiring(c);
    ctl.cap.readingWiring = w;
    return w;
  };
  class AiProxyService extends aiNs.AiProxyService {
    constructor(...args: unknown[]) {
      super(...args);
      ctl.cap.order.push('processorService');
      ctl.cap.processorService = this;
    }
  }
  const wireAiConsent = (c: unknown, f: unknown, p: unknown) => {
    ctl.cap.order.push('wireAiConsent');
    ctl.cap.consentProcessorArg = p;
    const r = consentNs.wireAiConsent(c, f, p);
    ctl.cap.aiConsentRecords = r;
    return r;
  };
  const buildServer = async (options: unknown) => {
    ctl.cap.order.push('buildServer');
    ctl.cap.bsOptions = options;
    if (ctl.mode === 'stop_before_build') throw new Error('M7C_PRE_STOP');
    const app = await serverNs.buildServer(options);
    ctl.cap.app = app;
    return app;
  };
  let marker = 0;
  const infoSpy = vi.spyOn(console, 'info').mockImplementation((line: unknown) => {
    if (line === gateNs.FIRESTORE_GATE_ACCEPTED_LINE) { marker += 1; ctl.callOrder.push('marker'); }
  });
  try {
    // M7-PREAMBLE-BEGIN
    const loadConfig = cfgNs.loadConfig;
    const ReadingProcessor = rpNs.ReadingProcessor;
    const createBillingAccountTagStore = tagsNs.createBillingAccountTagStore;
    const FirestoreSpendGuard = spendNs.FirestoreSpendGuard;
    const createClosedSpendGuard = spendNs.createClosedSpendGuard;
    const readFirestoreEnvSnapshot = gateNs.readFirestoreEnvSnapshot;
    const assertFirestoreStartupTarget = gateNs.assertFirestoreStartupTarget;
    const FIRESTORE_GATE_ACCEPTED_LINE = gateNs.FIRESTORE_GATE_ACCEPTED_LINE;
    const isGateIssuedFirestoreTarget = gateNs.isGateIssuedFirestoreTarget;
    // M7-PREAMBLE-END
    expect(loadConfig).toBe(cfgNs.loadConfig);
    expect(readFirestoreEnvSnapshot).toBe(gateNs.readFirestoreEnvSnapshot);
    expect(assertFirestoreStartupTarget).toBe(gateNs.assertFirestoreStartupTarget);
    // M7-MIRROR-BEGIN
    const firestoreEnv = readFirestoreEnvSnapshot(process.env);
    const config = loadConfig(fx);
    const firestoreTarget = assertFirestoreStartupTarget({ snapshot: firestoreEnv, config, recheck: readFirestoreEnvSnapshot(process.env) });
    // D-198 P2(a): the accepted decision must be the one the gate registered for this process.
    if (!isGateIssuedFirestoreTarget(firestoreTarget)) throw new Error('firestore_target:firestore_target_gate_invariant');
    console.info(FIRESTORE_GATE_ACCEPTED_LINE);
    const readingWiring = createProductionReadingWiring(config);
    const spendGuard = config.aiDailySpendCapMicros
      ? readingWiring.firestore
        ? new FirestoreSpendGuard(
            readingWiring.firestore,
            config.aiDailySpendCapMicros,
            config.aiSpendKillSwitch,
            () => readingWiring.clock?.now() ?? new Date(),
          )
        : createClosedSpendGuard()
      : null;
    const processorService = new AiProxyService(config, undefined, readingWiring.stagedImages, spendGuard);
    const readingProcessor =
      readingWiring.readingFlow && readingWiring.results
        ? new ReadingProcessor(
            readingWiring.repository,
            readingWiring.readingFlow,
            readingWiring.stagedImageRepository,
            readingWiring.stagedImages,
            readingWiring.results,
            processorService,
            readingWiring.clock,
            readingWiring.notifier,
            config.readingWorkerStopAfterStaged,
            readingWiring.providerStages ?? undefined,
            {
              pipelineVersion: 'reading-pipeline-r5',
              interpretationContractVersion: 'coffee-palm-contract-v2',
              promptRulesVersion: 'reading-prompts-r4',
              modelIdentifier: config.openaiModel,
            },
            readingWiring.soulmateInputs,
            readingWiring.soulmatePortraits,
            readingWiring.soulmateEntitlement,
            config.openaiImageModel,
            { config, store: readingWiring.firestore ?? undefined },
          )
        : undefined;
    const billingAccountTags = createBillingAccountTagStore(readingWiring.firestore);
    if (readingWiring.fortuneLedger) readingProcessor?.setPaidReconcileScheduler(readingWiring.scheduler);
    const aiConsentRecords = wireAiConsent(config, readingWiring.firestore, readingProcessor);
    const app = await buildServer({
      aiConsentRecords: aiConsentRecords ?? undefined,
      billingAccountTags,
      config,
      logger: true,
      spendGuard,
      readingOperationRepository: readingWiring.repository,
      readingClock: readingWiring.clock,
      readingWaitPolicy: readingWiring.policy,
      gemLedger: readingWiring.gemLedger ?? undefined,
      gemStore: readingWiring.firestore ?? undefined,
      soulmateEntitlement: readingWiring.soulmateEntitlement,
      reviewAccessRepository: readingWiring.reviewAccess,
      deepTarotPasses: readingWiring.deepTarotPasses ?? undefined,
      freeTextQuotaStore: readingWiring.firestore ?? undefined,
      ritualQuotaStore: readingWiring.firestore ?? undefined,
      lunaAccessStore: readingWiring.firestore ?? undefined,
      speechGrantStore: readingWiring.firestore ?? undefined,
      speechObjectStore: readingWiring.stagedObjectStore,
      readingFlow: readingWiring.readingFlow ?? undefined,
      readingOperationInputRepository: readingWiring.inputRepository,
      readingStagedImageRepository: readingWiring.stagedImageRepository,
      readingStagedObjectStore: readingWiring.stagedObjectStore,
      readingStagedImages: readingWiring.stagedImages,
      readingTaskScheduler: readingWiring.scheduler,
      readingResults: readingWiring.results ?? undefined,
      readingProviderStages: readingWiring.providerStages ?? undefined,
      readingProcessor,
      readingNotificationTokens: readingWiring.notificationTokens ?? undefined,
      readingSoulmatePortraits: readingWiring.soulmatePortraits,
      fortuneLedger: readingWiring.fortuneLedger,
      appleAccountTokenStore: readingWiring.firestore ?? undefined,
    });
    // M7-MIRROR-END
    void app;
    return { error: null, marker };
  } catch (error) {
    return { error, marker };
  } finally {
    infoSpy.mockRestore();
  }
}

function markerBeforeFirstFirestore() {
  const m = ctl.callOrder.indexOf('marker');
  const f = ctl.callOrder.indexOf('firestore');
  expect(m).toBeGreaterThan(-1);
  if (f !== -1) expect(m).toBeLessThan(f);
}
function expectNoIoNoNetwork() {
  expect(ctl.counts.io).toBe(0);
  expect(totalBlocked()).toBe(0);
  expect(externalPassThrough()).toBe(0);
}
async function policyIsReal() {
  const policy = await importProduct<Ns>('../src/firestore-target-policy.js');
  expect(policy.FIRESTORE_TARGET_ERROR_CODES).toHaveLength(36);
  expect(Object.isFrozen(policy.FIRESTORE_TARGET_ERROR_CODES)).toBe(true);
  expect(vi.isMockFunction(policy.resolveFirestoreTarget)).toBe(false);
}
function k5After() {
  const n = k5Count();
  if (n !== 0) throw new Error('K5:AFTER:' + n);
}
function mAfterEach() {
  restoreFx();
  vi.clearAllTimers();
  vi.useRealTimers();
  restoreSpies();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  k5After();
}

// ---------------------------------------------------------------------------
// M01–M10
// ---------------------------------------------------------------------------
describe('M — gate ↔ startup chain with mocked SDKs', () => {
  afterEach(() => { mAfterEach(); });

  const refusals: Array<[string, Fx, string]> = [
    ['M01', { ...FX_PROD_LOCKED, FIRESTORE_EMULATOR_HOST: '127.0.0.9:65000' }, 'firestore_target:cloud_run_emulator_host_present'],
    ['M02', { APP_ENV: 'development' }, 'firestore_target:live_target_forbidden_in_context'],
    ['M03', { ...FX_PROD_LOCKED, GOOGLE_CLOUD_UNIVERSE_DOMAIN: 'sentinel-universe.invalid' }, 'firestore_target:universe_domain_present'],
  ];
  for (const [id, fx, message] of refusals) {
    it(`${id} refusal before any SDK client: ${message}`, async () => {
      await precheck();
      const result = await mirror(fx);
      expect((result.error as Error).message).toBe(message);
      expect(result.marker).toBe(0);
      expect(ctl.cap.order).toEqual([]);
      expect(ctl.counts).toEqual({ firestore: 0, storage: 0, googleAuth: 0, oauth2: 0, jwks: 0, jwtVerify: 0, appleClient: 0, appleVerifier: 0, io: 0 });
      expectNoIoNoNetwork();
    });
  }

  it('M04 emulator target + durable: SDK target = gate target; one shared client (WP3)', async () => {
    await precheck();
    await policyIsReal();
    ctl.mode = 'stop_before_build';
    const result = await mirror(FX_EMU_DURABLE);
    expect((result.error as Error).message).toBe('M7C_PRE_STOP');
    expect(result.marker).toBe(1);
    markerBeforeFirstFirestore();
    expect(ctl.firestoreArgs).toEqual([{ projectId: 'demo-oracly', databaseId: '(default)' }]);
    expect(ctl.counts.storage).toBe(0);
    expect(ctl.counts.googleAuth).toBe(1);
    expect(ctl.counts.jwks).toBe(0);
    expectNoIoNoNetwork();
  });

  it('M05 production (mock only): SDK target = gate target { oracly-7f613, (default) }', async () => {
    await precheck();
    await policyIsReal();
    ctl.mode = 'stop_before_build';
    const result = await mirror(FX_PROD_LOCKED);
    expect((result.error as Error).message).toBe('M7C_PRE_STOP');
    expect(result.marker).toBe(1);
    markerBeforeFirstFirestore();
    expect(ctl.firestoreArgs).toEqual([{ projectId: 'oracly-7f613', databaseId: '(default)' }]);
    expect(Object.keys(ctl.firestoreArgs[0] as object).sort()).toEqual(['databaseId', 'projectId']);
    expect(ctl.counts.storage).toBe(0);
    expect(ctl.counts.googleAuth).toBe(1);
    expect(ctl.counts.jwks).toBe(0);
    expectNoIoNoNetwork();
  });

  it('M05b production + staging bucket: Storage bound to the same project', async () => {
    await precheck();
    await policyIsReal();
    ctl.mode = 'stop_before_build';
    const result = await mirror({ ...FX_PROD_LOCKED, READING_STAGING_BUCKET: 'd161-sentinel-bucket' });
    expect((result.error as Error).message).toBe('M7C_PRE_STOP');
    expect(ctl.counts.firestore).toBe(1);
    expect(ctl.storageArgs).toEqual([{ projectId: 'oracly-7f613' }]);
    expect(ctl.counts.googleAuth).toBe(1);
    expectNoIoNoNetwork();
  });

  it('M06 Play QA: SDK target { oracly-7f613, oracly-play-qa }; Storage 1; GoogleAuth 2 (cloud-platform, firebase.messaging)', async () => {
    await precheck();
    await policyIsReal();
    const fx = await fxQaLocked();
    ctl.mode = 'stop_before_build';
    const result = await mirror(fx);
    expect((result.error as Error).message).toBe('M7C_PRE_STOP');
    expect(result.marker).toBe(1);
    markerBeforeFirstFirestore();
    expect(ctl.firestoreArgs).toEqual([{ projectId: 'oracly-7f613', databaseId: 'oracly-play-qa' }]);
    expect(ctl.counts.storage).toBe(1);
    expect(ctl.counts.googleAuth).toBe(2);
    expect(JSON.stringify(ctl.googleAuthArgs[0])).toContain('cloud-platform');
    expect(JSON.stringify(ctl.googleAuthArgs[1])).toContain('firebase.messaging');
    expect(ctl.counts.oauth2 + ctl.counts.jwks + ctl.counts.appleClient + ctl.counts.appleVerifier).toBe(0);
    expectNoIoNoNetwork();
  });

  it('M07 import time: importing every index.ts dependency builds no SDK client, writes nothing, leaves env unchanged', async () => {
    await precheck();
    const indexText = readText('../src/index.ts');
    const specs = [...indexText.matchAll(/^import\s[^;]*?from\s+'(\.\/[^']+)';/gms)].map((m) => m[1]);
    expect(specs).toEqual([
      './config.js', './load-env.js', './reading/production-wiring.js', './server.js', './ai/service.js',
      './ai/spend-guard.js', './reading/reading-processor.js', './privacy/ai-consent-wiring.js',
      './billing/billing-account-tags.js', './firestore-target-startup-gate.js',
    ]);
    const envBefore = JSON.stringify(Object.entries(process.env).sort());
    const consoleSpies = ['log', 'info', 'warn', 'error', 'debug'].map((m) => vi.spyOn(console, m as 'log'));
    for (const spec of specs) await importProduct('../src/' + spec.slice(2));
    for (const s of consoleSpies) expect(s).not.toHaveBeenCalled();
    expect(ctl.counts).toEqual({ firestore: 0, storage: 0, googleAuth: 0, oauth2: 0, jwks: 0, jwtVerify: 0, appleClient: 0, appleVerifier: 0, io: 0 });
    expect(JSON.stringify(Object.entries(process.env).sort())).toBe(envBefore);
    expectNoIoNoNetwork();
    const markerFiles = srcFiles().filter((f) => f.text.includes('firestore_target_gate_accepted')).map((f) => f.rel);
    expect(markerFiles).toEqual(['firestore-target-startup-gate.ts']);
  });

  it('M08 mock identity: 7 constructors / functions are mocks; the shared client is a mock instance', async () => {
    await precheck();
    const fsMod = (await importSdk(0)) as Ns;
    const st = (await importSdk(1)) as Ns;
    const ga = (await importSdk(2)) as Ns;
    const jo = (await importSdk(3)) as Ns;
    const ap = (await importSdk(4)) as Ns;
    for (const fn of [fsMod.Firestore, st.Storage, ga.GoogleAuth, ga.OAuth2Client, jo.createRemoteJWKSet, ap.AppStoreServerAPIClient, ap.SignedDataVerifier]) {
      expect(vi.isMockFunction(fn)).toBe(true);
    }
    const gate = await importProduct<Ns>('../src/firestore-target-startup-gate.js');
    const factory = await importProduct<Ns>('../src/firestore-client-factory.js');
    const cfg = await importProduct<Ns>('../src/config.js');
    applyFx(FX_PROD_LOCKED);
    const config = cfg.loadConfig(FX_PROD_LOCKED);
    gate.assertFirestoreStartupTarget({ snapshot: gate.readFirestoreEnvSnapshot(process.env), config, recheck: gate.readFirestoreEnvSnapshot(process.env) });
    const client = factory.durableFirestoreFor(config);
    expect(client).toBeInstanceOf(fsMod.Firestore);
    expect(ctl.counts.firestore).toBe(1);
    expectNoIoNoNetwork();
  });

  it('M09 mirror ↔ index.ts parity (canonical region, preamble, argument lists)', () => {
    const indexCanon = canon(stripComments(readText('../src/index.ts')));
    const self = readText(SELF);
    const lines = self.split(/\r?\n/).map((l) => l.trim());
    const mark = (s: string) => ['// M7-', s].join('');
    const b = lines.filter((l) => l === mark('MIRROR-BEGIN')).length;
    const e = lines.filter((l) => l === mark('MIRROR-END')).length;
    expect(`${b}:${e}`, 'M09:MIRROR_MARKERS').toBe('1:1');
    const pb = lines.filter((l) => l === mark('PREAMBLE-BEGIN')).length;
    const pe = lines.filter((l) => l === mark('PREAMBLE-END')).length;
    expect(`${pb}:${pe}`, 'M09:PREAMBLE_MARKERS').toBe('1:1');
    const region = (begin: string, end: string) => {
      const all = self.split(/\r?\n/);
      const s = all.findIndex((l) => l.trim() === mark(begin));
      const t = all.findIndex((l) => l.trim() === mark(end));
      expect(s).toBeLessThan(t);
      return all.slice(s + 1, t).join('\n');
    };
    const mirrorCanon = canon(stripComments(region('MIRROR-BEGIN', 'MIRROR-END')))
      .split('loadConfig(fx)').join('loadConfig()')
      .split('readFirestoreEnvSnapshot(fx)').join('readFirestoreEnvSnapshot(process.env)');
    expect(mirrorCanon).not.toContain('loadEnvFile');
    const startToken = 'loadEnvFile();';
    expect(indexCanon.split(startToken).length - 1).toBe(1);
    expect(indexCanon.indexOf(startToken), 'M09:SLICE_START').toBeLessThan(indexCanon.indexOf('readFirestoreEnvSnapshot('));
    const bsStart = indexCanon.indexOf('constapp=awaitbuildServer({');
    const bsEnd = indexCanon.indexOf('});', bsStart) + 3;
    const indexSlice = indexCanon.slice(indexCanon.indexOf(startToken) + startToken.length, bsEnd);
    expect(mirrorCanon, 'M09:REGION_EQUAL').toBe(indexSlice);
    const preamble = canon(stripComments(region('PREAMBLE-BEGIN', 'PREAMBLE-END')));
    expect(preamble).toBe(canon([
      'const loadConfig = cfgNs.loadConfig;',
      'const ReadingProcessor = rpNs.ReadingProcessor;',
      'const createBillingAccountTagStore = tagsNs.createBillingAccountTagStore;',
      'const FirestoreSpendGuard = spendNs.FirestoreSpendGuard;',
      'const createClosedSpendGuard = spendNs.createClosedSpendGuard;',
      'const readFirestoreEnvSnapshot = gateNs.readFirestoreEnvSnapshot;',
      'const assertFirestoreStartupTarget = gateNs.assertFirestoreStartupTarget;',
      'const FIRESTORE_GATE_ACCEPTED_LINE = gateNs.FIRESTORE_GATE_ACCEPTED_LINE;',
      // D-198 P2(a) design addendum: the only identifier added to the closed table.
      'const isGateIssuedFirestoreTarget = gateNs.isGateIssuedFirestoreTarget;',
    ].join('\n')));
    const bsEntries = topLevelSplit(indexCanon.slice(bsStart + 'constapp=awaitbuildServer({'.length, bsEnd - 3));
    expect(bsEntries, 'M09:INDEX:BS_ENTRIES').toEqual(EXP_BS);
    const rpStart = indexCanon.indexOf('newReadingProcessor(') + 'newReadingProcessor('.length;
    const rpArgs = topLevelSplit(indexCanon.slice(rpStart, matchingClose(indexCanon, rpStart - 1)));
    expect(rpArgs, 'M09:INDEX:RP_ARGS').toEqual(EXP_RP);
    for (const st of ['readFirestoreEnvSnapshot(process.env)', 'assertFirestoreStartupTarget(config,', 'console.info(FIRESTORE_GATE_ACCEPTED_LINE);']) {
      expect(indexSlice.includes(st.replace('(config,', '({snapshot:firestoreEnv,config,'))).toBe(true);
    }
  });

  it('M10 source rules of this file (mock form, imports, forbidden loaders)', () => {
    const raw = readText(SELF);
    const lines = raw.split(/\r?\n/);
    // M10-SELF-BEGIN
    const j = (...parts: string[]) => parts.join('');
    const selfBegin = j('// M10-', 'SELF-BEGIN');
    const selfEnd = j('// M10-', 'SELF-END');
    const sb = lines.findIndex((l) => l.trim() === selfBegin);
    const se = lines.findIndex((l) => l.trim() === selfEnd);
    expect(lines.filter((l) => l.trim() === selfBegin)).toHaveLength(1);
    expect(lines.filter((l) => l.trim() === selfEnd)).toHaveLength(1);
    const outside = stripComments([...lines.slice(0, sb), ...lines.slice(se + 1)].join('\n'));
    const inside = stripComments(lines.slice(sb + 1, se).join('\n'));
    const count = (text: string, needle: string) => text.split(needle).length - 1;
    const sdkNames = SDK_SPECIFIERS;
    const needles = [
      j('im', 'port('), j('__d162Factory', 'Mock: true'), j('create', 'Require'), j('vi.', 'mock('), j('vi.', 'doMock('),
      j('vi.', 'unmock('), j('vi.', 'doUnmock('), j('expect.', 'soft'), j('.con', 'current'), j('import', 'Original'),
      j('import', 'Actual'), j('require', 'Actual'), j('import', 'Mock'), j('getBuiltin', 'Module'), j('process.', 'binding'),
      j('_linked', 'Binding'), j('dl', 'open'), j('main', 'Module'), j('ev', 'al('), j('Func', 'tion('), j('__mo', 'cks__'),
    ];
    needles.forEach((n, i) => expect(count(inside, n), 'M10:SELF_COUNT:' + i).toBe(0));
    const canonText = canon(outside);
    for (const sdk of sdkNames) {
      expect(count(canonText, j('vi.', "mock('", sdk, "',()=>(")) + count(canonText, j('vi.', "mock('", sdk, "',()=>{")), 'M10:FACTORY_SET').toBe(1);
    }
    expect(count(canonText, j('vi.', 'mock(')), 'M10:MOCK_TOTAL').toBe(7);
    expect(count(canonText, j('vi.', 'doMock(')), 'M10:MOCK_TOTAL').toBe(1);
    expect(count(canonText, j('vi.', 'doUnmock(')), 'M10:MOCK_TOTAL').toBe(1);
    expect(count(canonText, j('vi.', 'unmock(')), 'M10:MOCK_TOTAL').toBe(0);
    expect(count(canonText, j("vi.", "doMock('../src/firestore-target-policy.js',()=>({...realCaptured,resolveFirestoreTarget:()=>ctl.g03nInjected}))")), 'M10:SDK_DOMOCK').toBe(1);
    [j('import', 'Original'), j('import', 'Actual'), j('require', 'Actual'), j('import', 'Mock'), j('getBuiltin', 'Module'), j('process.', 'binding'), j('_linked', 'Binding'), j('dl', 'open'), j('main', 'Module'), j('_lo', 'ad('), j('import.meta.', 'resolve')]
      .forEach((n, i) => expect(count(outside, n), 'M10:FORBIDDEN_TOKEN:' + i).toBe(0));
    expect(/\.\.\.\s*(await\s+)?import\(/.test(outside), 'M10:SPREAD_REAL').toBe(false);
    expect(count(canonText, j('__d162Factory', 'Mock:true')), 'M10:FACTORY_MARKER').toBe(7);
    expect(count(canonText, j('im', 'port(')), 'M10:DYNAMIC_IMPORT').toBe(6);
    expect(count(canonText, j('awaitim', 'port(spec)')), 'M10:DYNAMIC_IMPORT').toBe(1);
    expect(count(canonText, j('awaitim', 'port(sdk)')), 'M10:DYNAMIC_IMPORT').toBe(1);
    expect(count(canonText, j("awaitim", "port('node:dns')")), 'M10:DYNAMIC_IMPORT').toBe(2);
    expect(count(canonText, j("awaitim", "port('node:https')")), 'M10:DYNAMIC_IMPORT').toBe(2);
    expect(/(?<![\w$])require\(/.test(outside), 'M10:REQUIRE').toBe(false);
    expect(count(outside, j('create', 'Require(import.meta.url).cache')), 'M10:REQUIRE').toBe(1);
    expect(count(outside, j('create', 'Require')), 'M10:CREATE_REQUIRE_ALIAS').toBe(2);
    expect(count(outside, j('__mo', 'cks__')), 'M10:MOCKS_DIR').toBe(0);
    expect(/(?<![\w$])eval\(|(?<![\w$])Function\(/.test(outside), 'M10:EVAL').toBe(false);
    expect(/(?<![\w$])Worker\(/.test(outside), 'M10:FORBIDDEN_TOKEN:worker').toBe(false);
    expect(count(outside, j('expect.', 'soft')) + count(outside, j('.con', 'current')), 'M10:TEST_MODIFIER').toBe(0);
    for (const modifier of [j('.fa', 'ils('), j('.sk', 'ip('), j('.on', 'ly('), j('.to', 'do('), j('skip', 'If'), j('run', 'If'), j('.ea', 'ch(')]) {
      expect(count(outside, modifier), 'M10:TEST_MODIFIER').toBe(0);
    }
    for (const id of N_IDS) expect(count(outside, j("it('", id, "',")), 'M10:N_TITLE').toBe(1);
    const importLines = outside.split('\n').filter((l) => /^\s*import[\s{]/.test(l));
    const NODE = ['fs', 'fs/promises', 'dns', 'net', 'tls', 'http', 'https', 'http2', 'dgram', 'child_process', 'worker_threads', 'module', 'os', 'path', 'url', 'util', 'crypto', 'events'];
    let vitestImports = 0;
    for (const line of importLines) {
      const from = /from\s+'([^']+)';\s*$/.exec(line)?.[1] ?? '';
      if (from === 'vitest') { vitestImports += 1; continue; }
      if (from.startsWith('node:') && NODE.includes(from.slice(5))) continue;
      if (/^\s*import\s+type\s*\{/.test(line) && from.startsWith('../src/')) continue;
      throw new Error('M10:STATIC_IMPORT');
    }
    expect(vitestImports).toBe(1);
    expect(/(?<![\w$])export\s/.test(outside), 'M10:EXPORT').toBe(false);
    for (const line of outside.split('\n')) {
      if (/from\s+'vitest'/.test(line)) continue;
      for (const m of line.matchAll(/(?<![\w$])vi(?![\w$])/g)) {
        expect(line[(m.index ?? 0) + 2], 'M10:VI_ALIAS').toBe('.');
      }
    }
    for (const sdk of sdkNames) expect(count(outside, j("'", sdk, '/')), 'M10:SDK_SUBPATH').toBe(0);
    // M10-SELF-END
  });
});

// ---------------------------------------------------------------------------
// M7 — consent compensation (process-level consent refusal is unreachable)
// ---------------------------------------------------------------------------
describe('M7 — consent startup refusal through the real chain', () => {
  afterEach(async () => {
    const app = ctl.cap.app as { close?: () => Promise<void> } | null;
    if (app?.close) await app.close();
    mAfterEach();
  });

  async function expectConsentRefusal(result: MirrorResult) {
    const thirdParty = await importProduct<Ns>('../src/privacy/third-party-consent.js');
    expect(result.error).toBeInstanceOf(thirdParty.AiConsentStartupError);
    expect((result.error as Error).message).toBe('ai_consent_store_unavailable');
    expect((result.error as { code?: string }).code).toBe('ai_consent_store_unavailable');
    expect((result.error as Error).name).toBe('AiConsentStartupError');
  }
  function expectFetchStub() {
    expect(Reflect.get(ctl.cap.processorService as object, 'fetchImpl')).toBe(ctl.fetchStub);
  }
  function expectNoSentinels(result: MirrorResult, sentinels: string[]) {
    const text = `${(result.error as Error).message}\n${inspect(result.error)}\n${(result.error as Error).stack ?? ''}`;
    for (const s of sentinels) expect(text).not.toContain(s);
  }

  it('M7a production, Firestore constructor throws → ai_consent_store_unavailable (5 attempts, no client)', async () => {
    await precheck();
    ctl.mode = 'firestore_ctor_throw';
    const result = await mirror(FX_PROD_LOCKED);
    await expectConsentRefusal(result);
    expect(result.marker).toBe(1);
    expect(ctl.counts.firestore).toBe(5);
    expect(ctl.counts.googleAuth).toBe(0);
    expect(ctl.counts.jwks).toBe(1);
    expect(ctl.collections).toEqual([]);
    expect((ctl.cap.readingWiring as Ns).firestore).toBeNull();
    expect(ctl.cap.order).toEqual(['readingWiring', 'processorService', 'wireAiConsent', 'buildServer']);
    expectFetchStub();
    expectNoSentinels(result, ['d162-m7-sentinel-secret', 'd162-m7-sentinel-openai']);
    expectNoIoNoNetwork();
  });

  it('M7b production, only collection(aiConsentRecords) throws → ai_consent_store_unavailable', async () => {
    await precheck();
    ctl.mode = 'consent_collection_throw';
    const result = await mirror(FX_PROD_LOCKED);
    await expectConsentRefusal(result);
    expect(ctl.counts.firestore).toBe(1);
    expect(ctl.counts.googleAuth).toBe(1);
    expect(ctl.counts.jwks).toBe(1);
    expect(ctl.collections.filter((c) => c === 'aiConsentRecords')).toHaveLength(1);
    expect(ctl.collections.filter((c) => c === 'billingAccountTags')).toHaveLength(1);
    expectFetchStub();
    expectNoSentinels(result, ['d162-m7-sentinel-secret', 'd162-m7-sentinel-openai']);
    expectNoIoNoNetwork();
  });

  it('M7c production, full buildServer (no listen): consent binding durable and locked; every SDK call mocked; no I/O', async () => {
    await precheck();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const result = await mirror(FX_PROD_LOCKED);
    expect(result.error).toBeNull();
    expect(ctl.cap.order).toEqual(['readingWiring', 'processorService', 'wireAiConsent', 'buildServer']);
    const consent = await importProduct<Ns>('../src/privacy/ai-consent-record.js');
    const thirdParty = await importProduct<Ns>('../src/privacy/third-party-consent.js');
    expect(consent.isDurableAiConsentStore(ctl.cap.aiConsentRecords)).toBe(true);
    const binding = thirdParty.aiConsentBindingOf(ctl.cap.app);
    expect(binding.records).toBe(ctl.cap.aiConsentRecords);
    expect(binding.locked).toBe(true);
    expect((ctl.cap.app as { server: { listening: boolean } }).server.listening).toBe(false);
    // D-197 / E2: exactly ONE client from the WP3 factory for the process
    // (wiring + buildServer share it). The remaining constructions come ONLY
    // from the listed WP4 exception paths (direct `new Firestore`, out of WP3
    // scope, NOT accepted as safe) — same gate target, recorded here so that
    // a new direct path fails this test.
    expect(ctl.firestoreSites.filter((s) => s === 'firestore-client-factory.ts')).toHaveLength(1);
    expect(ctl.firestoreSites.filter((s) => s !== 'firestore-client-factory.ts').sort()).toEqual(WP4_DIRECT_SITES_DURING_BUILD);
    expect(ctl.firestoreArgs).toHaveLength(1 + WP4_DIRECT_SITES_DURING_BUILD.length);
    for (const args of ctl.firestoreArgs) expect(args).toEqual({ projectId: 'oracly-7f613', databaseId: '(default)' });
    for (const args of ctl.storageArgs) expect((args as { projectId?: string }).projectId).toBe('oracly-7f613');
    expect(ctl.counts.io).toBe(0);
    expect(ctl.counts.jwtVerify).toBe(0);
    expect((ctl.fetchStub as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
    expectFetchStub();
    expectNoIoNoNetwork();
    await (ctl.cap.app as { close(): Promise<void> }).close();
    ctl.cap.app = null;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('M7c-pre production, before buildServer (precondition check — NOT a full start control)', async () => {
    await precheck();
    ctl.mode = 'stop_before_build';
    const result = await mirror(FX_PROD_LOCKED);
    expect((result.error as Error).message).toBe('M7C_PRE_STOP');
    expect(ctl.counts.firestore).toBe(1);
    expect(ctl.counts.storage).toBe(0);
    expect(ctl.counts.googleAuth).toBe(1);
    expect(ctl.counts.jwks).toBe(0);
    expect(ctl.collections.filter((c) => c === 'aiConsentRecords')).toHaveLength(1);
    expect(ctl.collections.filter((c) => c === 'billingAccountTags')).toHaveLength(1);
    expect(result.marker).toBe(1);
    const consent = await importProduct<Ns>('../src/privacy/ai-consent-record.js');
    const tarot = await importProduct<Ns>('../src/ai/narrative-tarot-model.js');
    expect(consent.isDurableAiConsentStore(ctl.cap.aiConsentRecords)).toBe(true);
    expect(tarot.isLockedAppEnv((ctl.cap.bsOptions as { config: AppConfig }).config)).toBe(true);
    expect((ctl.cap.bsOptions as { readingProcessor: { hasConsentGate(): boolean } }).readingProcessor.hasConsentGate()).toBe(true);
    expectFetchStub();
    expectNoIoNoNetwork();
  });

  it('M7d Play QA, Firestore constructor throws → ai_consent_store_unavailable', async () => {
    await precheck();
    const fx = await fxQaLocked();
    ctl.mode = 'firestore_ctor_throw';
    const result = await mirror(fx);
    await expectConsentRefusal(result);
    expect(ctl.counts.firestore).toBe(5);
    expect(ctl.counts.storage).toBe(1);
    expect(ctl.counts.googleAuth).toBe(1);
    expect(ctl.counts.jwks).toBe(1);
    expect(ctl.collections).toEqual([]);
    expect((ctl.cap.readingWiring as Ns).firestore).toBeNull();
    expect((ctl.cap.bsOptions as { readingProcessor: unknown }).readingProcessor).toBeUndefined();
    expect(result.marker).toBe(1);
    expectFetchStub();
    expectNoSentinels(result, ['secgate1126', 'oracly-api-qa-runtime', fx.READING_STAGING_BUCKET]);
    expectNoIoNoNetwork();
  });
});

// ---------------------------------------------------------------------------
// helpers (text)
// ---------------------------------------------------------------------------
const SELF = fileURLToPath(import.meta.url);
function readText(pathOrRel: string): string {
  const path = pathOrRel.startsWith('..') ? fileURLToPath(new URL(pathOrRel, import.meta.url)) : pathOrRel;
  return fs.readFileSync(path, 'utf8');
}
function srcFiles(): Array<{ rel: string; text: string }> {
  const root = fileURLToPath(new URL('../src/', import.meta.url));
  const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = dir + (dir.endsWith('\\') || dir.endsWith('/') ? '' : '/') + e.name;
    return e.isDirectory() ? walk(p) : e.name.endsWith('.ts') ? [p] : [];
  });
  return walk(root).map((p) => ({ rel: p.slice(root.length).replace(/\\/g, '/'), text: fs.readFileSync(p, 'utf8') }));
}
/** N2: string-aware comment removal (', ", ` contents kept). */
function stripComments(text: string): string {
  let out = '';
  let i = 0;
  let quote: string | null = null;
  const src = text.replace(/\r\n/g, '\n');
  while (i < src.length) {
    const c = src[i];
    if (quote) {
      out += c;
      if (c === '\\') { out += src[i + 1] ?? ''; i += 2; continue; }
      if (c === quote) quote = null;
      i += 1;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') { quote = c; out += c; i += 1; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i += 1; continue; }
    if (c === '/' && src[i + 1] === '*') { i += 2; while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1; i += 2; continue; }
    out += c;
    i += 1;
  }
  return out;
}
/** N3: remove whitespace outside strings, then trailing commas before } ) ]. */
function canon(text: string): string {
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) {
      out += c;
      if (c === '\\') { out += text[i + 1] ?? ''; i += 1; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') { quote = c; out += c; continue; }
    if (/\s/.test(c)) continue;
    out += c;
  }
  return out.replace(/,([}\])])/g, '$1');
}
function matchingClose(text: string, open: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < text.length; i += 1) {
    const c = text[i];
    if (quote) { if (c === '\\') { i += 1; continue; } if (c === quote) quote = null; continue; }
    if (c === "'" || c === '"' || c === '`') { quote = c; continue; }
    if (c === '(' || c === '{' || c === '[') depth += 1;
    if (c === ')' || c === '}' || c === ']') { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}
function topLevelSplit(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let cur = '';
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) { cur += c; if (c === '\\') { cur += text[i + 1] ?? ''; i += 1; continue; } if (c === quote) quote = null; continue; }
    if (c === "'" || c === '"' || c === '`') { quote = c; cur += c; continue; }
    if (c === '(' || c === '{' || c === '[') depth += 1;
    if (c === ')' || c === '}' || c === ']') depth -= 1;
    if (c === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += c;
  }
  if (cur !== '') parts.push(cur);
  return parts;
}
/**
 * Direct `new Firestore` during buildServer outside the WP3 factory.
 * D-197: 3 (WP4 account-deletion.ts ×2, routes/account-deletion-code.ts ×1),
 * a temporary inventory tripwire (PO D-198). D-198: WP4 moved them to the
 * factory → none; any new direct path makes M7c fail.
 */
const WP4_DIRECT_SITES_DURING_BUILD: string[] = [];
const EXP_RP = [
  'readingWiring.repository', 'readingWiring.readingFlow', 'readingWiring.stagedImageRepository', 'readingWiring.stagedImages',
  'readingWiring.results', 'processorService', 'readingWiring.clock', 'readingWiring.notifier', 'config.readingWorkerStopAfterStaged',
  'readingWiring.providerStages??undefined',
  "{pipelineVersion:'reading-pipeline-r5',interpretationContractVersion:'coffee-palm-contract-v2',promptRulesVersion:'reading-prompts-r4',modelIdentifier:config.openaiModel}",
  'readingWiring.soulmateInputs', 'readingWiring.soulmatePortraits', 'readingWiring.soulmateEntitlement', 'config.openaiImageModel',
  '{config,store:readingWiring.firestore??undefined}',
];
/** d162 EXP_BS (30) + D-186 `appleAccountTokenStore` (index.ts, added after the design) = 31. */
const EXP_BS = [
  'aiConsentRecords:aiConsentRecords??undefined', 'billingAccountTags', 'config', 'logger:true', 'spendGuard',
  'readingOperationRepository:readingWiring.repository', 'readingClock:readingWiring.clock', 'readingWaitPolicy:readingWiring.policy',
  'gemLedger:readingWiring.gemLedger??undefined', 'gemStore:readingWiring.firestore??undefined', 'soulmateEntitlement:readingWiring.soulmateEntitlement',
  'reviewAccessRepository:readingWiring.reviewAccess', 'deepTarotPasses:readingWiring.deepTarotPasses??undefined',
  'freeTextQuotaStore:readingWiring.firestore??undefined', 'ritualQuotaStore:readingWiring.firestore??undefined',
  'lunaAccessStore:readingWiring.firestore??undefined', 'speechGrantStore:readingWiring.firestore??undefined',
  'speechObjectStore:readingWiring.stagedObjectStore', 'readingFlow:readingWiring.readingFlow??undefined',
  'readingOperationInputRepository:readingWiring.inputRepository', 'readingStagedImageRepository:readingWiring.stagedImageRepository',
  'readingStagedObjectStore:readingWiring.stagedObjectStore', 'readingStagedImages:readingWiring.stagedImages',
  'readingTaskScheduler:readingWiring.scheduler', 'readingResults:readingWiring.results??undefined',
  'readingProviderStages:readingWiring.providerStages??undefined', 'readingProcessor',
  'readingNotificationTokens:readingWiring.notificationTokens??undefined', 'readingSoulmatePortraits:readingWiring.soulmatePortraits',
  'fortuneLedger:readingWiring.fortuneLedger', 'appleAccountTokenStore:readingWiring.firestore??undefined',
];

// ---------------------------------------------------------------------------
// G03N — closed-list negative control (file end)
// ---------------------------------------------------------------------------
let realCaptured: Record<string, unknown> = {};
const G03N_INJECTED: Array<[string, unknown]> = [
  ['1', 'zz_unknown_code'], ['2', 'sentinel-value-d162'], ['3', 42], ['4', ''], ['5', 'firestore_target:project_missing'],
];

describe('G03N — closed-list negative control (policy module replaced)', () => {
  afterEach(async () => {
    vi.doUnmock('../src/firestore-target-policy.js');
    vi.resetModules();
    await precheck();
    const policy = await importProduct<Ns>('../src/firestore-target-policy.js');
    expect(vi.isMockFunction(policy.resolveFirestoreTarget)).toBe(false);
    expect(policy.FIRESTORE_TARGET_ERROR_CODES).toHaveLength(36);
    expect(Object.isFrozen(policy.FIRESTORE_TARGET_ERROR_CODES)).toBe(true);
    mAfterEach();
  });
  afterAll(() => {
    for (const [key, value] of Object.entries(ctl.envBackup)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  for (const [n, injected] of G03N_INJECTED) {
    it(`G03N-${n} an unknown / malformed policy code becomes exactly firestore_target:firestore_target_gate_invariant`, async () => {
      await precheck();
      const real = await importProduct<Ns>('../src/firestore-target-policy.js');
      expect(real.FIRESTORE_TARGET_ERROR_CODES).toHaveLength(36);
      expect(vi.isMockFunction(real.resolveFirestoreTarget)).toBe(false);
      realCaptured = { ...real };
      ctl.g03nInjected = Object.freeze({ ok: false, code: injected });
      vi.resetModules();
      vi.doMock('../src/firestore-target-policy.js', () => ({ ...realCaptured, resolveFirestoreTarget: () => ctl.g03nInjected }));
      await precheck();
      const gate = await importProduct<Ns>('../src/firestore-target-startup-gate.js');
      const mocked = await importProduct<Ns>('../src/firestore-target-policy.js');
      expect(mocked.FIRESTORE_TARGET_ERROR_CODES).toBe(realCaptured.FIRESTORE_TARGET_ERROR_CODES);
      const s = gate.readFirestoreEnvSnapshot(FX_PROD_LOCKED);
      let error: unknown = null;
      try {
        gate.assertFirestoreStartupTarget({ snapshot: s, config: {}, recheck: s });
      } catch (e) {
        error = e;
      }
      expect((error as Error).message).toBe('firestore_target:firestore_target_gate_invariant');
      expect(Object.keys(error as object)).toEqual([]);
      expect((error as { cause?: unknown }).cause).toBeUndefined();
      const text = `${inspect(error)}\n${(error as Error).stack ?? ''}`;
      expect(text).not.toContain('sentinel-value-d162');
      expect(text).not.toContain('zz_unknown_code');
      expect(text).not.toContain('project_missing');
      expect(ctl.counts).toEqual({ firestore: 0, storage: 0, googleAuth: 0, oauth2: 0, jwks: 0, jwtVerify: 0, appleClient: 0, appleVerifier: 0, io: 0 });
      expectNoIoNoNetwork();
    });
  }
});
