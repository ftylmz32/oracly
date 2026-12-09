/**
 * D-205 — energy ledger data model: document ids, strict parsers, input
 * validation and the consumption order.
 *
 * Parsers are strict and fail closed: a missing field, a non-integer, a
 * negative value, a broken invariant or an identity mismatch raises
 * `corrupt_state`. Nothing is ever masked to zero.
 *
 * No commercial value (pack size, reward size, price, cost per reading)
 * lives here. Amounts are always supplied by trusted server-side callers.
 */
import { createHash } from 'node:crypto';
import { corrupt, EnergyLedgerError } from './energy-ledger-errors.js';

export const ENERGY_BALANCES = 'energyBalances';
export const ENERGY_LOTS = 'energyLots';
export const ENERGY_RESERVATIONS = 'energyReservations';
export const ENERGY_EVENTS = 'energyEvents';
/** D-206 — `{lotId}` pointers of secondary store / SSV ids (no identity field). */
export const ENERGY_SOURCE_ALIASES = 'energySourceAliases';
/**
 * D-210 — energy pack delivery records (field identityKey; store-finish
 * state of one delivered store purchase). Deleted by the owner sweep.
 */
export const ENERGY_STORE_DELIVERIES ='energyPackDeliveries';
/**
 * D-210 — processed store refunds (one per store transaction; NO identity
 * field: lotId pointer + counters only). Kept by the owner sweep.
 */
export const ENERGY_STORE_REFUNDS ='energyPackRefunds';
/**
 * D-210 (R-7) — `{lotId}` tombstones of purchases refunded BEFORE delivery
 * (no identity field). A later credit of that lot → `source_revoked`.
 */
export const ENERGY_REVOKED_SOURCES = 'energyRevokedSources';
/**
 * D-210 (R-3) — processed store notices, id = sha256(notice id) (no identity
 * field): a redelivered notice has no second effect.
 */
export const ENERGY_STORE_NOTICES = 'energyStoreNotices';

/** Balance, reservation, event and alias documents. */
export const ENERGY_SCHEMA_VERSION = 1;
/**
 * D-206 — lot documents: v2 adds `forfeited` and the explicit `ownerRemoved`
 * state (owner-less shell after account deletion). v1 lots are still parsed
 * strictly (no D-205 data was ever written outside tests) and are rewritten
 * as v2 on their next update.
 */
export const LEGACY_LOT_SCHEMA_VERSION = 1;
export const ENERGY_LOT_SCHEMA_VERSION = 2;

/** Technical limits only (not commercial values). */
export const MAX_OPEN_LOTS = 2000;
export const MAX_ALLOCATIONS_PER_RESERVATION = 50;
export const MAX_SOURCE_REF_LENGTH = 512;
export const MAX_IDENTITY_KEY_LENGTH = 512;

/** Sources accepted this round. Purchase and ad reward are distinct lots. */
export const ENERGY_SOURCES = Object.freeze(['purchase', 'ad_reward'] as const);
export type EnergySource = (typeof ENERGY_SOURCES)[number];

/**
 * Consumption order (PO open question A3): lower priority is consumed first;
 * inside a priority class oldest `createdAtMs` first, then `lotId`. This is
 * the single table to change. The priority is copied into the balance
 * `openLots` entry when the lot is created, so a later change of this table
 * only affects newly created lots.
 */
export const ENERGY_CONSUMPTION_PRIORITY: Readonly<Record<EnergySource, number>> = Object.freeze({
  ad_reward: 0,
  purchase: 1,
});

export type ReservationState = 'reserved' | 'committed' | 'released';
const RESERVATION_STATES: ReadonlySet<string> = new Set(['reserved', 'committed', 'released']);

export type OpenLotEntry = { lotId: string; source: EnergySource; priority: number; createdAtMs: number };

export type BalanceDoc = {
  schemaVersion: 1;
  identityKey: string;
  available: number;
  reserved: number;
  openLots: OpenLotEntry[];
  version: number;
  createdAtMs: number;
  updatedAtMs: number;
};

