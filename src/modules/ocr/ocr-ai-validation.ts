import {
  AI_EXTRACTION_FIELD_NAMES,
  type AiAmbiguity,
  type AiAnyExtractionFieldName,
  type AiCompositionSaltUnit,
  type AiConcentrationBasisValue,
  type AiConflict,
  type AiContainerTypeValue,
  type AiDateValue,
  type AiDocumentClassification,
  type AiDosageFormValue,
  type AiExtractedField,
  type AiExtractionFieldName,
  type AiFieldStatus,
  type AiIngredientItem,
  type AiMedicinePackUnit,
  type AiMrpValue,
  type AiPackUnitValue,
  type AiStrengthComponent,
  type AiStrengthValue,
  type GeminiRawExtractionResponse,
} from './ocr-ai-extraction.schemas.js';

export type AssistedExtractionStatus = 'EXTRACTED' | 'PARTIAL' | 'AMBIGUOUS' | 'EMPTY';

export interface DeterministicValidationIssue {
  field: AiAnyExtractionFieldName | 'ingredients' | 'documentClassification';
  code: string;
  message: string;
  sourceImageIndex?: number | null;
  supportingText?: string | null;
}

export interface ValidatedAiExtractionData {
  documentClassification: AiDocumentClassification;
  medicineName: AiExtractedField<string>;
  genericName: AiExtractedField<string>;
  compositionText: AiExtractedField<string>;
  ingredients: AiIngredientItem[];
  ingredientCount: number;
  strength: AiExtractedField<AiStrengthValue>;
  dosageForm: AiExtractedField<AiDosageFormValue>;
  containerType: AiExtractedField<AiContainerTypeValue>;
  routeOfAdministration: AiExtractedField<string>;
  concentrationBasis: AiExtractedField<AiConcentrationBasisValue>;
  packQuantity: AiExtractedField<number>;
  packUnit: AiExtractedField<AiPackUnitValue>;
  batchNumber: AiExtractedField<string>;
  manufacturingDate: AiExtractedField<AiDateValue>;
  expiryDate: AiExtractedField<AiDateValue>;
  mrp: AiExtractedField<AiMrpValue>;
  manufacturer: AiExtractedField<string>;
  marketer: AiExtractedField<string>;
  storageInstructions: AiExtractedField<string>;
  scheduleWarning: AiExtractedField<string>;
  prescriptionRequired: AiExtractedField<boolean>;
  mfgLicenseNumber: AiExtractedField<string>;
  dosageDirectionsPrinted: AiExtractedField<string>;
  safetyCautionsPrinted: AiExtractedField<string>;
}

export interface DeterministicValidationResult {
  extracted: ValidatedAiExtractionData;
  validationErrors: DeterministicValidationIssue[];
  ambiguities: AiAmbiguity[];
  conflicts: AiConflict[];
  missingFields: AiExtractionFieldName[];
  fieldsExtractedCount: number;
  status: AssistedExtractionStatus;
}

const BATCH_STOP_WORDS = new Set([
  'mfg',
  'mfd',
  'exp',
  'expiry',
  'mrp',
  'date',
  'no',
  'number',
  'lot',
  'batch',
  'rs',
  'inr',
]);

const NON_MRP_COMMERCIAL_PATTERN =
  /\b(?:ptr|pts|purchase\s+rate|net\s+rate|discount|disc\.?|gst|cgst|sgst|igst|net\s+amount|total\s+amount|grand\s+total)\b/i;

const EXPLICIT_MRP_PATTERN = /\b(?:m\.?\s*r\.?\s*p\.?|max(?:imum)?\.?\s*retail\s*price)\b/i;

const PACK_UNIT_ONLY_PATTERN =
  /^\d+(?:\.\d+)?\s*(?:tablets?|tabs?|capsules?|caps?|strips?|bottles?|vials?|ampoules?|ampules?|tubes?|sachets?|pieces?|pcs?)$/i;

const MANUFACTURER_LABEL_PATTERN = /\b(?:mfd\.?|mfg\.?|manufactured|made)\b/i;
const MARKETER_LABEL_PATTERN = /\b(?:marketed|mktd\.?|distributed)\s+by\b/i;

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function compareDates(a: AiDateValue, b: AiDateValue): number {
  if (a.year !== b.year) return a.year - b.year;
  if (a.month !== b.month) return a.month - b.month;
  if (a.day !== null && b.day !== null) return a.day - b.day;
  return 0;
}

const VALID_AI_CERTAINTIES = new Set(['CLEAR', 'UNCERTAIN', 'UNREADABLE', 'NOT_VISIBLE']);

function makeNotVisibleField<T>(): AiExtractedField<T> {
  return {
    value: null,
    status: 'NOT_FOUND',
    supportingText: null,
    sourceImageIndex: null,
    certainty: 'NOT_VISIBLE',
    ambiguityNote: null,
    unavailableReason: 'Field was not visible in the provided photograph(s).',
  };
}

