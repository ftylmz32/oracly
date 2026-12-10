/**
 * Billing-only Play QA. The spend gate stays in force everywhere else.
 * The flag does nothing on the production service or the default database.
 */
export const PLAY_QA_DATABASE_ID = 'oracly-play-qa';
export const PLAY_QA_SERVICE = 'oracly-api-play-qa';
/** QA's own reading staging bucket and task queue (live QA configuration, Q-36). */
export const PLAY_QA_STAGING_BUCKET = 'oracly-7f613-reading-staging-qa-ew1';
export const PLAY_QA_TASK_QUEUE = 'oracly-reading-qa';
/** IOS-REL-02A — isolated Apple App Review Sandbox service and Firestore database. */
export const IOS_REVIEW_DATABASE_ID = 'oracly-ios-review';
export const IOS_REVIEW_SERVICE = 'oracly-api-ios-review';
export const IOS_REVIEW_STAGING_BUCKET = 'oracly-7f613-reading-staging-ios-review-ew1';
export const IOS_REVIEW_TASK_QUEUE = 'oracly-reading-ios-review';
export const IOS_REVIEW_RUNTIME_ACCOUNT = 'oracly-api-ios-review-runtime@oracly-7f613.iam.gserviceaccount.com';

export function isSandboxLedgerService(serviceName: string | null | undefined): boolean {
  return serviceName === PLAY_QA_SERVICE || serviceName === IOS_REVIEW_SERVICE;
}

export function expectedSandboxDatabaseFor(serviceName: string | null | undefined): string | null {
  if (serviceName === PLAY_QA_SERVICE) return PLAY_QA_DATABASE_ID;
  if (serviceName === IOS_REVIEW_SERVICE) return IOS_REVIEW_DATABASE_ID;
  return null;
}
/** A verified Firebase subject's identity key (`auth/identity.ts`). */
const VERIFIED_IDENTITY_KEY = /^sub:[0-9a-f]{24}$/;
const QA_NOTIFICATION_ALLOWLIST_MAX = 50;

/**
 * QA notification allowlist from ORACLY_QA_READING_TEST_USERS (comma-separated
 * verified identity keys). Blank, missing, oversized or any malformed entry
 * yields an empty set, which lets nobody receive a QA push.
 */
export function parseQaNotificationAllowlist(raw: string | null | undefined): ReadonlySet<string> {
  if (raw == null || raw.trim() === '') return new Set();
  const entries = raw.split(',').map((item) => item.trim()).filter((item) => item.length > 0);
  if (entries.length === 0 || entries.length > QA_NOTIFICATION_ALLOWLIST_MAX) return new Set();
  if (!entries.every((item) => VERIFIED_IDENTITY_KEY.test(item))) return new Set();
  return new Set(entries);
}

/** True only for a verified identity key that the QA allowlist names. */
export function qaNotificationAllowed(ownerUserId: string, allowlist: ReadonlySet<string>): boolean {
  return VERIFIED_IDENTITY_KEY.test(ownerUserId) && allowlist.has(ownerUserId);
}

export const PLAY_QA_RUNTIME_ACCOUNT = 'oracly-api-qa-runtime@oracly-7f613.iam.gserviceaccount.com';
/** Deterministic Cloud Run host of the production service (project number 1075374196330). */
export const PRODUCTION_DETERMINISTIC_HOST = 'oracly-api-1075374196330.europe-west1.run.app';

export function readingBillingQaActive(input: {
  requested: boolean;
  firestoreDatabaseId: string;
  serviceName: string | null;
}): boolean {
  return input.requested
    && input.firestoreDatabaseId === PLAY_QA_DATABASE_ID
    && input.serviceName === PLAY_QA_SERVICE;
}

/** QA may offer a store purchase while fulfillment and the spend guard stay shut. */
export function catalogPurchasable(input: {
  admitted: boolean;
  budgetOpen: boolean;
  billingQa: boolean;
}): boolean {
  return input.admitted && (input.billingQa || input.budgetOpen);
}

/** A paid, promo, or rewarded purchase is not a license-tester purchase. */
export function billingQaRejectsPurchase(
  billingQa: boolean,
  licenseTest: boolean | undefined,
): boolean {
  return billingQa && licenseTest !== true;
}
