import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../config.js';
import { resolveModel } from '../config.js';
import { ErrorCode, fail } from '../errors.js';
import type { OpenAiFetch } from '../types.js';
import { coffeePayloadFromUnknown, type CoffeeImage } from './image.js';
import { OpenAiTransport } from './openai-transport.js';
import { ReadingOperationError } from '../reading/operation-service.js';
import type { ReadingStagedImageService } from '../reading/operation-staged-image-service.js';
import { lunaIdentityViolation } from './chat-style.js';
import { extractChatText } from './parse-provider.js';
import { completeDreamReading } from './dream-resample.js';
import { buildDreamCompleteOptions } from './dream-writer-model.js';
import type { DreamHistoryItem } from './dream-history.js';
import {
  assertDreamInputSafe,
  isSensitiveDreamMemory,
} from './dream-safety.js';
import { sanitizeText, stringList } from './sanitize.js';
import {
  chatMessages,
  dreamMessages,
  oracleMessages,
} from './prompts.js';
import {
  buildSoulmateImagePrompt,
  newSoulmateNonce,
  nextSoulmateRenderNonce,
  publicSoulmateIdentity,
} from './soulmate-prompt.js';
import { SOULMATE_MAX_IMAGE_CALLS, coreSignature } from './soulmate-portrait-identity.js';
import {
  contentHashOf,
  ownerHashOf,
  soulmateUniquenessIndex,
} from './soulmate-uniqueness-index.js';
import {
  acceptSoulmateSections,
  parseSoulmateSections,
  soulmateInterpretationMessages,
} from './soulmate-interpretation.js';
import { tarotMessages } from './tarot-prompts.js';
import { narrativeTarotMessages } from './narrative-tarot-prompts.js';
import { buildNarrativeTarotCompleteOptions } from './narrative-tarot-model.js';
import { parseNarrativeTarotResult } from './narrative-tarot-result.js';
import { yildiznameNarrativeMessages } from './narrative-yildizname-prompts.js';
import { buildYildiznameNarrativeCompleteOptions } from './narrative-yildizname-model.js';
import { parseYildiznameNarrativeResult } from './narrative-yildizname-result.js';
import { astrologyDailyMessages } from './astrology-daily-prompts.js';
import { buildAstrologyDailyCompleteOptions } from './astrology-daily-model.js';
import { parseAstrologyDailyResult } from './astrology-daily-result.js';
import { requestOpenAiSpeech } from './openai-speech.js';
import type { SpendGuard } from './spend-guard.js';
import { spendReservationScope } from './spend-context.js';
import type { ValidatedRequest } from './validate-request.js';
import { ReadingPipeline } from './reading/pipeline.js';
import { runCoffeeV3NarrativeReading } from './reading/coffee-v3n-narrative-pipeline.js';
import { runCoffeeV3DirectReading } from './reading/coffee-v3d-direct-pipeline.js';
import { readingStageStore } from './reading/stage-cache.js';
import type { ReadingLanguage } from '../reading/operation-model.js';

/**
 * D-225 L3 — Luna chat completion budget (sent as max_completion_tokens and
 * used as the spend reservation ceiling). On gpt-5.6-sol chat runs with
 * reasoning_effort 'none'; in Chat Completions any reasoning tokens still
 * count inside this same limit. The longest prompted reply (deep, 8–16
 * sentences) is well under it. A reply cut at the limit fails as
 * provider_truncated; it is never shown as a successful chat.
 */
export const LUNA_CHAT_OUTPUT_TOKEN_CEILING = 2_000;

export type AiHandleContext = {
  identity: string;
  parentKey: string;
};

export class AiProxyService {
  private readonly transport: OpenAiTransport;
  private readonly fetchImpl: OpenAiFetch;
  private readonly reading: ReadingPipeline;
  private readonly stagedImages: ReadingStagedImageService | null;

  constructor(
    private readonly config: AppConfig,
    fetchImpl?: OpenAiFetch,
    stagedImages?: ReadingStagedImageService | null,
    private readonly spend: SpendGuard | null = null,
  ) {
    this.fetchImpl = fetchImpl ?? fetch;
    this.transport = new OpenAiTransport(config, this.fetchImpl, spend);
    this.reading = new ReadingPipeline(config, this.transport);
    this.stagedImages = stagedImages ?? null;
  }

