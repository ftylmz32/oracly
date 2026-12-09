/**
 * Deep Tarot passes — the preserved value of retired Gems (product decision
 * 2026-11-11: every 20 legacy Gems held at the migration snapshot = 1 Deep
 * Tarot pass, no expiry). SERVER-HELD and identity-bound (Firebase uid →
 * identity key); a client never states how many passes it has.
 *
 * Kept apart from Premium (purchase bindings / review grants) and from the
 * Gem ledger: nothing here reads or writes `gemBalances`/`gemTransactions`
 * except the migration READING balances; legacy Gem history is never touched.
 *
 * One document per account (`deepTarotPasses/{sha256(identity)}`):
 *   available           passes not held by any operation
 *   ops[opKey]          per Deep Tarot operation:
 *                         reserved  → a pass is held for this operation
 *                         consumed  → a usable reading was delivered (final)
 *                         released  → returned after a failure
 *   migrations[id]      idempotency marker of a grant batch (snapshot audit)
 * Every change is appended to `deepTarotPassEvents` in the same transaction.
 *
 * Operation lifecycle (one pass per operation, never two):
 *   reserve  — first request of an operation holds one pass (available-1);
 *              the same operation (retry, narrative attempt 2, concurrent
 *              tap) reuses the hold. Inside the replay window a CONSUMED
 *              operation may be served again (lost response / attempt 2);
 *              after it, the operation is closed — a reused key never buys
 *              another reading.
 *   consume  — a usable reading was delivered: final.
 *   release  — the final attempt failed with nothing delivered: pass back.
 *              (A failed narrative attempt 1 keeps the hold for attempt 2;
 *              an abandoned hold is released lazily after the window.)
 * Storage errors throw: the route then refuses (fail closed, nothing spent).
 */
import { createHash, randomUUID } from 'node:crypto';
import type { FirestoreLike, FirestoreTransactionLike } from '../billing/entitlement-repository.js';

export const DEEP_TAROT_PASS_COLLECTIONS = {
  ledger: 'deepTarotPasses',
  events: 'deepTarotPassEvents',
  control: 'deepTarotPassControl',
} as const;
const CONTROL_DOC = 'global';

/**
 * Global migration state. Written by the migration BEFORE its first grant;
 * while active, the server never sells Deep Tarot (or acceleration) for Gems
 * again — whatever DEEP_TAROT_ACCESS_MODE says — so a missing/wrong flag or a
 * revision rollback cannot let a converted Gem be spent twice.
 */
export type PassMigrationControl = {
  migrationId: string;
  startedAtMs: number;
  completedAtMs: number | null;
  rolledBackAtMs: number | null;
};

/** Same as the response-replay TTL: one operation's retry/attempt window. */
export const DEEP_TAROT_PASS_OP_WINDOW_MS = 10 * 60_000;
/** Closed operations older than this are pruned from the ledger doc. */
const PRUNE_AFTER_MS = 30 * 86_400_000;
export const GEMS_PER_DEEP_TAROT_PASS = 20;
export const GEM_TO_TAROT_MIGRATION_ID = 'gem-to-tarot-v1';

type OpState = 'reserved' | 'consumed' | 'released';
type OpRecord = { state: OpState; reservedAtMs: number; windowUntilMs: number; closedAtMs: number | null };
type MigrationRecord = { snapshotAtMs: number; sourceBalance: number; granted: number; appliedAtMs: number; rolledBackAtMs?: number | null };
type LedgerDoc = {
  identityKey: string;
  available: number;
  ops: Record<string, OpRecord>;
  migrations: Record<string, MigrationRecord>;
  updatedAtMs: number;
};

export type PassReservation =
  | { kind: 'reserved'; opKey: string; fresh: boolean }
  | { kind: 'replay_window'; opKey: string }
  | { kind: 'none' };

export function passDocId(identityKey: string): string {
  return createHash('sha256').update(`deep-tarot-pass:${identityKey}`).digest('hex');
}

