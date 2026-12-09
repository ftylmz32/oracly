/**
 * G10F-ACK-TIMER — the 5 min Premium acknowledge sweep timer in
 * routes/billing.ts is armed whenever the entitlement store is durable, and
 * NODE_ENV=test can no longer switch it off in a locked environment
 * (production / staging). The `ackTimer` seam only replaces HOW the interval
 * is scheduled (fake clock), never WHETHER it is armed.
 *
 * Fakes only: in-memory outbox / repository / rate-limit store, a scripted
 * Play verifier and a fake Cloud Tasks scheduler. No network, no Firestore,
 * no real 5 min wait. Not production evidence.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import type { FastifyBaseLogger } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StaticAppCheckVerifier } from '../src/auth/app-check.js';
import { FirestoreResponseReplayRepository } from '../src/middleware/response-replay-repository.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { buildServer } from '../src/server.js';
import type { AppConfig } from '../src/config.js';
import { InMemoryEntitlementRepository } from '../src/billing/entitlement-repository.js';
import { MemoryPlayAckOutbox, ackJobId } from '../src/billing/premium-play-ack.js';
import type { AckJob } from '../src/billing/premium-play-ack.js';
import type { PremiumAckTaskScheduler } from '../src/billing/premium-ack-wake.js';
import { billingResult } from '../src/billing/types.js';
import type { StoreVerifier } from '../src/billing/types.js';
import {
  PREMIUM_ACK_TIMER_INTERVAL_MS,
  PREMIUM_ACK_TIMER_TICK_REJECTED,
  premiumAckTimerArmed,
  registerBillingRoutes,
} from '../src/routes/billing.js';
import type { PremiumAckTimerScheduler } from '../src/routes/billing.js';
import { MemorySharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { createFakePremiumAckTimer, GrantedAiConsentRecords, testApp, testAppPremiumAckTimer, testConfig, testOnlyNoReviewAccessRoutes } from './helpers.js';

const MONTHLY = 'app.oracly.premium.monthly';

/** Locked configs: entitlementDurableRequired is forced true by config.ts. */
function productionConfig(): AppConfig {
  return testConfig({ APP_ENV: 'production', FIREBASE_PROJECT_ID: 'demo-oracly' });
}
function stagingConfig(): AppConfig {
  return testConfig({ APP_ENV: 'staging', FIREBASE_PROJECT_ID: 'demo-oracly' });
}
function developmentConfig(durable: boolean): AppConfig {
  return testConfig({
    APP_ENV: 'development',
    ORACLY_ENTITLEMENT_DURABLE: durable ? 'true' : 'false',
    FIREBASE_PROJECT_ID: 'demo-oracly',
  });
}

type FakeHandle = { id: number; unrefCalls: number; unref: () => void };

/** Fake scheduler: records every handle, fires ticks on demand. */
function fakeTimer() {
  const live = new Map<number, { tick: () => void; ms: number; handle: FakeHandle }>();
  const created: Array<{ handle: FakeHandle; ms: number }> = [];
  const cleared: unknown[] = [];
  let next = 1;
  const scheduler: PremiumAckTimerScheduler = {
    setInterval(tick, ms) {
      const handle: FakeHandle = { id: next++, unrefCalls: 0, unref() { this.unrefCalls += 1; } };
      live.set(handle.id, { tick, ms, handle });
      created.push({ handle, ms });
      return handle;
    },
    clearInterval(handle) {
      cleared.push(handle);
      live.delete((handle as FakeHandle).id);
    },
  };
  return {
    scheduler,
    live,
    created,
    cleared,
    fire() {
      for (const entry of live.values()) entry.tick();
    },
  };
}

/** Outbox that counts sweep listings; `failNext` makes the next listings throw. */
class ObservedOutbox extends MemoryPlayAckOutbox {
  listings = 0;
  failNext = 0;
  override async listDue(nowMs: number): Promise<AckJob[]> {
    this.listings += 1;
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error('outbox_unavailable');
    }
    return super.listDue(nowMs);
  }
}

function fakeTasks(): PremiumAckTaskScheduler & { calls: number } {
  const tasks = {
    calls: 0,
    async wake() { tasks.calls += 1; return 'scheduled' as const; },
    async recover() { tasks.calls += 1; return 'scheduled' as const; },
  };
  return tasks;
}

