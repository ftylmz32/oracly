/**
 * D-207 — spend orchestrator data model: collections, deterministic ids,
 * error contract, strict parsers and client-input validation.
 *
 * No commercial value (cost per reading, pack size, free-right count) lives
 * here. Costs come from a server cost table injected by the caller.
 */
import { createHash } from 'node:crypto';
import { findAccountDeletedError } from '../../account/deletion-barrier.js';
import { EnergyLedgerError } from '../energy-ledger-errors.js';

export const SPEND_DECISIONS = 'spendDecisions';
export const SPEND_EVENTS = 'spendEvents';
export const SPEND_RECOVERIES = 'spendRecoveries';
export const FREE_FIRST_READING = 'freeFirstReading';
export const WEEKLY_FREE_READING = 'weeklyFreeReading';

/** Identity-free per-day counters of free readings (D-208 global cap). */
export const FREE_READING_DAY_COUNTERS = 'freeReadingDailyCounters';

/** Free-right / recovery / counter documents. */
export const SPEND_SCHEMA_VERSION = 1;
/** D-208: decisions carry the server-side operation binding (v1 decisions are refused). */
export const DECISION_SCHEMA_VERSION = 2;

export const SPEND_KINDS = Object.freeze(['first_free', 'weekly_free', 'protected', 'energy'] as const);
export type SpendKind = (typeof SPEND_KINDS)[number];

export const PROTECTED_ADAPTER_IDS = Object.freeze(['fortune_pack', 'reading_commerce', 'deep_tarot_pass'] as const);
export type ProtectedAdapterId = (typeof PROTECTED_ADAPTER_IDS)[number];

export type DecisionState = 'reserved' | 'committed' | 'released' | 'held_unknown';
const DECISION_STATES: ReadonlySet<string> = new Set(['reserved', 'committed', 'released', 'held_unknown']);

export type SpendEventAction =
  | 'reserve' | 'commit' | 'release' | 'hold' | 'resolve_consume' | 'resolve_refund'
  /** D-213 PO-4: the decision follows a final fortune-ledger outcome. */
  | 'sync_commit' | 'sync_release'
  /** D-213 PO-5 (b): operator-run controlled refund of a still-unknown held decision. */
  | 'controlled_refund';
export type HeldResolution = 'consume' | 'refund' | 'unknown';

export type DecisionDoc = {
  schemaVersion: 2;
  decisionId: string;
  identityKey: string;
  operationId: string;
  /** Orchestrator kind, derived on the server from the bound reading operation. */
  readingKind: string;
  /** `readingType` of the bound operation at reservation (D-208 §3). */
  operationKindAtReserve: string;
  /** Document id of the bound `readingOperations` document (== operationId). */
  operationDocId: string;
  kind: SpendKind;
  adapterId: ProtectedAdapterId | null;
  ref: string;
  weekKey: string | null;
  state: DecisionState;
  paramsHash: string;
  createdAtMs: number;
  settledAtMs: number | null;
  heldAtMs: number | null;
  /**
   * D-211 F4 — additive, written only when set: the decision is settled by the
   * reading-flow settlement (ready / failed transition in the same
   * transaction); the user-port commit refuses it (`settled_by_reading_flow`).
   * Absent on every D-207..D-210 decision (user-port behaviour unchanged).
   */
  settlement?: 'reading_flow';
};

export type FreeRightState = 'reserved' | 'consumed';

export type FreeRightDoc = {
  schemaVersion: 1;
  identityKey: string;
  state: FreeRightState;
  operationId: string;
  decisionId: string;
  updatedAtMs: number;
  /** Only on weekly documents. */
  weekKey?: string;
};

