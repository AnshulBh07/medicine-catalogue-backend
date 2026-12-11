import { z } from 'zod';
import { strictMoney, strictPercent } from '../../common/validation.utils.js';
import { assistedImageInputSchema } from '../ocr/ocr-ai-extraction.schemas.js';
import { MAX_ASSISTED_OCR_IMAGES } from '../ocr/ocr-image-preprocess.service.js';

export const INVOICE_FIELD_STATUSES = [
  'FOUND',
  'NOT_FOUND',
  'UNREADABLE',
  'AMBIGUOUS',
  'CONFLICT',
] as const;

export type InvoiceFieldStatus = (typeof INVOICE_FIELD_STATUSES)[number];

const invoiceFieldStatusSchema = z.enum(INVOICE_FIELD_STATUSES);

/* -------------------------------------------------------------------------- */
/* HTTP Request Schema: POST /api/v1/purchase-invoices/extract                */
/* -------------------------------------------------------------------------- */

export const extractPurchaseInvoiceRequestSchema = z
  .object({
    consentGranted: z.boolean({
      error: 'Explicit consentGranted boolean is required',
    }),
    images: z
      .array(assistedImageInputSchema)
      .min(1, 'At least 1 purchase invoice image is required')
      .max(
        MAX_ASSISTED_OCR_IMAGES,
        `At most ${MAX_ASSISTED_OCR_IMAGES} purchase invoice images are allowed`,
      ),
  })
  .strict();

export type ExtractPurchaseInvoiceRequestInput = z.infer<
  typeof extractPurchaseInvoiceRequestSchema
>;

/* -------------------------------------------------------------------------- */
/* Strict Zod Schemas for Validating Gemini Invoice Structured Output         */
/* -------------------------------------------------------------------------- */

function createInvoiceFieldSchema<T extends z.ZodTypeAny>(valueSchema: T) {
  return z
    .object({
      value: valueSchema.nullable(),
      status: invoiceFieldStatusSchema,
      evidenceText: z.string().max(1000).nullable(),
      sourceImageIndex: z.number().int().min(0).max(MAX_ASSISTED_OCR_IMAGES - 1).nullable(),
      uncertaintyReason: z.string().max(500).nullable(),
    })
    .strict();
}

export interface InvoiceExtractedField<T> {
  value: T | null;
  status: InvoiceFieldStatus;
  evidenceText: string | null;
  sourceImageIndex: number | null;
  uncertaintyReason: string | null;
}

export const invoiceDateValueSchema = z
  .object({
    year: z.number().int().min(1970).max(2100),
    month: z.number().int().min(1).max(12),
    day: z.number().int().min(1).max(31).nullable(),
    precision: z.enum(['MONTH_YEAR', 'FULL_DATE']),
    normalized: z.string().trim().min(7).max(10),
    rawText: z.string().trim().min(1).max(80),
  })
  .strict();

export type InvoiceDateValue = z.infer<typeof invoiceDateValueSchema>;

export const invoiceHeaderRawSchema = z
  .object({
    supplierName: createInvoiceFieldSchema(z.string().trim().min(1).max(255)),
    supplierAddress: createInvoiceFieldSchema(z.string().trim().min(1).max(1000)),
    supplierGstin: createInvoiceFieldSchema(z.string().trim().min(1).max(30)),
    supplierPhone: createInvoiceFieldSchema(z.string().trim().min(1).max(100)),
    supplierDrugLicense: createInvoiceFieldSchema(z.string().trim().min(1).max(150)),
    invoiceNumber: createInvoiceFieldSchema(z.string().trim().min(1).max(100)),
    invoiceDate: createInvoiceFieldSchema(invoiceDateValueSchema),
    purchaseOrderNumber: createInvoiceFieldSchema(z.string().trim().min(1).max(100)),
    taxableAmount: createInvoiceFieldSchema(z.number().finite().min(0).max(1_000_000_000)),
    cgstAmount: createInvoiceFieldSchema(z.number().finite().min(0).max(1_000_000_000)),
    sgstAmount: createInvoiceFieldSchema(z.number().finite().min(0).max(1_000_000_000)),
    igstAmount: createInvoiceFieldSchema(z.number().finite().min(0).max(1_000_000_000)),
    totalGstAmount: createInvoiceFieldSchema(z.number().finite().min(0).max(1_000_000_000)),
    totalDiscountAmount: createInvoiceFieldSchema(z.number().finite().min(0).max(1_000_000_000)),
    otherCharges: createInvoiceFieldSchema(z.number().finite().min(-1_000_000).max(1_000_000_000)),
    invoiceTotal: createInvoiceFieldSchema(z.number().finite().min(0).max(1_000_000_000)),
  })
  .strict();

