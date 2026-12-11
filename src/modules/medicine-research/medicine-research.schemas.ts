import { z } from 'zod';
import { MEDICINE_FORMS } from '../ocr/ocr-ai-extraction.schemas.js';

export const RESEARCH_FIELD_STATUSES = [
  'FOUND',
  'NOT_FOUND',
  'UNCERTAIN',
  'CONFLICT',
  'UNAVAILABLE',
] as const;

export const RESEARCH_SOURCE_CATEGORIES = [
  'MANUFACTURER_OFFICIAL',
  'REGULATORY',
  'MEDICAL_REFERENCE',
  'GENERAL_REFERENCE',
  'UNKNOWN',
] as const;

export type ResearchFieldStatus = (typeof RESEARCH_FIELD_STATUSES)[number];
export type ResearchSourceCategory = (typeof RESEARCH_SOURCE_CATEGORIES)[number];

/* -------------------------------------------------------------------------- */
/* HTTP Request Schema: POST /api/v1/medicine-research/lookup                 */
/* Strictly medicine identity fields only — zero user or business data.       */
/* -------------------------------------------------------------------------- */

export const medicineResearchSaltInputSchema = z
  .object({
    saltId: z.string().trim().min(1).max(100).nullable().optional(),
    name: z.string().trim().min(1).max(200),
    amount: z.number().finite().positive().max(1_000_000).nullable().optional(),
    unit: z.string().trim().min(1).max(60).nullable().optional(),
    perAmount: z.number().finite().positive().max(1_000_000).nullable().optional(),
    perUnit: z.string().trim().min(1).max(60).nullable().optional(),
  })
  .strict();

export const medicineResearchRequestSchema = z
  .object({
    brandName: z.string().trim().max(255).nullable().optional(),
    manufacturerName: z.string().trim().max(255).nullable().optional(),
    dosageForm: z.enum(MEDICINE_FORMS).nullable().optional(),
    routeOfAdministration: z.string().trim().max(100).nullable().optional(),
    concentrationBasis: z.string().trim().max(100).nullable().optional(),
    packSizeText: z.string().trim().max(100).nullable().optional(),
    strengthText: z.string().trim().max(200).nullable().optional(),
    salts: z.array(medicineResearchSaltInputSchema).max(20).optional(),
    bypassCache: z.boolean().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const hasBrand = Boolean(data.brandName && data.brandName.trim().length > 0);
    const hasSalts = Boolean(
      data.salts && data.salts.some((s) => s.name && s.name.trim().length > 0),
    );
    if (!hasBrand && !hasSalts) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['salts'],
        message: 'Provide active composition salts or a medicine brand name to run research.',
      });
    }
  });

export type MedicineResearchRequestInput = z.infer<typeof medicineResearchRequestSchema>;

/* -------------------------------------------------------------------------- */
/* Strict Zod Schema for Gemini Grounded Research Structured Output           */
/* -------------------------------------------------------------------------- */

function createResearchFieldSchema<T extends z.ZodTypeAny>(valueSchema: T) {
  return z
    .object({
      value: valueSchema.nullable(),
      status: z.enum(RESEARCH_FIELD_STATUSES),
      sourceCategory: z.enum(RESEARCH_SOURCE_CATEGORIES),
      supportingSourceTitles: z.array(z.string().trim().min(1).max(300)).max(10),
      supportingSourceUrls: z.array(z.string().trim().min(1).max(2048)).max(10),
      conflictNote: z.string().trim().max(800).nullable(),
      safetyNote: z.string().trim().max(800).nullable(),
    })
    .strict();
}

export interface RawResearchField<T> {
  value: T | null;
  status: ResearchFieldStatus;
  sourceCategory: ResearchSourceCategory;
  supportingSourceTitles: string[];
  supportingSourceUrls: string[];
  conflictNote: string | null;
  safetyNote: string | null;
}

