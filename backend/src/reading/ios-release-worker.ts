/**
 * Permanent 0% iOS revision on the existing oracly-api service.
 * The tag name stays `ios`. A later revision is attached with
 * `update-traffic --update-tags`, which does not move the 100% revision.
 * Task target is the tag URL plus the worker path. No custom audience is
 * configured, so the OIDC audience stays the stable service origin.
 * The two values are never the same string.
 */
export const IOS_RELEASE_TAG = 'ios';
export const STABLE_SERVICE_ORIGIN = 'https://oracly-api-uya7zqzwra-ew.a.run.app';
export const IOS_RELEASE_ORIGIN = 'https://ios---oracly-api-uya7zqzwra-ew.a.run.app';
export const IOS_RELEASE_TASK_URL = `${IOS_RELEASE_ORIGIN}/internal/reading-tasks/process`;
export const PRODUCTION_TASK_QUEUE = 'reading-operations';
export const PRODUCTION_TASK_ACCOUNT =
  'oracly-api-runtime@oracly-7f613.iam.gserviceaccount.com';

export type IosReleaseWorkerInput = {
  enabled: boolean;
  targetUrl: string | null;
  audience: string | null;
  pinnedTargetUrl: string | null;
  pinnedAudience: string | null;
  queue: string | null;
  serviceAccount: string | null;
};

/** Null when the revision may serve. A string is the reason it must not. */
export function iosReleaseWorkerProblem(input: IosReleaseWorkerInput): string | null {
  if (!input.enabled) return null;
  if (input.targetUrl !== IOS_RELEASE_TASK_URL) return 'target';
  if (input.audience !== STABLE_SERVICE_ORIGIN) return 'audience';
  if (input.audience.includes('/internal/') || input.audience.includes('---')) return 'audience-path';
  if (input.pinnedTargetUrl !== IOS_RELEASE_TASK_URL) return 'pinned-target';
  if (input.pinnedAudience !== STABLE_SERVICE_ORIGIN) return 'pinned-audience';
  if (input.queue !== PRODUCTION_TASK_QUEUE) return 'queue';
  if (input.serviceAccount !== PRODUCTION_TASK_ACCOUNT) return 'account';
  return null;
}