function sanitizeBaseField<T>(
  fieldName: AiAnyExtractionFieldName,
  rawField: AiExtractedField<T>,
  imageCount: number,
  issues: DeterministicValidationIssue[],
): AiExtractedField<T> {
  const normalizedCertainty: AiExtractedField<T>['certainty'] = VALID_AI_CERTAINTIES.has(
    rawField.certainty,
  )
    ? rawField.certainty
    : 'UNCERTAIN';

  const field: AiExtractedField<T> = {
    value: rawField.value,
    supportingText: rawField.supportingText?.trim() || null,
    sourceImageIndex: rawField.sourceImageIndex,
    certainty: normalizedCertainty,
    ambiguityNote: rawField.ambiguityNote?.trim() || null,
  };

  if (
    field.sourceImageIndex !== null &&
    (field.sourceImageIndex < 0 || field.sourceImageIndex >= imageCount)
  ) {
    issues.push({
      field: fieldName,
      code: 'INVALID_SOURCE_IMAGE_INDEX',
      message: `Source image index ${field.sourceImageIndex} is out of bounds for ${imageCount} image(s).`,
      sourceImageIndex: field.sourceImageIndex,
      supportingText: field.supportingText,
    });
    field.sourceImageIndex = null;
  }

  // Never keep a guessed value when the model itself marked the field UNREADABLE or NOT_VISIBLE
  if (
    field.value !== null &&
    (field.certainty === 'UNREADABLE' || field.certainty === 'NOT_VISIBLE')
  ) {
    issues.push({
      field: fieldName,
      code: 'VALUE_REJECTED_BY_CERTAINTY',
      message: `Rejected ${fieldName} value because visibility certainty was marked ${field.certainty}.`,
      sourceImageIndex: field.sourceImageIndex,
      supportingText: field.supportingText,
    });
    field.value = null;
    if (!field.ambiguityNote) {
      field.ambiguityNote = `Rejected ${fieldName} value because certainty was ${field.certainty}.`;
    }
  }

  // Flag missing supporting text when a value is claimed
  if (field.value !== null && !field.supportingText) {
    issues.push({
      field: fieldName,
      code: 'MISSING_SUPPORTING_EVIDENCE',
      message: `Extracted ${fieldName} lacks verbatim supporting packaging text.`,
      sourceImageIndex: field.sourceImageIndex,
      supportingText: null,
    });
    if (field.certainty === 'CLEAR') {
      field.certainty = 'UNCERTAIN';
    }
  }

  return field;
}

const DATE_INFERENCE_PATTERN =
  /\b(?:extrapolat\w*|assum\w*\s+shelf\s*life|standard\s+shelf\s*life|calculat\w*\s+from\s+(?:mfg|manufacturing)|infer\w*\s+from\s+(?:mfg|manufacturing|batch))\b/i;

function computeFieldStatus<T>(
  fieldName: AiAnyExtractionFieldName,
  field: AiExtractedField<T>,
  conflictFields: ReadonlySet<string>,
  ambiguityFields: ReadonlySet<string>,
): { status: AiFieldStatus; unavailableReason: string | null } {
  if (conflictFields.has(fieldName)) {
    return {
      status: 'CONFLICT',
      unavailableReason: field.ambiguityNote ?? 'Conflicting values detected across source images.',
    };
  }
  if (field.certainty === 'UNREADABLE') {
    return {
      status: 'UNREADABLE',
      unavailableReason:
        field.ambiguityNote ?? 'Printed text was unreadable (faint, blurred, or glare-obscured).',
    };
  }
  if (field.certainty === 'NOT_VISIBLE') {
    return {
      status: 'NOT_FOUND',
      unavailableReason: field.ambiguityNote ?? 'Field was not visible in the provided photograph(s).',
    };
  }
  if (field.value === null) {
    return {
      status: field.certainty === 'UNCERTAIN' ? 'AMBIGUOUS' : 'NOT_FOUND',
      unavailableReason:
        field.ambiguityNote ??
        (field.certainty === 'UNCERTAIN'
          ? 'Field was too uncertain to extract reliably.'
          : 'Field was not found in the provided photograph(s).'),
    };
  }
  if (field.certainty === 'UNCERTAIN' || ambiguityFields.has(fieldName)) {
    return {
      status: 'AMBIGUOUS',
      unavailableReason: field.ambiguityNote ?? 'Extracted value requires manual verification.',
    };
  }
  return {
    status: 'FOUND',
    unavailableReason: null,
  };
}