export const geminiRawMedicineResearchSchema = z
  .object({
    identityVerification: z
      .object({
        matchedProductSummary: z.string().trim().max(500).nullable(),
        formulationMatchStatus: z.enum([
          'EXACT_MATCH',
          'COMPOSITION_ONLY_MATCH',
          'UNCERTAIN',
          'MISMATCH',
        ]),
        verificationNote: z.string().trim().max(800).nullable(),
      })
      .strict(),
    fields: z
      .object({
        shortDescription: createResearchFieldSchema(z.string().trim().min(1).max(2000)),
        uses: createResearchFieldSchema(z.string().trim().min(1).max(4000)),
        recommendedAgeGroup: createResearchFieldSchema(z.string().trim().min(1).max(100)),
        routeOfAdministration: createResearchFieldSchema(z.string().trim().min(1).max(200)),
        dosageInformation: createResearchFieldSchema(z.string().trim().min(1).max(4000)),
        precautions: createResearchFieldSchema(z.string().trim().min(1).max(4000)),
        warnings: createResearchFieldSchema(z.string().trim().min(1).max(4000)),
        contraindications: createResearchFieldSchema(z.string().trim().min(1).max(4000)),
        commonAdverseEffects: createResearchFieldSchema(z.string().trim().min(1).max(4000)),
        dosAndDonts: createResearchFieldSchema(z.string().trim().min(1).max(4000)),
        storageInstructions: createResearchFieldSchema(z.string().trim().min(1).max(1500)),
        prescriptionStatus: createResearchFieldSchema(
          z.enum(['RX_REQUIRED', 'OTC', 'UNCERTAIN']),
        ),
      })
      .strict(),
    sourceDisagreements: z
      .array(
        z
          .object({
            field: z.string().trim().min(1).max(100),
            summary: z.string().trim().min(1).max(800),
          })
          .strict(),
      )
      .max(20),
    overallDisclaimer: z.string().trim().min(1).max(1000),
  })
  .strict();

export type GeminiRawMedicineResearch = z.infer<typeof geminiRawMedicineResearchSchema>;

/* -------------------------------------------------------------------------- */
/* Compact Gemini Wire Schema (Avoids Gemini FSM State-Limit 400 Errors)      */
/* Validated strictly with Zod and expanded to GeminiRawMedicineResearch.     */
/* -------------------------------------------------------------------------- */

export const compactResearchFieldFlagSchema = z
  .object({
    field: z.string().trim().min(1).max(100),
    status: z.enum(['UNCERTAIN', 'CONFLICT', 'UNAVAILABLE', 'NOT_FOUND']),
    conflictNote: z.string().trim().max(800).nullable(),
    safetyNote: z.string().trim().max(800).nullable(),
  })
  .strict();

export const compactGeminiMedicineResearchSchema = z
  .object({
    matchedProductSummary: z.string().trim().max(500).nullable(),
    formulationMatchStatus: z.enum([
      'EXACT_MATCH',
      'COMPOSITION_ONLY_MATCH',
      'UNCERTAIN',
      'MISMATCH',
    ]),
    verificationNote: z.string().trim().max(800).nullable(),
    sourceCategory: z.enum(RESEARCH_SOURCE_CATEGORIES),
    shortDescription: z.string().trim().min(1).max(2000).nullable(),
    uses: z.string().trim().min(1).max(4000).nullable(),
    recommendedAgeGroup: z.string().trim().min(1).max(100).nullable(),
    routeOfAdministration: z.string().trim().min(1).max(200).nullable(),
    dosageInformation: z.string().trim().min(1).max(4000).nullable(),
    precautions: z.string().trim().min(1).max(4000).nullable(),
    warnings: z.string().trim().min(1).max(4000).nullable(),
    contraindications: z.string().trim().min(1).max(4000).nullable(),
    commonAdverseEffects: z.string().trim().min(1).max(4000).nullable(),
    dosAndDonts: z.string().trim().min(1).max(4000).nullable(),
    storageInstructions: z.string().trim().min(1).max(1500).nullable(),
    prescriptionStatus: z.enum(['RX_REQUIRED', 'OTC', 'UNCERTAIN']).nullable(),
    supportingSourceUrls: z.array(z.string().trim().min(1).max(2048)).max(10),
    fieldFlags: z.array(compactResearchFieldFlagSchema).max(20),
    sourceDisagreements: z
      .array(
        z
          .object({
            field: z.string().trim().min(1).max(100),
            summary: z.string().trim().min(1).max(800),
          })
          .strict(),
      )
      .max(20),
    overallDisclaimer: z.string().trim().min(1).max(1000),
  })
  .strict();

export type CompactGeminiMedicineResearch = z.infer<
  typeof compactGeminiMedicineResearchSchema
>;

