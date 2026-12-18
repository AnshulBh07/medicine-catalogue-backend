import crypto from 'node:crypto';
import type { ContentListUnion, Part } from '@google/genai';
import { AppError } from '../../common/errors/app-error.js';
import { logger as defaultLogger } from '../../lib/logger.js';
import { GeminiProviderError } from '../../services/ai/gemini.errors.js';
import {
  geminiProviderService,
  type GeminiGenerateContentInput,
  type GeminiGenerateContentResult,
  type GeminiProviderLogger,
} from '../../services/ai/gemini.service.js';
import { SingleFlightCoordinator } from '../../services/ai/single-flight.js';
import {
  compactGeminiPackagingResponseSchema,
  expandCompactPackagingToRaw,
  GEMINI_EXTRACTION_JSON_SCHEMA,
  geminiRawExtractionResponseSchema,
  type AiAmbiguity,
  type AiConflict,
  type AiDocumentClassification,
  type AiExtractionFieldName,
  type ExtractAssistedRequestInput,
  type GeminiRawExtractionResponse,
} from './ocr-ai-extraction.schemas.js';
import {
  buildMedicinePackagingUserPrompt,
  MEDICINE_PACKAGING_PROMPT_VERSION,
  MEDICINE_PACKAGING_SYSTEM_INSTRUCTION,
} from './ocr-ai-prompt.js';
import {
  validateAiExtractionDeterministically,
  type AssistedExtractionStatus,
  type DeterministicValidationIssue,
  type ValidatedAiExtractionData,
} from './ocr-ai-validation.js';
import {
  resolveExtractedComposition,
  type CompositionResolverStore,
  type ResolvedCompositionProposal,
} from './ocr-composition-resolver.service.js';
import { preprocessAssistedOcrImages } from './ocr-image-preprocess.service.js';

export const ASSISTED_OCR_TEMPERATURE = 0;
export const ASSISTED_OCR_MAX_OUTPUT_TOKENS = 4096;
export const DEFAULT_EXTRACTION_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes (strictly in-memory only)
export const DEFAULT_MAX_EXTRACTION_CACHE_ENTRIES = 50;

export const ASSISTED_OCR_PRIVACY_NOTICE =
  'Images were processed in memory only and were not stored. Note: Google Gemini Free Tier may use submitted data to improve Google products.';

export interface AssistedExtractionProvider {
  isEnabled: () => boolean;
  isConfigured: () => boolean;
  getModel: () => string;
  generateContent: (
    input: GeminiGenerateContentInput,
  ) => Promise<GeminiGenerateContentResult>;
}

export interface AssistedOcrExtractionResponse {
  extractionMethod: 'AI_ASSISTED';
  provider: 'gemini';
  model: string;
  promptVersion: string;
  photosProcessed: number;
  durationMs: number;
  attempts: number;
  documentClassification: AiDocumentClassification;
  extracted: ValidatedAiExtractionData;
  resolvedComposition: ResolvedCompositionProposal;
  validationErrors: DeterministicValidationIssue[];
  ambiguities: AiAmbiguity[];
  conflicts: AiConflict[];
  missingFields: AiExtractionFieldName[];
  fieldsExtractedCount: number;
  status: AssistedExtractionStatus;
  privacyNotice: string;
}

export interface OcrAiExtractionDependencies {
  provider?: AssistedExtractionProvider;
  logger?: GeminiProviderLogger;
  compositionStore?: CompositionResolverStore;
  signal?: AbortSignal;
  correlationId?: string;
  cacheTtlMs?: number;
  maxCacheEntries?: number;
  now?: () => number;
}

interface InMemoryExtractionCacheEntry {
  expiresAt: number;
  model: string;
  attempts: number;
  photosProcessed: number;
  validated: ReturnType<typeof validateAiExtractionDeterministically>;
}

function buildExtractionCacheKey(params: {
  model: string;
  promptVersion: string;
  preprocessedImages: ReadonlyArray<{ base64Data: string; label?: string }>;
  localOcrText?: string;
  localOcrByImage?: readonly string[];
}): string {
  const hash = crypto.createHash('sha256');
  hash.update(`v1|${params.promptVersion}|${params.model}|`);
  for (const img of params.preprocessedImages) {
    hash.update(`img:${img.label ?? ''}:`);
    hash.update(img.base64Data);
    hash.update('|');
  }
  hash.update(`ocr:${(params.localOcrText ?? '').trim()}|`);
  if (params.localOcrByImage && params.localOcrByImage.length > 0) {
    for (const text of params.localOcrByImage) {
      hash.update(`imgOcr:${text.trim()}|`);
    }
  }
  return hash.digest('hex').slice(0, 32);
}

