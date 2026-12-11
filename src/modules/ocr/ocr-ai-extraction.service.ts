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
}

function mapProviderErrorToAppError(error: GeminiProviderError): AppError {
  const details =
    error.code === 'AI_MODEL_UNAVAILABLE' ? { alreadyRetried: true } : undefined;
  return new AppError(error.statusCode, error.code, error.message, details);
}

export class OcrAiExtractionService {
  private readonly provider: AssistedExtractionProvider;
  private readonly log: GeminiProviderLogger;
  private readonly compositionStore?: CompositionResolverStore;

  constructor(dependencies?: OcrAiExtractionDependencies) {
    this.provider = dependencies?.provider ?? geminiProviderService;
    this.log = dependencies?.logger ?? defaultLogger;
    this.compositionStore = dependencies?.compositionStore;
  }

  public async extractMedicineAssisted(
    input: ExtractAssistedRequestInput,
    options?: { signal?: AbortSignal },
  ): Promise<AssistedOcrExtractionResponse> {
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
          imageCount: input.images.length,
        },
        'AI-assisted OCR extraction skipped because Gemini OCR is disabled',
      );
      throw new AppError(
        503,
        'AI_DISABLED',
        'AI-assisted medicine extraction is currently disabled. Continue with local on-device OCR.',
      );
    }

    if (!this.provider.isConfigured()) {
      this.log.warn(
        {
          event: 'ocr.ai_extraction.not_configured',
          imageCount: input.images.length,
        },
        'AI-assisted OCR extraction unavailable because Gemini provider is not configured',
      );
      throw new AppError(
        503,
        'AI_NOT_CONFIGURED',
        'AI-assisted medicine extraction is not configured. Continue with local on-device OCR.',
      );
    }

    const startedAt = Date.now();

    // 1. Validate content, enforce byte/pixel limits, orient, resize (<= 1280px), and JPEG-encode in memory
    const preprocessedImages = await preprocessAssistedOcrImages(input.images);

    // 2. Build multimodal prompt and parts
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
        model: this.provider.getModel(),
        promptVersion: MEDICINE_PACKAGING_PROMPT_VERSION,
        photosProcessed: preprocessedImages.length,
        hasLocalOcrText: Boolean(
          input.localOcrText?.trim() || input.localOcrByImage?.some((t) => t.trim().length > 0),
        ),
        totalProcessedImageBytes: preprocessedImages.reduce(
          (sum, img) => sum + img.processedBytes,
          0,
        ),
      },
      'Starting Gemini-assisted medicine packaging extraction',
    );

    // 3. Invoke Phase A Gemini provider with strict structured JSON output configuration
    let providerResult: GeminiGenerateContentResult;
    try {
      providerResult = await this.provider.generateContent({
        contents,
        systemInstruction: MEDICINE_PACKAGING_SYSTEM_INSTRUCTION,
        responseMimeType: 'application/json',
        responseJsonSchema: GEMINI_EXTRACTION_JSON_SCHEMA,
        temperature: ASSISTED_OCR_TEMPERATURE,
        maxOutputTokens: ASSISTED_OCR_MAX_OUTPUT_TOKENS,
        signal: options?.signal,
      });
    } catch (error: unknown) {
      if (error instanceof GeminiProviderError) {
        this.log.warn(
          {
            event: 'ocr.ai_extraction.provider_failed',
            code: error.code,
            statusCode: error.statusCode,
            providerStatus: error.providerStatus,
            durationMs: Date.now() - startedAt,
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
          durationMs: Date.now() - startedAt,
        },
        'Gemini-assisted extraction encountered an unexpected error',
      );
      throw new AppError(
        502,
        'AI_PROVIDER_ERROR',
        'AI-assisted extraction failed. Continue with local on-device OCR.',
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
          durationMs: Date.now() - startedAt,
        },
        'Gemini-assisted extraction returned malformed JSON',
      );
      throw new AppError(
        502,
        'AI_INVALID_RESPONSE',
        'AI extraction returned malformed JSON. Continue with local on-device OCR.',
      );
    }

    if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
      this.log.warn(
        {
          event: 'ocr.ai_extraction.non_object_json',
          model: providerResult.model,
          durationMs: Date.now() - startedAt,
        },
        'Gemini-assisted extraction returned non-object JSON payload',
      );
      throw new AppError(
        502,
        'AI_INVALID_RESPONSE',
        'AI extraction returned an invalid JSON structure. Continue with local on-device OCR.',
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
            durationMs: Date.now() - startedAt,
          },
          'Gemini-assisted extraction failed strict Zod schema validation',
        );
        throw new AppError(
          502,
          'AI_SCHEMA_VALIDATION_FAILED',
          'AI extraction response failed strict schema validation. Continue with local on-device OCR.',
        );
      }
      rawExtraction = zodResult.data;
    }

    // 6. Deterministic pharmaceutical validation (LLM cannot override deterministic checks)
    const validated = validateAiExtractionDeterministically(
      rawExtraction,
      preprocessedImages.length,
    );

    // 7. Read-only canonical Salt & Composition resolution against backend catalogue
    const resolvedComposition = await resolveExtractedComposition(
      validated.extracted.ingredients,
      this.compositionStore ? { store: this.compositionStore } : undefined,
    );

    const totalDurationMs = Math.max(0, Date.now() - startedAt);

    this.log.info(
      {
        event: 'ocr.ai_extraction.succeeded',
        model: providerResult.model,
        promptVersion: MEDICINE_PACKAGING_PROMPT_VERSION,
        photosProcessed: preprocessedImages.length,
        attempts: providerResult.attempts,
        durationMs: totalDurationMs,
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
      extractionMethod: 'AI_ASSISTED',
      provider: 'gemini',
      model: providerResult.model,
      promptVersion: MEDICINE_PACKAGING_PROMPT_VERSION,
      photosProcessed: preprocessedImages.length,
      durationMs: totalDurationMs,
      attempts: providerResult.attempts,
      documentClassification: validated.extracted.documentClassification,
      extracted: validated.extracted,
      resolvedComposition,
      validationErrors: validated.validationErrors,
      ambiguities: validated.ambiguities,
      conflicts: validated.conflicts,
      missingFields: validated.missingFields,
      fieldsExtractedCount: validated.fieldsExtractedCount,
      status: validated.status,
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
    return scopedService.extractMedicineAssisted(input, { signal: dependencies.signal });
  }
  return ocrAiExtractionService.extractMedicineAssisted(input, { signal: dependencies?.signal });
}
