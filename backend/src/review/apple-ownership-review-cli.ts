/**
 * D-188 K5/K6 — operator tool for Apple subscription ownership review
 * (`appleSubscriptionOwners` review records written by D-186). Same pattern as
 * review-access-cli.ts: DRY RUN by default, `--apply` writes, the target must
 * be explicit and match the environment byte for byte (never a default DB).
 *
 *   FIREBASE_PROJECT_ID=<p> FIRESTORE_DATABASE_ID=<db> \
 *   ORACLY_OWNERSHIP_REVIEW_OPERATORS=<email[,email]> \
 *     npx tsx src/review/apple-ownership-review-cli.ts --project=<p> --database=<db> \
 *       status  --orig-hash=<sha256 of original transaction id>
 *       resolve --orig=<originalTransactionId> --uid=<firebase uid | sub:identityKey>
 *               --order-id=<Apple Order ID> --decision=grant|deny --reason=<code> [--apply]
 *       reopen  --orig=<originalTransactionId> --uid=<firebase uid | sub:identityKey>
 *               --reason=<code> [--apply]
 *
 * D-189 `reopen`: controlled appeal. Only an authorised operator moves a
 * DENIED requester back into review (repository `reopenAppleOwnershipReview`);
 * it never grants, never touches the owner, makes no Apple call, and passes
 * every gate below (target, operator, allowlist, production apply lock).
 * `status` prints only counts for the denied list / review overflow.
 *
 *       admit   --orig=<originalTransactionId> --uid=<firebase uid | sub:identityKey>
 *               --order-id=<Apple Order ID> --reason=<code> [--apply]
 *
 * D-189 P1-DOS `admit`: the SAME purchase-evidence flow as `resolve` grant
 * (Order ID lookup → original id / not revoked / not FAMILY_SHARED → fresh
 * Apple status active), then repository `admitAppleOwnershipRequester` makes
 * the requester the only reviewed one and locks the review list. It NEVER
 * grants; every gate below applies. `status` shows `reviewLocked` (boolean).
 *
 * Operator identity (K1) is NEVER taken from free text: the principal is the
 * Google identity of the credentials this process runs with (ADC), resolved
 * by `resolveOperatorPrincipalFromAdc`. `--actor` is ignored for
 * authorization. The principal must be a USER account listed in
 * ORACLY_OWNERSHIP_REVIEW_OPERATORS (empty / unset → everyone refused).
 * Only sha256(principal) is ever written to the audit line.
 *
 * Production apply gate: on the production target (`oracly-7f613` /
 * `(default)`) `--apply` is ALWAYS refused while the code constant
 * PRODUCTION_APPLY_ENABLED is false. No environment value can open it (the
 * runner controls its own env, so an env switch is no gate — Auditor P1-1 /
 * Security P1-K1). Enabling it is a PO-approved code change, only after a real
 * operator identity, an independent audit record (Cloud Audit Logs) and
 * least-privilege access have been verified (PO D-188). Production dry-run,
 * QA and emulator apply are unchanged.
 *
 * Grant: Order ID → Apple order lookup (purchase evidence only, K2; the Order
 * ID is never stored or printed) must name this original transaction, not
 * revoked, not family-shared → fresh Apple status must be `active` (refund /
 * revoke / expiry refused) → repository decides account ownership (requester
 * in the review list, no deletion barrier, no live other owner) atomically.
 * Deny: no Apple call. Every attempt emits one audit line with hashes only.
 * Exit codes: 0 ok / dry-run / already resolved, 2 usage or target refused,
 * 3 operator refused, 4 decision refused (stays needs_review).
 */
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Firestore } from '@google-cloud/firestore';
import { identityKeyFromSubject } from '../auth/identity.js';
import {
  APPLE_SUBSCRIPTION_OWNERS_COLLECTION,
  FirestoreEntitlementRepository,
  appleSubscriptionOwnerDocId,
  type FirestoreLike,
} from '../billing/entitlement-repository.js';
import type { BillingVerifyResult } from '../billing/types.js';
import {
  APPROVED_EMULATOR_PROJECTS,
  LIVE_PROJECT_ID,
  PLAY_QA_DATABASE_ID,
  PRODUCTION_DATABASE_ID,
  resolveFirestoreTarget,
} from '../firestore-target-policy.js';
import { assertNotSensitive } from '../logging.js';