export function expandCompactResearchToRaw(
  compact: CompactGeminiMedicineResearch,
  fallbackSourceTitles: string[] = [],
  fallbackSourceUrls: string[] = [],
): GeminiRawMedicineResearch {
  const flagMap = new Map(
    compact.fieldFlags.map((f) => [f.field.trim().toLowerCase(), f]),
  );
  const urls =
    compact.supportingSourceUrls.length > 0
      ? compact.supportingSourceUrls
      : fallbackSourceUrls;

  const wrap = <T extends string>(
    fieldName: string,
    value: T | null,
  ): RawResearchField<T> => {
    const flag = flagMap.get(fieldName.toLowerCase());
    if (value === null) {
      return {
        value: null,
        status: flag?.status ?? 'UNAVAILABLE',
        sourceCategory: compact.sourceCategory,
        supportingSourceTitles: fallbackSourceTitles,
        supportingSourceUrls: urls,
        conflictNote: flag?.conflictNote ?? null,
        safetyNote: flag?.safetyNote ?? null,
      };
    }
    return {
      value,
      status: flag?.status ?? 'FOUND',
      sourceCategory: compact.sourceCategory,
      supportingSourceTitles: fallbackSourceTitles,
      supportingSourceUrls: urls,
      conflictNote: flag?.conflictNote ?? null,
      safetyNote: flag?.safetyNote ?? null,
    };
  };

  return {
    identityVerification: {
      matchedProductSummary: compact.matchedProductSummary,
      formulationMatchStatus: compact.formulationMatchStatus,
      verificationNote: compact.verificationNote,
    },
    fields: {
      shortDescription: wrap('shortDescription', compact.shortDescription),
      uses: wrap('uses', compact.uses),
      recommendedAgeGroup: wrap('recommendedAgeGroup', compact.recommendedAgeGroup),
      routeOfAdministration: wrap('routeOfAdministration', compact.routeOfAdministration),
      dosageInformation: wrap('dosageInformation', compact.dosageInformation),
      precautions: wrap('precautions', compact.precautions),
      warnings: wrap('warnings', compact.warnings),
      contraindications: wrap('contraindications', compact.contraindications),
      commonAdverseEffects: wrap('commonAdverseEffects', compact.commonAdverseEffects),
      dosAndDonts: wrap('dosAndDonts', compact.dosAndDonts),
      storageInstructions: wrap('storageInstructions', compact.storageInstructions),
      prescriptionStatus: wrap('prescriptionStatus', compact.prescriptionStatus),
    },
    sourceDisagreements: compact.sourceDisagreements,
    overallDisclaimer: compact.overallDisclaimer,
  };
}

export const GEMINI_MEDICINE_RESEARCH_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    matchedProductSummary: { type: ['string', 'null'] },
    formulationMatchStatus: {
      type: 'string',
      enum: ['EXACT_MATCH', 'COMPOSITION_ONLY_MATCH', 'UNCERTAIN', 'MISMATCH'],
    },
    verificationNote: { type: ['string', 'null'] },
    sourceCategory: {
      type: 'string',
      enum: [...RESEARCH_SOURCE_CATEGORIES],
    },
    shortDescription: { type: ['string', 'null'] },
    uses: { type: ['string', 'null'] },
    recommendedAgeGroup: { type: ['string', 'null'] },
    routeOfAdministration: { type: ['string', 'null'] },
    dosageInformation: { type: ['string', 'null'] },
    precautions: { type: ['string', 'null'] },
    warnings: { type: ['string', 'null'] },
    contraindications: { type: ['string', 'null'] },
    commonAdverseEffects: { type: ['string', 'null'] },
    dosAndDonts: { type: ['string', 'null'] },
    storageInstructions: { type: ['string', 'null'] },
    prescriptionStatus: {
      type: ['string', 'null'],
      enum: ['RX_REQUIRED', 'OTC', 'UNCERTAIN', null],
    },
    supportingSourceUrls: {
      type: 'array',
      items: { type: 'string' },
    },
    fieldFlags: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          field: { type: 'string' },
          status: {
            type: 'string',
            enum: ['UNCERTAIN', 'CONFLICT', 'UNAVAILABLE', 'NOT_FOUND'],
          },
          conflictNote: { type: ['string', 'null'] },
          safetyNote: { type: ['string', 'null'] },
        },
        required: ['field', 'status', 'conflictNote', 'safetyNote'],
      },
    },
    sourceDisagreements: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          field: { type: 'string' },
          summary: { type: 'string' },
        },
        required: ['field', 'summary'],
      },
    },
    overallDisclaimer: { type: 'string' },
  },
  required: [
    'matchedProductSummary',
    'formulationMatchStatus',
    'verificationNote',
    'sourceCategory',
    'shortDescription',
    'uses',
    'recommendedAgeGroup',
    'routeOfAdministration',
    'dosageInformation',
    'precautions',
    'warnings',
    'contraindications',
    'commonAdverseEffects',
    'dosAndDonts',
    'storageInstructions',
    'prescriptionStatus',
    'supportingSourceUrls',
    'fieldFlags',
    'sourceDisagreements',
    'overallDisclaimer',
  ],
};