export const invoiceLineItemRawSchema = z
  .object({
    lineIndex: z.number().int().min(0).max(200),
    productDescription: createInvoiceFieldSchema(z.string().trim().min(1).max(400)),
    brandName: createInvoiceFieldSchema(z.string().trim().min(1).max(255)),
    manufacturer: createInvoiceFieldSchema(z.string().trim().min(1).max(255)),
    packSizeText: createInvoiceFieldSchema(z.string().trim().min(1).max(100)),
    hsnCode: createInvoiceFieldSchema(z.string().trim().min(1).max(30)),
    batchNumber: createInvoiceFieldSchema(z.string().trim().min(1).max(100)),
    expiryDate: createInvoiceFieldSchema(invoiceDateValueSchema),
    quantity: createInvoiceFieldSchema(z.number().finite().min(0).max(1_000_000)),
    freeQuantity: createInvoiceFieldSchema(z.number().finite().min(0).max(1_000_000)),
    schemeText: createInvoiceFieldSchema(z.string().trim().min(1).max(100)),
    mrp: createInvoiceFieldSchema(z.number().finite().min(0).max(1_000_000)),
    purchaseRate: createInvoiceFieldSchema(z.number().finite().min(0).max(1_000_000)),
    ptr: createInvoiceFieldSchema(z.number().finite().min(0).max(1_000_000)),
    rateAfterDiscount: createInvoiceFieldSchema(z.number().finite().min(0).max(1_000_000)),
    discountPercent: createInvoiceFieldSchema(z.number().finite().min(0).max(100)),
    discountAmount: createInvoiceFieldSchema(z.number().finite().min(0).max(1_000_000_000)),
    sgstPercent: createInvoiceFieldSchema(z.number().finite().min(0).max(100)),
    cgstPercent: createInvoiceFieldSchema(z.number().finite().min(0).max(100)),
    igstPercent: createInvoiceFieldSchema(z.number().finite().min(0).max(100)),
    gstPercent: createInvoiceFieldSchema(z.number().finite().min(0).max(100)),
    gstAmount: createInvoiceFieldSchema(z.number().finite().min(0).max(1_000_000_000)),
    netLineAmount: createInvoiceFieldSchema(z.number().finite().min(0).max(1_000_000_000)),
  })
  .strict();

export const INVOICE_DOCUMENT_TYPES = [
  'PURCHASE_INVOICE',
  'MEDICINE_PACKAGING',
  'MEDICINE_LABEL',
  'UNRECOGNIZED',
] as const;

export const INVOICE_CLASSIFICATION_CONFIDENCE = ['HIGH', 'MEDIUM', 'LOW'] as const;

export type InvoiceDocumentType = (typeof INVOICE_DOCUMENT_TYPES)[number];
export type InvoiceClassificationConfidence = (typeof INVOICE_CLASSIFICATION_CONFIDENCE)[number];

export const invoiceDocumentClassificationSchema = z
  .object({
    documentType: z.enum(INVOICE_DOCUMENT_TYPES),
    confidence: z.enum(INVOICE_CLASSIFICATION_CONFIDENCE),
    reason: z.string().trim().min(1).max(500),
    detectedIndicators: z.array(z.string().trim().min(1).max(120)).max(10),
  })
  .strict();

