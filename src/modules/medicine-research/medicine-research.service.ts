import crypto from 'node:crypto';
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
import type { CompositionResolverStore } from '../ocr/ocr-composition-resolver.service.js';
import {
  DEFAULT_COMPLETE_CACHE_TTL_MS,
  DEFAULT_PARTIAL_CACHE_TTL_MS,
  defaultMedicineResearchCacheStore,
  type CachedMedicineResearchRecord,
  type MedicineResearchCacheStore,
  type ResearchCacheStatus,
  type ResearchMatchScope,
} from './medicine-research-cache.service.js';
import {
  buildCanonicalResearchIdentity,
  type CanonicalResearchIdentity,
} from './medicine-research-identity.js';
import {
  buildMedicineResearchUserPrompt,
  MEDICINE_RESEARCH_PROMPT_VERSION,
  MEDICINE_RESEARCH_SYSTEM_INSTRUCTION,
} from './medicine-research-prompt.js';
import {
  validateAndGroundMedicineResearch,
  type ValidatedMedicineResearchResult,
} from './medicine-research-validation.js';
import {
  expandCompactResearchToRaw,
  GEMINI_MEDICINE_RESEARCH_JSON_SCHEMA,
  geminiRawMedicineResearchSchema,
  parseCompactGeminiResearchResilient,
  type GeminiRawMedicineResearch,
  type MedicineResearchRequestInput,
} from './medicine-research.schemas.js';
import {
  buildGroundingMetadataFromRegulatoryDocs,
  regulatoryRetrievalService,
  type RegulatoryRetrievalResult,
} from './regulatory-retrieval.service.js';

export const MEDICINE_RESEARCH_TEMPERATURE = 0;
export const MEDICINE_RESEARCH_MAX_OUTPUT_TOKENS = 4096;
/**
 * Per-attempt timeout budget for grounded medicine research synthesis.
 * Medicine research prompts include regulatory monographs + a 20-field JSON schema and routinely
 * require 12-22s on Gemini; allowing up to 25s per attempt (strictly bounded by the provider's
 * overall GEMINI_REQUEST_DEADLINE_MS, default 30s) avoids premature 15s attempt aborts while
 * preserving room for fast-fail retries and fallback within the single overall deadline.
 */
export const MEDICINE_RESEARCH_ATTEMPT_TIMEOUT_MS = 25_000;
export const MEDICINE_RESEARCH_PRIVACY_NOTICE =
  'Only medicine formulation identity fields (canonical active composition, dosage form, route, concentration, and optional brand/manufacturer) were sent for authoritative regulatory monograph lookup (FDA OpenFDA / NIH DailyMed) and structured synthesis. No user, pharmacy, or commercial data was transmitted.';

export interface MedicineResearchAiProvider {
  isEnabled: () => boolean;
  isConfigured: () => boolean;
  getModel: () => string;
  generateContent: (
    input: GeminiGenerateContentInput,
  ) => Promise<GeminiGenerateContentResult>;
}

export interface MedicineResearchRegulatoryRetriever {
  retrieveAuthoritativeMonographs: (
    input: MedicineResearchRequestInput,
    options?: { signal?: AbortSignal; identity?: CanonicalResearchIdentity },
  ) => Promise<RegulatoryRetrievalResult>;
}

export interface MedicineResearchCacheMetadata {
  hit: boolean;
  key: string;
  keyType: CanonicalResearchIdentity['keyType'];
  canonicalIdentitySummary: string;
  status: ResearchCacheStatus | 'NOT_CACHED';
  scope: ResearchMatchScope;
  cachedAt: string | null;
  expiresAt: string | null;
}

export interface MedicineResearchResponse {
  provider: 'gemini';
  model: string;
  promptVersion: string;
  durationMs: number;
  attempts: number;
  research: ValidatedMedicineResearchResult;
  cache: MedicineResearchCacheMetadata;
  privacyNotice: string;
}

