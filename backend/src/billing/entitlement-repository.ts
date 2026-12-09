/**
 * Durable purchase-token/transaction -> authenticated-uid entitlement
 * binding. Replaces the old in-process `Map` (entitlement-binding.ts),
 * which lost every binding on restart and never coordinated across
 * multiple Cloud Run instances — a purchase claimed on instance A was
 * invisible to instance B, so two different users could both be told a
 * shared/leaked purchase token was theirs.
 *
 * The binding decision is made by [claim], which must be atomic: it is the
 * single source of truth for "who owns this purchase," called once after a
 * successful store verification. [peekOwner] is a non-authoritative fast
 * path only, used to skip an Apple/Google API call when a token is already
 * obviously owned by someone else.
 */

import { createHash } from 'node:crypto';
import { Timestamp, type Firestore } from '@google-cloud/firestore';
import type { FieldPath } from '@google-cloud/firestore';
import type { AppConfig } from '../config.js';
import { durableFirestoreFor } from '../firestore-client-factory.js';
import type { BillingStatus } from './types.js';
import { productKind } from './catalog.js';
import { deletionBarrierExists } from '../account/deletion-barrier.js';

export type BindingClaimOutcome =
  | 'claimed'
  | 'already_owned'
  | 'owned_by_other'
  /** D-203 — the CLAIMING identity is deleted / being deleted (barrier):
   * permanent refusal, nothing written (same meaning as the iOS claim). */
  | 'account_deleted'
  | 'error';

/**
 * SMD1-E1 — the authoritative-at-verify-time snapshot that closes the
 * "purchase once, treated as Premium forever" gap. `expiryAtMs` is the
 * real store-computed expiry (subscriptions only; null for lifetime and
 * for states with no concrete expiry, e.g. grace period). `verifiedAtMs`
 * is when THIS snapshot was taken — a reader must never trust an
 * indefinitely-old snapshot for a state that has no hard expiry of its
 * own (see SoulmateEntitlementGuard's grace-period freshness window).
 */
export type EntitlementStatusMeta = {
  status: BillingStatus;
  expiryAtMs: number | null;
  verifiedAtMs: number;
  kind: 'subscription' | 'lifetime';
};

export type BindingMeta = {
  platform: 'android' | 'ios';
  productId: string;
  transactionId?: string;
  /**
   * RP-02a — iOS only: original transaction id from the VERIFIED Apple
   * transaction (never the client field). Lookup key for refund / revoke
   * notices. Ignored for Android.
   */
  appleOriginalTransactionId?: string;
  /** SMD1-E1 — present whenever the caller has a fresh verify result to record. */
  entitlement?: EntitlementStatusMeta;
};

/** RP-02a — one iOS binding found by its verified Apple original transaction id. */
export type AppleBindingRef = {
  docId: string;
  snapshot: BindingSnapshot;
};

/** RP-02a — binding field holding the verified Apple original transaction id. */
export const APPLE_ORIGINAL_TRANSACTION_FIELD = 'appleOriginalTransactionId';

/**
 * D-186 — one ownership document per iOS subscription
 * (`appleSubscriptionOwners/{sha256(originalTransactionId)}`), read and
 * written in the same transaction as the binding. It names the single
 * verified owner (`identityKey`, `proof`) and records ownership reviews
 * (`reviewState`, `reviewReason`, `reviewRequesterHashes`, `reviewCount`).
 * Never the raw original transaction id, never a raw requester identity.
 */
export const APPLE_SUBSCRIPTION_OWNERS_COLLECTION = 'appleSubscriptionOwners';
/** D-186 — bound on the requester hashes kept on one review record. */
export const APPLE_REVIEW_REQUESTER_LIMIT = 20;
/**
 * D-189 — fields added to the SAME ownership document (no new collection):
 *  - `deniedRequesterHashes`: flat string array of SHA-256(identityKey) of
 *    requesters an operator denied, oldest first, at most
 *    APPLE_DENIED_REQUESTER_LIMIT (the oldest drops out: no unconditional
 *    permanent ban). Flat strings so account deletion can find it with
 *    `array-contains`. Denied hashes never occupy a review slot.
 *  - `lastDeniedAtMs`: time of the latest deny (no identity).
 *  - `reviewOverflowCount`: claims that found the review list full (count
 *    only, no identity) — visible to the operator CLI `status`.
 *  - `recoveryAcknowledgedAtMs`: null after an operator grant; set to the
 *    time of the owner's first successful verify (one-time
 *    `ownership_recovered` answer). Never an identity.
 */
export const APPLE_DENIED_REQUESTERS_FIELD = 'deniedRequesterHashes';
export const APPLE_DENIED_REQUESTER_LIMIT = 20;
export const APPLE_REVIEW_OVERFLOW_FIELD = 'reviewOverflowCount';
export const APPLE_RECOVERY_ACK_FIELD = 'recoveryAcknowledgedAtMs';
/**
 * D-189 P1-DOS — `reviewLockedUntilMs` (identity-free time) written by an
 * operator `admit`: until then a claim never ADDS a new requester to the
 * review list (it still answers review and counts the overflow); only an
 * already-listed requester or one with new token evidence (its own server
 * UUID on the latest Apple transaction) follows the normal rules.
 */
export const APPLE_REVIEW_LOCK_FIELD = 'reviewLockedUntilMs';
/**
 * D-189 P1-ADMIT — `reviewAdmittedHash`: SHA-256(identityKey) of the ONE
 * requester an operator admitted (pseudonym, single hash). The admit never
 * lists it: during the lock only this hash may JOIN the review list, and
 * only by its own claim with a verified JWS (K2: Order ID + uid alone never
 * reach a grant). Denying it clears the lock and this field (null); account
 * deletion nulls it when it is the deleted account's hash. The lock is only
 * effective while this field holds a hash.
 */
export const APPLE_REVIEW_ADMITTED_FIELD = 'reviewAdmittedHash';
export const APPLE_REVIEW_ADMIT_LOCK_MS = 30 * 86_400_000;

export function appleSubscriptionOwnerDocId(originalTransactionId: string): string {
  return createHash('sha256').update(originalTransactionId.trim()).digest('hex');
}

/**
 * D-186 — how the verified Apple `appAccountToken` relates to the
 * requesting account's server-issued UUID. `absent`: the verified
 * transaction carries no valid token.
 */
export type AppleTokenProof = 'match' | 'mismatch' | 'absent';

export type AppleOwnershipInput = {
  /** Verified (never client) original transaction id. */
  originalTransactionId: string;
  tokenProof: AppleTokenProof;
  /** Verified `inAppOwnershipType === FAMILY_SHARED`. */
  familyShared: boolean;
  /**
   * D-188 K5b — the verified LATEST transaction's appAccountToken (valid
   * UUID). Used only, on a `mismatch`, to check whether it is the UUID of a
   * LIVE ORACLY account (bounded operator exemption). Never stored or logged.
   * Absent → an operator-verified owner's mismatch fails closed (review).
   */
  latestAppAccountToken?: string;
};

/**
 * D-188 — ownership proof of the recorded owner. `operator_verified`: an
 * authorised operator decided the review (resolveAppleOwnershipReview).
 */
export type AppleOwnerProof = 'token' | 'legacy' | 'operator_verified';

/**
 * D-188 — the per-account server UUID document (reading-credit-ledger.ts
 * `ensureAppleAccountToken`; read only, layout not changed here). Account
 * deletion removes it, so a UUID found here belongs to a LIVE account.
 */
export const APPLE_ACCOUNT_TAGS_COLLECTION = 'readingCreditAccountTags';
export const APPLE_ACCOUNT_TOKEN_FIELD = 'appleAccountToken';

/** D-188 — operator review decision (K5 / K6). */
export type AppleOwnershipReviewInput = {
  /** Verified original transaction id (fresh Apple read by the caller). */
  originalTransactionId: string;
  requesterIdentityKey: string;
  decision: 'grant' | 'deny';
  /** SHA-256 hex of the operator principal (from ADC, never free text). */
  operatorPrincipalHash: string;
  /** Fixed code (lower-case snake case), never free text. */
  reasonCode: string;
  nowMs: number;
  dryRun: boolean;
  /** Fresh Apple subscription state read by the caller. Grant needs 'active'. */
  appleStatus: 'active' | 'other';
  /** The Apple Order ID lookup returned this original transaction id. */
  orderMatches: boolean;
  /**
   * Verified FAMILY_SHARED on the order / latest transaction; true → refused.
   * Optional (contract compatibility: the CLI refuses FAMILY_SHARED orders
   * itself); the stored review reason `family_shared` is always refused.
   */
  familyShared?: boolean;
};

export type AppleOwnershipReviewRefusal =
  | 'invalid_input'
  | 'no_review_record'
  | 'requester_deleted'
  | 'requester_not_in_review'
  | 'multiple_requesters'
  | 'live_owner'
  | 'live_binding'
  | 'family_shared'
  | 'subscription_not_active'
  | 'order_mismatch'
  | 'lookup_overflow'
  | 'store_error';

export type AppleOwnershipReviewResult = {
  outcome: 'granted' | 'denied' | 'already_resolved' | 'refused';
  refusal?: AppleOwnershipReviewRefusal;
  /** Documents written (always 0 on dry-run and refusal). */
  writes: number;
};

/** D-189 — operator re-opening of a DENIED requester (controlled appeal). */
export type AppleOwnershipReopenInput = {
  originalTransactionId: string;
  requesterIdentityKey: string;
  /** SHA-256 hex of the operator principal (from ADC, never free text). */
  operatorPrincipalHash: string;
  /** Fixed code (lower-case snake case), never free text. */
  reasonCode: string;
  nowMs: number;
  dryRun: boolean;
};

export type AppleOwnershipReopenRefusal =
  | 'invalid_input'
  | 'no_review_record'
  | 'requester_deleted'
  | 'requester_not_denied'
  | 'review_list_full'
  | 'store_error';

/**
 * D-189 P1-DOS — operator admission of ONE requester with purchase evidence
 * (fresh Apple read + Order ID match, both required) when the review list
 * is flooded. Never a grant.
 */
export type AppleOwnershipAdmitInput = {
  originalTransactionId: string;
  requesterIdentityKey: string;
  operatorPrincipalHash: string;
  reasonCode: string;
  nowMs: number;
  dryRun: boolean;
  appleStatus: 'active' | 'other';
  orderMatches: boolean;
  familyShared?: boolean;
};

export type AppleOwnershipAdmitRefusal =
  | 'invalid_input'
  | 'no_review_record'
  | 'requester_deleted'
  | 'live_owner'
  | 'family_shared'
  | 'subscription_not_active'
  | 'order_mismatch'
  | 'store_error';

