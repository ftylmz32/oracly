/**
 * Billing-only Play QA. The spend gate stays in force everywhere else.
 * The flag does nothing on the production service or the default database.
 */
export const PLAY_QA_DATABASE_ID = 'oracly-play-qa';
export const PLAY_QA_SERVICE = 'oracly-api-play-qa';
/** QA's own reading staging bucket and task queue (live QA configuration, Q-36). */
export const PLAY_QA_STAGING_BUCKET = 'oracly-7f613-reading-staging-qa-ew1';
export const PLAY_QA_TASK_QUEUE = 'oracly-reading-qa';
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