// D-208 — read-only model exports for the spend-orchestrator `deep_tarot_pass`
// adapter. No behaviour of the ledger below changes.
export type DeepTarotPassOpState = OpState;
export type DeepTarotPassOpRecord = OpRecord;
export type DeepTarotPassLedgerDoc = LedgerDoc;
export const DEEP_TAROT_PASS_PRUNE_AFTER_MS = PRUNE_AFTER_MS;
export { parseDoc as parseDeepTarotPassDoc };

export function passOpKey(operationId: string): string {
  return createHash('sha256').update(`op:${operationId}`).digest('hex').slice(0, 32);
}

export function passesForGemBalance(balance: number): number {
  if (!Number.isFinite(balance) || balance < GEMS_PER_DEEP_TAROT_PASS) return 0;
  return Math.floor(balance / GEMS_PER_DEEP_TAROT_PASS);
}

function emptyDoc(identityKey: string, nowMs: number): LedgerDoc {
  return { identityKey, available: 0, ops: {}, migrations: {}, updatedAtMs: nowMs };
}

function parseDoc(data: Record<string, unknown> | undefined, identityKey: string, nowMs: number): LedgerDoc {
  if (!data) return emptyDoc(identityKey, nowMs);
  if (data.identityKey !== identityKey) throw new Error('deep_tarot_pass_owner_mismatch');
  const available = typeof data.available === 'number' && Number.isInteger(data.available) && data.available >= 0
    ? data.available
    : 0;
  const ops = (data.ops && typeof data.ops === 'object' ? data.ops : {}) as Record<string, OpRecord>;
  const migrations = (data.migrations && typeof data.migrations === 'object' ? data.migrations : {}) as Record<string, MigrationRecord>;
  return { identityKey, available, ops: { ...ops }, migrations: { ...migrations }, updatedAtMs: nowMs };
}

export class DeepTarotPassLedger {
  constructor(private readonly store: FirestoreLike) {}

  private ref(identityKey: string) {
    return this.store.collection(DEEP_TAROT_PASS_COLLECTIONS.ledger).doc(passDocId(identityKey));
  }

  private event(tx: FirestoreTransactionLike, identityKey: string, nowMs: number, event: Record<string, unknown>): void {
    tx.set(this.store.collection(DEEP_TAROT_PASS_COLLECTIONS.events).doc(randomUUID()), {
      ledgerDocId: passDocId(identityKey),
      atMs: nowMs,
      ...event,
    });
  }

  /** Lazily returns passes held by abandoned operations (never delivered). */
  private sweep(doc: LedgerDoc, nowMs: number, exceptOpKey?: string): string[] {
    const released: string[] = [];
    for (const [key, op] of Object.entries(doc.ops)) {
      if (key === exceptOpKey) continue;
      if (op.state === 'reserved' && nowMs >= op.windowUntilMs) {
        doc.ops[key] = { ...op, state: 'released', closedAtMs: nowMs };
        doc.available += 1;
        released.push(key);
      } else if (op.state !== 'reserved' && op.closedAtMs != null && nowMs - op.closedAtMs > PRUNE_AFTER_MS) {
        delete doc.ops[key];
      }
    }
    return released;
  }

  /** Read-only balance for the signed-in account. Throws on storage errors. */
  async balance(identityKey: string, nowMs: number): Promise<{ available: number; reserved: number }> {
    const snap = await this.ref(identityKey).get();
    if (!snap.exists) return { available: 0, reserved: 0 };
    const doc = parseDoc(snap.data(), identityKey, nowMs);
    let reserved = 0;
    let stale = 0;
    for (const op of Object.values(doc.ops)) {
      if (op.state !== 'reserved') continue;
      if (nowMs >= op.windowUntilMs) stale += 1;
      else reserved += 1;
    }
    return { available: doc.available + stale, reserved };
  }

  private controlRef() {
    return this.store.collection(DEEP_TAROT_PASS_COLLECTIONS.control).doc(CONTROL_DOC);
  }