/** Invariant: amount = remaining + reserved + committed + revoked + forfeited (forfeited = 0 while owned). */
export type LotDoc = {
  schemaVersion: 2;
  lotId: string;
  identityKey: string;
  ownerRemoved: false;
  source: EnergySource;
  sourceRefHash: string;
  amount: number;
  remaining: number;
  reserved: number;
  committed: number;
  revoked: number;
  forfeited: number;
  createdAtMs: number;
  updatedAtMs: number;
  expiresAtMs: null;
  pendingRevocation: boolean;
};

/**
 * D-206 — what remains of a lot after its owner's account was deleted. It
 * keeps NO identity and no identity hash: only the transaction-level replay
 * guard (lotId / sourceRefHash) and the financial counters. `lotId` and
 * `sourceRefHash` are unsalted hashes of a store reference — pseudonymous,
 * NOT anonymous.
 */
export type RetiredLotDoc = {
  schemaVersion: 2;
  lotId: string;
  identityKey: null;
  ownerRemoved: true;
  ownerRemovedAtMs: number;
  source: EnergySource;
  sourceRefHash: string;
  amount: number;
  remaining: 0;
  reserved: 0;
  committed: number;
  revoked: number;
  forfeited: number;
  createdAtMs: number;
};

const RETIRED_LOT_KEYS: readonly string[] = Object.freeze([
  'schemaVersion', 'lotId', 'identityKey', 'ownerRemoved', 'ownerRemovedAtMs', 'source', 'sourceRefHash',
  'amount', 'remaining', 'reserved', 'committed', 'revoked', 'forfeited', 'createdAtMs',
].sort());

export type AliasDoc = { schemaVersion: 1; lotId: string; kind: string; createdAtMs: number };

export type Allocation = { lotId: string; amount: number };

export type ReservationDoc = {
  schemaVersion: 1;
  reservationId: string;
  identityKey: string;
  operationId: string;
  amount: number;
  allocations: Allocation[];
  state: ReservationState;
  paramsHash: string;
  reservedAtMs: number;
  settledAtMs: number | null;
};

const HEX64 = /^[a-f0-9]{64}$/;
const OPERATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export const balanceId = (identityKey: string) => sha256(`energy-balance\0${identityKey}`);
export const lotIdFor = (source: EnergySource, sourceRef: string) => sha256(`energy-lot\0${source}\0${sourceRef}`);
export const sourceRefHashFor = (source: EnergySource, sourceRef: string) =>
  sha256(`energy-source-ref\0${source}\0${sourceRef}`);
export const reservationIdFor = (identityKey: string, operationId: string) =>
  sha256(`energy-res\0${identityKey}\0${operationId}`);
export const reservationParamsHash = (identityKey: string, operationId: string, amount: number) =>
  sha256(`energy-res-params\0${identityKey}\0${operationId}\0${amount}`);
export const eventIdFor = (subjectId: string, action: EnergyEventAction) => sha256(`energy-ev\0${subjectId}\0${action}`);
export const aliasIdFor = (kind: string, aliasRef: string) => sha256(`energy-alias\0${kind}\0${aliasRef}`);

/** D-210 adds `revoke` (unused energy of a refunded purchase lot). */
export type EnergyEventAction = 'credit' | 'reserve' | 'commit' | 'release' | 'revoke';

// ---------------------------------------------------------------- input checks

const invalidInput = () => new EnergyLedgerError('invalid_input');

export function requireIdentityKey(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_IDENTITY_KEY_LENGTH) throw invalidInput();
  if (value.includes('\0') || value.trim() !== value) throw invalidInput();
  return value;
}

export function requireAmount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw invalidInput();
  return value;
}

export function requireSource(value: unknown): EnergySource {
  if (typeof value !== 'string' || !(ENERGY_SOURCES as readonly string[]).includes(value)) {
    throw new EnergyLedgerError('invalid_source');
  }
  return value as EnergySource;
}

