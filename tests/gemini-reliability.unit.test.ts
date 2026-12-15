import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseEnvironment } from '../src/config/env.js';
import { FileBackedMedicineResearchCacheStore } from '../src/modules/medicine-research/medicine-research-cache.service.js';
import { MedicineResearchService } from '../src/modules/medicine-research/medicine-research.service.js';
import type { RetrievedRegulatoryDocument } from '../src/modules/medicine-research/regulatory-retrieval.service.js';
import type { CompactGeminiPackagingResponse } from '../src/modules/ocr/ocr-ai-extraction.schemas.js';
import { OcrAiExtractionService } from '../src/modules/ocr/ocr-ai-extraction.service.js';
import {
  classifyAndSanitizeGeminiError,
  GeminiProviderError,
  parseRetryAfterHeader,
} from '../src/services/ai/gemini.errors.js';
import {
  GeminiProviderService,
  type GeminiProviderLogger,
} from '../src/services/ai/gemini.service.js';

const FAKE_API_KEY = 'FAKE_TEST_GEMINI_RELIABILITY_KEY_999';

function createSilentLogger(): {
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

function makeCompactResearchJson(overrides: Record<string, unknown> = {}): string {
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
    ...overrides,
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
    genericName: 'Amoxicillin Capsules',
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

const sampleRegulatoryDoc: RetrievedRegulatoryDocument = {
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

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Gemini Reliability Suite (Errors, Retries, Fallback, Concurrency, Caching)', () => {
  it('parses optional fallback model and retry/deadline environment settings safely', () => {
    const parsed = parseEnvironment({
      NODE_ENV: 'production',
      PORT: '3000',
      DATABASE_URL: 'postgresql://u:p@host/db',
      JWT_SECRET: 'a-very-long-production-jwt-secret-string-at-least-32-characters',
      GEMINI_OCR_ENABLED: 'true',
      GEMINI_API_KEY: FAKE_API_KEY,
      GEMINI_MODEL: 'gemini-3.5-flash-lite',
      GEMINI_FALLBACK_MODEL: 'gemini-2.5-flash',
      GEMINI_MAX_RETRIES: '3',
      GEMINI_RETRY_BASE_DELAY_MS: '400',
      GEMINI_REQUEST_DEADLINE_MS: '35000',
      GEMINI_CONCURRENCY_WAIT_MS: '2500',
    });

    expect(parsed.GEMINI_FALLBACK_MODEL).toBe('gemini-2.5-flash');
    expect(parsed.GEMINI_MAX_RETRIES).toBe(3);
    expect(parsed.GEMINI_RETRY_BASE_DELAY_MS).toBe(400);
    expect(parsed.GEMINI_REQUEST_DEADLINE_MS).toBe(35000);
    expect(parsed.GEMINI_CONCURRENCY_WAIT_MS).toBe(2500);
  });

  it('classifies all structured internal error categories accurately and parses Retry-After & RetryInfo', () => {
    expect(parseRetryAfterHeader('3')).toBe(3000);
    const futureIso = new Date(Date.UTC(2026, 11, 15, 13, 30, 5)).toUTCString();
    expect(parseRetryAfterHeader(futureIso, Date.UTC(2026, 11, 15, 13, 30, 0))).toBe(5000);

    // 429 transient rate limit via Retry-After header
    const rateLimited = classifyAndSanitizeGeminiError(
      Object.assign(new Error('Too Many Requests'), {
        status: 429,
        headers: { 'Retry-After': '2' },
      }),
    );
    expect(rateLimited.category).toBe('RATE_LIMITED');
    expect(rateLimited.code).toBe('AI_RATE_LIMITED');
    expect(rateLimited.retryable).toBe(true);
    expect(rateLimited.fallbackEligible).toBe(false);
    expect(rateLimited.retryAfterMs).toBe(2000);

    // 429 transient rate limit via Google RPC RetryInfo JSON body
    const rpcRateLimited = classifyAndSanitizeGeminiError(
      Object.assign(
        new Error(
          JSON.stringify({
            error: {
              code: 429,
              status: 'RESOURCE_EXHAUSTED',
              message: 'Rate limit exceeded per minute',
              details: [
                {
                  '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                  retryDelay: '1.5s',
                },
              ],
            },
          }),
        ),
        { status: 429 },
      ),
    );
    expect(rpcRateLimited.category).toBe('RATE_LIMITED');
    expect(rpcRateLimited.retryable).toBe(true);
    expect(rpcRateLimited.retryAfterMs).toBe(1500);

    // 429 daily/billing quota exhaustion -> QUOTA_EXHAUSTED, never retried, never falls back
    const quotaExhausted = classifyAndSanitizeGeminiError(
      Object.assign(
        new Error(
          JSON.stringify({
            error: {
              code: 429,
              status: 'RESOURCE_EXHAUSTED',
              message: 'You exceeded your current quota, please check your plan and billing details.',
              details: [
                {
                  '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
                  violations: [
                    { quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaValue: '0' },
                  ],
                },
                {
                  '@type': 'type.googleapis.com/google.rpc.RetryInfo',
                  retryDelay: '20s',
                },
              ],
            },
          }),
        ),
        { status: 429 },
      ),
    );
    expect(quotaExhausted.category).toBe('QUOTA_EXHAUSTED');
    expect(quotaExhausted.code).toBe('AI_QUOTA_EXCEEDED');
    expect(quotaExhausted.retryable).toBe(false);
    expect(quotaExhausted.fallbackEligible).toBe(false);

    // 401/403 -> AUTHENTICATION_ERROR
    const authErr = classifyAndSanitizeGeminiError(Object.assign(new Error('API_KEY_INVALID'), { status: 401 }));
    expect(authErr.category).toBe('AUTHENTICATION_ERROR');
    expect(authErr.retryable).toBe(false);
    expect(authErr.fallbackEligible).toBe(false);

    // 404 -> MODEL_UNAVAILABLE with invalidModelConfig=true, non-retryable, non-fallback
    const notFoundErr = classifyAndSanitizeGeminiError(Object.assign(new Error('Model not found'), { status: 404 }));
    expect(notFoundErr.category).toBe('MODEL_UNAVAILABLE');
    expect(notFoundErr.invalidModelConfig).toBe(true);
    expect(notFoundErr.retryable).toBe(false);
    expect(notFoundErr.fallbackEligible).toBe(false);

    // 400 -> INVALID_REQUEST
    const badReq = classifyAndSanitizeGeminiError(Object.assign(new Error('INVALID_ARGUMENT'), { status: 400 }));
    expect(badReq.category).toBe('INVALID_REQUEST');
    expect(badReq.retryable).toBe(false);
    expect(badReq.fallbackEligible).toBe(false);

    // 500 & 502 & 503 -> retryable + fallbackEligible
    for (const status of [500, 502, 503]) {
      const err = classifyAndSanitizeGeminiError(Object.assign(new Error('Server issue'), { status }));
      expect(err.category).toBe('MODEL_UNAVAILABLE');
      expect(err.retryable).toBe(true);
      expect(err.fallbackEligible).toBe(true);
    }

    // Network error -> NETWORK_ERROR, retryable, not model-fallback eligible
    const netErr = classifyAndSanitizeGeminiError(Object.assign(new TypeError('fetch failed'), { code: 'ECONNRESET' }));
    expect(netErr.category).toBe('NETWORK_ERROR');
    expect(netErr.retryable).toBe(true);
    expect(netErr.fallbackEligible).toBe(false);
  });

  it('retries transient 429 rate limits respecting Retry-After and retries 5xx with exponential backoff + jitter', async () => {
    const { logger, entries } = createSilentLogger();

    // Case 1: 429 transient rate limit with Retry-After recovers on 2nd attempt
    const rateLimitMock = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error('Too Many Requests'), {
          status: 429,
          headers: { 'retry-after': '0.02' }, // 20ms
        }),
      )
      .mockResolvedValueOnce({ text: '{"recovered":"rate_limit"}' });

    const service1 = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        maxRetries: 2,
        retryDelayMs: 5,
        requestDeadlineMs: 5000,
      },
      {
        clientFactory: () => ({ models: { generateContent: rateLimitMock } }),
        logger,
        random: () => 0.5,
      },
    );

    const res1 = await service1.generateContent({ contents: 'test-429' });
    expect(res1.text).toBe('{"recovered":"rate_limit"}');
    expect(res1.attempts).toBe(2);
    expect(rateLimitMock).toHaveBeenCalledTimes(2);
    const failLog = entries.find((e) => e.obj.event === 'gemini.request.failed');
    expect(failLog?.obj.retryDelayMs).toBeGreaterThanOrEqual(20);

    // Case 2: 500 -> 502 -> success (exponential backoff with jitter across 2 retries)
    const serverErrMock = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('Internal error'), { status: 500 }))
      .mockRejectedValueOnce(Object.assign(new Error('Bad Gateway'), { status: 502 }))
      .mockResolvedValueOnce({ text: '{"recovered":"5xx"}' });

    const service2 = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        maxRetries: 2,
        retryDelayMs: 10,
        requestDeadlineMs: 5000,
      },
      {
        clientFactory: () => ({ models: { generateContent: serverErrMock } }),
        logger,
        random: () => 1.0, // upper bound of jitter: 10ms, then 20ms
      },
    );

    const res2 = await service2.generateContent({ contents: 'test-5xx' });
    expect(res2.text).toBe('{"recovered":"5xx"}');
    expect(res2.attempts).toBe(3);
    expect(serverErrMock).toHaveBeenCalledTimes(3);
  });

  it('fails fast without sleeping when Retry-After exceeds overall request deadline', async () => {
    const { logger } = createSilentLogger();
    const rateLimitMock = vi.fn().mockRejectedValue(
      Object.assign(new Error('Too Many Requests'), {
        status: 429,
        headers: { 'Retry-After': '120' }, // 120s >> 200ms deadline
      }),
    );

    const service = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        maxRetries: 2,
        timeoutMs: 200,
        requestDeadlineMs: 200,
      },
      {
        clientFactory: () => ({ models: { generateContent: rateLimitMock } }),
        logger,
      },
    );

    const start = Date.now();
    await expect(service.generateContent({ contents: 'test' })).rejects.toMatchObject({
      code: 'AI_RATE_LIMITED',
      category: 'RATE_LIMITED',
      retryAfterMs: 120_000,
    });
    expect(Date.now() - start).toBeLessThan(150);
    expect(rateLimitMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to configured fallback model on transient 503/5xx availability failures while preserving structured output schema, and NEVER falls back on auth/quota/404/400', async () => {
    const { logger } = createSilentLogger();

    // 1. Primary 503 exhausted -> falls back to secondary model preserving schema/systemInstruction
    const generateMock = vi.fn(async ({ model }: { model: string }) => {
      if (model === 'gemini-3.5-flash-lite') {
        throw Object.assign(new Error('Service Unavailable'), { status: 503 });
      }
      return { text: '{"ok":true}' };
    });

    const service = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        model: 'gemini-3.5-flash-lite',
        fallbackModel: 'gemini-2.5-flash',
        maxRetries: 1,
        retryDelayMs: 0,
        requestDeadlineMs: 5000,
      },
      {
        clientFactory: () => ({ models: { generateContent: generateMock } }),
        logger,
      },
    );

    const schema = { type: 'object', properties: { ok: { type: 'boolean' } } };
    const result = await service.generateContent({
      contents: 'structured prompt',
      systemInstruction: 'Strict JSON only',
      responseMimeType: 'application/json',
      responseJsonSchema: schema,
      temperature: 0,
      maxOutputTokens: 1024,
    });

    expect(result.model).toBe('gemini-2.5-flash');
    expect(result.primaryModel).toBe('gemini-3.5-flash-lite');
    expect(result.fallbackUsed).toBe(true);
    expect(result.attempts).toBe(3); // 2 primary attempts + 1 fallback attempt
    expect(generateMock).toHaveBeenCalledTimes(3);
    expect(generateMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        model: 'gemini-2.5-flash',
        config: expect.objectContaining({
          systemInstruction: 'Strict JSON only',
          responseMimeType: 'application/json',
          responseJsonSchema: schema,
          temperature: 0,
          maxOutputTokens: 1024,
        }),
      }),
    );

    // 2. Permanent failures must NEVER fall back even when fallbackModel is configured
    const forbiddenFallbackErrors = [
      Object.assign(new Error('API_KEY_INVALID'), { status: 401 }),
      Object.assign(new Error('PERMISSION_DENIED'), { status: 403 }),
      Object.assign(new Error('You exceeded your current quota'), { status: 429 }),
      Object.assign(new Error('Model not found'), { status: 404 }),
      Object.assign(new Error('INVALID_ARGUMENT'), { status: 400 }),
    ];

    for (const err of forbiddenFallbackErrors) {
      const strictMock = vi.fn().mockRejectedValue(err);
      const strictService = new GeminiProviderService(
        {
          enabled: true,
          apiKey: FAKE_API_KEY,
          model: 'gemini-3.5-flash-lite',
          fallbackModel: 'gemini-2.5-flash',
          maxRetries: 2,
          retryDelayMs: 0,
        },
        {
          clientFactory: () => ({ models: { generateContent: strictMock } }),
          logger,
        },
      );

      await expect(strictService.generateContent({ contents: 'no fallback' })).rejects.toBeInstanceOf(
        GeminiProviderError,
      );
      expect(strictMock).toHaveBeenCalledTimes(1);
      expect(strictMock).toHaveBeenCalledWith(
        expect.objectContaining({ model: 'gemini-3.5-flash-lite' }),
      );
    }
  });

  it('queues concurrent requests briefly within concurrencyWaitMs and grants slot as soon as an active request finishes', async () => {
    const { logger } = createSilentLogger();
    const d1 = createDeferred<{ text: string }>();
    const d2 = createDeferred<{ text: string }>();
    const mockFn = vi
      .fn()
      .mockReturnValueOnce(d1.promise)
      .mockReturnValueOnce(d2.promise);

    const service = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        maxConcurrent: 1,
        concurrencyWaitMs: 500,
        timeoutMs: 2000,
        requestDeadlineMs: 2000,
        retryDelayMs: 0,
      },
      {
        clientFactory: () => ({ models: { generateContent: mockFn } }),
        logger,
      },
    );

    const p1 = service.generateContent({ contents: 'first' });
    const p2 = service.generateContent({ contents: 'second-queued' });

    expect(service.getActiveRequestCount()).toBe(1);
    expect(service.getQueuedRequestCount()).toBe(1);

    d1.resolve({ text: 'res-1' });
    const r1 = await p1;
    expect(r1.text).toBe('res-1');

    d2.resolve({ text: 'res-2' });
    const r2 = await p2;
    expect(r2.text).toBe('res-2');
    expect(service.getActiveRequestCount()).toBe(0);
    expect(service.getQueuedRequestCount()).toBe(0);
  });

  it('aborts backoff sleep immediately when client signal cancels and releases concurrency slot', async () => {
    const { logger } = createSilentLogger();
    const mockFn = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('Service Unavailable'), { status: 503 }));

    const service = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        maxRetries: 2,
        retryDelayMs: 5000, // Long backoff to prove abort wakes it immediately
        requestDeadlineMs: 10_000,
      },
      {
        clientFactory: () => ({ models: { generateContent: mockFn } }),
        logger,
      },
    );

    const abortController = new AbortController();
    const start = Date.now();
    const promise = service.generateContent({
      contents: 'abort during backoff',
      signal: abortController.signal,
    });

    setTimeout(() => abortController.abort(), 30);

    await expect(promise).rejects.toMatchObject({
      code: 'AI_TIMEOUT',
      category: 'REQUEST_TIMEOUT',
    });
    expect(Date.now() - start).toBeLessThan(500);
    expect(service.getActiveRequestCount()).toBe(0);
  });

  it('coalesces duplicate MedicineResearchService lookups with isolated per-caller abort handling and canonical formulation caching across brand names', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'medicina-reliability-cache-'));
    tempDirs.push(dir);
    const cacheFile = path.join(dir, 'research-cache.json');
    const cacheStore = new FileBackedMedicineResearchCacheStore({ filePath: cacheFile });

    const deferred = createDeferred<{ text: string }>();
    const generateMock = vi.fn().mockReturnValue(deferred.promise);
    const provider = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        model: 'gemini-3.5-flash-lite',
        fallbackModel: 'gemini-2.5-flash',
        retryDelayMs: 0,
      },
      {
        clientFactory: () => ({ models: { generateContent: generateMock } }),
        logger: createSilentLogger().logger,
      },
    );

    const service = new MedicineResearchService({
      provider,
      cacheStore,
      skipCatalogueLookup: true,
      retriever: {
        retrieveAuthoritativeMonographs: async () => ({
          queriesExecuted: ['amoxicillin'],
          documents: [sampleRegulatoryDoc],
          uncoveredSalts: [],
          retrievalNotes: [],
          matchScope: 'INGREDIENT_LEVEL',
        }),
      },
      logger: createSilentLogger().logger,
    });

    // Two concurrent lookups for DIFFERENT brand names with identical canonical formulation
    const caller1Abort = new AbortController();
    const caller2Abort = new AbortController();

    const req1 = service.researchMedicine(
      {
        brandName: 'BrandAlpha-500',
        dosageForm: 'TABLET',
        salts: [{ name: 'Amoxicillin', amount: 500, unit: 'MG' }],
      },
      { signal: caller1Abort.signal },
    );

    const req2 = service.researchMedicine(
      {
        brandName: 'BrandBeta-500',
        dosageForm: 'TABLET',
        salts: [{ name: 'Amoxycillin', amount: 0.5, unit: 'G' }],
      },
      { signal: caller2Abort.signal },
    );

    // Caller 1 disconnects while Caller 2 is still waiting -> upstream must NOT abort!
    caller1Abort.abort();
    await expect(req1).rejects.toMatchObject({ code: 'AI_TIMEOUT' });

    // Resolve shared upstream call -> Caller 2 succeeds with only 1 Gemini invocation
    deferred.resolve({ text: makeCompactResearchJson() });
    const res2 = await req2;
    expect(res2.research.fields.uses.value).toBe('Treatment of bacterial infections.');
    expect(generateMock).toHaveBeenCalledTimes(1);

    // Third lookup with a third brand name hits the persistent canonical cache (0 new Gemini calls)
    const res3 = await service.researchMedicine({
      brandName: 'BrandGamma-500',
      dosageForm: 'TABLET',
      salts: [{ name: 'Amoxicillin', amount: 500, unit: 'MG' }],
    });
    expect(res3.cache.hit).toBe(true);
    expect(res3.attempts).toBe(0);
    expect(generateMock).toHaveBeenCalledTimes(1);

    // Corrupting/bumping promptVersion in stored record invalidates stale cache entry
    const raw = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
    for (const k of Object.keys(raw.entries)) {
      raw.entries[k].promptVersion = '0.1.0-stale';
    }
    await fs.writeFile(cacheFile, JSON.stringify(raw), 'utf8');

    generateMock.mockResolvedValueOnce({ text: makeCompactResearchJson() });
    const refreshed = await service.researchMedicine({
      brandName: 'BrandGamma-500',
      dosageForm: 'TABLET',
      salts: [{ name: 'Amoxicillin', amount: 500, unit: 'MG' }],
    });
    expect(refreshed.cache.hit).toBe(false);
    expect(generateMock).toHaveBeenCalledTimes(2);
  });

  it('recovers MedicineResearchService via fallback model on 503 and preserves structured validation', async () => {
    const generateMock = vi.fn(async ({ model }: { model: string }) => {
      if (model === 'gemini-3.5-flash-lite') {
        throw Object.assign(new Error('Overloaded'), { status: 503 });
      }
      return { text: makeCompactResearchJson() };
    });

    const provider = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        model: 'gemini-3.5-flash-lite',
        fallbackModel: 'gemini-2.5-flash',
        maxRetries: 1,
        retryDelayMs: 0,
      },
      {
        clientFactory: () => ({ models: { generateContent: generateMock } }),
        logger: createSilentLogger().logger,
      },
    );

    const service = new MedicineResearchService({
      provider,
      cacheStore: null,
      skipCatalogueLookup: true,
      retriever: {
        retrieveAuthoritativeMonographs: async () => ({
          queriesExecuted: ['amoxicillin'],
          documents: [sampleRegulatoryDoc],
          uncoveredSalts: [],
          retrievalNotes: [],
        }),
      },
      logger: createSilentLogger().logger,
    });

    const result = await service.researchMedicine({
      brandName: 'TestBrand',
      dosageForm: 'TABLET',
      salts: [{ name: 'Amoxicillin', amount: 500, unit: 'MG' }],
    });

    expect(result.model).toBe('gemini-2.5-flash');
    expect(result.attempts).toBe(3);
    expect(result.research.fields.uses.value).toBe('Treatment of bacterial infections.');
  });

  it('caches valid packaging extractions strictly in memory, coalesces concurrent duplicates, and never caches malformed or failed extractions', async () => {
    const jpegA = await makeTinyJpeg({ r: 210, g: 220, b: 230 });
    const jpegB = await makeTinyJpeg({ r: 100, g: 120, b: 140 });

    const deferred = createDeferred<{ text: string }>();
    const generateMock = vi.fn().mockReturnValueOnce(deferred.promise);

    const provider = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        model: 'gemini-3.5-flash-lite',
        retryDelayMs: 0,
      },
      {
        clientFactory: () => ({ models: { generateContent: generateMock } }),
        logger: createSilentLogger().logger,
      },
    );

    const mockCompStore = {
      salt: { findMany: vi.fn(async () => [{ id: 's-1', name: 'Amoxicillin', active: true }]) },
      composition: { findMany: vi.fn(async () => []) },
    };

    const service = new OcrAiExtractionService({
      provider,
      compositionStore: mockCompStore,
      logger: createSilentLogger().logger,
    });

    const payloadA = {
      consentGranted: true,
      images: [{ base64: jpegA, mimeType: 'image/jpeg' as const }],
      localOcrText: 'Amoxil 500 mg',
    };

    // Duplicate concurrent submissions coalesce onto 1 Gemini call
    const p1 = service.extractMedicineAssisted(payloadA);
    const p2 = service.extractMedicineAssisted(payloadA);
    deferred.resolve({ text: makeCompactPackagingJson() });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(generateMock).toHaveBeenCalledTimes(1);
    expect(r1.extracted.medicineName.value).toBe('Amoxil-500');
    expect(r2.extracted.medicineName.value).toBe('Amoxil-500');
    expect(service.getCacheSize()).toBe(1);

    // Repeat identical submission hits in-memory cache (0 new Gemini calls) and preserves attempts >= 1
    const r3 = await service.extractMedicineAssisted(payloadA);
    expect(generateMock).toHaveBeenCalledTimes(1);
    expect(r3.attempts).toBeGreaterThanOrEqual(1);
    expect(r3.extracted.medicineName.value).toBe('Amoxil-500');
    // Read-only catalogue composition resolution still executes fresh on cache hit
    expect(mockCompStore.salt.findMany).toHaveBeenCalledTimes(3);

    // Malformed Gemini response for a different image fails with RESPONSE_VALIDATION_ERROR and is NOT cached
    generateMock.mockResolvedValueOnce({ text: '{broken-json' });
    await expect(
      service.extractMedicineAssisted({
        consentGranted: true,
        images: [{ base64: jpegB, mimeType: 'image/jpeg' }],
      }),
    ).rejects.toMatchObject({
      code: 'AI_INVALID_RESPONSE',
      statusCode: 502,
      details: expect.objectContaining({ category: 'RESPONSE_VALIDATION_ERROR', retryable: true }),
    });
    expect(service.getCacheSize()).toBe(1); // Only jpegA cached, not failed jpegB
  });
});
