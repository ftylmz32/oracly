/**
 * E-05. A QA backend shares the production Firebase project, so it may push
 * only to verified identities on ORACLY_QA_READING_TEST_USERS. The check runs
 * before any token read or FCM call. Production keeps today's behavior.
 * No network call: FCM is a recorded fake.
 */
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config.js';
import { loadConfig } from '../src/config.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import {
  FirebaseReadingCompletionNotifier,
  QaNotificationNotAllowlisted,
  ReadingNotificationTokens,
} from '../src/reading/reading-notifications.js';
import {
  parseQaNotificationAllowlist,
  PLAY_QA_DATABASE_ID,
  PLAY_QA_SERVICE,
  qaNotificationAllowed,
} from '../src/reading/reading-billing-qa.js';
import { testConfig } from './helpers.js';

const ALLOWED = 'sub:0123456789abcdef01234567';
const OTHER = 'sub:fedcba9876543210fedcba98';
const FCM_TOKEN = 'fcm-token-for-test-device';

function qaConfig(list: string | undefined, billingQa: boolean): AppConfig {
  const env: Record<string, string> = {
    APP_ENV: 'production',
    FIREBASE_PROJECT_ID: 'oracly-test',
    K_SERVICE: PLAY_QA_SERVICE,
    FIRESTORE_DATABASE_ID: PLAY_QA_DATABASE_ID,
    ORACLY_READING_BILLING_QA: billingQa ? 'true' : 'false',
    GOOGLE_PLAY_USE_ADC: 'false',
  };
  if (list !== undefined) env.ORACLY_QA_READING_TEST_USERS = list;
  return testConfig(env);
}

async function harness(config: AppConfig, owner: string) {
  const store = new MemoryDocumentStore();
  const tokens = new ReadingNotificationTokens(store);
  await tokens.register(owner, FCM_TOKEN);
  const get = vi.spyOn(tokens, 'get');
  const request = vi.fn().mockResolvedValue({ data: {} });
  const notifier = new FirebaseReadingCompletionNotifier(config, tokens, { request });
  const send = () => notifier.notifyCompleted({
    operationId: '00000000000000000000000000000001',
    ownerUserId: owner,
    readingType: 'coffee',
  });
  return { send, request, get };
}

describe('parseQaNotificationAllowlist', () => {
  it('reads verified identity keys', () => {
    expect([...parseQaNotificationAllowlist(` ${ALLOWED} , ${OTHER} `)]).toEqual([ALLOWED, OTHER]);
  });

  it('is empty when missing, blank, malformed or oversized', () => {
    for (const raw of [undefined, null, '', '   ', ',,', 'owner-1', `${ALLOWED},tok:0123456789abcdef01234567`,
      `${ALLOWED},sub:short`, 'SUB:0123456789ABCDEF01234567',
      Array.from({ length: 51 }, (_, i) => `sub:${i.toString(16).padStart(24, '0')}`).join(',')]) {
      expect(parseQaNotificationAllowlist(raw).size).toBe(0);
    }
  });

  it('allows only a listed verified identity', () => {
    const list = parseQaNotificationAllowlist(ALLOWED);
    expect(qaNotificationAllowed(ALLOWED, list)).toBe(true);
    expect(qaNotificationAllowed(OTHER, list)).toBe(false);
    expect(qaNotificationAllowed('', list)).toBe(false);
    expect(qaNotificationAllowed('tok:0123456789abcdef01234567', new Set(['tok:0123456789abcdef01234567']))).toBe(false);
  });
});

describe('QA completion push', () => {
  for (const billingQa of [true, false]) {
    describe(`billing flag ${billingQa}`, () => {
      it('sends to an allowlisted verified identity', async () => {
        const h = await harness(qaConfig(ALLOWED, billingQa), ALLOWED);
        await h.send();
        expect(h.request).toHaveBeenCalledTimes(1);
        expect(h.request.mock.calls[0][0].data.message.token).toBe(FCM_TOKEN);
      });

      it('refuses an owner outside the list before reading a token or calling FCM', async () => {
        const h = await harness(qaConfig(ALLOWED, billingQa), OTHER);
        const error = await h.send().then(() => null, (e: unknown) => e as Error);
        expect(error).toBeInstanceOf(QaNotificationNotAllowlisted);
        expect(h.get).not.toHaveBeenCalled();
        expect(h.request).not.toHaveBeenCalled();
        expect(`${error?.name} ${error?.message}`).not.toContain(OTHER);
        expect(`${error?.name} ${error?.message}`).not.toContain(FCM_TOKEN);
      });

      for (const [label, list] of [['missing', undefined], ['empty', ''], ['invalid', 'owner-1']] as const) {
        it(`sends nothing when the list is ${label}`, async () => {
          const h = await harness(qaConfig(list, billingQa), ALLOWED);
          await expect(h.send()).rejects.toBeInstanceOf(QaNotificationNotAllowlisted);
          expect(h.request).not.toHaveBeenCalled();
        });
      }

      it('refuses an unverified identity even if it has a token', async () => {
        const h = await harness(qaConfig(ALLOWED, billingQa), 'tok:0123456789abcdef01234567');
        await expect(h.send()).rejects.toBeInstanceOf(QaNotificationNotAllowlisted);
        expect(h.request).not.toHaveBeenCalled();
      });
    });
  }
});

describe('production and other services are unchanged', () => {
  it('production sends to any owner with a token and ignores the QA list', async () => {
    const config = testConfig({ FIREBASE_PROJECT_ID: 'oracly-test', K_SERVICE: 'oracly-api', APP_ENV: 'production', ORACLY_QA_READING_TEST_USERS: ALLOWED });
    expect(config.playQaService).toBe(false);
    expect(config.readingBillingQa).toBe(false);
    const h = await harness(config, 'owner-with-any-key');
    await h.send();
    expect(h.request).toHaveBeenCalledTimes(1);
  });

  it('a local config without a service name sends as before', async () => {
    const h = await harness(testConfig({ FIREBASE_PROJECT_ID: 'oracly-test' }), OTHER);
    await h.send();
    expect(h.request).toHaveBeenCalledTimes(1);
  });

  it('loadConfig marks only the QA service and parses the list there', () => {
    const qa = loadConfig({ APP_ENV: 'production', OPENAI_API_KEY: '', K_SERVICE: PLAY_QA_SERVICE, FIRESTORE_DATABASE_ID: PLAY_QA_DATABASE_ID, ORACLY_QA_READING_TEST_USERS: ALLOWED });
    expect(qa.playQaService).toBe(true);
    expect([...qa.qaNotificationAllowlist]).toEqual([ALLOWED]);
    const prod = loadConfig({ APP_ENV: 'production', OPENAI_API_KEY: 'sk-test', K_SERVICE: 'oracly-api' });
    expect(prod.playQaService).toBe(false);
    expect(prod.qaNotificationAllowlist.size).toBe(0);
  });
});
