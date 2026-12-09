/**
 * D-207 — contract for "existing protected rights" (fortune packs, the older
 * reading-commerce entitlements, Deep Tarot passes) as a spend source of the
 * orchestrator (PO §3 priority 3).
 *
 * THIS ROUND: interface + an in-memory SYNTHETIC adapter only. No adapter for
 * a real economy mechanism exists; existing balances / collections are never
 * read or written from here. A real adapter will be added IN THIS MODULE
 * later (PO decision), because results are minted module-privately:
 *
 *  - `prepareReserve` / `prepareSettle` only READ inside the orchestrator's
 *    transaction and return their writes as `apply()`;
 *  - every result is frozen and recorded in a module-private `WeakSet`; the
 *    orchestrator accepts only recorded results (`invalid_source` otherwise).
 *    A hand-built `{ holdRef, apply }`, a spread copy or a cast is refused.
 *
 * D-209 B (runtime, not only static): every minted result is bound to the
 * adapter object it was minted for; real adapter classes register once
 * (`registerAdapterClass`) and only their direct instances may mint or be
 * used by the production factory outside the local test runner context. The
 * synthetic adapter and issuer-less minting exist only inside that context.
 */
import type {
  FirestoreDocRefLike,
  FirestoreLike,
  FirestoreTransactionLike,
} from '../../billing/entitlement-repository.js';
import {
  PROTECTED_ADAPTER_IDS,
  sha256,
  SpendError,
  spendCorrupt,
  spendTestContextActive,
  type ProtectedAdapterId,
} from './spend-decision-model.js';

export type ProtectedReserveInput = {
  identityKey: string;
  operationId: string;
  readingKind: string;
  decisionId: string;
  nowMs: number;
};

export type ProtectedSettleInput = ProtectedReserveInput & { holdRef: string; action: 'commit' | 'release' };

export type ProtectedHold = { readonly holdRef: string; apply(): void };
export type ProtectedSettle = { apply(): void };

export interface ProtectedRightAdapter {
  readonly adapterId: ProtectedAdapterId;
  /** True for test doubles; the production factory refuses them. */
  readonly synthetic?: boolean;
  supports(readingKind: string): boolean;
  /** Reads only. `null` → this owner holds no usable right of this kind. */
  prepareReserve(tx: FirestoreTransactionLike, input: ProtectedReserveInput): Promise<ProtectedHold | null>;
  /** Reads only. Must fail (never no-op) when the hold does not exist. */
  prepareSettle(tx: FirestoreTransactionLike, input: ProtectedSettleInput): Promise<ProtectedSettle>;
  /** Read-only view (outside any transaction) of the usable units. */
  getHolding(identityKey: string, readingKind: string): Promise<number>;
}

/**
 * Proposed order of protected adapters per reading kind (PO decision open).
 * Only used when the caller does not pass an explicit order.
 */
export const PROPOSED_PROTECTED_ORDER: Readonly<Record<string, readonly ProtectedAdapterId[]>> = Object.freeze({
  coffee: Object.freeze(['fortune_pack', 'reading_commerce'] as const),
  tarot: Object.freeze(['deep_tarot_pass'] as const),
});

const issued = new WeakSet<object>();
/**
 * D-209 B: the adapter object each result was minted for. `null` only for a
 * result minted inside the local test runner context without an issuer
 * (legacy call shape); such a result is refused everywhere else.
 */
const issuerOf = new WeakMap<object, object | null>();

function issueHold(holdRef: string, write: () => void, issuer: object | null): ProtectedHold {
  let applied = false;
  const hold = Object.freeze({
    holdRef,
    apply(): void {
      if (applied) throw spendCorrupt();
      applied = true;
      write();
    },
  });
  issued.add(hold);
  issuerOf.set(hold, issuer);
  return hold;
}

function issueSettle(write: () => void, issuer: object | null): ProtectedSettle {
  let applied = false;
  const settle = Object.freeze({
    apply(): void {
      if (applied) throw spendCorrupt();
      applied = true;
      write();
    },
  });
  issued.add(settle);
  issuerOf.set(settle, issuer);
  return settle;
}

/**
 * With `adapter`: the result must also have been minted FOR that adapter
 * object (a hold of adapter X is never accepted from adapter Y); an
 * issuer-less (test context) result is accepted only inside the test context.
 */
function issuedFor(value: object, adapter: object | undefined): boolean {
  if (adapter === undefined) return true;
  const issuer = issuerOf.get(value);
  if (issuer === adapter) return true;
  return issuer === null && spendTestContextActive();
}

export function isIssuedProtectedHold(value: unknown, adapter?: object): value is ProtectedHold {
  return typeof value === 'object' && value !== null && issued.has(value)
    && typeof (value as { holdRef?: unknown }).holdRef === 'string' && issuedFor(value, adapter);
}