export type AppleOwnershipAdmitResult = {
  outcome: 'admitted' | 'already_admitted' | 'refused';
  refusal?: AppleOwnershipAdmitRefusal;
  /** Documents written (always 0 on dry-run and refusal). */
  writes: number;
};

export type AppleOwnershipReopenResult = {
  outcome: 'reopened' | 'already_in_review' | 'refused';
  refusal?: AppleOwnershipReopenRefusal;
  /** Documents written (always 0 on dry-run and refusal). */
  writes: number;
};

const OPERATOR_HASH = /^[0-9a-f]{64}$/;
const REVIEW_REASON_CODE = /^[a-z0-9_]{1,48}$/;

export type AppleReviewReason =
  | 'token_missing'
  | 'recreated_account'
  | 'family_shared'
  | 'owner_conflict'
  | 'lookup_overflow';

export type AppleClaimResult =
  /** D-189 `recovered`: first successful claim after an operator grant (once). */
  | { outcome: 'claimed' | 'already_owned'; proof: AppleOwnerProof; recovered?: true }
  | { outcome: 'needs_review'; reviewReason: AppleReviewReason }
  /** D-189 `review_denied`: this requester was denied; nothing written. */
  | { outcome: 'owned_by_other' | 'account_deleted' | 'error' | 'review_denied' };
/** RP-02a — bound on how many bindings one notice may refresh. */
export const APPLE_BINDING_LOOKUP_LIMIT = 10;

/**
 * G10B — `stale`: the stored snapshot was read from the store LATER than
 * this one (`verifiedAtMs` is newer) and is kept; an older read never
 * overwrites a newer one. `account_deleted`: the owner is being / has been
 * deleted (deletion barrier) and nothing is written.
 */
export type RecordStatusOutcome =
  | 'recorded'
  | 'not_owned'
  | 'stale'
  | 'account_deleted'
  | 'error';

/** G10B — read-only view of one binding. Never the raw purchase token. */
export type BindingSnapshot = {
  identityKey: string | null;
  platform: string | null;
  productId: string | null;
  status: string | null;
  kind: string | null;
  verifiedAtMs: number | null;
};

export interface EntitlementBindingRepository {
  /**
   * Fast, non-authoritative pre-check — never the security decision.
   * Returns the owning identity if already known, or null if unbound or
   * unavailable (a lookup failure here must never grant access; it can
   * only skip a redundant store verification call).
   */
  peekOwner(bindingKey: string): Promise<string | null>;

  /**
   * The authoritative, atomic claim-or-check. Must only be called after a
   * store has confirmed the purchase is `active`. Creates the binding if
   * absent, is idempotent for the same owner, and rejects a different
   * owner — all as a single atomic operation so two concurrent requests
   * for the same token can never both win.
   */
  claim(
    bindingKey: string,
    identityKey: string,
    meta: BindingMeta,
  ): Promise<BindingClaimOutcome>;

  /** Present on the Firestore repository. Memory repositories omit it. */
  claimWithPlayAck?(
    bindingKey: string,
    identityKey: string,
    meta: BindingMeta,
    ack: PlayAckWrite,
  ): Promise<BindingClaimOutcome>;

  /**
   * SMD1-E1 — refreshes the CURRENT entitlement snapshot on a binding the
   * caller already owns, for every verify outcome (not just `active`) so
   * an expired/revoked subscription is reflected, not left looking
   * perpetually active. Never claims/creates ownership — a binding that
   * does not exist, or is owned by someone else, is left untouched.
   */
  recordStatus(
    bindingKey: string,
    identityKey: string,
    entitlement: EntitlementStatusMeta,
  ): Promise<RecordStatusOutcome>;

  /**
   * G10B — read-only binding lookup for store-notice reflection. Null when
   * no binding exists. THROWS on a storage failure (unlike peekOwner): a
   * caller must be able to tell "unknown token" from "could not read".
   */
  peekBinding?(bindingKey: string): Promise<BindingSnapshot | null>;

  /**
   * RP-02a — read-only: iOS bindings carrying this verified Apple original
   * transaction id. THROWS when the store cannot be queried.
   */
  findAppleBindings?(originalTransactionId: string): Promise<AppleBindingRef[]>;

  /**
   * RP-02a — `recordStatus` for a binding found by `findAppleBindings`
   * (document id instead of the raw key). Same owner check, deletion
   * barrier and monotonic snapshot rule.
   */
  recordStatusByDocId?(
    docId: string,
    identityKey: string,
    entitlement: EntitlementStatusMeta,
  ): Promise<RecordStatusOutcome>;

  /**
   * D-186 — the authoritative iOS Premium claim: one verified owner per
   * subscription, decided atomically with the binding. Present only on the
   * durable repository; a caller without it must fail closed.
   */
  claimAppleSubscription?(
    bindingKey: string,
    identityKey: string,
    meta: BindingMeta,
    ownership: AppleOwnershipInput,
  ): Promise<AppleClaimResult>;

  /**
   * D-188 — operator decision on an iOS ownership review. Present only on
   * the durable repository; a caller without it must fail closed.
   */
  resolveAppleOwnershipReview?(input: AppleOwnershipReviewInput): Promise<AppleOwnershipReviewResult>;

  /**
   * D-189 — operator re-opening of a denied requester (controlled appeal).
   * Present only on the durable repository.
   */
  reopenAppleOwnershipReview?(input: AppleOwnershipReopenInput): Promise<AppleOwnershipReopenResult>;

  /**
   * D-189 P1-DOS — operator admission of one requester with purchase
   * evidence on a flooded review. Present only on the durable repository.
   */
  admitAppleOwnershipRequester?(input: AppleOwnershipAdmitInput): Promise<AppleOwnershipAdmitResult>;
}

/**
 * G10B — monotonic snapshot rule. A snapshot read from the store EARLIER
 * than the stored one is older information and must not replace it. Equal
 * times write (idempotent replay). A stored doc without a numeric
 * `verifiedAtMs` (legacy) always accepts the new snapshot.
 */
export function isOlderSnapshot(
  stored: Record<string, unknown> | undefined,
  incomingVerifiedAtMs: number,
): boolean {
  const current = stored?.verifiedAtMs;
  return typeof current === 'number' && Number.isFinite(current) && incomingVerifiedAtMs < current;
}

/** Purchase tokens can be large (Android, up to 64KB) — never a raw doc ID. */
export function purchaseBindingKey(
  platform: string,
  purchaseToken: string,
): string {
  return platform + ':' + purchaseToken;
}

/** SHA-256 hex digest — safe, bounded-length Firestore document ID. Never
 * reversible to the raw token, so the token itself need not be stored. */
function documentIdFor(bindingKey: string): string {
  return createHash('sha256').update(bindingKey).digest('hex');
}

const DEFAULT_COLLECTION = 'purchaseBindings';
const PLAY_ACK_COLLECTION = 'billingAckOutbox';

/** D-216 — the Premium acknowledge outbox collection (account deletion sweeps it). */
export const PREMIUM_ACK_OUTBOX_COLLECTION = PLAY_ACK_COLLECTION;

/**
 * D-216 (P-8) — ackJobId(platform, token) === binding document id. Both are
 * sha256(`${platform}:${token}`): the ack job id (premium-play-ack.ts
 * ackJobId) and documentIdFor(purchaseBindingKey(platform, token)). Exported
 * so the equality is checked by a test, never assumed.
 */
export function bindingDocumentId(platform: string, purchaseToken: string): string {
  return documentIdFor(purchaseBindingKey(platform, purchaseToken));
}

/**
 * D-216 Faz 0 — marker: every ack-job owner reader below accepts both
 * schemas (legacy `identityKey`, new `ownerHash`). The Faz 1 writer gate
 * (premium-play-ack.ts PREMIUM_ACK_OWNER_HASH_WRITES) refuses to open
 * without it.
 */
export const PREMIUM_ACK_OWNER_HASH_READER = true as boolean;

/** D-216 (P-6) — the only identity shape an `ownerHash` is created from. */
export const VERIFIED_SUB_IDENTITY = /^sub:[a-f0-9]{24}$/;
const ACK_OWNER_HASH = /^[0-9a-f]{64}$/;

/**
 * D-216 Faz 0 — owner hash of an ack job, read from either schema:
 * a stored `ownerHash` (64 hex) or SHA-256 of the legacy `identityKey`.
 * Null (fail-closed) when neither is usable, the stored hash is malformed,
 * or both are present and disagree. Never creates a stored hash.
 */
export function ackJobOwnerHash(job: { identityKey?: unknown; ownerHash?: unknown } | null | undefined): string | null {
  if (!job) return null;
  const identity = typeof job.identityKey === 'string' && job.identityKey.length > 0 ? job.identityKey : null;
  const stored = job.ownerHash;
  if (stored !== undefined && stored !== null) {
    if (typeof stored !== 'string' || !ACK_OWNER_HASH.test(stored)) return null;
    if (identity != null && sha256Hex(identity) !== stored) return null;
    return stored;
  }
  return identity != null ? sha256Hex(identity) : null;
}

/** D-216 — SHA-256 hex of an identity (same digest as binding owner hashes). */
export function identityOwnerHash(identityKey: string): string {
  return sha256Hex(identityKey);
}

/**
 * D-216 C1 — FAILED_PRECONDITION (composite index missing) never falls back
 * to the legacy `billingAckOutbox/index` listing: the listing fails with an
 * ERROR signal and every job stays pending.
 * D-216 C2 — a store that offers queries (the real Firestore client, always
 * production) never reads or writes the `index` document. Only a store
 * WITHOUT queries (development / test doubles: its listing has no other
 * source) keeps maintaining it.
 * Ordering gate: C2 must not run while the C1 fallback exists (a missing
 * index would then list from an index that is no longer written).
 */
export const PREMIUM_ACK_MISSING_INDEX_FALLBACK = false as boolean;
export const PREMIUM_ACK_INDEX_WRITES_ON_QUERY_STORE = false as boolean;
if (!PREMIUM_ACK_INDEX_WRITES_ON_QUERY_STORE && PREMIUM_ACK_MISSING_INDEX_FALLBACK) {
  throw new Error('premium_ack_c2_requires_c1');
}

/** D-216 C2 — whether a writer on this store maintains the legacy `index` document. */
export function premiumAckIndexWrites(store: FirestoreLike): boolean {
  if (PREMIUM_ACK_INDEX_WRITES_ON_QUERY_STORE) return true;
  return typeof (store.collection(PLAY_ACK_COLLECTION) as Partial<FirestoreQueryLike>).where !== 'function';
}

