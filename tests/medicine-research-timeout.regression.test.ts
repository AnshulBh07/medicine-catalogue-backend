import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MEDICINE_RESEARCH_ATTEMPT_TIMEOUT_MS,
  MedicineResearchService,
} from '../src/modules/medicine-research/medicine-research.service.js';
import type { RetrievedRegulatoryDocument } from '../src/modules/medicine-research/regulatory-retrieval.service.js';
import { GeminiProviderError } from '../src/services/ai/gemini.errors.js';
import {
  GeminiProviderService,
  type GeminiProviderLogger,
} from '../src/services/ai/gemini.service.js';
import { SingleFlightCoordinator } from '../src/services/ai/single-flight.js';

const FAKE_API_KEY = 'FAKE_RESEARCH_TIMEOUT_REGRESSION_KEY_12345';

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

const activeServers: http.Server[] = [];
afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

describe('Medicine Reference Research Timeout Regression & Diagnostics', () => {
  it('1 & 2. completes fast AND slow-but-valid Gemini research responses exceeding default 15s GEMINI_TIMEOUT_MS within the 30s deadline', async () => {
    const { logger, entries } = createCapturingLogger();

    // Simulate production config where GEMINI_TIMEOUT_MS=15000 (scaled down to 80ms)
    // and GEMINI_REQUEST_DEADLINE_MS=30000 (scaled down to 300ms), while Gemini takes 130ms (> 80ms!)
    const slowGenerate = vi.fn(
      ({ config }: { config?: { abortSignal?: AbortSignal } }) =>
        new Promise<{ text: string }>((resolve, reject) => {
          const t = setTimeout(() => resolve({ text: makeCompactResearchJson() }), 130);
          config?.abortSignal?.addEventListener('abort', () => {
            clearTimeout(t);
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );

    const provider = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        timeoutMs: 80, // simulates GEMINI_TIMEOUT_MS=15000
        requestDeadlineMs: 300, // simulates GEMINI_REQUEST_DEADLINE_MS=30000
        maxRetries: 2,
        retryDelayMs: 0,
      },
      {
        clientFactory: () => ({ models: { generateContent: slowGenerate } }),
        logger,
      },
    );

    const service = new MedicineResearchService({
      provider,
      retriever: makeRetriever(),
      cacheStore: null,
      skipCatalogueLookup: true,
      logger,
    });

    const result = await service.researchMedicine(
      {
        brandName: 'SlowValid-500',
        dosageForm: 'TABLET',
        salts: [{ name: 'Amoxicillin', amount: 500, unit: 'MG' }],
      },
      { correlationId: 'corr-slow-valid-001' },
    );

    expect(result.research.fields.uses.value).toBe('Treatment of bacterial infections.');
    expect(result.attempts).toBe(1);
    expect(provider.getActiveRequestCount()).toBe(0);
    expect(MEDICINE_RESEARCH_ATTEMPT_TIMEOUT_MS).toBe(25_000);

    // Verify structured diagnostic log fields (and zero secret leakage)
    const attemptLog = entries.find((e) => e.obj.event === 'gemini.attempt.started');
    expect(attemptLog?.obj.correlationId).toBe('corr-slow-valid-001');
    // Strictly exceeds config.timeoutMs (80ms) and uses available deadline budget (<= 300ms)
    expect(Number(attemptLog?.obj.attemptTimeoutMs)).toBeGreaterThan(200);
    expect(Number(attemptLog?.obj.attemptTimeoutMs)).toBeLessThanOrEqual(300);

    const successLog = entries.find((e) => e.obj.event === 'medicine_research.lookup.succeeded');
    expect(successLog?.obj.correlationId).toBe('corr-slow-valid-001');
    expect(successLog?.obj.terminationReason).toBe('SUCCESS');
    expect(typeof successLog?.obj.geminiResponseReceivedAt).toBe('string');
    expect(typeof successLog?.obj.validationDurationMs).toBe('number');
    expect(typeof successLog?.obj.totalDurationMs).toBe('number');
    expect(JSON.stringify(entries)).not.toContain(FAKE_API_KEY);
  });

  it('3. recovers from transient Gemini 503 via retry and never masks real 503 as 504 AI_TIMEOUT when remaining budget is too small', async () => {
    const { logger, entries } = createCapturingLogger();

    // Part A: Transient 503 -> retry succeeds
    const recoverMock = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error('Service Unavailable'), { status: 503 }))
      .mockResolvedValueOnce({ text: makeCompactResearchJson() });

    const providerA = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        timeoutMs: 15_000,
        requestDeadlineMs: 30_000,
        maxRetries: 2,
        retryDelayMs: 5,
      },
      {
        clientFactory: () => ({ models: { generateContent: recoverMock } }),
        logger,
        random: () => 0.5,
      },
    );

    const serviceA = new MedicineResearchService({
      provider: providerA,
      retriever: makeRetriever(),
      cacheStore: null,
      skipCatalogueLookup: true,
      logger,
    });

    const recovered = await serviceA.researchMedicine(
      {
        brandName: 'RetryRecover-500',
        dosageForm: 'TABLET',
        salts: [{ name: 'Amoxicillin', amount: 500, unit: 'MG' }],
      },
      { correlationId: 'corr-503-recover' },
    );
    expect(recovered.attempts).toBe(2);
    expect(recoverMock).toHaveBeenCalledTimes(2);
    expect(providerA.getActiveRequestCount()).toBe(0);

    // Part B: Primary returns 503 after consuming 28s of a 30s deadline (only 2s left < 4s minAttemptBudgetMs).
    // Must NOT launch a doomed 2s retry or 2s fallback that would overwrite 503 with 504 AI_TIMEOUT!
    let fakeNow = 1_000_000;
    const slow503Mock = vi.fn(async () => {
      fakeNow += 28_000;
      throw Object.assign(new Error('Service Unavailable'), { status: 503 });
    });

    const providerB = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        model: 'gemini-3.5-flash-lite',
        fallbackModel: 'gemini-2.5-flash',
        timeoutMs: 15_000,
        requestDeadlineMs: 30_000,
        maxRetries: 2,
        retryDelayMs: 500,
      },
      {
        clientFactory: () => ({ models: { generateContent: slow503Mock } }),
        logger,
        now: () => fakeNow,
      },
    );

    const serviceB = new MedicineResearchService({
      provider: providerB,
      retriever: makeRetriever(),
      cacheStore: null,
      skipCatalogueLookup: true,
      logger,
    });

    await expect(
      serviceB.researchMedicine(
        {
          brandName: 'Slow503-500',
          dosageForm: 'TABLET',
          salts: [{ name: 'Amoxicillin', amount: 500, unit: 'MG' }],
        },
        { correlationId: 'corr-503-no-mask' },
      ),
    ).rejects.toMatchObject({
      statusCode: 503,
      code: 'AI_MODEL_UNAVAILABLE',
      details: expect.objectContaining({
        category: 'MODEL_UNAVAILABLE',
        terminationReason: 'PROVIDER_MODEL_UNAVAILABLE',
      }),
    });

    expect(slow503Mock).toHaveBeenCalledTimes(1); // Did NOT launch doomed 2s retry or fallback
    expect(providerB.getActiveRequestCount()).toBe(0);
    const failLog = entries.find(
      (e) => e.obj.event === 'gemini.request.failed' && e.obj.correlationId === 'corr-503-no-mask',
    );
    expect(failLog?.obj.retrySkipReason).toBe('INSUFFICIENT_DEADLINE_BUDGET');
  });

  it('4. captures HTTP Retry-After header via AsyncLocalStorage even when @google/genai wraps AbortSignal', async () => {
    const { GoogleGenAI } = await import('@google/genai');
    let reqCount = 0;

    const mockServer = http.createServer((_req, res) => {
      reqCount += 1;
      if (reqCount === 1) {
        res.writeHead(429, {
          'Content-Type': 'application/json',
          'Retry-After': '0.03', // 30ms
        });
        res.end(
          JSON.stringify({
            error: {
              code: 429,
              status: 'RESOURCE_EXHAUSTED',
              message: 'Too Many Requests',
            },
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: makeCompactResearchJson() }],
              },
            },
          ],
        }),
      );
    });
    activeServers.push(mockServer);

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()));
    const address = mockServer.address();
    const port = typeof address === 'object' && address ? address.port : 0;

    // Exercise the REAL default client factory path pointed at our local mock server
    // by using the provider's own Retry-After capturing fetch via GoogleGenAI + baseUrl override.
    const { logger, entries } = createCapturingLogger();
    const realSdkService = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        maxRetries: 2,
        retryDelayMs: 5,
        requestDeadlineMs: 5000,
      },
      {
        clientFactory: ({ apiKey }) => {
          // Verify real GoogleGenAI SDK + custom fetch wired through defaultClientFactory's AsyncLocalStorage
          const defaultSvc = new GeminiProviderService({ enabled: true, apiKey });
          const defaultClient = (
            defaultSvc as unknown as { getOrCreateClient: (k: string) => unknown }
          ).getOrCreateClient(apiKey) as {
            apiClient: { clientOptions: { httpOptions: { fetch?: typeof fetch } } };
          };
          return new GoogleGenAI({
            apiKey,
            httpOptions: {
              baseUrl: `http://127.0.0.1:${port}`,
              fetch: defaultClient.apiClient.clientOptions.httpOptions.fetch,
            },
          });
        },
        logger,
      },
    );

    const result = await realSdkService.generateContent({
      contents: 'test real sdk retry-after',
      correlationId: 'corr-sdk-retry-after',
    });

    expect(reqCount).toBe(2);
    expect(result.attempts).toBe(2);
    const failLog = entries.find(
      (e) =>
        e.obj.event === 'gemini.request.failed' && e.obj.correlationId === 'corr-sdk-retry-after',
    );
    expect(failLog?.obj.code).toBe('AI_RATE_LIMITED');
    expect(failLog?.obj.retryAfterMs).toBe(30);
    expect(Number(failLog?.obj.retryDelayMs)).toBeGreaterThanOrEqual(30);
    expect(realSdkService.getActiveRequestCount()).toBe(0);
  });

  it('5. fails fast on daily quota exhaustion without retries or fallback and cleans up resources', async () => {
    const { logger } = createCapturingLogger();
    const quotaMock = vi.fn().mockRejectedValue(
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
                  violations: [{ quotaId: 'GenerateRequestsPerDay-FreeTier', quotaValue: '0' }],
                },
              ],
            },
          }),
        ),
        { status: 429 },
      ),
    );

    const provider = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        fallbackModel: 'gemini-2.5-flash',
        maxRetries: 2,
        retryDelayMs: 10,
      },
      {
        clientFactory: () => ({ models: { generateContent: quotaMock } }),
        logger,
      },
    );

    const service = new MedicineResearchService({
      provider,
      retriever: makeRetriever(),
      cacheStore: null,
      skipCatalogueLookup: true,
      logger,
    });

    await expect(
      service.researchMedicine({
        brandName: 'QuotaTest',
        dosageForm: 'TABLET',
        salts: [{ name: 'Amoxicillin', amount: 500, unit: 'MG' }],
      }),
    ).rejects.toMatchObject({
      statusCode: 429,
      code: 'AI_QUOTA_EXCEEDED',
      details: expect.objectContaining({
        category: 'QUOTA_EXHAUSTED',
        terminationReason: 'PROVIDER_QUOTA_EXHAUSTED',
        retryable: false,
      }),
    });

    expect(quotaMock).toHaveBeenCalledTimes(1);
    expect(provider.getActiveRequestCount()).toBe(0);
    expect(provider.getQueuedRequestCount()).toBe(0);
  });

  it('6. enforces backend deadline expiration with DEADLINE_EXCEEDED termination reason and releases slot', async () => {
    const { logger, entries } = createCapturingLogger();
    const hangingMock = vi.fn(() => new Promise<never>(() => {}));

    const provider = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        timeoutMs: 50,
        requestDeadlineMs: 50,
        maxRetries: 2,
        retryDelayMs: 0,
      },
      {
        clientFactory: () => ({ models: { generateContent: hangingMock } }),
        logger,
      },
    );

    const service = new MedicineResearchService({
      provider,
      retriever: makeRetriever(),
      cacheStore: null,
      skipCatalogueLookup: true,
      logger,
    });

    await expect(
      service.researchMedicine(
        {
          brandName: 'DeadlineExpire',
          dosageForm: 'TABLET',
          salts: [{ name: 'Amoxicillin', amount: 500, unit: 'MG' }],
        },
        { correlationId: 'corr-deadline-expire' },
      ),
    ).rejects.toMatchObject({
      statusCode: 504,
      code: 'AI_TIMEOUT',
      details: expect.objectContaining({
        category: 'REQUEST_TIMEOUT',
        terminationReason: 'DEADLINE_EXCEEDED',
      }),
    });

    expect(provider.getActiveRequestCount()).toBe(0);
    expect(provider.getQueuedRequestCount()).toBe(0);
    const failLog = entries.find(
      (e) =>
        e.obj.event === 'medicine_research.lookup.provider_failed' &&
        e.obj.correlationId === 'corr-deadline-expire',
    );
    expect(failLog?.obj.terminationReason).toBe('DEADLINE_EXCEEDED');
  });

  it('9. handles concurrency queue saturation, queue timeout (QUEUE_TIMEOUT), and recovers cleanly', async () => {
    const { logger } = createCapturingLogger();
    const d1 = createDeferred<{ text: string }>();
    const d2 = createDeferred<{ text: string }>();
    const mockFn = vi
      .fn()
      .mockReturnValueOnce(d1.promise)
      .mockReturnValueOnce(d2.promise);

    const provider = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        maxConcurrent: 1,
        concurrencyWaitMs: 40,
        timeoutMs: 2000,
        requestDeadlineMs: 2000,
        retryDelayMs: 0,
      },
      {
        clientFactory: () => ({ models: { generateContent: mockFn } }),
        logger,
      },
    );

    // Slot 1 occupied
    const p1 = provider.generateContent({ contents: 'active-1', correlationId: 'corr-q-1' });
    // Slot 2 queued -> waits 40ms -> times out waiting for queue slot
    const p2 = provider.generateContent({ contents: 'queued-timeout', correlationId: 'corr-q-2' });

    await expect(p2).rejects.toMatchObject({
      code: 'AI_RATE_LIMITED',
      statusCode: 429,
      terminationReason: 'QUEUE_TIMEOUT',
    });

    // Release active slot -> service recovers immediately for a new request
    d1.resolve({ text: 'ok-1' });
    await expect(p1).resolves.toMatchObject({ text: 'ok-1' });
    expect(provider.getActiveRequestCount()).toBe(0);
    expect(provider.getQueuedRequestCount()).toBe(0);

    d2.resolve({ text: 'ok-after-recovery' });
    const recovered = await provider.generateContent({ contents: 'after-recovery' });
    expect(recovered.text).toBe('ok-after-recovery');
    expect(provider.getActiveRequestCount()).toBe(0);
  });

  it('10 & 12. SingleFlightCoordinator immediately evicts aborted entry when all callers cancel so a fresh retry starts cleanly, and executeSingleAttempt releases slot immediately on abort', async () => {
    const sf = new SingleFlightCoordinator<string>();
    const firstExecutorDeferred = createDeferred<string>();
    let executions = 0;

    const ac1 = new AbortController();
    const p1 = sf.run(
      'key-retry',
      async () => {
        executions += 1;
        // Intentionally never resolves quickly even after signal aborts, simulating slow unwinding
        return firstExecutorDeferred.promise;
      },
      { signal: ac1.signal },
    );

    // Caller 1 aborts -> entry MUST be evicted immediately even though firstExecutorDeferred is still pending
    ac1.abort();
    await expect(p1).rejects.toMatchObject({
      code: 'AI_TIMEOUT',
      details: expect.objectContaining({ terminationReason: 'CLIENT_CANCELLED' }),
    });
    expect(sf.activeCount).toBe(0);

    // Caller 2 (Retry) arrives immediately while old executor is still unresolved -> MUST start fresh execution #2!
    const p2 = sf.run('key-retry', async () => {
      executions += 1;
      return 'fresh-retry-success';
    });
    await expect(p2).resolves.toBe('fresh-retry-success');
    expect(executions).toBe(2);
    expect(sf.activeCount).toBe(0);

    // Also verify GeminiProviderService immediately rejects & releases concurrency slot on client abort
    // even if the underlying SDK promise ignores AbortSignal
    const { logger } = createCapturingLogger();
    const unabortableSdkMock = vi.fn(() => new Promise<never>(() => {}));
    const provider = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        maxConcurrent: 1,
        timeoutMs: 10_000,
        requestDeadlineMs: 10_000,
      },
      {
        clientFactory: () => ({ models: { generateContent: unabortableSdkMock } }),
        logger,
      },
    );

    const clientAbort = new AbortController();
    const start = Date.now();
    const reqPromise = provider.generateContent({
      contents: 'abort-me',
      signal: clientAbort.signal,
    });
    setTimeout(() => clientAbort.abort(), 20);

    await expect(reqPromise).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof GeminiProviderError &&
        err.code === 'AI_TIMEOUT' &&
        err.terminationReason === 'CLIENT_CANCELLED',
    );
    expect(Date.now() - start).toBeLessThan(500);
    expect(provider.getActiveRequestCount()).toBe(0);
  });
});
