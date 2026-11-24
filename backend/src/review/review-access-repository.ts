/**
 * App Store / Google Play reviewer access — SERVER-HELD, expiring, revocable.
 *
 * Why this exists: `/v1/review-access/activate` used to be stateless (it
 * compared a code hash and wrote nothing), so the app showed Premium while
 * every server Premium gate (Deep Tarot, Soulmate, Luna) answered 403.
 *
 * Contract:
 *  * A grant is bound to ONE authenticated identity (Firebase uid → identity
 *    key) and to ONE configured code. A code, once claimed, can never be
 *    claimed by another account (single-account codes).
 *  * Every grant expires (TTL ≤ 30 days, enforced again at read time) and can
 *    be revoked server-side (`revokedAtMs`). Expired / revoked grants are
 *    never renewed by re-activating: an operator issues a new code.
 *  * Activation is idempotent: the same identity re-activating an active
 *    grant gets `granted:true` with no TTL extension and no second claim.
 *  * Brute force: per-identity failure counter with lockout, plus a global
 *    failure budget across all identities (multi-account guessing).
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

export type ReviewAccessPolicy = {
  ttlMs: number;
  maxFailures: number;
  failureWindowMs: number;
  lockoutMs: number;
  globalMaxFailuresPerHour: number;
};

export type ReviewDenyReason =
  | 'invalid_code'
  | 'code_already_used'
  | 'expired'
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
  grantedAtMs?: unknown;
  expiresAtMs?: unknown;
  revokedAtMs?: unknown;
};

export type ReviewInactiveReason = 'none' | 'expired' | 'revoked' | 'disabled';

export type ReviewStatus =
  | { active: true; expiresAtMs: number }
  | { active: false; expiresAtMs: null; reason: ReviewInactiveReason };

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
    const data = snap.data() as EntitlementDoc;
    if (isReviewEntitlementActive(data, identityKey, nowMs)) {
      return { active: true, expiresAtMs: data.expiresAtMs as number };
    }
    if (data.identityKey !== identityKey || data.kind !== REVIEW_ENTITLEMENT_KIND) return inactive('none');
    if (data.revokedAtMs != null) return inactive('revoked');
    return inactive('expired');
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

  /** Called only AFTER the submitted code matched a configured hash. */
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
        const claimRef = this.ref(REVIEW_COLLECTIONS.codeClaims, fingerprint);
        // All reads before any write (Firestore transaction rule).
        const entSnap = await tx.get(entRef);
        const claimSnap = await tx.get(claimRef);
        const ent = entSnap.exists ? (entSnap.data() as EntitlementDoc) : undefined;
        const claim = claimSnap.exists ? claimSnap.data() : undefined;

        const deny = (reason: ReviewDenyReason): ReviewActivateOutcome => {
          this.audit(tx, `activate_denied_${reason}`, identityKey, nowMs, {
            requestId,
            codeFingerprint: fingerprint,
          });
          return { granted: false, reason };
        };

        if (claim && claim.identityKey !== identityKey) return deny('code_already_used');

        if (ent) {
          if (ent.revokedAtMs != null) return deny('revoked');
          if (isReviewEntitlementActive(ent, identityKey, nowMs)) {
            this.audit(tx, 'activate_idempotent', identityKey, nowMs, {
              requestId,
              codeFingerprint: fingerprint,
            });
            return { granted: true, idempotent: true, expiresAtMs: ent.expiresAtMs as number };
          }
          return deny('expired');
        }
        // A claim of ours without an entitlement (removed by an operator)
        // is spent — never silently re-issued.
        if (claim) return deny('code_already_used');

        const ttl = Math.min(Math.max(this.policy.ttlMs, 1), REVIEW_ACCESS_MAX_TTL_MS);
        const expiresAtMs = nowMs + ttl;
        tx.set(claimRef, { identityKey, claimedAtMs: nowMs });
        tx.set(entRef, {
          kind: REVIEW_ENTITLEMENT_KIND,
          identityKey,
          codeFingerprint: fingerprint,
          grantedAtMs: nowMs,
          expiresAtMs,
          revokedAtMs: null,
          revokeReason: null,
          source: 'activate_route',
        });
        this.audit(tx, 'activate_granted', identityKey, nowMs, {
          requestId,
          codeFingerprint: fingerprint,
          expiresAtMs,
        });
        return { granted: true, idempotent: false, expiresAtMs };
      });
    } catch {
      return { granted: false, reason: 'unavailable' };
    }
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
