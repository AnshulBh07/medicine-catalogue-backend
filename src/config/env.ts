import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const requestedEnvironment =
  process.env.NODE_ENV === 'production'
    ? 'production'
    : process.env.NODE_ENV === 'test'
      ? 'test'
      : 'development';

if (requestedEnvironment !== 'test') {
  // Load from both serverRoot and process.cwd() to support various execution contexts (systemd, workspace root, server dir)
  const envPaths = [
    path.join(serverRoot, `.env.${requestedEnvironment}`),
    path.join(serverRoot, '.env'),
    path.join(process.cwd(), `.env.${requestedEnvironment}`),
    path.join(process.cwd(), '.env'),
  ];
  for (const envPath of envPaths) {
    dotenv.config({ path: envPath });
  }
}

const defaultDevCorsOrigins = 'http://localhost:8081,http://127.0.0.1:8081';

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_GEMINI_TIMEOUT_MS = 15_000;
export const DEFAULT_GEMINI_MAX_CONCURRENT = 2;
export const DEFAULT_GEMINI_MAX_RETRIES = 2;
export const DEFAULT_GEMINI_RETRY_BASE_DELAY_MS = 500;
export const DEFAULT_GEMINI_REQUEST_DEADLINE_MS = 30_000;
export const DEFAULT_GEMINI_CONCURRENCY_WAIT_MS = 3_000;

const emptyStringToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

const booleanFlagSchema = (defaultValue: boolean) =>
  z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((value, ctx) => {
      if (value === undefined) {
        return defaultValue;
      }
      if (typeof value === 'boolean') {
        return value;
      }
      const normalized = value.trim().toLowerCase();
      if (normalized === '' || normalized === 'false' || normalized === '0') {
        return false;
      }
      if (normalized === 'true' || normalized === '1') {
        return true;
      }
      ctx.addIssue({
        code: 'custom',
        message: 'must be a boolean ("true" or "false")',
      });
      return z.NEVER;
    });

