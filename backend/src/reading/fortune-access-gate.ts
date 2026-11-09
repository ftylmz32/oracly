import type { AppConfig } from '../config.js';
import {
  decideFortuneRequest,
  type FortuneCohortPolicy,
} from './fortune-cohort.js';
import {
  unavailableFortuneAccounts,
  type FortuneAccountDirectory,
} from './fortune-account-directory.js';

export type RequestFortuneAccess = 'inactive' | 'legacy' | 'paid' | 'closed';

/** Active only when paid credits, a cutoff, a valid iOS rule, and one id per platform are set. */
export function fortuneCohortPolicy(config: AppConfig): FortuneCohortPolicy | null {
  if (!config.paidReadingCreditsRequired || config.fortuneCohortCutoffAtMs == null) return null;
  if (config.fortuneIosAccess === 'invalid') return null;
  const android = config.firebaseAppCheckAppIds.filter((id) => id.includes(':android:'));
  const ios = config.firebaseAppCheckAppIds.filter((id) => id.includes(':ios:'));
  if (android.length !== 1 || ios.length !== 1) return null;
  return {
    cutoffAtMs: config.fortuneCohortCutoffAtMs,
    androidAppId: android[0]!,
    iosAppId: ios[0]!,
    iosRule: config.fortuneIosAccess,
  };
}

export async function classifyRequestFortuneAccess(
  policy: FortuneCohortPolicy | null,
  input: { uid: string | null; appId: string | null },
  directory: FortuneAccountDirectory = unavailableFortuneAccounts,
): Promise<RequestFortuneAccess> {
  if (!policy) return 'inactive';
  if (!input.uid?.trim() || !input.appId?.trim()) return 'closed';
  let createdAtMs: number | null;
  try {
    createdAtMs = await directory.createdAtMs(input.uid.trim());
  } catch {
    return 'closed';
  }
  const decision = decideFortuneRequest(
    { ok: true, appId: input.appId.trim() },
    { createdAtMs },
    policy,
  );
  return decision.kind === 'allow' ? decision.access : 'closed';
}
