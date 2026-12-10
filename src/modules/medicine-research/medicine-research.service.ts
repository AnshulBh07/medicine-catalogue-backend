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
  buildMedicineResearchUserPrompt,
  MEDICINE_RESEARCH_PROMPT_VERSION,
  MEDICINE_RESEARCH_SYSTEM_INSTRUCTION,
} from './medicine-research-prompt.js';
import {
  validateAndGroundMedicineResearch,
  type ValidatedMedicineResearchResult,
} from './medicine-research-validation.js';
import {
  compactGeminiMedicineResearchSchema,
  expandCompactResearchToRaw,
  GEMINI_MEDICINE_RESEARCH_JSON_SCHEMA,
  geminiRawMedicineResearchSchema,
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
  'Only medicine identity fields (brand name, composition, dosage form, manufacturer) were sent for authoritative regulatory monograph lookup (FDA OpenFDA / NIH DailyMed) and structured synthesis. No user, pharmacy, or commercial data was transmitted.';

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
    options?: { signal?: AbortSignal },
  ) => Promise<RegulatoryRetrievalResult>;
}

export interface MedicineResearchResponse {
  provider: 'gemini';
  model: string;
  promptVersion: string;
  durationMs: number;
  attempts: number;
  research: ValidatedMedicineResearchResult;
  privacyNotice: string;
}

export interface MedicineResearchDependencies {
  provider?: MedicineResearchAiProvider;
  retriever?: MedicineResearchRegulatoryRetriever;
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

export class MedicineResearchService {
  private readonly provider: MedicineResearchAiProvider;
  private readonly retriever: MedicineResearchRegulatoryRetriever;
  private readonly useGeminiGoogleSearch: boolean;
  private readonly log: GeminiProviderLogger;

  constructor(dependencies?: MedicineResearchDependencies) {
    this.provider = dependencies?.provider ?? geminiProviderService;
    this.retriever = dependencies?.retriever ?? regulatoryRetrievalService;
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
      );
    }

    if (!this.provider.isConfigured()) {
      throw new AppError(
        503,
        'AI_NOT_CONFIGURED',
        'Gemini AI provider is not configured.',
      );
    }

    const startedAt = Date.now();

    let retrieval: RegulatoryRetrievalResult | null = null;
    if (!this.useGeminiGoogleSearch) {
      retrieval = await this.retriever.retrieveAuthoritativeMonographs(input, {
        signal: options?.signal,
      });

      // Never fall back to ungrounded model memory when 0 authoritative external sources were retrieved
      if (retrieval.documents.length === 0) {
        const emptyValidated = validateAndGroundMedicineResearch(
          buildEmptyUnavailableRaw(retrieval.retrievalNotes),
          input,
          { webSearchQueries: retrieval.queriesExecuted, groundingChunks: [] },
        );
        const durationMs = Math.max(0, Date.now() - startedAt);
        this.log.info(
          {
            event: 'medicine_research.lookup.no_authoritative_sources',
            model: this.provider.getModel(),
            durationMs,
            queriesExecuted: retrieval.queriesExecuted.length,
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
          privacyNotice: MEDICINE_RESEARCH_PRIVACY_NOTICE,
        };
      }
    }

    const userPrompt = buildMedicineResearchUserPrompt(
      input,
      retrieval?.documents,
      retrieval?.retrievalNotes,
    );

    this.log.info(
      {
        event: 'medicine_research.lookup.started',
        model: this.provider.getModel(),
        promptVersion: MEDICINE_RESEARCH_PROMPT_VERSION,
        groundingMode: this.useGeminiGoogleSearch ? 'gemini_google_search' : 'openfda_dailymed',
        retrievedDocCount: retrieval?.documents.length ?? 0,
        hasSalts: Boolean(input.salts && input.salts.length > 0),
        hasManufacturer: Boolean(input.manufacturerName),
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
        maxAttempts: 1, // Never auto-retry to protect free-tier quota
        signal: options?.signal,
      });
    } catch (error: unknown) {
      if (error instanceof GeminiProviderError) {
        this.log.warn(
          {
            event: 'medicine_research.lookup.provider_failed',
            code: error.code,
            statusCode: error.statusCode,
            providerStatus: error.providerStatus,
            durationMs: Date.now() - startedAt,
          },
          'Grounded medicine research failed at Gemini provider',
        );
        throw new AppError(error.statusCode, error.code, error.message);
      }
      if (error instanceof AppError) {
        throw error;
      }
      throw new AppError(
        502,
        'AI_PROVIDER_ERROR',
        'Online medicine information research failed. Please enter medicine details manually.',
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(stripJsonCodeFences(providerResult.text));
    } catch {
      throw new AppError(
        502,
        'AI_INVALID_RESPONSE',
        'Medicine information research returned malformed JSON.',
      );
    }

    const fallbackTitles = retrieval?.documents.map((d) => d.title) ?? [];
    const fallbackUrls = retrieval?.documents.map((d) => d.url) ?? [];

    let rawResearch: GeminiRawMedicineResearch;
    const compactParsed = compactGeminiMedicineResearchSchema.safeParse(parsedJson);
    if (compactParsed.success) {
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
            compactIssueCount: compactParsed.error.issues.length,
            legacyIssueCount: legacyParsed.error.issues.length,
          },
          'Grounded medicine research failed strict Zod schema validation',
        );
        throw new AppError(
          502,
          'AI_SCHEMA_VALIDATION_FAILED',
          'Medicine information research response failed strict schema validation.',
        );
      }
      rawResearch = legacyParsed.data;
    }

    // Enforce COMPOSITION_ONLY_MATCH if adjunct/probiotic salts were not covered by the regulatory monograph
    if (
      retrieval &&
      retrieval.uncoveredSalts.length > 0 &&
      rawResearch.identityVerification.formulationMatchStatus === 'EXACT_MATCH'
    ) {
      rawResearch = {
        ...rawResearch,
        identityVerification: {
          ...rawResearch.identityVerification,
          formulationMatchStatus: 'COMPOSITION_ONLY_MATCH',
          verificationNote: [
            rawResearch.identityVerification.verificationNote,
            `Note: Official regulatory monograph covers core active ingredients only and does not include ${retrieval.uncoveredSalts.join(', ')}.`,
          ]
            .filter(Boolean)
            .join(' '),
        },
      };
    }

    const groundingMetadata = this.useGeminiGoogleSearch
      ? providerResult.groundingMetadata
      : buildGroundingMetadataFromRegulatoryDocs(retrieval!);

    const validated = validateAndGroundMedicineResearch(
      rawResearch,
      input,
      groundingMetadata,
    );

    const durationMs = Math.max(0, Date.now() - startedAt);
    this.log.info(
      {
        event: 'medicine_research.lookup.succeeded',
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
