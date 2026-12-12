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

const nullableTrimmedText = (maxLen: number) =>
  z.preprocess((val) => {
    if (val === null || val === undefined) return null;
    if (typeof val !== 'string') return val;
    const trimmed = val.trim();
    if (!trimmed) return null;
    return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 3).trimEnd()}...` : trimmed;
  }, z.string().min(1).max(maxLen).nullable());

export const compactGeminiMedicineResearchSchema = z
  .object({
    matchedProductSummary: nullableTrimmedText(500),
    formulationMatchStatus: z.enum([
      'EXACT_MATCH',
      'COMPOSITION_ONLY_MATCH',
      'UNCERTAIN',
      'MISMATCH',
    ]),
    verificationNote: nullableTrimmedText(800),
    sourceCategory: z.enum(RESEARCH_SOURCE_CATEGORIES),
    shortDescription: nullableTrimmedText(2000),
    uses: nullableTrimmedText(4000),
    recommendedAgeGroup: nullableTrimmedText(500),
    routeOfAdministration: nullableTrimmedText(200),
    dosageInformation: nullableTrimmedText(4000),
    precautions: nullableTrimmedText(4000),
    warnings: nullableTrimmedText(4000),
    contraindications: nullableTrimmedText(4000),
    commonAdverseEffects: nullableTrimmedText(4000),
    dosAndDonts: nullableTrimmedText(4000),
    storageInstructions: nullableTrimmedText(1500),
    prescriptionStatus: z.preprocess(
      (val) => {
        if (val === null || val === undefined) return null;
        if (typeof val === 'string' && val.trim() === '') return null;
        return val;
      },
      z.enum(['RX_REQUIRED', 'OTC', 'UNCERTAIN']).nullable(),
    ),
    supportingSourceUrls: z.preprocess(
      (val) =>
        Array.isArray(val)
          ? val
              .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
              .map((u) => u.trim().slice(0, 2048))
              .slice(0, 10)
          : [],
      z.array(z.string().min(1).max(2048)).max(10),
    ),
    fieldFlags: z.preprocess(
      (val) => (Array.isArray(val) ? val.slice(0, 20) : []),
      z.array(compactResearchFieldFlagSchema).max(20),
    ),
    sourceDisagreements: z.preprocess(
      (val) => (Array.isArray(val) ? val.slice(0, 20) : []),
      z
        .array(
          z
            .object({
              field: z.string().trim().min(1).max(100),
              summary: z.string().trim().min(1).max(800),
            })
            .strict(),
        )
        .max(20),
    ),
    overallDisclaimer: z.preprocess(
      (val) =>
        typeof val === 'string' && val.trim().length > 0
          ? val.trim().slice(0, 1000)
          : 'Reference information only. Verify against official prescribing information.',
      z.string().min(1).max(1000),
    ),
  })
  .strict();

export type CompactGeminiMedicineResearch = z.infer<
  typeof compactGeminiMedicineResearchSchema
>;

/**
 * Field-isolated resilient parser for compact Gemini research responses.
 * If one optional field is malformed (wrong type / invalid enum / unexpected extra key),
 * only that field is nulled rather than discarding all other valid grounded fields.
 */
export function parseCompactGeminiResearchResilient(
  input: unknown,
): { success: true; data: CompactGeminiMedicineResearch; sanitizedFields: string[] } | { success: false } {
  const strictResult = compactGeminiMedicineResearchSchema.safeParse(input);
  if (strictResult.success) {
    return { success: true, data: strictResult.data, sanitizedFields: [] };
  }

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { success: false };
  }

  const obj = input as Record<string, unknown>;
  const validMatchStatuses = new Set(['EXACT_MATCH', 'COMPOSITION_ONLY_MATCH', 'UNCERTAIN', 'MISMATCH']);
  const validSourceCategories = new Set<string>(RESEARCH_SOURCE_CATEGORIES);
  const validRxStatuses = new Set(['RX_REQUIRED', 'OTC', 'UNCERTAIN']);

  const formulationMatchStatus =
    typeof obj.formulationMatchStatus === 'string' && validMatchStatuses.has(obj.formulationMatchStatus)
      ? (obj.formulationMatchStatus as CompactGeminiMedicineResearch['formulationMatchStatus'])
      : null;

  // Require at least a valid formulationMatchStatus or sourceCategory plus at least one known clinical key
  const clinicalKeys = [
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
  ];
  const hasAnyClinicalKey = clinicalKeys.some((k) => k in obj);
  if (!formulationMatchStatus || !hasAnyClinicalKey) {
    return { success: false };
  }

  const sanitizedFields: string[] = [];
  const cleanStr = (key: string, maxLen: number): string | null => {
    const val = obj[key];
    if (val === null || val === undefined) return null;
    if (typeof val !== 'string') {
      sanitizedFields.push(key);
      return null;
    }
    const trimmed = val.trim();
    if (!trimmed) return null;
    return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen - 3).trimEnd()}...` : trimmed;
  };

  let prescriptionStatus: CompactGeminiMedicineResearch['prescriptionStatus'] = null;
  if (typeof obj.prescriptionStatus === 'string' && validRxStatuses.has(obj.prescriptionStatus.trim())) {
    prescriptionStatus = obj.prescriptionStatus.trim() as CompactGeminiMedicineResearch['prescriptionStatus'];
  } else if (obj.prescriptionStatus !== null && obj.prescriptionStatus !== undefined && obj.prescriptionStatus !== '') {
    sanitizedFields.push('prescriptionStatus');
  }

  const sourceCategory =
    typeof obj.sourceCategory === 'string' && validSourceCategories.has(obj.sourceCategory)
      ? (obj.sourceCategory as CompactGeminiMedicineResearch['sourceCategory'])
      : 'UNKNOWN';

  const fieldFlags: CompactGeminiMedicineResearch['fieldFlags'] = [];
  if (Array.isArray(obj.fieldFlags)) {
    for (const item of obj.fieldFlags.slice(0, 20)) {
      const parsedFlag = compactResearchFieldFlagSchema.safeParse(item);
      if (parsedFlag.success) {
        fieldFlags.push(parsedFlag.data);
      } else {
        sanitizedFields.push('fieldFlags');
      }
    }
  }

  const sourceDisagreements: CompactGeminiMedicineResearch['sourceDisagreements'] = [];
  if (Array.isArray(obj.sourceDisagreements)) {
    for (const item of obj.sourceDisagreements.slice(0, 20)) {
      if (
        item &&
        typeof item === 'object' &&
        typeof (item as Record<string, unknown>).field === 'string' &&
        typeof (item as Record<string, unknown>).summary === 'string'
      ) {
        const f = ((item as Record<string, unknown>).field as string).trim().slice(0, 100);
        const s = ((item as Record<string, unknown>).summary as string).trim().slice(0, 800);
        if (f && s) {
          sourceDisagreements.push({ field: f, summary: s });
        }
      }
    }
  }

  const supportingSourceUrls = Array.isArray(obj.supportingSourceUrls)
    ? obj.supportingSourceUrls
        .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
        .map((u) => u.trim().slice(0, 2048))
        .slice(0, 10)
    : [];

  const candidate: CompactGeminiMedicineResearch = {
    matchedProductSummary: cleanStr('matchedProductSummary', 500),
    formulationMatchStatus,
    verificationNote: cleanStr('verificationNote', 800),
    sourceCategory,
    shortDescription: cleanStr('shortDescription', 2000),
    uses: cleanStr('uses', 4000),
    recommendedAgeGroup: cleanStr('recommendedAgeGroup', 500),
    routeOfAdministration: cleanStr('routeOfAdministration', 200),
    dosageInformation: cleanStr('dosageInformation', 4000),
    precautions: cleanStr('precautions', 4000),
    warnings: cleanStr('warnings', 4000),
    contraindications: cleanStr('contraindications', 4000),
    commonAdverseEffects: cleanStr('commonAdverseEffects', 4000),
    dosAndDonts: cleanStr('dosAndDonts', 4000),
    storageInstructions: cleanStr('storageInstructions', 1500),
    prescriptionStatus,
    supportingSourceUrls,
    fieldFlags,
    sourceDisagreements,
    overallDisclaimer:
      cleanStr('overallDisclaimer', 1000) ??
      'Reference information only. Verify against official prescribing information.',
  };

  return { success: true, data: candidate, sanitizedFields };
}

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
