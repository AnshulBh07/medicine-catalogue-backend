export const GEMINI_ERROR_CATEGORIES = [
  'RATE_LIMITED',
  'QUOTA_EXHAUSTED',
  'MODEL_UNAVAILABLE',
  'NETWORK_ERROR',
  'REQUEST_TIMEOUT',
  'AUTHENTICATION_ERROR',
  'INVALID_REQUEST',
  'RESPONSE_VALIDATION_ERROR',
  'UNKNOWN_ERROR',
] as const;

export type GeminiErrorCategory = (typeof GEMINI_ERROR_CATEGORIES)[number];

export const GEMINI_ERROR_CODES = [
  'AI_DISABLED',
  'AI_NOT_CONFIGURED',
  'AI_AUTH_ERROR',
  'AI_RATE_LIMITED',
  'AI_QUOTA_EXCEEDED',
  'AI_TIMEOUT',
  'AI_MODEL_UNAVAILABLE',
  'AI_NETWORK_ERROR',
  'AI_INVALID_RESPONSE',
  'AI_PROVIDER_ERROR',
] as const;

export type GeminiErrorCode = (typeof GEMINI_ERROR_CODES)[number];

export const GEMINI_TERMINATION_REASONS = [
  'SUCCESS',
  'CLIENT_CANCELLED',
  'ATTEMPT_TIMEOUT',
  'DEADLINE_EXCEEDED',
  'QUEUE_TIMEOUT',
  'CONCURRENCY_REJECTED',
  'PROVIDER_RATE_LIMITED',
  'PROVIDER_QUOTA_EXHAUSTED',
  'PROVIDER_MODEL_UNAVAILABLE',
  'PROVIDER_NETWORK_ERROR',
  'PROVIDER_TIMEOUT',
  'PROVIDER_AUTH_ERROR',
  'PROVIDER_INVALID_REQUEST',
  'PROVIDER_ERROR',
  'RESPONSE_VALIDATION_ERROR',
  'AI_DISABLED',
  'AI_NOT_CONFIGURED',
  'UNKNOWN_ERROR',
] as const;

export type GeminiTerminationReason = (typeof GEMINI_TERMINATION_REASONS)[number];

export interface GeminiProviderErrorOptions {
  statusCode: number;
  category?: GeminiErrorCategory;
  terminationReason?: GeminiTerminationReason;
  retryable?: boolean;
  fallbackEligible?: boolean;
  providerStatus?: number;
  retryAfterMs?: number;
  attempts?: number;
  fallbackUsed?: boolean;
  invalidModelConfig?: boolean;
  configError?: boolean;
}

export interface GeminiSafeErrorDetails {
  category: GeminiErrorCategory;
  terminationReason?: GeminiTerminationReason;
  retryable: boolean;
  alreadyRetried: boolean;
  retryAfterMs?: number;
  invalidModelConfig?: boolean;
  configError?: boolean;
}

const DEFAULT_TERMINATION_REASON_BY_CODE: Record<GeminiErrorCode, GeminiTerminationReason> = {
  AI_DISABLED: 'AI_DISABLED',
  AI_NOT_CONFIGURED: 'AI_NOT_CONFIGURED',
  AI_AUTH_ERROR: 'PROVIDER_AUTH_ERROR',
  AI_RATE_LIMITED: 'PROVIDER_RATE_LIMITED',
  AI_QUOTA_EXCEEDED: 'PROVIDER_QUOTA_EXHAUSTED',
  AI_TIMEOUT: 'ATTEMPT_TIMEOUT',
  AI_MODEL_UNAVAILABLE: 'PROVIDER_MODEL_UNAVAILABLE',
  AI_NETWORK_ERROR: 'PROVIDER_NETWORK_ERROR',
  AI_INVALID_RESPONSE: 'RESPONSE_VALIDATION_ERROR',
  AI_PROVIDER_ERROR: 'PROVIDER_ERROR',
};