/** Trimmed, 1..512 characters, no NUL. Only its hash is stored. */
export function requireSourceRef(value: unknown): string {
  if (typeof value !== 'string') throw invalidInput();
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SOURCE_REF_LENGTH || trimmed.includes('\0')) throw invalidInput();
  return trimmed;
}

/**
 * D-206 — a canonical, name-spaced reference built by energy-source.ts
 * (`play\0<package>\0<token>` ...). NUL is the namespace separator here;
 * only its hash is stored.
 */
export function requireCanonicalRef(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_SOURCE_REF_LENGTH * 3) throw invalidInput();
  if (value.trim() !== value) throw invalidInput();
  return value;
}

export function requireOperationId(value: unknown): string {
  if (typeof value !== 'string' || !OPERATION_ID.test(value)) throw invalidInput();
  return value;
}

export function requireReservationId(value: unknown): string {
  if (typeof value !== 'string' || !HEX64.test(value)) throw invalidInput();
  return value;
}

// ---------------------------------------------------------------- parsers

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isPositive = (v: unknown): v is number => isCount(v) && v >= 1;
const isHex = (v: unknown): v is string => typeof v === 'string' && HEX64.test(v);
const isActiveSource = (v: unknown): v is EnergySource =>
  typeof v === 'string' && (ENERGY_SOURCES as readonly string[]).includes(v);

function count(raw: Record<string, unknown>, key: string): number {
  const v = raw[key];
  if (!isCount(v)) throw corrupt();
  return v;
}

function header(raw: Record<string, unknown> | undefined, identityKey: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') throw corrupt();
  if (raw.schemaVersion !== ENERGY_SCHEMA_VERSION) throw corrupt();
  if (raw.identityKey !== identityKey) throw corrupt();
  return raw;
}

export function compareOpenLots(a: OpenLotEntry, b: OpenLotEntry): number {
  if (a.priority !== b.priority) return a.priority - b.priority;
  if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
  return a.lotId < b.lotId ? -1 : a.lotId > b.lotId ? 1 : 0;
}

function parseOpenLots(value: unknown): OpenLotEntry[] {
  if (!Array.isArray(value) || value.length > MAX_OPEN_LOTS) throw corrupt();
  const seen = new Set<string>();
  const out: OpenLotEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') throw corrupt();
    const e = item as Record<string, unknown>;
    if (!isHex(e.lotId) || !isActiveSource(e.source) || !isCount(e.priority) || !isCount(e.createdAtMs)) throw corrupt();
    if (seen.has(e.lotId)) throw corrupt();
    seen.add(e.lotId);
    const entry = { lotId: e.lotId, source: e.source, priority: e.priority, createdAtMs: e.createdAtMs };
    if (out.length > 0 && compareOpenLots(out[out.length - 1], entry) >= 0) throw corrupt();
    out.push(entry);
  }
  return out;
}

/** Missing document → valid empty account (version 0). */
export function parseBalance(raw: Record<string, unknown> | undefined | null, identityKey: string): BalanceDoc {
  if (raw == null) {
    return { schemaVersion: 1, identityKey, available: 0, reserved: 0, openLots: [], version: 0, createdAtMs: 0, updatedAtMs: 0 };
  }
  const r = header(raw, identityKey);
  const balance: BalanceDoc = {
    schemaVersion: 1,
    identityKey,
    available: count(r, 'available'),
    reserved: count(r, 'reserved'),
    openLots: parseOpenLots(r.openLots),
    version: count(r, 'version'),
    createdAtMs: count(r, 'createdAtMs'),
    updatedAtMs: count(r, 'updatedAtMs'),
  };
  if (balance.version < 1) throw corrupt();
  if (!Number.isSafeInteger(balance.available + balance.reserved)) throw corrupt();
  if (balance.openLots.length === 0 && (balance.available !== 0 || balance.reserved !== 0)) throw corrupt();
  return balance;
}