  /**
   * BATCH 5I — Coffee/Palm requests carrying an `operationId` resolve their
   * image from the durable GCS stage (server-owned reference, ownership
   * re-checked) instead of an inline `imageBase64` body. Requests without
   * an `operationId` keep the existing inline-bytes path unchanged — this
   * does not duplicate the AI pipeline, only how its input bytes arrive.
   */
  private async resolveReadingImage(
    payload: Record<string, unknown>,
    readingType: 'coffee' | 'palm',
    ctx?: AiHandleContext,
  ): Promise<CoffeeImage> {
    const operationId =
      typeof payload.operationId === 'string' ? payload.operationId : null;
    if (!operationId) {
      return coffeePayloadFromUnknown(payload, this.config);
    }
    if (!this.stagedImages) fail(ErrorCode.noConfiguration);
    const owner = ctx?.identity;
    if (!owner) fail(ErrorCode.unauthorized);
    try {
      return await this.stagedImages.retrieveForProcessing({
        ownerUserId: owner,
        operationId,
        readingType,
      });
    } catch (error) {
      if (error instanceof ReadingOperationError) {
        if (error.code === 'unavailable') fail(ErrorCode.noConfiguration);
        // not_found / forbidden / invalid / conflict — never fabricate
        // input; the caller must recover/retry via the operation itself.
        fail(ErrorCode.invalidImage);
      }
      throw error;
    }
  }

  async handle(
    request: ValidatedRequest,
    modelHint: unknown,
    ctx?: AiHandleContext,
  ): Promise<Record<string, unknown>> {
    if (!this.config.openaiApiKey) fail(ErrorCode.noConfiguration);
    const model = resolveModel(this.config, modelHint);
    const reserveKey = ctx?.parentKey ?? `${request.operation}:${randomUUID()}`;
    return spendReservationScope.run(reserveKey, () => this.dispatch(request, model, ctx));
  }

  private dispatch(
    request: ValidatedRequest,
    model: string,
    ctx?: AiHandleContext,
  ): Promise<Record<string, unknown>> {
    switch (request.operation) {
      case 'chat':
        return this.chat(request, model, ctx?.parentKey);
      case 'oracle':
        return this.oracle(request, model, ctx?.parentKey);
      case 'dream_analysis':
        return this.dream(request);
      case 'coffee_analysis':
        return this.coffee(request, ctx);
      case 'palm_analysis':
        return this.palm(request, ctx);
      case 'soulmate_draw':
        return this.soulmate(request, ctx);
      case 'soulmate_interpretation':
        return this.soulmateInterpretation(request, model);
      case 'tarot_reading':
        return this.tarotReading(request, model, ctx?.parentKey);
      case 'yildizname_reading':
        return this.yildiznameReading(request, model, ctx?.parentKey);
      case 'astrology_daily':
        return this.astrologyDaily(request, model, ctx?.parentKey);
      case 'tts':
        return this.tts(request, ctx?.parentKey);
    }
  }

  private async chat(
    request: Extract<ValidatedRequest, { operation: 'chat' }>,
    model: string,
    reserveKey?: string,
  ) {
    const chatModel = this.config.openaiOrModel ?? model;
    const isSol = chatModel === 'gpt-5.6-sol';
    const text = extractChatText(
      await this.transport.complete({
        model: chatModel,
        reservationKey: reserveKey ? `${reserveKey}:chat` : undefined,
        messages: chatMessages(
          request.userMessage,
          request.priorUser,
          request.styleHint,
          request.turns,
          request.personality,
          request.language,
          request.depth ?? 'balanced',
          request.spoken ?? false,
        ),
        ...(isSol
          ? { reasoningEffort: 'none' as const }
          : { temperature: 0.72 }),
        maxCompletionTokens: LUNA_CHAT_OUTPUT_TOKEN_CEILING,
        rejectTruncated: true,
      }),
    );
    if (lunaIdentityViolation(text)) fail(ErrorCode.invalidResponse);
    return { text };
  }

  private async oracle(
    request: Extract<ValidatedRequest, { operation: 'oracle' }>,
    model: string,
    reserveKey?: string,
  ) {
    const text = extractChatText(
      await this.transport.complete({
        model,
        reservationKey: reserveKey ? `${reserveKey}:oracle` : undefined,
        messages: oracleMessages(
          request.kind,
          request.context,
          request.userMessage,
          request.priorUser,
          request.language,
          request.turns,
          request.personality,
          request.styleHint,
          request.depth ?? 'balanced',
          request.spoken ?? false,
        ),
        temperature: 0.72,
      }),
    );
    return { text };
  }