function validateDateField(
  fieldName: 'manufacturingDate' | 'expiryDate',
  field: AiExtractedField<AiDateValue>,
  issues: DeterministicValidationIssue[],
): AiExtractedField<AiDateValue> {
  if (!field.value) {
    return field;
  }

  // Deterministic anti-inference guard: reject any date whose note admits shelf-life extrapolation
  if (field.ambiguityNote && DATE_INFERENCE_PATTERN.test(field.ambiguityNote)) {
    issues.push({
      field: fieldName,
      code: 'DATE_INFERENCE_REJECTED',
      message: `Rejected ${fieldName} because date inference or shelf-life extrapolation is strictly prohibited.`,
      sourceImageIndex: field.sourceImageIndex,
      supportingText: field.supportingText,
    });
    return {
      ...field,
      value: null,
      certainty: 'UNREADABLE',
      ambiguityNote: `${field.ambiguityNote} (Rejected: dates must never be inferred or extrapolated.)`,
    };
  }

  const invalidCode =
    fieldName === 'manufacturingDate' ? 'MANUFACTURING_DATE_INVALID' : 'EXPIRY_DATE_INVALID';
  const rejectedUncertainCode =
    fieldName === 'manufacturingDate'
      ? 'MANUFACTURING_DATE_REJECTED_UNCERTAIN'
      : 'EXPIRY_DATE_REJECTED_UNCERTAIN';

  const d = field.value;
  if (
    typeof d !== 'object' ||
    !Number.isInteger(d.year) ||
    !Number.isInteger(d.month) ||
    d.year < 1970 ||
    d.year > 2100 ||
    d.month < 1 ||
    d.month > 12 ||
    (d.precision !== 'MONTH_YEAR' && d.precision !== 'FULL_DATE')
  ) {
    issues.push({
      field: fieldName,
      code: invalidCode,
      message: `Invalid calendar date in ${fieldName}: ${String(d?.year)}-${String(d?.month)}.`,
      sourceImageIndex: field.sourceImageIndex,
      supportingText: field.supportingText,
    });
    return {
      ...field,
      value: null,
      certainty: field.certainty === 'CLEAR' ? 'UNCERTAIN' : field.certainty,
      ambiguityNote: field.ambiguityNote ?? 'Rejected invalid calendar year, month, or precision.',
    };
  }

  if (
    d.precision === 'FULL_DATE' &&
    (d.day === null || !Number.isInteger(d.day) || d.day < 1 || d.day > daysInMonth(d.year, d.month))
  ) {
    issues.push({
      field: fieldName,
      code: invalidCode,
      message: `Invalid calendar day in ${fieldName}: ${d.year}-${pad2(d.month)}-${String(d.day)}.`,
      sourceImageIndex: field.sourceImageIndex,
      supportingText: field.supportingText,
    });
    return {
      ...field,
      value: null,
      certainty: field.certainty === 'CLEAR' ? 'UNCERTAIN' : field.certainty,
      ambiguityNote: field.ambiguityNote ?? 'Rejected impossible calendar date.',
    };
  }

  // Phase G.2 Deterministic Date Safety Gate:
  // A date whose certainty is not CLEAR must NEVER enter the usable OCR result.
  // Preserve supportingText, sourceImageIndex, certainty, and ambiguityNote for inspection only.
  if (field.certainty !== 'CLEAR') {
    const rejectionReason = `Rejected as usable date because certainty was ${field.certainty}.`;
    const combinedNote = field.ambiguityNote
      ? field.ambiguityNote.includes('Rejected as usable date')
        ? field.ambiguityNote
        : `${field.ambiguityNote} (${rejectionReason})`
      : rejectionReason;

    issues.push({
      field: fieldName,
      code: rejectedUncertainCode,
      message: `Rejected ${fieldName} value because certainty was ${field.certainty} (only CLEAR dates may become usable medicine dates).`,
      sourceImageIndex: field.sourceImageIndex,
      supportingText: field.supportingText,
    });

    return {
      ...field,
      value: null,
      ambiguityNote: combinedNote,
    };
  }

  if (d.precision === 'MONTH_YEAR') {
    if (d.day !== null) {
      issues.push({
        field: fieldName,
        code: 'INVENTED_DAY_FOR_MONTH_YEAR_DATE',
        message: `${fieldName} has MONTH_YEAR precision and must not include a day value.`,
        sourceImageIndex: field.sourceImageIndex,
        supportingText: field.supportingText,
      });
    }

    const expectedNormalized = `${d.year}-${pad2(d.month)}`;
    if (!/^\d{4}-\d{2}$/.test(d.normalized) || d.normalized !== expectedNormalized) {
      issues.push({
        field: fieldName,
        code: 'DATE_NORMALIZATION_MISMATCH',
        message: `${fieldName} normalized value "${d.normalized}" did not match "${expectedNormalized}".`,
        sourceImageIndex: field.sourceImageIndex,
        supportingText: field.supportingText,
      });
    }

    return {
      ...field,
      value: {
        ...d,
        day: null,
        normalized: expectedNormalized,
      },
    };
  }

  const expectedNormalized = `${d.year}-${pad2(d.month)}-${pad2(d.day as number)}`;
  if (d.normalized !== expectedNormalized) {
    issues.push({
      field: fieldName,
      code: 'DATE_NORMALIZATION_MISMATCH',
      message: `${fieldName} normalized value "${d.normalized}" did not match "${expectedNormalized}".`,
      sourceImageIndex: field.sourceImageIndex,
      supportingText: field.supportingText,
    });
  }

  return {
    ...field,
    value: {
      ...d,
      normalized: expectedNormalized,
    },
  };
}

function expectedUnitFromRawUnit(rawUnit: string): AiCompositionSaltUnit | null {
  const normalized = rawUnit.trim().toLowerCase().replace(/\.$/, '');
  if (normalized === 'mg') return 'MG';
  if (normalized === 'mcg' || normalized === 'µg' || normalized === 'μg' || normalized === 'ug') {
    return 'MCG';
  }
  if (normalized === 'g' || normalized === 'gm' || normalized === 'gms' || normalized === 'gram' || normalized === 'grams') {
    return 'G';
  }
  if (normalized === 'ml') return 'ML';
  if (normalized === 'iu' || normalized === 'i.u') return 'IU';
  if (normalized === '%' || normalized === '% w/v' || normalized === '% w/w' || normalized === '% v/v' || normalized === 'percent') {
    return 'PERCENT';
  }
  return null;
}