/** Durable Play acknowledge job written in the same transaction as the claim. */
export type PlayAckWrite = {
  id: string;
  /** Legacy schema (D-216 Faz 1 gate closed). */
  identityKey?: string;
  /** D-216 new schema: sha256Hex(identityKey) of a verified `sub:` identity. */
  ownerHash?: string;
  platform: 'android';
  productId: string;
  purchaseToken: string;
  attempts: number;
  createdAtMs: number;
  nextAttemptAtMs: number;
  status: 'pending';
  lastReason: string;
  /** G10A — Play purchase time when the verifier read it. Bounds the ack budget. */
  purchaseTimeMs?: number;
};

function finiteMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * G10A — the document written when a closed (or absent) acknowledge job is
 * (re)opened. Keeps the OLDEST `createdAtMs` / `purchaseTimeMs` so a reopen
 * never extends the Play acknowledge budget. `attempts` restarts (backoff
 * only); `reopenCount` counts reopens. A lease still held at `nowMs` is kept,
 * so the holder's fence stays valid and no second worker acknowledges.
 * No undefined fields (Firestore rejects them).
 */
export function reopenedAckJob<T extends { createdAtMs: number; purchaseTimeMs?: number }>(
  existing: Record<string, unknown> | undefined,
  incoming: T,
  nowMs: number,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...incoming };
  if (existing) {
    const created = finiteMs(existing.createdAtMs);
    if (created != null && created < incoming.createdAtMs) next.createdAtMs = created;
    const times = [finiteMs(existing.purchaseTimeMs), finiteMs(incoming.purchaseTimeMs)]
      .filter((v): v is number => v != null);
    if (times.length > 0) next.purchaseTimeMs = Math.min(...times);
    next.reopenCount = (finiteMs(existing.reopenCount) ?? 0) + 1;
    const leaseUntilMs = finiteMs(existing.leaseUntilMs);
    if (typeof existing.leaseOwner === 'string' && existing.leaseOwner && leaseUntilMs != null && leaseUntilMs > nowMs) {
      next.leaseOwner = existing.leaseOwner;
      next.leaseUntilMs = leaseUntilMs;
    }
  }
  // D-216 (P-1) — a reopened job is open again: never a TTL field, never a
  // terminal / review / deleted-owner marker of its previous life.
  for (const key of ACK_REOPEN_DROPPED_FIELDS) delete next[key];
  for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
  return next;
}

/** D-216 — fields a (re)opened ack job never carries over. */
const ACK_REOPEN_DROPPED_FIELDS = ['expireAt', 'terminalAtMs', 'reviewRequiredAtMs', 'reviewDueAtMs', 'ownerDeleted'] as const;

/**
 * D-207 — durable delivery proof on an Android binding, written ONLY by the
 * claim transaction (writeBinding) when it commits an `active` entitlement
 * of a known product whose kind matches the product id, to the claiming
 * identity:
 *  - `deliveredAtMs`: first such delivery (the oldest is kept);
 *  - `deliveredIdentityHashes`: SHA-256 of every identity it was delivered
 *    to (same digest as `ownerHistoryHashes`; union, never shrinks).
 * Historical fact, separate from the CURRENT status: recordStatus / RTDN
 * reflection and account-deletion anonymization never touch these fields.
 */
export const DELIVERED_AT_FIELD = 'deliveredAtMs';
export const DELIVERED_IDENTITIES_FIELD = 'deliveredIdentityHashes';

/**
 * D-205 / D-207 — delivery evidence of one Play acknowledge job, read from
 * the binding the claim transaction committed (never written here).
 *  - `delivered`: the binding of exactly this token names platform
 *    `android`, the job's product and that product's kind; it holds the
 *    D-207 delivery proof for the job identity; the job identity still
 *    owns it or owned it before an account deletion (anonymized
 *    `rebindEligible` binding, or rebound since, whose `previousOwnerHash`
 *    / `ownerHistoryHashes` holds its SHA-256); and its current status is
 *    `active`, or `expired` (a delivered subscription whose snapshot ran
 *    out — the caller acknowledges only after a fresh Play `active`).
 *  - `missing`: no binding for this token.
 *  - `conflict`: the job does not match its own token, or the binding names
 *    another / no platform, product or kind, or another owner without
 *    proof of the job identity.
 *  - `missing_status`: no entitlement snapshot (status / kind) stored.
 *  - `revoked`: current status `inactive` (refund / cancel / revoke / hold):
 *    NOT treated like `expired`.
 *  - `not_entitled`: any other current status (pending, error, unknown).
 *  - `delivery_unproven`: no D-207 delivery proof for the job identity
 *    (incl. every binding written before D-207: no assumption is made).
 * Uncertain delivery or ownership is never `delivered`.
 */
export type PlayAckDeliveryEvidence =
  | 'delivered'
  | 'missing'
  | 'conflict'
  | 'missing_status'
  | 'revoked'
  | 'not_entitled'
  | 'delivery_unproven';

export type PlayAckDeliveryJob = {
  id: string;
  /** Legacy schema. */
  identityKey?: string;
  /** D-216 new schema (sha256Hex of the identity). */
  ownerHash?: string;
  productId: string;
  purchaseToken: string;
};

/**
 * D-205 / D-207 — pure classification of a stored binding against an ack job.
 * D-216 Faz 0 — the job owner is compared as a hash (ackJobOwnerHash: new
 * `ownerHash` or SHA-256 of the legacy `identityKey`); same result as the
 * former raw comparison for every legacy job.
 */
export function classifyPlayAckDelivery(
  data: Record<string, unknown> | undefined,
  job: Pick<PlayAckDeliveryJob, 'identityKey' | 'ownerHash' | 'productId'>,
): PlayAckDeliveryEvidence {
  if (!data) return 'missing';
  const hash = ackJobOwnerHash(job);
  if (!hash) return 'conflict';
  // D-207 — platform and product are required (absent → conflict).
  if (data.platform !== 'android') return 'conflict';
  const productId = typeof job.productId === 'string' ? job.productId : '';
  if (!productId || data.productId !== productId) return 'conflict';
  const expectedKind = productKind(productId);
  if (expectedKind == null) return 'conflict';
  if (data.kind != null && data.kind !== expectedKind) return 'conflict';
  // Ownership: current owner, or a former owner proven by its hash.
  const owner = ownerOf(data);
  if (owner == null || sha256Hex(owner) !== hash) {
    const formerOwner = data.previousOwnerHash === hash || stringList(data.ownerHistoryHashes).includes(hash);
    if (!formerOwner) return 'conflict';
    // Owner removed by account deletion (anonymized) or rebound afterwards.
    if (owner == null && data.rebindEligible !== true) return 'conflict';
  }
  // Current status, judged apart from the historical delivery proof.
  if (typeof data.status !== 'string' || data.kind == null) return 'missing_status';
  if (data.status === 'inactive') return 'revoked';
  if (data.status !== 'active' && data.status !== 'expired') return 'not_entitled';
  // Historical delivery proof (D-207). Absent → no assumption.
  if (finiteMs(data[DELIVERED_AT_FIELD]) == null) return 'delivery_unproven';
  if (!stringList(data[DELIVERED_IDENTITIES_FIELD]).includes(hash)) return 'delivery_unproven';
  return 'delivered';
}

/**
 * D-205 — reads the binding of the job's token (one document read, no
 * transaction, no write). THROWS when the store cannot be read: the caller
 * must tell "no binding" from "could not read".
 */
export async function readPlayAckDeliveryEvidence(
  firestore: FirestoreLike,
  job: PlayAckDeliveryJob,
  collection: string = DEFAULT_COLLECTION,
): Promise<PlayAckDeliveryEvidence> {
  const token = typeof job.purchaseToken === 'string' ? job.purchaseToken : '';
  if (!token) return 'conflict';
  const docId = documentIdFor(purchaseBindingKey('android', token));
  // The job document id is sha256("android:" + token): a job whose id does
  // not match its own token cannot prove which binding it belongs to.
  if (job.id !== docId) return 'conflict';
  const snap = await firestore.collection(collection).doc(docId).get();
  if (!snap.exists) return 'missing';
  return classifyPlayAckDelivery(snap.data(), job);
}

/**
 * Narrow structural slice of `@google-cloud/firestore`'s `Firestore` that
 * this repository actually needs. The real `Firestore` client satisfies
 * this automatically; tests can supply a lightweight fake backed by a
 * plain object store, without depending on Firestore's wire protocol —
 * this is what makes the "restart/new instance" test meaningful: two
 * `FirestoreEntitlementRepository` instances wrapping the *same* fake
 * store prove the class itself holds no hidden process-local state.
 */
export type FirestoreDocSnapshotLike = {
  exists: boolean;
  data(): Record<string, unknown> | undefined;
};
export type FirestoreDocRefLike = {
  get(): Promise<FirestoreDocSnapshotLike>;
};
export type FirestoreCollectionLike = {
  doc(id: string): FirestoreDocRefLike;
};
export type FirestoreTransactionLike = {
  get(ref: FirestoreDocRefLike): Promise<FirestoreDocSnapshotLike>;
  set(ref: FirestoreDocRefLike, data: Record<string, unknown>): unknown;
  update(ref: FirestoreDocRefLike, data: Record<string, unknown>): unknown;
  /** BATCH 5I — staged-image metadata cleanup needs a real delete, not an update-to-empty. */
  delete(ref: FirestoreDocRefLike): unknown;
};
export type FirestoreLike = {
  collection(name: string): FirestoreCollectionLike;
  runTransaction<T>(
    fn: (tx: FirestoreTransactionLike) => Promise<T>,
  ): Promise<T>;
};

/**
 * G10C-INDEX — the narrow query slice the Premium acknowledge outbox lists
 * with (the real `Firestore` client satisfies it). Mandatory for the
 * production outbox (`createPremiumAckOutbox`): there is no silent "no query
 * → nothing listed" path. `orderBy` also takes `FieldPath.documentId()`.
 */
export type FirestoreQuerySnapshotLike = {
  docs: Array<{ id: string; data(): Record<string, unknown> | undefined }>;
};
export type FirestoreQueryLike = {
  where(field: string, op: '==' | '<=', value: unknown): FirestoreQueryLike;
  orderBy(field: string | FieldPath, direction?: 'asc'): FirestoreQueryLike;
  limit(count: number): FirestoreQueryLike;
  startAfter(...values: unknown[]): FirestoreQueryLike;
  get(): Promise<FirestoreQuerySnapshotLike>;
};
export type FirestoreQueryCollectionLike = FirestoreCollectionLike & FirestoreQueryLike;
export type FirestoreQueryStoreLike = {
  collection(name: string): FirestoreQueryCollectionLike;
  runTransaction: FirestoreLike['runTransaction'];
};