export const environmentSchema = z
  .object({
    NODE_ENV: z
      .enum(['development', 'production', 'test'])
      .default(requestedEnvironment),
    PORT: z.coerce.number().int().positive().default(3000),
    HOST: z.string().trim().optional(),
    DATABASE_URL: z
      .string()
      .min(1, 'DATABASE_URL is required'),
    JWT_SECRET: z
      .string()
      .min(32, 'JWT_SECRET must be at least 32 characters long'),
    JWT_EXPIRES_IN: z
      .string()
      .min(1, 'JWT_EXPIRES_IN is required')
      .default('7d'),
    CORS_ORIGINS: z
      .string()
      .optional(),
    R2_ACCOUNT_ID: z.string().trim().optional(),
    R2_ACCESS_KEY_ID: z.string().trim().optional(),
    R2_SECRET_ACCESS_KEY: z.string().trim().optional(),
    R2_BUCKET_NAME: z.string().trim().optional(),
    R2_ENDPOINT: z.string().trim().optional(),
    R2_PUBLIC_URL: z.string().trim().optional(),
    GEMINI_OCR_ENABLED: booleanFlagSchema(false),
    GEMINI_API_KEY: z.preprocess(emptyStringToUndefined, z.string().trim().optional()),
    OPENFDA_API_KEY: z.preprocess(emptyStringToUndefined, z.string().trim().optional()),
    GEMINI_MODEL: z.preprocess(
      emptyStringToUndefined,
      z.string().trim().min(1, 'GEMINI_MODEL must not be empty').default(DEFAULT_GEMINI_MODEL),
    ),
    GEMINI_FALLBACK_MODEL: z.preprocess(
      emptyStringToUndefined,
      z.string().trim().min(1, 'GEMINI_FALLBACK_MODEL must not be empty').optional(),
    ),
    GEMINI_TIMEOUT_MS: z.preprocess(
      emptyStringToUndefined,
      z.coerce
        .number()
        .int('GEMINI_TIMEOUT_MS must be an integer')
        .min(100, 'GEMINI_TIMEOUT_MS must be at least 100ms')
        .max(120_000, 'GEMINI_TIMEOUT_MS must not exceed 120000ms')
        .default(DEFAULT_GEMINI_TIMEOUT_MS),
    ),
    GEMINI_REQUEST_DEADLINE_MS: z.preprocess(
      emptyStringToUndefined,
      z.coerce
        .number()
        .int('GEMINI_REQUEST_DEADLINE_MS must be an integer')
        .min(100, 'GEMINI_REQUEST_DEADLINE_MS must be at least 100ms')
        .max(180_000, 'GEMINI_REQUEST_DEADLINE_MS must not exceed 180000ms')
        .default(DEFAULT_GEMINI_REQUEST_DEADLINE_MS),
    ),
    GEMINI_MAX_RETRIES: z.preprocess(
      emptyStringToUndefined,
      z.coerce
        .number()
        .int('GEMINI_MAX_RETRIES must be an integer')
        .min(0, 'GEMINI_MAX_RETRIES must be at least 0')
        .max(5, 'GEMINI_MAX_RETRIES must not exceed 5')
        .default(DEFAULT_GEMINI_MAX_RETRIES),
    ),
    GEMINI_RETRY_BASE_DELAY_MS: z.preprocess(
      emptyStringToUndefined,
      z.coerce
        .number()
        .int('GEMINI_RETRY_BASE_DELAY_MS must be an integer')
        .min(0, 'GEMINI_RETRY_BASE_DELAY_MS must be at least 0ms')
        .max(30_000, 'GEMINI_RETRY_BASE_DELAY_MS must not exceed 30000ms')
        .default(DEFAULT_GEMINI_RETRY_BASE_DELAY_MS),
    ),
    GEMINI_MAX_CONCURRENT: z.preprocess(
      emptyStringToUndefined,
      z.coerce
        .number()
        .int('GEMINI_MAX_CONCURRENT must be an integer')
        .min(1, 'GEMINI_MAX_CONCURRENT must be at least 1')
        .max(20, 'GEMINI_MAX_CONCURRENT must not exceed 20')
        .default(DEFAULT_GEMINI_MAX_CONCURRENT),
    ),
    GEMINI_CONCURRENCY_WAIT_MS: z.preprocess(
      emptyStringToUndefined,
      z.coerce
        .number()
        .int('GEMINI_CONCURRENCY_WAIT_MS must be an integer')
        .min(0, 'GEMINI_CONCURRENCY_WAIT_MS must be at least 0ms')
        .max(30_000, 'GEMINI_CONCURRENCY_WAIT_MS must not exceed 30000ms')
        .default(DEFAULT_GEMINI_CONCURRENCY_WAIT_MS),
    ),
  })
  .superRefine((data, ctx) => {
    if (data.GEMINI_OCR_ENABLED && !data.GEMINI_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['GEMINI_API_KEY'],
        message: 'GEMINI_API_KEY is required when GEMINI_OCR_ENABLED is true',
      });
    }
  })
  .transform((data) => {
    const rawCors =
      data.CORS_ORIGINS !== undefined
        ? data.CORS_ORIGINS
        : data.NODE_ENV === 'production'
          ? ''
          : defaultDevCorsOrigins;
    return {
      ...data,
      CORS_ORIGINS: rawCors
        .split(',')
        .map((origin) => origin.trim())
        .filter((origin) => origin.length > 0),
      HOST: data.HOST || (data.NODE_ENV === 'production' ? '127.0.0.1' : '0.0.0.0'),
    };
  });