  private async dream(request: Extract<ValidatedRequest, { operation: 'dream_analysis' }>) {
    // Phase 3: independent of the route — a direct call is gated too.
    assertDreamInputSafe(request.payload);
    const memory = sanitizeText(request.payload.memorySummary, 220);
    const payload = isSensitiveDreamMemory(memory)
      ? { ...request.payload, memorySummary: undefined }
      : request.payload;
    // Phase 4C.3: server-owned writer; the client model hint is never used.
    // One HTTP request, one user allowance. A quality miss may take one
    // repair completion; safety and schema never do.
    const input = {
      narrative: sanitizeText(request.payload.narrative),
      symbols: stringList(request.payload.symbols),
      emotions: stringList(request.payload.emotions),
      language: request.language,
      history: request.payload.history as DreamHistoryItem[] | undefined,
      memorySummary: sanitizeText(payload.memorySummary, 220) || undefined,
    };
    return completeDreamReading(
      (messages) => this.transport.complete(buildDreamCompleteOptions(this.config, messages)),
      dreamMessages(payload, request.language),
      input,
    );
  }

  private async coffee(
    request: Extract<ValidatedRequest, { operation: 'coffee_analysis' }>,
    ctx?: AiHandleContext,
  ) {
    const pipelineContext = {
      identity: ctx?.identity ?? 'anon',
      parentKey: ctx?.parentKey ?? `coffee:${Date.now()}`,
      language: request.language,
    };
    if (request.payload.readingPhase === 'write') {
      return this.reading.writeCoffee(request.payload, pipelineContext);
    }
    // Coffee V2 (three-photo reading) — additive. Only the direct/default
    // phase (the durable worker's call shape, no readingPhase field) ever
    // checks for V2 slots; the legacy two-phase observe/write split used by
    // older clients is untouched and never sees a V2 operation today.
    const operationId =
      typeof request.payload.operationId === 'string' ? request.payload.operationId : null;
    if (operationId && request.payload.readingPhase == null && this.stagedImages) {
      const owner = ctx?.identity;
      if (owner) {
        const isCoffeeV2 = await this.stagedImages
          .hasAnyCoffeeV2Slot({ ownerUserId: owner, operationId })
          .catch(() => false);
        if (isCoffeeV2) {
          const images = await this.resolveCoffeeV2Images(operationId, owner);
          return this.reading.coffeeV2(images, request.payload, pipelineContext);
        }
      }
    }
    const image = await this.resolveReadingImage(request.payload, 'coffee', ctx);
    if (request.payload.readingPhase === 'observe') {
      return this.reading.observeCoffee(image, pipelineContext);
    }
    return this.reading.coffee(image, request.payload, pipelineContext);
  }

  /**
   * LIS2 — INTERNAL Coffee V3 entry. Not part of `handle()`: only the durable
   * ReadingProcessor calls it, for an operation whose immutable capture
   * contract is 'three_view_v3', with server-owned values only. The staging
   * service re-verifies owner, readingType and contract before returning the
   * three views (two cup + saucer). Terminal outcomes surface as `CoffeeV3TerminalFailure`.
   * V3D: the direct fortune-teller engine writes the reading (config
   * `coffeeV3Engine`, default 'direct'); the V3N narrative chain stays intact
   * and selectable ('narrative'). The frozen M2 → W4 chain
   * (`runCoffeeV3Reading`) is kept for its own coverage only.
   */
  async coffeeV3(input: {
    operationId: string;
    identity: string;
    language: ReadingLanguage;
    intention: string;
    parentKey: string;
  }): Promise<Record<string, unknown>> {
    if (!this.stagedImages) fail(ErrorCode.noConfiguration);
    let images: Awaited<ReturnType<ReadingStagedImageService['retrieveCoffeeV3ForProcessing']>>;
    try {
      images = await this.stagedImages.retrieveCoffeeV3ForProcessing({
        ownerUserId: input.identity,
        operationId: input.operationId,
      });
    } catch (error) {
      if (error instanceof ReadingOperationError) {
        if (error.code === 'unavailable') fail(ErrorCode.noConfiguration);
        fail(ErrorCode.invalidImage);
      }
      throw error;
    }
    const engine = this.config.coffeeV3Engine === 'narrative' ? runCoffeeV3NarrativeReading : runCoffeeV3DirectReading;
    return engine({
      config: this.config,
      transport: this.transport,
      stageStore: readingStageStore,
      images,
      intention: input.intention,
      language: input.language,
      identity: input.identity,
      parentKey: input.parentKey,
    });
  }

