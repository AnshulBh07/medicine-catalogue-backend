import {
  calculateCommercialMetrics,
  type CommercialMetrics,
} from '../../common/commercial.utils.js';
import type {
  GeminiRawInvoiceHeader,
  GeminiRawInvoiceLineItem,
  GeminiRawInvoiceResponse,
  InvoiceDateValue,
  InvoiceExtractedField,
} from './purchase-invoice.schemas.js';

export interface InvoiceValidationIssue {
  scope: 'HEADER' | 'LINE_ITEM';
  lineIndex?: number;
  field: string;
  code: string;
  severity: 'ERROR' | 'WARNING';
  message: string;
}

export interface CalculatedLineCommercials {
  /** Combined GST % derived either directly from printed gstPercent or deterministically from SGST+CGST / IGST. */
  effectiveGstPercent: number | null;
  effectiveGstSource: 'PRINTED_GST' | 'CALCULATED_SGST_PLUS_CGST' | 'PRINTED_IGST' | 'NONE';
  /** Derived scheme text e.g. "50+10" when both paid qty and free qty are printed. */
  derivedScheme: string | null;
  derivedSchemeSource: 'PRINTED' | 'CALCULATED_FROM_QTY_FREE' | 'NONE';
  /** Deterministic expected gross line amount = quantity * purchaseRate (when both printed). */
  expectedGrossAmount: number | null;
  /** Deterministic commercial metrics computed using existing calculateCommercialMetrics(). */
  commercialMetrics: CommercialMetrics | null;
}

export interface ValidatedInvoiceLineItem {
  lineIndex: number;
  printed: Omit<GeminiRawInvoiceLineItem, 'lineIndex'>;
  calculated: CalculatedLineCommercials;
  validationIssues: InvoiceValidationIssue[];
}

export interface ValidatedInvoiceTotals {
  calculatedGstSum: number | null;
  calculatedGstSource: 'PRINTED_TOTAL_GST' | 'CALCULATED_CGST_SGST_IGST' | 'NONE';
  calculatedLineAmountSum: number | null;
}

export interface ValidatedInvoiceExtraction {
  header: GeminiRawInvoiceHeader;
  calculatedTotals: ValidatedInvoiceTotals;
  lineItems: ValidatedInvoiceLineItem[];
  validationIssues: InvoiceValidationIssue[];
  warnings: string[];
  unresolvedFieldCount: number;
}

const INDIAN_GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function sanitizeInvoiceField<T>(
  field: InvoiceExtractedField<T>,
  imageCount: number,
  scope: 'HEADER' | 'LINE_ITEM',
  fieldName: string,
  issues: InvoiceValidationIssue[],
  lineIndex?: number,
): InvoiceExtractedField<T> {
  const sanitized: InvoiceExtractedField<T> = {
    value: field.value,
    status: field.status,
    evidenceText: field.evidenceText?.trim() || null,
    sourceImageIndex: field.sourceImageIndex,
    uncertaintyReason: field.uncertaintyReason?.trim() || null,
  };

  if (
    sanitized.sourceImageIndex !== null &&
    (sanitized.sourceImageIndex < 0 || sanitized.sourceImageIndex >= imageCount)
  ) {
    issues.push({
      scope,
      lineIndex,
      field: fieldName,
      code: 'INVALID_SOURCE_IMAGE_INDEX',
      severity: 'WARNING',
      message: `Out-of-bounds source image index ${sanitized.sourceImageIndex} cleared.`,
    });
    sanitized.sourceImageIndex = null;
  }

  // Never keep a guessed value when the field status is NOT_FOUND or UNREADABLE
  if (
    sanitized.value !== null &&
    (sanitized.status === 'NOT_FOUND' || sanitized.status === 'UNREADABLE')
  ) {
    issues.push({
      scope,
      lineIndex,
      field: fieldName,
      code: 'VALUE_REJECTED_BY_STATUS',
      severity: 'WARNING',
      message: `Cleared ${fieldName} value because extraction status was ${sanitized.status}.`,
    });
    sanitized.value = null;
  }

  if (sanitized.value !== null && !sanitized.evidenceText) {
    issues.push({
      scope,
      lineIndex,
      field: fieldName,
      code: 'MISSING_EVIDENCE_TEXT',
      severity: 'WARNING',
      message: `Extracted ${fieldName} lacks verbatim supporting invoice text.`,
    });
    if (sanitized.status === 'FOUND') {
      sanitized.status = 'AMBIGUOUS';
      sanitized.uncertaintyReason =
        sanitized.uncertaintyReason ?? 'Missing verbatim supporting text from invoice.';
    }
  }

  return sanitized;
}