/**
 * Parses an OWNED lot read through a balance / allocation of `identityKey`;
 * a lot of another owner (or an owner-less shell) is corrupt here. Accepts the
 * strict v1 (D-205) and v2 (D-206) layouts and returns the v2 shape.
 */
export function parseLot(raw: Record<string, unknown> | undefined, lotId: string, identityKey: string): LotDoc {
  if (!raw || typeof raw !== 'object') throw corrupt();
  const r = raw;
  if (r.schemaVersion !== LEGACY_LOT_SCHEMA_VERSION && r.schemaVersion !== ENERGY_LOT_SCHEMA_VERSION) throw corrupt();
  if (r.identityKey !== identityKey) throw corrupt();
  if (r.lotId !== lotId || !isActiveSource(r.source) || !isHex(r.sourceRefHash)) throw corrupt();
  if (r.expiresAtMs !== null || typeof r.pendingRevocation !== 'boolean') throw corrupt();
  let forfeited = 0;
  if (r.schemaVersion === ENERGY_LOT_SCHEMA_VERSION) {
    if (r.ownerRemoved !== false) throw corrupt();
    forfeited = count(r, 'forfeited');
    if (forfeited !== 0) throw corrupt();
  } else if ('forfeited' in r || 'ownerRemoved' in r || 'ownerRemovedAtMs' in r) {
    throw corrupt();
  }
  const lot: LotDoc = {
    schemaVersion: 2,
    lotId,
    identityKey,
    ownerRemoved: false,
    source: r.source,
    sourceRefHash: r.sourceRefHash,
    amount: count(r, 'amount'),
    remaining: count(r, 'remaining'),
    reserved: count(r, 'reserved'),
    committed: count(r, 'committed'),
    revoked: count(r, 'revoked'),
    forfeited,
    createdAtMs: count(r, 'createdAtMs'),
    updatedAtMs: count(r, 'updatedAtMs'),
    expiresAtMs: null,
    pendingRevocation: r.pendingRevocation,
  };
  if (lot.amount < 1) throw corrupt();
  if (lot.remaining + lot.reserved + lot.committed + lot.revoked + lot.forfeited !== lot.amount) throw corrupt();
  return lot;
}

/** Strict parser of an owner-less shell: exact key set, no identity, invariant holds. */
export function parseRetiredLot(raw: Record<string, unknown> | undefined, lotId: string): RetiredLotDoc {
  if (!raw || typeof raw !== 'object') throw corrupt();
  const keys = Object.keys(raw).sort();
  if (keys.length !== RETIRED_LOT_KEYS.length || keys.some((k, i) => k !== RETIRED_LOT_KEYS[i])) throw corrupt();
  if (raw.schemaVersion !== ENERGY_LOT_SCHEMA_VERSION || raw.identityKey !== null || raw.ownerRemoved !== true) {
    throw corrupt();
  }
  if (raw.lotId !== lotId || !isActiveSource(raw.source) || !isHex(raw.sourceRefHash)) throw corrupt();
  if (raw.remaining !== 0 || raw.reserved !== 0) throw corrupt();
  const shell: RetiredLotDoc = {
    schemaVersion: 2,
    lotId,
    identityKey: null,
    ownerRemoved: true,
    ownerRemovedAtMs: count(raw, 'ownerRemovedAtMs'),
    source: raw.source,
    sourceRefHash: raw.sourceRefHash,
    amount: count(raw, 'amount'),
    remaining: 0,
    reserved: 0,
    committed: count(raw, 'committed'),
    revoked: count(raw, 'revoked'),
    forfeited: count(raw, 'forfeited'),
    createdAtMs: count(raw, 'createdAtMs'),
  };
  if (shell.amount < 1 || shell.committed + shell.revoked + shell.forfeited !== shell.amount) throw corrupt();
  return shell;
}