function mapProviderErrorToAppError(error: GeminiProviderError): AppError {
  return new AppError(error.statusCode, error.code, error.message, error.toAppErrorDetails());
}

export class OcrAiExtractionService {
  private readonly provider: AssistedExtractionProvider;
  private readonly log: GeminiProviderLogger;
  private readonly compositionStore?: CompositionResolverStore;
  private readonly cacheTtlMs: number;
  private readonly maxCacheEntries: number;
  private readonly now: () => number;
  private readonly extractionCache = new Map<string, InMemoryExtractionCacheEntry>();
  private readonly singleFlight = new SingleFlightCoordinator<{
    model: string;
    attempts: number;
    validated: ReturnType<typeof validateAiExtractionDeterministically>;
  }>();

  constructor(dependencies?: OcrAiExtractionDependencies) {
    this.provider = dependencies?.provider ?? geminiProviderService;
    this.log = dependencies?.logger ?? defaultLogger;
    this.compositionStore = dependencies?.compositionStore;
    this.cacheTtlMs = dependencies?.cacheTtlMs ?? DEFAULT_EXTRACTION_CACHE_TTL_MS;
    this.maxCacheEntries = dependencies?.maxCacheEntries ?? DEFAULT_MAX_EXTRACTION_CACHE_ENTRIES;
    this.now = dependencies?.now ?? (() => Date.now());
  }

  public clearCache(): void {
    this.extractionCache.clear();
  }

  public getCacheSize(): number {
    return this.extractionCache.size;
  }