const DEFAULT_CATEGORY_BY_CODE: Record<GeminiErrorCode, GeminiErrorCategory> = {
  AI_DISABLED: 'INVALID_REQUEST',
  AI_NOT_CONFIGURED: 'AUTHENTICATION_ERROR',
  AI_AUTH_ERROR: 'AUTHENTICATION_ERROR',
  AI_RATE_LIMITED: 'RATE_LIMITED',
  AI_QUOTA_EXCEEDED: 'QUOTA_EXHAUSTED',
  AI_TIMEOUT: 'REQUEST_TIMEOUT',
  AI_MODEL_UNAVAILABLE: 'MODEL_UNAVAILABLE',
  AI_NETWORK_ERROR: 'NETWORK_ERROR',
  AI_INVALID_RESPONSE: 'RESPONSE_VALIDATION_ERROR',
  AI_PROVIDER_ERROR: 'UNKNOWN_ERROR',
};

export class GeminiProviderError extends Error {
  public readonly code: GeminiErrorCode;
  public readonly category: GeminiErrorCategory;
  public readonly terminationReason: GeminiTerminationReason;
  public readonly statusCode: number;
  public readonly retryable: boolean;
  public readonly fallbackEligible: boolean;
  public readonly providerStatus?: number;
  public readonly retryAfterMs?: number;
  public readonly attempts?: number;
  public readonly fallbackUsed?: boolean;
  public readonly invalidModelConfig?: boolean;
  public readonly configError?: boolean;

  constructor(
    code: GeminiErrorCode,
    message: string,
    options: GeminiProviderErrorOptions,
  ) {
    super(message);
    this.name = 'GeminiProviderError';
    this.code = code;
    this.category = options.category ?? DEFAULT_CATEGORY_BY_CODE[code];
    this.terminationReason =
      options.terminationReason ?? DEFAULT_TERMINATION_REASON_BY_CODE[code];
    this.statusCode = options.statusCode;
    this.retryable = options.retryable ?? false;
    this.fallbackEligible = options.fallbackEligible ?? false;
    this.providerStatus = options.providerStatus;
    this.retryAfterMs = options.retryAfterMs;
    this.attempts = options.attempts;
    this.fallbackUsed = options.fallbackUsed;
    this.invalidModelConfig = options.invalidModelConfig;
    this.configError = options.configError;
  }

  public withExecutionMeta(meta: {
    attempts: number;
    fallbackUsed?: boolean;
    terminationReason?: GeminiTerminationReason;
  }): GeminiProviderError {
    return new GeminiProviderError(this.code, this.message, {
      statusCode: this.statusCode,
      category: this.category,
      terminationReason: meta.terminationReason ?? this.terminationReason,
      retryable: this.retryable,
      fallbackEligible: this.fallbackEligible,
      providerStatus: this.providerStatus,
      retryAfterMs: this.retryAfterMs,
      attempts: meta.attempts,
      fallbackUsed: meta.fallbackUsed ?? this.fallbackUsed,
      invalidModelConfig: this.invalidModelConfig,
      configError: this.configError,
    });
  }

  public toAppErrorDetails(): GeminiSafeErrorDetails {
    return {
      category: this.category,
      terminationReason: this.terminationReason,
      retryable: this.retryable,
      alreadyRetried: Boolean(
        (this.attempts !== undefined && this.attempts > 1) ||
          this.fallbackUsed ||
          this.retryable,
      ),
      ...(this.retryAfterMs !== undefined ? { retryAfterMs: this.retryAfterMs } : {}),
      ...(this.invalidModelConfig ? { invalidModelConfig: true } : {}),
      ...(this.configError ? { configError: true } : {}),
    };
  }
}

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNABORTED',
  'EPIPE',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'FETCH_ERROR',
]);

export function parseRetryAfterHeader(
  rawHeader: string | number | null | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  if (typeof rawHeader === 'number' && Number.isFinite(rawHeader) && rawHeader >= 0) {
    return Math.round(rawHeader * 1000);
  }
  if (typeof rawHeader !== 'string') {
    return undefined;
  }
  const trimmed = rawHeader.trim();
  if (!trimmed) {
    return undefined;
  }

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.round(seconds * 1000);
    }
  }

  const parsedDateMs = Date.parse(trimmed);
  if (Number.isFinite(parsedDateMs)) {
    return Math.max(0, parsedDateMs - nowMs);
  }

  return undefined;
}

