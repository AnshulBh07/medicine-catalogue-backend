import {
  GoogleGenAI,
  type ContentListUnion,
  type GenerateContentConfig,
  type GenerateContentResponse,
  type GroundingMetadata,
} from '@google/genai';
import {
  DEFAULT_GEMINI_CONCURRENCY_WAIT_MS,
  DEFAULT_GEMINI_MAX_CONCURRENT,
  DEFAULT_GEMINI_MAX_RETRIES,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_REQUEST_DEADLINE_MS,
  DEFAULT_GEMINI_RETRY_BASE_DELAY_MS,
  DEFAULT_GEMINI_TIMEOUT_MS,
  env,
} from '../../config/env.js';
import { logger as defaultLogger } from '../../lib/logger.js';
import {
  classifyAndSanitizeGeminiError,
  GeminiProviderError,
} from './gemini.errors.js';

export const DEFAULT_GEMINI_RETRY_DELAY_MS = DEFAULT_GEMINI_RETRY_BASE_DELAY_MS;
export const DEFAULT_GEMINI_MAX_RETRY_DELAY_MS = 8_000;
export const MAX_GEMINI_ATTEMPTS = DEFAULT_GEMINI_MAX_RETRIES + 1; // 1 initial attempt + 2 retries by default
export const HARD_MAX_GEMINI_ATTEMPTS = 6;

const retryAfterHeaderBySignal = new WeakMap<AbortSignal, string>();

const createRetryAfterCapturingFetch = (): typeof fetch => {
  return async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const response = await fetch(input, init);
    if (!response.ok && init?.signal) {
      const retryAfter = response.headers.get('retry-after');
      if (retryAfter) {
        retryAfterHeaderBySignal.set(init.signal, retryAfter);
      }
    }
    return response;
  };
};

export interface GeminiSdkClient {
  models: {
    generateContent: (params: {
      model: string;
      contents: ContentListUnion;
      config?: GenerateContentConfig;
    }) => Promise<Pick<GenerateContentResponse, 'text' | 'usageMetadata' | 'candidates'>>;
  };
}

export interface GeminiProviderConfig {
  enabled?: boolean;
  apiKey?: string;
  model?: string;
  fallbackModel?: string;
  timeoutMs?: number;
  requestDeadlineMs?: number;
  maxConcurrent?: number;
  concurrencyWaitMs?: number;
  maxRetries?: number;
  retryDelayMs?: number;
  maxRetryDelayMs?: number;
}

export interface GeminiProviderLogger {
  info: (obj: Record<string, unknown>, msg?: string) => void;
  warn: (obj: Record<string, unknown>, msg?: string) => void;
  error: (obj: Record<string, unknown>, msg?: string) => void;
  debug: (obj: Record<string, unknown>, msg?: string) => void;
}

export interface GeminiProviderDependencies {
  clientFactory?: (options: { apiKey: string }) => GeminiSdkClient;
  logger?: GeminiProviderLogger;
  random?: () => number;
  now?: () => number;
}

export interface GeminiGenerateContentInput {
  contents: ContentListUnion;
  systemInstruction?: GenerateContentConfig['systemInstruction'];
  responseMimeType?: string;
  responseJsonSchema?: unknown;
  tools?: GenerateContentConfig['tools'];
  temperature?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
  deadlineMs?: number;
  maxAttempts?: number;
  fallbackModel?: string | null;
  signal?: AbortSignal;
}

export interface GeminiUsageSummary {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
}

export interface GeminiGenerateContentResult {
  text: string;
  model: string;
  primaryModel?: string;
  fallbackUsed?: boolean;
  durationMs: number;
  attempts: number;
  usageMetadata?: GeminiUsageSummary;
  groundingMetadata?: GroundingMetadata;
}

export interface GeminiProviderStatus {
  enabled: boolean;
  configured: boolean;
  model: string;
  fallbackModel: string | null;
  timeoutMs: number;
  requestDeadlineMs: number;
  maxRetries: number;
  maxConcurrent: number;
  activeRequests: number;
  queuedRequests: number;
  initialized: boolean;
  shuttingDown: boolean;
}

interface ResolvedGeminiConfig {
  enabled: boolean;
  apiKey?: string;
  model: string;
  fallbackModel?: string;
  timeoutMs: number;
  requestDeadlineMs: number;
  maxConcurrent: number;
  concurrencyWaitMs: number;
  maxRetries: number;
  retryDelayMs: number;
  maxRetryDelayMs: number;
}