export interface MedicineResearchDependencies {
  provider?: MedicineResearchAiProvider;
  retriever?: MedicineResearchRegulatoryRetriever;
  cacheStore?: MedicineResearchCacheStore | null;
  compositionStore?: CompositionResolverStore;
  skipCatalogueLookup?: boolean;
  completeCacheTtlMs?: number;
  partialCacheTtlMs?: number;
  now?: () => number;
  /**
   * Gemini Google Search grounding (`tools: [{ googleSearch: {} }]`) is a paid service
   * under Gemini API Terms of Service and returns 429 on free-tier keys. Defaults to `false`
   * (uses free public FDA OpenFDA + NIH DailyMed official regulatory APIs instead).
   */
  useGeminiGoogleSearch?: boolean;
  logger?: GeminiProviderLogger;
  signal?: AbortSignal;
  correlationId?: string;
  receivedAt?: string;
}

function stripJsonCodeFences(rawText: string): string {
  const trimmed = rawText.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match?.[1] ? match[1].trim() : trimmed;
}

function buildEmptyUnavailableRaw(notes: string[]): GeminiRawMedicineResearch {
  const emptyField = () => ({
    value: null,
    status: 'UNAVAILABLE' as const,
    sourceCategory: 'UNKNOWN' as const,
    supportingSourceTitles: [],
    supportingSourceUrls: [],
    conflictNote: null,
    safetyNote:
      notes[0] ??
      'No authoritative regulatory prescribing source was found for this medicine identity.',
  });

  return {
    identityVerification: {
      matchedProductSummary: null,
      formulationMatchStatus: 'UNCERTAIN',
      verificationNote:
        notes.join(' ') ||
        'No authoritative FDA or NIH DailyMed prescribing monograph matched this medicine identity.',
    },
    fields: {
      shortDescription: emptyField(),
      uses: emptyField(),
      recommendedAgeGroup: emptyField(),
      routeOfAdministration: emptyField(),
      dosageInformation: emptyField(),
      precautions: emptyField(),
      warnings: emptyField(),
      contraindications: emptyField(),
      commonAdverseEffects: emptyField(),
      dosAndDonts: emptyField(),
      storageInstructions: emptyField(),
      prescriptionStatus: emptyField(),
    },
    sourceDisagreements: [],
    overallDisclaimer:
      'No authoritative external regulatory source could be retrieved for this medicine. Please consult official manufacturer prescribing information directly.',
  };
}

function evaluateCacheability(
  validated: ValidatedMedicineResearchResult,
): { cacheable: boolean; status: ResearchCacheStatus | 'NOT_CACHED' } {
  if (!validated.groundedWithWebSearch || validated.authoritativeSourceCount === 0) {
    return { cacheable: false, status: 'NOT_CACHED' };
  }
  if (validated.identityVerification.formulationMatchStatus === 'MISMATCH') {
    return { cacheable: false, status: 'NOT_CACHED' };
  }

  const populatedCount = Object.values(validated.fields).filter(
    (f) => f.value !== null && f.status !== 'UNAVAILABLE' && f.status !== 'NOT_FOUND',
  ).length;

  if (populatedCount < 2) {
    return { cacheable: false, status: 'NOT_CACHED' };
  }

  const isPartial =
    validated.partialCombinationCoverage ||
    validated.fields.dosageInformation.value === null ||
    validated.missingFields.length > 3 ||
    validated.identityVerification.formulationMatchStatus === 'UNCERTAIN';

  return {
    cacheable: true,
    status: isPartial ? 'PARTIAL' : 'COMPLETE',
  };
}

export class MedicineResearchService {
  private readonly provider: MedicineResearchAiProvider;
  private readonly retriever: MedicineResearchRegulatoryRetriever;
  private readonly cacheStore: MedicineResearchCacheStore | null;
  private readonly compositionStore?: CompositionResolverStore;
  private readonly skipCatalogueLookup: boolean;
  private readonly completeCacheTtlMs: number;
  private readonly partialCacheTtlMs: number;
  private readonly now: () => number;
  private readonly useGeminiGoogleSearch: boolean;
  private readonly log: GeminiProviderLogger;
  private readonly singleFlight = new SingleFlightCoordinator<MedicineResearchResponse>();