export class FirestoreEntitlementRepository
  implements EntitlementBindingRepository
{
  constructor(
    private readonly firestore: FirestoreLike,
    private readonly collection: string = DEFAULT_COLLECTION,
  ) {}

  /**
   * G10C-DURABILITY — the store this repository writes bindings (and, through
   * claimWithPlayAck, ack jobs) to. The Premium ack outbox is built on the
   * SAME object so a job committed with a claim is the job the outbox reads.
   * A getter (not a method): no repository call is made by reading it.
   * Its presence is not evidence that the store is reachable.
   */
  get durableStore(): FirestoreLike {
    return this.firestore;
  }

  /** D-205 — binding collection read by the Play ack delivery gate (read only). */
  get bindingCollection(): string {
    return this.collection;
  }

  async peekOwner(bindingKey: string): Promise<string | null> {
    try {
      const snap = await this.firestore
        .collection(this.collection)
        .doc(documentIdFor(bindingKey))
        .get();
      if (!snap.exists) return null;
      const identityKey = snap.data()?.identityKey;
      return typeof identityKey === 'string' ? identityKey : null;
    } catch {
      // Optimization only — a failed pre-check just means we fall through
      // to verification + the authoritative transactional claim below.
      return null;
    }
  }

  async peekBinding(bindingKey: string): Promise<BindingSnapshot | null> {
    const snap = await this.firestore
      .collection(this.collection)
      .doc(documentIdFor(bindingKey))
      .get();
    if (!snap.exists) return null;
    return bindingSnapshot(snap.data());
  }

  async claim(
    bindingKey: string,
    identityKey: string,
    meta: BindingMeta,
  ): Promise<BindingClaimOutcome> {
    return this.claimInTransaction(bindingKey, identityKey, meta, null);
  }

  /**
   * Entitlement and the Play acknowledge job commit together.
   * A failed transaction leaves neither document. A different owner
   * does not queue an acknowledge.
   */
  async claimWithPlayAck(
    bindingKey: string,
    identityKey: string,
    meta: BindingMeta,
    ack: PlayAckWrite,
  ): Promise<BindingClaimOutcome> {
    return this.claimInTransaction(bindingKey, identityKey, meta, ack);
  }

  private async claimInTransaction(
    bindingKey: string,
    identityKey: string,
    meta: BindingMeta,
    ack: PlayAckWrite | null,
  ): Promise<BindingClaimOutcome> {
    const ref = this.firestore
      .collection(this.collection)
      .doc(documentIdFor(bindingKey));
    const jobRef = ack
      ? this.firestore.collection(PLAY_ACK_COLLECTION).doc(ack.id)
      : null;
    // D-216 C2 — a store with queries (production client) never touches the
    // shared `index` document; only a store without queries keeps it.
    const indexRef = ack && premiumAckIndexWrites(this.firestore)
      ? this.firestore.collection(PLAY_ACK_COLLECTION).doc('index')
      : null;
    try {
      // D-216 (P-8) — the job id IS the binding document id, and the job
      // owner IS the claiming identity. A mismatch is a programming error:
      // fail closed ('error', nothing written), never a job on another binding.
      if (ack) {
        if (ack.id !== documentIdFor(bindingKey)) throw new Error('ack_job_binding_mismatch');
        if (ackJobOwnerHash(ack) !== sha256Hex(identityKey)) throw new Error('ack_job_owner_mismatch');
      }
      return await this.firestore.runTransaction<BindingClaimOutcome>(
        async (tx) => {
          const snap = await tx.get(ref);
          const jobSnap = jobRef ? await tx.get(jobRef) : null;
          const status = jobSnap?.exists ? jobSnap.data()?.status : undefined;
          // G10C-INDEX — a pending/done job is never re-written, so the shared
          // index document is not read for it. Every read stays before the
          // first write (writeBinding below).
          const jobOpen = status === 'pending' || status === 'done';
          const indexSnap = indexRef && !jobOpen ? await tx.get(indexRef) : null;
          // D-203 (RISK-CLAIM-NO-DELETION-BARRIER) — same contract as the iOS
          // claim (:727) and the status reflection (:1219): the deletion
          // barrier of the CLAIMING identity is read inside THIS transaction,
          // after the other reads and before any write. Deleted / being
          // deleted → a permanent refusal that writes nothing (no binding, no
          // rebind of an anonymised binding, no acknowledge job). A barrier
          // committed concurrently conflicts with this read, so the
          // transaction is retried and then sees it. A failed read throws →
          // 'error' (transient, retryable) below. Every caller maps
          // 'account_deleted' to a permanent, non-granting, non-acknowledging
          // refusal (routes/billing.ts, premium-purchase-recovery.ts).
          if (await deletionBarrierExists(tx, this.firestore, identityKey)) return 'account_deleted';
          const outcome = writeBinding(tx, ref, snap, identityKey, meta);
          // D-216 C2 — the job condition no longer depends on the index:
          // a different owner, no ack, or an open (pending / done) job → no
          // job write. A store that keeps the index must have read it.
          if (outcome === 'owned_by_other' || !ack || !jobRef || !jobSnap || jobOpen) {
            return outcome;
          }
          if (indexRef && !indexSnap) return outcome;
          // G10A — reopen keeps the oldest budget start and a held lease.
          tx.set(jobRef, reopenedAckJob(jobSnap.exists ? jobSnap.data() : undefined, ack, ack.createdAtMs));
          if (indexRef && indexSnap) {
            const ids = Array.isArray(indexSnap.data()?.ids)
              ? [...(indexSnap.data()!.ids as string[])]
              : [];
            if (!ids.includes(ack.id)) ids.push(ack.id);
            tx.set(indexRef, { ids });
          }
          return outcome;
        },
      );
    } catch {
      return 'error';
    }
  }

  async findAppleBindings(originalTransactionId: string): Promise<AppleBindingRef[]> {
    const id = originalTransactionId?.trim() ?? '';
    if (!id) return [];
    const collection = this.firestore.collection(this.collection) as FirestoreCollectionLike
      & Partial<Pick<FirestoreQueryLike, 'where'>>;
    if (typeof collection.where !== 'function') throw new Error('binding_query_unavailable');
    const snap = await collection
      .where(APPLE_ORIGINAL_TRANSACTION_FIELD, '==', id)
      // One past the bound, so the caller can see an overflow and refuse a
      // partial write (RP-02a D-182) instead of silently stopping at the limit.
      .limit(APPLE_BINDING_LOOKUP_LIMIT + 1)
      .get();
    return snap.docs.map((doc) => ({ docId: doc.id, snapshot: bindingSnapshot(doc.data()) }));
  }

  /**
   * D-186 — single verified owner per iOS subscription. Rules (no branch is
   * "first come wins"):
   *  - deletion barrier on the requester → nothing written;
   *  - FAMILY_SHARED → review;
   *  - token mismatch → refused, nothing written; review only when the
   *    subscription belonged to a deleted account (K5: re-created account);
   *  - another account already owns it → review, even on a token match
   *    (P1-A: no automatic transfer);
   *  - token match → owner (review if another live account holds a binding);
   *  - no token → only the requester's own existing (legacy) binding is kept
   *    (`legacyUnbound`), without becoming the owner (P1-C); else → review;
   *  - D-187: an anonymized ownership document (`ownerDeleted`, deleted
   *    owner) never gets a new owner automatically — token match → review.
   * The token compared is the one of the LATEST verified transaction (P1-A,
   * apple-store.ts), never the presented JWS's.
   * A review writes only the review fields of the ownership document — no
   * binding carries the requester, so no entitlement and no rebind.
   */
  async claimAppleSubscription(
    bindingKey: string,
    identityKey: string,
    meta: BindingMeta,
    ownership: AppleOwnershipInput,
  ): Promise<AppleClaimResult> {
    const originalId = ownership.originalTransactionId?.trim() ?? '';
    if (meta.platform !== 'ios' || !originalId || !identityKey) return { outcome: 'error' };
    const bindings = this.firestore.collection(this.collection);
    const bindingDocId = documentIdFor(bindingKey);
    const bindingRef = bindings.doc(bindingDocId);
    const indexRef = this.firestore
      .collection(APPLE_SUBSCRIPTION_OWNERS_COLLECTION)
      .doc(appleSubscriptionOwnerDocId(originalId));
    // Other bindings of the same subscription (other JWS). Candidates only:
    // every one is re-read inside the transaction below.
    let relatedIds: string[];
    let overflow: boolean;
    try {
      const found = await this.findAppleBindings(originalId);
      overflow = found.length > APPLE_BINDING_LOOKUP_LIMIT;
      relatedIds = found
        .slice(0, APPLE_BINDING_LOOKUP_LIMIT)
        .map((ref) => ref.docId)
        .filter((id) => id !== bindingDocId && /^[0-9a-f]{64}$/.test(id));
    } catch {
      return { outcome: 'error' };
    }
    // D-188 K5b — on a token mismatch: is the latest token the UUID of a LIVE
    // account? Only consulted for an operator-verified owner (bounded
    // exemption). Outside the transaction is safe: UUIDs are random and never
    // reassigned, so the answer can only move from live to not-live
    // (deletion), never the other way.
    const latestTokenLive = ownership.tokenProof === 'mismatch'
      ? await this.latestTokenLiveness(ownership.latestAppAccountToken)
      : 'not_live';
    try {
      return await this.firestore.runTransaction<AppleClaimResult>(async (tx) => {
        // Every read happens before the first write.
        const bindingSnap = await tx.get(bindingRef);
        const indexSnap = await tx.get(indexRef);
        if (await deletionBarrierExists(tx, this.firestore, identityKey)) {
          return { outcome: 'account_deleted' };
        }
        const related: Array<Record<string, unknown>> = [];
        for (const id of relatedIds) {
          const snap = await tx.get(bindings.doc(id));
          const data = snap.exists ? snap.data() : undefined;
          if (data && data[APPLE_ORIGINAL_TRANSACTION_FIELD] === originalId) related.push(data);
        }
        const indexData = indexSnap.exists ? indexSnap.data() : undefined;
        const indexOwner = ownerOf(indexData);
        const indexProof = indexData?.proof === 'token' ? 'token' : 'legacy';
        // D-187 — account deletion anonymizes the ownership document
        // (`identityKey: null`, `ownerDeleted: true`). The flag outlives the
        // deletion barrier (TTL), so a deleted owner is recognised without it.
        const indexAnonymized = indexData?.ownerDeleted === true;
        // P1-A — evaluated on every branch where another owner is recorded.
        const indexOwnerDeleted = indexAnonymized || (indexOwner != null && indexOwner !== identityKey
          ? await deletionBarrierExists(tx, this.firestore, indexOwner)
          : false);

        const bindingData = bindingSnap.exists ? bindingSnap.data() : undefined;
        const all = [...(bindingData ? [bindingData] : []), ...related];
        const liveOther = all.some((d) => {
          const owner = ownerOf(d);
          return owner != null && owner !== identityKey;
        });
        const requesterHolds = all.some((d) => ownerOf(d) === identityKey);
        const deletedPrior = all.some(isAnonymized) || indexOwnerDeleted;
        const bindingOwner = ownerOf(bindingData);
        const bindingAnonymized = isAnonymized(bindingData);

        // D-189 — an operator denied this requester. New valid evidence (the
        // latest verified Apple transaction carries the requester's OWN
        // server UUID, not family shared) re-opens the normal rules.
        const requesterHash = sha256Hex(identityKey);
        const deniedHashes = stringList(indexData?.[APPLE_DENIED_REQUESTERS_FIELD]);
        const requesterDenied = deniedHashes.includes(requesterHash);
        const newEvidence = ownership.tokenProof === 'match' && !ownership.familyShared;
        const review = (reason: AppleReviewReason): AppleClaimResult => {
          // D-189 — a denied requester is never re-listed and nothing is
          // written (idempotent): a repeat claim cannot fill the review list.
          if (requesterDenied && !newEvidence) return { outcome: 'review_denied' };
          writeAppleReview(tx, indexRef, indexData, identityKey, reason, meta.productId, newEvidence);
          return { outcome: 'needs_review', reviewReason: reason };
        };
        const grant = (proof: AppleOwnerProof): AppleClaimResult => {
          const outcome = writeAppleBinding(tx, bindingRef, bindingData, identityKey, meta, originalId, proof);
          if (outcome === 'owned_by_other') return { outcome };
          // P1-C — legacy proof only keeps the requester's own binding; it
          // never makes the requester the subscription's owner. D-187 — an
          // anonymized (deleted-owner) document never gets a new owner here.
          // D-188 — operator_verified: the owner is already recorded.
          const becomesOwner = proof === 'token' && !indexAnonymized;
          if (becomesOwner) writeAppleOwner(tx, indexRef, indexData, identityKey, proof, meta.productId);
          if (!indexData) return { outcome, proof };
          const patch: Record<string, unknown> = {};
          // D-189 — the token-proven owner's own earlier denial is obsolete.
          if (becomesOwner && requesterDenied) {
            patch[APPLE_DENIED_REQUESTERS_FIELD] = deniedHashes.filter((h) => h !== requesterHash);
          }
          // D-189 — first successful claim of the operator-granted owner:
          // one-time `recovered` (marker set in this same transaction).
          const recovered = indexOwner === identityKey && indexData[APPLE_RECOVERY_ACK_FIELD] === null;
          if (recovered) patch[APPLE_RECOVERY_ACK_FIELD] = Date.now();
          if (Object.keys(patch).length > 0) tx.update(indexRef, { ...patch, updatedAt: Timestamp.now() });
          return recovered ? { outcome, proof, recovered: true } : { outcome, proof };
        };

        if (ownership.familyShared) return review('family_shared');
        // D-188 K5b — the requester IS the recorded owner by an operator
        // decision. Checked before the mismatch branch (whose token compare
        // would otherwise drop the recovered right on every verify), but
        // BOUNDED: never when another live account holds a binding, and on a
        // mismatch only when the latest token is provably NOT a live
        // account's UUID (e.g. the deleted account's destroyed UUID). A
        // matching token falls through to the normal token path.
        if (indexOwner === identityKey && indexData?.proof === 'operator_verified' && ownership.tokenProof !== 'match') {
          if (liveOther || (bindingOwner != null && bindingOwner !== identityKey)) return review('owner_conflict');
          if (ownership.tokenProof === 'mismatch') {
            if (latestTokenLive === 'failed') return { outcome: 'error' };
            if (latestTokenLive === 'unknown') return review('recreated_account');
            if (latestTokenLive === 'live') return review('owner_conflict');
          }
          return grant('operator_verified');
        }
        if (ownership.tokenProof === 'mismatch') {
          // The latest transaction was started under another account's UUID.
          return deletedPrior ? review('recreated_account') : { outcome: 'owned_by_other' };
        }
        if (indexOwner != null && indexOwner !== identityKey) {
          // P1-A — another owner is recorded (token-proven, legacy or deleted):
          // never an automatic transfer, never a silent refusal → review.
          return review(deletedPrior ? 'recreated_account' : 'owner_conflict');
        }
        if (indexOwner === identityKey) {
          if (bindingOwner != null && bindingOwner !== identityKey) return review('owner_conflict');
          if (bindingAnonymized && ownership.tokenProof !== 'match') return review('recreated_account');
          return grant(ownership.tokenProof === 'match' ? 'token' : indexProof);
        }
        // No owner recorded for this subscription yet.
        if (overflow) return review('lookup_overflow');
        // D-187 / K5 — the recorded owner was deleted: even a matching token
        // (same Apple ID, re-created account) is never an automatic transfer.
        if (indexAnonymized && ownership.tokenProof === 'match') return review('recreated_account');
        if (ownership.tokenProof === 'match') {
          return liveOther ? review('owner_conflict') : grant('token');
        }
        // K2 / K3 — no token: only the requester's own existing binding(s) are
        // kept (P1-C: every legacy holder alike, none becomes the owner).
        if (bindingOwner != null && bindingOwner !== identityKey) return review('owner_conflict');
        if (bindingAnonymized) return review('recreated_account');
        if (requesterHolds) return grant('legacy');
        if (deletedPrior) return review('recreated_account');
        return review(liveOther ? 'owner_conflict' : 'token_missing');
      });
    } catch {
      return { outcome: 'error' };
    }
  }

  /**
   * D-188 K5b — is this verified Apple token the server UUID of a LIVE
   * account? Equality query on the account-tag documents (deleted with the
   * account). `unknown`: no usable token value; `failed`: the store could not
   * be queried. The token is never stored or logged.
   */
  private async latestTokenLiveness(
    token: string | undefined,
  ): Promise<'live' | 'not_live' | 'unknown' | 'failed'> {
    const value = typeof token === 'string' ? token.trim().toLowerCase() : '';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)) return 'unknown';
    try {
      const collection = this.firestore.collection(APPLE_ACCOUNT_TAGS_COLLECTION) as FirestoreCollectionLike
        & Partial<Pick<FirestoreQueryLike, 'where'>>;
      if (typeof collection.where !== 'function') return 'failed';
      const snap = await collection.where(APPLE_ACCOUNT_TOKEN_FIELD, '==', value).limit(1).get();
      return snap.docs.length > 0 ? 'live' : 'not_live';
    } catch {
      return 'failed';
    }
  }

  /**
   * D-188 — operator decision on an iOS ownership review (K5 / K6). The
   * caller (operator CLI) supplies a FRESH Apple read (`appleStatus`,
   * `orderMatches`, `familyShared`); this method re-reads the ownership
   * document, the requester's deletion barrier and every binding of the
   * subscription inside one transaction and only then decides:
   *  - grant only if: the requester's hash is on the review list (it
   *    presented a verified JWS of this subscription from its own session),
   *    no deletion barrier on the requester, the document's owner is deleted
   *    or absent (a live owner is NEVER removed), no other live account holds
   *    a binding, not FAMILY_SHARED, Apple active and the order matches;
   *  - grant writes: owner = requester, proof `operator_verified`, the
   *    deleted-owner flag removed, `reviewState: 'resolved'` and bounded
   *    decision fields (decision, time, operator hash, reason code) — never an
   *    Order ID, token, JWS or uid; anonymized bindings of the subscription
   *    are rebound to the requester (writeAppleBinding);
   *  - deny writes `reviewState: 'denied'` and the decision fields only;
   *  - a repeated decision → `already_resolved` (0 writes);
   *  - dry-run computes the same outcome and writes nothing.
   */
  async resolveAppleOwnershipReview(input: AppleOwnershipReviewInput): Promise<AppleOwnershipReviewResult> {
    const refused = (refusal: AppleOwnershipReviewRefusal): AppleOwnershipReviewResult =>
      ({ outcome: 'refused', refusal, writes: 0 });
    const originalId = typeof input?.originalTransactionId === 'string' ? input.originalTransactionId.trim() : '';
    const requester = typeof input?.requesterIdentityKey === 'string' ? input.requesterIdentityKey.trim() : '';
    if (
      !originalId
      || !requester
      || (input.decision !== 'grant' && input.decision !== 'deny')
      || typeof input.operatorPrincipalHash !== 'string' || !OPERATOR_HASH.test(input.operatorPrincipalHash)
      || typeof input.reasonCode !== 'string' || !REVIEW_REASON_CODE.test(input.reasonCode)
      || typeof input.nowMs !== 'number' || !Number.isFinite(input.nowMs) || input.nowMs <= 0
      || typeof input.dryRun !== 'boolean'
      || (input.appleStatus !== 'active' && input.appleStatus !== 'other')
      || typeof input.orderMatches !== 'boolean'
      || (input.familyShared !== undefined && typeof input.familyShared !== 'boolean')
    ) {
      return refused('invalid_input');
    }
    const bindings = this.firestore.collection(this.collection);
    const indexRef = this.firestore
      .collection(APPLE_SUBSCRIPTION_OWNERS_COLLECTION)
      .doc(appleSubscriptionOwnerDocId(originalId));
    let relatedIds: string[];
    let overflow: boolean;
    try {
      const found = await this.findAppleBindings(originalId);
      overflow = found.length > APPLE_BINDING_LOOKUP_LIMIT;
      relatedIds = found
        .slice(0, APPLE_BINDING_LOOKUP_LIMIT)
        .map((ref) => ref.docId)
        .filter((id) => /^[0-9a-f]{64}$/.test(id));
    } catch {
      return refused('store_error');
    }
    try {
      return await this.firestore.runTransaction<AppleOwnershipReviewResult>(async (tx) => {
        // Every read happens before the first write.
        const indexSnap = await tx.get(indexRef);
        const indexData = indexSnap.exists ? indexSnap.data() : undefined;
        if (!indexData) return refused('no_review_record');
        const requesterDeleted = await deletionBarrierExists(tx, this.firestore, requester);
        const related: Array<{ ref: FirestoreDocRefLike; data: Record<string, unknown> }> = [];
        for (const id of relatedIds) {
          const ref = bindings.doc(id);
          const snap = await tx.get(ref);
          const data = snap.exists ? snap.data() : undefined;
          if (data && data[APPLE_ORIGINAL_TRANSACTION_FIELD] === originalId) related.push({ ref, data });
        }
        const indexOwner = ownerOf(indexData);

        // Idempotency: the same decision again changes nothing.
        if (input.decision === 'grant' && indexOwner === requester) {
          return { outcome: 'already_resolved', writes: 0 };
        }
        if (requesterDeleted) return refused('requester_deleted');
        const hashes = Array.isArray(indexData.reviewRequesterHashes)
          ? (indexData.reviewRequesterHashes as unknown[]).filter((v): v is string => typeof v === 'string')
          : [];
        const requesterHash = sha256Hex(requester);
        const denied = stringList(indexData[APPLE_DENIED_REQUESTERS_FIELD]);
        // D-189 P1-ADMIT — the admitted (not yet listed) requester can be denied.
        const isAdmitted = indexData[APPLE_REVIEW_ADMITTED_FIELD] === requesterHash;
        if (!hashes.includes(requesterHash) && !(input.decision === 'deny' && isAdmitted)) {
          // D-189 — a repeated deny finds the hash on the denied list:
          // idempotent no-op. (Pre-D-189 documents: the last decision.)
          if (input.decision === 'deny' && (denied.includes(requesterHash) || indexData.reviewDecision === 'deny')) {
            return { outcome: 'already_resolved', writes: 0 };
          }
          // A denied requester is granted only after an explicit reopen; an
          // admitted one only after its own verified claim listed it.
          return refused('requester_not_in_review');
        }

        const decisionFields = {
          reviewDecision: input.decision,
          reviewDecidedAtMs: input.nowMs,
          reviewOperatorHash: input.operatorPrincipalHash,
          reviewDecisionReason: input.reasonCode,
          updatedAt: Timestamp.now(),
        };
        const writer = countingWriter(tx, input.dryRun);

        if (input.decision === 'deny') {
          // P1-OPS — removes only this requester's hash from the review list.
          // The review stays open while other requesters remain.
          // D-189 — the hash moves to the bounded denied list (oldest drops
          // out), so the same requester is not re-listed by a repeat claim.
          const remaining = hashes.filter((h) => h !== requesterHash);
          const nextDenied = [...denied.filter((h) => h !== requesterHash), requesterHash]
            .slice(-APPLE_DENIED_REQUESTER_LIMIT);
          writer.update(indexRef, {
            reviewRequesterHashes: remaining,
            reviewState: remaining.length > 0 ? 'needs_review' : 'denied',
            [APPLE_DENIED_REQUESTERS_FIELD]: nextDenied,
            lastDeniedAtMs: input.nowMs,
            // D-189 P2 — denying the admitted requester lifts the lock.
            ...(isAdmitted ? { [APPLE_REVIEW_LOCK_FIELD]: null, [APPLE_REVIEW_ADMITTED_FIELD]: null } : {}),
            ...decisionFields,
          });
          return { outcome: 'denied', writes: writer.writes };
        }

        // P1-OPS — a grant needs a single remaining requester: every other
        // requester must be denied explicitly first (a stolen JWS + Order ID
        // can put an attacker on the same list).
        if (hashes.some((h) => h !== requesterHash)) return refused('multiple_requesters');
        // Grant. A live recorded owner is never removed (no automatic
        // transfer); a deleted owner (`ownerDeleted`) or none may be replaced.
        if (indexOwner != null) return refused('live_owner');
        if (input.familyShared === true || indexData.reviewReason === 'family_shared') return refused('family_shared');
        if (input.appleStatus !== 'active') return refused('subscription_not_active');
        if (input.orderMatches !== true) return refused('order_mismatch');
        if (overflow) return refused('lookup_overflow');
        if (related.some(({ data }) => { const o = ownerOf(data); return o != null && o !== requester; })) {
          return refused('live_binding');
        }

        const next: Record<string, unknown> = { ...indexData };
        delete next.ownerDeleted;
        delete next.ownerDeletedAtMs;
        writer.set(indexRef, {
          ...next,
          identityKey: requester,
          proof: 'operator_verified',
          ownerSetAt: Timestamp.now(),
          reviewState: 'resolved',
          reviewRequesterHashes: hashes.filter((h) => h !== requesterHash),
          [APPLE_DENIED_REQUESTERS_FIELD]: denied.filter((h) => h !== requesterHash),
          // D-189 — pending one-time `ownership_recovered` answer.
          [APPLE_RECOVERY_ACK_FIELD]: null,
          ...decisionFields,
        });
        const productId = typeof indexData.productId === 'string' ? indexData.productId : '';
        for (const { ref, data } of related) {
          if (!isAnonymized(data)) continue;
          writeAppleBinding(
            writer,
            ref,
            data,
            requester,
            { platform: 'ios', productId: typeof data.productId === 'string' ? data.productId : productId },
            originalId,
            'operator_verified',
          );
        }
        return { outcome: 'granted', writes: writer.writes };
      });
    } catch {
      return refused('store_error');
    }
  }

  /**
   * D-189 P1-DOS — the review list can be flooded by many accounts
   * presenting a stolen JWS, and the operator cannot deny hashes it cannot
   * name. With an operator decision AND purchase evidence (fresh Apple read
   * `active`, Order ID match; not FAMILY_SHARED) and no recorded owner:
   *  - every OTHER listed hash moves to the bounded denied list (oldest
   *    dropped beyond APPLE_DENIED_REQUESTER_LIMIT; the dropped count is
   *    added to `reviewOverflowCount`);
   *  - the requester becomes the ONLY listed requester (also leaving the
   *    denied list if it was there);
   *  - `reviewLockedUntilMs = nowMs + APPLE_REVIEW_ADMIT_LOCK_MS`
   *    (identity-free) keeps new requesters off the list meanwhile.
   * Never a grant (resolveAppleOwnershipReview stays the only grant).
   * Repeat → `already_admitted` (0 writes); dry-run writes nothing.
   */
  async admitAppleOwnershipRequester(input: AppleOwnershipAdmitInput): Promise<AppleOwnershipAdmitResult> {
    const refused = (refusal: AppleOwnershipAdmitRefusal): AppleOwnershipAdmitResult =>
      ({ outcome: 'refused', refusal, writes: 0 });
    const originalId = typeof input?.originalTransactionId === 'string' ? input.originalTransactionId.trim() : '';
    const requester = typeof input?.requesterIdentityKey === 'string' ? input.requesterIdentityKey.trim() : '';
    if (
      !originalId
      || !requester
      || typeof input.operatorPrincipalHash !== 'string' || !OPERATOR_HASH.test(input.operatorPrincipalHash)
      || typeof input.reasonCode !== 'string' || !REVIEW_REASON_CODE.test(input.reasonCode)
      || typeof input.nowMs !== 'number' || !Number.isFinite(input.nowMs) || input.nowMs <= 0
      || typeof input.dryRun !== 'boolean'
      || (input.appleStatus !== 'active' && input.appleStatus !== 'other')
      || typeof input.orderMatches !== 'boolean'
      || (input.familyShared !== undefined && typeof input.familyShared !== 'boolean')
    ) {
      return refused('invalid_input');
    }
    const indexRef = this.firestore
      .collection(APPLE_SUBSCRIPTION_OWNERS_COLLECTION)
      .doc(appleSubscriptionOwnerDocId(originalId));
    try {
      return await this.firestore.runTransaction<AppleOwnershipAdmitResult>(async (tx) => {
        const indexSnap = await tx.get(indexRef);
        const indexData = indexSnap.exists ? indexSnap.data() : undefined;
        if (!indexData) return refused('no_review_record');
        if (await deletionBarrierExists(tx, this.firestore, requester)) return refused('requester_deleted');
        if (ownerOf(indexData) != null) return refused('live_owner');
        if (input.familyShared === true || indexData.reviewReason === 'family_shared') return refused('family_shared');
        if (input.appleStatus !== 'active') return refused('subscription_not_active');
        if (input.orderMatches !== true) return refused('order_mismatch');

        const requesterHash = sha256Hex(requester);
        const hashes = stringList(indexData.reviewRequesterHashes);
        const denied = stringList(indexData[APPLE_DENIED_REQUESTERS_FIELD]);
        const lockedUntil = indexData[APPLE_REVIEW_LOCK_FIELD];
        const locked = typeof lockedUntil === 'number' && Number.isFinite(lockedUntil) && lockedUntil > input.nowMs;
        const others = hashes.filter((h, i) => h !== requesterHash && hashes.indexOf(h) === i);
        // Idempotent: the same requester is already admitted under a live
        // lock and nobody else is listed.
        if (
          locked && indexData[APPLE_REVIEW_ADMITTED_FIELD] === requesterHash
          && others.length === 0 && !denied.includes(requesterHash)
        ) {
          return { outcome: 'already_admitted', writes: 0 };
        }
        const merged = [
          ...denied.filter((h) => h !== requesterHash && !others.includes(h)),
          ...others,
        ];
        const dropped = Math.max(0, merged.length - APPLE_DENIED_REQUESTER_LIMIT);
        const overflow = finiteCount(indexData[APPLE_REVIEW_OVERFLOW_FIELD]);
        const writer = countingWriter(tx, input.dryRun);
        writer.update(indexRef, {
          // P1-ADMIT — never lists the requester: it stays listed only if it
          // already presented a verified JWS from its own session.
          reviewRequesterHashes: hashes.includes(requesterHash) ? [requesterHash] : [],
          [APPLE_DENIED_REQUESTERS_FIELD]: merged.slice(dropped),
          ...(dropped > 0 ? { [APPLE_REVIEW_OVERFLOW_FIELD]: overflow + dropped } : {}),
          [APPLE_REVIEW_ADMITTED_FIELD]: requesterHash,
          [APPLE_REVIEW_LOCK_FIELD]: input.nowMs + APPLE_REVIEW_ADMIT_LOCK_MS,
          reviewState: 'needs_review',
          reviewDecision: 'admit',
          reviewDecidedAtMs: input.nowMs,
          reviewOperatorHash: input.operatorPrincipalHash,
          reviewDecisionReason: input.reasonCode,
          updatedAt: Timestamp.now(),
        });
        return { outcome: 'admitted', writes: writer.writes };
      });
    } catch {
      return refused('store_error');
    }
  }

  /**
   * D-189 — controlled appeal: an authorised operator moves a DENIED
   * requester's hash from the denied list back to the review list. Never a
   * grant, never touches the owner or any binding (a later grant goes through
   * resolveAppleOwnershipReview with all of its checks). Only a requester on
   * the denied list can be re-opened (it once presented a verified JWS of
   * this subscription); the review-list bound is kept (`review_list_full`:
   * the operator denies other entries first). Re-opening a requester already
   * in review → `already_in_review` (0 writes). Dry-run writes nothing.
   */
  async reopenAppleOwnershipReview(input: AppleOwnershipReopenInput): Promise<AppleOwnershipReopenResult> {
    const refused = (refusal: AppleOwnershipReopenRefusal): AppleOwnershipReopenResult =>
      ({ outcome: 'refused', refusal, writes: 0 });
    const originalId = typeof input?.originalTransactionId === 'string' ? input.originalTransactionId.trim() : '';
    const requester = typeof input?.requesterIdentityKey === 'string' ? input.requesterIdentityKey.trim() : '';
    if (
      !originalId
      || !requester
      || typeof input.operatorPrincipalHash !== 'string' || !OPERATOR_HASH.test(input.operatorPrincipalHash)
      || typeof input.reasonCode !== 'string' || !REVIEW_REASON_CODE.test(input.reasonCode)
      || typeof input.nowMs !== 'number' || !Number.isFinite(input.nowMs) || input.nowMs <= 0
      || typeof input.dryRun !== 'boolean'
    ) {
      return refused('invalid_input');
    }
    const indexRef = this.firestore
      .collection(APPLE_SUBSCRIPTION_OWNERS_COLLECTION)
      .doc(appleSubscriptionOwnerDocId(originalId));
    try {
      return await this.firestore.runTransaction<AppleOwnershipReopenResult>(async (tx) => {
        const indexSnap = await tx.get(indexRef);
        const indexData = indexSnap.exists ? indexSnap.data() : undefined;
        if (!indexData) return refused('no_review_record');
        if (await deletionBarrierExists(tx, this.firestore, requester)) return refused('requester_deleted');
        const requesterHash = sha256Hex(requester);
        const hashes = stringList(indexData.reviewRequesterHashes);
        const denied = stringList(indexData[APPLE_DENIED_REQUESTERS_FIELD]);
        if (!denied.includes(requesterHash)) {
          return hashes.includes(requesterHash)
            ? { outcome: 'already_in_review', writes: 0 }
            : refused('requester_not_denied');
        }
        const listed = hashes.includes(requesterHash);
        if (!listed && hashes.length >= APPLE_REVIEW_REQUESTER_LIMIT) return refused('review_list_full');
        const writer = countingWriter(tx, input.dryRun);
        writer.update(indexRef, {
          [APPLE_DENIED_REQUESTERS_FIELD]: denied.filter((h) => h !== requesterHash),
          reviewRequesterHashes: listed ? hashes : [...hashes, requesterHash],
          reviewState: 'needs_review',
          reviewDecision: 'reopen',
          reviewDecidedAtMs: input.nowMs,
          reviewOperatorHash: input.operatorPrincipalHash,
          reviewDecisionReason: input.reasonCode,
          updatedAt: Timestamp.now(),
        });
        return { outcome: 'reopened', writes: writer.writes };
      });
    } catch {
      return refused('store_error');
    }
  }

  async recordStatus(
    bindingKey: string,
    identityKey: string,
    entitlement: EntitlementStatusMeta,
  ): Promise<RecordStatusOutcome> {
    return this.recordStatusByDocId(documentIdFor(bindingKey), identityKey, entitlement);
  }

  async recordStatusByDocId(
    docId: string,
    identityKey: string,
    entitlement: EntitlementStatusMeta,
  ): Promise<RecordStatusOutcome> {
    if (!/^[0-9a-f]{64}$/.test(docId)) return 'not_owned';
    const ref = this.firestore
      .collection(this.collection)
      .doc(docId);
    try {
      return await this.firestore.runTransaction<RecordStatusOutcome>(
        async (tx) => {
          const snap = await tx.get(ref);
          if (!snap.exists) return 'not_owned';
          if (snap.data()?.identityKey !== identityKey) return 'not_owned';
          // G10B — deleting/deleted owner: write nothing (reads before writes).
          if (await deletionBarrierExists(tx, this.firestore, identityKey)) {
            return 'account_deleted';
          }
          // G10B — an older store read never overwrites a newer one.
          if (isOlderSnapshot(snap.data(), entitlement.verifiedAtMs)) return 'stale';
          tx.update(ref, {
            updatedAt: Timestamp.now(),
            ...entitlementDocFields(entitlement),
          });
          return 'recorded';
        },
      );
    } catch {
      return 'error';
    }
  }
}

