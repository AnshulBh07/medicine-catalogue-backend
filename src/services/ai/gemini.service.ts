import {
  GoogleGenAI,
  type ContentListUnion,
  type GenerateContentConfig,
  type GenerateContentResponse,
  type GroundingMetadata,
} from '@google/genai';
import {
  DEFAULT_GEMINI_MAX_CONCURRENT,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_GEMINI_TIMEOUT_MS,
  env,
} from '../../config/env.js';
import { logger as defaultLogger } from '../../lib/logger.js';
import {
  classifyAndSanitizeGeminiError,
  GeminiProviderError,
} from './gemini.errors.js';

export const DEFAULT_GEMINI_RETRY_DELAY_MS = 250;
export const MAX_GEMINI_ATTEMPTS = 2; // 1 initial attempt + at most 1 retry for retryable errors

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
  timeoutMs?: number;
  maxConcurrent?: number;
  retryDelayMs?: number;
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
  maxAttempts?: number;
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
  durationMs: number;
  attempts: number;
  usageMetadata?: GeminiUsageSummary;
  groundingMetadata?: GroundingMetadata;
}

export interface GeminiProviderStatus {
  enabled: boolean;
  configured: boolean;
  model: string;
  timeoutMs: number;
  maxConcurrent: number;
  activeRequests: number;
  initialized: boolean;
  shuttingDown: boolean;
}

interface ResolvedGeminiConfig {
  enabled: boolean;
  apiKey?: string;
  model: string;
  timeoutMs: number;
  maxConcurrent: number;
  retryDelayMs: number;
}

const defaultClientFactory = ({ apiKey }: { apiKey: string }): GeminiSdkClient =>
  new GoogleGenAI({ apiKey });

export class GeminiProviderService {
  private client: GeminiSdkClient | null = null;
  private activeRequests = 0;
  private shuttingDown = false;
  private readonly activeControllers = new Set<AbortController>();
  private readonly configOverride?: GeminiProviderConfig;
  private readonly clientFactory: (options: { apiKey: string }) => GeminiSdkClient;
  private readonly log: GeminiProviderLogger;

