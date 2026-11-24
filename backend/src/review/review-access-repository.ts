/**
 * App Store / Google Play reviewer access — SERVER-HELD, renewable, revocable.
 *
 * Why this exists: `/v1/review-access/activate` used to be stateless (it
 * compared a code hash and wrote nothing), so the app showed Premium while
 * every server Premium gate (Deep Tarot, Soulmate, Luna) answered 403.
 *
 * Contract (Google Play "App access": reusable, always valid, any location):
 *  * A configured code is REUSABLE. Any number of independent accounts
 *    (anonymous Firebase users, other devices, a reinstall) may activate the
 *    same code. Each activation creates or renews a grant bound to THAT
 *    authenticated identity only; nothing is shared between accounts.
 *  * A code has no expiry. It stays valid until an operator removes its hash
 *    from the configuration (security incident only); removing the hash also
 *    ends every grant that was activated with it.
 *  * The per-account grant window slides (TTL ≤ 30 days, enforced again at
 *    read time): every activation and every status check renews it, and an
 *    expired grant is renewed by entering the same code again.
 *  * An operator revocation of ONE account (`revokedAtMs`) is final for that
 *    account; the code keeps working for everyone else.
 *  * Brute force: per-identity failure counter with lockout, plus a global
 *    failure budget across all identities (multi-account guessing). Locks
 *    throttle WRONG codes only; a configured code is always accepted (codes
 *    carry ≥ 120 bits of entropy, so a lock is not what keeps guessing out).
 *  * Administrative kill switch: env `REVIEW_ACCESS_ENABLED` (hard off) and
 *    the control document `reviewAccessControl/global {disabled:true}`
 *    (no redeploy). Either one denies new grants AND every Premium check.
 *  * Audit: every outcome is appended to `reviewAccessAudit` inside the same
 *    transaction as the state change. The raw code is never stored; only a
 *    short fingerprint of its configured hash.
 *  * Never a purchase: grants live in their own collections; nothing here
 *    reads or writes `purchaseBindings`, billing, receipts or product ids.
 *  * Every storage error fails CLOSED (no access).
 */
import { createHash, randomUUID } from 'node:crypto';
import type {
  FirestoreLike,
  FirestoreTransactionLike,
} from '../billing/entitlement-repository.js';

export const REVIEW_ACCESS_MAX_TTL_MS = 30 * 86_400_000;
export const REVIEW_ENTITLEMENT_KIND = 'review_access';

export const REVIEW_COLLECTIONS = {
  entitlements: 'reviewEntitlements',
  codeClaims: 'reviewAccessCodeClaims',
  attempts: 'reviewAccessAttempts',
  audit: 'reviewAccessAudit',
  control: 'reviewAccessControl',
} as const;

// Firestore reserves document ids matching /__.*__/ (live QA 2026-11-11:
// "__global__" made every activation fail with INVALID_ARGUMENT → 503).
// Identity docs are 64-hex, so this fixed id can never collide with one.
export const GLOBAL_ATTEMPTS_DOC = 'global-budget';
export const CONTROL_DOC = 'global';
const GLOBAL_WINDOW_MS = 3_600_000;
const DEFAULT_FORTUNE_DAILY_MAX = 20;

export type ReviewAccessPolicy = {
  ttlMs: number;
  maxFailures: number;
  failureWindowMs: number;
  lockoutMs: number;
  globalMaxFailuresPerHour: number;
  /**
   * Hashes of the codes configured RIGHT NOW. A grant activated with a code
   * that is no longer configured stops working. Omitted (operator tooling)
   * → the code check is skipped.
   */
  activeCodeHashes?: readonly string[];
  /** Review fortune credits per account per Turkey day (cost guard). */
  fortuneDailyMax?: number;
};

/** Turkey has no DST (UTC+3 all year): its calendar day, as YYYY-MM-DD. */
export function turkeyDayKey(nowMs: number): string {
  return new Date(nowMs + 3 * 3_600_000).toISOString().slice(0, 10);
}

/**
 * Canonical form of a typed reviewer code: case, spaces and hyphens do not
 * matter (reviewers copy codes from Play Console notes by hand). The
 * configured hash is SHA-256 of this canonical form.
 */