export const SPEND_ERROR_CODES = Object.freeze([
  'invalid_input',
  'invalid_source',
  'replay_mismatch',
  'no_spend_source',
  'insufficient_energy',
  'not_found',
  'reservation_committed',
  'reservation_released',
  /** commit / release of a decision parked as held_unknown (only a future, approved operator boundary may settle it). */
  'reservation_held',
  /** Held resolution on a decision that is not held_unknown (operator path closed, D-208). */
  'not_held',
  'corrupt_state',
  /** The bound reading operation has no orchestrator kind (D-208: never guessed). */
  'unsupported_reading',
  /**
   * D-210 §6: a coffee operation without SAFE, server-persisted kind evidence
   * (retired four-view, legacy / V2, or no evidence source configured) is
   * refused, fail closed. Never mapped by history.
   */
  'unsupported_kind',
  /**
   * D-210 F4: a `fortune_pack` decision is committed ONLY by the reading-flow
   * settlement (same transaction as the ledger consume + operation ready);
   * the user-port commit refuses it.
   */
  'settled_by_reading_flow',
  /** D-210 held: an operator step without a valid operator authority (e.g. a user identity). */
  'operator_not_authorized',
  /** The bound reading operation is not in a state that allows this spend step. */
  'invalid_state',
  /**
   * D-209 C: the bound reading operation no longer exists (TTL / deleted)
   * while the decision was still `reserved`. The decision is parked as
   * `held_unknown` (no automatic refund, no automatic consumption); only
   * verifiable reconciliation evidence settles it.
   */
  'operation_gone',
  /** D-213: hold / ledger sync / controlled refund outside its scope (energy, fortune_pack); nothing written. */
  'out_of_scope',
  /** D-213 PO-5 (b): the 5-day evidence window of the durable held record has not ended (server time). */
  'evidence_window_open',
  /** D-213 PO-5 (b): live evidence is delivered / not_delivered — the normal settlement applies, never the exception. */
  'evidence_not_unknown',
  /** D-213: a held decision without its open durable review record (`spendHeldReviews`). */
  'held_record_missing',
  /** D-213: the operation is closed by its E-07 fence (controlled refund); no hold / commit. */
  'operation_closed',
  'capacity_exceeded',
  'adapters_not_configured',
  'not_configured',
  /** D-209 B: a test-only construction / mint path used outside the local test runner context. */
  'test_factory_not_allowed',
  'unavailable',
] as const);
export type SpendErrorCode = (typeof SPEND_ERROR_CODES)[number];

export class SpendError extends Error {
  constructor(
    readonly code: SpendErrorCode,
    cause?: unknown,
  ) {
    super(code, cause instanceof Error ? { cause } : undefined);
    this.name = 'SpendError';
  }
}

export const spendCorrupt = () => new SpendError('corrupt_state');

/** Same names `config.ts` treats as locked (production / staging). */
const LOCKED_APP_ENV_NAMES: ReadonlySet<string> = new Set(['production', 'prod', 'staging', 'stage']);

/**
 * D-209 B — runtime boundary of every test-only path of the spend
 * orchestrator (synthetic factory, adapter minting without a registered
 * issuer, unregistered stand-in adapters). Read from the PROCESS environment,
 * never from a caller object. Identical rule to the (module-private)
 * `energyTestContextActive` of energy-source.ts, which is not exported and is
 * not changed here; a drift test pins both against the same stubs:
 *  - not on Cloud Run (`K_SERVICE` empty — Cloud Run always sets it);
 *  - the app environment (`APP_ENV ?? NODE_ENV`) is not a locked name;
 *  - the vitest runner flag (`VITEST === 'true'`).
 * Production and the Play QA service (locked app environment) never satisfy it.
 */
export function spendTestContextActive(): boolean {
  const env = process.env;
  if ((env.K_SERVICE ?? '').trim() !== '') return false;
  const appEnv = (env.APP_ENV ?? env.NODE_ENV ?? '').trim().toLowerCase();
  if (LOCKED_APP_ENV_NAMES.has(appEnv)) return false;
  return env.VITEST === 'true';
}