export function isIssuedProtectedSettle(value: unknown, adapter?: object): value is ProtectedSettle {
  return typeof value === 'object' && value !== null && issued.has(value) && !('holdRef' in value)
    && issuedFor(value, adapter);
}

export function isProtectedAdapterId(value: unknown): value is ProtectedAdapterId {
  return typeof value === 'string' && (PROTECTED_ADAPTER_IDS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------- D-209 B: real adapter registry

/** Constructor of a real adapter class (registered by its own module under `./adapters/`). */
export type ProtectedAdapterClass = abstract new (...args: never[]) => ProtectedRightAdapter;

/** adapterId → the ONE real class allowed for it (first registration wins; no reset, no setter). */
const registeredClasses = new Map<ProtectedAdapterId, ProtectedAdapterClass>();

/**
 * D-209 B — called ONCE per real adapter class by its own module under
 * `./adapters/` (module top level, after the class declaration). A static
 * test pins that no other source module calls it. Refuses: an unknown id, a
 * non-class, the synthetic test adapter (or a subclass of it), a second
 * class for an id that already has one, and the same class for two ids.
 * Re-registering the same class for the same id is a no-op (idempotent).
 */
export function registerAdapterClass(adapterId: ProtectedAdapterId, ctor: ProtectedAdapterClass): void {
  if (!isProtectedAdapterId(adapterId) || typeof ctor !== 'function'
    || typeof ctor.prototype !== 'object' || ctor.prototype === null) {
    throw new SpendError('adapters_not_configured');
  }
  if ((ctor as unknown) === SyntheticProtectedRightAdapter || ctor.prototype instanceof SyntheticProtectedRightAdapter) {
    throw new SpendError('adapters_not_configured');
  }
  const existing = registeredClasses.get(adapterId);
  if (existing === ctor) return;
  if (existing !== undefined) throw new SpendError('adapters_not_configured');
  for (const other of registeredClasses.values()) {
    if (other === ctor) throw new SpendError('adapters_not_configured');
  }
  registeredClasses.set(adapterId, ctor);
}

/**
 * True only for a DIRECT instance of the class registered for its own
 * `adapterId` (exact prototype: no subclass, no `Object.create(instance)`, no
 * plain object), never flagged synthetic.
 */
export function isRegisteredAdapterInstance(value: unknown): value is ProtectedRightAdapter {
  if (typeof value !== 'object' || value === null) return false;
  const adapterId = (value as { adapterId?: unknown }).adapterId;
  if (!isProtectedAdapterId(adapterId)) return false;
  const ctor = registeredClasses.get(adapterId);
  if (ctor === undefined || Object.getPrototypeOf(value) !== ctor.prototype) return false;
  return (value as { synthetic?: unknown }).synthetic !== true;
}

/** The issuer a mint call names: explicit argument first, else the call receiver (`fn.call(adapter, …)`). */
function mintIssuer(explicit: unknown, receiver: unknown): object | null {
  const who = explicit ?? receiver;
  if (isRegisteredAdapterInstance(who)) return who;
  // Outside the local test runner context only a registered real adapter may mint.
  if (!spendTestContextActive()) throw new SpendError('test_factory_not_allowed');
  const looksLikeAdapter = typeof who === 'object' && who !== null
    && isProtectedAdapterId((who as { adapterId?: unknown }).adapterId);
  return looksLikeAdapter ? (who as object) : null;
}

/**
 * D-208 / D-209 B — minting for the REAL adapters under `./adapters/` ONLY
 * (a static test pins that no other source module imports these functions).
 * The WeakSet keeps refusing hand-built objects, spread copies and casts.
 *
 * D-209 runtime gate: the caller must name its adapter instance — third
 * argument `issuer` (preferred) or the call receiver
 * (`issueAdapterHold.call(this, …)`). Outside the local test runner context
 * that instance must be a direct instance of the class registered for its
 * adapterId (`registerAdapterClass`), else `test_factory_not_allowed`. The
 * result is bound to that instance: the orchestrator accepts it only from
 * the same adapter object. The legacy two-argument call keeps working inside
 * the test context only (backward compatible for the adapter round).
 *
 * Limitation (documented, not a defence): any module that can construct a
 * registered real adapter can mint through it; the gate stops forged
 * adapters, test doubles and test-only minting in production.
 */
export function issueAdapterHold(this: unknown, holdRef: string, write: () => void, issuer?: ProtectedRightAdapter): ProtectedHold {
  if (typeof holdRef !== 'string' || holdRef.length === 0 || typeof write !== 'function') {
    throw new SpendError('invalid_source');
  }
  return issueHold(holdRef, write, mintIssuer(issuer, this));
}

export function issueAdapterSettle(this: unknown, write: () => void, issuer?: ProtectedRightAdapter): ProtectedSettle {
  if (typeof write !== 'function') throw new SpendError('invalid_source');
  return issueSettle(write, mintIssuer(issuer, this));
}

// ---------------------------------------------------------------- synthetic adapter

type SyntheticHoldingDoc = {
  schemaVersion: 1;
  identityKey: string;
  available: number;
  held: number;
  consumed: number;
  holds: string[];
};

/**
 * SYNTHETIC in-memory adapter for tests: its holdings live in a caller-named
 * test collection of the SAME transactional store, so its writes join the
 * orchestrator transaction (atomic, re-run on conflict). Not a model of any
 * real economy mechanism.
 */
export class SyntheticProtectedRightAdapter implements ProtectedRightAdapter {
  readonly synthetic = true as const;

  constructor(
    readonly adapterId: ProtectedAdapterId,
    private readonly firestore: FirestoreLike,
    private readonly collection: string,
    private readonly kinds: ReadonlySet<string>,
  ) {
    // D-209 B: a test double never exists outside the local test runner context.
    if (!spendTestContextActive()) throw new SpendError('test_factory_not_allowed');
    if (!isProtectedAdapterId(adapterId)) throw new SpendError('invalid_input');
    if (!/^synthetic[A-Za-z0-9_]*$/.test(collection)) throw new SpendError('invalid_input');
  }

  supports(readingKind: string): boolean {
    return this.kinds.has(readingKind);
  }

  async prepareReserve(tx: FirestoreTransactionLike, input: ProtectedReserveInput): Promise<ProtectedHold | null> {
    const ref = this.ref(input.identityKey);
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const doc = this.parse(snap.data(), input.identityKey);
    if (doc.available < 1) return null;
    const holdRef = sha256(`synthetic-protected-hold\0${this.adapterId}\0${input.decisionId}`);
    if (doc.holds.includes(holdRef)) throw spendCorrupt();
    return issueHold(holdRef, () => {
      tx.set(ref, { ...doc, available: doc.available - 1, held: doc.held + 1, holds: [...doc.holds, holdRef] });
    }, this);
  }

  async prepareSettle(tx: FirestoreTransactionLike, input: ProtectedSettleInput): Promise<ProtectedSettle> {
    const ref = this.ref(input.identityKey);
    const snap = await tx.get(ref);
    if (!snap.exists) throw spendCorrupt();
    const doc = this.parse(snap.data(), input.identityKey);
    if (!doc.holds.includes(input.holdRef) || doc.held < 1) throw spendCorrupt();
    const holds = doc.holds.filter((h) => h !== input.holdRef);
    const next = input.action === 'commit'
      ? { ...doc, held: doc.held - 1, consumed: doc.consumed + 1, holds }
      : { ...doc, held: doc.held - 1, available: doc.available + 1, holds };
    return issueSettle(() => { tx.set(ref, next); }, this);
  }

  async getHolding(identityKey: string): Promise<number> {
    const snap = await this.ref(identityKey).get();
    return snap.exists ? this.parse(snap.data(), identityKey).available : 0;
  }

  /** Test seeding only (synthetic units). */
  async grantSynthetic(identityKey: string, units: number): Promise<void> {
    if (!Number.isSafeInteger(units) || units < 1) throw new SpendError('invalid_input');
    await this.firestore.runTransaction(async (tx) => {
      const ref = this.ref(identityKey);
      const snap = await tx.get(ref);
      const doc = snap.exists
        ? this.parse(snap.data(), identityKey)
        : { schemaVersion: 1 as const, identityKey, available: 0, held: 0, consumed: 0, holds: [] };
      tx.set(ref, { ...doc, available: doc.available + units });
    });
  }

  private ref(identityKey: string): FirestoreDocRefLike {
    return this.firestore.collection(this.collection).doc(sha256(`synthetic-protected\0${identityKey}`));
  }

  private parse(raw: Record<string, unknown> | undefined, identityKey: string): SyntheticHoldingDoc {
    const n = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
    if (!raw || raw.schemaVersion !== 1 || raw.identityKey !== identityKey) throw spendCorrupt();
    if (!n(raw.available) || !n(raw.held) || !n(raw.consumed) || !Array.isArray(raw.holds)) throw spendCorrupt();
    const holds = raw.holds as unknown[];
    if (holds.some((h) => typeof h !== 'string') || holds.length !== raw.held) throw spendCorrupt();
    return {
      schemaVersion: 1, identityKey,
      available: raw.available as number, held: raw.held as number, consumed: raw.consumed as number,
      holds: holds as string[],
    };
  }
}