export type InvoiceDocumentClassification = z.infer<typeof invoiceDocumentClassificationSchema>;

export const geminiRawInvoiceResponseSchema = z
  .object({
    documentClassification: invoiceDocumentClassificationSchema.optional(),
    invoiceHeader: invoiceHeaderRawSchema,
    lineItems: z.array(invoiceLineItemRawSchema).max(100),
    warnings: z.array(z.string().trim().min(1).max(500)).max(30),
  })
  .strict();

export type GeminiRawInvoiceHeader = z.infer<typeof invoiceHeaderRawSchema>;
export type GeminiRawInvoiceLineItem = z.infer<typeof invoiceLineItemRawSchema>;
export type GeminiRawInvoiceResponse = z.infer<typeof geminiRawInvoiceResponseSchema>;

/* -------------------------------------------------------------------------- */
/* Compact Gemini Wire Schema (Avoids Gemini FSM State-Limit 400 Errors)      */
/* Validated strictly with Zod and expanded to GeminiRawInvoiceResponse.      */
/* -------------------------------------------------------------------------- */

export const compactInvoiceFlagSchema = z
  .object({
    fieldPath: z.string().trim().min(1).max(120),
    status: z.enum(['UNREADABLE', 'AMBIGUOUS', 'CONFLICT']),
    evidenceText: z.string().max(500).nullable(),
    uncertaintyReason: z.string().max(500).nullable(),
  })
  .strict();

export const compactGeminiInvoiceResponseSchema = z
  .object({
    documentType: z.enum(INVOICE_DOCUMENT_TYPES).optional(),
    documentConfidence: z.enum(INVOICE_CLASSIFICATION_CONFIDENCE).optional(),
    documentReason: z.string().trim().min(1).max(500).optional(),
    documentIndicators: z.array(z.string().trim().min(1).max(120)).max(10).optional(),
    header: z
      .object({
        supplierName: z.string().trim().min(1).max(255).nullable(),
        supplierAddress: z.string().trim().min(1).max(1000).nullable(),
        supplierGstin: z.string().trim().min(1).max(30).nullable(),
        supplierPhone: z.string().trim().min(1).max(100).nullable(),
        supplierDrugLicense: z.string().trim().min(1).max(150).nullable(),
        invoiceNumber: z.string().trim().min(1).max(100).nullable(),
        invoiceDateRaw: z.string().trim().min(1).max(80).nullable(),
        invoiceDateNormalized: z.string().trim().min(7).max(10).nullable(),
        purchaseOrderNumber: z.string().trim().min(1).max(100).nullable(),
        taxableAmount: z.number().finite().min(0).max(1_000_000_000).nullable(),
        cgstAmount: z.number().finite().min(0).max(1_000_000_000).nullable(),
        sgstAmount: z.number().finite().min(0).max(1_000_000_000).nullable(),
        igstAmount: z.number().finite().min(0).max(1_000_000_000).nullable(),
        totalGstAmount: z.number().finite().min(0).max(1_000_000_000).nullable(),
        totalDiscountAmount: z.number().finite().min(0).max(1_000_000_000).nullable(),
        otherCharges: z.number().finite().min(-1_000_000).max(1_000_000_000).nullable(),
        invoiceTotal: z.number().finite().min(0).max(1_000_000_000).nullable(),
        headerEvidenceText: z.string().max(1500).nullable(),
        sourceImageIndex: z.number().int().min(0).max(MAX_ASSISTED_OCR_IMAGES - 1).nullable(),
      })
      .strict(),
    lineItems: z
      .array(
        z
          .object({
            lineIndex: z.number().int().min(0).max(200),
            productDescription: z.string().trim().min(1).max(400).nullable(),
            brandName: z.string().trim().min(1).max(255).nullable(),
            manufacturer: z.string().trim().min(1).max(255).nullable(),
            packSizeText: z.string().trim().min(1).max(100).nullable(),
            hsnCode: z.string().trim().min(1).max(30).nullable(),
            batchNumber: z.string().trim().min(1).max(100).nullable(),
            expiryDateRaw: z.string().trim().min(1).max(80).nullable(),
            expiryDateNormalized: z.string().trim().min(7).max(10).nullable(),
            quantity: z.number().finite().min(0).max(1_000_000).nullable(),
            freeQuantity: z.number().finite().min(0).max(1_000_000).nullable(),
            schemeText: z.string().trim().min(1).max(100).nullable(),
            mrp: z.number().finite().min(0).max(1_000_000).nullable(),
            purchaseRate: z.number().finite().min(0).max(1_000_000).nullable(),
            ptr: z.number().finite().min(0).max(1_000_000).nullable(),
            rateAfterDiscount: z.number().finite().min(0).max(1_000_000).nullable(),
            discountPercent: z.number().finite().min(0).max(100).nullable(),
            discountAmount: z.number().finite().min(0).max(1_000_000_000).nullable(),
            sgstPercent: z.number().finite().min(0).max(100).nullable(),
            cgstPercent: z.number().finite().min(0).max(100).nullable(),
            igstPercent: z.number().finite().min(0).max(100).nullable(),
            gstPercent: z.number().finite().min(0).max(100).nullable(),
            gstAmount: z.number().finite().min(0).max(1_000_000_000).nullable(),
            netLineAmount: z.number().finite().min(0).max(1_000_000_000).nullable(),
            rowEvidenceText: z.string().max(1000).nullable(),
            sourceImageIndex: z.number().int().min(0).max(MAX_ASSISTED_OCR_IMAGES - 1).nullable(),
          })
          .strict(),
      )
      .max(100),
    uncertainFields: z.array(compactInvoiceFlagSchema).max(40),
    warnings: z.array(z.string().trim().min(1).max(500)).max(30),
  })
  .strict();