function writeBinding(
  tx: FirestoreTransactionLike,
  ref: FirestoreDocRefLike,
  snap: FirestoreDocSnapshotLike,
  identityKey: string,
  meta: BindingMeta,
): BindingClaimOutcome {
  const entitlementFields = entitlementDocFields(meta.entitlement);
  const appleFields = appleOriginalTransactionFields(meta);
  if (!snap.exists) {
    tx.set(ref, {
      identityKey,
      platform: meta.platform,
      productId: meta.productId,
      transactionId: meta.transactionId ?? null,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
      ...entitlementFields,
      ...appleFields,
      ...deliveryProofFields(undefined, identityKey, meta),
    });
    return 'claimed';
  }
  const owner = snap.data()?.identityKey;
  // D-186 — iOS: a deleted owner's binding is never handed to whoever claims
  // it next (no first-come rebind). iOS ownership goes through
  // claimAppleSubscription (verified account UUID or review). Android keeps
  // its rebind (the Play account tag is checked before the claim).
  if (owner == null && snap.data()?.rebindEligible === true && meta.platform !== 'ios') {
    tx.update(ref, {
      identityKey,
      rebindEligible: false,
      previousOwnerHash: snap.data()?.previousOwnerHash ?? null,
      reboundAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
      bindingGeneration:
        typeof snap.data()?.bindingGeneration === 'number'
          ? (snap.data()?.bindingGeneration as number) + 1
          : 2,
      ...entitlementFields,
      ...appleFields,
      ...deliveryProofFields(snap.data(), identityKey, meta),
    });
    return 'claimed';
  }
  if (owner === identityKey) {
    // G10B — same monotonic rule as recordStatus: an older store read (e.g.
    // a verify that raced a notice reflection) keeps the newer snapshot.
    // Ownership and the outcome are unchanged.
    const older = meta.entitlement != null
      && isOlderSnapshot(snap.data(), meta.entitlement.verifiedAtMs);
    // RP-02a — the verified Apple id is an identifier, not a snapshot: it is
    // recorded on every owner re-verify (bindings created before RP-02a).
    // D-207 — the delivery proof only goes with an entitlement actually written.
    tx.update(ref, {
      updatedAt: Timestamp.now(),
      ...(older ? {} : entitlementFields),
      ...appleFields,
      ...(older ? {} : deliveryProofFields(snap.data(), identityKey, meta)),
    });
    return 'already_owned';
  }
  return 'owned_by_other';
}