function validateStrengthField(
  field: AiExtractedField<AiStrengthValue>,
  issues: DeterministicValidationIssue[],
): AiExtractedField<AiStrengthValue> {
  if (!field.value) {
    return field;
  }

  if (PACK_UNIT_ONLY_PATTERN.test(field.value.displayText.trim())) {
    issues.push({
      field: 'strength',
      code: 'PACK_QUANTITY_CONFUSED_WITH_STRENGTH',
      message: `Rejected strength "${field.value.displayText}" because it represents pack quantity rather than drug strength.`,
      sourceImageIndex: field.sourceImageIndex,
      supportingText: field.supportingText,
    });
    return {
      ...field,
      value: null,
      certainty: 'UNCERTAIN',
      ambiguityNote: field.ambiguityNote ?? 'Pack size was confused with drug strength.',
    };
  }

  const validComponents: AiStrengthComponent[] = [];
  for (const comp of field.value.components) {
    if (!Number.isFinite(comp.amount) || comp.amount <= 0) {
      issues.push({
        field: 'strength',
        code: 'INVALID_STRENGTH_AMOUNT',
        message: `Invalid non-positive strength amount in "${comp.formatted}".`,
        sourceImageIndex: field.sourceImageIndex,
        supportingText: field.supportingText,
      });
      continue;
    }

    const expectedUnit = expectedUnitFromRawUnit(comp.rawUnit);
    if (expectedUnit && expectedUnit !== comp.unit) {
      issues.push({
        field: 'strength',
        code: 'STRENGTH_UNIT_CONFLICT',
        message: `Strength unit "${comp.unit}" conflicts with printed rawUnit "${comp.rawUnit}" (expected ${expectedUnit}).`,
        sourceImageIndex: field.sourceImageIndex,
        supportingText: field.supportingText,
      });
      continue;
    }

    if ((comp.perAmount !== null) !== (comp.perUnit !== null)) {
      issues.push({
        field: 'strength',
        code: 'INCOMPLETE_RATIO_STRENGTH',
        message: `Ratio strength "${comp.formatted}" must specify both perAmount and perUnit.`,
        sourceImageIndex: field.sourceImageIndex,
        supportingText: field.supportingText,
      });
      continue;
    }

    if (comp.perUnit && comp.rawPerUnit) {
      const expectedPerUnit = expectedUnitFromRawUnit(comp.rawPerUnit);
      if (expectedPerUnit && expectedPerUnit !== comp.perUnit) {
        issues.push({
          field: 'strength',
          code: 'STRENGTH_UNIT_CONFLICT',
          message: `Ratio denominator unit "${comp.perUnit}" conflicts with printed rawPerUnit "${comp.rawPerUnit}".`,
          sourceImageIndex: field.sourceImageIndex,
          supportingText: field.supportingText,
        });
        continue;
      }
    }

    validComponents.push(comp);
  }

  if (field.value.components.length > 0 && validComponents.length === 0) {
    return {
      ...field,
      value: null,
      certainty: 'UNCERTAIN',
      ambiguityNote: field.ambiguityNote ?? 'All extracted strength components failed deterministic validation.',
    };
  }

  return {
    ...field,
    value: {
      displayText: field.value.displayText.trim(),
      components: validComponents,
    },
  };
}

function validatePackUnitConsistency(
  packUnit: AiExtractedField<AiPackUnitValue>,
  issues: DeterministicValidationIssue[],
): AiExtractedField<AiPackUnitValue> {
  if (!packUnit.value) {
    return packUnit;
  }

  const raw = packUnit.value.rawUnit.trim().toLowerCase();
  const unitMap: Record<string, AiMedicinePackUnit> = {
    tablet: 'TABLET',
    tablets: 'TABLET',
    tab: 'TABLET',
    tabs: 'TABLET',
    capsule: 'CAPSULE',
    capsules: 'CAPSULE',
    cap: 'CAPSULE',
    caps: 'CAPSULE',
    ml: 'ML',
    mg: 'MG',
    g: 'G',
    gm: 'G',
    gms: 'G',
    gram: 'G',
    grams: 'G',
    vial: 'VIAL',
    vials: 'VIAL',
    ampule: 'AMPULE',
    ampules: 'AMPULE',
    ampoule: 'AMPULE',
    ampoules: 'AMPULE',
    bottle: 'BOTTLE',
    bottles: 'BOTTLE',
    tube: 'TUBE',
    tubes: 'TUBE',
    sachet: 'SACHET',
    sachets: 'SACHET',
    piece: 'PIECE',
    pieces: 'PIECE',
    pcs: 'PIECE',
  };

  const expected = unitMap[raw];
  if (expected && expected !== packUnit.value.unit) {
    issues.push({
      field: 'packUnit',
      code: 'PACK_UNIT_MISMATCH',
      message: `Pack unit "${packUnit.value.unit}" does not match printed rawUnit "${packUnit.value.rawUnit}".`,
      sourceImageIndex: packUnit.sourceImageIndex,
      supportingText: packUnit.supportingText,
    });
  }

  return packUnit;
}

function validateMrpField(
  field: AiExtractedField<AiMrpValue>,
  issues: DeterministicValidationIssue[],
): AiExtractedField<AiMrpValue> {
  if (!field.value) {
    return field;
  }

  if (!Number.isFinite(field.value.amount) || field.value.amount <= 0) {
    issues.push({
      field: 'mrp',
      code: 'INVALID_MRP_VALUE',
      message: `MRP must be a positive finite number.`,
      sourceImageIndex: field.sourceImageIndex,
      supportingText: field.supportingText,
    });
    return {
      ...field,
      value: null,
      certainty: 'UNCERTAIN',
    };
  }

  if (
    field.supportingText &&
    NON_MRP_COMMERCIAL_PATTERN.test(field.supportingText) &&
    !EXPLICIT_MRP_PATTERN.test(field.supportingText)
  ) {
    issues.push({
      field: 'mrp',
      code: 'NON_MRP_PRICE_REJECTED',
      message: 'Rejected non-MRP commercial price (e.g., PTR, PTS, purchase rate, or discount).',
      sourceImageIndex: field.sourceImageIndex,
      supportingText: field.supportingText,
    });
    return {
      ...field,
      value: null,
      certainty: 'UNCERTAIN',
      ambiguityNote: field.ambiguityNote ?? 'Detected non-MRP commercial price line instead of MRP.',
    };
  }

  const symbol = field.value.currencySymbol ?? (field.value.currency === 'INR' ? '₹' : null);
  const formattedAmount = field.value.amount.toFixed(2);
  const formatted = symbol ? `${symbol} ${formattedAmount}` : formattedAmount;

  return {
    ...field,
    value: {
      ...field.value,
      formatted: field.value.formatted.trim() || formatted,
    },
  };
}