function validateInvoiceDateField(
  field: InvoiceExtractedField<InvoiceDateValue>,
  scope: 'HEADER' | 'LINE_ITEM',
  fieldName: string,
  issues: InvoiceValidationIssue[],
  lineIndex?: number,
): InvoiceExtractedField<InvoiceDateValue> {
  if (!field.value) return field;
  const d = field.value;
  if (
    !Number.isInteger(d.year) ||
    !Number.isInteger(d.month) ||
    d.year < 1970 ||
    d.year > 2100 ||
    d.month < 1 ||
    d.month > 12
  ) {
    issues.push({
      scope,
      lineIndex,
      field: fieldName,
      code: 'INVALID_DATE',
      severity: 'ERROR',
      message: `Rejected invalid date in ${fieldName}: ${d.rawText}.`,
    });
    return {
      ...field,
      value: null,
      status: 'UNREADABLE',
      uncertaintyReason: field.uncertaintyReason ?? 'Invalid calendar year or month.',
    };
  }

  if (d.precision === 'FULL_DATE') {
    if (d.day === null || !Number.isInteger(d.day) || d.day < 1 || d.day > daysInMonth(d.year, d.month)) {
      issues.push({
        scope,
        lineIndex,
        field: fieldName,
        code: 'INVALID_DATE',
        severity: 'ERROR',
        message: `Rejected invalid calendar day in ${fieldName}: ${d.rawText}.`,
      });
      return {
        ...field,
        value: null,
        status: 'UNREADABLE',
        uncertaintyReason: field.uncertaintyReason ?? 'Invalid calendar day.',
      };
    }
    return {
      ...field,
      value: {
        ...d,
        normalized: `${d.year}-${pad2(d.month)}-${pad2(d.day)}`,
      },
    };
  }

  return {
    ...field,
    value: {
      ...d,
      day: null,
      normalized: `${d.year}-${pad2(d.month)}`,
    },
  };
}

