import { Prisma } from '@prisma/client/index';
import { z } from 'zod';
import { isValidCalendarDateString } from './date.utils.js';

const STRICT_NUMBER_REGEX = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
const ISO_DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DATETIME_REGEX =
  /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;

export const parseStrictNumber = (val: unknown): unknown => {
  if (typeof val === 'number') {
    return val;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed.length === 0) {
      return Number.NaN;
    }
    if (STRICT_NUMBER_REGEX.test(trimmed)) {
      return Number(trimmed);
    }
    return Number.NaN;
  }
  return val;
};

export const strictNumber = () => z.preprocess(parseStrictNumber, z.number().finite());

export const hasMaxDecimals = (value: number, maxDecimals: number): boolean => {
  if (!Number.isFinite(value)) return false;
  const str = value.toString();
  if (str.includes('e') || str.includes('E')) {
    return Number(value.toFixed(maxDecimals)) === value;
  }
  const parts = str.split('.');
  return parts.length <= 1 || (parts[1] !== undefined && parts[1].length <= maxDecimals);
};

export const hasMaxTwoDecimals = (value: number): boolean => hasMaxDecimals(value, 2);
export const hasMaxThreeDecimals = (value: number): boolean => hasMaxDecimals(value, 3);

export const strictMoney = () =>
  z.preprocess(
    parseStrictNumber,
    z
      .number()
      .finite()
      .nonnegative()
      .max(9999999999.99)
      .refine(hasMaxTwoDecimals, {
        message: 'Value must have at most 2 decimal places',
      }),
  );

export const strictPercent = (label: string) =>
  z.preprocess(
    parseStrictNumber,
    z
      .number()
      .finite()
      .min(0)
      .max(100)
      .refine(hasMaxTwoDecimals, {
        message: `${label} must have at most 2 decimal places`,
      }),
  );

export const strictPackQuantity = () =>
  z.preprocess(
    parseStrictNumber,
    z
      .number()
      .finite()
      .positive()
      .max(99999999.99)
      .refine(hasMaxTwoDecimals, {
        message: 'Pack quantity must have at most 2 decimal places',
      }),
  );

export const optionalNullablePositiveInt = (label: string, max = 10_000) =>
  z.preprocess(
    (val) => (val === null || val === undefined ? val : parseStrictNumber(val)),
    z
      .number({ error: `${label} must be a positive whole number` })
      .finite(`${label} must be a positive whole number`)
      .int(`${label} must be a whole number`)
      .min(1, `${label} must be at least 1`)
      .max(max, `${label} cannot exceed ${max}`)
      .nullable()
      .optional(),
  );

export const strictStrengthAmount = () =>
  z.preprocess(
    parseStrictNumber,
    z
      .number()
      .finite()
      .min(0.001, 'Salt amount must be at least 0.001')
      .max(9999999.999, 'Salt amount exceeds maximum allowed value')
      .refine(hasMaxThreeDecimals, {
        message: 'Strength amount must have at most 3 decimal places',
      }),
  );

export const strictSalary = () =>
  z.preprocess(
    parseStrictNumber,
    z
      .number()
      .finite()
      .min(0)
      .max(10000000)
      .refine(hasMaxTwoDecimals, {
        message: 'Monthly salary must have at most 2 decimal places',
      }),
  );

export const strictWorkUnits = () =>
  z.preprocess(
    parseStrictNumber,
    z
      .number()
      .finite()
      .min(0)
      .max(10)
      .refine(hasMaxTwoDecimals, {
        message: 'Work units must have at most 2 decimal places',
      }),
  );

export const MAX_PAGINATION_PAGE = 10_000;

export const boundedPageQuery = () =>
  z.coerce.number().int().min(1).max(MAX_PAGINATION_PAGE).default(1).optional();

export const isValidDealDateString = (raw: string): boolean => {
  const trimmed = raw.trim();
  if (ISO_DATE_ONLY_REGEX.test(trimmed)) {
    return isValidCalendarDateString(trimmed);
  }
  const dtMatch = trimmed.match(ISO_DATETIME_REGEX);
  if (dtMatch && dtMatch[1]) {
    if (!isValidCalendarDateString(dtMatch[1])) {
      return false;
    }
    return !Number.isNaN(Date.parse(trimmed));
  }
  return false;
};

export const createBoundedJsonSchema = (maxDepth = 5): z.ZodType<Prisma.InputJsonValue> => {
  if (maxDepth <= 0) {
    return z.union([z.string().max(10000), z.number().finite(), z.boolean()]);
  }
  const child = createBoundedJsonSchema(maxDepth - 1);
  return z.union([
    z.string().max(10000),
    z.number().finite(),
    z.boolean(),
    z.array(child).max(100),
    z.record(z.string().max(255), child),
  ]);
};

export const boundedJsonValue: z.ZodType<Prisma.InputJsonValue> = createBoundedJsonSchema(5);
