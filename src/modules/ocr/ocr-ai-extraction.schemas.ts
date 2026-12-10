import { z } from 'zod';
import {
  ALLOWED_ASSISTED_IMAGE_MIME_TYPES,
  MAX_ASSISTED_OCR_IMAGES,
} from './ocr-image-preprocess.service.js';

/* -------------------------------------------------------------------------- */
/* Shared Domain Enums (Aligned with Prisma Schema & Phase 2/3 OCR Types)     */
/* -------------------------------------------------------------------------- */

export const MEDICINE_FORMS = [
  'TABLET',
  'CAPSULE',
  'SYRUP',
  'LIQUID',
  'SUSPENSION',
  'OINTMENT',
  'CREAM',
  'GEL',
  'POWDER',
  'INJECTION',
  'DROPS',
  'SPRAY',
  'INHALER',
  'LOTION',
  'SOLUTION',
  'OTHER',
] as const;

export const MEDICINE_PACK_UNITS = [
  'TABLET',
  'CAPSULE',
  'ML',
  'MG',
  'G',
  'PIECE',
  'VIAL',
  'AMPULE',
  'BOTTLE',
  'TUBE',
  'SACHET',
  'OTHER',
] as const;

export const COMPOSITION_SALT_UNITS = [
  'MG',
  'MCG',
  'G',
  'ML',
  'IU',
  'PERCENT',
  'OTHER',
] as const;

export const AI_FIELD_CERTAINTIES = [
  'CLEAR',
  'UNCERTAIN',
  'UNREADABLE',
  'NOT_VISIBLE',
] as const;

export const AI_FIELD_STATUSES = [
  'FOUND',
  'NOT_FOUND',
  'UNREADABLE',
  'AMBIGUOUS',
  'CONFLICT',
] as const;

export const AI_EXTRACTION_FIELD_NAMES = [
  'medicineName',
  'compositionText',
  'strength',
  'dosageForm',
  'packQuantity',
  'packUnit',
  'batchNumber',
  'manufacturingDate',
  'expiryDate',
  'mrp',
  'manufacturer',
  'marketer',
] as const;

export type AiMedicineForm = (typeof MEDICINE_FORMS)[number];
export type AiMedicinePackUnit = (typeof MEDICINE_PACK_UNITS)[number];
export type AiCompositionSaltUnit = (typeof COMPOSITION_SALT_UNITS)[number];
export type AiFieldCertainty = (typeof AI_FIELD_CERTAINTIES)[number];
export type AiFieldStatus = (typeof AI_FIELD_STATUSES)[number];
export type AiExtractionFieldName = (typeof AI_EXTRACTION_FIELD_NAMES)[number];

/* -------------------------------------------------------------------------- */
/* HTTP Request Schema: POST /api/v1/ocr/extract-assisted                     */
/* -------------------------------------------------------------------------- */

export const assistedImageInputSchema = z
  .object({
    base64: z.string().trim().min(1, 'Image base64 data is required'),
    mimeType: z
      .string()
      .trim()
      .toLowerCase()
      .refine(
        (value) => (ALLOWED_ASSISTED_IMAGE_MIME_TYPES as readonly string[]).includes(value),
        {
          message: `mimeType must be one of: ${ALLOWED_ASSISTED_IMAGE_MIME_TYPES.join(', ')}`,
        },
      ),
    label: z.string().trim().max(100).optional(),
  })
  .strict();

export const extractAssistedRequestSchema = z
  .object({
    consentGranted: z.boolean({
      error: 'Explicit consentGranted boolean is required',
    }),
    images: z
      .array(assistedImageInputSchema)
      .min(1, 'At least 1 medicine packaging image is required')
      .max(
        MAX_ASSISTED_OCR_IMAGES,
        `At most ${MAX_ASSISTED_OCR_IMAGES} medicine packaging images are allowed`,
      ),
    localOcrText: z.string().max(32_000).optional(),
    localOcrByImage: z.array(z.string().max(12_000)).max(MAX_ASSISTED_OCR_IMAGES).optional(),
  })
  .strict();

export type ExtractAssistedRequestInput = z.infer<typeof extractAssistedRequestSchema>;

/* -------------------------------------------------------------------------- */
/* Strict Zod Schemas for Validating Gemini Structured Output                 */
/* -------------------------------------------------------------------------- */

const medicineFormSchema = z.enum(MEDICINE_FORMS);
const medicinePackUnitSchema = z.enum(MEDICINE_PACK_UNITS);
const compositionSaltUnitSchema = z.enum(COMPOSITION_SALT_UNITS);
const certaintySchema = z.enum(AI_FIELD_CERTAINTIES);
const fieldNameSchema = z.enum(AI_EXTRACTION_FIELD_NAMES);