export function normalizeReviewCode(code: string): string {
  return code.normalize('NFKC').replace(/[\s\-‐-―]/g, '').toUpperCase();
}

/** SHA-256 hex of the canonical code — what REVIEW_ACCESS_CODE_HASHES holds. */
export function reviewCodeHash(code: string): string {
  return createHash('sha256').update(normalizeReviewCode(code)).digest('hex');
}

export type ReviewDenyReason =
  | 'invalid_code'
  | 'revoked'
  | 'locked'
  | 'disabled'
  | 'unavailable';

export type ReviewActivateOutcome =
  | { granted: true; idempotent: boolean; expiresAtMs: number }
  | { granted: false; reason: ReviewDenyReason };

type EntitlementDoc = {
  kind?: unknown;
  identityKey?: unknown;
  codeFingerprint?: unknown;
  firstGrantedAtMs?: unknown;
  grantedAtMs?: unknown;
  expiresAtMs?: unknown;
  revokedAtMs?: unknown;
  fortuneDay?: unknown;
  fortuneCount?: unknown;
};

export type ReviewInactiveReason = 'none' | 'expired' | 'revoked' | 'disabled' | 'code_retired';

export type ReviewStatus =
  | { active: true; expiresAtMs: number }
  | { active: false; expiresAtMs: null; reason: ReviewInactiveReason };

export type ReviewFortuneSlot =
  | { granted: true; day: string; slot: number }
  | { granted: false; reason: 'inactive' | 'daily_limit' };

function inactive(reason: ReviewInactiveReason): ReviewStatus {
  return { active: false, expiresAtMs: null, reason };
}

/** Stable, non-reversible document id for an identity key. */
export function reviewDocId(identityKey: string): string {
  return createHash('sha256').update(`review:${identityKey}`).digest('hex');
}

/** Short fingerprint of a configured code hash — never the code itself. */
export function codeFingerprint(codeHash: string): string {
  return createHash('sha256').update(`review-code:${codeHash}`).digest('hex').slice(0, 24);
}

/** Per-account claim record id (code fingerprint × identity). */
export function reviewClaimDocId(fingerprint: string, identityKey: string): string {
  return createHash('sha256').update(`review-claim:${fingerprint}:${reviewDocId(identityKey)}`).digest('hex');
}

/** Pure read-time rule (also re-checks the 30-day ceiling defensively). */
export function isReviewEntitlementActive(
  data: EntitlementDoc | undefined,
  identityKey: string,
  nowMs: number,
): boolean {
  if (!data) return false;
  if (data.kind !== REVIEW_ENTITLEMENT_KIND) return false;
  if (data.identityKey !== identityKey) return false;
  if (data.revokedAtMs != null) return false;
  const granted = data.grantedAtMs;
  const expires = data.expiresAtMs;
  if (typeof granted !== 'number' || typeof expires !== 'number') return false;
  if (expires - granted > REVIEW_ACCESS_MAX_TTL_MS) return false;
  return nowMs >= granted && nowMs < expires;
}

export class ReviewAccessRepository {
  constructor(
    private readonly store: FirestoreLike,
    private readonly policy: ReviewAccessPolicy,
  ) {}

  private ref(collection: string, id: string) {
    return this.store.collection(collection).doc(id);
  }

  private audit(
    tx: FirestoreTransactionLike,
    event: string,
    identityKey: string,
    nowMs: number,
    extra: Record<string, unknown> = {},
  ): void {
    tx.set(this.ref(REVIEW_COLLECTIONS.audit, randomUUID()), {
      event,
      identityDocId: reviewDocId(identityKey),
      atMs: nowMs,
      ...extra,
    });
  }

  /** Storage kill switch; THROWS on a read error (callers decide). */
  private async readControlDisabled(): Promise<boolean> {
    const snap = await this.ref(REVIEW_COLLECTIONS.control, CONTROL_DOC).get();
    return snap.exists && snap.data()?.disabled === true;
  }

  /** Administrative kill switch held in storage. Read error → disabled. */
  async isDisabledByControl(): Promise<boolean> {
    try {
      return await this.readControlDisabled();
    } catch {
      return true;
    }
  }

