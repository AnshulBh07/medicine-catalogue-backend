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
    options?: { signal?: AbortSignal },
  ): Promise<MedicineResearchResponse> {
    if (!this.provider.isEnabled()) {
      throw new AppError(
        503,
        'AI_DISABLED',
        'Gemini AI medicine research is currently disabled in server configuration.',
        { category: 'INVALID_REQUEST', retryable: false, alreadyRetried: false, configError: true },
      );
    }

    if (!this.provider.isConfigured()) {
      throw new AppError(
        503,
        'AI_NOT_CONFIGURED',
        'Gemini AI provider is not configured on the server.',
        {
          category: 'AUTHENTICATION_ERROR',
          retryable: false,
          alreadyRetried: false,
          configError: true,
        },
      );
    }

    const startedAt = this.now();
    const identity = await buildCanonicalResearchIdentity(input, {
      compositionStore: this.compositionStore,
      skipCatalogueLookup: this.skipCatalogueLookup,
    });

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
            cacheKey: identity.cacheKey,
            keyType: identity.keyType,
            dosageForm: identity.dosageForm,
            route: identity.route,
            researchStatus: cached.researchStatus,
            researchScope: cached.researchScope,
            durationMs,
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
    const inFlightKey = `${identity.cacheKey}|${this.useGeminiGoogleSearch ? 'gs' : 'reg'}`;
    if (!input.bypassCache) {
      return this.singleFlight.run(
        inFlightKey,
        (sharedSignal) =>
          this.executeFreshResearch(input, identity, startedAt, { signal: sharedSignal }),
        {
          signal: options?.signal,
          onCoalesced: () => {
            this.log.info(
              {
                event: 'medicine_research.lookup.coalesced',
                cacheKey: identity.cacheKey,
                keyType: identity.keyType,
              },
              'Coalescing concurrent identical medicine research request onto in-flight lookup',
            );
          },
        },
      );
    }

    return this.executeFreshResearch(input, identity, startedAt, options);
  }

  private async executeFreshResearch(
    input: MedicineResearchRequestInput,
    identity: CanonicalResearchIdentity,
    startedAt: number,
    options?: { signal?: AbortSignal },
  ): Promise<MedicineResearchResponse> {
    let retrieval: RegulatoryRetrievalResult | null = null;
    if (!this.useGeminiGoogleSearch) {
      retrieval = await this.retriever.retrieveAuthoritativeMonographs(input, {
        signal: options?.signal,
        identity,
      });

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
            cacheKey: identity.cacheKey,
            model: this.provider.getModel(),
            durationMs,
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
        cacheKey: identity.cacheKey,
        keyType: identity.keyType,
        dosageForm: identity.dosageForm,
        route: identity.route,
        model: this.provider.getModel(),
        promptVersion: MEDICINE_RESEARCH_PROMPT_VERSION,
        groundingMode: this.useGeminiGoogleSearch ? 'gemini_google_search' : 'openfda_dailymed',
        retrievedDocCount: retrieval?.documents.length ?? 0,
        hasSalts: identity.salts.length > 0,
        hasManufacturer: Boolean(identity.secondaryManufacturerName),
        cacheHit: false,
      },
      'Starting grounded Gemini medicine information research',
    );

    let providerResult: GeminiGenerateContentResult;
    try {
      providerResult = await this.provider.generateContent({
        contents: userPrompt,
        systemInstruction: MEDICINE_RESEARCH_SYSTEM_INSTRUCTION,
        ...(this.useGeminiGoogleSearch ? { tools: [{ googleSearch: {} }] } : {}),
        responseMimeType: 'application/json',
        responseJsonSchema: GEMINI_MEDICINE_RESEARCH_JSON_SCHEMA,
        temperature: MEDICINE_RESEARCH_TEMPERATURE,
        maxOutputTokens: MEDICINE_RESEARCH_MAX_OUTPUT_TOKENS,
        signal: options?.signal,
      });
    } catch (error: unknown) {
      if (error instanceof GeminiProviderError) {
        this.log.warn(
          {
            event: 'medicine_research.lookup.provider_failed',
            cacheKey: identity.cacheKey,
            code: error.code,
            category: error.category,
            statusCode: error.statusCode,
            providerStatus: error.providerStatus,
            attempts: error.attempts,
            fallbackUsed: error.fallbackUsed,
            durationMs: this.now() - startedAt,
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
        { category: 'UNKNOWN_ERROR', retryable: true, alreadyRetried: false },
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(stripJsonCodeFences(providerResult.text));
    } catch {
      throw new AppError(
        502,
        'AI_INVALID_RESPONSE',
        'Medicine information research returned malformed JSON. Please try again or enter details manually.',
        { category: 'RESPONSE_VALIDATION_ERROR', retryable: true, alreadyRetried: false },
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
            legacyIssueCount: legacyParsed.error.issues.length,
          },
          'Grounded medicine research failed strict Zod schema validation',
        );
        throw new AppError(
          502,
          'AI_SCHEMA_VALIDATION_FAILED',
          'Medicine information research response failed strict schema validation. Please try again or enter details manually.',
          { category: 'RESPONSE_VALIDATION_ERROR', retryable: true, alreadyRetried: false },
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

    const cacheDecision = evaluateCacheability(validated);
    let cachedAt: string | null = null;
    let expiresAt: string | null = null;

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
      try {
        await this.cacheStore.set(record);
      } catch (cacheError) {
        this.log.warn(
          {
            event: 'medicine_research.cache.write_failed',
            cacheKey: identity.cacheKey,
            message: cacheError instanceof Error ? cacheError.message : 'Unknown cache write error',
          },
          'Failed to persist medicine research cache entry (returning live result safely)',
        );
      }
    }

    const durationMs = Math.max(0, this.now() - startedAt);
    this.log.info(
      {
        event: 'medicine_research.lookup.succeeded',
        cacheKey: identity.cacheKey,
        cacheStored: Boolean(cachedAt),
        cacheStatus: cacheDecision.status,
        researchScope: validated.researchScope,
        model: providerResult.model,
        durationMs,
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
    return scoped.researchMedicine(input, { signal: dependencies.signal });
  }
  return medicineResearchService.researchMedicine(input, {
    signal: dependencies?.signal,
  });
}