// ---- economy contract (implemented in billing/; injected here) ------------

export type AppleOrderLookupResult =
  | {
      result: 'found';
      transactions: Array<{
        originalTransactionId: string;
        productId: string;
        inAppOwnershipType?: string;
        revoked: boolean;
      }>;
    }
  | { result: 'not_found' | 'invalid' | 'unavailable' };

export type ResolveAppleOwnershipReviewInput = {
  originalTransactionId: string;
  requesterIdentityKey: string;
  decision: 'grant' | 'deny';
  operatorPrincipalHash: string;
  reasonCode: string;
  nowMs: number;
  dryRun: boolean;
  appleStatus: 'active' | 'other';
  orderMatches: boolean;
  /** Verified FAMILY_SHARED on the order or the fresh latest transaction. */
  familyShared?: boolean;
};

export type ResolveAppleOwnershipReviewResult = {
  outcome: 'granted' | 'denied' | 'already_resolved' | 'refused';
  refusal?: string;
  writes?: unknown;
};

/**
 * D-189 — operator re-opening of a DENIED requester (controlled appeal on new
 * evidence). The repository moves the requester hash from the denied list
 * back to the review list; it never grants and never touches the owner.
 */
export type ReopenAppleOwnershipReviewInput = {
  originalTransactionId: string;
  requesterIdentityKey: string;
  operatorPrincipalHash: string;
  reasonCode: string;
  nowMs: number;
  dryRun: boolean;
};

export type ReopenAppleOwnershipReviewResult = {
  outcome: string;
  refusal?: string;
  writes?: unknown;
};

/**
 * D-189 P1-DOS — operator admit after verified purchase evidence: the
 * requester becomes the only reviewed one (others move to the denied list)
 * and the review list is locked. NEVER a grant.
 */