function scriptedPlay() {
  const play = { verifyCalls: 0, verifier: null as unknown as StoreVerifier };
  play.verifier = {
    configured: true,
    verify: async () => {
      play.verifyCalls += 1;
      return billingResult('expired', 'subscription_expired');
    },
    acknowledge: async () => ({ ok: false, permanent: false, already: false }),
  };
  return play;
}

async function register(
  config: AppConfig,
  ackTimer?: PremiumAckTimerScheduler,
  loggerInstance?: FastifyBaseLogger,
) {
  const app = loggerInstance ? Fastify({ loggerInstance }) : Fastify();
  const outbox = new ObservedOutbox();
  const play = scriptedPlay();
  await registerBillingRoutes(
    app,
    config,
    { google: play.verifier },
    new InMemoryEntitlementRepository(),
    new MemorySharedWindowStore(),
    undefined,
    { ackTasks: fakeTasks(), ackOutbox: outbox, ...(ackTimer ? { ackTimer } : {}) },
  );
  await app.ready();
  return { app, outbox, play };
}

function dueJob(token: string, now: number): AckJob {
  return {
    id: ackJobId('android', token),
    identityKey: 'uid:timer-owner',
    platform: 'android',
    productId: MONTHLY,
    purchaseToken: token,
    attempts: 0,
    createdAtMs: now,
    nextAttemptAtMs: now,
    status: 'pending',
    lastReason: 'awaiting_ack',
  } as AckJob;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('G10F-ACK-TIMER arm condition', () => {
  it('(a) production + NODE_ENV=test arms the timer', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const config = productionConfig();
    expect(config.entitlementDurableRequired).toBe(true);
    expect(premiumAckTimerArmed(config)).toBe(true);
    const timer = fakeTimer();
    const { app } = await register(config, timer.scheduler);
    expect(timer.created).toHaveLength(1);
    expect(timer.live.size).toBe(1);
    await app.close();
  });

  it('(b) staging + NODE_ENV=test arms the timer', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const config = stagingConfig();
    expect(config.entitlementDurableRequired).toBe(true);
    expect(premiumAckTimerArmed(config)).toBe(true);
    const timer = fakeTimer();
    const { app } = await register(config, timer.scheduler);
    expect(timer.created).toHaveLength(1);
    await app.close();
  });

  it('(c) production + NODE_ENV=production arms the timer (unchanged)', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const config = productionConfig();
    expect(premiumAckTimerArmed(config)).toBe(true);
    const timer = fakeTimer();
    const { app } = await register(config, timer.scheduler);
    expect(timer.created).toHaveLength(1);
    await app.close();
  });

  it('(d) development + durable + NODE_ENV=test does not arm (unlocked convenience)', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const config = developmentConfig(true);
    expect(config.entitlementDurableRequired).toBe(true);
    expect(premiumAckTimerArmed(config)).toBe(false);
    const timer = fakeTimer();
    const { app } = await register(config, timer.scheduler);
    expect(timer.created).toHaveLength(0);
    await app.close();
    expect(timer.cleared).toHaveLength(0);
  });

  it('development + durable + NODE_ENV=production still arms (unchanged)', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    const config = developmentConfig(true);
    expect(premiumAckTimerArmed(config)).toBe(true);
    const timer = fakeTimer();
    const { app } = await register(config, timer.scheduler);
    expect(timer.created).toHaveLength(1);
    await app.close();
  });

  it('(e) entitlementDurableRequired=false never arms, whatever NODE_ENV or APP_ENV', async () => {
    for (const nodeEnv of ['test', 'production', 'development']) {
      vi.stubEnv('NODE_ENV', nodeEnv);
      const dev = developmentConfig(false);
      expect(dev.entitlementDurableRequired).toBe(false);
      expect(premiumAckTimerArmed(dev)).toBe(false);
      // The durable flag alone gates it, even with a locked appEnv.
      const lockedNotDurable = { ...productionConfig(), entitlementDurableRequired: false } as AppConfig;
      expect(premiumAckTimerArmed(lockedNotDurable)).toBe(false);
      const timer = fakeTimer();
      const { app } = await register(dev, timer.scheduler);
      expect(timer.created).toHaveLength(0);
      await app.close();
    }
  });
});