export type CompactGeminiInvoiceResponse = z.infer<typeof compactGeminiInvoiceResponseSchema>;

function parseCompactDate(
  rawText: string | null,
  normalized: string | null,
): InvoiceDateValue | null {
  if (!normalized && !rawText) return null;
  const candidate = (normalized ?? rawText ?? '').trim();
  const fullMatch = candidate.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (fullMatch) {
    return {
      year: Number(fullMatch[1]),
      month: Number(fullMatch[2]),
      day: Number(fullMatch[3]),
      precision: 'FULL_DATE',
      normalized: `${fullMatch[1]}-${String(Number(fullMatch[2])).padStart(2, '0')}-${String(Number(fullMatch[3])).padStart(2, '0')}`,
      rawText: rawText ?? candidate,
    };
  }
  const ymMatch = candidate.match(/^(\d{4})-(\d{1,2})$/);
  if (ymMatch) {
    return {
      year: Number(ymMatch[1]),
      month: Number(ymMatch[2]),
      day: null,
      precision: 'MONTH_YEAR',
      normalized: `${ymMatch[1]}-${String(Number(ymMatch[2])).padStart(2, '0')}`,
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
  const dmySlash = candidate.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
  if (dmySlash) {
    const d = Number(dmySlash[1]);
    const m = Number(dmySlash[2]);
    const yRaw = Number(dmySlash[3]);
    const y = yRaw < 100 ? 2000 + yRaw : yRaw;
    return {
      year: y,
      month: m,
      day: d,
      precision: 'FULL_DATE',
      normalized: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
      rawText: rawText ?? candidate,
    };
  }
  return null;
}

/**
 * Expands a compact Gemini wire response into the canonical per-field
 * GeminiRawInvoiceResponse contract (preserving status, evidenceText, and uncertaintyReason).
 */
export function expandCompactInvoiceToRaw(
  compact: CompactGeminiInvoiceResponse,
): GeminiRawInvoiceResponse {
  const flagMap = new Map(
    compact.uncertainFields.map((f) => [f.fieldPath.trim().toLowerCase(), f]),
  );

  const wrapField = <T>(
    fieldPath: string,
    value: T | null,
    defaultEvidence: string | null,
    sourceImageIndex: number | null,
  ): InvoiceExtractedField<T> => {
    const flag = flagMap.get(fieldPath.toLowerCase());
    if (flag) {
      return {
        value: flag.status === 'UNREADABLE' ? null : value,
        status: flag.status,
        evidenceText: flag.evidenceText ?? defaultEvidence,
        sourceImageIndex: sourceImageIndex ?? 0,
        uncertaintyReason: flag.uncertaintyReason ?? `Flagged as ${flag.status}.`,
      };
    }
    if (value === null) {
      return {
        value: null,
        status: 'NOT_FOUND',
        evidenceText: null,
        sourceImageIndex: null,
        uncertaintyReason: null,
      };
    }
    return {
      value,
      status: 'FOUND',
      evidenceText: defaultEvidence ?? String(value),
      sourceImageIndex: sourceImageIndex ?? 0,
      uncertaintyReason: null,
    };
  };

  const h = compact.header;
  const hIdx = h.sourceImageIndex ?? 0;
  const hEv = h.headerEvidenceText;
  const invoiceDateVal = parseCompactDate(h.invoiceDateRaw, h.invoiceDateNormalized);

  return {
    ...(compact.documentType
      ? {
          documentClassification: {
            documentType: compact.documentType,
            confidence: compact.documentConfidence ?? 'MEDIUM',
            reason: compact.documentReason ?? 'Document type classified during invoice extraction.',
            detectedIndicators: compact.documentIndicators ?? [],
          },
        }
      : {}),
    invoiceHeader: {
      supplierName: wrapField('header.supplierName', h.supplierName, h.supplierName ?? hEv, hIdx),
      supplierAddress: wrapField('header.supplierAddress', h.supplierAddress, h.supplierAddress ?? hEv, hIdx),
      supplierGstin: wrapField('header.supplierGstin', h.supplierGstin, h.supplierGstin ? `GSTIN: ${h.supplierGstin}` : hEv, hIdx),
      supplierPhone: wrapField('header.supplierPhone', h.supplierPhone, h.supplierPhone, hIdx),
      supplierDrugLicense: wrapField('header.supplierDrugLicense', h.supplierDrugLicense, h.supplierDrugLicense, hIdx),
      invoiceNumber: wrapField('header.invoiceNumber', h.invoiceNumber, h.invoiceNumber ? `Inv.No.: ${h.invoiceNumber}` : hEv, hIdx),
      invoiceDate: wrapField('header.invoiceDate', invoiceDateVal, h.invoiceDateRaw ?? invoiceDateVal?.normalized ?? hEv, hIdx),
      purchaseOrderNumber: wrapField('header.purchaseOrderNumber', h.purchaseOrderNumber, h.purchaseOrderNumber, hIdx),
      taxableAmount: wrapField('header.taxableAmount', h.taxableAmount, h.taxableAmount !== null ? `Taxable: ${h.taxableAmount}` : null, hIdx),
      cgstAmount: wrapField('header.cgstAmount', h.cgstAmount, h.cgstAmount !== null ? `CGST: ${h.cgstAmount}` : null, hIdx),
      sgstAmount: wrapField('header.sgstAmount', h.sgstAmount, h.sgstAmount !== null ? `SGST: ${h.sgstAmount}` : null, hIdx),
      igstAmount: wrapField('header.igstAmount', h.igstAmount, h.igstAmount !== null ? `IGST: ${h.igstAmount}` : null, hIdx),
      totalGstAmount: wrapField('header.totalGstAmount', h.totalGstAmount, h.totalGstAmount !== null ? `GST: ${h.totalGstAmount}` : null, hIdx),
      totalDiscountAmount: wrapField('header.totalDiscountAmount', h.totalDiscountAmount, h.totalDiscountAmount !== null ? `Discount: ${h.totalDiscountAmount}` : null, hIdx),
      otherCharges: wrapField('header.otherCharges', h.otherCharges, h.otherCharges !== null ? `Other: ${h.otherCharges}` : null, hIdx),
      invoiceTotal: wrapField('header.invoiceTotal', h.invoiceTotal, h.invoiceTotal !== null ? `Total: ${h.invoiceTotal}` : null, hIdx),
    },
    lineItems: compact.lineItems.map((li, idx) => {
      const lIdx = li.sourceImageIndex ?? 0;
      const rowEv = li.rowEvidenceText;
      const expVal = parseCompactDate(li.expiryDateRaw, li.expiryDateNormalized);
      const p = (name: string) => `lineItems[${idx}].${name}`;
      return {
        lineIndex: idx,
        productDescription: wrapField(p('productDescription'), li.productDescription, rowEv ?? li.productDescription, lIdx),
        brandName: wrapField(p('brandName'), li.brandName, li.brandName ?? rowEv, lIdx),
        manufacturer: wrapField(p('manufacturer'), li.manufacturer, li.manufacturer ?? rowEv, lIdx),
        packSizeText: wrapField(p('packSizeText'), li.packSizeText, li.packSizeText ?? rowEv, lIdx),
        hsnCode: wrapField(p('hsnCode'), li.hsnCode, li.hsnCode ?? rowEv, lIdx),
        batchNumber: wrapField(p('batchNumber'), li.batchNumber, li.batchNumber ?? rowEv, lIdx),
        expiryDate: wrapField(p('expiryDate'), expVal, li.expiryDateRaw ?? expVal?.normalized ?? rowEv, lIdx),
        quantity: wrapField(p('quantity'), li.quantity, li.schemeText ?? (li.quantity !== null ? String(li.quantity) : null), lIdx),
        freeQuantity: wrapField(p('freeQuantity'), li.freeQuantity, li.schemeText ?? (li.freeQuantity !== null ? String(li.freeQuantity) : null), lIdx),
        schemeText: wrapField(p('schemeText'), li.schemeText, li.schemeText ?? rowEv, lIdx),
        mrp: wrapField(p('mrp'), li.mrp, li.mrp !== null ? `MRP ${li.mrp}` : null, lIdx),
        purchaseRate: wrapField(p('purchaseRate'), li.purchaseRate, li.purchaseRate !== null ? `Rate ${li.purchaseRate}` : null, lIdx),
        ptr: wrapField(p('ptr'), li.ptr, li.ptr !== null ? `PTR ${li.ptr}` : null, lIdx),
        rateAfterDiscount: wrapField(p('rateAfterDiscount'), li.rateAfterDiscount, li.rateAfterDiscount !== null ? String(li.rateAfterDiscount) : null, lIdx),
        discountPercent: wrapField(p('discountPercent'), li.discountPercent, li.discountPercent !== null ? `Dis% ${li.discountPercent}` : null, lIdx),
        discountAmount: wrapField(p('discountAmount'), li.discountAmount, li.discountAmount !== null ? String(li.discountAmount) : null, lIdx),
        sgstPercent: wrapField(p('sgstPercent'), li.sgstPercent, li.sgstPercent !== null ? `SGST ${li.sgstPercent}%` : null, lIdx),
        cgstPercent: wrapField(p('cgstPercent'), li.cgstPercent, li.cgstPercent !== null ? `CGST ${li.cgstPercent}%` : null, lIdx),
        igstPercent: wrapField(p('igstPercent'), li.igstPercent, li.igstPercent !== null ? `IGST ${li.igstPercent}%` : null, lIdx),
        gstPercent: wrapField(p('gstPercent'), li.gstPercent, li.gstPercent !== null ? `GST ${li.gstPercent}%` : null, lIdx),
        gstAmount: wrapField(p('gstAmount'), li.gstAmount, li.gstAmount !== null ? String(li.gstAmount) : null, lIdx),
        netLineAmount: wrapField(p('netLineAmount'), li.netLineAmount, li.netLineAmount !== null ? `Amount ${li.netLineAmount}` : null, lIdx),
      };
    }),
    warnings: compact.warnings,
  };
}

export const GEMINI_INVOICE_EXTRACTION_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    documentType: { type: 'string', enum: [...INVOICE_DOCUMENT_TYPES] },
    documentConfidence: { type: 'string', enum: [...INVOICE_CLASSIFICATION_CONFIDENCE] },
    documentReason: { type: 'string' },
    documentIndicators: { type: 'array', items: { type: 'string' } },
    header: {
      type: 'object',
      properties: {
        supplierName: { type: ['string', 'null'] },
        supplierAddress: { type: ['string', 'null'] },
        supplierGstin: { type: ['string', 'null'] },
        supplierPhone: { type: ['string', 'null'] },
        supplierDrugLicense: { type: ['string', 'null'] },
        invoiceNumber: { type: ['string', 'null'] },
        invoiceDateRaw: { type: ['string', 'null'] },
        invoiceDateNormalized: { type: ['string', 'null'] },
        purchaseOrderNumber: { type: ['string', 'null'] },
        taxableAmount: { type: ['number', 'null'] },
        cgstAmount: { type: ['number', 'null'] },
        sgstAmount: { type: ['number', 'null'] },
        igstAmount: { type: ['number', 'null'] },
        totalGstAmount: { type: ['number', 'null'] },
        totalDiscountAmount: { type: ['number', 'null'] },
        otherCharges: { type: ['number', 'null'] },
        invoiceTotal: { type: ['number', 'null'] },
        headerEvidenceText: { type: ['string', 'null'] },
        sourceImageIndex: { type: ['integer', 'null'] },
      },
      required: [
        'supplierName',
        'supplierAddress',
        'supplierGstin',
        'supplierPhone',
        'supplierDrugLicense',
        'invoiceNumber',
        'invoiceDateRaw',
        'invoiceDateNormalized',
        'purchaseOrderNumber',
        'taxableAmount',
        'cgstAmount',
        'sgstAmount',
        'igstAmount',
        'totalGstAmount',
        'totalDiscountAmount',
        'otherCharges',
        'invoiceTotal',
        'headerEvidenceText',
        'sourceImageIndex',
      ],
    },
    lineItems: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          lineIndex: { type: 'integer' },
          productDescription: { type: ['string', 'null'] },
          brandName: { type: ['string', 'null'] },
          manufacturer: { type: ['string', 'null'] },
          packSizeText: { type: ['string', 'null'] },
          hsnCode: { type: ['string', 'null'] },
          batchNumber: { type: ['string', 'null'] },
          expiryDateRaw: { type: ['string', 'null'] },
          expiryDateNormalized: { type: ['string', 'null'] },
          quantity: { type: ['number', 'null'] },
          freeQuantity: { type: ['number', 'null'] },
          schemeText: { type: ['string', 'null'] },
          mrp: { type: ['number', 'null'] },
          purchaseRate: { type: ['number', 'null'] },
          ptr: { type: ['number', 'null'] },
          rateAfterDiscount: { type: ['number', 'null'] },
          discountPercent: { type: ['number', 'null'] },
          discountAmount: { type: ['number', 'null'] },
          sgstPercent: { type: ['number', 'null'] },
          cgstPercent: { type: ['number', 'null'] },
          igstPercent: { type: ['number', 'null'] },
          gstPercent: { type: ['number', 'null'] },
          gstAmount: { type: ['number', 'null'] },
          netLineAmount: { type: ['number', 'null'] },
          rowEvidenceText: { type: ['string', 'null'] },
          sourceImageIndex: { type: ['integer', 'null'] },
        },
        required: [
          'lineIndex',
          'productDescription',
          'brandName',
          'manufacturer',
          'packSizeText',
          'hsnCode',
          'batchNumber',
          'expiryDateRaw',
          'expiryDateNormalized',
          'quantity',
          'freeQuantity',
          'schemeText',
          'mrp',
          'purchaseRate',
          'ptr',
          'rateAfterDiscount',
          'discountPercent',
          'discountAmount',
          'sgstPercent',
          'cgstPercent',
          'igstPercent',
          'gstPercent',
          'gstAmount',
          'netLineAmount',
          'rowEvidenceText',
          'sourceImageIndex',
        ],
      },
    },
    uncertainFields: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          fieldPath: { type: 'string' },
          status: { type: 'string', enum: ['UNREADABLE', 'AMBIGUOUS', 'CONFLICT'] },
          evidenceText: { type: ['string', 'null'] },
          uncertaintyReason: { type: ['string', 'null'] },
        },
        required: ['fieldPath', 'status', 'evidenceText', 'uncertaintyReason'],
      },
    },
    warnings: {
      type: 'array',
      items: { type: 'string' },
    },
  },
  required: [
    'documentType',
    'documentConfidence',
    'documentReason',
    'documentIndicators',
    'header',
    'lineItems',
    'uncertainFields',
    'warnings',
  ],
};