  /** Global migration state; THROWS on storage errors (callers fail closed). */
  async migrationControl(): Promise<PassMigrationControl | null> {
    const snap = await this.controlRef().get();
    if (!snap.exists) return null;
    const d = snap.data() ?? {};
    if (typeof d.migrationId !== 'string' || typeof d.startedAtMs !== 'number') return null;
    return {
      migrationId: d.migrationId,
      startedAtMs: d.startedAtMs,
      completedAtMs: typeof d.completedAtMs === 'number' ? d.completedAtMs : null,
      rolledBackAtMs: typeof d.rolledBackAtMs === 'number' ? d.rolledBackAtMs : null,
    };
  }

  /** True once a migration started and was not rolled back. Throws on storage errors. */
  async migrationActive(): Promise<boolean> {
    const c = await this.migrationControl();
    return c != null && c.rolledBackAtMs == null;
  }

  async setMigrationState(
    migrationId: string,
    state: 'started' | 'completed' | 'rolled_back',
    nowMs: number,
  ): Promise<void> {
    await this.store.runTransaction(async (tx) => {
      const ref = this.controlRef();
      const snap = await tx.get(ref);
      const cur = snap.exists ? (snap.data() ?? {}) : {};
      const same = cur.migrationId === migrationId;
      const priorStart = same && typeof cur.startedAtMs === 'number' ? cur.startedAtMs : null;
      const priorDone = same && typeof cur.completedAtMs === 'number' ? cur.completedAtMs : null;
      const next = {
        migrationId,
        startedAtMs: priorStart ?? nowMs,
        completedAtMs: state === 'completed' ? nowMs : priorDone,
        // (Re)starting clears a previous rollback; only an explicit rollback sets it.
        rolledBackAtMs: state === 'rolled_back' ? nowMs : null,
        updatedAtMs: nowMs,
      };
      tx.set(ref, next);
      tx.set(this.store.collection(DEEP_TAROT_PASS_COLLECTIONS.events).doc(randomUUID()), {
        ledgerDocId: 'control',
        atMs: nowMs,
        event: `migration_${state}`,
        migrationId,
      });
    });
  }

  /** Migration marker of one account (verification / audit). */
  async migrationRecord(identityKey: string, migrationId: string): Promise<MigrationRecord | null> {
    const snap = await this.ref(identityKey).get();
    if (!snap.exists) return null;
    const doc = parseDoc(snap.data(), identityKey, 0);
    return doc.migrations[migrationId] ?? null;
  }

  /** Holds one pass for [operationId] (idempotent per operation). */
  async reserve(identityKey: string, operationId: string, nowMs: number): Promise<PassReservation> {
    const opKey = passOpKey(operationId);
    return this.store.runTransaction(async (tx) => {
      const ref = this.ref(identityKey);
      const snap = await tx.get(ref);
      const doc = parseDoc(snap.exists ? snap.data() : undefined, identityKey, nowMs);
      const existing = doc.ops[opKey];
      if (existing?.state === 'reserved' && nowMs < existing.windowUntilMs) {
        return { kind: 'reserved' as const, opKey, fresh: false };
      }
      if (existing?.state === 'consumed') {
        return nowMs < existing.windowUntilMs
          ? { kind: 'replay_window' as const, opKey }
          : { kind: 'none' as const };
      }
      const released = this.sweep(doc, nowMs);
      for (const key of released) this.event(tx, identityKey, nowMs, { event: 'released_stale', opKey: key });
      if (doc.available < 1) {
        if (released.length > 0 && snap.exists) tx.set(ref, { ...doc });
        return { kind: 'none' as const };
      }
      doc.available -= 1;
      doc.ops[opKey] = { state: 'reserved', reservedAtMs: nowMs, windowUntilMs: nowMs + DEEP_TAROT_PASS_OP_WINDOW_MS, closedAtMs: null };
      tx.set(ref, { ...doc });
      this.event(tx, identityKey, nowMs, { event: 'reserved', opKey });
      return { kind: 'reserved' as const, opKey, fresh: true };
    });
  }