  constructor(
    configOverride?: GeminiProviderConfig,
    dependencies?: GeminiProviderDependencies,
  ) {
    this.configOverride = configOverride;
    this.clientFactory = dependencies?.clientFactory ?? defaultClientFactory;
    this.log = dependencies?.logger ?? defaultLogger;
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
    const timeoutMs =
      this.configOverride?.timeoutMs ??
      env.GEMINI_TIMEOUT_MS ??
      DEFAULT_GEMINI_TIMEOUT_MS;
    const maxConcurrent =
      this.configOverride?.maxConcurrent ??
      env.GEMINI_MAX_CONCURRENT ??
      DEFAULT_GEMINI_MAX_CONCURRENT;
    const retryDelayMs =
      this.configOverride?.retryDelayMs ?? DEFAULT_GEMINI_RETRY_DELAY_MS;

    return {
      enabled,
      apiKey,
      model,
      timeoutMs,
      maxConcurrent,
      retryDelayMs,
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

  public getActiveRequestCount(): number {
    return this.activeRequests;
  }

  public getStatus(): GeminiProviderStatus {
    const config = this.getConfig();
    return {
      enabled: config.enabled,
      configured: Boolean(config.apiKey && config.model),
      model: config.model,
      timeoutMs: config.timeoutMs,
      maxConcurrent: config.maxConcurrent,
      activeRequests: this.activeRequests,
      initialized: this.client !== null,
      shuttingDown: this.shuttingDown,
    };
  }

  private getOrCreateClient(apiKey: string): GeminiSdkClient {
    if (this.client) {
      return this.client;
    }

    this.client = this.clientFactory({ apiKey });
    this.log.info(
      {
        event: 'gemini.provider.initialized',
        model: this.getConfig().model,
      },
      'Gemini AI provider client initialized lazily',
    );
    return this.client;
  }

  public async generateContent(
    input: GeminiGenerateContentInput,
  ): Promise<GeminiGenerateContentResult> {
    if (this.shuttingDown) {
      throw new GeminiProviderError(
        'AI_DISABLED',
        'Gemini AI provider is shutting down',
        { statusCode: 503, retryable: false },
      );
    }

    const config = this.getConfig();

    if (!config.enabled) {
      throw new GeminiProviderError(
        'AI_DISABLED',
        'Gemini AI provider is disabled',
        { statusCode: 503, retryable: false },
      );
    }

    if (!config.apiKey) {
      throw new GeminiProviderError(
        'AI_NOT_CONFIGURED',
        'Gemini AI provider API key is not configured',
        { statusCode: 503, retryable: false },
      );
    }

    if (!config.model) {
      throw new GeminiProviderError(
        'AI_NOT_CONFIGURED',
        'Gemini AI model is not configured',
        { statusCode: 503, retryable: false },
      );
    }

    if (this.activeRequests >= config.maxConcurrent) {
      this.log.warn(
        {
          event: 'gemini.request.rejected_concurrency',
          model: config.model,
          activeRequests: this.activeRequests,
          maxConcurrent: config.maxConcurrent,
        },
        'Gemini AI request rejected because concurrency limit was reached',
      );
      throw new GeminiProviderError(
        'AI_QUOTA_EXCEEDED',
        'Gemini AI concurrency limit reached',
        { statusCode: 429, retryable: false },
      );
    }

    const effectiveTimeoutMs =
      input.timeoutMs !== undefined && input.timeoutMs > 0
        ? Math.min(input.timeoutMs, config.timeoutMs)
        : config.timeoutMs;

    const effectiveMaxAttempts =
      input.maxAttempts !== undefined && Number.isInteger(input.maxAttempts) && input.maxAttempts >= 1
        ? Math.min(input.maxAttempts, MAX_GEMINI_ATTEMPTS)
        : MAX_GEMINI_ATTEMPTS;

    this.activeRequests += 1;
    const startedAt = Date.now();
    const deadlineAt = startedAt + effectiveTimeoutMs;

    try {
      const client = this.getOrCreateClient(config.apiKey);

      for (let attempt = 1; attempt <= effectiveMaxAttempts; attempt += 1) {
        if (input.signal?.aborted) {
          throw new GeminiProviderError('AI_TIMEOUT', 'Gemini AI request was cancelled by client', {
            statusCode: 504,
            retryable: false,
          });
        }
        const remainingMs = Math.max(1, deadlineAt - Date.now());
        try {
          const response = await this.executeSingleAttempt(
            client,
            config.model,
            input,
            remainingMs,
          );

          const text = typeof response.text === 'string' ? response.text.trim() : '';
          if (!text) {
            throw new GeminiProviderError(
              'AI_INVALID_RESPONSE',
              'Gemini AI provider returned an empty or invalid response',
              { statusCode: 502, retryable: false },
            );
          }

          const durationMs = Date.now() - startedAt;
          const usageMetadata = response.usageMetadata
            ? {
                promptTokenCount: response.usageMetadata.promptTokenCount,
                candidatesTokenCount: response.usageMetadata.candidatesTokenCount,
                totalTokenCount: response.usageMetadata.totalTokenCount,
              }
            : undefined;

          const groundingMetadata = response.candidates?.[0]?.groundingMetadata;

          this.log.info(
            {
              event: 'gemini.request.succeeded',
              model: config.model,
              attempt,
              durationMs,
              promptTokenCount: usageMetadata?.promptTokenCount,
              candidatesTokenCount: usageMetadata?.candidatesTokenCount,
              totalTokenCount: usageMetadata?.totalTokenCount,
              groundingChunkCount: groundingMetadata?.groundingChunks?.length ?? 0,
            },
            'Gemini AI provider request completed',
          );

          return {
            text,
            model: config.model,
            durationMs,
            attempts: attempt,
            usageMetadata,
            ...(groundingMetadata ? { groundingMetadata } : {}),
          };
        } catch (error: unknown) {
          const classified = classifyAndSanitizeGeminiError(error);
          const willRetry =
            classified.retryable &&
            attempt < effectiveMaxAttempts &&
            !this.shuttingDown &&
            !input.signal?.aborted &&
            Date.now() + config.retryDelayMs < deadlineAt;

          this.log.warn(
            {
              event: 'gemini.request.failed',
              model: config.model,
              code: classified.code,
              providerStatus: classified.providerStatus,
              attempt,
              willRetry,
              durationMs: Date.now() - startedAt,
            },
            'Gemini AI provider request failed',
          );

          if (!willRetry) {
            throw classified;
          }

          await this.sleepWithShutdownCheck(config.retryDelayMs);

          if (this.shuttingDown) {
            throw new GeminiProviderError(
              'AI_DISABLED',
              'Gemini AI provider is shutting down',
              { statusCode: 503, retryable: false },
            );
          }
        }
      }

      throw new GeminiProviderError(
        'AI_PROVIDER_ERROR',
        'Gemini AI provider request failed',
        { statusCode: 502, retryable: false },
      );
    } finally {
      this.activeRequests = Math.max(0, this.activeRequests - 1);
    }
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
            retryable: false,
          }),
        );
        return;
      }
      timeoutHandle = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(
          new GeminiProviderError('AI_TIMEOUT', 'Gemini AI request timed out', {
            statusCode: 504,
            retryable: false,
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
      throw classifyAndSanitizeGeminiError(error, { timedOut });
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

  private sleepWithShutdownCheck(delayMs: number): Promise<void> {
    if (delayMs <= 0 || this.shuttingDown) {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, delayMs);
      timer.unref?.();
    });
  }

  public shutdown(): void {
    if (this.shuttingDown) {
      return;
    }

    this.shuttingDown = true;
    const abortedInFlightCount = this.activeControllers.size;

    for (const controller of this.activeControllers) {
      controller.abort();
    }
    this.activeControllers.clear();
    this.client = null;

    this.log.info(
      {
        event: 'gemini.provider.shutdown',
        abortedInFlightCount,
      },
      'Gemini AI provider shut down',
    );
  }
}

export const geminiProviderService = new GeminiProviderService();