  private ttlMs(): number {
    return Math.min(Math.max(this.policy.ttlMs, 1), REVIEW_ACCESS_MAX_TTL_MS);
  }

  /** Fingerprints of the codes configured now; null = not checked (tooling). */
  private activeFingerprints(): Set<string> | null {
    const hashes = this.policy.activeCodeHashes;
    if (!hashes) return null;
    return new Set(hashes.map((hash) => codeFingerprint(hash)));
  }

  private codeStillConfigured(data: EntitlementDoc): boolean {
    const active = this.activeFingerprints();
    if (!active) return true;
    return typeof data.codeFingerprint === 'string' && active.has(data.codeFingerprint);
  }

  private classify(data: EntitlementDoc, identityKey: string, nowMs: number): ReviewStatus {
    if (data.identityKey !== identityKey || data.kind !== REVIEW_ENTITLEMENT_KIND) return inactive('none');
    if (data.revokedAtMs != null) return inactive('revoked');
    if (!this.codeStillConfigured(data)) return inactive('code_retired');
    if (isReviewEntitlementActive(data, identityKey, nowMs)) {
      return { active: true, expiresAtMs: data.expiresAtMs as number };
    }
    return inactive('expired');
  }

  /**
   * Read-only state of THIS identity's grant (never another one: the id is
   * derived from the authenticated identity). No code, no write, no audit.
   * Storage errors THROW so the caller answers 503 — an outage is never
   * reported as a definitive "inactive" nor as "active".
   */
  async status(identityKey: string, nowMs: number): Promise<ReviewStatus> {
    if (await this.readControlDisabled()) return inactive('disabled');
    const snap = await this.ref(REVIEW_COLLECTIONS.entitlements, reviewDocId(identityKey)).get();
    if (!snap.exists) return inactive('none');
    return this.classify(snap.data() as EntitlementDoc, identityKey, nowMs);
  }

  /**
   * Status of the caller's own grant, sliding an ACTIVE grant forward once
   * less than half of its window is left, so a reviewer who keeps using the
   * app never sees it end. Never creates, never revives an expired, revoked
   * or retired grant. Storage errors THROW (caller answers 503).
   */
  async statusAndRenew(identityKey: string, nowMs: number): Promise<ReviewStatus> {
    const current = await this.status(identityKey, nowMs);
    if (!current.active) return current;
    const ttl = this.ttlMs();
    if (current.expiresAtMs - nowMs >= ttl / 2) return current;
    return this.store.runTransaction<ReviewStatus>(async (tx) => {
      const ref = this.ref(REVIEW_COLLECTIONS.entitlements, reviewDocId(identityKey));
      const snap = await tx.get(ref);
      if (!snap.exists) return inactive('none');
      const latest = this.classify(snap.data() as EntitlementDoc, identityKey, nowMs);
      if (!latest.active) return latest;
      const expiresAtMs = nowMs + ttl;
      tx.update(ref, { grantedAtMs: nowMs, expiresAtMs, renewedAtMs: nowMs });
      this.audit(tx, 'status_renewed', identityKey, nowMs, { expiresAtMs });
      return { active: true, expiresAtMs };
    });
  }

  /** Whether this identity ever held a review grant (any state). THROWS. */
  async hasRecord(identityKey: string): Promise<boolean> {
    return (await this.ref(REVIEW_COLLECTIONS.entitlements, reviewDocId(identityKey)).get()).exists;
  }

  /** Premium-check read path. Any error → false (fail closed). */
  async isActive(identityKey: string, nowMs: number): Promise<boolean> {
    try {
      return (await this.status(identityKey, nowMs)).active;
    } catch {
      return false;
    }
  }

