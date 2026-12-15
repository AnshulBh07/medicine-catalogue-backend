import sharp from 'sharp';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app.js';
import { signAccessToken } from '../src/modules/auth/jwt.js';
import {
  matchDistributorConservatively,
  matchInvoiceLineToMedicines,
  type InvoiceMatcherDistributorRecord,
  type InvoiceMatcherMedicineRecord,
} from '../src/modules/purchase-invoices/purchase-invoice-matcher.service.js';
import {
  validateInvoiceDeterministically,
} from '../src/modules/purchase-invoices/purchase-invoice-validation.js';
import {
  compactGeminiInvoiceResponseSchema,
  expandCompactInvoiceToRaw,
  geminiRawInvoiceResponseSchema,
  type GeminiRawInvoiceResponse,
} from '../src/modules/purchase-invoices/purchase-invoice.schemas.js';
import {
  clearPurchaseInvoiceIdempotencyCache,
  confirmPurchaseInvoice,
  PurchaseInvoiceService,
} from '../src/modules/purchase-invoices/purchase-invoice.service.js';

function makeField<T>(
  value: T | null,
  status: 'FOUND' | 'NOT_FOUND' | 'UNREADABLE' | 'AMBIGUOUS' | 'CONFLICT' = value !== null
    ? 'FOUND'
    : 'NOT_FOUND',
  evidenceText: string | null = value !== null ? String(value) : null,
  sourceImageIndex: number | null = value !== null ? 0 : null,
  uncertaintyReason: string | null = null,
) {
  return { value, status, evidenceText, sourceImageIndex, uncertaintyReason };
}

function buildPrimeclavInvoiceFixture(): GeminiRawInvoiceResponse {
  return {
    invoiceHeader: {
      supplierName: makeField('SANYOG ENTERPRISES', 'FOUND', 'SANYOG ENTERPRISES'),
      supplierAddress: makeField(
        '101,102,205,KUNDAN BHAWAN, AZADPUR,DELHI-110033',
        'FOUND',
        '101,102,205,KUNDAN BHAWAN, AZADPUR,DELHI-110033',
      ),
      supplierGstin: makeField('07AAECS8168D1ZW', 'FOUND', 'GSTIN : 07AAECS8168D1ZW'),
      supplierPhone: makeField(
        '9811623678,49054818,9311623578,44764107',
        'FOUND',
        'Phone : 9811623678,49054818',
      ),
      supplierDrugLicense: makeField(
        'WLF(20B2025DL000165/21B000161)',
        'FOUND',
        'Licence No. : WLF(20B2025DL000165/21B000161)',
      ),
      invoiceNumber: makeField('A040915', 'FOUND', 'Inv.No.:A040915'),
      invoiceDate: makeField(
        {
          year: 2026,
          month: 12,
          day: 8,
          precision: 'FULL_DATE' as const,
          normalized: '2026-12-08',
          rawText: '08/12/2026',
        },
        'FOUND',
        'DATE : 08/12/2026',
      ),
      purchaseOrderNumber: makeField(null, 'NOT_FOUND', null, null),
      taxableAmount: makeField(9355.6, 'FOUND', 'TOTAL 9355.60'),
      cgstAmount: makeField(233.89, 'FOUND', 'CGST PAYABLE: 233.89'),
      sgstAmount: makeField(233.89, 'FOUND', 'SGST PAYABLE: 233.89'),
      igstAmount: makeField(null, 'NOT_FOUND', null, null),
      totalGstAmount: makeField(null, 'NOT_FOUND', null, null),
      totalDiscountAmount: makeField(492, 'FOUND', 'DISC. 492'),
      otherCharges: makeField(0, 'FOUND', 'CR/DR NOTE : 0.00'),
      invoiceTotal: makeField(9823, 'FOUND', 'PARTY TOTAL : 9823.00'),
    },
    lineItems: [
      {
        lineIndex: 0,
        productDescription: makeField('PRIMECLAV-625 LB 1*10', 'FOUND', 'PRIMECLAV-625 LB 1*10'),
        brandName: makeField('PRIMECLAV-625 LB', 'FOUND', 'PRIMECLAV-625 LB'),
        manufacturer: makeField(null, 'NOT_FOUND', null, null),
        packSizeText: makeField('1*10', 'FOUND', '1*10'),
        hsnCode: makeField('30049099', 'FOUND', '30049099'),
        batchNumber: makeField('TB260451F', 'FOUND', 'TB260451F'),
        expiryDate: makeField(
          {
            year: 2028,
            month: 3,
            day: null,
            precision: 'MONTH_YEAR' as const,
            normalized: '2028-03',
            rawText: '3/28',
          },
          'FOUND',
          '3/28',
        ),
        quantity: makeField(50, 'FOUND', '50+10'),
        freeQuantity: makeField(10, 'FOUND', '50+10'),
        schemeText: makeField('50+10', 'FOUND', '50+10'),
        mrp: makeField(257, 'FOUND', '257.00'),
        purchaseRate: makeField(196.96, 'FOUND', '196.96'),
        ptr: makeField(null, 'NOT_FOUND', null, null),
        rateAfterDiscount: makeField(null, 'NOT_FOUND', null, null),
        discountPercent: makeField(5, 'FOUND', '5.00'),
        discountAmount: makeField(null, 'NOT_FOUND', null, null),
        sgstPercent: makeField(2.5, 'FOUND', '2.5'),
        cgstPercent: makeField(2.5, 'FOUND', '2.5'),
        igstPercent: makeField(null, 'NOT_FOUND', null, null),
        gstPercent: makeField(null, 'NOT_FOUND', null, null),
        gstAmount: makeField(null, 'NOT_FOUND', null, null),
        netLineAmount: makeField(9848, 'FOUND', '9848.00'),
      },
    ],
    warnings: ['Ignored handwritten receiving stamp "Recd 9/12/26".'],
  };
}