function createAiFieldSchema<T extends z.ZodTypeAny>(valueSchema: T) {
  return z
    .object({
      value: valueSchema.nullable(),
      supportingText: z.string().max(2000).nullable(),
      sourceImageIndex: z.number().int().min(0).max(MAX_ASSISTED_OCR_IMAGES - 1).nullable(),
      certainty: certaintySchema,
      ambiguityNote: z.string().max(500).nullable(),
    })
    .strict();
}

export const aiStrengthComponentSchema = z
  .object({
    amount: z.number().finite().positive().max(1_000_000),
    unit: compositionSaltUnitSchema,
    rawUnit: z.string().trim().min(1).max(60),
    perAmount: z.number().finite().positive().max(100_000).nullable(),
    perUnit: compositionSaltUnitSchema.nullable(),
    rawPerUnit: z.string().trim().min(1).max(60).nullable(),
    formatted: z.string().trim().min(1).max(120),
  })
  .strict();

export const aiStrengthValueSchema = z
  .object({
    displayText: z.string().trim().min(1).max(300),
    components: z.array(aiStrengthComponentSchema).max(12),
  })
  .strict();

export const aiDosageFormValueSchema = z
  .object({
    form: medicineFormSchema,
    rawText: z.string().trim().min(1).max(120),
  })
  .strict();

export const aiPackUnitValueSchema = z
  .object({
    unit: medicinePackUnitSchema,
    rawUnit: z.string().trim().min(1).max(60),
  })
  .strict();

export const aiDateValueSchema = z
  .object({
    year: z.number().int().min(1970).max(2100),
    month: z.number().int().min(1).max(12),
    day: z.number().int().min(1).max(31).nullable(),
    precision: z.enum(['MONTH_YEAR', 'FULL_DATE']),
    normalized: z.string().trim().min(7).max(10),
    rawText: z.string().trim().min(1).max(80),
  })
  .strict();

export const aiMrpValueSchema = z
  .object({
    amount: z.number().finite().positive().max(1_000_000),
    currency: z.enum(['INR']).nullable(),
    currencySymbol: z.string().trim().min(1).max(10).nullable(),
    priceBasis: z.enum(['PER_PACK', 'PER_UNIT', 'UNKNOWN']),
    priceBasisText: z.string().trim().min(1).max(120).nullable(),
    formatted: z.string().trim().min(1).max(60),
  })
  .strict();

export const aiIngredientItemSchema = z
  .object({
    rawText: z.string().trim().min(1).max(300),
    name: z.string().trim().min(1).max(200),
    strengthText: z.string().trim().min(1).max(120).nullable(),
    amount: z.number().finite().positive().max(1_000_000).nullable(),
    unit: z.string().trim().min(1).max(60).nullable(),
    perAmount: z.number().finite().positive().max(100_000).nullable().optional(),
    perUnit: z.string().trim().min(1).max(60).nullable().optional(),
    isEquivalentExpression: z.boolean(),
    sourceImageIndex: z.number().int().min(0).max(MAX_ASSISTED_OCR_IMAGES - 1).nullable(),
  })
  .strict();

export const aiAmbiguitySchema = z
  .object({
    field: fieldNameSchema,
    reason: z.string().trim().min(1).max(500),
    candidates: z.array(z.string().trim().min(1).max(255)).max(10),
  })
  .strict();

export const aiConflictValueSchema = z
  .object({
    value: z.string().trim().min(1).max(255),
    sourceImageIndex: z.number().int().min(0).max(MAX_ASSISTED_OCR_IMAGES - 1).nullable(),
    supportingText: z.string().trim().min(1).max(500).nullable(),
  })
  .strict();

export const aiConflictSchema = z
  .object({
    field: fieldNameSchema,
    reason: z.string().trim().min(1).max(500),
    values: z.array(aiConflictValueSchema).max(10),
  })
  .strict();

export const geminiRawExtractionResponseSchema = z
  .object({
    medicineName: createAiFieldSchema(z.string().trim().min(1).max(255)),
    compositionText: createAiFieldSchema(z.string().trim().min(1).max(2000)),
    strength: createAiFieldSchema(aiStrengthValueSchema),
    dosageForm: createAiFieldSchema(aiDosageFormValueSchema),
    packQuantity: createAiFieldSchema(z.number().finite().positive().max(100_000)),
    packUnit: createAiFieldSchema(aiPackUnitValueSchema),
    batchNumber: createAiFieldSchema(z.string().trim().min(1).max(100)),
    manufacturingDate: createAiFieldSchema(aiDateValueSchema),
    expiryDate: createAiFieldSchema(aiDateValueSchema),
    mrp: createAiFieldSchema(aiMrpValueSchema),
    manufacturer: createAiFieldSchema(z.string().trim().min(1).max(255)),
    marketer: createAiFieldSchema(z.string().trim().min(1).max(255)),
    ingredients: z.array(aiIngredientItemSchema).max(20),
    ambiguities: z.array(aiAmbiguitySchema).max(20),
    conflicts: z.array(aiConflictSchema).max(20),
  })
  .strict();