export const parseEnvironment = (raw: Record<string, unknown> = process.env) => {
  const payload = {
    NODE_ENV: raw.NODE_ENV,
    PORT: raw.PORT,
    HOST: raw.HOST,
    DATABASE_URL: raw.DATABASE_URL,
    JWT_SECRET: raw.JWT_SECRET,
    JWT_EXPIRES_IN: raw.JWT_EXPIRES_IN,
    CORS_ORIGINS: raw.CORS_ORIGINS ?? raw.CORS_ORIGIN,
    R2_ACCOUNT_ID:
      raw.R2_ACCOUNT_ID ??
      raw.CLOUDFLARE_ACCOUNT_ID ??
      raw.CF_ACCOUNT_ID ??
      raw.ACCOUNT_ID,
    R2_ACCESS_KEY_ID:
      raw.R2_ACCESS_KEY_ID ??
      raw.CLOUDFLARE_ACCESS_KEY_ID ??
      raw.AWS_ACCESS_KEY_ID ??
      raw.CF_ACCESS_KEY_ID ??
      raw.R2_ACCESS_KEY,
    R2_SECRET_ACCESS_KEY:
      raw.R2_SECRET_ACCESS_KEY ??
      raw.CLOUDFLARE_SECRET_ACCESS_KEY ??
      raw.AWS_SECRET_ACCESS_KEY ??
      raw.CF_SECRET_ACCESS_KEY ??
      raw.R2_SECRET_KEY,
    R2_BUCKET_NAME:
      raw.R2_BUCKET_NAME ??
      raw.CLOUDFLARE_BUCKET_NAME ??
      raw.CF_BUCKET_NAME ??
      raw.R2_BUCKET ??
      raw.BUCKET_NAME,
    R2_ENDPOINT:
      raw.R2_ENDPOINT ??
      raw.CLOUDFLARE_ENDPOINT ??
      raw.CF_ENDPOINT ??
      raw.R2_S3_ENDPOINT,
    R2_PUBLIC_URL:
      raw.R2_PUBLIC_URL ??
      raw.CLOUDFLARE_PUBLIC_URL ??
      raw.CF_PUBLIC_URL ??
      raw.R2_CUSTOM_DOMAIN ??
      raw.R2_PUBLIC_DOMAIN ??
      raw.IMAGE_BASE_URL ??
      raw.PUBLIC_IMAGE_URL ??
      raw.PUBLIC_URL,
    GEMINI_OCR_ENABLED: raw.GEMINI_OCR_ENABLED,
    GEMINI_API_KEY: raw.GEMINI_API_KEY,
    OPENFDA_API_KEY: raw.OPENFDA_API_KEY,
    GEMINI_MODEL: raw.GEMINI_MODEL,
    GEMINI_FALLBACK_MODEL: raw.GEMINI_FALLBACK_MODEL,
    GEMINI_TIMEOUT_MS: raw.GEMINI_TIMEOUT_MS,
    GEMINI_REQUEST_DEADLINE_MS: raw.GEMINI_REQUEST_DEADLINE_MS,
    GEMINI_MAX_RETRIES: raw.GEMINI_MAX_RETRIES,
    GEMINI_RETRY_BASE_DELAY_MS: raw.GEMINI_RETRY_BASE_DELAY_MS,
    GEMINI_MAX_CONCURRENT: raw.GEMINI_MAX_CONCURRENT,
    GEMINI_CONCURRENCY_WAIT_MS: raw.GEMINI_CONCURRENCY_WAIT_MS,
  };

  const parsed = environmentSchema.safeParse(payload);
  if (!parsed.success) {
    const errorDetails = parsed.error.issues
      .map((issue) => {
        const field = issue.path.join('.') || 'Configuration';
        return ` - ${field}: ${issue.message}`;
      })
      .join('\n');

    console.error(`[CONFIG ERROR] Invalid environment configuration:\n${errorDetails}`);
    throw new Error(`Invalid environment configuration:\n${errorDetails}`);
  }

  return parsed.data;
};

export const env = parseEnvironment();
export type Environment = typeof env;