  private getCachedExtraction(key: string): InMemoryExtractionCacheEntry | null {
    if (this.cacheTtlMs <= 0) return null;
    const entry = this.extractionCache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.extractionCache.delete(key);
      return null;
    }
    // Refresh insertion order for bounded LRU behavior
    this.extractionCache.delete(key);
    this.extractionCache.set(key, entry);
    return entry;
  }

  private setCachedExtraction(key: string, entry: InMemoryExtractionCacheEntry): void {
    if (this.cacheTtlMs <= 0 || this.maxCacheEntries <= 0) return;
    const currentNow = this.now();
    for (const [k, existing] of this.extractionCache.entries()) {
      if (existing.expiresAt <= currentNow) {
        this.extractionCache.delete(k);
      }
    }
    this.extractionCache.delete(key);
    this.extractionCache.set(key, entry);
    while (this.extractionCache.size > this.maxCacheEntries) {
      const oldest = this.extractionCache.keys().next().value;
      if (oldest === undefined) break;
      this.extractionCache.delete(oldest);
    }
  }

  public async extractMedicineAssisted(
    input: ExtractAssistedRequestInput,
    options?: { signal?: AbortSignal; correlationId?: string },
  ): Promise<AssistedOcrExtractionResponse> {
    const correlationId = options?.correlationId ?? crypto.randomUUID();

    if (input.consentGranted !== true) {
      throw new AppError(
        400,
        'AI_CONSENT_REQUIRED',
        'Explicit user consent is required before sending medicine packaging photos for AI extraction.',
      );
    }

    if (!this.provider.isEnabled()) {
      this.log.info(
        {
          event: 'ocr.ai_extraction.skipped_disabled',
          feature: 'OCR',
          correlationId,
          imageCount: input.images.length,
          terminationReason: 'AI_DISABLED',
        },
        'AI-assisted OCR extraction skipped because Gemini OCR is disabled',
      );
      throw new AppError(
        503,
        'AI_DISABLED',
        'AI-assisted medicine extraction is currently disabled. Continue with local on-device OCR.',
        {
          category: 'INVALID_REQUEST',
          terminationReason: 'AI_DISABLED',
          retryable: false,
          alreadyRetried: false,
          configError: true,
        },
      );
    }

    if (!this.provider.isConfigured()) {
      this.log.warn(
        {
          event: 'ocr.ai_extraction.not_configured',
          feature: 'OCR',
          correlationId,
          imageCount: input.images.length,
          terminationReason: 'AI_NOT_CONFIGURED',
        },
        'AI-assisted OCR extraction unavailable because Gemini provider is not configured',
      );
      throw new AppError(
        503,
        'AI_NOT_CONFIGURED',
        'AI-assisted medicine extraction is not configured. Continue with local on-device OCR.',
        {
          category: 'AUTHENTICATION_ERROR',
          terminationReason: 'AI_NOT_CONFIGURED',
          retryable: false,
          alreadyRetried: false,
          configError: true,
        },
      );
    }

    const startedAt = this.now();

    if (options?.signal?.aborted) {
      throw new AppError(504, 'AI_TIMEOUT', 'Request was cancelled by client.', {
        category: 'REQUEST_TIMEOUT',
        terminationReason: 'CLIENT_CANCELLED',
        retryable: false,
        alreadyRetried: false,
      });
    }

    // 1. Validate content, enforce byte/pixel limits, orient, resize (<= 1280px), and JPEG-encode in memory
    const preprocessedImages = await preprocessAssistedOcrImages(input.images);

    const cacheKey = buildExtractionCacheKey({
      model: this.provider.getModel(),
      promptVersion: MEDICINE_PACKAGING_PROMPT_VERSION,
      preprocessedImages,
      localOcrText: input.localOcrText,
      localOcrByImage: input.localOcrByImage,
    });

    // 1b. Check bounded in-memory-only extraction cache (zero disk/R2/DB writes; re-resolves catalogue fresh)
    const cachedEntry = this.getCachedExtraction(cacheKey);
    if (cachedEntry) {
      const resolvedComposition = await resolveExtractedComposition(
        cachedEntry.validated.extracted.ingredients,
        this.compositionStore ? { store: this.compositionStore } : undefined,
      );
      const totalDurationMs = Math.max(0, this.now() - startedAt);
      this.log.info(
        {
          event: 'ocr.ai_extraction.cache_hit',
          feature: 'OCR',
          correlationId,
          cacheKey,
          model: cachedEntry.model,
          promptVersion: MEDICINE_PACKAGING_PROMPT_VERSION,
          photosProcessed: cachedEntry.photosProcessed,
          durationMs: totalDurationMs,
          status: cachedEntry.validated.status,
          terminationReason: 'CACHE_HIT',
        },
        'Gemini-assisted medicine packaging extraction served from in-memory cache',
      );

      return {
        extractionMethod: 'AI_ASSISTED',
        provider: 'gemini',
        model: cachedEntry.model,
        promptVersion: MEDICINE_PACKAGING_PROMPT_VERSION,
        photosProcessed: cachedEntry.photosProcessed,
        durationMs: totalDurationMs,
        attempts: Math.max(1, cachedEntry.attempts),
        documentClassification: cachedEntry.validated.extracted.documentClassification,
        extracted: cachedEntry.validated.extracted,
        resolvedComposition,
        validationErrors: cachedEntry.validated.validationErrors,
        ambiguities: cachedEntry.validated.ambiguities,
        conflicts: cachedEntry.validated.conflicts,
        missingFields: cachedEntry.validated.missingFields,
        fieldsExtractedCount: cachedEntry.validated.fieldsExtractedCount,
        status: cachedEntry.validated.status,
        privacyNotice: ASSISTED_OCR_PRIVACY_NOTICE,
      };
    }

    // 2. Single-flight deduplication for identical concurrent extraction submissions
    const extractionOutcome = await this.singleFlight.run(
      cacheKey,
      async (sharedSignal) => {
        const userPrompt = buildMedicinePackagingUserPrompt({
          images: preprocessedImages.map((img) => ({
            index: img.index,
            label: img.label,
          })),
          localOcrText: input.localOcrText,
          localOcrByImage: input.localOcrByImage,
        });

        const parts: Part[] = [{ text: userPrompt }];
        for (const img of preprocessedImages) {
          parts.push({
            inlineData: {
              mimeType: img.mimeType,
              data: img.base64Data,
            },
          });
        }

        const contents: ContentListUnion = [
          {
            role: 'user',
            parts,
          },
        ];

        this.log.info(
          {
            event: 'ocr.ai_extraction.started',
            feature: 'OCR',
            correlationId,
            model: this.provider.getModel(),
            promptVersion: MEDICINE_PACKAGING_PROMPT_VERSION,
            photosProcessed: preprocessedImages.length,
            hasLocalOcrText: Boolean(
              input.localOcrText?.trim() ||
                input.localOcrByImage?.some((t) => t.trim().length > 0),
            ),
            totalProcessedImageBytes: preprocessedImages.reduce(
              (sum, img) => sum + img.processedBytes,
              0,
            ),
          },
          'Starting Gemini-assisted medicine packaging extraction',
        );

        // 3. Invoke Gemini provider with strict structured JSON output configuration
        let providerResult: GeminiGenerateContentResult;
        try {
          providerResult = await this.provider.generateContent({
            feature: 'OCR',
            contents,
            systemInstruction: MEDICINE_PACKAGING_SYSTEM_INSTRUCTION,
            responseMimeType: 'application/json',
            responseJsonSchema: GEMINI_EXTRACTION_JSON_SCHEMA,
            temperature: ASSISTED_OCR_TEMPERATURE,
            maxOutputTokens: ASSISTED_OCR_MAX_OUTPUT_TOKENS,
            signal: sharedSignal,
            correlationId,
          });
        } catch (error: unknown) {
          if (error instanceof GeminiProviderError) {
            this.log.warn(
              {
                event: 'ocr.ai_extraction.provider_failed',
                feature: 'OCR',
                correlationId,
                code: error.code,
                category: error.category,
                terminationReason: error.terminationReason,
                statusCode: error.statusCode,
                providerStatus: error.providerStatus,
                retryAfterMs: error.retryAfterMs,
                attempts: error.attempts,
                fallbackUsed: error.fallbackUsed,
                durationMs: this.now() - startedAt,
              },
              'Gemini-assisted extraction failed at provider layer',
            );
            throw mapProviderErrorToAppError(error);
          }
          if (error instanceof AppError) {
            throw error;
          }
          this.log.warn(
            {
              event: 'ocr.ai_extraction.unexpected_error',
              feature: 'OCR',
              correlationId,
              terminationReason: 'UNKNOWN_ERROR',
              durationMs: this.now() - startedAt,
            },
            'Gemini-assisted extraction encountered an unexpected error',
          );
          throw new AppError(
            502,
            'AI_PROVIDER_ERROR',
            'AI-assisted extraction failed. Continue with local on-device OCR.',
            {
              category: 'UNKNOWN_ERROR',
              terminationReason: 'UNKNOWN_ERROR',
              retryable: true,
              alreadyRetried: false,
            },
          );
        }

        // 4. Parse JSON strictly (never silently repair malformed JSON)
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(providerResult.text);
        } catch {
          this.log.warn(
            {
              event: 'ocr.ai_extraction.invalid_json',
              model: providerResult.model,
              durationMs: this.now() - startedAt,
            },
            'Gemini-assisted extraction returned malformed JSON',
          );
          throw new AppError(
            502,
            'AI_INVALID_RESPONSE',
            'AI extraction returned malformed JSON. Continue with local on-device OCR.',
            { category: 'RESPONSE_VALIDATION_ERROR', retryable: true, alreadyRetried: false },
          );
        }

        if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
          this.log.warn(
            {
              event: 'ocr.ai_extraction.non_object_json',
              model: providerResult.model,
              durationMs: this.now() - startedAt,
            },
            'Gemini-assisted extraction returned non-object JSON payload',
          );
          throw new AppError(
            502,
            'AI_INVALID_RESPONSE',
            'AI extraction returned an invalid JSON structure. Continue with local on-device OCR.',
            { category: 'RESPONSE_VALIDATION_ERROR', retryable: true, alreadyRetried: false },
          );
        }

        // 5. Strict Zod schema validation (supports compact Gemini wire format OR expanded format)
        let rawExtraction: GeminiRawExtractionResponse;
        const compactResult = compactGeminiPackagingResponseSchema.safeParse(parsedJson);
        if (compactResult.success) {
          rawExtraction = expandCompactPackagingToRaw(compactResult.data);
        } else {
          const zodResult = geminiRawExtractionResponseSchema.safeParse(parsedJson);
          if (!zodResult.success) {
            const invalidFieldPaths = Array.from(
              new Set(
                zodResult.error.issues.map((issue) =>
                  issue.path.length > 0 ? String(issue.path[0]) : 'root',
                ),
              ),
            );
            this.log.warn(
              {
                event: 'ocr.ai_extraction.schema_validation_failed',
                model: providerResult.model,
                issueCount: zodResult.error.issues.length,
                invalidFieldPaths,
                durationMs: this.now() - startedAt,
              },
              'Gemini-assisted extraction failed strict Zod schema validation',
            );
            throw new AppError(
              502,
              'AI_SCHEMA_VALIDATION_FAILED',
              'AI extraction response failed strict schema validation. Continue with local on-device OCR.',
              { category: 'RESPONSE_VALIDATION_ERROR', retryable: true, alreadyRetried: false },
            );
          }
          rawExtraction = zodResult.data;
        }

        // 6. Deterministic pharmaceutical validation (LLM cannot override deterministic checks)
        const validated = validateAiExtractionDeterministically(
          rawExtraction,
          preprocessedImages.length,
        );

        // Cache only valid, non-empty extractions strictly in memory
        if (validated.status !== 'EMPTY' && validated.fieldsExtractedCount > 0) {
          this.setCachedExtraction(cacheKey, {
            expiresAt: this.now() + this.cacheTtlMs,
            model: providerResult.model,
            attempts: Math.max(1, providerResult.attempts),
            photosProcessed: preprocessedImages.length,
            validated,
          });
        }

        this.log.info(
          {
            event: 'ocr.ai_extraction.succeeded',
            feature: 'OCR',
            correlationId,
            model: providerResult.model,
            ...(providerResult.fallbackUsed ? { fallbackUsed: true } : {}),
            promptVersion: MEDICINE_PACKAGING_PROMPT_VERSION,
            photosProcessed: preprocessedImages.length,
            attempts: providerResult.attempts,
            queueWaitMs: providerResult.queueWaitMs ?? 0,
            durationMs: Math.max(0, this.now() - startedAt),
            terminationReason: 'SUCCESS',
            fieldsExtractedCount: validated.fieldsExtractedCount,
            validationErrorCount: validated.validationErrors.length,
            ambiguityCount: validated.ambiguities.length,
            conflictCount: validated.conflicts.length,
            status: validated.status,
            promptTokenCount: providerResult.usageMetadata?.promptTokenCount,
            candidatesTokenCount: providerResult.usageMetadata?.candidatesTokenCount,
            totalTokenCount: providerResult.usageMetadata?.totalTokenCount,
          },
          'Gemini-assisted medicine packaging extraction completed',
        );

        return {
          model: providerResult.model,
          attempts: Math.max(1, providerResult.attempts),
          validated,
        };
      },
      {
        signal: options?.signal,
        onCoalesced: () => {
          this.log.info(
            {
              event: 'ocr.ai_extraction.coalesced',
              feature: 'OCR',
              correlationId,
              cacheKey,
            },
            'Coalescing concurrent identical medicine packaging extraction request',
          );
        },
      },
    );

    // 7. Read-only canonical Salt & Composition resolution against backend catalogue
    const resolvedComposition = await resolveExtractedComposition(
      extractionOutcome.validated.extracted.ingredients,
      this.compositionStore ? { store: this.compositionStore } : undefined,
    );

    const totalDurationMs = Math.max(0, this.now() - startedAt);

    return {
      extractionMethod: 'AI_ASSISTED',
      provider: 'gemini',
      model: extractionOutcome.model,
      promptVersion: MEDICINE_PACKAGING_PROMPT_VERSION,
      photosProcessed: preprocessedImages.length,
      durationMs: totalDurationMs,
      attempts: extractionOutcome.attempts,
      documentClassification: extractionOutcome.validated.extracted.documentClassification,
      extracted: extractionOutcome.validated.extracted,
      resolvedComposition,
      validationErrors: extractionOutcome.validated.validationErrors,
      ambiguities: extractionOutcome.validated.ambiguities,
      conflicts: extractionOutcome.validated.conflicts,
      missingFields: extractionOutcome.validated.missingFields,
      fieldsExtractedCount: extractionOutcome.validated.fieldsExtractedCount,
      status: extractionOutcome.validated.status,
      privacyNotice: ASSISTED_OCR_PRIVACY_NOTICE,
    };
  }
}

export const ocrAiExtractionService = new OcrAiExtractionService();

export async function extractMedicineAssisted(
  input: ExtractAssistedRequestInput,
  dependencies?: OcrAiExtractionDependencies,
): Promise<AssistedOcrExtractionResponse> {
  if (dependencies && (dependencies.provider || dependencies.logger || dependencies.compositionStore)) {
    const scopedService = new OcrAiExtractionService(dependencies);
    return scopedService.extractMedicineAssisted(input, {
      signal: dependencies.signal,
      correlationId: dependencies.correlationId,
    });
  }
  return ocrAiExtractionService.extractMedicineAssisted(input, {
    signal: dependencies?.signal,
    correlationId: dependencies?.correlationId,
  });
}
