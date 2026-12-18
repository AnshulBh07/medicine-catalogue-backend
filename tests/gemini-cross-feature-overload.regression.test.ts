import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { MedicineResearchService } from '../src/modules/medicine-research/medicine-research.service.js';
import type { RetrievedRegulatoryDocument } from '../src/modules/medicine-research/regulatory-retrieval.service.js';
import type { CompactGeminiPackagingResponse } from '../src/modules/ocr/ocr-ai-extraction.schemas.js';
import { OcrAiExtractionService } from '../src/modules/ocr/ocr-ai-extraction.service.js';
import { classifyAndSanitizeGeminiError } from '../src/services/ai/gemini.errors.js';
import {
  GeminiProviderService,
  type GeminiProviderLogger,
} from '../src/services/ai/gemini.service.js';

const FAKE_API_KEY = 'FAKE_CROSS_FEATURE_AUDIT_KEY_DO_NOT_LOG_12345';

function createCapturingLogger(): {
  logger: GeminiProviderLogger;
  entries: Array<{ level: string; obj: Record<string, unknown>; msg?: string }>;
} {
  const entries: Array<{ level: string; obj: Record<string, unknown>; msg?: string }> = [];
  return {
    entries,
    logger: {
      info: (obj, msg) => entries.push({ level: 'info', obj, msg }),
      warn: (obj, msg) => entries.push({ level: 'warn', obj, msg }),
      error: (obj, msg) => entries.push({ level: 'error', obj, msg }),
      debug: (obj, msg) => entries.push({ level: 'debug', obj, msg }),
    },
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function makeTinyJpeg(color = { r: 220, g: 230, b: 240 }): Promise<string> {
  const buf = await sharp({
    create: { width: 80, height: 60, channels: 3, background: color },
  })
    .jpeg({ quality: 80 })
    .toBuffer();
  return buf.toString('base64');
}

function makeCompactResearchJson(): string {
  return JSON.stringify({
    matchedProductSummary: 'Amoxicillin 500 mg Oral Tablet',
    formulationMatchStatus: 'COMPOSITION_ONLY_MATCH',
    verificationNote: 'Matched official FDA label.',
    sourceCategory: 'REGULATORY',
    shortDescription: 'Beta-lactam penicillin antibiotic.',
    uses: 'Treatment of bacterial infections.',
    recommendedAgeGroup: 'Adults',
    routeOfAdministration: 'Oral',
    dosageInformation: 'As directed by a physician.',
    precautions: 'Use caution in renal impairment.',
    warnings: 'Risk of serious hypersensitivity reactions.',
    contraindications: 'History of severe penicillin allergy.',
    commonAdverseEffects: 'Diarrhea, nausea, rash.',
    dosAndDonts: 'Complete full course.',
    storageInstructions: 'Store below 25C.',
    prescriptionStatus: 'RX_REQUIRED',
    supportingSourceUrls: ['https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=1'],
    fieldFlags: [],
    sourceDisagreements: [],
    overallDisclaimer: 'Reference information only.',
  });
}

function makeCompactPackagingJson(
  overrides: Partial<CompactGeminiPackagingResponse> = {},
): string {
  const payload: CompactGeminiPackagingResponse = {
    documentType: 'MEDICINE_PACKAGING',
    documentConfidence: 'HIGH',
    documentReason: 'Medicine packaging photographed.',
    documentIndicators: ['500 mg', 'Tablets'],
    medicineName: 'Amoxil-500',
    genericName: 'Amoxicillin Tablets',
    compositionText: 'Amoxicillin Trihydrate IP eq. to Amoxicillin 500 mg',
    strengthDisplayText: '500 mg',
    dosageForm: 'TABLET',
    dosageFormRawText: 'Tablets',
    containerType: 'STRIP',
    containerTypeRawText: 'Strip of 10',
    routeOfAdministration: 'Oral',
    concentrationBasisRawText: null,
    concentrationPerAmount: null,
    concentrationPerUnit: null,
    packQuantity: 10,
    packUnit: 'TABLET',
    packUnitRawText: 'Tablets',
    batchNumber: 'AMX2601',
    manufacturingDateRaw: '01/2026',
    manufacturingDateNormalized: '2026-01',
    expiryDateRaw: '12/2028',
    expiryDateNormalized: '2028-12',
    mrpAmount: 85,
    mrpCurrency: 'INR',
    mrpCurrencySymbol: '₹',
    mrpPriceBasis: 'PER_PACK',
    mrpPriceBasisText: 'incl. of all taxes',
    manufacturer: 'Demo Pharma Ltd',
    marketer: null,
    storageInstructions: 'Store below 25C.',
    scheduleWarning: 'Schedule H',
    prescriptionRequired: true,
    mfgLicenseNumber: null,
    dosageDirectionsPrinted: null,
    safetyCautionsPrinted: null,
    ingredients: [
      {
        rawText: 'Amoxicillin 500 mg',
        name: 'Amoxicillin',
        strengthText: '500 mg',
        amount: 500,
        unit: 'mg',
        perAmount: null,
        perUnit: null,
        isEquivalentExpression: false,
        sourceImageIndex: 0,
      },
    ],
    fieldMeta: [],
    ambiguities: [],
    conflicts: [],
    ...overrides,
  };
  return JSON.stringify(payload);
}

const sampleDoc: RetrievedRegulatoryDocument = {
  id: 'reg-1',
  title: 'FDA / DailyMed Prescribing Label: Amoxicillin',
  url: 'https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=1',
  publisher: 'dailymed.nlm.nih.gov',
  publishedDate: '2026-01-01',
  matchedBrandNames: ['Amoxil'],
  matchedGenericNames: ['AMOXICILLIN'],
  matchedSubstances: ['AMOXICILLIN'],
  dosageForms: ['TABLET'],
  routes: ['ORAL'],
  productType: 'HUMAN PRESCRIPTION DRUG',
  sourceTier: 'OFFICIAL_PRODUCT_LABEL',
  isProductSpecificMatch: false,
  sections: {
    indicationsAndUsage: 'Bacterial infections.',
    dosageAndAdministration: '500 mg every 8 hours.',
    warnings: 'Hypersensitivity reactions.',
    precautions: 'Renal impairment.',
    contraindications: 'Penicillin allergy.',
    adverseReactions: 'Diarrhea, nausea.',
    storageAndHandling: 'Store below 25C.',
    patientInformation: 'Complete full course.',
  },
};

function makeRetriever() {
  return {
    retrieveAuthoritativeMonographs: vi.fn(async () => ({
      queriesExecuted: ['amoxicillin'],
      documents: [sampleDoc],
      uncoveredSalts: [],
      retrievalNotes: [],
      matchScope: 'INGREDIENT_LEVEL' as const,
    })),
  };
}

function makeCompStore() {
  return {
    salt: { findMany: vi.fn(async () => [{ id: 's-1', name: 'Amoxicillin', active: true }]) },
    composition: { findMany: vi.fn(async () => []) },
  };
}

function isResearchPrompt(contents: unknown): boolean {
  return typeof contents === 'string';
}

describe('Cross-Feature Shared Gemini Provider Overload & Reliability Regression Suite', () => {
  it('1 & 2. executes Research alone and OCR alone with 1 Gemini call each, structured feature telemetry, and zero secret leaks', async () => {
    const { logger, entries } = createCapturingLogger();
    const generateMock = vi.fn(async ({ contents }: { contents: unknown }) => ({
      text: isResearchPrompt(contents) ? makeCompactResearchJson() : makeCompactPackagingJson(),
    }));

    const sharedProvider = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        model: 'gemini-3.5-flash-lite',
        maxConcurrent: 2,
        maxRetries: 2,
        retryDelayMs: 5,
      },
      {
        clientFactory: () => ({ models: { generateContent: generateMock } }),
        logger,
      },
    );

    const researchService = new MedicineResearchService({
      provider: sharedProvider,
      retriever: makeRetriever(),
      cacheStore: null,
      skipCatalogueLookup: true,
      logger,
    });
    const ocrService = new OcrAiExtractionService({
      provider: sharedProvider,
      compositionStore: makeCompStore(),
      logger,
      cacheTtlMs: 0,
    });

    // 1. Research alone
    const researchRes = await researchService.researchMedicine(
      {
        brandName: 'Amoxil-500',
        dosageForm: 'TABLET',
        salts: [{ name: 'Amoxicillin', amount: 500, unit: 'MG' }],
      },
      { correlationId: 'corr-research-alone-1' },
    );
    expect(researchRes.attempts).toBe(1);
    expect(researchRes.model).toBe('gemini-3.5-flash-lite');
    expect(generateMock).toHaveBeenCalledTimes(1);

    // 2. OCR alone
    const jpeg = await makeTinyJpeg();
    const ocrRes = await ocrService.extractMedicineAssisted(
      {
        consentGranted: true,
        images: [{ base64: jpeg, mimeType: 'image/jpeg' }],
        localOcrText: 'Amoxil 500 mg',
      },
      { correlationId: 'corr-ocr-alone-1' },
    );
    expect(ocrRes.attempts).toBe(1);
    expect(ocrRes.model).toBe('gemini-3.5-flash-lite');
    expect(generateMock).toHaveBeenCalledTimes(2);

    const metrics = sharedProvider.getMetrics();
    expect(metrics.totals.requests).toBe(2);
    expect(metrics.totals.attempts).toBe(2);
    expect(metrics.totals.successes).toBe(2);
    expect(metrics.totals.httpStatusCounts['200']).toBe(2);
    expect(metrics.byFeature.RESEARCH.successes).toBe(1);
    expect(metrics.byFeature.OCR.successes).toBe(1);
    expect(metrics.activeRequests).toBe(0);
    expect(metrics.queuedRequests).toBe(0);

    const researchStartLog = entries.find(
      (e) =>
        e.obj.event === 'gemini.attempt.started' && e.obj.correlationId === 'corr-research-alone-1',
    );
    const ocrStartLog = entries.find(
      (e) => e.obj.event === 'gemini.attempt.started' && e.obj.correlationId === 'corr-ocr-alone-1',
    );
    expect(researchStartLog?.obj.feature).toBe('RESEARCH');
    expect(ocrStartLog?.obj.feature).toBe('OCR');
    expect(JSON.stringify(entries)).not.toContain(FAKE_API_KEY);
  });

  it('3. runs Research and OCR concurrently on the shared provider with exact call counts and independent single-flight deduplication', async () => {
    const { logger } = createCapturingLogger();
    const researchDeferred = createDeferred<{ text: string }>();
    const ocrDeferred = createDeferred<{ text: string }>();

    const generateMock = vi.fn(({ contents }: { contents: unknown }) =>
      isResearchPrompt(contents) ? researchDeferred.promise : ocrDeferred.promise,
    );

    const sharedProvider = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        model: 'gemini-3.5-flash-lite',
        maxConcurrent: 2,
        concurrencyWaitMs: 500,
        retryDelayMs: 5,
      },
      {
        clientFactory: () => ({ models: { generateContent: generateMock } }),
        logger,
      },
    );

    const researchService = new MedicineResearchService({
      provider: sharedProvider,
      retriever: makeRetriever(),
      cacheStore: null,
      skipCatalogueLookup: true,
      logger,
    });
    const ocrService = new OcrAiExtractionService({
      provider: sharedProvider,
      compositionStore: makeCompStore(),
      logger,
      cacheTtlMs: 0,
    });

    const jpeg = await makeTinyJpeg({ r: 150, g: 160, b: 170 });

    // Launch 2 duplicate Research (bypassCache=true to verify bypassCache single-flight too!) + 2 duplicate OCR concurrently
    const r1 = researchService.researchMedicine(
      {
        brandName: 'Amoxil-500',
        dosageForm: 'TABLET',
        salts: [{ name: 'Amoxicillin', amount: 500, unit: 'MG' }],
        bypassCache: true,
      },
      { correlationId: 'corr-conc-res-1' },
    );
    const r2 = researchService.researchMedicine(
      {
        brandName: 'Amoxil-500',
        dosageForm: 'TABLET',
        salts: [{ name: 'Amoxicillin', amount: 500, unit: 'MG' }],
        bypassCache: true,
      },
      { correlationId: 'corr-conc-res-2' },
    );
    const o1 = ocrService.extractMedicineAssisted(
      { consentGranted: true, images: [{ base64: jpeg, mimeType: 'image/jpeg' }] },
      { correlationId: 'corr-conc-ocr-1' },
    );
    const o2 = ocrService.extractMedicineAssisted(
      { consentGranted: true, images: [{ base64: jpeg, mimeType: 'image/jpeg' }] },
      { correlationId: 'corr-conc-ocr-2' },
    );

    // Wait briefly for both async pre-steps (retrieval + sharp preprocess) to enter Gemini provider
    await vi.waitFor(() => {
      expect(generateMock).toHaveBeenCalledTimes(2);
    });
    expect(sharedProvider.getActiveRequestCount()).toBe(2);

    researchDeferred.resolve({ text: makeCompactResearchJson() });
    ocrDeferred.resolve({ text: makeCompactPackagingJson() });

    const [res1, res2, ocr1, ocr2] = await Promise.all([r1, r2, o1, o2]);
    expect(res1.research.fields.uses.value).toBe('Treatment of bacterial infections.');
    expect(res2.research.fields.uses.value).toBe('Treatment of bacterial infections.');
    expect(ocr1.extracted.medicineName.value).toBe('Amoxil-500');
    expect(ocr2.extracted.medicineName.value).toBe('Amoxil-500');

    // Only 2 actual Gemini calls despite 4 concurrent requests (1 Research + 1 OCR)
    expect(generateMock).toHaveBeenCalledTimes(2);
    expect(sharedProvider.getActiveRequestCount()).toBe(0);
    expect(sharedProvider.getQueuedRequestCount()).toBe(0);
  });

  it('4 & 5. releases concurrency slot during retry backoff so OCR succeeds while Research gets 503 (and vice versa)', async () => {
    const { logger } = createCapturingLogger();
    const jpeg = await makeTinyJpeg({ r: 100, g: 200, b: 150 });

    // Scenario 4: maxConcurrent=1, Research gets 503 with long retryDelay (200ms) while OCR runs ->
    // Because Research releases its slot during retry backoff, OCR executes immediately instead of hitting QUEUE_TIMEOUT!
    let researchCalls = 0;
    let ocrCalls = 0;
    const mock4 = vi.fn(async ({ contents }: { contents: unknown }) => {
      if (isResearchPrompt(contents)) {
        researchCalls += 1;
        throw Object.assign(new Error('Service Unavailable'), { status: 503 });
      }
      ocrCalls += 1;
      return { text: makeCompactPackagingJson() };
    });

    const provider4 = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        maxConcurrent: 1,
        concurrencyWaitMs: 60, // Shorter than Research's 150ms backoff!
        maxRetries: 1,
        retryDelayMs: 150,
        requestDeadlineMs: 5_000,
      },
      {
        clientFactory: () => ({ models: { generateContent: mock4 } }),
        logger,
        random: () => 1.0,
      },
    );

    const research4 = new MedicineResearchService({
      provider: provider4,
      retriever: makeRetriever(),
      cacheStore: null,
      skipCatalogueLookup: true,
      logger,
    });
    const ocr4 = new OcrAiExtractionService({
      provider: provider4,
      compositionStore: makeCompStore(),
      logger,
      cacheTtlMs: 0,
    });

    const researchPromise4 = research4.researchMedicine(
      {
        brandName: 'Amoxil-500',
        dosageForm: 'TABLET',
        salts: [{ name: 'Amoxicillin', amount: 500, unit: 'MG' }],
      },
      { correlationId: 'corr-s4-res' },
    );

    await vi.waitFor(() => expect(researchCalls).toBe(1));
    // Research is now sleeping on retry backoff -> slot must be free for OCR!
    const ocrResult4 = await ocr4.extractMedicineAssisted(
      { consentGranted: true, images: [{ base64: jpeg, mimeType: 'image/jpeg' }] },
      { correlationId: 'corr-s4-ocr' },
    );
    expect(ocrResult4.extracted.medicineName.value).toBe('Amoxil-500');
    expect(ocrCalls).toBe(1);

    await expect(researchPromise4).rejects.toMatchObject({
      statusCode: 503,
      code: 'AI_MODEL_UNAVAILABLE',
    });
    expect(researchCalls).toBe(2); // 1 initial + 1 retry
    expect(provider4.getActiveRequestCount()).toBe(0);

    // Scenario 5: OCR receives 503 while Research succeeds on the same shared provider
    let researchCalls5 = 0;
    let ocrCalls5 = 0;
    const mock5 = vi.fn(async ({ contents }: { contents: unknown }) => {
      if (isResearchPrompt(contents)) {
        researchCalls5 += 1;
        return { text: makeCompactResearchJson() };
      }
      ocrCalls5 += 1;
      throw Object.assign(new Error('Service Unavailable'), { status: 503 });
    });

    const provider5 = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        maxConcurrent: 1,
        concurrencyWaitMs: 60,
        maxRetries: 1,
        retryDelayMs: 150,
        requestDeadlineMs: 5_000,
      },
      {
        clientFactory: () => ({ models: { generateContent: mock5 } }),
        logger,
        random: () => 1.0,
      },
    );

    const research5 = new MedicineResearchService({
      provider: provider5,
      retriever: makeRetriever(),
      cacheStore: null,
      skipCatalogueLookup: true,
      logger,
    });
    const ocr5 = new OcrAiExtractionService({
      provider: provider5,
      compositionStore: makeCompStore(),
      logger,
      cacheTtlMs: 0,
    });

    const ocrPromise5 = ocr5.extractMedicineAssisted(
      { consentGranted: true, images: [{ base64: jpeg, mimeType: 'image/jpeg' }] },
      { correlationId: 'corr-s5-ocr' },
    );
    await vi.waitFor(() => expect(ocrCalls5).toBe(1));

    const researchResult5 = await research5.researchMedicine(
      {
        brandName: 'Amoxil-500',
        dosageForm: 'TABLET',
        salts: [{ name: 'Amoxicillin', amount: 500, unit: 'MG' }],
      },
      { correlationId: 'corr-s5-res' },
    );
    expect(researchResult5.research.fields.uses.value).toBe('Treatment of bacterial infections.');
    expect(researchCalls5).toBe(1);

    await expect(ocrPromise5).rejects.toMatchObject({
      statusCode: 503,
      code: 'AI_MODEL_UNAVAILABLE',
    });
    expect(ocrCalls5).toBe(2);
    expect(provider5.getActiveRequestCount()).toBe(0);
    expect(provider5.getQueuedRequestCount()).toBe(0);
  });

  it('6 & 7. handles both pipelines receiving repeated 503 overload with desynchronized Retry-After jitter, optional fallback, and accurate 429 RPM vs quota classification', async () => {
    const { logger, entries } = createCapturingLogger();
    const jpeg = await makeTinyJpeg({ r: 180, g: 180, b: 180 });

    // Alternate random values so Research and OCR get distinct positive jitter on identical Retry-After headers
    const randomValues = [0.1, 0.9, 0.2, 0.8];
    let randIdx = 0;
    const mock503 = vi.fn(async () => {
      throw Object.assign(new Error('Service Unavailable'), {
        status: 503,
        headers: { 'Retry-After': '0.02' }, // 20ms
      });
    });

    const provider = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        model: 'gemini-3.5-flash-lite',
        maxConcurrent: 2,
        maxRetries: 2,
        retryDelayMs: 5,
        requestDeadlineMs: 5_000,
      },
      {
        clientFactory: () => ({ models: { generateContent: mock503 } }),
        logger,
        random: () => randomValues[randIdx++ % randomValues.length] ?? 0.5,
      },
    );

    const researchService = new MedicineResearchService({
      provider,
      retriever: makeRetriever(),
      cacheStore: null,
      skipCatalogueLookup: true,
      logger,
    });
    const ocrService = new OcrAiExtractionService({
      provider,
      compositionStore: makeCompStore(),
      logger,
      cacheTtlMs: 0,
    });

    const [resOutcome, ocrOutcome] = await Promise.allSettled([
      researchService.researchMedicine(
        {
          brandName: 'Both503',
          dosageForm: 'TABLET',
          salts: [{ name: 'Amoxicillin', amount: 500, unit: 'MG' }],
        },
        { correlationId: 'corr-both-503-res' },
      ),
      ocrService.extractMedicineAssisted(
        { consentGranted: true, images: [{ base64: jpeg, mimeType: 'image/jpeg' }] },
        { correlationId: 'corr-both-503-ocr' },
      ),
    ]);

    expect(resOutcome.status).toBe('rejected');
    expect(ocrOutcome.status).toBe('rejected');
    if (resOutcome.status === 'rejected') {
      expect(resOutcome.reason).toMatchObject({ statusCode: 503, code: 'AI_MODEL_UNAVAILABLE' });
    }
    if (ocrOutcome.status === 'rejected') {
      expect(ocrOutcome.reason).toMatchObject({ statusCode: 503, code: 'AI_MODEL_UNAVAILABLE' });
    }

    // 3 attempts each (1 initial + 2 retries) = 6 total Gemini calls, strictly bounded
    expect(mock503).toHaveBeenCalledTimes(6);

    const resFirstFail = entries.find(
      (e) =>
        e.obj.event === 'gemini.request.failed' &&
        e.obj.correlationId === 'corr-both-503-res' &&
        e.obj.attempt === 1,
    );
    const ocrFirstFail = entries.find(
      (e) =>
        e.obj.event === 'gemini.request.failed' &&
        e.obj.correlationId === 'corr-both-503-ocr' &&
        e.obj.attempt === 1,
    );
    expect(Number(resFirstFail?.obj.retryDelayMs)).toBeGreaterThanOrEqual(20);
    expect(Number(ocrFirstFail?.obj.retryDelayMs)).toBeGreaterThanOrEqual(20);
    // Desynchronized jitter prevents identical Retry-After wakeups
    expect(resFirstFail?.obj.retryDelayMs).not.toBe(ocrFirstFail?.obj.retryDelayMs);

    const metrics = provider.getMetrics();
    expect(metrics.byFeature.RESEARCH.attempts).toBe(3);
    expect(metrics.byFeature.RESEARCH.retries).toBe(2);
    expect(metrics.byFeature.RESEARCH.failures).toBe(1);
    expect(metrics.byFeature.RESEARCH.httpStatusCounts['503']).toBe(3);
    expect(metrics.byFeature.OCR.attempts).toBe(3);
    expect(metrics.byFeature.OCR.retries).toBe(2);
    expect(metrics.byFeature.OCR.failures).toBe(1);
    expect(metrics.byFeature.OCR.httpStatusCounts['503']).toBe(3);
    expect(metrics.activeRequests).toBe(0);
    expect(metrics.queuedRequests).toBe(0);

    // Verify Google's real 429 RPM error (contains generic "exceeded your current quota" boilerplate + PerMinute violation)
    // is classified as retryable RATE_LIMITED, NOT permanent QUOTA_EXHAUSTED.
    const realGoogleRpm429 = classifyAndSanitizeGeminiError(
      Object.assign(
        new Error(
          JSON.stringify({
            error: {
              code: 429,
              status: 'RESOURCE_EXHAUSTED',
              message:
                'You exceeded your current quota, please check your plan and billing details. Please retry in 8s.',
              details: [
                {
                  '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
                  violations: [
                    {
                      quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier',
                      quotaValue: '15',
                    },
                  ],
                },
                {
                  '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                  retryDelay: '8s',
                },
              ],
            },
          }),
        ),
        { status: 429 },
      ),
    );
    expect(realGoogleRpm429.category).toBe('RATE_LIMITED');
    expect(realGoogleRpm429.code).toBe('AI_RATE_LIMITED');
    expect(realGoogleRpm429.retryable).toBe(true);
    expect(realGoogleRpm429.retryAfterMs).toBe(8000);
  });

  it('8. recovers cleanly across Research and OCR after shared queue saturation', async () => {
    const { logger } = createCapturingLogger();
    const d1 = createDeferred<{ text: string }>();
    const d2 = createDeferred<{ text: string }>();
    const jpegA = await makeTinyJpeg({ r: 10, g: 20, b: 30 });
    const jpegB = await makeTinyJpeg({ r: 40, g: 50, b: 60 });

    let callIdx = 0;
    const mockFn = vi.fn(({ contents }: { contents: unknown }) => {
      callIdx += 1;
      if (callIdx === 1) return d1.promise;
      if (callIdx === 2) return d2.promise;
      return Promise.resolve({
        text: isResearchPrompt(contents) ? makeCompactResearchJson() : makeCompactPackagingJson(),
      });
    });

    const provider = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        maxConcurrent: 2,
        concurrencyWaitMs: 30,
        maxRetries: 0,
        requestDeadlineMs: 5_000,
      },
      {
        clientFactory: () => ({ models: { generateContent: mockFn } }),
        logger,
      },
    );

    const researchService = new MedicineResearchService({
      provider,
      retriever: makeRetriever(),
      cacheStore: null,
      skipCatalogueLookup: true,
      logger,
    });
    const ocrService = new OcrAiExtractionService({
      provider,
      compositionStore: makeCompStore(),
      logger,
      cacheTtlMs: 0,
    });

    // Occupy both shared slots (1 Research + 1 OCR)
    const activeRes = researchService.researchMedicine({
      brandName: 'ActiveRes',
      dosageForm: 'TABLET',
      salts: [{ name: 'Amoxicillin', amount: 500, unit: 'MG' }],
    });
    const activeOcr = ocrService.extractMedicineAssisted({
      consentGranted: true,
      images: [{ base64: jpegA, mimeType: 'image/jpeg' }],
    });

    await vi.waitFor(() => expect(provider.getActiveRequestCount()).toBe(2));

    // 3rd request (OCR) saturates queue and times out after 30ms without calling Gemini
    await expect(
      ocrService.extractMedicineAssisted({
        consentGranted: true,
        images: [{ base64: jpegB, mimeType: 'image/jpeg' }],
      }),
    ).rejects.toMatchObject({
      statusCode: 429,
      code: 'AI_RATE_LIMITED',
      details: expect.objectContaining({ terminationReason: 'QUEUE_TIMEOUT' }),
    });
    expect(mockFn).toHaveBeenCalledTimes(2);
    expect(provider.getMetrics().byFeature.OCR.queueRejections).toBe(1);

    // Drain active slots
    d1.resolve({ text: makeCompactResearchJson() });
    d2.resolve({ text: makeCompactPackagingJson() });
    await Promise.all([activeRes, activeOcr]);
    expect(provider.getActiveRequestCount()).toBe(0);
    expect(provider.getQueuedRequestCount()).toBe(0);

    // Recovery: both Research and OCR succeed immediately
    const [recRes, recOcr] = await Promise.all([
      researchService.researchMedicine({
        brandName: 'RecoveredRes',
        dosageForm: 'TABLET',
        salts: [{ name: 'Amoxicillin', amount: 500, unit: 'MG' }],
      }),
      ocrService.extractMedicineAssisted({
        consentGranted: true,
        images: [{ base64: jpegB, mimeType: 'image/jpeg' }],
      }),
    ]);
    expect(recRes.research.fields.uses.value).toBe('Treatment of bacterial infections.');
    expect(recOcr.extracted.medicineName.value).toBe('Amoxil-500');
    expect(provider.getActiveRequestCount()).toBe(0);
    expect(provider.getQueuedRequestCount()).toBe(0);
  });

  it('9 & 10. cancels cleanly during retry backoff or pre-aborted signals with zero extra SDK calls and full resource cleanup', async () => {
    const { logger } = createCapturingLogger();
    const mock503 = vi.fn().mockRejectedValue(
      Object.assign(new Error('Service Unavailable'), { status: 503 }),
    );

    const provider = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        maxConcurrent: 1,
        maxRetries: 2,
        retryDelayMs: 5_000,
        requestDeadlineMs: 20_000,
      },
      {
        clientFactory: () => ({ models: { generateContent: mock503 } }),
        logger,
      },
    );

    // Pre-aborted signal must NEVER invoke SDK or touch activeRequests
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      provider.generateContent({
        feature: 'OCR',
        contents: 'never-sent',
        signal: preAborted.signal,
        correlationId: 'corr-pre-aborted',
      }),
    ).rejects.toMatchObject({
      code: 'AI_TIMEOUT',
      terminationReason: 'CLIENT_CANCELLED',
    });
    expect(mock503).not.toHaveBeenCalled();
    expect(provider.getActiveRequestCount()).toBe(0);

    // Cancel during retry backoff sleep -> wakes immediately, zero 2nd attempt, releases slot
    const retryAbort = new AbortController();
    const started = Date.now();
    const pending = provider.generateContent({
      feature: 'RESEARCH',
      contents: 'cancel-during-retry',
      signal: retryAbort.signal,
      correlationId: 'corr-cancel-retry',
    });

    await vi.waitFor(() => expect(mock503).toHaveBeenCalledTimes(1));
    // Slot must be released once attempt 1 fails and enters backoff sleep
    await vi.waitFor(() => expect(provider.getActiveRequestCount()).toBe(0));

    retryAbort.abort();
    await expect(pending).rejects.toMatchObject({
      code: 'AI_TIMEOUT',
      terminationReason: 'CLIENT_CANCELLED',
    });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(mock503).toHaveBeenCalledTimes(1);
    expect(provider.getActiveRequestCount()).toBe(0);
    expect(provider.getQueuedRequestCount()).toBe(0);

    const metrics = provider.getMetrics();
    expect(metrics.byFeature.OCR.cancellations).toBe(1);
    expect(metrics.byFeature.RESEARCH.cancellations).toBe(1);
  });
});
