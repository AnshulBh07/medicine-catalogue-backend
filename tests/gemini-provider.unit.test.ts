import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_GEMINI_MODEL } from '../src/config/env.js';
import {
  classifyAndSanitizeGeminiError,
  GeminiProviderError,
} from '../src/services/ai/gemini.errors.js';
import {
  GeminiProviderService,
  type GeminiProviderLogger,
  type GeminiSdkClient,
} from '../src/services/ai/gemini.service.js';

interface CapturedLogEntry {
  level: 'info' | 'warn' | 'error' | 'debug';
  obj: Record<string, unknown>;
  msg?: string;
}

const createCapturingLogger = (): {
  logger: GeminiProviderLogger;
  entries: CapturedLogEntry[];
} => {
  const entries: CapturedLogEntry[] = [];
  return {
    entries,
    logger: {
      info: (obj, msg) => entries.push({ level: 'info', obj, msg }),
      warn: (obj, msg) => entries.push({ level: 'warn', obj, msg }),
      error: (obj, msg) => entries.push({ level: 'error', obj, msg }),
      debug: (obj, msg) => entries.push({ level: 'debug', obj, msg }),
    },
  };
};

const createDeferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

describe('GeminiProviderService (Phase A Foundation)', () => {
  const FAKE_API_KEY = 'FAKE_TEST_GEMINI_API_KEY_DO_NOT_LOG_987654321';

  it('rejects with AI_DISABLED when disabled and never initializes the SDK client', async () => {
    const clientFactory = vi.fn<({ apiKey }: { apiKey: string }) => GeminiSdkClient>();
    const { logger } = createCapturingLogger();

    const service = new GeminiProviderService(
      {
        enabled: false,
        apiKey: FAKE_API_KEY,
      },
      { clientFactory, logger },
    );

    expect(service.isEnabled()).toBe(false);
    expect(service.getModel()).toBe(DEFAULT_GEMINI_MODEL);
    expect(service.getStatus().initialized).toBe(false);
    expect(clientFactory).not.toHaveBeenCalled();

    await expect(
      service.generateContent({ contents: 'test prompt' }),
    ).rejects.toMatchObject({
      name: 'GeminiProviderError',
      code: 'AI_DISABLED',
      retryable: false,
    });

    expect(clientFactory).not.toHaveBeenCalled();
    expect(service.getActiveRequestCount()).toBe(0);
  });

  it('produces AI_NOT_CONFIGURED when enabled without an API key and never initializes SDK', async () => {
    const clientFactory = vi.fn<({ apiKey }: { apiKey: string }) => GeminiSdkClient>();
    const { logger } = createCapturingLogger();

    const service = new GeminiProviderService(
      {
        enabled: true,
        apiKey: undefined,
      },
      { clientFactory, logger },
    );

    expect(service.isConfigured()).toBe(false);

    await expect(
      service.generateContent({ contents: 'test prompt' }),
    ).rejects.toMatchObject({
      name: 'GeminiProviderError',
      code: 'AI_NOT_CONFIGURED',
      retryable: false,
    });

    expect(clientFactory).not.toHaveBeenCalled();
    expect(service.getActiveRequestCount()).toBe(0);
  });

  it('initializes the SDK client lazily on first invocation and reuses it across calls', async () => {
    const generateContentMock = vi.fn().mockResolvedValue({
      text: '{"ok":true}',
      usageMetadata: {
        promptTokenCount: 12,
        candidatesTokenCount: 5,
        totalTokenCount: 17,
      },
    });
    const clientFactory = vi.fn<({ apiKey }: { apiKey: string }) => GeminiSdkClient>(
      () => ({
        models: { generateContent: generateContentMock },
      }),
    );
    const { logger } = createCapturingLogger();

    const service = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        retryDelayMs: 0,
      },
      { clientFactory, logger },
    );

    // Not initialized on construction
    expect(clientFactory).not.toHaveBeenCalled();
    expect(service.getStatus().initialized).toBe(false);

    const first = await service.generateContent({
      contents: 'hello',
      responseMimeType: 'application/json',
    });
    const second = await service.generateContent({ contents: 'hello again' });

    expect(clientFactory).toHaveBeenCalledTimes(1);
    expect(clientFactory).toHaveBeenCalledWith({ apiKey: FAKE_API_KEY });
    expect(service.getStatus().initialized).toBe(true);
    expect(first.text).toBe('{"ok":true}');
    expect(first.model).toBe('gemini-3.5-flash-lite');
    expect(first.attempts).toBe(1);
    expect(second.attempts).toBe(1);
    expect(generateContentMock).toHaveBeenCalledTimes(2);
  });

  it('uses gemini-3.5-flash-lite by default and honours explicit model configuration without silent fallback', async () => {
    const generateContentMock = vi.fn().mockResolvedValue({ text: 'ok' });
    const clientFactory = vi.fn(() => ({
      models: { generateContent: generateContentMock },
    }));
    const { logger } = createCapturingLogger();

    const defaultService = new GeminiProviderService(
      { enabled: true, apiKey: FAKE_API_KEY, retryDelayMs: 0 },
      { clientFactory, logger },
    );
    await defaultService.generateContent({ contents: 'ping' });

    expect(generateContentMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ model: 'gemini-3.5-flash-lite' }),
    );

    // On 404 model unavailable, must NOT silently fall back to gemini-3.1-flash-lite or another model
    const unavailableMock = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('Model not found'), { status: 404 }));
    const strictService = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        model: 'gemini-3.5-flash-lite',
        retryDelayMs: 0,
      },
      {
        clientFactory: () => ({ models: { generateContent: unavailableMock } }),
        logger,
      },
    );

    await expect(
      strictService.generateContent({ contents: 'ping' }),
    ).rejects.toMatchObject({
      code: 'AI_MODEL_UNAVAILABLE',
      retryable: false,
      providerStatus: 404,
    });
    expect(unavailableMock).toHaveBeenCalledTimes(1);
    expect(unavailableMock).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'gemini-3.5-flash-lite' }),
    );
  });

  it('enforces request timeout, aborts AbortSignal, does not retry, and releases concurrency slot', async () => {
    let observedSignal: AbortSignal | undefined;
    const hangingGenerate = vi.fn(
      ({ config }: { config?: { abortSignal?: AbortSignal } }) => {
        observedSignal = config?.abortSignal;
        return new Promise<never>(() => {
          // Intentionally never settles to verify timeout enforcement
        });
      },
    );

    const { logger } = createCapturingLogger();
    const service = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        timeoutMs: 40,
        maxConcurrent: 1,
        retryDelayMs: 0,
      },
      {
        clientFactory: () => ({ models: { generateContent: hangingGenerate } }),
        logger,
      },
    );

    await expect(
      service.generateContent({ contents: 'slow call' }),
    ).rejects.toMatchObject({
      name: 'GeminiProviderError',
      code: 'AI_TIMEOUT',
      statusCode: 504,
      retryable: false,
    });

    expect(observedSignal?.aborted).toBe(true);
    expect(hangingGenerate).toHaveBeenCalledTimes(1);
    expect(service.getActiveRequestCount()).toBe(0);

    // Verify concurrency slot was actually released and can accept a new call
    hangingGenerate.mockResolvedValueOnce({ text: 'recovered' });
    const recovered = await service.generateContent({ contents: 'after timeout' });
    expect(recovered.text).toBe('recovered');
    expect(service.getActiveRequestCount()).toBe(0);
  });

  it('retries eligible transient network errors and 503 errors at most once', async () => {
    const { logger } = createCapturingLogger();

    // Case 1: Transient network error recovers on retry #1
    const networkRecoverMock = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new TypeError('fetch failed'), { code: 'ECONNRESET' }),
      )
      .mockResolvedValueOnce({ text: 'recovered-network' });

    const networkService = new GeminiProviderService(
      { enabled: true, apiKey: FAKE_API_KEY, retryDelayMs: 0 },
      {
        clientFactory: () => ({ models: { generateContent: networkRecoverMock } }),
        logger,
      },
    );

    const networkResult = await networkService.generateContent({ contents: 'retry me' });
    expect(networkResult.text).toBe('recovered-network');
    expect(networkResult.attempts).toBe(2);
    expect(networkRecoverMock).toHaveBeenCalledTimes(2);

    // Case 2: Persistent 503 retries up to configured maxRetries (default 2 retries = 3 total attempts) then fails with AI_MODEL_UNAVAILABLE
    const persistent503Mock = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('Service Unavailable'), { status: 503 }));

    const service503 = new GeminiProviderService(
      { enabled: true, apiKey: FAKE_API_KEY, retryDelayMs: 0 },
      {
        clientFactory: () => ({ models: { generateContent: persistent503Mock } }),
        logger,
      },
    );

    await expect(
      service503.generateContent({ contents: 'retry 503' }),
    ).rejects.toMatchObject({
      code: 'AI_MODEL_UNAVAILABLE',
      category: 'MODEL_UNAVAILABLE',
      providerStatus: 503,
      retryable: true,
    });
    expect(persistent503Mock).toHaveBeenCalledTimes(3);
    expect(service503.getActiveRequestCount()).toBe(0);
  });

  it('does NOT retry authentication, permission, quota, or invalid-request errors', async () => {
    const { logger } = createCapturingLogger();

    const nonRetryableCases: Array<{
      label: string;
      error: unknown;
      expectedCode: string;
    }> = [
      {
        label: '401 auth failure',
        error: Object.assign(new Error('API_KEY_INVALID'), { status: 401 }),
        expectedCode: 'AI_AUTH_ERROR',
      },
      {
        label: '403 permission failure',
        error: Object.assign(new Error('PERMISSION_DENIED'), { status: 403 }),
        expectedCode: 'AI_AUTH_ERROR',
      },
      {
        label: '429 quota exceeded',
        error: Object.assign(new Error('RESOURCE_EXHAUSTED'), { status: 429 }),
        expectedCode: 'AI_QUOTA_EXCEEDED',
      },
      {
        label: '400 invalid request',
        error: Object.assign(new Error('INVALID_ARGUMENT'), { status: 400 }),
        expectedCode: 'AI_PROVIDER_ERROR',
      },
    ];

    for (const testCase of nonRetryableCases) {
      const mockFn = vi.fn().mockRejectedValue(testCase.error);
      const service = new GeminiProviderService(
        { enabled: true, apiKey: FAKE_API_KEY, retryDelayMs: 0 },
        {
          clientFactory: () => ({ models: { generateContent: mockFn } }),
          logger,
        },
      );

      await expect(
        service.generateContent({ contents: testCase.label }),
      ).rejects.toMatchObject({
        name: 'GeminiProviderError',
        code: testCase.expectedCode,
        retryable: false,
      });

      expect(mockFn).toHaveBeenCalledTimes(1);
      expect(service.getActiveRequestCount()).toBe(0);
    }
  });

  it('enforces maxConcurrent limit and releases slots after both success and errors', async () => {
    const firstDeferred = createDeferred<{ text: string }>();
    const secondDeferred = createDeferred<{ text: string }>();
    const thirdDeferred = createDeferred<{ text: string }>();

    const generateContentMock = vi
      .fn()
      .mockReturnValueOnce(firstDeferred.promise)
      .mockReturnValueOnce(secondDeferred.promise)
      .mockReturnValueOnce(thirdDeferred.promise);

    const { logger } = createCapturingLogger();
    const service = new GeminiProviderService(
      {
        enabled: true,
        apiKey: FAKE_API_KEY,
        maxConcurrent: 2,
        concurrencyWaitMs: 0,
        timeoutMs: 5000,
        retryDelayMs: 0,
      },
      {
        clientFactory: () => ({ models: { generateContent: generateContentMock } }),
        logger,
      },
    );

    const p1 = service.generateContent({ contents: 'req-1' });
    const p2 = service.generateContent({ contents: 'req-2' });

    expect(service.getActiveRequestCount()).toBe(2);

    // 3rd concurrent request must be rejected immediately when concurrencyWaitMs=0 without invoking SDK
    await expect(
      service.generateContent({ contents: 'req-3-overflow' }),
    ).rejects.toMatchObject({
      code: 'AI_RATE_LIMITED',
      category: 'RATE_LIMITED',
      statusCode: 429,
      retryable: true,
    });
    expect(generateContentMock).toHaveBeenCalledTimes(2);

    // Settle p1 with an error and p2 with success -> both slots must be released
    firstDeferred.reject(Object.assign(new Error('Bad Request'), { status: 400 }));
    secondDeferred.resolve({ text: 'ok-2' });

    await expect(p1).rejects.toMatchObject({ code: 'AI_PROVIDER_ERROR' });
    await expect(p2).resolves.toMatchObject({ text: 'ok-2' });
    expect(service.getActiveRequestCount()).toBe(0);

    // Subsequent call must succeed now that slots are released
    thirdDeferred.resolve({ text: 'ok-3' });
    const res3 = await service.generateContent({ contents: 'req-4-after-release' });
    expect(res3.text).toBe('ok-3');
    expect(service.getActiveRequestCount()).toBe(0);
  });

  it('sanitizes raw SDK errors and rejects empty responses with AI_INVALID_RESPONSE', async () => {
    const sensitiveRawMessage =
      `Upstream failure for key=${FAKE_API_KEY} header x-goog-api-key=${FAKE_API_KEY} payload="PATIENT_SECRET_RX_123"`;

    const sanitized = classifyAndSanitizeGeminiError(
      Object.assign(new Error(sensitiveRawMessage), { status: 401 }),
    );
    expect(sanitized).toBeInstanceOf(GeminiProviderError);
    expect(sanitized.code).toBe('AI_AUTH_ERROR');
    expect(sanitized.message).not.toContain(FAKE_API_KEY);
    expect(sanitized.message).not.toContain('PATIENT_SECRET_RX_123');
    expect(sanitized.message).not.toContain('x-goog-api-key');

    const { logger } = createCapturingLogger();
    const emptyResponseService = new GeminiProviderService(
      { enabled: true, apiKey: FAKE_API_KEY, retryDelayMs: 0 },
      {
        clientFactory: () => ({
          models: {
            generateContent: vi.fn().mockResolvedValue({ text: '   ' }),
          },
        }),
        logger,
      },
    );

    await expect(
      emptyResponseService.generateContent({ contents: 'empty check' }),
    ).rejects.toMatchObject({
      code: 'AI_INVALID_RESPONSE',
      retryable: false,
    });
  });

  it('never leaks API keys, raw SDK errors, or request payloads into operational logs', async () => {
    const SENSITIVE_PAYLOAD = 'CONFIDENTIAL_PACKAGING_TEXT_DOLO_650_BATCH_999';
    const RAW_SDK_LEAK = `GoogleApiError: invalid key ${FAKE_API_KEY} while reading ${SENSITIVE_PAYLOAD}`;

    const mockGenerate = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error(RAW_SDK_LEAK), { status: 503 }))
      .mockResolvedValueOnce({
        text: 'SENSITIVE_MODEL_OUTPUT_DO_NOT_LOG',
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 8, totalTokenCount: 18 },
      })
      .mockRejectedValueOnce(Object.assign(new Error(RAW_SDK_LEAK), { status: 401 }));

    const { logger, entries } = createCapturingLogger();
    const service = new GeminiProviderService(
      { enabled: true, apiKey: FAKE_API_KEY, retryDelayMs: 0 },
      {
        clientFactory: () => ({ models: { generateContent: mockGenerate } }),
        logger,
      },
    );

    await service.generateContent({ contents: SENSITIVE_PAYLOAD });
    await expect(
      service.generateContent({ contents: SENSITIVE_PAYLOAD }),
    ).rejects.toMatchObject({ code: 'AI_AUTH_ERROR' });
    service.shutdown();

    expect(entries.length).toBeGreaterThan(0);
    const serializedLogs = JSON.stringify(entries);

    expect(serializedLogs).not.toContain(FAKE_API_KEY);
    expect(serializedLogs).not.toContain(SENSITIVE_PAYLOAD);
    expect(serializedLogs).not.toContain('SENSITIVE_MODEL_OUTPUT_DO_NOT_LOG');
    expect(serializedLogs).not.toContain('GoogleApiError');
    expect(serializedLogs).toContain('gemini-3.5-flash-lite');
  });

  it('handles shutdown safely by aborting in-flight requests and rejecting new ones', async () => {
    let observedSignal: AbortSignal | undefined;
    const mockGenerate = vi.fn(
      ({ config }: { config?: { abortSignal?: AbortSignal } }) => {
        observedSignal = config?.abortSignal;
        return new Promise<never>((_resolve, reject) => {
          config?.abortSignal?.addEventListener('abort', () => {
            const abortErr = new Error('aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          });
        });
      },
    );

    const { logger } = createCapturingLogger();
    const service = new GeminiProviderService(
      { enabled: true, apiKey: FAKE_API_KEY, timeoutMs: 10000, retryDelayMs: 0 },
      {
        clientFactory: () => ({ models: { generateContent: mockGenerate } }),
        logger,
      },
    );

    const inFlight = service.generateContent({ contents: 'in-flight' });
    expect(service.getActiveRequestCount()).toBe(1);

    service.shutdown();
    service.shutdown(); // idempotent

    expect(observedSignal?.aborted).toBe(true);
    await expect(inFlight).rejects.toBeInstanceOf(GeminiProviderError);
    expect(service.getActiveRequestCount()).toBe(0);
    expect(service.getStatus().initialized).toBe(false);
    expect(service.getStatus().shuttingDown).toBe(true);

    await expect(
      service.generateContent({ contents: 'after shutdown' }),
    ).rejects.toMatchObject({ code: 'AI_DISABLED' });
  });
});