/** Owner-less shell of an owned lot: unspent (remaining + reserved) is forfeited. */
export function retireLot(lot: LotDoc, nowMs: number): RetiredLotDoc {
  return {
    schemaVersion: 2,
    lotId: lot.lotId,
    identityKey: null,
    ownerRemoved: true,
    ownerRemovedAtMs: nowMs,
    source: lot.source,
    sourceRefHash: lot.sourceRefHash,
    amount: lot.amount,
    remaining: 0,
    reserved: 0,
    committed: lot.committed,
    revoked: lot.revoked,
    forfeited: lot.forfeited + lot.remaining + lot.reserved,
    createdAtMs: lot.createdAtMs,
  };
}

/**
 * Owner of a stored lot without asserting it (used for
 * `source_owned_by_other`): a string, or null for a strictly valid
 * owner-less shell. Anything else is corrupt.
 */
export function storedLotOwner(raw: Record<string, unknown> | undefined, lotId: string): string | null {
  const owner = raw?.identityKey;
  if (owner === null) {
    parseRetiredLot(raw, lotId);
    return null;
  }
  if (typeof owner !== 'string' || owner.length === 0) throw corrupt();
  return owner;
}

export function parseAlias(raw: Record<string, unknown> | undefined): AliasDoc {
  if (!raw || typeof raw !== 'object') throw corrupt();
  if (raw.schemaVersion !== ENERGY_SCHEMA_VERSION || !isHex(raw.lotId) || typeof raw.kind !== 'string') throw corrupt();
  if ('identityKey' in raw) throw corrupt();
  return { schemaVersion: 1, lotId: raw.lotId, kind: raw.kind, createdAtMs: count(raw, 'createdAtMs') };
}

export function parseReservation(
  raw: Record<string, unknown> | undefined,
  reservationId: string,
  identityKey: string,
): ReservationDoc {
  const r = header(raw, identityKey);
  if (r.reservationId !== reservationId || typeof r.operationId !== 'string' || !OPERATION_ID.test(r.operationId)) {
    throw corrupt();
  }
  if (typeof r.state !== 'string' || !RESERVATION_STATES.has(r.state) || !isHex(r.paramsHash)) throw corrupt();
  if (!isPositive(r.amount) || !isCount(r.reservedAtMs)) throw corrupt();
  const state = r.state as ReservationState;
  const settledAtMs = r.settledAtMs;
  if (state === 'reserved' ? settledAtMs !== null : !isCount(settledAtMs)) throw corrupt();
  if (!Array.isArray(r.allocations) || r.allocations.length === 0) throw corrupt();
  if (r.allocations.length > MAX_ALLOCATIONS_PER_RESERVATION) throw corrupt();
  const seen = new Set<string>();
  let sum = 0;
  const allocations: Allocation[] = [];
  for (const item of r.allocations) {
    if (!item || typeof item !== 'object') throw corrupt();
    const a = item as Record<string, unknown>;
    if (!isHex(a.lotId) || !isPositive(a.amount) || seen.has(a.lotId)) throw corrupt();
    seen.add(a.lotId);
    sum += a.amount;
    allocations.push({ lotId: a.lotId, amount: a.amount });
  }
  if (sum !== r.amount) throw corrupt();
  if (r.paramsHash !== reservationParamsHash(identityKey, r.operationId, r.amount)) throw corrupt();
  return {
    schemaVersion: 1,
    reservationId,
    identityKey,
    operationId: r.operationId,
    amount: r.amount,
    allocations,
    state,
    paramsHash: r.paramsHash,
    reservedAtMs: r.reservedAtMs,
    settledAtMs: state === 'reserved' ? null : (settledAtMs as number),
  };
}

/** Inserts (or keeps) a lot entry in consumption order; never duplicates. */
export function withOpenLot(openLots: OpenLotEntry[], entry: OpenLotEntry): OpenLotEntry[] {
  if (openLots.some((e) => e.lotId === entry.lotId)) return openLots;
  return [...openLots, entry].sort(compareOpenLots);
}

export function openLotEntryOf(lot: LotDoc): OpenLotEntry {
  return { lotId: lot.lotId, source: lot.source, priority: ENERGY_CONSUMPTION_PRIORITY[lot.source], createdAtMs: lot.createdAtMs };
}