  /** Coffee V2 only — mirrors `resolveReadingImage`'s fail-closed contract. */
  private async resolveCoffeeV2Images(operationId: string, owner: string) {
    if (!this.stagedImages) fail(ErrorCode.noConfiguration);
    try {
      return await this.stagedImages.retrieveCoffeeV2ForProcessing({
        ownerUserId: owner,
        operationId,
      });
    } catch (error) {
      if (error instanceof ReadingOperationError) {
        if (error.code === 'unavailable') fail(ErrorCode.noConfiguration);
        fail(ErrorCode.invalidImage);
      }
      throw error;
    }
  }

  private async palm(
    request: Extract<ValidatedRequest, { operation: 'palm_analysis' }>,
    ctx?: AiHandleContext,
  ) {
    const pipelineContext = {
      identity: ctx?.identity ?? 'anon',
      parentKey: ctx?.parentKey ?? `palm:${Date.now()}`,
      language: request.language,
    };
    const payload = await this.stagedPalmPayload(request.payload, ctx);
    if (payload.readingPhase === 'write') {
      return this.reading.writePalm(payload, pipelineContext);
    }
    const image = await this.resolveReadingImage(payload, 'palm', ctx);
    if (payload.readingPhase === 'observe') {
      return this.reading.observePalm(image, payload, pipelineContext);
    }
    return this.reading.palm(image, payload, pipelineContext);
  }

  /**
   * A staged palm photo keeps the hand chosen when it was staged — the
   * client's `hand` echo never relabels it. Unreadable stage metadata leaves
   * the payload as-is; image resolution still fails closed on its own.
   */
  private async stagedPalmPayload<T extends Record<string, unknown>>(
    payload: T,
    ctx?: AiHandleContext,
  ): Promise<T> {
    const operationId =
      typeof payload.operationId === 'string' ? payload.operationId : null;
    const owner = ctx?.identity;
    if (!operationId || !owner || !this.stagedImages) return payload;
    let hand: 'left' | 'right' | null;
    try {
      hand = await this.stagedImages.palmHandSide({ ownerUserId: owner, operationId });
    } catch {
      return payload;
    }
    return hand && hand !== payload.hand ? { ...payload, hand } : payload;
  }

  private async soulmate(
    request: Extract<ValidatedRequest, { operation: 'soulmate_draw' }>,
    ctx?: AiHandleContext,
  ) {
    const accountKey = ctx?.identity?.trim() || 'anon';
    const index = soulmateUniquenessIndex();
    const owner = ownerHashOf(accountKey);
    let nonce = newSoulmateNonce();
    let calls = 0;
    // Spend key per real image request: request + this run + call number.
    // A replayed request never reaches here; a re-run is a new paid call.
    const imageRun = `${ctx?.parentKey ?? 'direct'}:soulmate-image:${randomUUID()}`;
    while (calls < SOULMATE_MAX_IMAGE_CALLS) {
      const built = buildSoulmateImagePrompt(
        {
          name: request.name,
          birthDate: request.birthDate,
          gender: request.gender,
          intention: request.intention,
          accountKey,
        },
        nonce,
      );
      const signature = coreSignature(built.core);
      if (index.coreOwnedByOther(owner, signature)) {
        fail(ErrorCode.invalidResponse);
      }
      if (
        built.prompt.includes(built.seed) ||
        (accountKey !== 'anon' && built.prompt.includes(accountKey))
      ) {
        fail(ErrorCode.invalidResponse);
      }
      calls += 1;
      const image = await this.transport.generateImage(built.prompt, {
        size: this.config.openaiImageSize,
        quality: this.config.openaiImageQuality,
        reservationKey: `${imageRun}:${calls}`,
      });
      const hash = contentHashOf(Buffer.from(image.imageBase64, 'base64'));
      const decision = index.decide(owner, hash);
      if (decision === 'collision') {
        if (calls >= SOULMATE_MAX_IMAGE_CALLS) break;
        nonce = nextSoulmateRenderNonce(nonce);
        continue;
      }
      index.remember({ owner, contentHash: hash, coreSignature: signature });
      return {
        imageBase64: image.imageBase64,
        mimeType: image.mimeType,
        operation: 'soulmate_draw',
        identity: publicSoulmateIdentity(built.identity, hash),
      };
    }
    fail(ErrorCode.invalidResponse);
  }

