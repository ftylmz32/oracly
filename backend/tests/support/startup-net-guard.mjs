/**
 * Test-only network guard for child processes (G10E-ENV startup test).
 * Loaded with `node --import <file URL>`. Node-level only: native addons or
 * further child processes can bypass it; this is NOT OS-level isolation.
 *
 * Every connection or name lookup whose target is not loopback (127.0.0.0/8,
 * ::1, localhost) or a local IPC path is refused before it starts, and one
 * fixed marker line `NETGUARD_BLOCKED <kind> <host>` is written to stderr.
 * On load it writes `NETGUARD_ACTIVE` so a test can prove the guard ran.
 */
import dns from 'node:dns';
import { writeSync } from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';

function mark(line) {
  try { writeSync(2, `${line}\n`); } catch { /* stderr closed */ }
}

function isLoopbackHost(host) {
  if (host === undefined || host === null || host === '') return true; // Node defaults to localhost
  const h = String(host).trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  return false;
}

function blockedError(kind, host) {
  const error = new Error(`NETGUARD_BLOCKED ${kind}`);
  error.code = 'ENETGUARD';
  mark(`NETGUARD_BLOCKED ${kind} ${String(host)}`);
  return error;
}

/** Target of Socket#connect(options | port, host | path). */
function connectTarget(args) {
  const first = args[0];
  if (Array.isArray(first)) return connectTarget(first); // internal normalized form
  if (first && typeof first === 'object') {
    if (typeof first.path === 'string') return { ipc: true };
    return { host: first.host ?? first.hostname };
  }
  if (typeof first === 'string' && !/^\d+$/.test(first)) return { ipc: true }; // pipe / socket path
  return { host: typeof args[1] === 'string' ? args[1] : undefined };
}

const originalConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const target = connectTarget(args);
  if (!target.ipc && !isLoopbackHost(target.host)) {
    const error = blockedError('net', target.host);
    process.nextTick(() => this.destroy(error));
    return this;
  }
  return originalConnect.apply(this, args);
};

const originalTlsConnect = tls.connect;
tls.connect = function guardedTlsConnect(...args) {
  const first = args[0];
  const host = first && typeof first === 'object' ? (first.host ?? first.servername) : (typeof args[1] === 'string' ? args[1] : undefined);
  if (!(first && typeof first === 'object' && typeof first.path === 'string') && !isLoopbackHost(host)) {
    throw blockedError('tls', host);
  }
  return originalTlsConnect.apply(this, args);
};

const originalLookup = dns.lookup;
dns.lookup = function guardedLookup(hostname, options, callback) {
  const cb = typeof options === 'function' ? options : callback;
  if (!isLoopbackHost(hostname)) {
    const error = blockedError('dns', hostname);
    if (typeof cb === 'function') process.nextTick(() => cb(error));
    return {};
  }
  return originalLookup.apply(this, arguments);
};

const originalPromiseLookup = dns.promises.lookup;
dns.promises.lookup = function guardedPromiseLookup(hostname, ...rest) {
  if (!isLoopbackHost(hostname)) return Promise.reject(blockedError('dns', hostname));
  return originalPromiseLookup.call(this, hostname, ...rest);
};

mark('NETGUARD_ACTIVE');
