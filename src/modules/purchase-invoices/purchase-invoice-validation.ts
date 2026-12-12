import {
  calculateCommercialMetrics,
  type CommercialMetrics,
} from '../../common/commercial.utils.js';
import type {
  GeminiRawInvoiceHeader,
  GeminiRawInvoiceLineItem,
  GeminiRawInvoiceResponse,
  InvoiceDateValue,
  InvoiceDocumentClassification,
  InvoiceExtractedField,
} from './purchase-invoice.schemas.js';

export interface InvoiceValidationIssue {
  scope: 'HEADER' | 'LINE_ITEM' | 'DOCUMENT';
  lineIndex?: number;
  field: string;
  code: string;
  severity: 'ERROR' | 'WARNING';
  message: string;
}

export interface ValidatedInvoiceDocumentClassification extends InvoiceDocumentClassification {
  requiresDocumentReview: boolean;
}

export interface CalculatedLineCommercials {
  /** Effective purchase rate recovered from purchaseRate, PTR, or rateAfterDiscount (when unambiguous). */
  effectivePurchaseRate: number | null;
  effectivePurchaseRateSource:
    | 'PRINTED_PURCHASE_RATE'
    | 'PRINTED_PTR'
    | 'PRINTED_RATE_AFTER_DISCOUNT'
    | 'NONE';
  /** Combined GST % derived either directly from printed gstPercent or deterministically from SGST+CGST / IGST / gstAmount. */
  effectiveGstPercent: number | null;
  effectiveGstSource:
    | 'PRINTED_GST'
    | 'CALCULATED_SGST_PLUS_CGST'
    | 'PRINTED_IGST'
    | 'CALCULATED_FROM_GST_AMOUNT'
    | 'NONE';
  /** Effective discount % either printed on the line or transparently derived from line discountAmount or header totalDiscountAmount. */
  effectiveDiscountPercent: number | null;
  effectiveDiscountSource:
    | 'PRINTED_LINE_DISCOUNT'
    | 'CALCULATED_FROM_LINE_DISCOUNT_AMOUNT'
    | 'CALCULATED_FROM_HEADER_DISCOUNT'
    | 'NONE';
  /** Derived scheme text e.g. "50+10" when both paid qty and free qty are printed. */
  derivedScheme: string | null;
  derivedSchemeSource: 'PRINTED' | 'CALCULATED_FROM_QTY_FREE' | 'NONE';
  /** Deterministic expected gross line amount = quantity * effectivePurchaseRate (when both printed). */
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
  impliedHeaderDiscountPercent: number | null;
  expectedNetTotal: number | null;
  roundingDifference: number | null;
  roundingExplanation: string | null;
}