export type GeminiRawExtractionResponse = z.infer<typeof geminiRawExtractionResponseSchema>;
export type AiStrengthComponent = z.infer<typeof aiStrengthComponentSchema>;
export type AiStrengthValue = z.infer<typeof aiStrengthValueSchema>;
export type AiDosageFormValue = z.infer<typeof aiDosageFormValueSchema>;
export type AiPackUnitValue = z.infer<typeof aiPackUnitValueSchema>;
export type AiDateValue = z.infer<typeof aiDateValueSchema>;
export type AiMrpValue = z.infer<typeof aiMrpValueSchema>;
export type AiIngredientItem = z.infer<typeof aiIngredientItemSchema>;
export type AiAmbiguity = z.infer<typeof aiAmbiguitySchema>;
export type AiConflict = z.infer<typeof aiConflictSchema>;

export interface AiExtractedField<T> {
  value: T | null;
  status?: AiFieldStatus;
  supportingText: string | null;
  sourceImageIndex: number | null;
  certainty: AiFieldCertainty;
  ambiguityNote: string | null;
  unavailableReason?: string | null;
}

/* -------------------------------------------------------------------------- */
/* Gemini responseJsonSchema (Standard JSON Schema Matching Zod Contract 1:1) */
/* -------------------------------------------------------------------------- */

function makeNullableFieldJsonSchema(valueJsonSchema: Record<string, unknown>, description: string) {
  return {
    type: 'object',
    description,
    additionalProperties: false,
    properties: {
      value: {
        anyOf: [valueJsonSchema, { type: 'null' }],
      },
      supportingText: {
        type: ['string', 'null'],
        description: 'Exact verbatim visible packaging text supporting the extracted value, or null.',
      },
      sourceImageIndex: {
        type: ['integer', 'null'],
        minimum: 0,
        maximum: MAX_ASSISTED_OCR_IMAGES - 1,
        description: '0-based index of the source photograph where this text appears, or null.',
      },
      certainty: {
        type: 'string',
        enum: [...AI_FIELD_CERTAINTIES],
        description: 'Categorical visibility certainty; never invent numeric percentages.',
      },
      ambiguityNote: {
        type: ['string', 'null'],
        description: 'Explanation of any uncertainty, blur, glare, or cross-photo conflict, or null.',
      },
    },
    required: ['value', 'supportingText', 'sourceImageIndex', 'certainty', 'ambiguityNote'],
  };
}

