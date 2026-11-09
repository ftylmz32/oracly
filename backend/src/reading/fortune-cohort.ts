/**
 * Cohort decision. A client header is not an input and cannot change the result.
 *
 * Account age comes from a server directory (Firebase Auth creation time).
 * Platform comes from a verified App Check application id.
 * The worker later sees only the snapshot taken at creation: the operation
 * stores a hashed owner id, not the Firebase UID.
 */

export type FortuneAccess = 'legacy' | 'paid';
export type FortunePlatform = 'android' | 'ios';
export type IosFortuneRule = 'free_until_ios_paid_client' | 'cohort_by_account_age';

export type FortuneCohortPolicy = {
  cutoffAtMs: number;
  androidAppId: string;
  iosAppId: string;
  iosRule: IosFortuneRule;
};

export type VerifiedAppCheck =
  | { ok: true; appId: string }
  | { ok: false };

/** Null creation time means Firebase Auth has no user for the verified UID. */
export type ServerAccountRecord = {
  createdAtMs: number | null;
};

export type FortuneRequestDecision =
  | { kind: 'reject'; reason: 'app_check_failed' | 'untrusted_app' | 'account_unknown' }
  | { kind: 'allow'; access: FortuneAccess; platform: FortunePlatform };

export type OperationFortuneSnapshot = {
  access: FortuneAccess;
  platform: FortunePlatform;
};

export type ProviderGate = 'free' | 'credit_required' | 'fail_closed';

export function decideFortuneRequest(
  appCheck: VerifiedAppCheck,
  account: ServerAccountRecord,
  policy: FortuneCohortPolicy,
): FortuneRequestDecision {
  if (!appCheck.ok) return { kind: 'reject', reason: 'app_check_failed' };
  const platform = platformOf(appCheck.appId, policy);
  if (!platform) return { kind: 'reject', reason: 'untrusted_app' };
  if (!isEpoch(account.createdAtMs)) return { kind: 'reject', reason: 'account_unknown' };
  if (platform === 'ios' && policy.iosRule === 'free_until_ios_paid_client') {
    return { kind: 'allow', access: 'legacy', platform };
  }
  const access: FortuneAccess = account.createdAtMs < policy.cutoffAtMs ? 'legacy' : 'paid';
  return { kind: 'allow', access, platform };
}

export function snapshotFortuneAccess(
  decision: FortuneRequestDecision,
): OperationFortuneSnapshot | null {
  if (decision.kind !== 'allow') return null;
  return { access: decision.access, platform: decision.platform };
}

/** Credits off keeps today's free path. A missing snapshot never becomes free. */
export function workerProviderGate(
  snapshot: OperationFortuneSnapshot | null,
  creditsEnabled: boolean,
): ProviderGate {
  if (!creditsEnabled) return 'free';
  if (!snapshot) return 'fail_closed';
  return snapshot.access === 'legacy' ? 'free' : 'credit_required';
}

/** The direct AI route still has the verified request, so it does not read a snapshot. */
export function directProviderGate(
  decision: FortuneRequestDecision,
  creditsEnabled: boolean,
): ProviderGate {
  if (!creditsEnabled) return 'free';
  if (decision.kind !== 'allow') return 'fail_closed';
  return decision.access === 'legacy' ? 'free' : 'credit_required';
}

function platformOf(appId: string, policy: FortuneCohortPolicy): FortunePlatform | null {
  const id = appId.trim();
  if (!id) return null;
  if (id === policy.androidAppId) return 'android';
  if (id === policy.iosAppId) return 'ios';
  return null;
}

function isEpoch(value: number | null): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/** Only an explicit legacy snapshot may call the provider without a credit. */
export function storedAccessSkipsCredit(access: string | null | undefined): boolean {
  return access === 'legacy';
}