/**
 * D-207 — delivery proof fields for an Android claim that commits an
 * `active` entitlement of a known product (kind matches the product id) to
 * `identityKey`. Empty otherwise (iOS, non-active, unknown product, no
 * snapshot). Keeps the oldest `deliveredAtMs`; the identity hash list only
 * grows. Written only from writeBinding (claim transaction).
 */
function deliveryProofFields(
  existing: Record<string, unknown> | undefined,
  identityKey: string,
  meta: BindingMeta,
): Record<string, unknown> {
  const entitlement = meta.entitlement;
  if (meta.platform !== 'android' || !entitlement || entitlement.status !== 'active') return {};
  const kind = productKind(meta.productId);
  if (kind == null || entitlement.kind !== kind) return {};
  if (typeof identityKey !== 'string' || identityKey.length === 0) return {};
  const hash = sha256Hex(identityKey);
  const hashes = stringList(existing?.[DELIVERED_IDENTITIES_FIELD]);
  return {
    [DELIVERED_AT_FIELD]: finiteMs(existing?.[DELIVERED_AT_FIELD]) ?? Date.now(),
    [DELIVERED_IDENTITIES_FIELD]: hashes.includes(hash) ? hashes : [...hashes, hash],
  };
}

function ownerOf(data: Record<string, unknown> | undefined): string | null {
  const owner = data?.identityKey;
  return typeof owner === 'string' && owner.length > 0 ? owner : null;
}