function parseDurationStringMs(raw: unknown): number | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toLowerCase();
  const msMatch = trimmed.match(/^(\d+(?:\.\d+)?)ms$/);
  if (msMatch?.[1]) {
    const val = Number(msMatch[1]);
    return Number.isFinite(val) && val >= 0 ? Math.round(val) : undefined;
  }
  const secMatch = trimmed.match(/^(\d+(?:\.\d+)?)s$/);
  if (secMatch?.[1]) {
    const val = Number(secMatch[1]);
    return Number.isFinite(val) && val >= 0 ? Math.round(val * 1000) : undefined;
  }
  return undefined;
}

function readHeaderValue(headers: unknown, name: string): string | undefined {
  if (!headers || typeof headers !== 'object') {
    return undefined;
  }
  if (typeof (headers as { get?: unknown }).get === 'function') {
    const value = (headers as { get: (key: string) => string | null }).get(name);
    return typeof value === 'string' ? value : undefined;
  }
  const lowerName = name.toLowerCase();
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (k.toLowerCase() === lowerName) {
      if (typeof v === 'string') return v;
      if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
    }
  }
  return undefined;
}

const extractRetryAfterFromError = (
  error: unknown,
  explicitRetryAfterHeader?: string | null,
  nowMs: number = Date.now(),
): number | undefined => {
  const fromExplicit = parseRetryAfterHeader(explicitRetryAfterHeader, nowMs);
  if (fromExplicit !== undefined) {
    return fromExplicit;
  }

  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    if (typeof record.retryAfterMs === 'number' && Number.isFinite(record.retryAfterMs) && record.retryAfterMs >= 0) {
      return Math.round(record.retryAfterMs);
    }
    const headerCandidates = [
      readHeaderValue(record.headers, 'retry-after'),
      readHeaderValue((record.response as Record<string, unknown> | undefined)?.headers, 'retry-after'),
    ];
    for (const candidate of headerCandidates) {
      const parsed = parseRetryAfterHeader(candidate, nowMs);
      if (parsed !== undefined) {
        return parsed;
      }
    }
  }

  return undefined;
};

interface ParsedGoogleRpcError {
  status?: string;
  message?: string;
  retryDelayMs?: number;
  hasDailyOrZeroQuotaViolation: boolean;
  hasPerMinuteQuotaViolation: boolean;
  errorReason?: string;
}

function parseGoogleRpcErrorBody(rawText: string): ParsedGoogleRpcError | null {
  const start = rawText.indexOf('{');
  const end = rawText.lastIndexOf('}');
  if (start === -1 || end <= start) {
    return null;
  }

  try {
    const parsed = JSON.parse(rawText.slice(start, end + 1)) as Record<string, unknown>;
    const errObj =
      parsed.error && typeof parsed.error === 'object'
        ? (parsed.error as Record<string, unknown>)
        : parsed;

    let retryDelayMs: number | undefined;
    let hasDailyOrZeroQuotaViolation = false;
    let hasPerMinuteQuotaViolation = false;
    let errorReason: string | undefined;

    const details = Array.isArray(errObj.details) ? errObj.details : [];
    for (const detail of details) {
      if (!detail || typeof detail !== 'object') continue;
      const d = detail as Record<string, unknown>;
      const typeStr = typeof d['@type'] === 'string' ? d['@type'] : '';

      if (typeStr.includes('RetryInfo')) {
        const delay = parseDurationStringMs(d.retryDelay);
        if (delay !== undefined) {
          retryDelayMs = delay;
        }
      }

      if (typeStr.includes('ErrorInfo') && typeof d.reason === 'string') {
        errorReason = d.reason;
      }

      if (typeStr.includes('QuotaFailure') && Array.isArray(d.violations)) {
        for (const v of d.violations) {
          if (!v || typeof v !== 'object') continue;
          const vRec = v as Record<string, unknown>;
          const combined = `${String(vRec.quotaId ?? '')} ${String(vRec.quotaMetric ?? '')} ${String(vRec.description ?? '')}`.toLowerCase();
          if (
            combined.includes('perday') ||
            combined.includes('per_day') ||
            combined.includes('daily') ||
            vRec.quotaValue === '0' ||
            vRec.quotaValue === 0
          ) {
            hasDailyOrZeroQuotaViolation = true;
          }
          if (
            combined.includes('perminute') ||
            combined.includes('per_minute') ||
            combined.includes('requestsperminute') ||
            combined.includes('tokensperminute')
          ) {
            hasPerMinuteQuotaViolation = true;
          }
        }
      }
    }

    return {
      status: typeof errObj.status === 'string' ? errObj.status : undefined,
      message: typeof errObj.message === 'string' ? errObj.message : undefined,
      retryDelayMs,
      hasDailyOrZeroQuotaViolation,
      hasPerMinuteQuotaViolation,
      errorReason,
    };
  } catch {
    return null;
  }
}