describe('G10F-ACK-TIMER interval, unref and cleanup', () => {
  it('(f) the interval is exactly 300000 ms and the handle is unref\'d', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    expect(PREMIUM_ACK_TIMER_INTERVAL_MS).toBe(300_000);
    const timer = fakeTimer();
    const { app } = await register(productionConfig(), timer.scheduler);
    expect(timer.created.map((c) => c.ms)).toEqual([300_000]);
    expect(timer.created[0]!.handle.unrefCalls).toBe(1);
    await app.close();
  });

  it('(g) onClose clears exactly the created handle', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const timer = fakeTimer();
    const { app } = await register(productionConfig(), timer.scheduler);
    expect(timer.cleared).toHaveLength(0);
    await app.close();
    expect(timer.cleared).toHaveLength(1);
    expect(timer.cleared[0]).toBe(timer.created[0]!.handle);
    expect(timer.live.size).toBe(0);
  });

  it('(h) repeated register/close cycles leave no live handle', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const timer = fakeTimer();
    for (let i = 0; i < 5; i += 1) {
      const config = i % 2 === 0 ? productionConfig() : stagingConfig();
      const { app } = await register(config, timer.scheduler);
      expect(timer.live.size).toBe(1);
      await app.close();
      expect(timer.live.size).toBe(0);
    }
    expect(timer.created).toHaveLength(5);
    expect(timer.cleared).toEqual(timer.created.map((c) => c.handle));
    expect(new Set(timer.created.map((c) => c.handle.id)).size).toBe(5);
  });

  it('default Node scheduler (no seam): production + NODE_ENV=test arms one real interval, onClose clears it', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.useFakeTimers();
    for (let i = 0; i < 3; i += 1) {
      expect(vi.getTimerCount()).toBe(0);
      const { app, outbox } = await register(productionConfig());
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(PREMIUM_ACK_TIMER_INTERVAL_MS - 1);
      expect(outbox.listings).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(outbox.listings).toBe(1));
      await app.close();
      expect(vi.getTimerCount()).toBe(0);
    }
  });
});

describe('G10F-ACK-TIMER tick → existing sweep path', () => {
  it('(i) a tick runs runPremiumAckTimerSweep: due job is reverified with Play and closed', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const timer = fakeTimer();
    const { app, outbox, play } = await register(productionConfig(), timer.scheduler);
    const now = Date.now();
    await outbox.enqueue(dueJob('timer-gate-tok', now - 1_000));
    expect(outbox.listings).toBe(0);
    timer.fire();
    await vi.waitFor(async () => {
      expect(await outbox.get(ackJobId('android', 'timer-gate-tok'))).toMatchObject({ status: 'closed' });
    });
    expect(outbox.listings).toBe(1);
    expect(play.verifyCalls).toBe(1);
    await app.close();
  });

  it('(j) a sweep error does not stop later ticks and causes no unhandled rejection', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const timer = fakeTimer();
      const { app, outbox, play } = await register(productionConfig(), timer.scheduler);
      outbox.failNext = 2;
      timer.fire();
      await vi.waitFor(() => expect(outbox.listings).toBe(1));
      timer.fire();
      await vi.waitFor(() => expect(outbox.listings).toBe(2));
      expect(timer.live.size).toBe(1);
      expect(timer.cleared).toHaveLength(0);
      await outbox.enqueue(dueJob('timer-gate-after-error', Date.now() - 1_000));
      timer.fire();
      await vi.waitFor(async () => {
        expect(await outbox.get(ackJobId('android', 'timer-gate-after-error'))).toMatchObject({ status: 'closed' });
      });
      expect(outbox.listings).toBe(3);
      expect(play.verifyCalls).toBe(1);
      // Let any stray rejection surface before asserting.
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      await app.close();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

/** Counts real (here: vi-faked) Node intervals created at the ack cadence. */
function ackIntervalSpies() {
  const set = vi.spyOn(globalThis, 'setInterval');
  const clear = vi.spyOn(globalThis, 'clearInterval');
  return {
    armed: () => set.mock.calls.filter((call) => call[1] === PREMIUM_ACK_TIMER_INTERVAL_MS).length,
    cleared: () => clear.mock.calls.length,
    restore: () => { set.mockRestore(); clear.mockRestore(); },
  };
}

/** buildServer exactly as the bootstrap does with respect to the ack timer: no premiumAckTimer.
 * G10F-CONSENT-HARDENING: a locked buildServer requires a durable consent store (the bootstrap
 * always passes one), so the fixture store is supplied; the ack timer wiring is unchanged. */
function bootstrapLikeServer(config: AppConfig) {
  return buildServer({
    config,
    aiConsentRecords: new GrantedAiConsentRecords(),
    logger: false,
    appCheck: new StaticAppCheckVerifier('good-token'),
    sharedWindowStore: new MemorySharedWindowStore(),
    responseReplayRepository: new FirestoreResponseReplayRepository(new MemoryDocumentStore()),
    registerReviewAccess: testOnlyNoReviewAccessRoutes,
  });
}

/** backend/src only, recursively, *.ts files only; keys are posix paths relative to src. */
function backendSrcTypeScript(): Map<string, string> {
  const root = fileURLToPath(new URL('../src/', import.meta.url));
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.ts')) {
        out.set(relative(root, full).split(sep).join('/'), readFileSync(full, 'utf8'));
      }
    }
  };
  walk(root);
  return out;
}