/** Same mapping principle as the energy ledger: typed codes pass, the rest is `unavailable`. */
export function toSpendFailure(error: unknown): Error {
  if (error instanceof SpendError) return error;
  const deleted = findAccountDeletedError(error);
  if (deleted) return deleted;
  if (error instanceof EnergyLedgerError) {
    const code = error.code as string;
    if ((SPEND_ERROR_CODES as readonly string[]).includes(code)) return new SpendError(code as SpendErrorCode, error);
    return new SpendError(code === 'invalid_source' ? 'invalid_source' : 'unavailable', error);
  }
  return new SpendError('unavailable', error);
}

// ---------------------------------------------------------------- ids

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export const decisionIdFor = (identityKey: string, operationId: string) =>
  sha256(`spend-decision\0${identityKey}\0${operationId}`);
export const spendEventIdFor = (decisionId: string, action: SpendEventAction) =>
  sha256(`spend-event\0${decisionId}\0${action}`);
export const firstFreeIdFor = (identityKey: string) => sha256(`free-first\0${identityKey}`);
export const weeklyFreeIdFor = (identityKey: string, weekKey: string) =>
  sha256(`weekly-free\0${identityKey}\0${weekKey}`);
/** D-208: the server-derived orchestrator kind AND the operation's own type are both bound. */
export const decisionParamsHash = (
  identityKey: string,
  operationId: string,
  readingKind: string,
  operationKind: string,
  costTableVersion: string,
) => sha256(`spend-params\0v2\0${identityKey}\0${operationId}\0${readingKind}\0${operationKind}\0${costTableVersion}`);

// ---------------------------------------------------------------- input checks

const HEX64 = /^[a-f0-9]{64}$/;
/** Ids stored on free-right documents (format of the legacy D-207 tests kept for parsing). */
const OPERATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
/** Server-created reading operation id (same format as operation-model `isOperationId`). */
const READING_OPERATION_ID = /^[a-f0-9]{32}$/;
const READING_KIND = /^[a-z][a-z0-9_]{0,31}$/;
const WEEK_KEY = /^W\d{4}-\d{2}-\d{2}$/;
const MAX_IDENTITY_KEY_LENGTH = 512;
const CLIENT_KEYS: ReadonlySet<string> = new Set(['operationId']);

export const invalidInput = () => new SpendError('invalid_input');

export function requireIdentityKey(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_IDENTITY_KEY_LENGTH) throw invalidInput();
  if (value.includes('\0') || value.trim() !== value) throw invalidInput();
  return value;
}

/** A server-created reading operation id (32 lowercase hex). */
export function requireOperationId(value: unknown): string {
  if (typeof value !== 'string' || !READING_OPERATION_ID.test(value)) throw invalidInput();
  return value;
}

/**
 * Client request body: exactly `{ operationId }` (D-208 §3). The reading kind
 * is NEVER taken from the client: it is derived on the server from the bound
 * reading operation. Any other field (readingKind, source, kind, amount,
 * adapterId ...) is refused, never ignored.
 */
export function parseClientSpendRequest(body: unknown): { operationId: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalidInput();
  const proto = Object.getPrototypeOf(body);
  if (proto !== Object.prototype && proto !== null) throw invalidInput();
  const keys = Reflect.ownKeys(body);
  if (keys.length !== CLIENT_KEYS.size || keys.some((k) => typeof k !== 'string' || !CLIENT_KEYS.has(k))) {
    throw invalidInput();
  }
  const raw = body as Record<string, unknown>;
  return { operationId: requireOperationId(raw.operationId) };
}

// ---------------------------------------------------------------- parsers

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isHex = (v: unknown): v is string => typeof v === 'string' && HEX64.test(v);