  /**
   * True while this identity or the global failure budget is locked.
   * Storage errors THROW so the caller answers 503 (never a grant).
   */
  async isLocked(identityKey: string, nowMs: number): Promise<boolean> {
    const [own, global] = await Promise.all([
      this.ref(REVIEW_COLLECTIONS.attempts, reviewDocId(identityKey)).get(),
      this.ref(REVIEW_COLLECTIONS.attempts, GLOBAL_ATTEMPTS_DOC).get(),
    ]);
    const lockedUntil = own.data()?.lockedUntilMs;
    if (typeof lockedUntil === 'number' && nowMs < lockedUntil) return true;
    const g = global.data();
    if (
      g &&
      typeof g.windowStartMs === 'number' &&
      nowMs - g.windowStartMs < GLOBAL_WINDOW_MS &&
      typeof g.failures === 'number' &&
      g.failures >= this.policy.globalMaxFailuresPerHour
    ) {
      return true;
    }
    return false;
  }

  /**
   * Records a wrong code; returns whether the identity is now locked.
   * Storage errors THROW (caller answers 503; the code was wrong anyway).
   */
  async recordFailure(identityKey: string, nowMs: number, requestId: string): Promise<boolean> {
    return await this.store.runTransaction(async (tx) => {
      const ownRef = this.ref(REVIEW_COLLECTIONS.attempts, reviewDocId(identityKey));
      const globalRef = this.ref(REVIEW_COLLECTIONS.attempts, GLOBAL_ATTEMPTS_DOC);
      const own = (await tx.get(ownRef)).data() ?? {};
      const global = (await tx.get(globalRef)).data() ?? {};

      const ownFresh =
        typeof own.windowStartMs === 'number' &&
        nowMs - own.windowStartMs < this.policy.failureWindowMs;
      const failures = (ownFresh && typeof own.failures === 'number' ? own.failures : 0) + 1;
      const locked = failures >= this.policy.maxFailures;
      tx.set(ownRef, {
        failures,
        windowStartMs: ownFresh ? own.windowStartMs : nowMs,
        lockedUntilMs: locked ? nowMs + this.policy.lockoutMs : (own.lockedUntilMs ?? null),
        updatedAtMs: nowMs,
      });

      const globalFresh =
        typeof global.windowStartMs === 'number' &&
        nowMs - global.windowStartMs < GLOBAL_WINDOW_MS;
      tx.set(globalRef, {
        failures: (globalFresh && typeof global.failures === 'number' ? global.failures : 0) + 1,
        windowStartMs: globalFresh ? global.windowStartMs : nowMs,
        updatedAtMs: nowMs,
      });

      this.audit(tx, locked ? 'activate_denied_locked_now' : 'activate_denied_invalid_code', identityKey, nowMs, {
        requestId,
        failures,
      });
      return locked;
    });
  }

  /**
   * Called only AFTER the submitted code matched a configured hash. Creates
   * a grant for this identity, or renews it (active, expired, or activated
   * earlier with another still-configured code). Only an operator
   * revocation of this account refuses a configured code.
   */
  async activate(input: {
    identityKey: string;
    codeHash: string;
    nowMs: number;
    requestId: string;
  }): Promise<ReviewActivateOutcome> {
    const { identityKey, nowMs, requestId } = input;
    const fingerprint = codeFingerprint(input.codeHash);
    try {
      if (await this.isDisabledByControl()) return { granted: false, reason: 'disabled' };
      return await this.store.runTransaction<ReviewActivateOutcome>(async (tx) => {
        const entRef = this.ref(REVIEW_COLLECTIONS.entitlements, reviewDocId(identityKey));
        // Per-account claim record (audit / account deletion). It never
        // blocks another account: the code itself is reusable.
        const claimRef = this.ref(
          REVIEW_COLLECTIONS.codeClaims,
          reviewClaimDocId(fingerprint, identityKey),
        );
        // All reads before any write (Firestore transaction rule).
        const entSnap = await tx.get(entRef);
        const claimSnap = await tx.get(claimRef);
        const stored = entSnap.exists ? (entSnap.data() as EntitlementDoc) : undefined;
        const ent = stored && stored.identityKey === identityKey ? stored : undefined;

        if (ent && ent.revokedAtMs != null) {
          this.audit(tx, 'activate_denied_revoked', identityKey, nowMs, {
            requestId,
            codeFingerprint: fingerprint,
          });
          return { granted: false, reason: 'revoked' };
        }

        const wasActive =
          ent != null &&
          ent.codeFingerprint === fingerprint &&
          isReviewEntitlementActive(ent, identityKey, nowMs);
        const expiresAtMs = nowMs + this.ttlMs();
        tx.set(entRef, {
          kind: REVIEW_ENTITLEMENT_KIND,
          identityKey,
          codeFingerprint: fingerprint,
          firstGrantedAtMs: typeof ent?.firstGrantedAtMs === 'number' ? ent.firstGrantedAtMs : nowMs,
          grantedAtMs: nowMs,
          expiresAtMs,
          renewedAtMs: ent ? nowMs : null,
          revokedAtMs: null,
          revokeReason: null,
          fortuneDay: typeof ent?.fortuneDay === 'string' ? ent.fortuneDay : null,
          fortuneCount: typeof ent?.fortuneCount === 'number' ? ent.fortuneCount : 0,
          source: 'activate_route',
        });
        if (!claimSnap.exists) {
          tx.set(claimRef, { identityKey, codeFingerprint: fingerprint, claimedAtMs: nowMs });
        }
        const event = wasActive ? 'activate_idempotent' : ent ? 'activate_renewed' : 'activate_granted';
        this.audit(tx, event, identityKey, nowMs, {
          requestId,
          codeFingerprint: fingerprint,
          expiresAtMs,
        });
        return { granted: true, idempotent: wasActive, expiresAtMs };
      });
    } catch {
      return { granted: false, reason: 'unavailable' };
    }
  }

