export const GEMINI_ERROR_CODES = [
  'AI_DISABLED',
  'AI_NOT_CONFIGURED',
  'AI_AUTH_ERROR',
  'AI_QUOTA_EXCEEDED',
  'AI_TIMEOUT',
  'AI_MODEL_UNAVAILABLE',
  'AI_NETWORK_ERROR',
  'AI_INVALID_RESPONSE',
  'AI_PROVIDER_ERROR',
] as const;

export type GeminiErrorCode = (typeof GEMINI_ERROR_CODES)[number];

export interface GeminiProviderErrorOptions {
  statusCode: number;
  retryable?: boolean;
  providerStatus?: number;
}

export class GeminiProviderError extends Error {
  public readonly code: GeminiErrorCode;
  public readonly statusCode: number;
  public readonly retryable: boolean;
  public readonly providerStatus?: number;

  constructor(
    code: GeminiErrorCode,
    message: string,
    options: GeminiProviderErrorOptions,
  ) {
    super(message);
    this.name = 'GeminiProviderError';
    this.code = code;
    this.statusCode = options.statusCode;
    this.retryable = options.retryable ?? false;
    this.providerStatus = options.providerStatus;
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

const extractLowerMessage = (error: unknown): string => {
  if (error instanceof Error) {
    const causeMsg =
      error.cause instanceof Error ? ` ${error.cause.message}` : '';
    return `${error.message}${causeMsg}`.toLowerCase();
  }
  if (error && typeof error === 'object' && 'message' in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === 'string') {
      return msg.toLowerCase();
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

/**
 * Classifies and sanitizes raw Gemini SDK, HTTP, or network errors into a
 * predictable GeminiProviderError. Raw error messages, payloads, headers,
 * and credentials are never propagated to callers or logs.
 */
export const classifyAndSanitizeGeminiError = (
  error: unknown,
  options?: { timedOut?: boolean },
): GeminiProviderError => {
  if (error instanceof GeminiProviderError) {
    return error;
  }

  if (options?.timedOut) {
    return new GeminiProviderError('AI_TIMEOUT', 'Gemini AI request timed out', {
      statusCode: 504,
      retryable: false,
    });
  }

  const errorName = extractErrorName(error);
  if (errorName === 'AbortError' || errorName === 'TimeoutError') {
    return new GeminiProviderError('AI_TIMEOUT', 'Gemini AI request timed out', {
      statusCode: 504,
      retryable: false,
    });
  }

  const providerStatus = extractNumericStatus(error);
  if (providerStatus !== undefined) {
    if (providerStatus === 401 || providerStatus === 403) {
      return new GeminiProviderError(
        'AI_AUTH_ERROR',
        'Gemini AI provider authentication or permission failed',
        { statusCode: 502, retryable: false, providerStatus },
      );
    }

    if (providerStatus === 429) {
      return new GeminiProviderError(
        'AI_QUOTA_EXCEEDED',
        'Gemini AI provider quota or rate limit exceeded',
        { statusCode: 429, retryable: false, providerStatus },
      );
    }

    if (providerStatus === 404) {
      return new GeminiProviderError(
        'AI_MODEL_UNAVAILABLE',
        'Configured Gemini AI model is unavailable',
        { statusCode: 503, retryable: false, providerStatus },
      );
    }

    if (providerStatus === 503) {
      return new GeminiProviderError(
        'AI_MODEL_UNAVAILABLE',
        'Gemini AI service is temporarily unavailable',
        { statusCode: 503, retryable: true, providerStatus },
      );
    }

    if (providerStatus === 408 || providerStatus === 504) {
      return new GeminiProviderError(
        'AI_TIMEOUT',
        'Gemini AI request timed out',
        { statusCode: 504, retryable: false, providerStatus },
      );
    }

    return new GeminiProviderError(
      'AI_PROVIDER_ERROR',
      'Gemini AI provider request failed',
      { statusCode: 502, retryable: false, providerStatus },
    );
  }

  const errorCodes = extractErrorCodes(error);
  if (errorCodes.some((code) => TRANSIENT_NETWORK_CODES.has(code))) {
    return new GeminiProviderError(
      'AI_NETWORK_ERROR',
      'Transient network error while contacting Gemini AI provider',
      { statusCode: 503, retryable: true },
    );
  }

  const lowerMessage = extractLowerMessage(error);
  if (
    lowerMessage.includes('api_key_invalid') ||
    lowerMessage.includes('api key not valid') ||
    lowerMessage.includes('invalid api key') ||
    lowerMessage.includes('unauthenticated') ||
    lowerMessage.includes('permission_denied') ||
    lowerMessage.includes('permission denied')
  ) {
    return new GeminiProviderError(
      'AI_AUTH_ERROR',
      'Gemini AI provider authentication or permission failed',
      { statusCode: 502, retryable: false },
    );
  }

  if (
    lowerMessage.includes('resource_exhausted') ||
    lowerMessage.includes('quota') ||
    lowerMessage.includes('rate limit') ||
    lowerMessage.includes('too many requests')
  ) {
    return new GeminiProviderError(
      'AI_QUOTA_EXCEEDED',
      'Gemini AI provider quota or rate limit exceeded',
      { statusCode: 429, retryable: false },
    );
  }

  if (
    lowerMessage.includes('service unavailable') ||
    lowerMessage.includes('overloaded') ||
    lowerMessage.includes('unavailable')
  ) {
    return new GeminiProviderError(
      'AI_MODEL_UNAVAILABLE',
      'Gemini AI service is temporarily unavailable',
      { statusCode: 503, retryable: true },
    );
  }

  if (lowerMessage.includes('not_found') || lowerMessage.includes('not found')) {
    return new GeminiProviderError(
      'AI_MODEL_UNAVAILABLE',
      'Configured Gemini AI model is unavailable',
      { statusCode: 503, retryable: false },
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
      'Transient network error while contacting Gemini AI provider',
      { statusCode: 503, retryable: true },
    );
  }

  return new GeminiProviderError(
    'AI_PROVIDER_ERROR',
    'Gemini AI provider request failed',
    { statusCode: 502, retryable: false },
  );
};