describe('Feature A: AI Purchase Invoice Extraction & Commercial Integrity', () => {
  afterEach(() => {
    clearPurchaseInvoiceIdempotencyCache();
  });

  it('validates Primeclav-625 LB invoice deterministically and separates printed vs calculated commercial values', () => {
    const fixture = buildPrimeclavInvoiceFixture();
    const parsed = geminiRawInvoiceResponseSchema.safeParse(fixture);
    expect(parsed.success).toBe(true);

    const validated = validateInvoiceDeterministically(fixture, 1);
    expect(validated.validationIssues).toHaveLength(0);
    expect(validated.calculatedTotals.calculatedGstSum).toBe(467.78);
    expect(validated.calculatedTotals.calculatedGstSource).toBe('CALCULATED_CGST_SGST_IGST');

    const line0 = validated.lineItems[0]!;
    expect(line0.printed.mrp.value).toBe(257);
    expect(line0.printed.purchaseRate.value).toBe(196.96);
    expect(line0.printed.quantity.value).toBe(50);
    expect(line0.printed.freeQuantity.value).toBe(10);
    expect(line0.calculated.effectiveGstPercent).toBe(5);
    expect(line0.calculated.effectiveGstSource).toBe('CALCULATED_SGST_PLUS_CGST');
    expect(line0.calculated.derivedScheme).toBe('50+10');
    expect(line0.calculated.expectedGrossAmount).toBe(9848);
    // Exact math check matching printed Party Total 9823.00 (9823.38 before rounding)
    expect(line0.calculated.commercialMetrics?.purchaseCost).toBeCloseTo(9823.38, 2);
  });

  it('flags PURCHASE_RATE_EXCEEDS_MRP warning if rates appear swapped and strips values marked UNREADABLE', () => {
    const fixture = buildPrimeclavInvoiceFixture();
    fixture.lineItems[0]!.mrp = makeField(196.96, 'FOUND', '196.96');
    fixture.lineItems[0]!.purchaseRate = makeField(257, 'FOUND', '257.00');
    fixture.lineItems[0]!.batchNumber = makeField('GUESSED123', 'UNREADABLE', 'smudged');

    const validated = validateInvoiceDeterministically(fixture, 1);
    expect(
      validated.validationIssues.some((i) => i.code === 'PURCHASE_RATE_EXCEEDS_MRP'),
    ).toBe(true);
    expect(validated.lineItems[0]!.printed.batchNumber.value).toBeNull();
  });

  it('matches distributors conservatively: exact GSTIN matches, fuzzy/ambiguous never auto-selected', () => {
    const distributors: InvoiceMatcherDistributorRecord[] = [
      {
        id: 'd1',
        name: 'Sanyog Enterprises',
        gstin: '07AAECS8168D1ZW',
        phone: '9811623678',
        address: 'Azadpur, Delhi',
        active: true,
      },
      {
        id: 'd2',
        name: 'Sanyog Pharma Distributors',
        gstin: '07BBBB1234C1Z1',
        phone: '9999999999',
        address: 'Delhi',
        active: true,
      },
    ];

    const exact = matchDistributorConservatively(
      'SANYOG ENTERPRISES',
      '07AAECS8168D1ZW',
      distributors,
    );
    expect(exact.outcome).toBe('EXACT_MATCH');
    expect(exact.recommendedDistributorId).toBe('d1');

    const fuzzy = matchDistributorConservatively('Sanyog Enterprise', null, distributors);
    expect(fuzzy.recommendedDistributorId).toBeNull();
    expect(fuzzy.requiresManualSelection).toBe(true);
    expect(fuzzy.candidates.length).toBeGreaterThanOrEqual(1);
  });

  it('matches invoice medicines conservatively, flags variant/strength mismatches, and detects existing batches', () => {
    const medicines: InvoiceMatcherMedicineRecord[] = [
      {
        id: 'm-lb',
        name: 'Primeclav-625 LB',
        form: 'TABLET',
        packQuantity: 10,
        packUnit: 'TABLET',
        active: true,
        manufacturer: { id: 'mfg1', name: 'Polestar Power Industries' },
        composition: { id: 'c1', displayText: 'Amoxicillin 500 MG + Clavulanic Acid 125 MG + Lactic Acid Bacillus 60 OTHER' },
        batches: [
          {
            id: 'b-existing',
            batchNumber: 'TB260451F',
            manufacturingDate: new Date('2026-07-01T00:00:00.000Z'),
            expiryDate: new Date('2028-03-31T00:00:00.000Z'),
            commercialDetails: {
              purchaseRate: 190,
              mrp: 257,
              discountPercent: 5,
              gstPercent: 5,
              scheme: { description: '10+1' },
            },
          },
        ],
      },
      {
        id: 'm-plain',
        name: 'Primeclav-625',
        form: 'TABLET',
        packQuantity: 10,
        packUnit: 'TABLET',
        active: true,
        manufacturer: { id: 'mfg1', name: 'Polestar Power Industries' },
        composition: { id: 'c2', displayText: 'Amoxicillin 500 MG + Clavulanic Acid 125 MG' },
        batches: [],
      },
    ];

    const match = matchInvoiceLineToMedicines(
      0,
      {
        brandName: 'PRIMECLAV-625 LB',
        productDescription: 'PRIMECLAV-625 LB 1*10',
        manufacturer: null,
        packSizeText: '1*10',
        batchNumber: 'TB260451F',
      },
      medicines,
    );

    expect(match.outcome).toBe('EXACT_MATCH');
    expect(match.recommendedMedicineId).toBe('m-lb');
    expect(match.candidates[0]!.existingBatch?.batchNumber).toBe('TB260451F');
    // Plain variant without LB must receive variant warning
    const plainCandidate = match.candidates.find((c) => c.medicineId === 'm-plain');
    expect(plainCandidate?.warnings.some((w) => w.includes('Variant/release suffix'))).toBe(true);
  });

  it('enforces explicit consent and never writes to DB during extraction', async () => {
    const imgBuf = await sharp({
      create: { width: 100, height: 100, channels: 3, background: { r: 255, g: 255, b: 255 } },
    })
      .jpeg()
      .toBuffer();

    const generateContent = vi.fn().mockResolvedValue({
      text: JSON.stringify(buildPrimeclavInvoiceFixture()),
      model: 'gemini-3.5-flash-lite',
      durationMs: 120,
      attempts: 1,
    });

    const service = new PurchaseInvoiceService({
      provider: {
        isEnabled: () => true,
        isConfigured: () => true,
        getModel: () => 'gemini-3.5-flash-lite',
        generateContent,
      },
      matcherStore: {
        distributor: { findMany: async () => [] },
        medicine: { findMany: async () => [] },
        commercialDetails: { count: async () => 0 },
      },
    });

    await expect(
      service.extractPurchaseInvoice({
        consentGranted: false,
        images: [{ base64: imgBuf.toString('base64'), mimeType: 'image/jpeg' }],
      }),
    ).rejects.toMatchObject({ code: 'AI_CONSENT_REQUIRED', statusCode: 400 });
    expect(generateContent).not.toHaveBeenCalled();

    const extracted = await service.extractPurchaseInvoice({
      consentGranted: true,
      images: [{ base64: imgBuf.toString('base64'), mimeType: 'image/jpeg' }],
    });
    expect(extracted.extraction.lineItems).toHaveLength(1);
    expect(generateContent).toHaveBeenCalledTimes(1);
    // Transient retry policy is delegated to GeminiProviderService (permanent quota errors still never retry)
    expect(generateContent.mock.calls[0]?.[0]?.maxAttempts).toBeUndefined();
  });

  it('enforces ADMIN-only RBAC on purchase invoice and distributor HTTP endpoints', async () => {
    const employeeToken = await signAccessToken({
      userId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      role: 'EMPLOYEE',
    });

    const extractRes = await request(app)
      .post('/api/v1/purchase-invoices/extract')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ consentGranted: true, images: [] });
    expect(extractRes.status).toBe(403);

    const confirmRes = await request(app)
      .post('/api/v1/purchase-invoices/confirm')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({});
    expect(confirmRes.status).toBe(403);

    const distRes = await request(app)
      .get('/api/v1/distributors')
      .set('Authorization', `Bearer ${employeeToken}`);
    expect(distRes.status).toBe(403);
  });

  it('persists confirmed invoice atomically via Batch + CommercialDetails, blocks duplicate invoice, and prevents silent batch overwrites', async () => {
    const createdBatches: unknown[] = [];
    const createdCommercials: unknown[] = [];
    let existingBatchRecord: {
      id: string;
      commercialDetails: { privateNotes: string | null } | null;
    } | null = null;
    let duplicateInvoiceCount = 0;

    const mockTx = {
      distributor: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          name: 'SANYOG ENTERPRISES',
          gstin: '07AAECS8168D1ZW',
          active: true,
        }),
      },
      commercialDetails: {
        count: vi.fn(async () => duplicateInvoiceCount),
        create: vi.fn(async ({ data }: { data: unknown }) => {
          createdCommercials.push(data);
          return data;
        }),
        update: vi.fn(async ({ data }: { data: unknown }) => data),
      },
      medicine: {
        findUnique: vi.fn().mockResolvedValue({
          id: '11111111-1111-4111-8111-111111111111',
          name: 'Primeclav-625 LB',
          active: true,
        }),
      },
      batch: {
        findUnique: vi.fn(async () => existingBatchRecord),
        create: vi.fn(async ({ data }: { data: unknown }) => {
          createdBatches.push(data);
          return { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', ...(data as object) };
        }),
        update: vi.fn(async ({ data }: { data: unknown }) => data),
      },
    };

    const mockDb = {
      $transaction: async <T>(fn: (tx: typeof mockTx) => Promise<T>) => fn(mockTx),
    } as unknown as Parameters<typeof confirmPurchaseInvoice>[2];

    const payload = {
      idempotencyKey: 'idem-primeclav-1',
      invoiceNumber: 'A040915',
      invoiceDate: '2026-12-08',
      distributorId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      distributorName: 'SANYOG ENTERPRISES',
      distributorGstin: '07AAECS8168D1ZW',
      invoiceTotal: 9823,
      allowDuplicateInvoice: false,
      lineItems: [
        {
          medicineId: '11111111-1111-4111-8111-111111111111',
          batchNumber: 'TB260451F',
          expiryDate: '2028-03-31',
          quantity: 50,
          freeQuantity: 10,
          purchaseRate: 196.96,
          mrp: 257,
          discountPercent: 5,
          gstPercent: 5,
          scheme: '50+10',
          hsnCode: '30049099',
          netLineAmount: 9848,
          existingBatchAction: 'CREATE_ONLY' as const,
        },
      ],
    };

    const res = await confirmPurchaseInvoice(payload, 'admin-user-1', mockDb);
    expect(res.summary.createdCount).toBe(1);
    expect(createdBatches).toHaveLength(1);
    expect(createdCommercials).toHaveLength(1);
    expect(createdCommercials[0]).toMatchObject({
      purchaseRate: 196.96,
      mrp: 257,
      discountPercent: 5,
      gstPercent: 5,
      scheme: { description: '50+10', buy: 50, free: 10 },
      updatedBy: 'admin-user-1',
    });

    // Idempotency key returns cached response without writing again
    const repeat = await confirmPurchaseInvoice(payload, 'admin-user-1', mockDb);
    expect(repeat).toEqual(res);
    expect(createdBatches).toHaveLength(1);

    // Duplicate invoice without idempotencyKey is rejected with 409 DUPLICATE_INVOICE
    duplicateInvoiceCount = 1;
    await expect(
      confirmPurchaseInvoice({ ...payload, idempotencyKey: undefined }, 'admin-user-1', mockDb),
    ).rejects.toMatchObject({ code: 'DUPLICATE_INVOICE', statusCode: 409 });

    // Existing batch cannot be silently overwritten with CREATE_ONLY
    duplicateInvoiceCount = 0;
    existingBatchRecord = {
      id: 'existing-batch-id',
      commercialDetails: { privateNotes: 'Earlier note' },
    };
    await expect(
      confirmPurchaseInvoice({ ...payload, idempotencyKey: undefined }, 'admin-user-1', mockDb),
    ).rejects.toMatchObject({ code: 'DUPLICATE_BATCH_NUMBER', statusCode: 409 });

    // Explicit UPDATE_EXISTING succeeds and preserves earlier notes
    const updatedRes = await confirmPurchaseInvoice(
      {
        ...payload,
        idempotencyKey: undefined,
        lineItems: [{ ...payload.lineItems[0]!, existingBatchAction: 'UPDATE_EXISTING' }],
      },
      'admin-user-1',
      mockDb,
    );
    expect(updatedRes.summary.updatedCount).toBe(1);
    expect(mockTx.commercialDetails.update).toHaveBeenCalledTimes(1);
  });

  it('expands compact Gemini wire responses with uncertainFields flags into canonical per-field contract', () => {
    const compact = compactGeminiInvoiceResponseSchema.parse({
      header: {
        supplierName: 'SANYOG ENTERPRISES',
        supplierAddress: '101,102,205,KUNDAN BHAWAN, AZADPUR,DELHI-110033',
        supplierGstin: '07AEDPG1683D1ZW',
        supplierPhone: '9811623678',
        supplierDrugLicense: 'WLF(20B2025DL000165/21B000161)',
        invoiceNumber: 'A040915',
        invoiceDateRaw: '08/12/2026',
        invoiceDateNormalized: '2026-12-08',
        purchaseOrderNumber: null,
        taxableAmount: 9355.6,
        cgstAmount: 233.89,
        sgstAmount: 233.89,
        igstAmount: 0,
        totalGstAmount: null,
        totalDiscountAmount: 492,
        otherCharges: 0,
        invoiceTotal: 9823,
        headerEvidenceText: 'SANYOG ENTERPRISES Inv.No.:A040915 DATE : 08/12/2026',
        sourceImageIndex: 0,
      },
      lineItems: [
        {
          lineIndex: 0,
          productDescription: 'PRIMECLAV-625 LB',
          brandName: 'PRIMECLAV-625 LB',
          manufacturer: null,
          packSizeText: '1*10',
          hsnCode: '30049099',
          batchNumber: 'TB260451F',
          expiryDateRaw: '3/28',
          expiryDateNormalized: '2028-03',
          quantity: 50,
          freeQuantity: 10,
          schemeText: '50+10',
          mrp: 257,
          purchaseRate: 196.96,
          ptr: null,
          rateAfterDiscount: null,
          discountPercent: 5,
          discountAmount: 492,
          sgstPercent: 2.5,
          cgstPercent: 2.5,
          igstPercent: null,
          gstPercent: null,
          gstAmount: null,
          netLineAmount: 9848,
          rowEvidenceText: '50+10 PRIMECLAV-625 LB 1*10 TB260451F 3/28 30049099 257.00 196.96 9848.00 5.00 2.5 2.5',
          sourceImageIndex: 0,
        },
      ],
      uncertainFields: [
        {
          fieldPath: 'lineItems[0].batchNumber',
          status: 'AMBIGUOUS',
          evidenceText: 'TB260451F',
          uncertaintyReason: 'Condensed dot-matrix font',
        },
      ],
      warnings: ['Handwritten Recd 9/12/26 stamp ignored.'],
    });

    const expanded = expandCompactInvoiceToRaw(compact);
    expect(expanded.invoiceHeader.supplierGstin.value).toBe('07AEDPG1683D1ZW');
    expect(expanded.invoiceHeader.invoiceDate.value?.normalized).toBe('2026-12-08');
    expect(expanded.invoiceHeader.purchaseOrderNumber.status).toBe('NOT_FOUND');
    expect(expanded.lineItems[0]?.expiryDate.value?.precision).toBe('MONTH_YEAR');
    expect(expanded.lineItems[0]?.batchNumber.status).toBe('AMBIGUOUS');
    expect(expanded.lineItems[0]?.batchNumber.uncertaintyReason).toContain('dot-matrix');
  });
});