interface ConcurrencyWaiter {
  grant: () => void;
  reject: (err: GeminiProviderError) => void;
}

const defaultClientFactory = ({ apiKey }: { apiKey: string }): GeminiSdkClient =>
  new GoogleGenAI({
    apiKey,
    httpOptions: {
      fetch: createRetryAfterCapturingFetch(),
    },
  });

export class GeminiProviderService {
  private client: GeminiSdkClient | null = null;
  private activeRequests = 0;
  private shuttingDown = false;
  private readonly activeControllers = new Set<AbortController>();
  private readonly activeSleepCancelers = new Set<() => void>();
  private readonly concurrencyQueue: ConcurrencyWaiter[] = [];
  private readonly configOverride?: GeminiProviderConfig;
  private readonly clientFactory: (options: { apiKey: string }) => GeminiSdkClient;
  private readonly log: GeminiProviderLogger;
  private readonly random: () => number;
  private readonly now: () => number;

  constructor(
    configOverride?: GeminiProviderConfig,
    dependencies?: GeminiProviderDependencies,
  ) {
    this.configOverride = configOverride;
    this.clientFactory = dependencies?.clientFactory ?? defaultClientFactory;
    this.log = dependencies?.logger ?? defaultLogger;
    this.random = dependencies?.random ?? Math.random;
    this.now = dependencies?.now ?? (() => Date.now());
  }

  private getConfig(): ResolvedGeminiConfig {
    const enabled = this.configOverride?.enabled ?? env.GEMINI_OCR_ENABLED;
    const rawApiKey =
      this.configOverride && 'apiKey' in this.configOverride
        ? this.configOverride.apiKey
        : env.GEMINI_API_KEY;
    const apiKey =
      typeof rawApiKey === 'string' && rawApiKey.trim().length > 0
        ? rawApiKey.trim()
        : undefined;
    const rawModel =
      this.configOverride && 'model' in this.configOverride
        ? this.configOverride.model
        : env.GEMINI_MODEL;
    const model =
      typeof rawModel === 'string' && rawModel.trim().length > 0
        ? rawModel.trim()
        : DEFAULT_GEMINI_MODEL;

    const rawFallbackModel =
      this.configOverride && 'fallbackModel' in this.configOverride
        ? this.configOverride.fallbackModel
        : env.GEMINI_FALLBACK_MODEL;
    const normalizedFallback =
      typeof rawFallbackModel === 'string' && rawFallbackModel.trim().length > 0
        ? rawFallbackModel.trim()
        : undefined;
    const fallbackModel =
      normalizedFallback && normalizedFallback !== model ? normalizedFallback : undefined;

    const timeoutMs =
      this.configOverride?.timeoutMs ??
      env.GEMINI_TIMEOUT_MS ??
      DEFAULT_GEMINI_TIMEOUT_MS;

    const requestDeadlineMs =
      this.configOverride?.requestDeadlineMs !== undefined
        ? this.configOverride.requestDeadlineMs
        : this.configOverride?.timeoutMs !== undefined
          ? this.configOverride.timeoutMs
          : Math.max(
              timeoutMs,
              env.GEMINI_REQUEST_DEADLINE_MS ?? DEFAULT_GEMINI_REQUEST_DEADLINE_MS,
            );

    const maxConcurrent =
      this.configOverride?.maxConcurrent ??
      env.GEMINI_MAX_CONCURRENT ??
      DEFAULT_GEMINI_MAX_CONCURRENT;

    const concurrencyWaitMs =
      this.configOverride?.concurrencyWaitMs ??
      env.GEMINI_CONCURRENCY_WAIT_MS ??
      DEFAULT_GEMINI_CONCURRENCY_WAIT_MS;

    const maxRetries =
      this.configOverride?.maxRetries ??
      env.GEMINI_MAX_RETRIES ??
      DEFAULT_GEMINI_MAX_RETRIES;

    const retryDelayMs =
      this.configOverride?.retryDelayMs ??
      env.GEMINI_RETRY_BASE_DELAY_MS ??
      DEFAULT_GEMINI_RETRY_BASE_DELAY_MS;

    const maxRetryDelayMs =
      this.configOverride?.maxRetryDelayMs ?? DEFAULT_GEMINI_MAX_RETRY_DELAY_MS;

    return {
      enabled,
      apiKey,
      model,
      fallbackModel,
      timeoutMs,
      requestDeadlineMs,
      maxConcurrent,
      concurrencyWaitMs,
      maxRetries,
      retryDelayMs,
      maxRetryDelayMs,
    };
  }