const extractNumericStatus = (error: unknown): number | undefined => {
  if (!error || typeof error !== 'object') {
    return undefined;
  }

  const record = error as Record<string, unknown>;
  const candidates = [
    record.status,
    record.statusCode,
    (record.response as Record<string, unknown> | undefined)?.status,
    (record.error as Record<string, unknown> | undefined)?.code,
  ];

  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 100 && candidate <= 599) {
      return candidate;
    }
  }

  return undefined;
};

const extractErrorCodes = (error: unknown): string[] => {
  if (!error || typeof error !== 'object') {
    return [];
  }

  const codes: string[] = [];
  const record = error as Record<string, unknown>;
  if (typeof record.code === 'string') {
    codes.push(record.code.toUpperCase());
  }
  if (record.cause && typeof record.cause === 'object') {
    const causeRecord = record.cause as Record<string, unknown>;
    if (typeof causeRecord.code === 'string') {
      codes.push(causeRecord.code.toUpperCase());
    }
  }
  return codes;
};

const extractRawMessage = (error: unknown): string => {
  if (error instanceof Error) {
    const causeMsg =
      error.cause instanceof Error ? ` ${error.cause.message}` : '';
    return `${error.message}${causeMsg}`;
  }
  if (error && typeof error === 'object' && 'message' in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === 'string') {
      return msg;
    }
  }
  return '';
};

const extractErrorName = (error: unknown): string => {
  if (error instanceof Error) {
    return error.name;
  }
  if (error && typeof error === 'object' && 'name' in error) {
    const name = (error as { name?: unknown }).name;
    if (typeof name === 'string') {
      return name;
    }
  }
  return '';
};