  /** A usable reading was delivered for this operation: the pass is used. */
  async consume(identityKey: string, opKey: string, nowMs: number): Promise<boolean> {
    return this.store.runTransaction(async (tx) => {
      const ref = this.ref(identityKey);
      const snap = await tx.get(ref);
      if (!snap.exists) return false;
      const doc = parseDoc(snap.data(), identityKey, nowMs);
      const op = doc.ops[opKey];
      if (!op) return false;
      if (op.state === 'consumed') return true;
      if (op.state === 'released') {
        // Delivered after a lazy release (very slow provider): the reading
        // still costs exactly one pass if one is available; never negative.
        if (doc.available < 1) return false;
        doc.available -= 1;
      }
      doc.ops[opKey] = { ...op, state: 'consumed', closedAtMs: nowMs };
      tx.set(ref, { ...doc });
      this.event(tx, identityKey, nowMs, { event: 'consumed', opKey });
      return true;
    });
  }

  /**
   * The attempt failed. Final attempts (single-shot or narrative attempt 2)
   * with nothing delivered return the pass; a failed attempt 1 keeps the
   * hold for attempt 2 (released lazily if attempt 2 never comes).
   */
  async release(identityKey: string, opKey: string, attempt: 1 | 2 | null, nowMs: number): Promise<boolean> {
    if (attempt === 1) return false;
    return this.store.runTransaction(async (tx) => {
      const ref = this.ref(identityKey);
      const snap = await tx.get(ref);
      if (!snap.exists) return false;
      const doc = parseDoc(snap.data(), identityKey, nowMs);
      const op = doc.ops[opKey];
      if (!op || op.state !== 'reserved') return false;
      doc.ops[opKey] = { ...op, state: 'released', closedAtMs: nowMs };
      doc.available += 1;
      tx.set(ref, { ...doc });
      this.event(tx, identityKey, nowMs, { event: 'released', opKey });
      return true;
    });
  }

  /**
   * Migration grant — idempotent per (account, migrationId). The count is
   * computed HERE from the snapshot balance (never supplied as a count).
   */
  async grantFromSnapshot(input: {
    identityKey: string;
    migrationId: string;
    sourceBalance: number;
    snapshotAtMs: number;
    nowMs: number;
  }): Promise<{ granted: number; idempotent: boolean }> {
    const granted = passesForGemBalance(input.sourceBalance);
    return this.store.runTransaction(async (tx) => {
      const ref = this.ref(input.identityKey);
      const snap = await tx.get(ref);
      const doc = parseDoc(snap.exists ? snap.data() : undefined, input.identityKey, input.nowMs);
      const prior = doc.migrations[input.migrationId];
      if (prior) return { granted: prior.granted, idempotent: true };
      if (granted < 1) return { granted: 0, idempotent: false };
      doc.available += granted;
      doc.migrations[input.migrationId] = {
        snapshotAtMs: input.snapshotAtMs,
        sourceBalance: input.sourceBalance,
        granted,
        appliedAtMs: input.nowMs,
        rolledBackAtMs: null,
      };
      tx.set(ref, { ...doc });
      this.event(tx, input.identityKey, input.nowMs, {
        event: 'granted',
        migrationId: input.migrationId,
        sourceBalance: input.sourceBalance,
        granted,
        snapshotAtMs: input.snapshotAtMs,
      });
      return { granted, idempotent: false };
    });
  }

  /**
   * Rollback of a migration batch for one account: removes the UNUSED part
   * of that grant (never below zero; delivered readings are not clawed
   * back). Idempotent. Returns how many passes were removed.
   */
  async rollbackGrant(identityKey: string, migrationId: string, nowMs: number): Promise<number> {
    return this.store.runTransaction(async (tx) => {
      const ref = this.ref(identityKey);
      const snap = await tx.get(ref);
      if (!snap.exists) return 0;
      const doc = parseDoc(snap.data(), identityKey, nowMs);
      const record = doc.migrations[migrationId];
      if (!record || record.rolledBackAtMs) return 0;
      const removed = Math.min(doc.available, record.granted);
      doc.available -= removed;
      doc.migrations[migrationId] = { ...record, rolledBackAtMs: nowMs };
      tx.set(ref, { ...doc });
      this.event(tx, identityKey, nowMs, { event: 'rolled_back', migrationId, removed });
      return removed;
    });
  }
}