  public isEnabled(): boolean {
    return !this.shuttingDown && this.getConfig().enabled;
  }

  public isConfigured(): boolean {
    const config = this.getConfig();
    return Boolean(config.apiKey && config.model);
  }

  public getModel(): string {
    return this.getConfig().model;
  }

  public getFallbackModel(): string | null {
    return this.getConfig().fallbackModel ?? null;
  }

  public getActiveRequestCount(): number {
    return this.activeRequests;
  }

  public getQueuedRequestCount(): number {
    return this.concurrencyQueue.length;
  }

  public getStatus(): GeminiProviderStatus {
    const config = this.getConfig();
    return {
      enabled: config.enabled,
      configured: Boolean(config.apiKey && config.model),
      model: config.model,
      fallbackModel: config.fallbackModel ?? null,
      timeoutMs: config.timeoutMs,
      requestDeadlineMs: config.requestDeadlineMs,
      maxRetries: config.maxRetries,
      maxConcurrent: config.maxConcurrent,
      activeRequests: this.activeRequests,
      queuedRequests: this.concurrencyQueue.length,
      initialized: this.client !== null,
      shuttingDown: this.shuttingDown,
    };
  }

  private getOrCreateClient(apiKey: string): GeminiSdkClient {
    if (this.client) {
      return this.client;
    }

    const config = this.getConfig();
    this.client = this.clientFactory({ apiKey });
    this.log.info(
      {
        event: 'gemini.provider.initialized',
        model: config.model,
        hasFallbackModel: Boolean(config.fallbackModel),
      },
      'Gemini AI provider client initialized lazily',
    );
    return this.client;
  }

  private async acquireConcurrencySlot(
    config: ResolvedGeminiConfig,
    deadlineAt: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.activeRequests < config.maxConcurrent) {
      this.activeRequests += 1;
      return;
    }

    const maxQueueSize = config.maxConcurrent * 2;
    const remainingBudgetMs = Math.max(0, deadlineAt - this.now());
    const maxWaitMs = Math.min(config.concurrencyWaitMs, remainingBudgetMs);

    if (
      maxWaitMs <= 0 ||
      this.concurrencyQueue.length >= maxQueueSize ||
      this.shuttingDown ||
      signal?.aborted
    ) {
      this.log.warn(
        {
          event: 'gemini.request.rejected_concurrency',
          model: config.model,
          activeRequests: this.activeRequests,
          queuedRequests: this.concurrencyQueue.length,
          maxConcurrent: config.maxConcurrent,
        },
        'Gemini AI request rejected because concurrency limit was reached',
      );
      throw new GeminiProviderError(
        'AI_RATE_LIMITED',
        'Too many AI requests are currently in progress. Please wait a moment and try again.',
        {
          statusCode: 429,
          category: 'RATE_LIMITED',
          retryable: true,
          fallbackEligible: false,
        },
      );
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
        const idx = this.concurrencyQueue.indexOf(waiter);
        if (idx !== -1) {
          this.concurrencyQueue.splice(idx, 1);
        }
      };

      const waiter: ConcurrencyWaiter = {
        grant: () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      };