export const GEMINI_EXTRACTION_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    medicineName: makeNullableFieldJsonSchema(
      { type: 'string' },
      'Visible brand or medicine name printed on the foreground package.',
    ),
    compositionText: makeNullableFieldJsonSchema(
      { type: 'string' },
      'Verbatim visible composition/active ingredients text preserving Eq. to and biological/probiotic units.',
    ),
    strength: makeNullableFieldJsonSchema(
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          displayText: { type: 'string' },
          components: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                amount: { type: 'number' },
                unit: { type: 'string', enum: [...COMPOSITION_SALT_UNITS] },
                rawUnit: { type: 'string' },
                perAmount: { type: ['number', 'null'] },
                perUnit: { anyOf: [{ type: 'string', enum: [...COMPOSITION_SALT_UNITS] }, { type: 'null' }] },
                rawPerUnit: { type: ['string', 'null'] },
                formatted: { type: 'string' },
              },
              required: [
                'amount',
                'unit',
                'rawUnit',
                'perAmount',
                'perUnit',
                'rawPerUnit',
                'formatted',
              ],
            },
          },
        },
        required: ['displayText', 'components'],
      },
      'Drug strength expression and structured strength components (never pack size).',
    ),
    dosageForm: makeNullableFieldJsonSchema(
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          form: { type: 'string', enum: [...MEDICINE_FORMS] },
          rawText: { type: 'string' },
        },
        required: ['form', 'rawText'],
      },
      'Dosage form mapped to enum with verbatim rawText.',
    ),
    packQuantity: makeNullableFieldJsonSchema(
      { type: 'number' },
      'Numeric retail pack quantity (e.g., 10 in "10 Tablets" or 100 in "100 ml").',
    ),
    packUnit: makeNullableFieldJsonSchema(
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          unit: { type: 'string', enum: [...MEDICINE_PACK_UNITS] },
          rawUnit: { type: 'string' },
        },
        required: ['unit', 'rawUnit'],
      },
      'Pack unit mapped to enum with verbatim rawUnit.',
    ),
    batchNumber: makeNullableFieldJsonSchema(
      { type: 'string' },
      'Batch or lot number supported by visible batch label evidence.',
    ),
    manufacturingDate: makeNullableFieldJsonSchema(
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          year: { type: 'integer' },
          month: { type: 'integer' },
          day: { type: ['integer', 'null'] },
          precision: { type: 'string', enum: ['MONTH_YEAR', 'FULL_DATE'] },
          normalized: { type: 'string' },
          rawText: { type: 'string' },
        },
        required: ['year', 'month', 'day', 'precision', 'normalized', 'rawText'],
      },
      'Visible manufacturing date (MFG/MFD). Use day=null and precision=MONTH_YEAR if day is not printed.',
    ),
    expiryDate: makeNullableFieldJsonSchema(
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          year: { type: 'integer' },
          month: { type: 'integer' },
          day: { type: ['integer', 'null'] },
          precision: { type: 'string', enum: ['MONTH_YEAR', 'FULL_DATE'] },
          normalized: { type: 'string' },
          rawText: { type: 'string' },
        },
        required: ['year', 'month', 'day', 'precision', 'normalized', 'rawText'],
      },
      'Visible expiry date (EXP/Use Before). Never guess obscured digits or extrapolate from MFG.',
    ),
    mrp: makeNullableFieldJsonSchema(
      {
        type: 'object',
        additionalProperties: false,
        properties: {
          amount: { type: 'number' },
          currency: { anyOf: [{ type: 'string', enum: ['INR'] }, { type: 'null' }] },
          currencySymbol: { type: ['string', 'null'] },
          priceBasis: { type: 'string', enum: ['PER_PACK', 'PER_UNIT', 'UNKNOWN'] },
          priceBasisText: { type: ['string', 'null'] },
          formatted: { type: 'string' },
        },
        required: [
          'amount',
          'currency',
          'currencySymbol',
          'priceBasis',
          'priceBasisText',
          'formatted',
        ],
      },
      'Printed Maximum Retail Price (MRP) only; ignore PTR, PTS, discounts, and purchase rates.',
    ),
    manufacturer: makeNullableFieldJsonSchema(
      { type: 'string' },
      'Company explicitly identified as manufacturer (Mfd. by / Manufactured by).',
    ),
    marketer: makeNullableFieldJsonSchema(
      { type: 'string' },
      'Company separately identified as marketer (Marketed by).',
    ),
    ingredients: {
      type: 'array',
      description: 'Individual active ingredients listed in visible composition preserving exact count and biological/probiotic units.',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          rawText: { type: 'string' },
          name: { type: 'string' },
          strengthText: { type: ['string', 'null'] },
          amount: { type: ['number', 'null'] },
          unit: { type: ['string', 'null'] },
          perAmount: { type: ['number', 'null'] },
          perUnit: { type: ['string', 'null'] },
          isEquivalentExpression: { type: 'boolean' },
          sourceImageIndex: {
            type: ['integer', 'null'],
            minimum: 0,
            maximum: MAX_ASSISTED_OCR_IMAGES - 1,
          },
        },
        required: [
          'rawText',
          'name',
          'strengthText',
          'amount',
          'unit',
          'perAmount',
          'perUnit',
          'isEquivalentExpression',
          'sourceImageIndex',
        ],
      },
    },
    ambiguities: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          field: { type: 'string', enum: [...AI_EXTRACTION_FIELD_NAMES] },
          reason: { type: 'string' },
          candidates: { type: 'array', items: { type: 'string' } },
        },
        required: ['field', 'reason', 'candidates'],
      },
    },
    conflicts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          field: { type: 'string', enum: [...AI_EXTRACTION_FIELD_NAMES] },
          reason: { type: 'string' },
          values: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                value: { type: 'string' },
                sourceImageIndex: {
                  type: ['integer', 'null'],
                  minimum: 0,
                  maximum: MAX_ASSISTED_OCR_IMAGES - 1,
                },
                supportingText: { type: ['string', 'null'] },
              },
              required: ['value', 'sourceImageIndex', 'supportingText'],
            },
          },
        },
        required: ['field', 'reason', 'values'],
      },
    },
  },
  required: [
    'medicineName',
    'compositionText',
    'strength',
    'dosageForm',
    'packQuantity',
    'packUnit',
    'batchNumber',
    'manufacturingDate',
    'expiryDate',
    'mrp',
    'manufacturer',
    'marketer',
    'ingredients',
    'ambiguities',
    'conflicts',
  ],
};