  private async soulmateInterpretation(
    request: Extract<ValidatedRequest, { operation: 'soulmate_interpretation' }>,
    model: string,
  ) {
    const input = {
      name: request.name,
      birthDate: request.birthDate,
      gender: request.gender,
      intention: request.intention,
      language: request.language,
      identity: request.identity,
      memorySummary: request.memorySummary,
    };
    let raw = extractChatText(
      await this.transport.complete({
        model,
        jsonMode: true,
        reservationKey: `soulmate-text:${request.name}:${request.birthDate}:1`,
        messages: soulmateInterpretationMessages(input),
      }),
    );
    let sections = parseSoulmateSections(raw);
    let reason = sections ? acceptSoulmateSections(sections, input) : 'raw_schema';
    if (reason) {
      raw = extractChatText(
        await this.transport.complete({
          model,
          jsonMode: true,
          reservationKey: `soulmate-text:${request.name}:${request.birthDate}:2`,
          messages: soulmateInterpretationMessages(input, reason),
        }),
      );
      sections = parseSoulmateSections(raw);
      reason = sections ? acceptSoulmateSections(sections, input) : 'raw_schema';
    }
    if (!sections || reason) fail(ErrorCode.invalidResponse);
    return {
      operation: 'soulmate_interpretation',
      personality: sections.personality,
      dynamic: sections.dynamic,
      attraction: sections.attraction,
      challenge: sections.challenge,
      meeting: sections.meeting,
      feeling: sections.feeling,
    };
  }

  private async tarotReading(
    request: Extract<ValidatedRequest, { operation: 'tarot_reading' }>,
    model: string,
    reserveKey?: string,
  ) {
    if (request.mode === 'narrative_v2') {
      const raw = extractChatText(
        await this.transport.complete({
          ...buildNarrativeTarotCompleteOptions(
            this.config,
            model,
            narrativeTarotMessages(request.narrative, request.language),
          ),
          reservationKey: reserveKey ? `${reserveKey}:tarot` : undefined,
        }),
      );
      return parseNarrativeTarotResult(raw, request.narrative);
    }
    const text = extractChatText(
      await this.transport.complete({
        model,
        reservationKey: reserveKey ? `${reserveKey}:tarot` : undefined,
        messages: tarotMessages(
          {
            cards: request.cards,
            spreadLabel: request.spreadLabel,
            userQuestion: request.userQuestion,
            readingTheme: request.readingTheme,
            journeyHints: request.journeyHints,
          },
          request.language,
        ),
        temperature: 0.72,
      }),
    );
    return { text };
  }

  private async yildiznameReading(
    request: Extract<ValidatedRequest, { operation: 'yildizname_reading' }>,
    model: string,
    reserveKey?: string,
  ) {
    const raw = extractChatText(
      await this.transport.complete({
        ...buildYildiznameNarrativeCompleteOptions(
          this.config,
          model,
          yildiznameNarrativeMessages(request.narrative, request.language),
        ),
        reservationKey: reserveKey ? `${reserveKey}:yildizname` : undefined,
      }),
    );
    return parseYildiznameNarrativeResult(raw, request.narrative);
  }

  private async astrologyDaily(
    request: Extract<ValidatedRequest, { operation: 'astrology_daily' }>,
    model: string,
    reserveKey?: string,
  ) {
    const raw = extractChatText(
      await this.transport.complete({
        ...buildAstrologyDailyCompleteOptions(
          this.config,
          model,
          astrologyDailyMessages(request.sky),
        ),
        reservationKey: reserveKey ? `${reserveKey}:astrology` : undefined,
      }),
    );
    return parseAstrologyDailyResult(raw, request.sky);
  }

  private async tts(
    request: Extract<ValidatedRequest, { operation: 'tts' }>,
    reserveKey?: string,
  ) {
    const spoken = await requestOpenAiSpeech(this.config, this.fetchImpl, {
      text: request.text,
      personality: request.personality,
      language: request.language,
      voiceId: request.voiceId,
      speechSpeed: request.speechSpeed,
    }, this.spend, reserveKey ?? 'tts');
    return {
      audioBase64: spoken.audioBase64,
      mimeType: spoken.mimeType,
      operation: 'tts',
    };
  }
}