  constructor(dependencies?: MedicineResearchDependencies) {
    const isCustomTestWiring = Boolean(dependencies?.provider || dependencies?.retriever);
    this.provider = dependencies?.provider ?? geminiProviderService;
    this.retriever = dependencies?.retriever ?? regulatoryRetrievalService;
    this.cacheStore =
      dependencies?.cacheStore !== undefined
        ? dependencies.cacheStore
        : isCustomTestWiring
          ? null
          : defaultMedicineResearchCacheStore;
    this.compositionStore = dependencies?.compositionStore;
    this.skipCatalogueLookup =
      dependencies?.skipCatalogueLookup ?? (isCustomTestWiring && !dependencies?.compositionStore);
    this.completeCacheTtlMs = dependencies?.completeCacheTtlMs ?? DEFAULT_COMPLETE_CACHE_TTL_MS;
    this.partialCacheTtlMs = dependencies?.partialCacheTtlMs ?? DEFAULT_PARTIAL_CACHE_TTL_MS;
    this.now = dependencies?.now ?? (() => Date.now());
    this.useGeminiGoogleSearch = dependencies?.useGeminiGoogleSearch ?? false;
    this.log = dependencies?.logger ?? defaultLogger;
  }

  public async researchMedicine(
    input: MedicineResearchRequestInput,
    options?: { signal?: AbortSignal; correlationId?: string; receivedAt?: string },
  ): Promise<MedicineResearchResponse> {
    const startedAt = this.now();
    const correlationId = options?.correlationId ?? crypto.randomUUID();
    const receivedAt = options?.receivedAt ?? new Date(startedAt).toISOString();

    if (!this.provider.isEnabled()) {
      this.log.warn(
        {
          event: 'medicine_research.lookup.terminated',
          correlationId,
          receivedAt,
          totalDurationMs: Math.max(0, this.now() - startedAt),
          terminationReason: 'AI_DISABLED',
        },
        'Medicine research rejected because Gemini AI provider is disabled',
      );
      throw new AppError(
        503,
        'AI_DISABLED',
        'Gemini AI medicine research is currently disabled in server configuration.',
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
          event: 'medicine_research.lookup.terminated',
          correlationId,
          receivedAt,
          totalDurationMs: Math.max(0, this.now() - startedAt),
          terminationReason: 'AI_NOT_CONFIGURED',
        },
        'Medicine research rejected because Gemini AI provider is not configured',
      );
      throw new AppError(
        503,
        'AI_NOT_CONFIGURED',
        'Gemini AI provider is not configured on the server.',
        {
          category: 'AUTHENTICATION_ERROR',
          terminationReason: 'AI_NOT_CONFIGURED',
          retryable: false,
          alreadyRetried: false,
          configError: true,
        },
      );
    }

    const identityStartedAt = this.now();
    const identity = await buildCanonicalResearchIdentity(input, {
      compositionStore: this.compositionStore,
      skipCatalogueLookup: this.skipCatalogueLookup,
    });
    const identityDurationMs = Math.max(0, this.now() - identityStartedAt);

    // 1. Check persistent cache (unless explicitly bypassed)
    if (this.cacheStore && !input.bypassCache) {
      const cached = await this.cacheStore.get(
        identity.cacheKey,
        identity,
        this.now(),
        MEDICINE_RESEARCH_PROMPT_VERSION,
      );
      if (cached) {
        const durationMs = Math.max(0, this.now() - startedAt);
        this.log.info(
          {
            event: 'medicine_research.cache.hit',
            correlationId,
            receivedAt,
            cacheKey: identity.cacheKey,
            keyType: identity.keyType,
            dosageForm: identity.dosageForm,
            route: identity.route,
            cacheHit: true,
            singleFlightHit: false,
            researchStatus: cached.researchStatus,
            researchScope: cached.researchScope,
            identityDurationMs,
            durationMs,
            totalDurationMs: durationMs,
            terminationReason: 'CACHE_HIT',
          },
          'Medicine research served from persistent canonical formulation cache',
        );
        return {
          provider: 'gemini',
          model: cached.model,
          promptVersion: cached.promptVersion,
          durationMs,
          attempts: 0,
          research: cached.research,
          cache: {
            hit: true,
            key: cached.cacheKey,
            keyType: identity.keyType,
            canonicalIdentitySummary: cached.canonicalIdentitySummary,
            status: cached.researchStatus,
            scope: cached.researchScope,
            cachedAt: cached.cachedAt,
            expiresAt: cached.expiresAt,
          },
          privacyNotice: MEDICINE_RESEARCH_PRIVACY_NOTICE,
        };
      }
    }