/** account-deletion.ts left this binding without owner (`rebindEligible`). */
function isAnonymized(data: Record<string, unknown> | undefined): boolean {
  return data != null && ownerOf(data) == null && data.rebindEligible === true;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** String entries of a stored array field (anything else ignored). */
function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

function finiteCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * D-188 — transaction writer that counts writes; on dry-run it records
 * nothing at all (reads pass through, writes are dropped).
 */
function countingWriter(
  tx: FirestoreTransactionLike,
  dryRun: boolean,
): FirestoreTransactionLike & { readonly writes: number } {
  let writes = 0;
  return {
    get: (ref) => tx.get(ref),
    set: (ref, data) => { writes += 1; return dryRun ? undefined : tx.set(ref, data); },
    update: (ref, data) => { writes += 1; return dryRun ? undefined : tx.update(ref, data); },
    delete: (ref) => { writes += 1; return dryRun ? undefined : tx.delete(ref); },
    get writes() { return dryRun ? 0 : writes; },
  };
}

/**
 * D-186 — iOS binding write for a decided owner. A new binding is created;
 * the owner's own binding is refreshed (monotonic snapshot); an anonymized
 * deleted-owner binding is rebound ONLY on token proof (the caller decides).
 */
function writeAppleBinding(
  tx: FirestoreTransactionLike,
  ref: FirestoreDocRefLike,
  data: Record<string, unknown> | undefined,
  identityKey: string,
  meta: BindingMeta,
  originalId: string,
  proof: AppleOwnerProof,
): 'claimed' | 'already_owned' | 'owned_by_other' {
  const entitlementFields = entitlementDocFields(meta.entitlement);
  const ownershipFields: Record<string, unknown> = {
    [APPLE_ORIGINAL_TRANSACTION_FIELD]: originalId,
    ownershipProof: proof,
    ...(proof === 'legacy' ? { legacyUnbound: true } : {}),
  };
  if (!data) {
    tx.set(ref, {
      identityKey,
      platform: 'ios',
      productId: meta.productId,
      transactionId: meta.transactionId ?? null,
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
      ...entitlementFields,
      ...ownershipFields,
    });
    return 'claimed';
  }
  const owner = ownerOf(data);
  if (owner === identityKey) {
    const older = meta.entitlement != null && isOlderSnapshot(data, meta.entitlement.verifiedAtMs);
    tx.update(ref, { updatedAt: Timestamp.now(), ...(older ? {} : entitlementFields), ...ownershipFields });
    return 'already_owned';
  }
  // D-188 — an operator-verified owner (decided review) may also take back
  // an anonymized deleted-owner binding; legacy proof never does.
  if (isAnonymized(data) && (proof === 'token' || proof === 'operator_verified')) {
    tx.update(ref, {
      identityKey,
      rebindEligible: false,
      previousOwnerHash: data.previousOwnerHash ?? null,
      reboundAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
      bindingGeneration: typeof data.bindingGeneration === 'number' ? data.bindingGeneration + 1 : 2,
      ...entitlementFields,
      ...ownershipFields,
    });
    return 'claimed';
  }
  return 'owned_by_other';
}

/** D-186 — records the single verified owner on the ownership document. */
function writeAppleOwner(
  tx: FirestoreTransactionLike,
  ref: FirestoreDocRefLike,
  data: Record<string, unknown> | undefined,
  identityKey: string,
  proof: 'token' | 'legacy',
  productId: string,
): void {
  if (!data) {
    tx.set(ref, {
      identityKey,
      proof,
      platform: 'ios',
      productId,
      ownerSetAt: Timestamp.now(),
      createdAt: Timestamp.now(),
      updatedAt: Timestamp.now(),
    });
    return;
  }
  if (ownerOf(data) !== identityKey) {
    // Only reached when no owner was recorded (a review-only document).
    tx.update(ref, { identityKey, proof, ownerSetAt: Timestamp.now(), updatedAt: Timestamp.now() });
    return;
  }
  if (proof === 'token' && data.proof !== 'token') {
    tx.update(ref, { proof: 'token', updatedAt: Timestamp.now() });
  }
}

/**
 * D-186 / K6 — ownership review record on the existing ownership document
 * (no new collection): state, latest reason, count and SHA-256 hashes of
 * the requesting identities (bounded). The owner, if any, is unchanged.
 */
function writeAppleReview(
  tx: FirestoreTransactionLike,
  ref: FirestoreDocRefLike,
  data: Record<string, unknown> | undefined,
  identityKey: string,
  reason: AppleReviewReason,
  productId: string,
  newEvidence: boolean,
): void {
  const nowMs = Date.now();
  const hashes = stringList(data?.reviewRequesterHashes);
  // D-189 P1-DOS / P1-ADMIT — after an operator admit, only the admitted
  // hash (by this, its own verified claim) or a requester with new token
  // evidence joins the list until the lock ends.
  const lockedUntil = data?.[APPLE_REVIEW_LOCK_FIELD];
  const admitted = data?.[APPLE_REVIEW_ADMITTED_FIELD];
  const locked = typeof lockedUntil === 'number' && Number.isFinite(lockedUntil) && lockedUntil > nowMs
    && typeof admitted === 'string' && admitted.length > 0;
  const requester = sha256Hex(identityKey);
  // D-189 — reached for a denied requester only on new token evidence: it
  // leaves the denied list and is reviewed again.
  const denied = stringList(data?.[APPLE_DENIED_REQUESTERS_FIELD]);
  const leavesDenied = denied.includes(requester);
  // D-189 — a full list never silently drops a requester: the claim still
  // answers review and the overflow is counted (no identity kept).
  let overflowed = false;
  if (!hashes.includes(requester)) {
    if (hashes.length < APPLE_REVIEW_REQUESTER_LIMIT && (!locked || newEvidence || admitted === requester)) {
      hashes.push(requester);
    } else {
      overflowed = true;
    }
  }
  const count = typeof data?.reviewCount === 'number' && Number.isFinite(data.reviewCount) ? data.reviewCount : 0;
  const overflow = finiteCount(data?.[APPLE_REVIEW_OVERFLOW_FIELD]);
  const fields = {
    reviewState: 'needs_review',
    reviewReason: reason,
    reviewRequesterHashes: hashes,
    reviewCount: count + 1,
    lastReviewAtMs: nowMs,
    updatedAt: Timestamp.now(),
    ...(overflowed ? { [APPLE_REVIEW_OVERFLOW_FIELD]: overflow + 1 } : {}),
    ...(leavesDenied ? { [APPLE_DENIED_REQUESTERS_FIELD]: denied.filter((h) => h !== requester) } : {}),
  };
  if (!data) {
    tx.set(ref, {
      identityKey: null,
      platform: 'ios',
      productId,
      firstReviewAtMs: nowMs,
      createdAt: Timestamp.now(),
      ...fields,
    });
    return;
  }
  tx.update(ref, fields);
}

function bindingSnapshot(data: Record<string, unknown> | undefined): BindingSnapshot {
  const text = (value: unknown) => (typeof value === 'string' && value.length > 0 ? value : null);
  const verified = data?.verifiedAtMs;
  return {
    identityKey: text(data?.identityKey),
    platform: text(data?.platform),
    productId: text(data?.productId),
    status: text(data?.status),
    kind: text(data?.kind),
    verifiedAtMs: typeof verified === 'number' && Number.isFinite(verified) ? verified : null,
  };
}

/** RP-02a — iOS only; empty for Android or when no verified id is present. */
function appleOriginalTransactionFields(meta: BindingMeta): Record<string, unknown> {
  const id = meta.platform === 'ios' ? meta.appleOriginalTransactionId?.trim() : '';
  return id ? { [APPLE_ORIGINAL_TRANSACTION_FIELD]: id } : {};
}

function entitlementDocFields(
  entitlement: EntitlementStatusMeta | undefined,
): Record<string, unknown> {
  if (!entitlement) return {};
  return {
    status: entitlement.status,
    expiryAtMs: entitlement.expiryAtMs,
    verifiedAtMs: entitlement.verifiedAtMs,
    kind: entitlement.kind,
  };
}

/**
 * Never durable, never shared across instances — development/test only.
 * Implements the same atomic-claim contract via a per-document promise
 * chain so concurrent-claim tests exercise real serialization semantics,
 * not just sequential calls.
 */
export class InMemoryEntitlementRepository
  implements EntitlementBindingRepository
{
  private readonly docs = new Map<
    string,
    {
      identityKey: string;
      entitlement?: EntitlementStatusMeta;
      platform?: string;
      productId?: string;
    }
  >();
  private readonly queues = new Map<string, Promise<unknown>>();

  async peekOwner(bindingKey: string): Promise<string | null> {
    return this.docs.get(documentIdFor(bindingKey))?.identityKey ?? null;
  }

  async claim(
    bindingKey: string,
    identityKey: string,
    meta?: BindingMeta,
  ): Promise<BindingClaimOutcome> {
    const docId = documentIdFor(bindingKey);
    return this.enqueue(docId, () => {
      const existing = this.docs.get(docId);
      if (!existing) {
        this.docs.set(docId, {
          identityKey,
          entitlement: meta?.entitlement,
          platform: meta?.platform,
          productId: meta?.productId,
        });
        return 'claimed';
      }
      if (existing.identityKey === identityKey) {
        const incoming = meta?.entitlement;
        const older = incoming != null && existing.entitlement != null
          && incoming.verifiedAtMs < existing.entitlement.verifiedAtMs;
        if (!older) existing.entitlement = incoming ?? existing.entitlement;
        return 'already_owned';
      }
      return 'owned_by_other';
    });
  }

  async recordStatus(
    bindingKey: string,
    identityKey: string,
    entitlement: EntitlementStatusMeta,
  ): Promise<RecordStatusOutcome> {
    const docId = documentIdFor(bindingKey);
    return this.enqueue(docId, () => {
      const existing = this.docs.get(docId);
      if (!existing || existing.identityKey !== identityKey) return 'not_owned';
      if (existing.entitlement && entitlement.verifiedAtMs < existing.entitlement.verifiedAtMs) {
        return 'stale';
      }
      existing.entitlement = entitlement;
      return 'recorded';
    });
  }

  async peekBinding(bindingKey: string): Promise<BindingSnapshot | null> {
    const existing = this.docs.get(documentIdFor(bindingKey));
    if (!existing) return null;
    return {
      identityKey: existing.identityKey,
      platform: existing.platform ?? null,
      productId: existing.productId ?? null,
      status: existing.entitlement?.status ?? null,
      kind: existing.entitlement?.kind ?? null,
      verifiedAtMs: existing.entitlement?.verifiedAtMs ?? null,
    };
  }

  private enqueue<T>(key: string, fn: () => T): Promise<T> {
    const prior = this.queues.get(key) ?? Promise.resolve();
    const run = prior.then(fn, fn);
    this.queues.set(
      key,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }
}

/** Storage is unreachable/unconfigured and durability is required — never
 * grant, never silently fall back to a non-durable cache. */
export class FailClosedEntitlementRepository
  implements EntitlementBindingRepository
{
  async peekOwner(): Promise<string | null> {
    return null;
  }

  async claim(): Promise<BindingClaimOutcome> {
    return 'error';
  }

  async recordStatus(): Promise<RecordStatusOutcome> {
    return 'error';
  }

  async peekBinding(): Promise<BindingSnapshot | null> {
    throw new Error('entitlement_storage_unavailable');
  }
}

/**
 * G10C-DURABILITY — one configured Firestore client shared by the
 * entitlement repository, the Premium ack outbox and the Play RTDN path.
 * WP3 (D-196 E2): the client comes from the central factory, which locks the
 * process to the ONE target the WP2 startup gate accepted; a different
 * project or database is refused (never another target's client). A
 * construction failure is NOT cached (the caller fails closed and may try
 * again on its next construction). There is no reset (E4). Holding a client
 * is not evidence that Firestore is reachable: the real client connects
 * lazily.
 */
export function sharedDurableFirestore(
  config: Pick<AppConfig, 'firebaseProjectId' | 'firestoreDatabaseId'>,
): Firestore {
  if (!config.firebaseProjectId) throw new Error('firestore_project_missing');
  return durableFirestoreFor(config);
}

export function createEntitlementRepository(
  config: AppConfig,
): EntitlementBindingRepository {
  if (!config.entitlementDurableRequired) {
    return new InMemoryEntitlementRepository();
  }
  if (!config.firebaseProjectId) {
    return new FailClosedEntitlementRepository();
  }
  try {
    return new FirestoreEntitlementRepository(sharedDurableFirestore(config));
  } catch {
    return new FailClosedEntitlementRepository();
  }
}
