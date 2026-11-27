import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import {
  IOS_RELEASE_ORIGIN,
  IOS_RELEASE_TASK_URL,
  STABLE_SERVICE_ORIGIN,
  iosReleaseWorkerProblem,
} from '../src/reading/ios-release-worker.js';
import { CloudTasksReadingTaskScheduler } from '../src/reading/reading-task-scheduler.js';
import { testConfig } from './helpers.js';

const iosEnv = {
  FIREBASE_PROJECT_ID: 'oracly-7f613',
  READING_TASK_QUEUE: 'reading-operations',
  READING_TASK_TARGET_URL: IOS_RELEASE_TASK_URL,
  READING_TASK_AUDIENCE: STABLE_SERVICE_ORIGIN,
  READING_TASK_PINNED_TARGET_URL: IOS_RELEASE_TASK_URL,
  READING_TASK_PINNED_AUDIENCE: STABLE_SERVICE_ORIGIN,
  READING_TASK_SERVICE_ACCOUNT: 'oracly-api-runtime@oracly-7f613.iam.gserviceaccount.com',
  ORACLY_IOS_RELEASE_WORKER: 'true',
};

it('boots the iOS revision only when the tag target and origin audience match', () => {
  expect(loadConfig({ APP_ENV: 'production', ...iosEnv }).iosReleaseWorker).toBe(true);
  expect(() => loadConfig({
    APP_ENV: 'production',
    ...iosEnv,
    READING_TASK_TARGET_URL: 'https://oracly-api-uya7zqzwra-ew.a.run.app/internal/reading-tasks/process',
  })).toThrow('ios_release_worker:target');
  expect(() => loadConfig({
    APP_ENV: 'production',
    ...iosEnv,
    READING_TASK_AUDIENCE: IOS_RELEASE_ORIGIN,
  })).toThrow('ios_release_worker:audience');
  expect(() => loadConfig({
    APP_ENV: 'production',
    ...iosEnv,
    READING_TASK_PINNED_TARGET_URL: 'https://rc5c1090a0---oracly-api-uya7zqzwra-ew.a.run.app/internal/reading-tasks/process',
  })).toThrow('ios_release_worker:pinned-target');
});

it('sends free and paid Coffee V3, and every other task, to the iOS tag', async () => {
  const request = vi.fn().mockResolvedValue({});
  const config = testConfig(iosEnv);
  const paid = new Set(['0000000000000000000000000000000a']);
  const scheduler = new CloudTasksReadingTaskScheduler(config, { request }, async (id) => paid.has(id));
  await scheduler.schedule({
    operationId: '0000000000000000000000000000000a',
    atMs: 1,
    trigger: 'ready',
    route: 'coffee-v3',
  });
  await scheduler.schedule({
    operationId: '0000000000000000000000000000000b',
    atMs: 1,
    trigger: 'ready',
    route: 'coffee-v3',
  });
  await scheduler.schedule({
    operationId: '0000000000000000000000000000000c',
    atMs: 1,
    trigger: 'ready',
  });
  for (const call of request.mock.calls) {
    const http = call[0].data.task.httpRequest;
    expect(http.url).toBe(IOS_RELEASE_TASK_URL);
    expect(http.oidcToken.audience).toBe(STABLE_SERVICE_ORIGIN);
    expect(http.url).not.toBe(http.oidcToken.audience);
  }
});

it('rejects a QA host and a path used as the audience', () => {
  expect(iosReleaseWorkerProblem({
    enabled: true,
    targetUrl: 'https://qa---oracly-api-uya7zqzwra-ew.a.run.app/internal/reading-tasks/process',
    audience: IOS_RELEASE_ORIGIN,
    pinnedTargetUrl: IOS_RELEASE_TASK_URL,
    pinnedAudience: IOS_RELEASE_ORIGIN,
    queue: 'reading-operations',
    serviceAccount: 'oracly-api-runtime@oracly-7f613.iam.gserviceaccount.com',
  })).toBe('target');
});

it('prepares the iOS revision without deploying', () => {
  const script = readFileSync(
    fileURLToPath(new URL('../scripts/prepare-ios-release-revision.sh', import.meta.url)),
    'utf8',
  );
  expect(script).toContain('ORACLY_IOS_RELEASE_ACTIVATE');
  expect(script).toContain('Dry run. Nothing deployed.');
  expect(script).toContain('--update-tags ios=NEW_REVISION');
  expect(script).toContain('Do not pass --to-revisions');
  expect(script).not.toContain('--to-revisions=');
  expect(script).toContain('--remove-tags ios');
  const deploy = readFileSync(
    fileURLToPath(new URL('../scripts/deploy-cloud-run.sh', import.meta.url)),
    'utf8',
  );
  expect(deploy).toContain('READING_TASK_AUDIENCE=${STABLE_ORIGIN}');
  expect(deploy).toContain('iOS activation must not replace the review access code');
  expect(deploy).toContain('--no-traffic');
  expect(deploy).toContain('iOS tag rollback does not move traffic');
});