  /**
   * Reserves one review fortune credit slot for an ACTIVE grant, within the
   * per-account daily cost guard. The caller issues the credit through the
   * existing fortune ledger with grant key `review-access:<day>:<slot>`, so a
   * retried slot never doubles a credit. Storage errors THROW.
   */
  async claimFortuneSlot(identityKey: string, nowMs: number): Promise<ReviewFortuneSlot> {
    if (await this.readControlDisabled()) return { granted: false, reason: 'inactive' };
    const max = Math.max(1, this.policy.fortuneDailyMax ?? DEFAULT_FORTUNE_DAILY_MAX);
    const day = turkeyDayKey(nowMs);
    return this.store.runTransaction<ReviewFortuneSlot>(async (tx) => {
      const ref = this.ref(REVIEW_COLLECTIONS.entitlements, reviewDocId(identityKey));
      const snap = await tx.get(ref);
      if (!snap.exists) return { granted: false, reason: 'inactive' };
      const data = snap.data() as EntitlementDoc;
      if (!this.classify(data, identityKey, nowMs).active) return { granted: false, reason: 'inactive' };
      const used = data.fortuneDay === day && typeof data.fortuneCount === 'number' ? data.fortuneCount : 0;
      if (used >= max) return { granted: false, reason: 'daily_limit' };
      tx.update(ref, { fortuneDay: day, fortuneCount: used + 1 });
      this.audit(tx, 'fortune_credit_slot', identityKey, nowMs, { day, slot: used });
      return { granted: true, day, slot: used };
    });
  }

  /** Operator revocation. Idempotent; returns whether a grant was revoked. */
  async revoke(identityKey: string, nowMs: number, reason: string): Promise<boolean> {
    return this.store.runTransaction(async (tx) => {
      const ref = this.ref(REVIEW_COLLECTIONS.entitlements, reviewDocId(identityKey));
      const snap = await tx.get(ref);
      if (!snap.exists) return false;
      const data = snap.data() ?? {};
      if (data.revokedAtMs != null) return false;
      tx.update(ref, { revokedAtMs: nowMs, revokeReason: reason.slice(0, 200) });
      this.audit(tx, 'revoked', identityKey, nowMs, { reason: reason.slice(0, 200) });
      return true;
    });
  }

  /** Operator kill switch without redeploy. */
  async setDisabled(disabled: boolean, nowMs: number, actor: string): Promise<void> {
    await this.store.runTransaction(async (tx) => {
      tx.set(this.ref(REVIEW_COLLECTIONS.control, CONTROL_DOC), {
        disabled,
        updatedAtMs: nowMs,
        actor: actor.slice(0, 100),
      });
      this.audit(tx, disabled ? 'control_disabled' : 'control_enabled', `control:${actor}`, nowMs);
    });
  }
}