function classify429OrQuotaError(params: {
  lowerMessage: string;
  rpcInfo: ParsedGoogleRpcError | null;
  retryAfterMs?: number;
  providerStatus?: number;
}): GeminiProviderError {
  const { lowerMessage, rpcInfo, retryAfterMs, providerStatus } = params;
  const effectiveRetryAfterMs = retryAfterMs ?? rpcInfo?.retryDelayMs;

  const hasPerMinuteHint =
    Boolean(rpcInfo?.hasPerMinuteQuotaViolation) ||
    lowerMessage.includes('per minute') ||
    lowerMessage.includes('requests per minute') ||
    lowerMessage.includes('tokens per minute');

  // Hard quota exhaustion (daily limit, zero limit, explicit insufficient/exhausted quota)
  // is never retryable even if a RetryInfo field is present.
  const hardQuotaExhausted =
    Boolean(rpcInfo?.hasDailyOrZeroQuotaViolation) ||
    lowerMessage.includes('quota exhausted') ||
    lowerMessage.includes('insufficient quota') ||
    lowerMessage.includes('daily limit') ||
    lowerMessage.includes('per day') ||
    lowerMessage.includes('limit: 0');

  if (hardQuotaExhausted) {
    return new GeminiProviderError(
      'AI_QUOTA_EXCEEDED',
      'Gemini AI usage quota has been exhausted. Please enter details manually or contact an administrator.',
      {
        statusCode: 429,
        category: 'QUOTA_EXHAUSTED',
        retryable: false,
        fallbackEligible: false,
        providerStatus,
      },
    );
  }

  // Google's 429 RESOURCE_EXHAUSTED responses often include generic "exceeded your current quota /
  // plan and billing" boilerplate even for temporary per-minute (RPM/TPM) rate limits that carry
  // a PerMinute QuotaFailure violation. Treat explicit per-minute / transient rate-limit hints as
  // retryable RATE_LIMITED; treat generic billing/quota boilerplate without per-minute hints as
  // non-retryable QUOTA_EXHAUSTED.
  const hasGenericQuotaBoilerplate =
    lowerMessage.includes('exceeded your current quota') ||
    lowerMessage.includes('billing') ||
    lowerMessage.includes('plan and billing');

  const explicitTransientRateLimit =
    hasPerMinuteHint ||
    lowerMessage.includes('rate limit') ||
    lowerMessage.includes('rate_limit') ||
    lowerMessage.includes('too many requests') ||
    lowerMessage.includes('temporarily throttled') ||
    lowerMessage.includes('try again in') ||
    (effectiveRetryAfterMs !== undefined && !hasGenericQuotaBoilerplate);

  if (explicitTransientRateLimit) {
    return new GeminiProviderError(
      'AI_RATE_LIMITED',
      'Gemini AI rate limit reached. Please wait a moment and try again.',
      {
        statusCode: 429,
        category: 'RATE_LIMITED',
        retryable: true,
        fallbackEligible: false,
        providerStatus,
        retryAfterMs: effectiveRetryAfterMs,
      },
    );
  }

  if (hasGenericQuotaBoilerplate) {
    return new GeminiProviderError(
      'AI_QUOTA_EXCEEDED',
      'Gemini AI usage quota has been exhausted. Please enter details manually or contact an administrator.',
      {
        statusCode: 429,
        category: 'QUOTA_EXHAUSTED',
        retryable: false,
        fallbackEligible: false,
        providerStatus,
      },
    );
  }

  // Default 429 / RESOURCE_EXHAUSTED without transient rate-limit hints -> treat conservatively as quota exhaustion (no retry)
  return new GeminiProviderError(
    'AI_QUOTA_EXCEEDED',
    'Gemini AI usage quota has been reached. Please enter details manually or contact an administrator.',
    {
      statusCode: 429,
      category: 'QUOTA_EXHAUSTED',
      retryable: false,
      fallbackEligible: false,
      providerStatus,
    },
  );
}

/**
 * Classifies and sanitizes raw Gemini SDK, HTTP, or network errors into a
 * predictable GeminiProviderError with structured internal error categories.
 * Raw error messages, payloads, headers, and credentials are never propagated
 * to callers or logs.
 */