function validateBatchField(
  field: AiExtractedField<string>,
  issues: DeterministicValidationIssue[],
): AiExtractedField<string> {
  if (!field.value) {
    return field;
  }

  const candidate = field.value.trim().toUpperCase();
  const looksLikeDateOnly =
    /^\d{1,2}[/.-]\d{2,4}$/.test(candidate) ||
    /^\d{4}[/.-]\d{1,2}(?:[/.-]\d{1,2})?$/.test(candidate);
  const looksLikeLicenseOnly =
    Boolean(field.supportingText) &&
    /\b(?:mfg\.?\s*lic\.?|lic\.?\s*no\.?)\b/i.test(field.supportingText ?? '') &&
    !/\b(?:batch|b\.?\s*no\.?|b\s*\/\s*n|lot)\b/i.test(field.supportingText ?? '');

  if (
    candidate.length < 2 ||
    BATCH_STOP_WORDS.has(candidate.toLowerCase()) ||
    looksLikeDateOnly ||
    looksLikeLicenseOnly
  ) {
    issues.push({
      field: 'batchNumber',
      code: 'INVALID_BATCH_NUMBER',
      message: `Rejected invalid batch number candidate "${field.value}".`,
      sourceImageIndex: field.sourceImageIndex,
      supportingText: field.supportingText,
    });
    return {
      ...field,
      value: null,
      certainty: 'UNCERTAIN',
      ambiguityNote: field.ambiguityNote ?? 'Rejected candidate that resembles a date, license number, or label word.',
    };
  }

  return {
    ...field,
    value: candidate,
  };
}

function validateManufacturerAndMarketer(
  manufacturer: AiExtractedField<string>,
  marketer: AiExtractedField<string>,
  issues: DeterministicValidationIssue[],
): {
  manufacturer: AiExtractedField<string>;
  marketer: AiExtractedField<string>;
} {
  let validMfg = manufacturer;
  let validMkt = marketer;

  if (
    validMfg.value &&
    validMfg.supportingText &&
    MARKETER_LABEL_PATTERN.test(validMfg.supportingText) &&
    !MANUFACTURER_LABEL_PATTERN.test(validMfg.supportingText)
  ) {
    issues.push({
      field: 'manufacturer',
      code: 'MARKETER_MISCLASSIFIED_AS_MANUFACTURER',
      message: 'Manufacturer field supporting text indicates a marketer ("Marketed by") rather than manufacturer.',
      sourceImageIndex: validMfg.sourceImageIndex,
      supportingText: validMfg.supportingText,
    });
    if (!validMkt.value) {
      validMkt = { ...validMfg };
    }
    validMfg = {
      value: null,
      supportingText: null,
      sourceImageIndex: null,
      certainty: 'NOT_VISIBLE',
      ambiguityNote: 'Entry had only Marketed-by evidence and was separated from manufacturer.',
    };
  }

  if (
    validMkt.value &&
    validMkt.supportingText &&
    MANUFACTURER_LABEL_PATTERN.test(validMkt.supportingText) &&
    !MARKETER_LABEL_PATTERN.test(validMkt.supportingText)
  ) {
    issues.push({
      field: 'marketer',
      code: 'MANUFACTURER_MISCLASSIFIED_AS_MARKETER',
      message: 'Marketer field supporting text indicates a manufacturer ("Mfd. by") rather than marketer.',
      sourceImageIndex: validMkt.sourceImageIndex,
      supportingText: validMkt.supportingText,
    });
    if (!validMfg.value) {
      validMfg = { ...validMkt };
    }
    validMkt = {
      value: null,
      supportingText: null,
      sourceImageIndex: null,
      certainty: 'NOT_VISIBLE',
      ambiguityNote: 'Entry had only Mfd-by evidence and was separated from marketer.',
    };
  }

  return { manufacturer: validMfg, marketer: validMkt };
}

function validateIngredients(
  compositionText: AiExtractedField<string>,
  rawIngredients: readonly AiIngredientItem[],
  imageCount: number,
  issues: DeterministicValidationIssue[],
): AiIngredientItem[] {
  const validIngredients: AiIngredientItem[] = [];

  for (const ing of rawIngredients) {
    let sourceImageIndex = ing.sourceImageIndex;
    if (sourceImageIndex !== null && (sourceImageIndex < 0 || sourceImageIndex >= imageCount)) {
      issues.push({
        field: 'ingredients',
        code: 'INVALID_SOURCE_IMAGE_INDEX',
        message: `Ingredient "${ing.name}" referenced out-of-bounds image index ${sourceImageIndex}.`,
        sourceImageIndex,
        supportingText: ing.rawText,
      });
      sourceImageIndex = null;
    }

    validIngredients.push({
      ...ing,
      rawText: ing.rawText.trim(),
      name: ing.name.trim(),
      strengthText: ing.strengthText?.trim() || null,
      unit: ing.unit?.trim() || null,
      perAmount: ing.perAmount ?? null,
      perUnit: ing.perUnit?.trim() || null,
      sourceImageIndex,
    });
  }

  // Deterministic ingredient presence check: if composition text mentions probiotic/spores
  // or multiple '+' separated items, warn if ingredients array dropped entries.
  if (compositionText.value) {
    const lowerComp = compositionText.value.toLowerCase();
    const mentionsProbiotic =
      lowerComp.includes('bacillus') ||
      lowerComp.includes('million spores') ||
      lowerComp.includes('cfu');
    if (mentionsProbiotic) {
      const hasProbioticIngredient = validIngredients.some((ing) => {
        const combined = `${ing.name} ${ing.rawText} ${ing.strengthText ?? ''} ${ing.unit ?? ''}`.toLowerCase();
        return (
          combined.includes('bacillus') ||
          combined.includes('spores') ||
          combined.includes('cfu')
        );
      });
      if (!hasProbioticIngredient) {
        issues.push({
          field: 'ingredients',
          code: 'PROBIOTIC_INGREDIENT_OMITTED',
          message: 'Composition text references a biological/probiotic ingredient that was omitted from the ingredients list.',
          sourceImageIndex: compositionText.sourceImageIndex,
          supportingText: compositionText.supportingText,
        });
      }
    }

    if (validIngredients.length === 0) {
      issues.push({
        field: 'ingredients',
        code: 'INGREDIENTS_LIST_EMPTY',
        message: 'Composition text was extracted but structured ingredients array is empty.',
        sourceImageIndex: compositionText.sourceImageIndex,
        supportingText: compositionText.supportingText,
      });
    }
  }

  return validIngredients;
}