      const onAbort = () => {
        waiter.reject(
          new GeminiProviderError('AI_TIMEOUT', 'Gemini AI request was cancelled by client', {
            statusCode: 504,
            category: 'REQUEST_TIMEOUT',
            retryable: false,
            fallbackEligible: false,
          }),
        );
      };

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => {
        this.log.warn(
          {
            event: 'gemini.request.rejected_concurrency',
            model: config.model,
            activeRequests: this.activeRequests,
            queuedRequests: this.concurrencyQueue.length,
            maxConcurrent: config.maxConcurrent,
            waitedMs: maxWaitMs,
          },
          'Gemini AI request timed out waiting for concurrency slot',
        );
        waiter.reject(
          new GeminiProviderError(
            'AI_RATE_LIMITED',
            'Too many AI requests are currently in progress. Please wait a moment and try again.',
            {
              statusCode: 429,
              category: 'RATE_LIMITED',
              retryable: true,
              fallbackEligible: false,
            },
          ),
        );
      }, maxWaitMs);
      timer.unref?.();

      this.concurrencyQueue.push(waiter);
    });
  }

  private releaseConcurrencySlot(): void {
    while (this.concurrencyQueue.length > 0 && !this.shuttingDown) {
      const nextWaiter = this.concurrencyQueue.shift();
      if (nextWaiter) {
        // Transfer the active slot directly to the queued waiter (activeRequests stays unchanged)
        nextWaiter.grant();
        return;
      }
    }
    this.activeRequests = Math.max(0, this.activeRequests - 1);
  }

  private computeRetryDelayMs(
    attemptNumber: number,
    config: ResolvedGeminiConfig,
    retryAfterMs?: number,
  ): number {
    let backoffMs = 0;
    if (config.retryDelayMs > 0) {
      const expDelay = Math.min(
        config.maxRetryDelayMs,
        config.retryDelayMs * Math.pow(2, Math.max(0, attemptNumber - 1)),
      );
      // Equal jitter in [0.5 * expDelay, 1.0 * expDelay]
      const jitterFactor = 0.5 + this.random() * 0.5;
      backoffMs = Math.round(expDelay * jitterFactor);
    }

    if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
      return Math.max(backoffMs, Math.round(retryAfterMs));
    }
    return backoffMs;
  }

  public async generateContent(
    input: GeminiGenerateContentInput,
  ): Promise<GeminiGenerateContentResult> {
    if (this.shuttingDown) {
      throw new GeminiProviderError(
        'AI_DISABLED',
        'Gemini AI provider is shutting down',
        { statusCode: 503, category: 'INVALID_REQUEST', retryable: false, configError: true },
      );
    }

    const config = this.getConfig();

    if (!config.enabled) {
      throw new GeminiProviderError(
        'AI_DISABLED',
        'Gemini AI provider is disabled',
        { statusCode: 503, category: 'INVALID_REQUEST', retryable: false, configError: true },
      );
    }

    if (!config.apiKey) {
      throw new GeminiProviderError(
        'AI_NOT_CONFIGURED',
        'Gemini AI provider API key is not configured',
        { statusCode: 503, category: 'AUTHENTICATION_ERROR', retryable: false, configError: true },
      );
    }

    if (!config.model) {
      throw new GeminiProviderError(
        'AI_NOT_CONFIGURED',
        'Gemini AI model is not configured',
        { statusCode: 503, category: 'INVALID_REQUEST', retryable: false, configError: true },
      );
    }

    const effectivePerAttemptTimeoutMs =
      input.timeoutMs !== undefined && input.timeoutMs > 0
        ? Math.min(input.timeoutMs, config.timeoutMs)
        : config.timeoutMs;

    const effectiveDeadlineMs =
      input.deadlineMs !== undefined && input.deadlineMs > 0
        ? Math.min(input.deadlineMs, Math.max(config.requestDeadlineMs, effectivePerAttemptTimeoutMs))
        : input.timeoutMs !== undefined && input.timeoutMs > 0
          ? Math.min(input.timeoutMs, config.requestDeadlineMs)
          : config.requestDeadlineMs;

    const configuredPrimaryAttempts = Math.min(
      HARD_MAX_GEMINI_ATTEMPTS,
      Math.max(1, config.maxRetries + 1),
    );
    const effectiveMaxAttempts =
      input.maxAttempts !== undefined && Number.isInteger(input.maxAttempts) && input.maxAttempts >= 1
        ? Math.min(input.maxAttempts, HARD_MAX_GEMINI_ATTEMPTS)
        : configuredPrimaryAttempts;

    const resolvedFallbackModel = (() => {
      if (input.fallbackModel === null) return undefined;
      const candidate = input.fallbackModel?.trim() || config.fallbackModel;
      return candidate && candidate !== config.model ? candidate : undefined;
    })();

    const startedAt = this.now();
    const deadlineAt = startedAt + effectiveDeadlineMs;

    if (this.activeRequests < config.maxConcurrent) {
      this.activeRequests += 1;
    } else {
      await this.acquireConcurrencySlot(config, deadlineAt, input.signal);
    }

    let totalAttempts = 0;

    try {
      const client = this.getOrCreateClient(config.apiKey);
      let lastPrimaryError: GeminiProviderError | null = null;

      for (let attempt = 1; attempt <= effectiveMaxAttempts; attempt += 1) {
        if (input.signal?.aborted) {
          throw new GeminiProviderError('AI_TIMEOUT', 'Gemini AI request was cancelled by client', {
            statusCode: 504,
            category: 'REQUEST_TIMEOUT',
            retryable: false,
            attempts: totalAttempts,
          });
        }

        const remainingDeadlineMs = deadlineAt - this.now();
        if (remainingDeadlineMs <= 0) {
          throw new GeminiProviderError(
            'AI_TIMEOUT',
            'Gemini AI request exceeded its overall deadline. Please try again.',
            {
              statusCode: 504,
              category: 'REQUEST_TIMEOUT',
              retryable: false,
              attempts: totalAttempts,
            },
          );
        }

        const attemptTimeoutMs = Math.max(
          1,
          Math.min(effectivePerAttemptTimeoutMs, remainingDeadlineMs),
        );
        totalAttempts += 1;

        try {
          const response = await this.executeSingleAttempt(
            client,
            config.model,
            input,
            attemptTimeoutMs,
          );

          return this.buildSuccessResult({
            response,
            model: config.model,
            primaryModel: config.model,
            fallbackUsed: false,
            startedAt,
            attempts: totalAttempts,
          });
        } catch (error: unknown) {
          const classified = classifyAndSanitizeGeminiError(error, { nowMs: this.now() });
          lastPrimaryError = classified;

          const delayMs = classified.retryable
            ? this.computeRetryDelayMs(attempt, config, classified.retryAfterMs)
            : 0;
          const remainingAfterDelay = deadlineAt - (this.now() + delayMs);
          const willRetry =
            classified.retryable &&
            attempt < effectiveMaxAttempts &&
            !this.shuttingDown &&
            !input.signal?.aborted &&
            remainingAfterDelay > 0;

          this.log.warn(
            {
              event: 'gemini.request.failed',
              model: config.model,
              code: classified.code,
              category: classified.category,
              providerStatus: classified.providerStatus,
              retryAfterMs: classified.retryAfterMs,
              retryDelayMs: willRetry ? delayMs : undefined,
              attempt,
              maxAttempts: effectiveMaxAttempts,
              willRetry,
              durationMs: this.now() - startedAt,
            },
            'Gemini AI provider request failed',
          );

          if (!willRetry) {
            break;
          }

          await this.sleepWithAbortAndShutdown(delayMs, input.signal);

          if (this.shuttingDown) {
            throw new GeminiProviderError(
              'AI_DISABLED',
              'Gemini AI provider is shutting down',
              {
                statusCode: 503,
                category: 'INVALID_REQUEST',
                retryable: false,
                attempts: totalAttempts,
              },
            );
          }

          if (input.signal?.aborted) {
            throw new GeminiProviderError('AI_TIMEOUT', 'Gemini AI request was cancelled by client', {
              statusCode: 504,
              category: 'REQUEST_TIMEOUT',
              retryable: false,
              attempts: totalAttempts,
            });
          }
        }
      }

      // Attempt configured fallback model ONLY when primary failed with an eligible transient availability error
      const minFallbackBudgetMs = Math.min(250, Math.max(10, Math.floor(effectiveDeadlineMs * 0.1)));
      const remainingForFallbackMs = deadlineAt - this.now();
      const shouldFallback = Boolean(
        lastPrimaryError &&
          lastPrimaryError.fallbackEligible &&
          resolvedFallbackModel &&
          !this.shuttingDown &&
          !input.signal?.aborted &&
          remainingForFallbackMs >= minFallbackBudgetMs,
      );

      if (shouldFallback && resolvedFallbackModel && lastPrimaryError) {
        const fallbackTimeoutMs = Math.max(
          1,
          Math.min(effectivePerAttemptTimeoutMs, remainingForFallbackMs),
        );
        totalAttempts += 1;

        this.log.warn(
          {
            event: 'gemini.request.fallback_triggered',
            primaryModel: config.model,
            fallbackModel: resolvedFallbackModel,
            reasonCategory: lastPrimaryError.category,
            reasonCode: lastPrimaryError.code,
            providerStatus: lastPrimaryError.providerStatus,
            remainingMs: remainingForFallbackMs,
          },
          'Falling back to configured secondary Gemini model after temporary availability failure',
        );

        try {
          const fallbackResponse = await this.executeSingleAttempt(
            client,
            resolvedFallbackModel,
            input,
            fallbackTimeoutMs,
          );

          return this.buildSuccessResult({
            response: fallbackResponse,
            model: resolvedFallbackModel,
            primaryModel: config.model,
            fallbackUsed: true,
            startedAt,
            attempts: totalAttempts,
          });
        } catch (fallbackError: unknown) {
          const classifiedFallback = classifyAndSanitizeGeminiError(fallbackError, {
            nowMs: this.now(),
          });
          this.log.warn(
            {
              event: 'gemini.request.fallback_failed',
              primaryModel: config.model,
              fallbackModel: resolvedFallbackModel,
              code: classifiedFallback.code,
              category: classifiedFallback.category,
              providerStatus: classifiedFallback.providerStatus,
              attempts: totalAttempts,
              durationMs: this.now() - startedAt,
            },
            'Fallback Gemini model request failed',
          );
          throw classifiedFallback.withExecutionMeta({
            attempts: totalAttempts,
            fallbackUsed: true,
          });
        }
      }

      if (lastPrimaryError) {
        throw lastPrimaryError.withExecutionMeta({
          attempts: totalAttempts,
          fallbackUsed: false,
        });
      }

      throw new GeminiProviderError(
        'AI_PROVIDER_ERROR',
        'Gemini AI request could not be completed. Please try again.',
        {
          statusCode: 502,
          category: 'UNKNOWN_ERROR',
          retryable: false,
          attempts: totalAttempts,
        },
      );
    } finally {
      this.releaseConcurrencySlot();
    }
  }

  private buildSuccessResult(params: {
    response: Pick<GenerateContentResponse, 'text' | 'usageMetadata' | 'candidates'>;
    model: string;
    primaryModel: string;
    fallbackUsed: boolean;
    startedAt: number;
    attempts: number;
  }): GeminiGenerateContentResult {
    const text = typeof params.response.text === 'string' ? params.response.text.trim() : '';
    if (!text) {
      throw new GeminiProviderError(
        'AI_INVALID_RESPONSE',
        'Gemini AI returned an empty or invalid response. Please try again.',
        {
          statusCode: 502,
          category: 'RESPONSE_VALIDATION_ERROR',
          retryable: false,
          fallbackEligible: false,
          attempts: params.attempts,
          fallbackUsed: params.fallbackUsed,
        },
      );
    }

    const durationMs = Math.max(0, this.now() - params.startedAt);
    const usageMetadata = params.response.usageMetadata
      ? {
          promptTokenCount: params.response.usageMetadata.promptTokenCount,
          candidatesTokenCount: params.response.usageMetadata.candidatesTokenCount,
          totalTokenCount: params.response.usageMetadata.totalTokenCount,
        }
      : undefined;

    const groundingMetadata = params.response.candidates?.[0]?.groundingMetadata;

    this.log.info(
      {
        event: params.fallbackUsed
          ? 'gemini.request.fallback_succeeded'
          : 'gemini.request.succeeded',
        model: params.model,
        ...(params.fallbackUsed ? { primaryModel: params.primaryModel, fallbackUsed: true } : {}),
        attempt: params.attempts,
        durationMs,
        promptTokenCount: usageMetadata?.promptTokenCount,
        candidatesTokenCount: usageMetadata?.candidatesTokenCount,
        totalTokenCount: usageMetadata?.totalTokenCount,
        groundingChunkCount: groundingMetadata?.groundingChunks?.length ?? 0,
      },
      params.fallbackUsed
        ? 'Gemini AI provider request completed via fallback model'
        : 'Gemini AI provider request completed',
    );

    return {
      text,
      model: params.model,
      ...(params.fallbackUsed
        ? { primaryModel: params.primaryModel, fallbackUsed: true }
        : {}),
      durationMs,
      attempts: params.attempts,
      usageMetadata,
      ...(groundingMetadata ? { groundingMetadata } : {}),
    };
  }

  private async executeSingleAttempt(
    client: GeminiSdkClient,
    model: string,
    input: GeminiGenerateContentInput,
    timeoutMs: number,
  ): Promise<Pick<GenerateContentResponse, 'text' | 'usageMetadata' | 'candidates'>> {
    const controller = new AbortController();
    this.activeControllers.add(controller);

    let timedOut = false;
    let clientAborted = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

    const onExternalAbort = () => {
      clientAborted = true;
      controller.abort();
    };
    if (input.signal) {
      if (input.signal.aborted) {
        onExternalAbort();
      } else {
        input.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    const timeoutPromise = new Promise<never>((_, reject) => {
      if (clientAborted) {
        reject(
          new GeminiProviderError('AI_TIMEOUT', 'Gemini AI request was cancelled by client', {
            statusCode: 504,
            category: 'REQUEST_TIMEOUT',
            retryable: false,
            fallbackEligible: false,
          }),
        );
        return;
      }
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(
          new GeminiProviderError('AI_TIMEOUT', 'Gemini AI request timed out. Please try again.', {
            statusCode: 504,
            category: 'REQUEST_TIMEOUT',
            retryable: false,
            fallbackEligible: false,
          }),
        );
      }, timeoutMs);
      timeoutHandle.unref?.();
    });

    const requestConfig: GenerateContentConfig = {
      abortSignal: controller.signal,
    };

    if (input.systemInstruction !== undefined) {
      requestConfig.systemInstruction = input.systemInstruction;
    }
    if (input.responseMimeType !== undefined) {
      requestConfig.responseMimeType = input.responseMimeType;
    }
    if (input.responseJsonSchema !== undefined) {
      requestConfig.responseJsonSchema = input.responseJsonSchema;
    }
    if (input.tools !== undefined) {
      requestConfig.tools = input.tools;
    }
    if (input.temperature !== undefined) {
      requestConfig.temperature = input.temperature;
    }
    if (input.maxOutputTokens !== undefined) {
      requestConfig.maxOutputTokens = input.maxOutputTokens;
    }

    const requestPromise = client.models.generateContent({
      model,
      contents: input.contents,
      config: requestConfig,
    });

    // Prevent unhandled rejection if timeout settles before the underlying promise rejects
    requestPromise.catch(() => {});

    try {
      return await Promise.race([requestPromise, timeoutPromise]);
    } catch (error: unknown) {
      const retryAfterHeader = retryAfterHeaderBySignal.get(controller.signal);
      throw classifyAndSanitizeGeminiError(error, {
        timedOut,
        cancelled: clientAborted,
        retryAfterHeader,
        nowMs: this.now(),
      });
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
      if (input.signal) {
        input.signal.removeEventListener('abort', onExternalAbort);
      }
      this.activeControllers.delete(controller);
    }
  }

  private sleepWithAbortAndShutdown(delayMs: number, signal?: AbortSignal): Promise<void> {
    if (delayMs <= 0 || this.shuttingDown || signal?.aborted) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (signal) {
          signal.removeEventListener('abort', finish);
        }
        this.activeSleepCancelers.delete(finish);
        resolve();
      };

      const timer = setTimeout(finish, delayMs);
      timer.unref?.();

      if (signal) {
        signal.addEventListener('abort', finish, { once: true });
      }
      this.activeSleepCancelers.add(finish);
    });
  }

  public shutdown(): void {
    if (this.shuttingDown) {
      return;
    }

    this.shuttingDown = true;
    const abortedInFlightCount = this.activeControllers.size;
    const rejectedQueuedCount = this.concurrencyQueue.length;

    for (const controller of this.activeControllers) {
      controller.abort();
    }
    this.activeControllers.clear();

    for (const cancelSleep of Array.from(this.activeSleepCancelers)) {
      cancelSleep();
    }
    this.activeSleepCancelers.clear();

    while (this.concurrencyQueue.length > 0) {
      const waiter = this.concurrencyQueue.shift();
      waiter?.reject(
        new GeminiProviderError('AI_DISABLED', 'Gemini AI provider is shutting down', {
          statusCode: 503,
          category: 'INVALID_REQUEST',
          retryable: false,
        }),
      );
    }

    this.client = null;

    this.log.info(
      {
        event: 'gemini.provider.shutdown',
        abortedInFlightCount,
        rejectedQueuedCount,
      },
      'Gemini AI provider shut down',
    );
  }
}

export const geminiProviderService = new GeminiProviderService();