export const classifyAndSanitizeGeminiError = (
  error: unknown,
  options?: {
    timedOut?: boolean;
    cancelled?: boolean;
    retryAfterHeader?: string | null;
    providerStatusFallback?: number;
    nowMs?: number;
  },
): GeminiProviderError => {
  if (error instanceof GeminiProviderError) {
    return error;
  }

  if (options?.cancelled) {
    return new GeminiProviderError('AI_TIMEOUT', 'Gemini AI request was cancelled', {
      statusCode: 504,
      category: 'REQUEST_TIMEOUT',
      terminationReason: 'CLIENT_CANCELLED',
      retryable: false,
      fallbackEligible: false,
    });
  }

  if (options?.timedOut) {
    return new GeminiProviderError(
      'AI_TIMEOUT',
      'Gemini AI request timed out. Please try again.',
      {
        statusCode: 504,
        category: 'REQUEST_TIMEOUT',
        terminationReason: 'ATTEMPT_TIMEOUT',
        retryable: false,
        fallbackEligible: false,
      },
    );
  }

  const errorName = extractErrorName(error);
  if (errorName === 'AbortError' || errorName === 'TimeoutError') {
    return new GeminiProviderError(
      'AI_TIMEOUT',
      'Gemini AI request timed out. Please try again.',
      {
        statusCode: 504,
        category: 'REQUEST_TIMEOUT',
        terminationReason: errorName === 'AbortError' ? 'CLIENT_CANCELLED' : 'ATTEMPT_TIMEOUT',
        retryable: false,
        fallbackEligible: false,
      },
    );
  }

  const nowMs = options?.nowMs ?? Date.now();
  const rawMessage = extractRawMessage(error);
  const lowerMessage = rawMessage.toLowerCase();
  const rpcInfo = parseGoogleRpcErrorBody(rawMessage);
  const retryAfterMs =
    extractRetryAfterFromError(error, options?.retryAfterHeader, nowMs) ??
    rpcInfo?.retryDelayMs;

  const providerStatus =
    extractNumericStatus(error) ??
    (typeof options?.providerStatusFallback === 'number' &&
    Number.isInteger(options.providerStatusFallback) &&
    options.providerStatusFallback >= 100 &&
    options.providerStatusFallback <= 599
      ? options.providerStatusFallback
      : undefined);
  if (providerStatus !== undefined) {
    if (providerStatus === 401 || providerStatus === 403) {
      return new GeminiProviderError(
        'AI_AUTH_ERROR',
        'Gemini AI authentication or permission failed on the server. Please contact an administrator.',
        {
          statusCode: 502,
          category: 'AUTHENTICATION_ERROR',
          retryable: false,
          fallbackEligible: false,
          providerStatus,
          configError: true,
        },
      );
    }

    if (providerStatus === 429) {
      return classify429OrQuotaError({
        lowerMessage,
        rpcInfo,
        retryAfterMs,
        providerStatus,
      });
    }

    if (providerStatus === 404) {
      return new GeminiProviderError(
        'AI_MODEL_UNAVAILABLE',
        'Configured Gemini AI model is unavailable or unsupported. Please contact an administrator to review server AI settings.',
        {
          statusCode: 503,
          category: 'MODEL_UNAVAILABLE',
          retryable: false,
          fallbackEligible: false,
          providerStatus,
          invalidModelConfig: true,
          configError: true,
        },
      );
    }

    if (providerStatus === 400 || providerStatus === 422) {
      return new GeminiProviderError(
        'AI_PROVIDER_ERROR',
        'Gemini AI could not process this request payload. Please check the entered medicine details or photos.',
        {
          statusCode: 502,
          category: 'INVALID_REQUEST',
          terminationReason: 'PROVIDER_INVALID_REQUEST',
          retryable: false,
          fallbackEligible: false,
          providerStatus,
        },
      );
    }

    if (providerStatus === 503) {
      return new GeminiProviderError(
        'AI_MODEL_UNAVAILABLE',
        'Gemini AI model is temporarily overloaded. Please wait a moment and try again.',
        {
          statusCode: 503,
          category: 'MODEL_UNAVAILABLE',
          retryable: true,
          fallbackEligible: true,
          providerStatus,
          retryAfterMs,
        },
      );
    }

    if (providerStatus === 408 || providerStatus === 504) {
      return new GeminiProviderError(
        'AI_TIMEOUT',
        'Gemini AI request timed out upstream. Please try again.',
        {
          statusCode: 504,
          category: 'REQUEST_TIMEOUT',
          terminationReason: 'PROVIDER_TIMEOUT',
          retryable: true,
          fallbackEligible: true,
          providerStatus,
          retryAfterMs,
        },
      );
    }

    if (providerStatus >= 500 && providerStatus <= 599) {
      return new GeminiProviderError(
        'AI_PROVIDER_ERROR',
        'Gemini AI experienced a temporary server error. Please try again shortly.',
        {
          statusCode: 502,
          category: 'MODEL_UNAVAILABLE',
          retryable: true,
          fallbackEligible: true,
          providerStatus,
          retryAfterMs,
        },
      );
    }

    if (providerStatus >= 400 && providerStatus <= 499) {
      return new GeminiProviderError(
        'AI_PROVIDER_ERROR',
        'Gemini AI request could not be processed. Please verify the input and try again.',
        {
          statusCode: 502,
          category: 'INVALID_REQUEST',
          retryable: false,
          fallbackEligible: false,
          providerStatus,
        },
      );
    }
  }

  const errorCodes = extractErrorCodes(error);
  if (errorCodes.some((code) => TRANSIENT_NETWORK_CODES.has(code))) {
    return new GeminiProviderError(
      'AI_NETWORK_ERROR',
      'Temporary network issue while contacting Gemini AI. Please try again.',
      {
        statusCode: 503,
        category: 'NETWORK_ERROR',
        retryable: true,
        fallbackEligible: false,
      },
    );
  }

  if (
    rpcInfo?.errorReason === 'API_KEY_INVALID' ||
    lowerMessage.includes('api_key_invalid') ||
    lowerMessage.includes('api key not valid') ||
    lowerMessage.includes('invalid api key') ||
    lowerMessage.includes('unauthenticated') ||
    lowerMessage.includes('permission_denied') ||
    lowerMessage.includes('permission denied')
  ) {
    return new GeminiProviderError(
      'AI_AUTH_ERROR',
      'Gemini AI authentication or permission failed on the server. Please contact an administrator.',
      {
        statusCode: 502,
        category: 'AUTHENTICATION_ERROR',
        retryable: false,
        fallbackEligible: false,
        configError: true,
      },
    );
  }

  if (
    lowerMessage.includes('resource_exhausted') ||
    lowerMessage.includes('quota') ||
    lowerMessage.includes('rate limit') ||
    lowerMessage.includes('too many requests')
  ) {
    return classify429OrQuotaError({
      lowerMessage,
      rpcInfo,
      retryAfterMs,
    });
  }

  if (
    lowerMessage.includes('not_found') ||
    lowerMessage.includes('model is not found') ||
    lowerMessage.includes('not found')
  ) {
    return new GeminiProviderError(
      'AI_MODEL_UNAVAILABLE',
      'Configured Gemini AI model is unavailable or unsupported. Please contact an administrator to review server AI settings.',
      {
        statusCode: 503,
        category: 'MODEL_UNAVAILABLE',
        retryable: false,
        fallbackEligible: false,
        invalidModelConfig: true,
        configError: true,
      },
    );
  }

  if (
    lowerMessage.includes('service unavailable') ||
    lowerMessage.includes('overloaded') ||
    lowerMessage.includes('unavailable')
  ) {
    return new GeminiProviderError(
      'AI_MODEL_UNAVAILABLE',
      'Gemini AI model is temporarily overloaded. Please wait a moment and try again.',
      {
        statusCode: 503,
        category: 'MODEL_UNAVAILABLE',
        retryable: true,
        fallbackEligible: true,
        retryAfterMs,
      },
    );
  }

  if (
    lowerMessage.includes('invalid_argument') ||
    lowerMessage.includes('invalid argument')
  ) {
    return new GeminiProviderError(
      'AI_PROVIDER_ERROR',
      'Gemini AI could not process this request payload. Please check the entered medicine details or photos.',
      {
        statusCode: 502,
        category: 'INVALID_REQUEST',
        retryable: false,
        fallbackEligible: false,
      },
    );
  }

  if (
    lowerMessage.includes('fetch failed') ||
    lowerMessage.includes('network error') ||
    lowerMessage.includes('networkerror') ||
    lowerMessage.includes('socket hang up') ||
    lowerMessage.includes('econnreset') ||
    lowerMessage.includes('etimedout') ||
    lowerMessage.includes('enotfound') ||
    lowerMessage.includes('eai_again') ||
    lowerMessage.includes('econnrefused')
  ) {
    return new GeminiProviderError(
      'AI_NETWORK_ERROR',
      'Temporary network issue while contacting Gemini AI. Please try again.',
      {
        statusCode: 503,
        category: 'NETWORK_ERROR',
        retryable: true,
        fallbackEligible: false,
      },
    );
  }

  return new GeminiProviderError(
    'AI_PROVIDER_ERROR',
    'Gemini AI request could not be completed. Please try again or enter details manually.',
    {
      statusCode: 502,
      category: 'UNKNOWN_ERROR',
      terminationReason: 'UNKNOWN_ERROR',
      retryable: false,
      fallbackEligible: false,
    },
  );
};