function extractConcentrationBasisFromCompositionText(
  compositionText: string | null,
): AiConcentrationBasisValue | null {
  if (!compositionText) return null;
  const match = compositionText.match(
    /\beach\s+(\d+(?:\.\d+)?)?\s*(ml|g|gm)\s+contains\b/i,
  );
  if (!match) return null;
  const perAmount = match[1] ? Number(match[1]) : 1;
  const rawPerUnit = match[2]!.trim();
  const perUnit = expectedUnitFromRawUnit(rawPerUnit);
  if (!Number.isFinite(perAmount) || perAmount <= 0 || !perUnit) return null;
  return {
    rawText: match[0].trim(),
    perAmount,
    perUnit,
    rawPerUnit,
  };
}

/**
 * Applies deterministic pharmaceutical safety validation on top of Zod-validated
 * Gemini structured output. The LLM can never override deterministic rules.
 */
export function validateAiExtractionDeterministically(
  raw: GeminiRawExtractionResponse,
  imageCount: number,
): DeterministicValidationResult {
  const validationErrors: DeterministicValidationIssue[] = [];

  const documentClassification: AiDocumentClassification = raw.documentClassification ?? {
    documentType: 'MEDICINE_PACKAGING',
    confidence: 'MEDIUM',
    reason: 'Default medicine packaging classification.',
    detectedIndicators: [],
  };

  if (documentClassification.documentType === 'PURCHASE_INVOICE') {
    validationErrors.push({
      field: 'documentClassification',
      code: 'DOCUMENT_TYPE_MISMATCH',
      message:
        'Uploaded image appears to be a distributor purchase invoice rather than medicine packaging. Use Scan Purchase Invoice instead.',
      sourceImageIndex: 0,
      supportingText: documentClassification.reason,
    });
  } else if (documentClassification.documentType === 'UNRECOGNIZED') {
    validationErrors.push({
      field: 'documentClassification',
      code: 'DOCUMENT_UNRECOGNIZED',
      message:
        'Uploaded image could not be recognized as medicine packaging or a medicine label.',
      sourceImageIndex: 0,
      supportingText: documentClassification.reason,
    });
  }

  const medicineName = sanitizeBaseField('medicineName', raw.medicineName, imageCount, validationErrors);
  const genericName = raw.genericName
    ? sanitizeBaseField('genericName', raw.genericName, imageCount, validationErrors)
    : makeNotVisibleField<string>();
  const compositionText = sanitizeBaseField('compositionText', raw.compositionText, imageCount, validationErrors);
  let strength = validateStrengthField(
    sanitizeBaseField('strength', raw.strength, imageCount, validationErrors),
    validationErrors,
  );
  const dosageForm = sanitizeBaseField('dosageForm', raw.dosageForm, imageCount, validationErrors);
  const containerType = raw.containerType
    ? sanitizeBaseField('containerType', raw.containerType, imageCount, validationErrors)
    : makeNotVisibleField<AiContainerTypeValue>();
  const routeOfAdministration = raw.routeOfAdministration
    ? sanitizeBaseField('routeOfAdministration', raw.routeOfAdministration, imageCount, validationErrors)
    : makeNotVisibleField<string>();

  let concentrationBasis = raw.concentrationBasis
    ? sanitizeBaseField('concentrationBasis', raw.concentrationBasis, imageCount, validationErrors)
    : makeNotVisibleField<AiConcentrationBasisValue>();

  // If compositionText explicitly states "Each 5ml contains" / "Each ml contains", preserve verbatim basis
  if (!concentrationBasis.value && compositionText.value) {
    const inferredBasis = extractConcentrationBasisFromCompositionText(
      compositionText.supportingText ?? compositionText.value,
    );
    if (inferredBasis) {
      concentrationBasis = {
        value: inferredBasis,
        supportingText: inferredBasis.rawText,
        sourceImageIndex: compositionText.sourceImageIndex,
        certainty: compositionText.certainty,
        ambiguityNote: null,
      };
    }
  }

  const packQuantity = sanitizeBaseField('packQuantity', raw.packQuantity, imageCount, validationErrors);
  const packUnit = validatePackUnitConsistency(
    sanitizeBaseField('packUnit', raw.packUnit, imageCount, validationErrors),
    validationErrors,
  );

  // Guard against mistaking concentration denominator ("Each 5 ml contains") for pack volume
  if (
    packQuantity.value !== null &&
    packUnit.value?.unit === 'ML' &&
    packQuantity.supportingText &&
    /\beach\s+\d*(?:\.\d+)?\s*ml\s+contains\b/i.test(packQuantity.supportingText)
  ) {
    validationErrors.push({
      field: 'packQuantity',
      code: 'CONCENTRATION_BASIS_CONFUSED_WITH_PACK_VOLUME',
      message:
        'Rejected pack volume extracted from "Each X ml contains" concentration header; bottle volume must be read separately.',
      sourceImageIndex: packQuantity.sourceImageIndex,
      supportingText: packQuantity.supportingText,
    });
    packQuantity.value = null;
    packQuantity.certainty = 'UNCERTAIN';
    packQuantity.ambiguityNote =
      packQuantity.ambiguityNote ??
      'Concentration basis (per 5 ml) must not be confused with total bottle volume.';
  }

  const batchNumber = validateBatchField(
    sanitizeBaseField('batchNumber', raw.batchNumber, imageCount, validationErrors),
    validationErrors,
  );
  const manufacturingDate = validateDateField(
    'manufacturingDate',
    sanitizeBaseField('manufacturingDate', raw.manufacturingDate, imageCount, validationErrors),
    validationErrors,
  );
  const expiryDate = validateDateField(
    'expiryDate',
    sanitizeBaseField('expiryDate', raw.expiryDate, imageCount, validationErrors),
    validationErrors,
  );
  const mrp = validateMrpField(
    sanitizeBaseField('mrp', raw.mrp, imageCount, validationErrors),
    validationErrors,
  );
  const rawManufacturer = sanitizeBaseField('manufacturer', raw.manufacturer, imageCount, validationErrors);
  const rawMarketer = sanitizeBaseField('marketer', raw.marketer, imageCount, validationErrors);
  const { manufacturer, marketer } = validateManufacturerAndMarketer(
    rawManufacturer,
    rawMarketer,
    validationErrors,
  );

  const storageInstructions = raw.storageInstructions
    ? sanitizeBaseField('storageInstructions', raw.storageInstructions, imageCount, validationErrors)
    : makeNotVisibleField<string>();
  const scheduleWarning = raw.scheduleWarning
    ? sanitizeBaseField('scheduleWarning', raw.scheduleWarning, imageCount, validationErrors)
    : makeNotVisibleField<string>();
  let prescriptionRequired = raw.prescriptionRequired
    ? sanitizeBaseField('prescriptionRequired', raw.prescriptionRequired, imageCount, validationErrors)
    : makeNotVisibleField<boolean>();
  if (
    prescriptionRequired.value === null &&
    scheduleWarning.value &&
    /\b(?:schedule\s*h1?|schedule\s*x|rx|prescription\s+drug)\b/i.test(scheduleWarning.value)
  ) {
    prescriptionRequired = {
      value: true,
      supportingText: scheduleWarning.supportingText ?? scheduleWarning.value,
      sourceImageIndex: scheduleWarning.sourceImageIndex,
      certainty: scheduleWarning.certainty,
      ambiguityNote: null,
    };
  }
  const mfgLicenseNumber = raw.mfgLicenseNumber
    ? sanitizeBaseField('mfgLicenseNumber', raw.mfgLicenseNumber, imageCount, validationErrors)
    : makeNotVisibleField<string>();
  const dosageDirectionsPrinted = raw.dosageDirectionsPrinted
    ? sanitizeBaseField('dosageDirectionsPrinted', raw.dosageDirectionsPrinted, imageCount, validationErrors)
    : makeNotVisibleField<string>();
  const safetyCautionsPrinted = raw.safetyCautionsPrinted
    ? sanitizeBaseField('safetyCautionsPrinted', raw.safetyCautionsPrinted, imageCount, validationErrors)
    : makeNotVisibleField<string>();

  // Cross-field manufacturing vs expiry date consistency check (mirrors Phase 2 localOcrParser)
  if (
    manufacturingDate.value &&
    expiryDate.value &&
    compareDates(expiryDate.value, manufacturingDate.value) <= 0
  ) {
    validationErrors.push({
      field: 'expiryDate',
      code: 'EXPIRY_BEFORE_MANUFACTURING',
      message: `Expiry date (${expiryDate.value.normalized}) must be after manufacturing date (${manufacturingDate.value.normalized}).`,
      sourceImageIndex: expiryDate.sourceImageIndex,
      supportingText: expiryDate.supportingText,
    });
  }

  let ingredients = validateIngredients(
    compositionText,
    raw.ingredients,
    imageCount,
    validationErrors,
  );

  // Propagate verbatim liquid concentration basis (e.g. "Each 5ml contains") onto ingredients & strength
  // when printed on the label but omitted from per-ingredient ratio fields.
  if (concentrationBasis.value) {
    const basis = concentrationBasis.value;
    ingredients = ingredients.map((ing) => {
      if (ing.amount !== null && ing.unit !== null && (ing.perAmount === null || ing.perAmount === undefined)) {
        return {
          ...ing,
          perAmount: basis.perAmount,
          perUnit: basis.rawPerUnit,
        };
      }
      return ing;
    });

    if (strength.value && strength.value.components.length > 0) {
      let mutatedStrength = false;
      const updatedComponents = strength.value.components.map((comp) => {
        if (comp.perAmount === null && comp.perUnit === null) {
          mutatedStrength = true;
          const denomText = `${basis.perAmount === 1 ? '' : `${basis.perAmount} `}${basis.rawPerUnit}`;
          const formatted = comp.formatted.includes('/')
            ? comp.formatted
            : `${comp.formatted}/${denomText}`;
          return {
            ...comp,
            perAmount: basis.perAmount,
            perUnit: basis.perUnit,
            rawPerUnit: basis.rawPerUnit,
            formatted,
          };
        }
        return comp;
      });
      if (mutatedStrength) {
        const displayText = strength.value.displayText.includes('/')
          ? strength.value.displayText
          : updatedComponents.map((c) => c.formatted).join(' + ');
        strength = {
          ...strength,
          value: {
            displayText,
            components: updatedComponents,
          },
        };
      }
    }
  }

  // Deterministic cross-check: flag if ingredients[] contains biological/probiotic strengths
  // (spores / CFU) that were omitted from structured strength.components[]
  if (strength.value && ingredients.length > 0) {
    const bioIngredientsWithStrength = ingredients.filter((ing) => {
      if (ing.amount === null || !ing.strengthText) return false;
      const text = `${ing.strengthText} ${ing.unit ?? ''} ${ing.rawText}`.toLowerCase();
      return text.includes('spores') || text.includes('cfu');
    });

    if (bioIngredientsWithStrength.length > 0) {
      const strengthHasBio = strength.value.components.some((c) => {
        const text = `${c.rawUnit} ${c.formatted}`.toLowerCase();
        return text.includes('spores') || text.includes('cfu');
      });
      if (!strengthHasBio) {
        validationErrors.push({
          field: 'strength',
          code: 'STRENGTH_BIOLOGICAL_COMPONENT_OMITTED',
          message:
            'Biological/probiotic ingredient strength present in ingredients[] was omitted from strength.components[].',
          sourceImageIndex: strength.sourceImageIndex,
          supportingText: strength.supportingText,
        });
      }
    }
  }

  const conflictFields = new Set<string>(raw.conflicts.map((c) => c.field));
  const ambiguityFields = new Set<string>(raw.ambiguities.map((a) => a.field));

  const attachStatus = <T>(
    fieldName: AiAnyExtractionFieldName,
    field: AiExtractedField<T>,
  ): AiExtractedField<T> => {
    const computed = computeFieldStatus(fieldName, field, conflictFields, ambiguityFields);
    return {
      ...field,
      status: computed.status,
      unavailableReason: computed.unavailableReason,
    };
  };

  const extracted: ValidatedAiExtractionData = {
    documentClassification,
    medicineName: attachStatus('medicineName', medicineName),
    genericName: attachStatus('genericName', genericName),
    compositionText: attachStatus('compositionText', compositionText),
    ingredients,
    ingredientCount: ingredients.length,
    strength: attachStatus('strength', strength),
    dosageForm: attachStatus('dosageForm', dosageForm),
    containerType: attachStatus('containerType', containerType),
    routeOfAdministration: attachStatus('routeOfAdministration', routeOfAdministration),
    concentrationBasis: attachStatus('concentrationBasis', concentrationBasis),
    packQuantity: attachStatus('packQuantity', packQuantity),
    packUnit: attachStatus('packUnit', packUnit),
    batchNumber: attachStatus('batchNumber', batchNumber),
    manufacturingDate: attachStatus('manufacturingDate', manufacturingDate),
    expiryDate: attachStatus('expiryDate', expiryDate),
    mrp: attachStatus('mrp', mrp),
    manufacturer: attachStatus('manufacturer', manufacturer),
    marketer: attachStatus('marketer', marketer),
    storageInstructions: attachStatus('storageInstructions', storageInstructions),
    scheduleWarning: attachStatus('scheduleWarning', scheduleWarning),
    prescriptionRequired: attachStatus('prescriptionRequired', prescriptionRequired),
    mfgLicenseNumber: attachStatus('mfgLicenseNumber', mfgLicenseNumber),
    dosageDirectionsPrinted: attachStatus('dosageDirectionsPrinted', dosageDirectionsPrinted),
    safetyCautionsPrinted: attachStatus('safetyCautionsPrinted', safetyCautionsPrinted),
  };

  const fieldValues: Record<AiExtractionFieldName, unknown> = {
    medicineName: medicineName.value,
    compositionText: compositionText.value,
    strength: strength.value,
    dosageForm: dosageForm.value,
    packQuantity: packQuantity.value,
    packUnit: packUnit.value,
    batchNumber: batchNumber.value,
    manufacturingDate: manufacturingDate.value,
    expiryDate: expiryDate.value,
    mrp: mrp.value,
    manufacturer: manufacturer.value,
    marketer: marketer.value,
  };

  const missingFields = AI_EXTRACTION_FIELD_NAMES.filter((name) => fieldValues[name] === null);
  const fieldsExtractedCount = AI_EXTRACTION_FIELD_NAMES.length - missingFields.length;

  const hasUncertainFields = AI_EXTRACTION_FIELD_NAMES.some((name) => {
    const f = extracted[name];
    return f.certainty === 'UNCERTAIN' || f.certainty === 'UNREADABLE';
  });

  let status: AssistedExtractionStatus;
  if (
    fieldsExtractedCount === 0 &&
    raw.ambiguities.length === 0 &&
    raw.conflicts.length === 0 &&
    !validationErrors.some((e) => e.code === 'DOCUMENT_TYPE_MISMATCH')
  ) {
    status = 'EMPTY';
  } else if (
    raw.conflicts.length > 0 ||
    raw.ambiguities.length > 0 ||
    hasUncertainFields ||
    validationErrors.length > 0
  ) {
    status = 'AMBIGUOUS';
  } else if (missingFields.length === 0) {
    status = 'EXTRACTED';
  } else {
    status = 'PARTIAL';
  }

  return {
    extracted,
    validationErrors,
    ambiguities: raw.ambiguities,
    conflicts: raw.conflicts,
    missingFields,
    fieldsExtractedCount,
    status,
  };
}