export function parseDecision(raw: Record<string, unknown> | undefined, decisionId: string, identityKey: string): DecisionDoc {
  if (!raw || typeof raw !== 'object') throw spendCorrupt();
  if (raw.schemaVersion !== DECISION_SCHEMA_VERSION || raw.decisionId !== decisionId || raw.identityKey !== identityKey) {
    throw spendCorrupt();
  }
  if (typeof raw.operationId !== 'string' || !READING_OPERATION_ID.test(raw.operationId)) throw spendCorrupt();
  if (decisionIdFor(identityKey, raw.operationId) !== decisionId) throw spendCorrupt();
  if (typeof raw.readingKind !== 'string' || !READING_KIND.test(raw.readingKind)) throw spendCorrupt();
  if (typeof raw.operationKindAtReserve !== 'string' || !READING_KIND.test(raw.operationKindAtReserve)) throw spendCorrupt();
  if (raw.operationDocId !== raw.operationId) throw spendCorrupt();
  if (typeof raw.kind !== 'string' || !(SPEND_KINDS as readonly string[]).includes(raw.kind)) throw spendCorrupt();
  const kind = raw.kind as SpendKind;
  if (typeof raw.state !== 'string' || !DECISION_STATES.has(raw.state)) throw spendCorrupt();
  const state = raw.state as DecisionState;
  if (!isHex(raw.paramsHash) || !isCount(raw.createdAtMs)) throw spendCorrupt();
  if (typeof raw.ref !== 'string' || raw.ref.length === 0) throw spendCorrupt();
  // adapterId only for protected, weekKey only for weekly.
  const adapterId = raw.adapterId;
  if (kind === 'protected') {
    if (typeof adapterId !== 'string' || !(PROTECTED_ADAPTER_IDS as readonly string[]).includes(adapterId)) throw spendCorrupt();
  } else if (adapterId !== null) {
    throw spendCorrupt();
  }
  const weekKey = raw.weekKey;
  if (kind === 'weekly_free') {
    if (typeof weekKey !== 'string' || !WEEK_KEY.test(weekKey)) throw spendCorrupt();
    if (raw.ref !== weeklyFreeIdFor(identityKey, weekKey)) throw spendCorrupt();
  } else if (weekKey !== null) {
    throw spendCorrupt();
  }
  if (kind === 'first_free' && raw.ref !== firstFreeIdFor(identityKey)) throw spendCorrupt();
  if (kind === 'energy' && !isHex(raw.ref)) throw spendCorrupt();
  const settledAtMs = raw.settledAtMs;
  const heldAtMs = raw.heldAtMs;
  if (state === 'committed' || state === 'released' ? !isCount(settledAtMs) : settledAtMs !== null) throw spendCorrupt();
  if (heldAtMs !== null && !isCount(heldAtMs)) throw spendCorrupt();
  if (state === 'held_unknown' && heldAtMs === null) throw spendCorrupt();
  if (raw.settlement !== undefined && raw.settlement !== 'reading_flow') throw spendCorrupt();
  return {
    schemaVersion: 2,
    decisionId,
    identityKey,
    operationId: raw.operationId,
    readingKind: raw.readingKind,
    operationKindAtReserve: raw.operationKindAtReserve,
    operationDocId: raw.operationId,
    kind,
    adapterId: kind === 'protected' ? (adapterId as ProtectedAdapterId) : null,
    ref: raw.ref,
    weekKey: kind === 'weekly_free' ? (weekKey as string) : null,
    state,
    paramsHash: raw.paramsHash,
    createdAtMs: raw.createdAtMs,
    settledAtMs: (settledAtMs as number | null),
    heldAtMs: (heldAtMs as number | null),
    ...(raw.settlement === 'reading_flow' ? { settlement: 'reading_flow' as const } : {}),
  };
}

/** Strict parser of a first-free / weekly document; `weekKey` set → weekly. */
export function parseFreeRight(
  raw: Record<string, unknown> | undefined,
  identityKey: string,
  weekKey: string | null,
): FreeRightDoc {
  if (!raw || typeof raw !== 'object') throw spendCorrupt();
  if (raw.schemaVersion !== SPEND_SCHEMA_VERSION || raw.identityKey !== identityKey) throw spendCorrupt();
  if (raw.state !== 'reserved' && raw.state !== 'consumed') throw spendCorrupt();
  if (typeof raw.operationId !== 'string' || !OPERATION_ID.test(raw.operationId)) throw spendCorrupt();
  if (!isHex(raw.decisionId) || !isCount(raw.updatedAtMs)) throw spendCorrupt();
  if (weekKey === null ? 'weekKey' in raw : raw.weekKey !== weekKey) throw spendCorrupt();
  const doc: FreeRightDoc = {
    schemaVersion: 1,
    identityKey,
    state: raw.state,
    operationId: raw.operationId,
    decisionId: raw.decisionId,
    updatedAtMs: raw.updatedAtMs,
  };
  if (weekKey !== null) doc.weekKey = weekKey;
  return doc;
}

