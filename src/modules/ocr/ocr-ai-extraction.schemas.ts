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

export const PACKAGING_DOCUMENT_TYPES = [
  'MEDICINE_PACKAGING',
  'MEDICINE_LABEL',
  'PURCHASE_INVOICE',
  'UNRECOGNIZED',
] as const;

export const DOCUMENT_CLASSIFICATION_CONFIDENCE = ['HIGH', 'MEDIUM', 'LOW'] as const;

export const PACKAGING_CONTAINER_TYPES = [
  'BOTTLE',
  'STRIP',
  'BLISTER',
  'VIAL',
  'AMPOULE',
  'TUBE',
  'SACHET',
  'CARTON',
  'JAR',
  'DROPPER',
  'INHALER',
  'SPRAY_BOTTLE',
  'OTHER',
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

export const AI_EXTENDED_EXTRACTION_FIELD_NAMES = [
  'genericName',
  'containerType',
  'routeOfAdministration',
  'concentrationBasis',
  'storageInstructions',
  'scheduleWarning',
  'prescriptionRequired',
  'mfgLicenseNumber',
  'dosageDirectionsPrinted',
  'safetyCautionsPrinted',
] as const;

export type PackagingDocumentType = (typeof PACKAGING_DOCUMENT_TYPES)[number];
export type DocumentClassificationConfidence = (typeof DOCUMENT_CLASSIFICATION_CONFIDENCE)[number];
export type PackagingContainerType = (typeof PACKAGING_CONTAINER_TYPES)[number];
export type AiMedicineForm = (typeof MEDICINE_FORMS)[number];
export type AiMedicinePackUnit = (typeof MEDICINE_PACK_UNITS)[number];
export type AiCompositionSaltUnit = (typeof COMPOSITION_SALT_UNITS)[number];
export type AiFieldCertainty = (typeof AI_FIELD_CERTAINTIES)[number];
export type AiFieldStatus = (typeof AI_FIELD_STATUSES)[number];
export type AiExtractionFieldName = (typeof AI_EXTRACTION_FIELD_NAMES)[number];
export type AiExtendedExtractionFieldName = (typeof AI_EXTENDED_EXTRACTION_FIELD_NAMES)[number];
export type AiAnyExtractionFieldName = AiExtractionFieldName | AiExtendedExtractionFieldName;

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

export const aiDocumentClassificationSchema = z
  .object({
    documentType: z.enum(PACKAGING_DOCUMENT_TYPES),
    confidence: z.enum(DOCUMENT_CLASSIFICATION_CONFIDENCE),
    reason: z.string().trim().min(1).max(500),
    detectedIndicators: z.array(z.string().trim().min(1).max(120)).max(10),
  })
  .strict();

export const aiContainerTypeValueSchema = z
  .object({
    container: z.enum(PACKAGING_CONTAINER_TYPES),
    rawText: z.string().trim().min(1).max(120),
  })
  .strict();

export const aiConcentrationBasisValueSchema = z
  .object({
    rawText: z.string().trim().min(1).max(160),
    perAmount: z.number().finite().positive().max(100_000),
    perUnit: compositionSaltUnitSchema,
    rawPerUnit: z.string().trim().min(1).max(60),
  })
  .strict();

export const geminiRawExtractionResponseSchema = z
  .object({
    documentClassification: aiDocumentClassificationSchema.optional(),
    medicineName: createAiFieldSchema(z.string().trim().min(1).max(255)),
    genericName: createAiFieldSchema(z.string().trim().min(1).max(300)).optional(),
    compositionText: createAiFieldSchema(z.string().trim().min(1).max(2000)),
    strength: createAiFieldSchema(aiStrengthValueSchema),
    dosageForm: createAiFieldSchema(aiDosageFormValueSchema),
    containerType: createAiFieldSchema(aiContainerTypeValueSchema).optional(),
    routeOfAdministration: createAiFieldSchema(z.string().trim().min(1).max(120)).optional(),
    concentrationBasis: createAiFieldSchema(aiConcentrationBasisValueSchema).optional(),
    packQuantity: createAiFieldSchema(z.number().finite().positive().max(100_000)),
    packUnit: createAiFieldSchema(aiPackUnitValueSchema),
    batchNumber: createAiFieldSchema(z.string().trim().min(1).max(100)),
    manufacturingDate: createAiFieldSchema(aiDateValueSchema),
    expiryDate: createAiFieldSchema(aiDateValueSchema),
    mrp: createAiFieldSchema(aiMrpValueSchema),
    manufacturer: createAiFieldSchema(z.string().trim().min(1).max(255)),
    marketer: createAiFieldSchema(z.string().trim().min(1).max(255)),
    storageInstructions: createAiFieldSchema(z.string().trim().min(1).max(1500)).optional(),
    scheduleWarning: createAiFieldSchema(z.string().trim().min(1).max(200)).optional(),
    prescriptionRequired: createAiFieldSchema(z.boolean()).optional(),
    mfgLicenseNumber: createAiFieldSchema(z.string().trim().min(1).max(200)).optional(),
    dosageDirectionsPrinted: createAiFieldSchema(z.string().trim().min(1).max(1000)).optional(),
    safetyCautionsPrinted: createAiFieldSchema(z.string().trim().min(1).max(1000)).optional(),
    ingredients: z.array(aiIngredientItemSchema).max(20),
    ambiguities: z.array(aiAmbiguitySchema).max(20),
    conflicts: z.array(aiConflictSchema).max(20),
  })
  .strict();

export type AiDocumentClassification = z.infer<typeof aiDocumentClassificationSchema>;
export type AiContainerTypeValue = z.infer<typeof aiContainerTypeValueSchema>;
export type AiConcentrationBasisValue = z.infer<typeof aiConcentrationBasisValueSchema>;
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
/* Compact Gemini Wire Schema (Avoids Gemini FSM State-Limit 400 Errors)      */
/* Validated strictly with Zod and expanded to GeminiRawExtractionResponse.   */
/* -------------------------------------------------------------------------- */

export const compactPackagingFieldMetaSchema = z
  .object({
    field: z.string().trim().min(1).max(60),
    certainty: certaintySchema,
    sourceImageIndex: z.number().int().min(0).max(MAX_ASSISTED_OCR_IMAGES - 1).nullable(),
    supportingText: z.string().max(1000).nullable(),
    ambiguityNote: z.string().max(500).nullable(),
  })
  .strict();

export const compactGeminiPackagingResponseSchema = z
  .object({
    documentType: z.enum(PACKAGING_DOCUMENT_TYPES),
    documentConfidence: z.enum(DOCUMENT_CLASSIFICATION_CONFIDENCE),
    documentReason: z.string().trim().min(1).max(500),
    documentIndicators: z.array(z.string().trim().min(1).max(120)).max(10),
    medicineName: z.string().trim().min(1).max(255).nullable(),
    genericName: z.string().trim().min(1).max(300).nullable(),
    compositionText: z.string().trim().min(1).max(2000).nullable(),
    strengthDisplayText: z.string().trim().min(1).max(300).nullable(),
    dosageForm: medicineFormSchema.nullable(),
    dosageFormRawText: z.string().trim().min(1).max(120).nullable(),
    containerType: z.enum(PACKAGING_CONTAINER_TYPES).nullable(),
    containerTypeRawText: z.string().trim().min(1).max(120).nullable(),
    routeOfAdministration: z.string().trim().min(1).max(120).nullable(),
    concentrationBasisRawText: z.string().trim().min(1).max(160).nullable(),
    concentrationPerAmount: z.number().finite().positive().max(100_000).nullable(),
    concentrationPerUnit: z.string().trim().min(1).max(60).nullable(),
    packQuantity: z.number().finite().positive().max(100_000).nullable(),
    packUnit: medicinePackUnitSchema.nullable(),
    packUnitRawText: z.string().trim().min(1).max(60).nullable(),
    batchNumber: z.string().trim().min(1).max(100).nullable(),
    manufacturingDateRaw: z.string().trim().min(1).max(80).nullable(),
    manufacturingDateNormalized: z.string().trim().min(7).max(10).nullable(),
    expiryDateRaw: z.string().trim().min(1).max(80).nullable(),
    expiryDateNormalized: z.string().trim().min(7).max(10).nullable(),
    mrpAmount: z.number().finite().positive().max(1_000_000).nullable(),
    mrpCurrency: z.enum(['INR']).nullable(),
    mrpCurrencySymbol: z.string().trim().min(1).max(10).nullable(),
    mrpPriceBasis: z.enum(['PER_PACK', 'PER_UNIT', 'UNKNOWN']).nullable(),
    mrpPriceBasisText: z.string().trim().min(1).max(120).nullable(),
    manufacturer: z.string().trim().min(1).max(255).nullable(),
    marketer: z.string().trim().min(1).max(255).nullable(),
    storageInstructions: z.string().trim().min(1).max(1500).nullable(),
    scheduleWarning: z.string().trim().min(1).max(200).nullable(),
    prescriptionRequired: z.boolean().nullable(),
    mfgLicenseNumber: z.string().trim().min(1).max(200).nullable(),
    dosageDirectionsPrinted: z.string().trim().min(1).max(1000).nullable(),
    safetyCautionsPrinted: z.string().trim().min(1).max(1000).nullable(),
    ingredients: z.array(aiIngredientItemSchema).max(20),
    fieldMeta: z.array(compactPackagingFieldMetaSchema).max(30),
    ambiguities: z.array(aiAmbiguitySchema).max(20),
    conflicts: z.array(aiConflictSchema).max(20),
  })
  .strict();

export type CompactGeminiPackagingResponse = z.infer<typeof compactGeminiPackagingResponseSchema>;

function mapCompactUnitToSaltUnit(rawUnit: string | null | undefined): AiCompositionSaltUnit {
  if (!rawUnit) return 'OTHER';
  const cleaned = rawUnit.trim().toLowerCase().replace(/\.$/, '');
  if (cleaned === 'mg') return 'MG';
  if (cleaned === 'mcg' || cleaned === 'µg' || cleaned === 'μg' || cleaned === 'ug') return 'MCG';
  if (cleaned === 'g' || cleaned === 'gm' || cleaned === 'gms' || cleaned === 'gram' || cleaned === 'grams') {
    return 'G';
  }
  if (cleaned === 'ml') return 'ML';
  if (cleaned === 'iu' || cleaned === 'i.u') return 'IU';
  if (cleaned === '%' || cleaned.startsWith('%') || cleaned === 'percent') return 'PERCENT';
  return 'OTHER';
}

function parseCompactPackagingDate(
  rawText: string | null,
  normalized: string | null,
): AiDateValue | null {
  if (!normalized && !rawText) return null;
  const candidate = (normalized ?? rawText ?? '').trim();
  const fullMatch = candidate.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (fullMatch) {
    const y = Number(fullMatch[1]);
    const m = Number(fullMatch[2]);
    const d = Number(fullMatch[3]);
    return {
      year: y,
      month: m,
      day: d,
      precision: 'FULL_DATE',
      normalized: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
      rawText: rawText ?? candidate,
    };
  }
  const ymMatch = candidate.match(/^(\d{4})-(\d{1,2})$/);
  if (ymMatch) {
    const y = Number(ymMatch[1]);
    const m = Number(ymMatch[2]);
    return {
      year: y,
      month: m,
      day: null,
      precision: 'MONTH_YEAR',
      normalized: `${y}-${String(m).padStart(2, '0')}`,
      rawText: rawText ?? candidate,
    };
  }
  const mySlash = candidate.match(/^(\d{1,2})[/-](\d{2,4})$/);
  if (mySlash) {
    const m = Number(mySlash[1]);
    const yRaw = Number(mySlash[2]);
    const y = yRaw < 100 ? 2000 + yRaw : yRaw;
    return {
      year: y,
      month: m,
      day: null,
      precision: 'MONTH_YEAR',
      normalized: `${y}-${String(m).padStart(2, '0')}`,
      rawText: rawText ?? candidate,
    };
  }
  return null;
}

/**
 * Expands the flat compact Gemini wire response into the canonical per-field
 * GeminiRawExtractionResponse contract while preserving exact evidence,
 * certainty, concentration ratios, and document classification.
 */
export function expandCompactPackagingToRaw(
  compact: CompactGeminiPackagingResponse,
): GeminiRawExtractionResponse {
  const metaMap = new Map(
    compact.fieldMeta.map((m) => [m.field.trim().toLowerCase(), m]),
  );

  const wrap = <T>(
    fieldName: string,
    value: T | null,
    defaultSupport: string | null,
  ): AiExtractedField<T> => {
    const meta = metaMap.get(fieldName.toLowerCase());
    if (meta) {
      return {
        value: meta.certainty === 'UNREADABLE' || meta.certainty === 'NOT_VISIBLE' ? null : value,
        supportingText: meta.supportingText ?? defaultSupport,
        sourceImageIndex: meta.sourceImageIndex,
        certainty: meta.certainty,
        ambiguityNote: meta.ambiguityNote,
      };
    }
    if (value === null) {
      return {
        value: null,
        supportingText: null,
        sourceImageIndex: null,
        certainty: 'NOT_VISIBLE',
        ambiguityNote: null,
      };
    }
    return {
      value,
      supportingText: defaultSupport,
      sourceImageIndex: 0,
      certainty: 'CLEAR',
      ambiguityNote: null,
    };
  };

  const concentrationBasisVal: AiConcentrationBasisValue | null =
    compact.concentrationBasisRawText &&
    compact.concentrationPerAmount !== null &&
    compact.concentrationPerUnit
      ? {
          rawText: compact.concentrationBasisRawText,
          perAmount: compact.concentrationPerAmount,
          perUnit: mapCompactUnitToSaltUnit(compact.concentrationPerUnit),
          rawPerUnit: compact.concentrationPerUnit,
        }
      : null;

  const strengthComponents: AiStrengthComponent[] = compact.ingredients
    .filter((ing) => ing.amount !== null && ing.unit !== null)
    .map((ing) => {
      const unit = mapCompactUnitToSaltUnit(ing.unit);
      const rawUnit = ing.unit!.trim();
      const perAmount = ing.perAmount ?? concentrationBasisVal?.perAmount ?? null;
      const rawPerUnit = ing.perUnit?.trim() ?? concentrationBasisVal?.rawPerUnit ?? null;
      const perUnit = rawPerUnit ? mapCompactUnitToSaltUnit(rawPerUnit) : null;
      const baseFormatted = ing.strengthText?.trim() || `${ing.amount} ${rawUnit}`;
      const formatted =
        perAmount !== null && rawPerUnit && !baseFormatted.includes('/')
          ? `${baseFormatted}/${perAmount === 1 ? '' : `${perAmount} `}${rawPerUnit}`
          : baseFormatted;
      return {
        amount: ing.amount!,
        unit,
        rawUnit,
        perAmount,
        perUnit,
        rawPerUnit,
        formatted,
      };
    });

  const strengthDisplay =
    compact.strengthDisplayText?.trim() ||
    (strengthComponents.length > 0
      ? strengthComponents.map((c) => c.formatted).join(' + ')
      : null);

  const strengthVal: AiStrengthValue | null = strengthDisplay
    ? {
        displayText: strengthDisplay,
        components: strengthComponents,
      }
    : null;

  const dosageFormVal: AiDosageFormValue | null = compact.dosageForm
    ? {
        form: compact.dosageForm,
        rawText: compact.dosageFormRawText?.trim() || compact.dosageForm,
      }
    : null;

  const containerVal: AiContainerTypeValue | null = compact.containerType
    ? {
        container: compact.containerType,
        rawText: compact.containerTypeRawText?.trim() || compact.containerType,
      }
    : null;

  const packUnitVal: AiPackUnitValue | null = compact.packUnit
    ? {
        unit: compact.packUnit,
        rawUnit: compact.packUnitRawText?.trim() || compact.packUnit,
      }
    : null;

  const mfgDateVal = parseCompactPackagingDate(
    compact.manufacturingDateRaw,
    compact.manufacturingDateNormalized,
  );
  const expDateVal = parseCompactPackagingDate(
    compact.expiryDateRaw,
    compact.expiryDateNormalized,
  );

  const mrpVal: AiMrpValue | null =
    compact.mrpAmount !== null
      ? {
          amount: compact.mrpAmount,
          currency: compact.mrpCurrency ?? 'INR',
          currencySymbol: compact.mrpCurrencySymbol ?? '₹',
          priceBasis: compact.mrpPriceBasis ?? 'UNKNOWN',
          priceBasisText: compact.mrpPriceBasisText,
          formatted: `${compact.mrpCurrencySymbol ?? '₹'} ${compact.mrpAmount.toFixed(2)}`,
        }
      : null;

  return {
    documentClassification: {
      documentType: compact.documentType,
      confidence: compact.documentConfidence,
      reason: compact.documentReason,
      detectedIndicators: compact.documentIndicators,
    },
    medicineName: wrap('medicineName', compact.medicineName, compact.medicineName),
    genericName: wrap('genericName', compact.genericName, compact.genericName),
    compositionText: wrap('compositionText', compact.compositionText, compact.compositionText),
    strength: wrap('strength', strengthVal, strengthDisplay),
    dosageForm: wrap('dosageForm', dosageFormVal, dosageFormVal?.rawText ?? null),
    containerType: wrap('containerType', containerVal, containerVal?.rawText ?? null),
    routeOfAdministration: wrap(
      'routeOfAdministration',
      compact.routeOfAdministration,
      compact.routeOfAdministration,
    ),
    concentrationBasis: wrap(
      'concentrationBasis',
      concentrationBasisVal,
      concentrationBasisVal?.rawText ?? null,
    ),
    packQuantity: wrap(
      'packQuantity',
      compact.packQuantity,
      compact.packQuantity !== null
        ? `${compact.packQuantity}${compact.packUnitRawText ? ` ${compact.packUnitRawText}` : ''}`
        : null,
    ),
    packUnit: wrap('packUnit', packUnitVal, packUnitVal?.rawUnit ?? null),
    batchNumber: wrap('batchNumber', compact.batchNumber, compact.batchNumber),
    manufacturingDate: wrap(
      'manufacturingDate',
      mfgDateVal,
      compact.manufacturingDateRaw ?? mfgDateVal?.normalized ?? null,
    ),
    expiryDate: wrap(
      'expiryDate',
      expDateVal,
      compact.expiryDateRaw ?? expDateVal?.normalized ?? null,
    ),
    mrp: wrap(
      'mrp',
      mrpVal,
      mrpVal ? `M.R.P. ${mrpVal.formatted}${mrpVal.priceBasisText ? ` ${mrpVal.priceBasisText}` : ''}` : null,
    ),
    manufacturer: wrap('manufacturer', compact.manufacturer, compact.manufacturer),
    marketer: wrap('marketer', compact.marketer, compact.marketer),
    storageInstructions: wrap(
      'storageInstructions',
      compact.storageInstructions,
      compact.storageInstructions,
    ),
    scheduleWarning: wrap('scheduleWarning', compact.scheduleWarning, compact.scheduleWarning),
    prescriptionRequired: wrap(
      'prescriptionRequired',
      compact.prescriptionRequired,
      compact.scheduleWarning ?? (compact.prescriptionRequired === true ? 'Rx' : null),
    ),
    mfgLicenseNumber: wrap('mfgLicenseNumber', compact.mfgLicenseNumber, compact.mfgLicenseNumber),
    dosageDirectionsPrinted: wrap(
      'dosageDirectionsPrinted',
      compact.dosageDirectionsPrinted,
      compact.dosageDirectionsPrinted,
    ),
    safetyCautionsPrinted: wrap(
      'safetyCautionsPrinted',
      compact.safetyCautionsPrinted,
      compact.safetyCautionsPrinted,
    ),
    ingredients: compact.ingredients,
    ambiguities: compact.ambiguities,
    conflicts: compact.conflicts,
  };
}

/* -------------------------------------------------------------------------- */
/* Gemini responseJsonSchema (Flat Compact Wire Schema — Zero FSM 400 Risk)   */
/* -------------------------------------------------------------------------- */

export const GEMINI_EXTRACTION_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    documentType: { type: 'string', enum: [...PACKAGING_DOCUMENT_TYPES] },
    documentConfidence: { type: 'string', enum: [...DOCUMENT_CLASSIFICATION_CONFIDENCE] },
    documentReason: { type: 'string' },
    documentIndicators: { type: 'array', items: { type: 'string' } },
    medicineName: { type: ['string', 'null'] },
    genericName: { type: ['string', 'null'] },
    compositionText: { type: ['string', 'null'] },
    strengthDisplayText: { type: ['string', 'null'] },
    dosageForm: { type: ['string', 'null'], enum: [...MEDICINE_FORMS, null] },
    dosageFormRawText: { type: ['string', 'null'] },
    containerType: { type: ['string', 'null'], enum: [...PACKAGING_CONTAINER_TYPES, null] },
    containerTypeRawText: { type: ['string', 'null'] },
    routeOfAdministration: { type: ['string', 'null'] },
    concentrationBasisRawText: { type: ['string', 'null'] },
    concentrationPerAmount: { type: ['number', 'null'] },
    concentrationPerUnit: { type: ['string', 'null'] },
    packQuantity: { type: ['number', 'null'] },
    packUnit: { type: ['string', 'null'], enum: [...MEDICINE_PACK_UNITS, null] },
    packUnitRawText: { type: ['string', 'null'] },
    batchNumber: { type: ['string', 'null'] },
    manufacturingDateRaw: { type: ['string', 'null'] },
    manufacturingDateNormalized: { type: ['string', 'null'] },
    expiryDateRaw: { type: ['string', 'null'] },
    expiryDateNormalized: { type: ['string', 'null'] },
    mrpAmount: { type: ['number', 'null'] },
    mrpCurrency: { type: ['string', 'null'], enum: ['INR', null] },
    mrpCurrencySymbol: { type: ['string', 'null'] },
    mrpPriceBasis: {
      type: ['string', 'null'],
      enum: ['PER_PACK', 'PER_UNIT', 'UNKNOWN', null],
    },
    mrpPriceBasisText: { type: ['string', 'null'] },
    manufacturer: { type: ['string', 'null'] },
    marketer: { type: ['string', 'null'] },
    storageInstructions: { type: ['string', 'null'] },
    scheduleWarning: { type: ['string', 'null'] },
    prescriptionRequired: { type: ['boolean', 'null'] },
    mfgLicenseNumber: { type: ['string', 'null'] },
    dosageDirectionsPrinted: { type: ['string', 'null'] },
    safetyCautionsPrinted: { type: ['string', 'null'] },
    ingredients: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          rawText: { type: 'string' },
          name: { type: 'string' },
          strengthText: { type: ['string', 'null'] },
          amount: { type: ['number', 'null'] },
          unit: { type: ['string', 'null'] },
          perAmount: { type: ['number', 'null'] },
          perUnit: { type: ['string', 'null'] },
          isEquivalentExpression: { type: 'boolean' },
          sourceImageIndex: { type: ['integer', 'null'] },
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
    fieldMeta: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          field: { type: 'string' },
          certainty: { type: 'string', enum: [...AI_FIELD_CERTAINTIES] },
          sourceImageIndex: { type: ['integer', 'null'] },
          supportingText: { type: ['string', 'null'] },
          ambiguityNote: { type: ['string', 'null'] },
        },
        required: ['field', 'certainty', 'sourceImageIndex', 'supportingText', 'ambiguityNote'],
      },
    },
    ambiguities: {
      type: 'array',
      items: {
        type: 'object',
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
        properties: {
          field: { type: 'string', enum: [...AI_EXTRACTION_FIELD_NAMES] },
          reason: { type: 'string' },
          values: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                value: { type: 'string' },
                sourceImageIndex: { type: ['integer', 'null'] },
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
    'documentType',
    'documentConfidence',
    'documentReason',
    'documentIndicators',
    'medicineName',
    'genericName',
    'compositionText',
    'strengthDisplayText',
    'dosageForm',
    'dosageFormRawText',
    'containerType',
    'containerTypeRawText',
    'routeOfAdministration',
    'concentrationBasisRawText',
    'concentrationPerAmount',
    'concentrationPerUnit',
    'packQuantity',
    'packUnit',
    'packUnitRawText',
    'batchNumber',
    'manufacturingDateRaw',
    'manufacturingDateNormalized',
    'expiryDateRaw',
    'expiryDateNormalized',
    'mrpAmount',
    'mrpCurrency',
    'mrpCurrencySymbol',
    'mrpPriceBasis',
    'mrpPriceBasisText',
    'manufacturer',
    'marketer',
    'storageInstructions',
    'scheduleWarning',
    'prescriptionRequired',
    'mfgLicenseNumber',
    'dosageDirectionsPrinted',
    'safetyCautionsPrinted',
    'ingredients',
    'fieldMeta',
    'ambiguities',
    'conflicts',
  ],
};