export interface ValidatedInvoiceExtraction {
  documentClassification: ValidatedInvoiceDocumentClassification;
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

const PACKAGING_ONLY_EVIDENCE_PATTERN =
  /\b(?:schedule\s+h1?\s*prescription|each\s+(?:film\s+coated\s+)?(?:tablet|capsule|5\s*ml)\s+contains|manufactured\s+(?:by|for)\s*[:.]|mfd\.?\s+in\s+india\s+by|per\s+\d+\s+(?:tablets?|capsules?)|mfg\.?\s*date|keep\s+(?:the\s+)?medicine\s+out\s+of\s+reach\s+of\s+children|shake\s+well\s+before)\b/i;

function evaluateDocumentClassification(
  raw: GeminiRawInvoiceResponse,
  header: GeminiRawInvoiceHeader,
  lineItems: readonly ValidatedInvoiceLineItem[],
  issues: InvoiceValidationIssue[],
): ValidatedInvoiceDocumentClassification {
  const rawClass: InvoiceDocumentClassification = raw.documentClassification ?? {
    documentType: 'PURCHASE_INVOICE',
    confidence: 'MEDIUM',
    reason: 'Invoice structure evaluated from extracted fields.',
    detectedIndicators: [],
  };

  // Deterministic cross-check: catch medicine carton side panels or bottle labels
  // even if the LLM mistakenly tried to treat them as a purchase invoice.
  const allEvidenceText = [
    rawClass.reason ?? '',
    ...rawClass.detectedIndicators,
    header.supplierName.evidenceText ?? '',
    header.supplierAddress.evidenceText ?? '',
    ...lineItems.map((li) => li.printed.productDescription.evidenceText ?? ''),
  ].join(' ');

  const hasInvoiceCommercialSignals = Boolean(
    header.invoiceNumber.value ||
      header.supplierGstin.value ||
      header.taxableAmount.value !== null ||
      header.invoiceTotal.value !== null ||
      lineItems.some(
        (li) =>
          li.printed.purchaseRate.value !== null ||
          li.printed.netLineAmount.value !== null ||
          li.calculated.effectiveGstPercent !== null,
      ),
  );

  let documentType = rawClass.documentType;
  let confidence = rawClass.confidence;
  let reason = rawClass.reason;
  const detectedIndicators = [...rawClass.detectedIndicators];

  if (
    documentType === 'PURCHASE_INVOICE' &&
    !hasInvoiceCommercialSignals &&
    PACKAGING_ONLY_EVIDENCE_PATTERN.test(allEvidenceText)
  ) {
    documentType = 'MEDICINE_PACKAGING';
    confidence = 'HIGH';
    reason =
      'Deterministic guard detected medicine packaging text (composition/Schedule H/manufacturing panel) without invoice number, GSTIN, purchase rate, or bill totals.';
    detectedIndicators.push('Deterministic packaging-panel override');
  } else if (
    documentType === 'PURCHASE_INVOICE' &&
    !hasInvoiceCommercialSignals &&
    lineItems.length === 0
  ) {
    confidence = 'LOW';
    reason =
      'No invoice number, supplier GSTIN, commercial rate, or bill totals were detected. Verify that this image is a purchase invoice.';
  }

  const requiresDocumentReview =
    documentType !== 'PURCHASE_INVOICE' || confidence === 'LOW';

  if (documentType !== 'PURCHASE_INVOICE') {
    issues.push({
      scope: 'DOCUMENT',
      field: 'documentClassification',
      code: 'NON_INVOICE_DOCUMENT_DETECTED',
      severity: 'ERROR',
      message:
        documentType === 'MEDICINE_PACKAGING' || documentType === 'MEDICINE_LABEL'
          ? `Uploaded image looks like ${documentType === 'MEDICINE_LABEL' ? 'a medicine bottle/label' : 'medicine packaging (carton/box panel)'}, not a distributor purchase invoice. Use Medicine Packaging OCR instead.`
          : 'Uploaded image could not be verified as a distributor purchase invoice. Capture a clear full-page photo of the GST invoice.',
    });
  } else if (confidence === 'LOW') {
    issues.push({
      scope: 'DOCUMENT',
      field: 'documentClassification',
      code: 'UNCERTAIN_DOCUMENT_CLASSIFICATION',
      severity: 'WARNING',
      message:
        'Document classification confidence is low; confirm that this image is a distributor purchase invoice before saving.',
    });
  }

  return {
    documentType,
    confidence,
    reason,
    detectedIndicators,
    requiresDocumentReview,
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

  // First pass: calculate printed line-amount sum so we can transparently derive invoice-level discount %
  // when discount is printed only in the bottom summary table (e.g., DISC. 422.75 on SUB TOTAL 8900.00 = 4.75%)
  const rawLineAmounts = raw.lineItems
    .map((li) => li.netLineAmount.value)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  const preCalculatedLineSum =
    rawLineAmounts.length > 0 ? round2(rawLineAmounts.reduce((a, b) => a + b, 0)) : null;

  const anyLineHasPrintedDiscount = raw.lineItems.some(
    (li) => li.discountPercent.value !== null && li.discountPercent.value > 0,
  );
  let impliedHeaderDiscountPercent: number | null = null;
  if (
    !anyLineHasPrintedDiscount &&
    header.totalDiscountAmount.value !== null &&
    header.totalDiscountAmount.value > 0
  ) {
    const discountBase =
      preCalculatedLineSum && preCalculatedLineSum > 0
        ? preCalculatedLineSum
        : header.taxableAmount.value !== null && header.taxableAmount.value >= 0
          ? round2(header.taxableAmount.value + header.totalDiscountAmount.value)
          : null;
    if (discountBase && discountBase > 0) {
      const pct = round2((header.totalDiscountAmount.value / discountBase) * 100);
      if (pct > 0 && pct <= 100) {
        impliedHeaderDiscountPercent = pct;
      }
    }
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

    // Deterministic effective purchase rate recovery (purchaseRate > ptr > unambiguous rateAfterDiscount)
    let effectivePurchaseRate: number | null = null;
    let effectivePurchaseRateSource: CalculatedLineCommercials['effectivePurchaseRateSource'] = 'NONE';
    if (printed.purchaseRate.value !== null) {
      effectivePurchaseRate = round2(printed.purchaseRate.value);
      effectivePurchaseRateSource = 'PRINTED_PURCHASE_RATE';
    } else if (printed.ptr.value !== null) {
      effectivePurchaseRate = round2(printed.ptr.value);
      effectivePurchaseRateSource = 'PRINTED_PTR';
    } else if (printed.rateAfterDiscount.value !== null) {
      const hasSeparateDiscount =
        (printed.discountPercent.value !== null && printed.discountPercent.value > 0) ||
        (printed.discountAmount.value !== null && printed.discountAmount.value > 0);
      if (!hasSeparateDiscount) {
        effectivePurchaseRate = round2(printed.rateAfterDiscount.value);
        effectivePurchaseRateSource = 'PRINTED_RATE_AFTER_DISCOUNT';
      } else {
        lineIssues.push({
          scope: 'LINE_ITEM',
          lineIndex,
          field: 'purchaseRate',
          code: 'RATE_AFTER_DISCOUNT_AMBIGUOUS',
          severity: 'WARNING',
          message:
            'Only rate-after-discount and a separate discount were printed without a pre-discount rate; verify purchase rate manually to avoid double-counting discount.',
        });
      }
    }

    // Commercial sanity guard: effectivePurchaseRate > MRP suggests potential column swap
    if (
      printed.mrp.value !== null &&
      effectivePurchaseRate !== null &&
      effectivePurchaseRate > printed.mrp.value
    ) {
      lineIssues.push({
        scope: 'LINE_ITEM',
        lineIndex,
        field: 'purchaseRate',
        code: 'PURCHASE_RATE_EXCEEDS_MRP',
        severity: 'WARNING',
        message: `Purchase rate (₹${effectivePurchaseRate}) exceeds printed MRP (₹${printed.mrp.value}); verify MRP vs Purchase Rate columns.`,
      });
    }

    // Expected gross amount (paid qty * effectivePurchaseRate)
    let expectedGrossAmount: number | null = null;
    if (printed.quantity.value !== null && effectivePurchaseRate !== null) {
      expectedGrossAmount = round2(printed.quantity.value * effectivePurchaseRate);
    }

    // Deterministic discount % derivation (never overwrites printed.discountPercent!)
    let effectiveDiscountPercent: number | null = null;
    let effectiveDiscountSource: CalculatedLineCommercials['effectiveDiscountSource'] = 'NONE';
    if (printed.discountPercent.value !== null) {
      effectiveDiscountPercent = round2(printed.discountPercent.value);
      effectiveDiscountSource = 'PRINTED_LINE_DISCOUNT';
    } else if (
      printed.discountAmount.value !== null &&
      printed.discountAmount.value >= 0 &&
      expectedGrossAmount !== null &&
      expectedGrossAmount > 0 &&
      effectivePurchaseRateSource !== 'PRINTED_RATE_AFTER_DISCOUNT'
    ) {
      // Only derive % when the base amount is unambiguous (paid qty * rate) and discount <= gross.
      // If freeQuantity > 0 and netLineAmount does not support paid-qty gross basis, leave unset as ambiguous.
      const candidatePct = round2((printed.discountAmount.value / expectedGrossAmount) * 100);
      const hasFreeQty = (printed.freeQuantity.value ?? 0) > 0;
      let isAmbiguousBasis = candidatePct < 0 || candidatePct > 100;
      if (!isAmbiguousBasis && hasFreeQty && printed.netLineAmount.value !== null) {
        const postDiscBase = expectedGrossAmount - printed.discountAmount.value;
        // Net line amount should be >= postDiscBase (before GST) and <= postDiscBase * 1.30 (after up to 28% GST)
        if (
          printed.netLineAmount.value < postDiscBase * 0.95 ||
          printed.netLineAmount.value > postDiscBase * 1.32
        ) {
          isAmbiguousBasis = true;
        }
      }
      if (!isAmbiguousBasis) {
        effectiveDiscountPercent = candidatePct;
        effectiveDiscountSource = 'CALCULATED_FROM_LINE_DISCOUNT_AMOUNT';
      } else {
        lineIssues.push({
          scope: 'LINE_ITEM',
          lineIndex,
          field: 'discountPercent',
          code: 'DISCOUNT_BASIS_AMBIGUOUS',
          severity: 'WARNING',
          message: `Line discount amount (₹${printed.discountAmount.value}) could not be unambiguously converted to a percentage; review manually.`,
        });
      }
    } else if (impliedHeaderDiscountPercent !== null) {
      effectiveDiscountPercent = impliedHeaderDiscountPercent;
      effectiveDiscountSource = 'CALCULATED_FROM_HEADER_DISCOUNT';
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
    } else if (
      printed.gstAmount.value !== null &&
      printed.gstAmount.value >= 0 &&
      expectedGrossAmount !== null &&
      expectedGrossAmount > 0
    ) {
      // Derive GST % from gstAmount ONLY when taxable base is established and matches a standard GST slab (0, 5, 12, 18, 28%)
      const discountAmt =
        printed.discountAmount.value !== null
          ? printed.discountAmount.value
          : effectiveDiscountPercent !== null
            ? round2((expectedGrossAmount * effectiveDiscountPercent) / 100)
            : 0;
      const taxableBase = round2(expectedGrossAmount - discountAmt);
      if (taxableBase > 0) {
        const rawGstPct = (printed.gstAmount.value / taxableBase) * 100;
        const standardSlabs = [0, 5, 12, 18, 28];
        const matchedSlab = standardSlabs.find((slab) => Math.abs(rawGstPct - slab) <= 0.5);
        if (matchedSlab !== undefined) {
          effectiveGstPercent = matchedSlab;
          effectiveGstSource = 'CALCULATED_FROM_GST_AMOUNT';
        } else {
          lineIssues.push({
            scope: 'LINE_ITEM',
            lineIndex,
            field: 'gstPercent',
            code: 'GST_BASIS_AMBIGUOUS',
            severity: 'WARNING',
            message: `Printed GST amount (₹${printed.gstAmount.value}) did not cleanly match a standard GST slab on taxable base ₹${taxableBase}; enter GST % manually.`,
          });
        }
      }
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

    // Expected gross amount cross-check (paid qty * effectivePurchaseRate)
    if (expectedGrossAmount !== null && printed.netLineAmount.value !== null) {
      if (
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

    // Compute authoritative margin metrics via existing commercial.utils.ts when MRP & effectivePurchaseRate exist
    let commercialMetrics: CommercialMetrics | null = null;
    if (printed.mrp.value !== null && effectivePurchaseRate !== null) {
      commercialMetrics = calculateCommercialMetrics(
        effectivePurchaseRate,
        printed.mrp.value,
        effectiveDiscountPercent ?? 0,
        derivedScheme,
        effectiveGstPercent ?? 0,
      );
    }

    globalIssues.push(...lineIssues);

    return {
      lineIndex,
      printed,
      calculated: {
        effectivePurchaseRate,
        effectivePurchaseRateSource,
        effectiveGstPercent,
        effectiveGstSource,
        effectiveDiscountPercent,
        effectiveDiscountSource,
        derivedScheme,
        derivedSchemeSource,
        expectedGrossAmount,
        commercialMetrics,
      },
      validationIssues: lineIssues,
    };
  });

  const documentClassification = evaluateDocumentClassification(
    raw,
    header,
    lineItems,
    globalIssues,
  );

  const lineAmounts = lineItems
    .map((li) => li.printed.netLineAmount.value)
    .filter((v): v is number => v !== null);
  const calculatedLineAmountSum =
    lineAmounts.length > 0 ? round2(lineAmounts.reduce((a, b) => a + b, 0)) : null;

  // Transparently compute expected net total and explain any rounding difference without forcing totals to match
  let expectedNetTotal: number | null = null;
  let roundingDifference: number | null = null;
  let roundingExplanation: string | null = null;

  if (header.taxableAmount.value !== null && calculatedGstSum !== null) {
    expectedNetTotal = round2(
      header.taxableAmount.value + calculatedGstSum + (header.otherCharges.value ?? 0),
    );
    if (header.invoiceTotal.value !== null) {
      roundingDifference = round2(header.invoiceTotal.value - expectedNetTotal);
      if (Math.abs(roundingDifference) > 0 && Math.abs(roundingDifference) <= 1.0) {
        roundingExplanation = `Printed Party Total (₹${header.invoiceTotal.value.toFixed(2)}) reflects a ₹${roundingDifference.toFixed(2)} rounding adjustment compared to calculated Net Total (₹${expectedNetTotal.toFixed(2)}).`;
      } else if (Math.abs(roundingDifference) > 1.0) {
        roundingExplanation = `Printed Party Total (₹${header.invoiceTotal.value.toFixed(2)}) differs from calculated Net Total (₹${expectedNetTotal.toFixed(2)}) by ₹${roundingDifference.toFixed(2)}; verify discount, charges, or tax lines.`;
        globalIssues.push({
          scope: 'HEADER',
          field: 'invoiceTotal',
          code: 'INVOICE_TOTAL_VARIANCE',
          severity: 'WARNING',
          message: roundingExplanation,
        });
      }
    }
  }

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
    documentClassification,
    header,
    calculatedTotals: {
      calculatedGstSum,
      calculatedGstSource,
      calculatedLineAmountSum,
      impliedHeaderDiscountPercent,
      expectedNetTotal,
      roundingDifference,
      roundingExplanation,
    },
    lineItems,
    validationIssues: globalIssues,
    warnings: raw.warnings,
    unresolvedFieldCount: criticalHeaderMissing + criticalLineMissing,
  };
}