    // 2. Single-flight deduplication for simultaneous identical canonical lookups
    //    Uses decoupled per-caller abort isolation so one client disconnecting never aborts another caller.
    //    Even bypassCache ("Refresh Live") requests coalesce with other concurrent bypassCache requests
    //    under a distinct key so duplicate taps cannot trigger redundant Gemini calls.
    const baseInFlightKey = `${identity.cacheKey}|${this.useGeminiGoogleSearch ? 'gs' : 'reg'}`;
    const inFlightKey = input.bypassCache ? `${baseInFlightKey}|bypass` : baseInFlightKey;
    let singleFlightHit = false;
    return this.singleFlight.run(
      inFlightKey,
      (sharedSignal) =>
        this.executeFreshResearch(input, identity, startedAt, {
          signal: sharedSignal,
          correlationId,
          receivedAt,
          identityDurationMs,
          singleFlightHit: false,
        }),
      {
        signal: options?.signal,
        onCoalesced: () => {
          singleFlightHit = true;
          this.log.info(
            {
              event: 'medicine_research.lookup.coalesced',
              correlationId,
              receivedAt,
              cacheKey: identity.cacheKey,
              keyType: identity.keyType,
              bypassCache: Boolean(input.bypassCache),
              cacheHit: false,
              singleFlightHit,
            },
            'Coalescing concurrent identical medicine research request onto in-flight lookup',
          );
        },
      },
    );
  }

  private async executeFreshResearch(
    input: MedicineResearchRequestInput,
    identity: CanonicalResearchIdentity,
    startedAt: number,
    options?: {
      signal?: AbortSignal;
      correlationId?: string;
      receivedAt?: string;
      identityDurationMs?: number;
      singleFlightHit?: boolean;
    },
  ): Promise<MedicineResearchResponse> {
    const correlationId = options?.correlationId ?? crypto.randomUUID();
    const receivedAt = options?.receivedAt ?? new Date(startedAt).toISOString();
    const identityDurationMs = options?.identityDurationMs ?? 0;

    if (options?.signal?.aborted) {
      this.log.warn(
        {
          event: 'medicine_research.lookup.terminated',
          correlationId,
          receivedAt,
          cacheKey: identity.cacheKey,
          cacheHit: false,
          singleFlightHit: Boolean(options?.singleFlightHit),
          totalDurationMs: Math.max(0, this.now() - startedAt),
          terminationReason: 'CLIENT_CANCELLED',
        },
        'Medicine research cancelled by client before regulatory retrieval',
      );
      throw new AppError(504, 'AI_TIMEOUT', 'Request was cancelled by client.', {
        category: 'REQUEST_TIMEOUT',
        terminationReason: 'CLIENT_CANCELLED',
        retryable: false,
        alreadyRetried: false,
      });
    }

    let retrieval: RegulatoryRetrievalResult | null = null;
    let retrievalDurationMs = 0;
    if (!this.useGeminiGoogleSearch) {
      const retrievalStartedAt = this.now();
      retrieval = await this.retriever.retrieveAuthoritativeMonographs(input, {
        signal: options?.signal,
        identity,
      });
      retrievalDurationMs = Math.max(0, this.now() - retrievalStartedAt);

      if (options?.signal?.aborted) {
        this.log.warn(
          {
            event: 'medicine_research.lookup.terminated',
            correlationId,
            receivedAt,
            cacheKey: identity.cacheKey,
            cacheHit: false,
            singleFlightHit: Boolean(options?.singleFlightHit),
            identityDurationMs,
            retrievalDurationMs,
            totalDurationMs: Math.max(0, this.now() - startedAt),
            terminationReason: 'CLIENT_CANCELLED',
          },
          'Medicine research cancelled by client during regulatory retrieval',
        );
        throw new AppError(504, 'AI_TIMEOUT', 'Request was cancelled by client.', {
          category: 'REQUEST_TIMEOUT',
          terminationReason: 'CLIENT_CANCELLED',
          retryable: false,
          alreadyRetried: false,
        });
      }

      // Never fall back to ungrounded model memory when 0 authoritative external sources were retrieved
      // Never cache UNAVAILABLE outcomes so future lookups can retry when monographs become available
      if (retrieval.documents.length === 0) {
        const emptyValidated = validateAndGroundMedicineResearch(
          buildEmptyUnavailableRaw(retrieval.retrievalNotes),
          input,
          { webSearchQueries: retrieval.queriesExecuted, groundingChunks: [] },
          new Date(this.now()).toISOString(),
          {
            identity,
            researchScope: 'INGREDIENT_LEVEL',
            partialCombinationCoverage: false,
            uncoveredSalts: retrieval.uncoveredSalts,
            searchedProviders: retrieval.searchedProviders,
            retrievalHadProviderErrors: (retrieval.providerErrors ?? 0) > 0,
          },
        );
        const durationMs = Math.max(0, this.now() - startedAt);
        this.log.info(
          {
            event: 'medicine_research.lookup.no_authoritative_sources',
            correlationId,
            receivedAt,
            cacheKey: identity.cacheKey,
            model: this.provider.getModel(),
            cacheHit: false,
            singleFlightHit: Boolean(options?.singleFlightHit),
            identityDurationMs,
            retrievalDurationMs,
            durationMs,
            totalDurationMs: durationMs,
            terminationReason: 'NO_AUTHORITATIVE_SOURCES',
            queriesExecuted: retrieval.queriesExecuted.length,
            providerErrors: retrieval.providerErrors ?? 0,
            searchedProviders: retrieval.searchedProviders ?? [],
          },
          'Medicine research returned UNAVAILABLE because 0 authoritative regulatory sources were retrieved',
        );
        return {
          provider: 'gemini',
          model: this.provider.getModel(),
          promptVersion: MEDICINE_RESEARCH_PROMPT_VERSION,
          durationMs,
          attempts: 0,
          research: emptyValidated,
          cache: {
            hit: false,
            key: identity.cacheKey,
            keyType: identity.keyType,
            canonicalIdentitySummary: identity.canonicalIdentitySummary,
            status: 'NOT_CACHED',
            scope: 'INGREDIENT_LEVEL',
            cachedAt: null,
            expiresAt: null,
          },
          privacyNotice: MEDICINE_RESEARCH_PRIVACY_NOTICE,
        };
      }
    }

    const userPrompt = buildMedicineResearchUserPrompt(
      input,
      retrieval?.documents,
      retrieval?.retrievalNotes,
      identity,
    );

    this.log.info(
      {
        event: 'medicine_research.lookup.started',
        correlationId,
        receivedAt,
        cacheKey: identity.cacheKey,
        keyType: identity.keyType,
        dosageForm: identity.dosageForm,
        route: identity.route,
        model: this.provider.getModel(),
        promptVersion: MEDICINE_RESEARCH_PROMPT_VERSION,
        groundingMode: this.useGeminiGoogleSearch ? 'gemini_google_search' : 'openfda_dailymed',
        retrievedDocCount: retrieval?.documents.length ?? 0,
        promptChars: userPrompt.length,
        hasSalts: identity.salts.length > 0,
        hasManufacturer: Boolean(identity.secondaryManufacturerName),
        cacheHit: false,
        singleFlightHit: Boolean(options?.singleFlightHit),
        identityDurationMs,
        retrievalDurationMs,
      },
      'Starting grounded Gemini medicine information research',
    );

    let providerResult: GeminiGenerateContentResult;
    const geminiStartedAt = this.now();
    try {
      providerResult = await this.provider.generateContent({
        feature: 'RESEARCH',
        contents: userPrompt,
        systemInstruction: MEDICINE_RESEARCH_SYSTEM_INSTRUCTION,
        ...(this.useGeminiGoogleSearch ? { tools: [{ googleSearch: {} }] } : {}),
        responseMimeType: 'application/json',
        responseJsonSchema: GEMINI_MEDICINE_RESEARCH_JSON_SCHEMA,
        temperature: MEDICINE_RESEARCH_TEMPERATURE,
        maxOutputTokens: MEDICINE_RESEARCH_MAX_OUTPUT_TOKENS,
        timeoutMs: MEDICINE_RESEARCH_ATTEMPT_TIMEOUT_MS,
        signal: options?.signal,
        correlationId,
      });
    } catch (error: unknown) {
      const geminiDurationMs = Math.max(0, this.now() - geminiStartedAt);
      if (error instanceof GeminiProviderError) {
        this.log.warn(
          {
            event: 'medicine_research.lookup.provider_failed',
            correlationId,
            receivedAt,
            cacheKey: identity.cacheKey,
            code: error.code,
            category: error.category,
            terminationReason: error.terminationReason,
            statusCode: error.statusCode,
            providerStatus: error.providerStatus,
            attempts: error.attempts,
            fallbackUsed: error.fallbackUsed,
            identityDurationMs,
            retrievalDurationMs,
            geminiDurationMs,
            durationMs: this.now() - startedAt,
            totalDurationMs: Math.max(0, this.now() - startedAt),
          },
          'Grounded medicine research failed at Gemini provider (not cached)',
        );
        throw new AppError(error.statusCode, error.code, error.message, error.toAppErrorDetails());
      }
      if (error instanceof AppError) {
        throw error;
      }
      throw new AppError(
        502,
        'AI_PROVIDER_ERROR',
        'Online medicine information research failed. Please enter medicine details manually.',
        {
          category: 'UNKNOWN_ERROR',
          terminationReason: 'UNKNOWN_ERROR',
          retryable: true,
          alreadyRetried: false,
        },
      );
    }

    const geminiDurationMs = Math.max(0, this.now() - geminiStartedAt);
    const geminiResponseReceivedAt =
      providerResult.geminiResponseReceivedAt ?? new Date(this.now()).toISOString();
    const validationStartedAt = this.now();

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(stripJsonCodeFences(providerResult.text));
    } catch {
      this.log.warn(
        {
          event: 'medicine_research.lookup.invalid_json',
          correlationId,
          receivedAt,
          cacheKey: identity.cacheKey,
          model: providerResult.model,
          geminiDurationMs,
          validationDurationMs: Math.max(0, this.now() - validationStartedAt),
          totalDurationMs: Math.max(0, this.now() - startedAt),
          terminationReason: 'RESPONSE_VALIDATION_ERROR',
        },
        'Grounded medicine research returned malformed JSON',
      );
      throw new AppError(
        502,
        'AI_INVALID_RESPONSE',
        'Medicine information research returned malformed JSON. Please try again or enter details manually.',
        {
          category: 'RESPONSE_VALIDATION_ERROR',
          terminationReason: 'RESPONSE_VALIDATION_ERROR',
          retryable: true,
          alreadyRetried: false,
        },
      );
    }

    const fallbackTitles = retrieval?.documents.map((d) => d.title) ?? [];
    const fallbackUrls = retrieval?.documents.map((d) => d.url) ?? [];

    let rawResearch: GeminiRawMedicineResearch;
    const compactParsed = parseCompactGeminiResearchResilient(parsedJson);
    if (compactParsed.success) {
      if (compactParsed.sanitizedFields.length > 0) {
        this.log.warn(
          {
            event: 'medicine_research.lookup.fields_sanitized',
            correlationId,
            cacheKey: identity.cacheKey,
            sanitizedFields: compactParsed.sanitizedFields,
          },
          'Sanitized malformed optional field(s) in Gemini medicine research output while preserving valid fields',
        );
      }
      rawResearch = expandCompactResearchToRaw(
        compactParsed.data,
        fallbackTitles,
        fallbackUrls,
      );
    } else {
      const legacyParsed = geminiRawMedicineResearchSchema.safeParse(parsedJson);
      if (!legacyParsed.success) {
        this.log.warn(
          {
            event: 'medicine_research.lookup.schema_validation_failed',
            correlationId,
            legacyIssueCount: legacyParsed.error.issues.length,
            validationDurationMs: Math.max(0, this.now() - validationStartedAt),
            totalDurationMs: Math.max(0, this.now() - startedAt),
            terminationReason: 'RESPONSE_VALIDATION_ERROR',
          },
          'Grounded medicine research failed strict Zod schema validation',
        );
        throw new AppError(
          502,
          'AI_SCHEMA_VALIDATION_FAILED',
          'Medicine information research response failed strict schema validation. Please try again or enter details manually.',
          {
            category: 'RESPONSE_VALIDATION_ERROR',
            terminationReason: 'RESPONSE_VALIDATION_ERROR',
            retryable: true,
            alreadyRetried: false,
          },
        );
      }
      rawResearch = legacyParsed.data;
    }

    // Enforce COMPOSITION_ONLY_MATCH if adjunct/probiotic salts were not covered or partial combination coverage occurred
    if (
      retrieval &&
      (retrieval.uncoveredSalts.length > 0 || retrieval.partialCombinationCoverage) &&
      rawResearch.identityVerification.formulationMatchStatus === 'EXACT_MATCH'
    ) {
      rawResearch = {
        ...rawResearch,
        identityVerification: {
          ...rawResearch.identityVerification,
          formulationMatchStatus: 'COMPOSITION_ONLY_MATCH',
          verificationNote: [
            rawResearch.identityVerification.verificationNote,
            retrieval.uncoveredSalts.length > 0
              ? `Note: Official regulatory monograph covers core active ingredients only and does not include ${retrieval.uncoveredSalts.join(', ')}.`
              : 'Note: Official regulatory monograph matches at the ingredient level rather than the exact combination/brand.',
          ]
            .filter(Boolean)
            .join(' '),
        },
      };
    }

    const groundingMetadata = this.useGeminiGoogleSearch
      ? providerResult.groundingMetadata
      : buildGroundingMetadataFromRegulatoryDocs(retrieval!);

    const nowMs = this.now();
    const retrievedAtIso = new Date(nowMs).toISOString();
    const matchScope: ResearchMatchScope =
      retrieval?.matchScope ??
      (rawResearch.identityVerification.formulationMatchStatus === 'EXACT_MATCH'
        ? 'PRODUCT_SPECIFIC'
        : 'INGREDIENT_LEVEL');

    const validated = validateAndGroundMedicineResearch(
      rawResearch,
      input,
      groundingMetadata,
      retrievedAtIso,
      {
        identity,
        researchScope: matchScope,
        partialCombinationCoverage: retrieval?.partialCombinationCoverage,
        uncoveredSalts: retrieval?.uncoveredSalts,
        searchedProviders: retrieval?.searchedProviders,
        retrievalHadProviderErrors: (retrieval?.providerErrors ?? 0) > 0,
      },
    );
    const validationDurationMs = Math.max(0, this.now() - validationStartedAt);

    const cacheDecision = evaluateCacheability(validated);
    let cachedAt: string | null = null;
    let expiresAt: string | null = null;
    let cacheWriteDurationMs = 0;

    if (this.cacheStore && cacheDecision.cacheable && cacheDecision.status !== 'NOT_CACHED') {
      const ttlMs =
        cacheDecision.status === 'COMPLETE' ? this.completeCacheTtlMs : this.partialCacheTtlMs;
      cachedAt = retrievedAtIso;
      expiresAt = new Date(nowMs + ttlMs).toISOString();
      const record: CachedMedicineResearchRecord = {
        cacheKey: identity.cacheKey,
        cacheVersion: identity.cacheVersion,
        canonicalIdentitySummary: identity.canonicalIdentitySummary,
        dosageForm: identity.dosageForm,
        route: identity.route,
        concentrationBasis: identity.concentrationBasis,
        researchStatus: cacheDecision.status,
        researchScope: validated.researchScope,
        missingFields: validated.missingFields,
        sourceUrls: validated.sources.map((s) => s.url),
        model: providerResult.model,
        promptVersion: MEDICINE_RESEARCH_PROMPT_VERSION,
        retrievedAt: retrievedAtIso,
        cachedAt,
        expiresAt,
        research: validated,
      };
      const cacheWriteStartedAt = this.now();
      try {
        await this.cacheStore.set(record);
      } catch (cacheError) {
        this.log.warn(
          {
            event: 'medicine_research.cache.write_failed',
            correlationId,
            cacheKey: identity.cacheKey,
            message: cacheError instanceof Error ? cacheError.message : 'Unknown cache write error',
          },
          'Failed to persist medicine research cache entry (returning live result safely)',
        );
      }
      cacheWriteDurationMs = Math.max(0, this.now() - cacheWriteStartedAt);
    }

    const durationMs = Math.max(0, this.now() - startedAt);
    this.log.info(
      {
        event: 'medicine_research.lookup.succeeded',
        correlationId,
        receivedAt,
        cacheKey: identity.cacheKey,
        cacheHit: false,
        singleFlightHit: Boolean(options?.singleFlightHit),
        cacheStored: Boolean(cachedAt),
        cacheStatus: cacheDecision.status,
        researchScope: validated.researchScope,
        model: providerResult.model,
        fallbackUsed: Boolean(providerResult.fallbackUsed),
        attempts: providerResult.attempts,
        identityDurationMs,
        retrievalDurationMs,
        queueWaitMs: providerResult.queueWaitMs ?? 0,
        geminiDurationMs,
        geminiResponseReceivedAt,
        validationDurationMs,
        cacheWriteDurationMs,
        durationMs,
        totalDurationMs: durationMs,
        terminationReason: 'SUCCESS',
        groundedWithWebSearch: validated.groundedWithWebSearch,
        authoritativeSourceCount: validated.authoritativeSourceCount,
        unverifiedSourceCount: validated.unverifiedSourceCount,
        disagreementCount: validated.sourceDisagreements.length,
      },
      'Grounded Gemini medicine information research completed',
    );

    return {
      provider: 'gemini',
      model: providerResult.model,
      promptVersion: MEDICINE_RESEARCH_PROMPT_VERSION,
      durationMs,
      attempts: providerResult.attempts,
      research: validated,
      cache: {
        hit: false,
        key: identity.cacheKey,
        keyType: identity.keyType,
        canonicalIdentitySummary: identity.canonicalIdentitySummary,
        status: cachedAt ? cacheDecision.status : 'NOT_CACHED',
        scope: validated.researchScope,
        cachedAt,
        expiresAt,
      },
      privacyNotice: MEDICINE_RESEARCH_PRIVACY_NOTICE,
    };
  }
}

export const medicineResearchService = new MedicineResearchService();

export async function researchMedicineInfo(
  input: MedicineResearchRequestInput,
  dependencies?: MedicineResearchDependencies,
): Promise<MedicineResearchResponse> {
  if (
    dependencies &&
    (dependencies.provider ||
      dependencies.retriever ||
      dependencies.cacheStore !== undefined ||
      dependencies.compositionStore ||
      dependencies.skipCatalogueLookup !== undefined ||
      dependencies.completeCacheTtlMs !== undefined ||
      dependencies.partialCacheTtlMs !== undefined ||
      dependencies.now ||
      dependencies.useGeminiGoogleSearch !== undefined ||
      dependencies.logger)
  ) {
    const scoped = new MedicineResearchService(dependencies);
    return scoped.researchMedicine(input, {
      signal: dependencies.signal,
      correlationId: dependencies.correlationId,
      receivedAt: dependencies.receivedAt,
    });
  }
  return medicineResearchService.researchMedicine(input, {
    signal: dependencies?.signal,
    correlationId: dependencies?.correlationId,
    receivedAt: dependencies?.receivedAt,
  });
}