/* -------------------------------------------------------------------------- */
/* HTTP Request Schema: POST /api/v1/purchase-invoices/confirm                */
/* -------------------------------------------------------------------------- */

const isoDateOnlySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must use YYYY-MM-DD format')
  .refine((value) => {
    const [year, month, day] = value.split('-').map(Number);
    const date = new Date(Date.UTC(year!, month! - 1, day!));
    return (
      date.getUTCFullYear() === year &&
      date.getUTCMonth() === month! - 1 &&
      date.getUTCDate() === day
    );
  }, 'Date is invalid');

const money = strictMoney();
const discountPercentSchema = strictPercent('Discount percent');
const gstPercentSchema = strictPercent('GST percent');

export const confirmPurchaseInvoiceLineItemSchema = z
  .object({
    medicineId: z.string().uuid('A resolved catalogue medicine must be selected'),
    batchNumber: z.string().trim().min(1, 'Batch number is required').max(100),
    manufacturingDate: isoDateOnlySchema.nullable().optional(),
    expiryDate: isoDateOnlySchema,
    quantity: z.number().finite().positive().max(1_000_000).nullable().optional(),
    freeQuantity: z.number().finite().min(0).max(1_000_000).nullable().optional(),
    purchaseRate: money,
    mrp: money,
    discountPercent: discountPercentSchema.default(0),
    gstPercent: gstPercentSchema.default(0),
    scheme: z.string().trim().max(100).nullable().optional(),
    hsnCode: z.string().trim().max(30).nullable().optional(),
    netLineAmount: z.number().finite().min(0).max(1_000_000_000).nullable().optional(),
    privateNotes: z.string().trim().max(5000).nullable().optional(),
    existingBatchAction: z
      .enum(['CREATE_ONLY', 'UPDATE_EXISTING', 'SKIP'])
      .default('CREATE_ONLY'),
  })
  .strict()
  .superRefine((item, ctx) => {
    if (item.manufacturingDate && item.expiryDate <= item.manufacturingDate) {
      ctx.addIssue({
        code: 'custom',
        path: ['expiryDate'],
        message: 'Expiry date must be after manufacturing date',
      });
    }
  });

export const confirmPurchaseInvoiceSchema = z
  .object({
    idempotencyKey: z.string().trim().min(8).max(128).optional(),
    invoiceNumber: z.string().trim().min(1, 'Invoice number is required').max(100),
    invoiceDate: isoDateOnlySchema,
    distributorId: z.string().uuid().nullable().optional(),
    distributorName: z.string().trim().min(1, 'Distributor name is required').max(255),
    distributorGstin: z.string().trim().max(30).nullable().optional(),
    invoiceTotal: z.number().finite().min(0).max(1_000_000_000).nullable().optional(),
    allowDuplicateInvoice: z.boolean().default(false),
    lineItems: z
      .array(confirmPurchaseInvoiceLineItemSchema)
      .min(1, 'At least one confirmed medicine line item is required')
      .max(100),
  })
  .strict();

export type ConfirmPurchaseInvoiceLineItemInput = z.infer<
  typeof confirmPurchaseInvoiceLineItemSchema
>;
export type ConfirmPurchaseInvoiceInput = z.infer<typeof confirmPurchaseInvoiceSchema>;