export type RecoveryDoc = {
  schemaVersion: 1;
  decisionId: string;
  identityKey: string;
  resolution: 'consume' | 'refund';
  /** D-213 PO-4: a ledger sync may also close a still `reserved` decision. */
  previousState: 'held_unknown' | 'reserved';
  resolvedAtMs: number;
};

/** D-213 PO-4: final fortune-ledger outcome a decision followed. */
export type LedgerDisposition = 'consumed' | 'refunded' | 'revoked' | 'fenced';
const LEDGER_DISPOSITIONS: ReadonlySet<string> = new Set(['consumed', 'refunded', 'revoked', 'fenced']);

/**
 * D-210 — how a held decision was settled (additive fields of the recovery
 * document; `parseRecovery` keeps accepting documents without them):
 *  - `evidence`: server-persisted evidence (`held-evidence.ts`);
 *  - `operator`: a recorded manual decision (operator id + mandatory reason);
 *  - D-213 `ledger_sync`: the decision followed a final fortune-ledger outcome (PO-4);
 *  - D-213 `controlled_refund`: PO-5 (b) policy exception (operator id, free-text
 *    reason — kept ONLY here, on the owner-bound recovery — and the evidence basis).
 */
export type RecoveryVia =
  | Readonly<{ via: 'evidence' }>
  | Readonly<{ via: 'operator'; operatorId: string; reason: string; evidenceBasis: string }>
  | Readonly<{ via: 'ledger_sync'; ledgerDisposition: LedgerDisposition }>
  | Readonly<{ via: 'controlled_refund'; operatorId: string; reason: string; evidenceBasis: string }>;

/** Additive recovery fields; null for a legacy recovery document. */
export function recoveryViaOf(raw: Record<string, unknown> | undefined): RecoveryVia | null {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.via === 'evidence') return { via: 'evidence' };
  if ((raw.via === 'operator' || raw.via === 'controlled_refund') && typeof raw.operatorId === 'string'
    && typeof raw.reason === 'string' && typeof raw.evidenceBasis === 'string') {
    return { via: raw.via, operatorId: raw.operatorId, reason: raw.reason, evidenceBasis: raw.evidenceBasis };
  }
  if (raw.via === 'ledger_sync' && typeof raw.ledgerDisposition === 'string' && LEDGER_DISPOSITIONS.has(raw.ledgerDisposition)) {
    return { via: 'ledger_sync', ledgerDisposition: raw.ledgerDisposition as LedgerDisposition };
  }
  return null;
}

export function parseRecovery(raw: Record<string, unknown> | undefined, decisionId: string, identityKey: string): RecoveryDoc {
  if (!raw || typeof raw !== 'object') throw spendCorrupt();
  if (raw.schemaVersion !== SPEND_SCHEMA_VERSION || raw.decisionId !== decisionId || raw.identityKey !== identityKey) {
    throw spendCorrupt();
  }
  if (raw.resolution !== 'consume' && raw.resolution !== 'refund') throw spendCorrupt();
  if (!isCount(raw.resolvedAtMs)) throw spendCorrupt();
  // `reserved` only on a D-213 ledger-sync recovery; every other recovery closes a held decision.
  const previousState = raw.previousState;
  if (previousState !== 'held_unknown' && !(previousState === 'reserved' && raw.via === 'ledger_sync')) throw spendCorrupt();
  return {
    schemaVersion: 1, decisionId, identityKey, resolution: raw.resolution,
    previousState, resolvedAtMs: raw.resolvedAtMs,
  };
}