/** Block and line comments removed (a `//` preceded by `:` as in URLs is kept). */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** The raw text between `open` and its balanced closing parenthesis. */
function callArgument(source: string, open: string): string {
  const start = source.indexOf(open) + open.length;
  let depth = 1;
  for (let i = start; i < source.length; i += 1) {
    if (source[i] === '(') depth += 1;
    else if (source[i] === ')') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i);
    }
  }
  throw new Error('unbalanced call');
}

describe('G10F-2 bootstrap wiring: the seam is unreachable from index.ts', () => {
  it('index.ts passes no premiumAckTimer / ackTimer to buildServer', () => {
    const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    const calls = [...source.matchAll(/buildServer\(\{([\s\S]*?)\n\}\);/g)];
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]).not.toMatch(/premiumAckTimer|ackTimer/);
    expect(source).not.toMatch(/premiumAckTimer|ackTimer|registerBillingRoutes/);
  });

  it('backend/src (*.ts only): the seam stays in server.ts + routes/billing.ts and only index.ts calls buildServer', () => {
    const files = backendSrcTypeScript();
    expect(files.has('index.ts')).toBe(true);
    expect(files.has('server.ts')).toBe(true);
    expect(files.has('routes/billing.ts')).toBe(true);

    // (a) seam identifiers (substring match, case-sensitive) only in the two wiring files.
    for (const identifier of ['premiumAckTimer', 'ackTimer', 'PremiumAckTimerScheduler']) {
      const holders = [...files].filter(([, text]) => text.includes(identifier)).map(([name]) => name).sort();
      expect(holders.every((name) => name === 'server.ts' || name === 'routes/billing.ts'), identifier).toBe(true);
    }
    const seamHolders = [...files]
      .filter(([, text]) => /premiumAckTimer|ackTimer|PremiumAckTimerScheduler/.test(text))
      .map(([name]) => name)
      .sort();
    expect(seamHolders).toEqual(['routes/billing.ts', 'server.ts']);

    // (b) the test fake and anything under tests/ are never imported by src.
    for (const [name, text] of files) {
      expect(text, name).not.toMatch(/createFakePremiumAckTimer|FakePremiumAckTimer/);
      expect(text, name).not.toMatch(/(?:\bfrom|\bimport\s*\(|\brequire\s*\()\s*['"][^'"]*\btests\//);
    }

    // (c) index.ts: exactly one buildServer( call; its argument has no spread and no seam.
    const index = files.get('index.ts')!;
    expect(index.split('buildServer(').length - 1).toBe(1);
    const argument = callArgument(index, 'buildServer(');
    expect(argument.trimStart().startsWith('{')).toBe(true);
    expect(argument).not.toContain('...');
    expect(argument).not.toMatch(/premiumAckTimer|ackTimer/);

    // (d) no other src file calls buildServer(. Comments are stripped first:
    // reading/production-wiring.ts mentions it only in comments, and
    // server.ts only holds the declaration.
    const callers = [...files]
      .filter(([, text]) => /(?<!function\s)\bbuildServer\(/.test(stripComments(text)))
      .map(([name]) => name);
    expect(callers).toEqual(['index.ts']);
    const wiring = files.get('reading/production-wiring.ts');
    expect(wiring).toBeDefined();
    expect(wiring!).toContain('buildServer(');
    expect(stripComments(wiring!)).not.toContain('buildServer');
    expect(stripComments(files.get('server.ts')!).match(/\bbuildServer\(/g)).toEqual(['buildServer(']);
    expect(stripComments(files.get('server.ts')!)).toMatch(/export async function buildServer\(/);
  });

  for (const [name, make] of [['production', productionConfig], ['staging', stagingConfig]] as const) {
    it(`(a/e) buildServer without the seam, ${name} + NODE_ENV=test: one real 5 min interval, cleared on close`, async () => {
      vi.stubEnv('NODE_ENV', 'test');
      vi.useFakeTimers();
      const spies = ackIntervalSpies();
      try {
        const before = vi.getTimerCount();
        const app = await bootstrapLikeServer(make());
        expect(spies.armed()).toBe(1);
        expect(vi.getTimerCount()).toBe(before + 1);
        const clearedBefore = spies.cleared();
        await app.close();
        expect(spies.cleared()).toBe(clearedBefore + 1);
        expect(vi.getTimerCount()).toBe(before);
      } finally {
        spies.restore();
      }
    });
  }
});

describe('G10F-2 testApp default fake scheduler', () => {
  it('(b) locked + durable: records exactly one setInterval, never fires, clearInterval on close', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.useFakeTimers();
    const spies = ackIntervalSpies();
    try {
      const config = productionConfig();
      expect(config.entitlementDurableRequired).toBe(true);
      const app = await testApp(config);
      const fake = testAppPremiumAckTimer(app)!;
      expect(fake).toBeDefined();
      expect(fake.created.map((c) => c.ms)).toEqual([PREMIUM_ACK_TIMER_INTERVAL_MS]);
      expect(fake.live.size).toBe(1);
      // (c) no real ack interval exists; time passing cannot run a tick.
      expect(spies.armed()).toBe(0);
      await vi.advanceTimersByTimeAsync(3 * PREMIUM_ACK_TIMER_INTERVAL_MS);
      expect(spies.armed()).toBe(0);
      expect(fake.cleared).toHaveLength(0);
      await app.close();
      expect(fake.cleared).toEqual([fake.created[0]!.handle]);
      expect(fake.live.size).toBe(0);
    } finally {
      spies.restore();
    }
  });

  it('(c) staging testApp under fake timers adds no ack timer to the clock', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.useFakeTimers();
    const spies = ackIntervalSpies();
    try {
      const app = await testApp(stagingConfig());
      expect(spies.armed()).toBe(0);
      expect(testAppPremiumAckTimer(app)!.created).toHaveLength(1);
      await app.close();
      expect(spies.armed()).toBe(0);
    } finally {
      spies.restore();
    }
  });

  it('the factory fires only through fire(), never through time', async () => {
    vi.useFakeTimers();
    const fake = createFakePremiumAckTimer();
    let ticks = 0;
    const handle = fake.scheduler.setInterval(() => { ticks += 1; }, PREMIUM_ACK_TIMER_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(10 * PREMIUM_ACK_TIMER_INTERVAL_MS);
    expect(ticks).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    fake.fire();
    expect(ticks).toBe(1);
    fake.scheduler.clearInterval(handle);
    fake.fire();
    expect(ticks).toBe(1);
  });

  it('an unlocked testApp (development, not durable) arms nothing', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const app = await testApp(testConfig());
    expect(testAppPremiumAckTimer(app)!.created).toHaveLength(0);
    await app.close();
  });

  it('(d) repeated testApp build/close leaves no live handle and no real ack interval', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    vi.useFakeTimers();
    const spies = ackIntervalSpies();
    try {
      const before = vi.getTimerCount();
      for (let i = 0; i < 4; i += 1) {
        const app = await testApp(i % 2 === 0 ? productionConfig() : stagingConfig());
        const fake = testAppPremiumAckTimer(app)!;
        expect(fake.live.size).toBe(1);
        await app.close();
        expect(fake.live.size).toBe(0);
        expect(fake.cleared).toHaveLength(1);
      }
      expect(spies.armed()).toBe(0);
      expect(vi.getTimerCount()).toBe(before);
    } finally {
      spies.restore();
    }
  });

  it('a caller-supplied scheduler replaces the default', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const own = createFakePremiumAckTimer();
    const app = await testApp(productionConfig(), undefined, { premiumAckTimer: own.scheduler });
    expect(testAppPremiumAckTimer(app)).toBeUndefined();
    expect(own.created).toHaveLength(1);
    await app.close();
    expect(own.live.size).toBe(0);
  });
});

describe('G10F-2 tick rejection is caught at the call site', () => {
  it('(f) a failing logger inside the sweep catch → one fixed ERROR, no unhandled rejection, next tick still runs', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const errors: Array<{ obj: unknown; msg: unknown }> = [];
    const logger = {
      level: 'info',
      info() {},
      debug() {},
      trace() {},
      fatal() {},
      silent() {},
      warn() { throw new Error('log_sink_down'); },
      error(obj: unknown, msg?: unknown) { errors.push({ obj, msg }); },
      child() { return logger; },
    } as unknown as FastifyBaseLogger;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const timer = fakeTimer();
      const { app, outbox } = await register(productionConfig(), timer.scheduler, logger);
      await outbox.enqueue(dueJob('tick-reject-secret-token', Date.now() - 1_000));
      outbox.failNext = 1;
      timer.fire();
      await vi.waitFor(() => expect(errors.filter((e) => e.msg === PREMIUM_ACK_TIMER_TICK_REJECTED)).toHaveLength(1));
      const record = errors.find((e) => e.msg === PREMIUM_ACK_TIMER_TICK_REJECTED)!;
      expect(record.obj).toEqual({
        operation: 'premium_ack_sweep_timer',
        severity: 'ERROR',
        errorCode: PREMIUM_ACK_TIMER_TICK_REJECTED,
      });
      expect(JSON.stringify(errors)).not.toContain('tick-reject-secret-token');
      expect(JSON.stringify(errors)).not.toContain('log_sink_down');
      // Retry: the interval stays armed and the next tick sweeps again.
      expect(timer.live.size).toBe(1);
      timer.fire();
      await vi.waitFor(() => expect(outbox.listings).toBe(2));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      await app.close();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('(f2) warn AND error both throw → the inner catch swallows it, no unhandled rejection, next tick still runs', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const attempted: Array<{ level: string; args: unknown[] }> = [];
    const logger = {
      level: 'info',
      info() {},
      debug() {},
      trace() {},
      fatal() {},
      silent() {},
      warn(...args: unknown[]) { attempted.push({ level: 'warn', args }); throw new Error('warn_sink_down'); },
      error(...args: unknown[]) { attempted.push({ level: 'error', args }); throw new Error('error_sink_down'); },
      child() { return logger; },
    } as unknown as FastifyBaseLogger;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const timer = fakeTimer();
      const { app, outbox, play } = await register(productionConfig(), timer.scheduler, logger);
      await outbox.enqueue(dueJob('both-loggers-down-secret-token', Date.now() - 1_000));
      outbox.failNext = 1;
      timer.fire();
      await vi.waitFor(() => expect(
        attempted.filter((a) => a.level === 'error' && a.args[1] === PREMIUM_ACK_TIMER_TICK_REJECTED),
      ).toHaveLength(1));
      const record = attempted.find((a) => a.level === 'error' && a.args[1] === PREMIUM_ACK_TIMER_TICK_REJECTED)!;
      expect(record.args[0]).toEqual({
        operation: 'premium_ack_sweep_timer',
        severity: 'ERROR',
        errorCode: PREMIUM_ACK_TIMER_TICK_REJECTED,
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      // Retry: the interval stays armed; the next tick sweeps and closes the due job.
      expect(timer.live.size).toBe(1);
      expect(timer.cleared).toHaveLength(0);
      timer.fire();
      await vi.waitFor(async () => {
        expect(await outbox.get(ackJobId('android', 'both-loggers-down-secret-token'))).toMatchObject({ status: 'closed' });
      });
      expect(outbox.listings).toBe(2);
      expect(play.verifyCalls).toBe(1);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      // Nothing handed to the ERROR logger carries the token or a raw error message.
      const errorPayloads = JSON.stringify(attempted.filter((a) => a.level === 'error').map((a) => a.args));
      expect(errorPayloads).not.toContain('both-loggers-down-secret-token');
      expect(errorPayloads).not.toContain('outbox_unavailable');
      expect(errorPayloads).not.toContain('sink_down');
      await app.close();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
