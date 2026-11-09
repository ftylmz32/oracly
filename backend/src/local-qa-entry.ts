/**
 * Local QA only. Memory store + fake OpenAI fetch. Never production.
 * Start: npx tsx src/local-qa-entry.ts
 */
import { BypassAppCheckVerifier } from './auth/app-check.js';
import { createFortunePackQaVerifier } from './billing/fortune-pack-qa-verifier.js';
import { loadConfig } from './config.js';
import { systemClock } from './reading/clock.js';
import { MemoryDocumentStore } from './reading/memory-document-store.js';
import { FirestoreReadingOperationRepository } from './reading/operation-repository.js';
import { ReadingOperationService } from './reading/operation-service.js';
import { ReadingFlow } from './reading/reading-flow.js';
import { FirestoreReadingCreditLedger } from './reading/reading-credit-ledger.js';
import {
  provisionalWaitPolicy,
  SOULMATE_NO_COMMERCIAL_WAIT_MS,
} from './reading/wait-policy.js';
import { buildServer } from './server.js';
import type { OpenAiFetch } from './types.js';

const config = loadConfig({
  APP_ENV: 'development',
  HOST: '0.0.0.0',
  PORT: '8787',
  OPENAI_API_KEY: 'sk-local-qa-unused',
  OPENAI_MODEL: 'gpt-4o',
  OPENAI_VISION: 'true',
  AI_AUTH_REQUIRED: 'true',
  AI_DEV_AUTH_BYPASS: 'true',
  AI_APP_CHECK_BYPASS: 'true',
  ORACLY_PAID_READING_CREDITS: 'true',
  ORACLY_FORTUNE_PACKS_LISTED: 'true',
  ORACLY_FORTUNE_PACK_SINGLE_ANDROID: 'app.oracly.fortune.single',
  ORACLY_FORTUNE_PACK_THREE_ANDROID: 'app.oracly.fortune.three',
  ORACLY_FORTUNE_PACK_TEN_ANDROID: 'app.oracly.fortune.ten',
  ORACLY_FORTUNE_PACK_SINGLE_IOS: 'app.oracly.fortune.single',
  ORACLY_FORTUNE_PACK_THREE_IOS: 'app.oracly.fortune.three',
  ORACLY_FORTUNE_PACK_TEN_IOS: 'app.oracly.fortune.ten',
  ORACLY_FREE_READING_REWARD_ADS: process.env.ORACLY_FREE_READING_REWARD_ADS ?? '1',
  ORACLY_COFFEE_V3_CREATION_ENABLED: 'true',
  READING_WAIT_OVERRIDE_MS: '0',
});

const store = new MemoryDocumentStore();
const clock = systemClock();
const policy = provisionalWaitPolicy({
  coffee: SOULMATE_NO_COMMERCIAL_WAIT_MS,
  palm: SOULMATE_NO_COMMERCIAL_WAIT_MS,
  soulmate: SOULMATE_NO_COMMERCIAL_WAIT_MS,
});
const repository = new FirestoreReadingOperationRepository(store);
const ledger = new FirestoreReadingCreditLedger(store, clock);
const operations = new ReadingOperationService(
  repository,
  clock,
  policy,
  undefined,
  ledger,
);
const readingFlow = new ReadingFlow(store, clock, operations, null);

const fakeAi: OpenAiFetch = async (_url, init) => {
  const body = typeof init?.body === 'string' ? init.body : '';
  const coffee = /coffee|fincan|telve|three_view/i.test(body);
  const palm = /palm|avuc|el fal/i.test(body);
  const content = coffee
    ? JSON.stringify({
        visualObservation: 'Telve sağ kenarda ince bir çizgi bırakmış.',
        overall:
          'Fincanın iki yüzü aynı kesik çizgiyi tutuyor. Okuma bu izde sakin kalıyor; '
          + 'geleceği yazmıyor, yalnızca bugünkü desenleri gösteriyor.',
        love: 'Yakınlık, sapın karşısındaki koyu alanda toplanıyor.',
        career: 'İş tarafı net; acele izleri yok.',
        money: 'Kenar seyrek; ağırlık elde tutulan tarafta.',
        nearFuture: 'Fincan yakını yazıyor; uzak kenar boş kalıyor.',
        takeaway: 'Bu okuma seni zorlamıyor. Bir sonraki adımı sen seçersin.',
        symbols: ['kesik çizgi', 'açık tabak'],
      })
    : palm
      ? JSON.stringify({
          overall: 'Avuç çizgileri sakin ve okunabilir.',
          heartLine: 'Kalp çizgisi yumuşak bir yakınlık taşıyor.',
          headLine: 'Zihin çizgisi karar anlarını hatırlatıyor.',
          lifeLine: 'Yaşam çizgisi net; tempo yavaş okunuyor.',
          fateLine: 'Yön çizgisi bir sapma ihtimalini ima ediyor.',
        })
      : 'Sakin bir yansıma. Bu yerel QA yanıtıdır.';
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
};

const app = await buildServer({
  config,
  logger: true,
  fetchImpl: fakeAi,
  appCheck: new BypassAppCheckVerifier(),
  readingOperationRepository: repository,
  readingClock: clock,
  readingWaitPolicy: policy,
  readingFlow,
  ritualQuotaStore: store,
  fortuneLedger: ledger,
  fortunePackVerifier: createFortunePackQaVerifier(),
  gemStore: store,
});

await app.listen({ host: config.host, port: config.port });
app.log.info({ port: config.port }, 'oracly local QA listening');