export type AdmitAppleOwnershipRequesterInput = {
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

export type AdmitAppleOwnershipRequesterResult = {
  outcome: string;
  refusal?: string;
  writes?: unknown;
};

export type OwnershipReviewRepository = {
  resolveAppleOwnershipReview(input: ResolveAppleOwnershipReviewInput): Promise<ResolveAppleOwnershipReviewResult>;
  reopenAppleOwnershipReview?(input: ReopenAppleOwnershipReviewInput): Promise<ReopenAppleOwnershipReviewResult>;
  admitAppleOwnershipRequester?(input: AdmitAppleOwnershipRequesterInput): Promise<AdmitAppleOwnershipRequesterResult>;
};

export type OperatorPrincipal = { principal: string; kind: 'user' | 'service_account' };

export type OwnershipReviewDeps = {
  store?: FirestoreLike;
  now?: () => number;
  out?: (line: string) => void;
  audit?: (record: Record<string, unknown>) => void;
  resolveOperatorPrincipal?: () => Promise<OperatorPrincipal>;
  lookUpAppleOrder?: (orderId: string) => Promise<AppleOrderLookupResult>;
  readAppleSubscription?: (originalTransactionId: string, productId: string) => Promise<BillingVerifyResult>;
  repository?: OwnershipReviewRepository;
};

// ---- helpers ---------------------------------------------------------------

type Args = Record<string, string | boolean>;
type TargetKind = 'production' | 'qa' | 'emulator';

export const OPERATOR_ALLOWLIST_ENV = 'ORACLY_OWNERSHIP_REVIEW_OPERATORS';
/**
 * D-188 — production apply lock. A code constant on purpose: never read from
 * env or flags. Changing it requires explicit PO approval (see header).
 */
export const PRODUCTION_APPLY_ENABLED = false as boolean;

const ORDER_ID_SHAPE = /^[A-Z0-9]{6,20}$/i;
const ORIG_SHAPE = /^[0-9]{6,32}$/;
const SHA256_SHAPE = /^[0-9a-f]{64}$/;
const CODE_SHAPE = /^[a-z][a-z0-9_]{1,47}$/;
const SUBJECT_KEY_SHAPE = /^sub:[0-9a-f]{24}$/;
const FIREBASE_UID_SHAPE = /^[A-Za-z0-9_-]{6,128}$/;

function parseArgs(argv: readonly string[]): { command: string | null; args: Args } {
  const args: Args = {};
  let command: string | null = null;
  for (const raw of argv) {
    if (raw.startsWith('--')) {
      const [k, ...rest] = raw.slice(2).split('=');
      args[k] = rest.length ? rest.join('=') : true;
    } else if (!command) {
      command = raw;
    }
  }
  return { command, args };
}

function str(args: Args, key: string): string {
  return typeof args[key] === 'string' ? (args[key] as string) : '';
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Only short lowercase codes ever leave this module from a dependency. */
function safeCode(value: unknown, fallback: string): string {
  return typeof value === 'string' && CODE_SHAPE.test(value) ? value : fallback;
}

type TargetDecision = { ok: true; kind: TargetKind; project: string; database: string } | { ok: false; code: string };

/**
 * Exact target check (firestore-target-policy rules): flags and env both
 * present and byte-equal; the live project only with the production or Play
 * QA database and no emulator host; the demo project only through the
 * central policy's emulator context (loopback host required).
 */
export function resolveOwnershipReviewTarget(args: Args, env: NodeJS.ProcessEnv): TargetDecision {
  const project = str(args, 'project');
  const database = str(args, 'database');
  const envProject = env.FIREBASE_PROJECT_ID ?? '';
  const envDatabase = env.FIRESTORE_DATABASE_ID ?? '';
  if (!project || !database || !envProject || !envDatabase) return { ok: false, code: 'target_not_explicit' };
  if (project !== envProject || database !== envDatabase) return { ok: false, code: 'target_flag_env_mismatch' };
  if (project === LIVE_PROJECT_ID) {
    if (env.FIRESTORE_EMULATOR_HOST !== undefined) return { ok: false, code: 'target_emulator_host_with_live_project' };
    if (database === PRODUCTION_DATABASE_ID) return { ok: true, kind: 'production', project, database };
    if (database === PLAY_QA_DATABASE_ID) return { ok: true, kind: 'qa', project, database };
    return { ok: false, code: 'target_database_unapproved' };
  }
  if (APPROVED_EMULATOR_PROJECTS.includes(project)) {
    const decision = resolveFirestoreTarget({
      context: 'emulator',
      appEnv: env.APP_ENV ?? null,
      nodeEnv: env.NODE_ENV ?? null,
      cloudRunService: env.K_SERVICE ?? null,
      cloudRunJob: env.CLOUD_RUN_JOB ?? null,
      projectId: project,
      databaseId: database,
      emulatorHost: env.FIRESTORE_EMULATOR_HOST ?? null,
    });
    if (!decision.ok) return { ok: false, code: `target_${decision.code}` };
    return { ok: true, kind: 'emulator', project, database };
  }
  return { ok: false, code: 'target_project_unapproved' };
}

function parseAllowlist(env: NodeJS.ProcessEnv): Set<string> {
  return new Set(
    (env[OPERATOR_ALLOWLIST_ENV] ?? '')
      .split(',')
      .map((v) => v.trim().toLowerCase())
      .filter((v) => v.length > 0),
  );
}

/** Firebase uid → `sub:` identity key; an existing `sub:` key is kept. */
function requesterIdentityKey(raw: string): string | null {
  if (SUBJECT_KEY_SHAPE.test(raw)) return raw;
  if (raw.includes(':') || !FIREBASE_UID_SHAPE.test(raw)) return null;
  return identityKeyFromSubject(raw);
}

const USER_MESSAGE: Record<string, string> = {
  granted: 'ownership_review_granted',
  already_resolved: 'ownership_review_already_resolved',
  denied: 'ownership_review_denied',
  refused: 'ownership_review_pending',
  reopened: 'ownership_review_pending',
  already_in_review: 'ownership_review_pending',
};

/** D-189 — repository outcomes of `reopen` that are not a refusal. */
const REOPEN_OK_OUTCOMES = new Set(['reopened', 'already_in_review']);
/** D-189 P1-DOS — repository outcomes of `admit` that are not a refusal. */
const ADMIT_OK_OUTCOMES = new Set(['admitted', 'already_admitted']);
const COMMANDS = new Set(['status', 'resolve', 'reopen', 'admit']);
/** D-189 P1-DOS — economy APPLE_REVIEW_LOCK_FIELD; only a boolean leaves the CLI. */
const REVIEW_LOCK_FIELD = 'reviewLockedUntilMs';

/** D-189 — economy owner-index field names (counts only ever leave the CLI). */
const DENIED_REQUESTERS_FIELD = 'deniedRequesterHashes';
const REVIEW_OVERFLOW_FIELD = 'reviewOverflowCount';

/**
 * Default operator principal: the Google identity behind ADC, asked from
 * Google (tokeninfo of the live access token), never from local text. For a
 * service-account credential the declared `client_email` must agree.
 * NOT verified against a real environment in D-188 (no credentials used).
 */
export async function resolveOperatorPrincipalFromAdc(): Promise<OperatorPrincipal> {
  const { GoogleAuth, OAuth2Client } = await import('google-auth-library');
  const auth = new GoogleAuth({
    scopes: [
      'https://www.googleapis.com/auth/cloud-platform',
      'https://www.googleapis.com/auth/userinfo.email',
    ],
  });
  const token = await auth.getAccessToken();
  if (!token) throw new Error('operator_identity_unavailable');
  const info = await new OAuth2Client().getTokenInfo(token);
  const email = (info.email ?? '').trim().toLowerCase();
  const verified = info.email_verified === true || String(info.email_verified) === 'true';
  if (!email || !verified) throw new Error('operator_identity_unverified');
  let declared = '';
  try {
    declared = ((await auth.getCredentials()).client_email ?? '').trim().toLowerCase();
  } catch {
    declared = '';
  }
  if (declared && declared !== email) throw new Error('operator_identity_ambiguous');
  return { principal: email, kind: email.endsWith('.gserviceaccount.com') ? 'service_account' : 'user' };
}

/** Production wiring. Fails closed while the economy contract is missing. */
async function defaultAppleDeps(env: NodeJS.ProcessEnv): Promise<
  | { ok: true; lookUp: NonNullable<OwnershipReviewDeps['lookUpAppleOrder']>; read: NonNullable<OwnershipReviewDeps['readAppleSubscription']> }
  | { ok: false; code: string }
> {
  const { loadConfig } = await import('../config.js');
  const { createBillingProviders } = await import('../billing/verify.js');
  const apple = createBillingProviders(loadConfig(env)).apple as unknown as {
    configured: boolean;
    lookUpAppleOrder?: (orderId: string) => Promise<AppleOrderLookupResult>;
    readAppleSubscription?: (o: string, p: string) => Promise<BillingVerifyResult>;
  };
  if (!apple.configured) return { ok: false, code: 'apple_not_configured' };
  if (typeof apple.lookUpAppleOrder !== 'function') return { ok: false, code: 'apple_order_lookup_not_wired' };
  if (typeof apple.readAppleSubscription !== 'function') return { ok: false, code: 'apple_read_not_wired' };
  return {
    ok: true,
    lookUp: (orderId) => apple.lookUpAppleOrder!(orderId),
    read: (o, p) => apple.readAppleSubscription!(o, p),
  };
}

// ---- command ---------------------------------------------------------------

export async function runAppleOwnershipReview(
  argv: string[],
  env: NodeJS.ProcessEnv,
  deps: OwnershipReviewDeps = {},
): Promise<number> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const audit =
    deps.audit ??
    ((record: Record<string, unknown>) => console.log(JSON.stringify(record)));
  const now = deps.now ?? (() => Date.now());
  const { command, args } = parseArgs(argv);
  const apply = args.apply === true;
  const mode = apply ? 'apply' : 'dry-run';

  // Audit / output carry only allowlisted fields: codes, booleans, hashes.
  const auditRecord: Record<string, unknown> = {
    audit: 'apple_ownership_review',
    command: command !== null && COMMANDS.has(command) ? command : 'invalid',
    dryRun: !apply,
  };
  const emit = (code: number, result: Record<string, unknown>): number => {
    const line = JSON.stringify({ command: auditRecord.command, mode, ...result });
    const auditLine = { ...auditRecord, ...pick(result, ['outcome', 'refusal', 'target']), atMs: now() };
    assertNotSensitive(line);
    assertNotSensitive(JSON.stringify(auditLine));
    audit(auditLine);
    out(line);
    return code;
  };

  if (command === null || !COMMANDS.has(command)) {
    out(
      'usage: <status --orig-hash=<sha256> | resolve --orig=<id> --uid=<uid> --order-id=<id> ' +
        '--decision=grant|deny --reason=<code> [--apply] | reopen --orig=<id> --uid=<uid> ' +
        '--reason=<code> [--apply] | admit --orig=<id> --uid=<uid> --order-id=<id> ' +
        '--reason=<code> [--apply]> --project=<p> --database=<db>',
    );
    return 2;
  }

  const target = resolveOwnershipReviewTarget(args, env);
  if (!target.ok) return emit(2, { outcome: 'refused', refusal: target.code });
  auditRecord.target = target.kind;

  // K1 — operator identity from the running credentials, never from --actor.
  const allowlist = parseAllowlist(env);
  if (allowlist.size === 0) return emit(3, { outcome: 'refused', refusal: 'operator_allowlist_empty', target: target.kind });
  let operator: OperatorPrincipal;
  try {
    operator = await (deps.resolveOperatorPrincipal ?? resolveOperatorPrincipalFromAdc)();
  } catch {
    return emit(3, { outcome: 'refused', refusal: 'operator_identity_unavailable', target: target.kind });
  }
  const principal = typeof operator?.principal === 'string' ? operator.principal.trim().toLowerCase() : '';
  if (!principal) return emit(3, { outcome: 'refused', refusal: 'operator_identity_unavailable', target: target.kind });
  const operatorPrincipalHash = sha256Hex(principal);
  auditRecord.operatorPrincipalHash = operatorPrincipalHash;
  if (operator.kind !== 'user') return emit(3, { outcome: 'refused', refusal: 'operator_kind_not_allowed', target: target.kind });
  if (!allowlist.has(principal)) return emit(3, { outcome: 'refused', refusal: 'operator_not_authorized', target: target.kind });

  if (apply && target.kind === 'production' && !PRODUCTION_APPLY_ENABLED) {
    return emit(3, { outcome: 'refused', refusal: 'apply_disabled_pending_audit_verification', target: target.kind });
  }

  let store = deps.store;
  const getStore = (): FirestoreLike => {
    store ??= new Firestore({ projectId: target.project, databaseId: target.database }) as unknown as FirestoreLike;
    return store;
  };

  if (command === 'status') {
    const origHash = str(args, 'orig-hash');
    if (!SHA256_SHAPE.test(origHash)) return emit(2, { outcome: 'refused', refusal: 'orig_hash_invalid', target: target.kind });
    auditRecord.origHash = origHash;
    const snap = await getStore().collection(APPLE_SUBSCRIPTION_OWNERS_COLLECTION).doc(origHash).get();
    const data = snap.exists ? snap.data() : undefined;
    const hashes = Array.isArray(data?.reviewRequesterHashes) ? data!.reviewRequesterHashes : [];
    // D-189 — counts only; no denied hash ever leaves the CLI.
    const denied = Array.isArray(data?.[DENIED_REQUESTERS_FIELD]) ? (data![DENIED_REQUESTERS_FIELD] as unknown[]) : [];
    const overflow = data?.[REVIEW_OVERFLOW_FIELD];
    const lockedUntil = data?.[REVIEW_LOCK_FIELD];
    return emit(0, {
      outcome: 'status',
      target: target.kind,
      record: snap.exists,
      ownerPresent: typeof data?.identityKey === 'string' && data.identityKey.length > 0,
      proof: safeCode(data?.proof, data?.proof == null ? '' : 'other') || null,
      reviewState: safeCode(data?.reviewState, data?.reviewState == null ? '' : 'other') || null,
      reviewReason: safeCode(data?.reviewReason, data?.reviewReason == null ? '' : 'other') || null,
      reviewCount: typeof data?.reviewCount === 'number' ? data.reviewCount : 0,
      requesterCount: hashes.length,
      deniedCount: denied.length,
      reviewOverflowCount: typeof overflow === 'number' && Number.isFinite(overflow) && overflow >= 0 ? Math.floor(overflow) : 0,
      reviewLocked: typeof lockedUntil === 'number' && Number.isFinite(lockedUntil) && lockedUntil > now(),
      lastReviewAtMs: typeof data?.lastReviewAtMs === 'number' ? data.lastReviewAtMs : null,
    });
  }

  if (command === 'reopen') return reopen();

  // ---- resolve ----
  const orig = str(args, 'orig').trim();
  if (!ORIG_SHAPE.test(orig)) return emit(2, { outcome: 'refused', refusal: 'orig_invalid', target: target.kind });
  auditRecord.origHash = appleSubscriptionOwnerDocId(orig);
  const identityKey = requesterIdentityKey(str(args, 'uid').trim());
  if (!identityKey) return emit(2, { outcome: 'refused', refusal: 'uid_invalid', target: target.kind });
  auditRecord.requesterHash = sha256Hex(identityKey);
  // D-189 `admit` has no decision: it needs the same purchase evidence as a
  // grant (below) but never grants. `decision === null` ⇔ admit.
  let decision: 'grant' | 'deny' | null = null;
  if (command === 'resolve') {
    const rawDecision = str(args, 'decision');
    if (rawDecision !== 'grant' && rawDecision !== 'deny') {
      return emit(2, { outcome: 'refused', refusal: 'decision_invalid', target: target.kind });
    }
    decision = rawDecision;
    auditRecord.decision = decision;
  }
  const reasonCode = str(args, 'reason');
  if (!CODE_SHAPE.test(reasonCode)) return emit(2, { outcome: 'refused', refusal: 'reason_invalid', target: target.kind });
  auditRecord.reasonCode = reasonCode;

  const refuse = (refusal: string) =>
    emit(4, { outcome: 'refused', refusal, target: target.kind, userMessageKey: USER_MESSAGE.refused });

  let appleStatus: 'active' | 'other' = 'other';
  let orderMatches = false;
  let familyShared = false;
  if (decision === 'grant' || decision === null) {
    const orderId = str(args, 'order-id').trim();
    if (!ORDER_ID_SHAPE.test(orderId)) return refuse('order_id_invalid');
    let lookUp = deps.lookUpAppleOrder;
    let read = deps.readAppleSubscription;
    if (!lookUp || !read) {
      const wired = await defaultAppleDeps(env).catch(() => ({ ok: false as const, code: 'apple_not_configured' }));
      if (!wired.ok) return refuse(wired.code);
      lookUp ??= wired.lookUp;
      read ??= wired.read;
    }
    let order: AppleOrderLookupResult;
    try {
      order = await lookUp(orderId);
    } catch {
      return refuse('apple_unavailable');
    }
    if (order.result === 'not_found') return refuse('order_not_found');
    if (order.result === 'invalid') return refuse('order_id_invalid');
    if (order.result !== 'found') return refuse('apple_unavailable');
    const match = order.transactions.find((t) => t.originalTransactionId === orig);
    if (!match) return refuse('order_mismatch');
    if (match.revoked !== false) return refuse('order_revoked');
    if (match.inAppOwnershipType === 'FAMILY_SHARED') return refuse('order_family_shared');
    orderMatches = true;
    let fresh: BillingVerifyResult;
    try {
      fresh = await read(orig, match.productId);
    } catch {
      return refuse('apple_unavailable');
    }
    if (fresh.status === 'error' || fresh.status === 'unverified') return refuse('apple_unavailable');
    if (fresh.status !== 'active') return refuse('subscription_not_active');
    appleStatus = 'active';
    // Order row already refused above when FAMILY_SHARED; the fresh latest
    // transaction is forwarded so the repository refuses it too.
    familyShared = match.inAppOwnershipType === 'FAMILY_SHARED' || fresh.appleInAppOwnershipType === 'FAMILY_SHARED';
  }

  let repository = deps.repository;
  if (!repository) {
    const candidate = new FirestoreEntitlementRepository(getStore()) as unknown as Partial<OwnershipReviewRepository>;
    if (typeof candidate.resolveAppleOwnershipReview !== 'function') return refuse('ownership_review_repository_not_wired');
    repository = candidate as OwnershipReviewRepository;
  }

  // ---- D-189 admit: evidence verified above; never a grant ----
  if (decision === null) {
    if (typeof repository.admitAppleOwnershipRequester !== 'function') return refuse('ownership_admit_not_wired');
    let admitted: AdmitAppleOwnershipRequesterResult;
    try {
      admitted = await repository.admitAppleOwnershipRequester({
        originalTransactionId: orig,
        requesterIdentityKey: identityKey,
        operatorPrincipalHash,
        reasonCode,
        nowMs: now(),
        dryRun: !apply,
        appleStatus,
        orderMatches,
        familyShared,
      });
    } catch {
      return refuse('repository_error');
    }
    const admitOutcome = typeof admitted?.outcome === 'string' ? admitted.outcome : '';
    if (ADMIT_OK_OUTCOMES.has(admitOutcome)) {
      return emit(0, {
        outcome: admitOutcome,
        target: target.kind,
        writes: typeof admitted.writes === 'number' ? admitted.writes : null,
        userMessageKey: USER_MESSAGE.refused,
      });
    }
    return refuse(safeCode(admitted?.refusal, 'repository_refused'));
  }

  let result: ResolveAppleOwnershipReviewResult;
  try {
    result = await repository.resolveAppleOwnershipReview({
      originalTransactionId: orig,
      requesterIdentityKey: identityKey,
      decision,
      operatorPrincipalHash,
      reasonCode,
      nowMs: now(),
      dryRun: !apply,
      appleStatus,
      orderMatches,
      familyShared,
    });
  } catch {
    return refuse('repository_error');
  }
  const outcome = result?.outcome;
  if (outcome === 'granted' || outcome === 'denied' || outcome === 'already_resolved') {
    return emit(0, {
      outcome,
      target: target.kind,
      writes: typeof result.writes === 'number' ? result.writes : null,
      userMessageKey: USER_MESSAGE[outcome],
    });
  }
  return refuse(safeCode(result?.refusal, 'repository_refused'));

  /**
   * D-189 — `reopen`: an operator moves a DENIED requester back into review
   * after new evidence. Never a grant (a later `resolve --decision=grant`
   * still needs Order ID + fresh Apple state); no Apple call; the owner is
   * never touched. Reached only after target, operator identity, allowlist
   * and the production apply lock above. Dry-run by default.
   */
  async function reopen(): Promise<number> {
    if (!target.ok) return emit(2, { outcome: 'refused', refusal: 'target_invalid' });
    const kind = target.kind;
    const reopenOrig = str(args, 'orig').trim();
    if (!ORIG_SHAPE.test(reopenOrig)) return emit(2, { outcome: 'refused', refusal: 'orig_invalid', target: kind });
    auditRecord.origHash = appleSubscriptionOwnerDocId(reopenOrig);
    const key = requesterIdentityKey(str(args, 'uid').trim());
    if (!key) return emit(2, { outcome: 'refused', refusal: 'uid_invalid', target: kind });
    auditRecord.requesterHash = sha256Hex(key);
    const reason = str(args, 'reason');
    if (!CODE_SHAPE.test(reason)) return emit(2, { outcome: 'refused', refusal: 'reason_invalid', target: kind });
    auditRecord.reasonCode = reason;
    const refuseReopen = (refusal: string) =>
      emit(4, { outcome: 'refused', refusal, target: kind, userMessageKey: USER_MESSAGE.refused });

    let repo = deps.repository;
    if (!repo) {
      const candidate = new FirestoreEntitlementRepository(getStore()) as unknown as Partial<OwnershipReviewRepository>;
      if (typeof candidate.resolveAppleOwnershipReview !== 'function') return refuseReopen('ownership_review_repository_not_wired');
      repo = candidate as OwnershipReviewRepository;
    }
    if (typeof repo.reopenAppleOwnershipReview !== 'function') return refuseReopen('ownership_reopen_not_wired');
    let reopened: ReopenAppleOwnershipReviewResult;
    try {
      reopened = await repo.reopenAppleOwnershipReview({
        originalTransactionId: reopenOrig,
        requesterIdentityKey: key,
        operatorPrincipalHash,
        reasonCode: reason,
        nowMs: now(),
        dryRun: !apply,
      });
    } catch {
      return refuseReopen('repository_error');
    }
    const reopenOutcome = typeof reopened?.outcome === 'string' ? reopened.outcome : '';
    if (REOPEN_OK_OUTCOMES.has(reopenOutcome)) {
      return emit(0, {
        outcome: reopenOutcome,
        target: kind,
        writes: typeof reopened.writes === 'number' ? reopened.writes : null,
        userMessageKey: USER_MESSAGE[reopenOutcome],
      });
    }
    return refuseReopen(safeCode(reopened?.refusal, 'repository_refused'));
  }
}

function pick(source: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const key of keys) if (source[key] !== undefined) picked[key] = source[key];
  return picked;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runAppleOwnershipReview(process.argv.slice(2), process.env).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      console.error('apple_ownership_review_failed');
      process.exitCode = 1;
    },
  );
}
