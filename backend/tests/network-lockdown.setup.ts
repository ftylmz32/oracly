/**
 * D-219 — network lockdown for the allowlisted backend unit tests (vitest setupFile).
 *
 * Pinned by a FIXED SHA-256 anchor in backend/vitest.config.ts and by the anchored manifest; it is
 * not imported by any test, so the import-graph scanner never sees it (it legitimately uses
 * `node:module` to re-sync ESM named exports of patched built-ins).
 *
 * Fail-closed: every outbound connection to a NON-LOCAL target throws synchronously (or rejects
 * for fetch) with "ORACLY network lockdown". Allowed: localhost / 127.0.0.0/8 / ::1 and local IPC
 * paths, because in-process servers (Fastify listen on 127.0.0.1, inject helpers) are local only.
 *
 * Covered:
 *  - net.Socket.prototype.connect — the common path for net.connect, tls.connect, http(s).request,
 *    http2.connect, undici (global fetch, WebSocket), gRPC;
 *  - globalThis.fetch (explicit, clearer error before undici);
 *  - dns lookup / lookupService (non-local names) and every dns resolve* / reverse (they query DNS
 *    servers directly), on dns, dns.promises and both Resolver classes;
 *  - dgram send / connect (all blocked).
 * Not covered (residual): native addons or raw handles reached outside these APIs
 * (process.binding is rejected by the preflight scanner, not here); child processes.
 */
import dgram from 'node:dgram';
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';

type AnyFn = (...args: unknown[]) => unknown;

const MARKER = '__oraclyNetworkLockdown';
const g = globalThis as unknown as Record<string, unknown>;

class NetworkLockdownError extends Error {
  constructor(target: string) {
    super(`ORACLY network lockdown: outbound connection to non-local target blocked (${target})`);
    this.name = 'NetworkLockdownError';
  }
}

function isLocalHost(host: unknown): boolean {
  if (host === undefined || host === null) return true; // Node's default target is localhost
  if (typeof host !== 'string') return false;
  const h = host.trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  return false;
}

if (!g[MARKER]) {
  // --- sockets -------------------------------------------------------------------------------
  const originalConnect = net.Socket.prototype.connect as unknown as AnyFn;
  const lockedConnect = function lockedConnect(this: net.Socket, ...args: unknown[]): unknown {
    let first: unknown = args[0];
    if (Array.isArray(first)) first = first[0]; // internal normalized [options, cb]
    let host: unknown;
    let path: unknown;
    if (first !== null && typeof first === 'object') {
      host = (first as { host?: unknown }).host;
      path = (first as { path?: unknown }).path;
    } else if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
      host = typeof args[1] === 'string' ? args[1] : undefined;
    } else if (typeof first === 'string') {
      path = first;
    } else {
      throw new NetworkLockdownError('<unrecognised connect arguments>');
    }
    const isIpc = typeof path === 'string' && path.length > 0;
    if (!isIpc && !isLocalHost(host)) throw new NetworkLockdownError(String(host));
    return originalConnect.apply(this, args);
  };
  net.Socket.prototype.connect = lockedConnect as unknown as typeof net.Socket.prototype.connect;

  // --- fetch ---------------------------------------------------------------------------------
  const originalFetch = globalThis.fetch;
  const lockedFetch = function lockedFetch(input: unknown, init?: unknown): Promise<Response> {
    let url: URL;
    try {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as { url?: unknown })?.url;
      url = new URL(String(raw));
    } catch {
      return Promise.reject(new NetworkLockdownError('<unparsable fetch target>'));
    }
    if ((url.protocol === 'http:' || url.protocol === 'https:') && isLocalHost(url.hostname)) {
      return (originalFetch as unknown as AnyFn)(input, init) as Promise<Response>;
    }
    return Promise.reject(new NetworkLockdownError(url.host || url.protocol));
  };
  g.fetch = lockedFetch;

  // --- dns -----------------------------------------------------------------------------------
  const RESOLVERS = [
    'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr',
    'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTxt', 'reverse',
  ];
  const blockAll = (name: string): AnyFn =>
    function blockedDns(): never {
      throw new NetworkLockdownError(`dns.${name}`);
    };
  const patchLookup = (target: Record<string, unknown>) => {
    const orig = target.lookup as AnyFn | undefined;
    if (typeof orig === 'function') {
      target.lookup = function lockedLookup(this: unknown, hostname: unknown, ...rest: unknown[]) {
        if (!isLocalHost(hostname)) throw new NetworkLockdownError(`dns.lookup ${String(hostname)}`);
        return orig.apply(this, [hostname, ...rest]);
      };
    }
    const origService = target.lookupService as AnyFn | undefined;
    if (typeof origService === 'function') {
      target.lookupService = function lockedLookupService(this: unknown, address: unknown, ...rest: unknown[]) {
        if (!isLocalHost(address)) throw new NetworkLockdownError(`dns.lookupService ${String(address)}`);
        return origService.apply(this, [address, ...rest]);
      };
    }
  };
  const patchResolvers = (target: Record<string, unknown>) => {
    for (const name of RESOLVERS) if (typeof target[name] === 'function') target[name] = blockAll(name);
  };
  const dnsObj = dns as unknown as Record<string, unknown>;
  const dnsPromises = dns.promises as unknown as Record<string, unknown>;
  patchLookup(dnsObj);
  patchLookup(dnsPromises);
  patchResolvers(dnsObj);
  patchResolvers(dnsPromises);
  patchResolvers(dns.Resolver.prototype as unknown as Record<string, unknown>);
  patchResolvers(dns.promises.Resolver.prototype as unknown as Record<string, unknown>);

  // --- dgram ---------------------------------------------------------------------------------
  const dgramProto = dgram.Socket.prototype as unknown as Record<string, unknown>;
  dgramProto.send = blockAll('dgram.send');
  dgramProto.connect = blockAll('dgram.connect');

  // Re-sync ESM named exports (`import { lookup } from 'node:dns'`) with the patched objects.
  syncBuiltinESMExports();

  Object.defineProperty(g, MARKER, {
    value: Object.freeze({ socket: true, fetch: true, dns: true, dgram: true }),
    enumerable: false,
    writable: false,
    configurable: false,
  });
}