export function validateInvoiceDeterministically(
  raw: GeminiRawInvoiceResponse,
  imageCount: number,
): ValidatedInvoiceExtraction {
  const globalIssues: InvoiceValidationIssue[] = [];

  const h = raw.invoiceHeader;
  const sanitizeH = <T>(name: string, f: InvoiceExtractedField<T>) =>
    sanitizeInvoiceField(f, imageCount, 'HEADER', name, globalIssues);

  const supplierGstinRaw = sanitizeH('supplierGstin', h.supplierGstin);
  const supplierGstin: InvoiceExtractedField<string> = {
    ...supplierGstinRaw,
    value: supplierGstinRaw.value ? supplierGstinRaw.value.replace(/\s+/g, '').toUpperCase() : null,
  };
  if (supplierGstin.value && !INDIAN_GSTIN_REGEX.test(supplierGstin.value)) {
    globalIssues.push({
      scope: 'HEADER',
      field: 'supplierGstin',
      code: 'INVALID_GSTIN_FORMAT',
      severity: 'WARNING',
      message: `Extracted supplier GSTIN "${supplierGstin.value}" does not match standard 15-character Indian GSTIN format; verify manually.`,
    });
    if (supplierGstin.status === 'FOUND') {
      supplierGstin.status = 'AMBIGUOUS';
      supplierGstin.uncertaintyReason =
        supplierGstin.uncertaintyReason ?? 'GSTIN format check failed; verify printed digits.';
    }
  }

  const header: GeminiRawInvoiceHeader = {
    supplierName: sanitizeH('supplierName', h.supplierName),
    supplierAddress: sanitizeH('supplierAddress', h.supplierAddress),
    supplierGstin,
    supplierPhone: sanitizeH('supplierPhone', h.supplierPhone),
    supplierDrugLicense: sanitizeH('supplierDrugLicense', h.supplierDrugLicense),
    invoiceNumber: sanitizeH('invoiceNumber', h.invoiceNumber),
    invoiceDate: validateInvoiceDateField(
      sanitizeH('invoiceDate', h.invoiceDate),
      'HEADER',
      'invoiceDate',
      globalIssues,
    ),
    purchaseOrderNumber: sanitizeH('purchaseOrderNumber', h.purchaseOrderNumber),
    taxableAmount: sanitizeH('taxableAmount', h.taxableAmount),
    cgstAmount: sanitizeH('cgstAmount', h.cgstAmount),
    sgstAmount: sanitizeH('sgstAmount', h.sgstAmount),
    igstAmount: sanitizeH('igstAmount', h.igstAmount),
    totalGstAmount: sanitizeH('totalGstAmount', h.totalGstAmount),
    totalDiscountAmount: sanitizeH('totalDiscountAmount', h.totalDiscountAmount),
    otherCharges: sanitizeH('otherCharges', h.otherCharges),
    invoiceTotal: sanitizeH('invoiceTotal', h.invoiceTotal),
  };

  // Header GST summary (strictly separated from printed values)
  let calculatedGstSum: number | null = null;
  let calculatedGstSource: ValidatedInvoiceTotals['calculatedGstSource'] = 'NONE';
  if (header.totalGstAmount.value !== null) {
    calculatedGstSum = round2(header.totalGstAmount.value);
    calculatedGstSource = 'PRINTED_TOTAL_GST';
  } else if (
    header.cgstAmount.value !== null ||
    header.sgstAmount.value !== null ||
    header.igstAmount.value !== null
  ) {
    calculatedGstSum = round2(
      (header.cgstAmount.value ?? 0) +
        (header.sgstAmount.value ?? 0) +
        (header.igstAmount.value ?? 0),
    );
    calculatedGstSource = 'CALCULATED_CGST_SGST_IGST';
  }

  const lineItems: ValidatedInvoiceLineItem[] = raw.lineItems.map((item, idx) => {
    const lineIndex = idx;
    const lineIssues: InvoiceValidationIssue[] = [];
    const sanitizeL = <T>(name: string, f: InvoiceExtractedField<T>) =>
      sanitizeInvoiceField(f, imageCount, 'LINE_ITEM', name, lineIssues, lineIndex);

    const printed: Omit<GeminiRawInvoiceLineItem, 'lineIndex'> = {
      productDescription: sanitizeL('productDescription', item.productDescription),
      brandName: sanitizeL('brandName', item.brandName),
      manufacturer: sanitizeL('manufacturer', item.manufacturer),
      packSizeText: sanitizeL('packSizeText', item.packSizeText),
      hsnCode: sanitizeL('hsnCode', item.hsnCode),
      batchNumber: sanitizeL('batchNumber', item.batchNumber),
      expiryDate: validateInvoiceDateField(
        sanitizeL('expiryDate', item.expiryDate),
        'LINE_ITEM',
        'expiryDate',
        lineIssues,
        lineIndex,
      ),
      quantity: sanitizeL('quantity', item.quantity),
      freeQuantity: sanitizeL('freeQuantity', item.freeQuantity),
      schemeText: sanitizeL('schemeText', item.schemeText),
      mrp: sanitizeL('mrp', item.mrp),
      purchaseRate: sanitizeL('purchaseRate', item.purchaseRate),
      ptr: sanitizeL('ptr', item.ptr),
      rateAfterDiscount: sanitizeL('rateAfterDiscount', item.rateAfterDiscount),
      discountPercent: sanitizeL('discountPercent', item.discountPercent),
      discountAmount: sanitizeL('discountAmount', item.discountAmount),
      sgstPercent: sanitizeL('sgstPercent', item.sgstPercent),
      cgstPercent: sanitizeL('cgstPercent', item.cgstPercent),
      igstPercent: sanitizeL('igstPercent', item.igstPercent),
      gstPercent: sanitizeL('gstPercent', item.gstPercent),
      gstAmount: sanitizeL('gstAmount', item.gstAmount),
      netLineAmount: sanitizeL('netLineAmount', item.netLineAmount),
    };

    if (printed.batchNumber.value) {
      printed.batchNumber = {
        ...printed.batchNumber,
        value: printed.batchNumber.value.trim().toUpperCase(),
      };
    }

    // Commercial sanity guard: purchaseRate > MRP suggests potential column swap
    if (
      printed.mrp.value !== null &&
      printed.purchaseRate.value !== null &&
      printed.purchaseRate.value > printed.mrp.value
    ) {
      lineIssues.push({
        scope: 'LINE_ITEM',
        lineIndex,
        field: 'purchaseRate',
        code: 'PURCHASE_RATE_EXCEEDS_MRP',
        severity: 'WARNING',
        message: `Purchase rate (₹${printed.purchaseRate.value}) exceeds printed MRP (₹${printed.mrp.value}); verify MRP vs Purchase Rate columns.`,
      });
    }

    // Deterministic GST % derivation (clearly marked calculated vs printed)
    let effectiveGstPercent: number | null = null;
    let effectiveGstSource: CalculatedLineCommercials['effectiveGstSource'] = 'NONE';
    if (printed.gstPercent.value !== null) {
      effectiveGstPercent = round2(printed.gstPercent.value);
      effectiveGstSource = 'PRINTED_GST';
    } else if (printed.sgstPercent.value !== null && printed.cgstPercent.value !== null) {
      effectiveGstPercent = round2(printed.sgstPercent.value + printed.cgstPercent.value);
      effectiveGstSource = 'CALCULATED_SGST_PLUS_CGST';
    } else if (printed.igstPercent.value !== null) {
      effectiveGstPercent = round2(printed.igstPercent.value);
      effectiveGstSource = 'PRINTED_IGST';
    }

    if (effectiveGstPercent !== null && (effectiveGstPercent < 0 || effectiveGstPercent > 100)) {
      lineIssues.push({
        scope: 'LINE_ITEM',
        lineIndex,
        field: 'gstPercent',
        code: 'GST_OUT_OF_RANGE',
        severity: 'ERROR',
        message: `Derived GST percent (${effectiveGstPercent}%) is out of 0-100% bounds.`,
      });
      effectiveGstPercent = null;
      effectiveGstSource = 'NONE';
    }

    // Deterministic scheme derivation (only when free qty > 0 or schemeText printed)
    let derivedScheme: string | null = null;
    let derivedSchemeSource: CalculatedLineCommercials['derivedSchemeSource'] = 'NONE';
    if (
      printed.quantity.value !== null &&
      printed.quantity.value > 0 &&
      printed.freeQuantity.value !== null &&
      printed.freeQuantity.value > 0
    ) {
      derivedScheme = `${printed.quantity.value}+${printed.freeQuantity.value}`;
      derivedSchemeSource =
        printed.schemeText.value &&
        printed.schemeText.value.replace(/\s+/g, '') === derivedScheme
          ? 'PRINTED'
          : 'CALCULATED_FROM_QTY_FREE';
    } else if (printed.schemeText.value) {
      derivedScheme = printed.schemeText.value.trim();
      derivedSchemeSource = 'PRINTED';
    }

    // Expected gross amount cross-check (paid qty * purchase rate)
    let expectedGrossAmount: number | null = null;
    if (printed.quantity.value !== null && printed.purchaseRate.value !== null) {
      expectedGrossAmount = round2(printed.quantity.value * printed.purchaseRate.value);
      if (
        printed.netLineAmount.value !== null &&
        Math.abs(expectedGrossAmount - printed.netLineAmount.value) >
          Math.max(1, expectedGrossAmount * 0.35)
      ) {
        lineIssues.push({
          scope: 'LINE_ITEM',
          lineIndex,
          field: 'netLineAmount',
          code: 'LINE_AMOUNT_VARIANCE',
          severity: 'WARNING',
          message: `Printed line amount (₹${printed.netLineAmount.value}) differs substantially from qty × rate (₹${expectedGrossAmount}); verify discount/tax basis.`,
        });
      }
    }

    // Compute authoritative margin metrics via existing commercial.utils.ts when MRP & purchaseRate exist
    let commercialMetrics: CommercialMetrics | null = null;
    if (printed.mrp.value !== null && printed.purchaseRate.value !== null) {
      commercialMetrics = calculateCommercialMetrics(
        printed.purchaseRate.value,
        printed.mrp.value,
        printed.discountPercent.value ?? 0,
        derivedScheme,
        effectiveGstPercent ?? 0,
      );
    }

    globalIssues.push(...lineIssues);

    return {
      lineIndex,
      printed,
      calculated: {
        effectiveGstPercent,
        effectiveGstSource,
        derivedScheme,
        derivedSchemeSource,
        expectedGrossAmount,
        commercialMetrics,
      },
      validationIssues: lineIssues,
    };
  });

  const lineAmounts = lineItems
    .map((li) => li.printed.netLineAmount.value)
    .filter((v): v is number => v !== null);
  const calculatedLineAmountSum =
    lineAmounts.length > 0 ? round2(lineAmounts.reduce((a, b) => a + b, 0)) : null;

  const criticalHeaderMissing = [
    header.supplierName,
    header.invoiceNumber,
    header.invoiceDate,
  ].filter((f) => f.value === null).length;

  const criticalLineMissing = lineItems.reduce((count, li) => {
    const missing = [
      li.printed.brandName.value === null && li.printed.productDescription.value === null,
      li.printed.batchNumber.value === null,
      li.printed.expiryDate.value === null,
      li.printed.mrp.value === null,
      li.printed.purchaseRate.value === null,
    ].filter(Boolean).length;
    return count + missing;
  }, 0);

  return {
    header,
    calculatedTotals: {
      calculatedGstSum,
      calculatedGstSource,
      calculatedLineAmountSum,
    },
    lineItems,
    validationIssues: globalIssues,
    warnings: raw.warnings,
    unresolvedFieldCount: criticalHeaderMissing + criticalLineMissing,
  };
}
