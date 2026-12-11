import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app.js';
import { signAccessToken } from '../src/modules/auth/jwt.js';
import { getLatestBatchWithCommercialDetailsForMedicine } from '../src/modules/batches/batch.service.js';
import {
  FileBackedMedicineResearchCacheStore,
  isCachedRecordCompatibleWithIdentity,
} from '../src/modules/medicine-research/medicine-research-cache.service.js';
import { buildCanonicalResearchIdentity } from '../src/modules/medicine-research/medicine-research-identity.js';
import { medicineResearchRequestSchema } from '../src/modules/medicine-research/medicine-research.schemas.js';
import { MedicineResearchService } from '../src/modules/medicine-research/medicine-research.service.js';
import {
  isDocumentCompatibleWithFormulation,
  RegulatoryRetrievalService,
  type RetrievedRegulatoryDocument,
} from '../src/modules/medicine-research/regulatory-retrieval.service.js';
import type { CompactGeminiPackagingResponse } from '../src/modules/ocr/ocr-ai-extraction.schemas.js';
import { OcrAiExtractionService } from '../src/modules/ocr/ocr-ai-extraction.service.js';
import {
  resolveExtractedComposition,
  type CompositionResolverStore,
} from '../src/modules/ocr/ocr-composition-resolver.service.js';
import type { CompactGeminiInvoiceResponse } from '../src/modules/purchase-invoices/purchase-invoice.schemas.js';
import { PurchaseInvoiceService } from '../src/modules/purchase-invoices/purchase-invoice.service.js';
import { GeminiProviderError } from '../src/services/ai/gemini.errors.js';

async function makeTinyTestJpegBase64(): Promise<string> {
  const buf = await sharp({
    create: { width: 120, height: 80, channels: 3, background: { r: 245, g: 245, b: 245 } },
  })
    .jpeg({ quality: 80 })
    .toBuffer();
  return buf.toString('base64');
}

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function createTempCacheFile(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'medicina-research-cache-'));
  tempDirs.push(dir);
  return path.join(dir, 'research-cache.json');
}

function makeEmptyCompactPackaging(
  overrides: Partial<CompactGeminiPackagingResponse> = {},
): CompactGeminiPackagingResponse {
  return {
    documentType: 'MEDICINE_PACKAGING',
    documentConfidence: 'HIGH',
    documentReason: 'Medicine packaging photographed.',
    documentIndicators: [],
    medicineName: null,
    genericName: null,
    compositionText: null,
    strengthDisplayText: null,
    dosageForm: null,
    dosageFormRawText: null,
    containerType: null,
    containerTypeRawText: null,
    routeOfAdministration: null,
    concentrationBasisRawText: null,
    concentrationPerAmount: null,
    concentrationPerUnit: null,
    packQuantity: null,
    packUnit: null,
    packUnitRawText: null,
    batchNumber: null,
    manufacturingDateRaw: null,
    manufacturingDateNormalized: null,
    expiryDateRaw: null,
    expiryDateNormalized: null,
    mrpAmount: null,
    mrpCurrency: null,
    mrpCurrencySymbol: null,
    mrpPriceBasis: null,
    mrpPriceBasisText: null,
    manufacturer: null,
    marketer: null,
    storageInstructions: null,
    scheduleWarning: null,
    prescriptionRequired: null,
    mfgLicenseNumber: null,
    dosageDirectionsPrinted: null,
    safetyCautionsPrinted: null,
    ingredients: [],
    fieldMeta: [],
    ambiguities: [],
    conflicts: [],
    ...overrides,
  };
}

function makeEmptyCompactInvoice(
  overrides: Partial<CompactGeminiInvoiceResponse> = {},
): CompactGeminiInvoiceResponse {
  return {
    documentType: 'PURCHASE_INVOICE',
    documentConfidence: 'HIGH',
    documentReason: 'Distributor GST tax invoice.',
    documentIndicators: [],
    header: {
      supplierName: null,
      supplierAddress: null,
      supplierGstin: null,
      supplierPhone: null,
      supplierDrugLicense: null,
      invoiceNumber: null,
      invoiceDateRaw: null,
      invoiceDateNormalized: null,
      purchaseOrderNumber: null,
      taxableAmount: null,
      cgstAmount: null,
      sgstAmount: null,
      igstAmount: null,
      totalGstAmount: null,
      totalDiscountAmount: null,
      otherCharges: null,
      invoiceTotal: null,
      headerEvidenceText: null,
      sourceImageIndex: 0,
    },
    lineItems: [],
    uncertainFields: [],
    warnings: [],
    ...overrides,
  };
}

const mockCompositionStore: CompositionResolverStore = {
  salt: {
    findMany: async () => [
      { id: 'salt-amox', name: 'Amoxicillin' },
      { id: 'salt-clav', name: 'Clavulanic Acid' },
      { id: 'salt-lab', name: 'Lactic Acid Bacillus' },
      { id: 'salt-cefpod', name: 'Cefpodoxime' },
      { id: 'salt-cefix', name: 'Cefixime' },
      { id: 'salt-oflox', name: 'Ofloxacin' },
      { id: 'salt-ambrox', name: 'Ambroxol Hydrochloride' },
      { id: 'salt-terb', name: 'Terbutaline Sulfate' },
      { id: 'salt-guaif', name: 'Guaifenesin' },
      { id: 'salt-menthol', name: 'Menthol' },
    ],
  },
  composition: {
    findMany: async () => [
      {
        id: 'comp-amox-clav-lab',
        displayName:
          'Amoxicillin 500 mg + Clavulanic Acid 125 mg + Lactic Acid Bacillus 60 million spores',
        compositionSalts: [
          {
            saltId: 'salt-amox',
            amount: 500,
            unit: 'MG',
            salt: { id: 'salt-amox', name: 'Amoxicillin' },
          },
          {
            saltId: 'salt-clav',
            amount: 125,
            unit: 'MG',
            salt: { id: 'salt-clav', name: 'Clavulanic Acid' },
          },
          {
            saltId: 'salt-lab',
            amount: 60,
            unit: 'OTHER',
            salt: { id: 'salt-lab', name: 'Lactic Acid Bacillus' },
          },
        ],
      },
    ],
  },
};

describe('Regression Suite: Syrup/Bottle Extraction, Invoice Classification, Research Identity & Persistent Cache', () => {
  /* ------------------------------------------------------------------------ */
  /* 1. Syrup & Bottle Extraction (GEKOX-AX + GEXCE-O real sample fixtures)   */
  /* ------------------------------------------------------------------------ */

  it('extracts GEKOX-AX 100 ml curved syrup bottle accurately with dosageForm vs container, Each 5ml concentration basis, bilingual labels, and extended packaging fields', async () => {
    const tinyJpeg = await makeTinyTestJpegBase64();

    const gekoxCompactResponse = makeEmptyCompactPackaging({
      documentType: 'MEDICINE_PACKAGING',
      documentConfidence: 'HIGH',
      documentReason: 'Amber syrup bottle front and curved wraparound side labels clearly visible.',
      documentIndicators: ['100 ml.', 'Syrup', 'Each 5ml contains', 'SCHEDULE H'],
      medicineName: 'GEKOX-AX',
      genericName:
        'Ambroxol Hydrochloride, Terbutaline Sulphate, Guaiphenesin & Menthol Syrup',
      compositionText:
        'Each 5ml contains: Ambroxol Hydrochloride IP 15 mg, Terbutaline Sulphate IP 1.25 mg, Guaiphenesin IP 50 mg, Menthol IP 2.5 mg',
      strengthDisplayText: '15 mg/5 ml + 1.25 mg/5 ml + 50 mg/5 ml + 2.5 mg/5 ml',
      dosageForm: 'SYRUP',
      dosageFormRawText: 'Syrup',
      containerType: 'BOTTLE',
      containerTypeRawText: '100 ml amber bottle',
      routeOfAdministration: 'Oral',
      concentrationBasisRawText: 'Each 5ml contains',
      concentrationPerAmount: 5,
      concentrationPerUnit: 'ml',
      packQuantity: 100,
      packUnit: 'ML',
      packUnitRawText: 'ml',
      batchNumber: 'LG26-0243A',
      manufacturingDateRaw: '03/2026',
      manufacturingDateNormalized: '2026-03',
      expiryDateRaw: '02/2028',
      expiryDateNormalized: '2028-02',
      mrpAmount: 100,
      mrpCurrency: 'INR',
      mrpCurrencySymbol: '₹',
      mrpPriceBasis: 'PER_PACK',
      mrpPriceBasisText: 'inclusive of all taxes',
      manufacturer: 'Athens Life Sciences',
      marketer: 'Genuine Bio Life Sciences Pvt. Ltd.',
      storageInstructions: 'Store at a temperature below 25°C. Protect from direct light.',
      scheduleWarning: 'SCHEDULE H PRESCRIPTION DRUG - CAUTION',
      prescriptionRequired: true,
      mfgLicenseNumber: 'N-MNB/16/175 & N-MB/16/176',
      dosageDirectionsPrinted: 'SHAKE WELL BEFORE EACH USE. Dosage: As directed by the Physician.',
      safetyCautionsPrinted:
        'Keep the medicine out of reach of children. Keep the cap tightly closed after each use.',
      ingredients: [
        {
          rawText: 'Ambroxol Hydrochloride IP 15 mg.',
          name: 'Ambroxol Hydrochloride',
          strengthText: '15 mg/5 ml',
          amount: 15,
          unit: 'mg',
          perAmount: 5,
          perUnit: 'ml',
          isEquivalentExpression: false,
          sourceImageIndex: 2,
        },
        {
          rawText: 'Terbutaline Sulphate IP 1.25 mg.',
          name: 'Terbutaline Sulphate',
          strengthText: '1.25 mg/5 ml',
          amount: 1.25,
          unit: 'mg',
          perAmount: 5,
          perUnit: 'ml',
          isEquivalentExpression: false,
          sourceImageIndex: 2,
        },
        {
          rawText: 'Guaiphenesin IP 50 mg.',
          name: 'Guaiphenesin',
          strengthText: '50 mg/5 ml',
          amount: 50,
          unit: 'mg',
          perAmount: 5,
          perUnit: 'ml',
          isEquivalentExpression: false,
          sourceImageIndex: 2,
        },
        {
          rawText: 'Menthol IP 2.5 mg.',
          name: 'Menthol',
          strengthText: '2.5 mg/5 ml',
          amount: 2.5,
          unit: 'mg',
          perAmount: 5,
          perUnit: 'ml',
          isEquivalentExpression: false,
          sourceImageIndex: 2,
        },
      ],
      fieldMeta: [
        {
          field: 'packQuantity',
          certainty: 'CLEAR',
          sourceImageIndex: 0,
          supportingText: '100 ml.',
          ambiguityNote: null,
        },
        {
          field: 'batchNumber',
          certainty: 'CLEAR',
          sourceImageIndex: 1,
          supportingText: 'Batch No. : LG26-0243A',
          ambiguityNote: null,
        },
      ],
    });

    const service = new OcrAiExtractionService({
      provider: {
        isEnabled: () => true,
        isConfigured: () => true,
        getModel: () => 'gemini-3.5-flash-lite',
        generateContent: vi.fn().mockResolvedValue({
          text: JSON.stringify(gekoxCompactResponse),
          model: 'gemini-3.5-flash-lite',
          durationMs: 120,
          attempts: 1,
        }),
      },
      compositionStore: mockCompositionStore,
    });

    const result = await service.extractMedicineAssisted({
      consentGranted: true,
      images: [
        { base64: tinyJpeg, mimeType: 'image/jpeg', label: 'Bottle Front' },
        { base64: tinyJpeg, mimeType: 'image/jpeg', label: 'Bottle Right Side' },
        { base64: tinyJpeg, mimeType: 'image/jpeg', label: 'Bottle Left Composition' },
      ],
    });

    expect(result.documentClassification?.documentType).toBe('MEDICINE_PACKAGING');
    expect(result.extracted.medicineName.value).toBe('GEKOX-AX');
    expect(result.extracted.dosageForm.value?.form).toBe('SYRUP');
    expect(result.extracted.containerType?.value?.container).toBe('BOTTLE');
    expect(result.extracted.packQuantity.value).toBe(100);
    expect(result.extracted.packUnit.value?.unit).toBe('ML');
    expect(result.extracted.concentrationBasis?.value?.perAmount).toBe(5);
    expect(result.extracted.concentrationBasis?.value?.perUnit).toBe('ML');
    expect(result.extracted.ingredients).toHaveLength(4);
    expect(result.extracted.ingredients[0]?.perAmount).toBe(5);
    expect(result.extracted.ingredients[0]?.perUnit).toBe('ml');
    expect(result.extracted.batchNumber.value).toBe('LG26-0243A');
    expect(result.extracted.manufacturingDate.value?.normalized).toBe('2026-03');
    expect(result.extracted.expiryDate.value?.normalized).toBe('2028-02');
    expect(result.extracted.mrp.value?.amount).toBe(100);
    expect(result.extracted.manufacturer.value).toBe('Athens Life Sciences');
    expect(result.extracted.marketer.value).toBe('Genuine Bio Life Sciences Pvt. Ltd.');
    expect(result.extracted.prescriptionRequired?.value).toBe(true);
    expect(result.extracted.storageInstructions?.value).toContain('25°C');
    expect(result.extracted.mfgLicenseNumber?.value).toContain('N-MNB/16/175');

    // Canonical composition resolver maps verified spelling variants (Guaiphenesin -> Guaifenesin, Terbutaline Sulphate -> Terbutaline Sulfate)
    expect(result.resolvedComposition?.allSaltsResolved).toBe(true);
    expect(result.resolvedComposition?.ingredients.map((i) => i.resolvedSaltName)).toEqual([
      'Ambroxol Hydrochloride',
      'Terbutaline Sulfate',
      'Guaifenesin',
      'Menthol',
    ]);
  });

  it('rejects packQuantity confused with Each 5ml concentration basis and resolves GEXCE-O Eq. to Cefpodoxime without LASA Cefixime confusion', async () => {
    const resolvedGexce = await resolveExtractedComposition(
      [
        {
          rawText: 'Cefpodoxime Proxetil IP eq. to Cefpodoxime 200 mg',
          name: 'Cefpodoxime Proxetil IP eq. to Cefpodoxime',
          strengthText: '200 mg',
          amount: 200,
          unit: 'mg',
          isEquivalentExpression: true,
          sourceImageIndex: 2,
        },
        {
          rawText: 'Ofloxacin IP 200 mg',
          name: 'Ofloxacin',
          strengthText: '200 mg',
          amount: 200,
          unit: 'mg',
          isEquivalentExpression: false,
          sourceImageIndex: 2,
        },
      ],
      { store: mockCompositionStore },
    );

    expect(resolvedGexce.allSaltsResolved).toBe(true);
    expect(resolvedGexce.ingredients[0]?.resolvedSaltId).toBe('salt-cefpod');
    expect(resolvedGexce.ingredients[0]?.resolvedSaltName).toBe('Cefpodoxime');
    expect(resolvedGexce.ingredients[1]?.resolvedSaltId).toBe('salt-oflox');

    // Verify validator strips packQuantity=5 when supportingText is "Each 5ml contains"
    const tinyJpeg = await makeTinyTestJpegBase64();
    const confusedPackResp = makeEmptyCompactPackaging({
      medicineName: 'TEST-SYRUP',
      compositionText: 'Each 5ml contains: Ambroxol 15 mg',
      strengthDisplayText: '15 mg/5 ml',
      dosageForm: 'SYRUP',
      dosageFormRawText: 'Syrup',
      containerType: 'BOTTLE',
      containerTypeRawText: 'bottle',
      routeOfAdministration: 'Oral',
      concentrationBasisRawText: 'Each 5ml contains',
      concentrationPerAmount: 5,
      concentrationPerUnit: 'ml',
      packQuantity: 5,
      packUnit: 'ML',
      packUnitRawText: 'ml',
      ingredients: [
        {
          rawText: 'Ambroxol 15 mg',
          name: 'Ambroxol',
          strengthText: '15 mg',
          amount: 15,
          unit: 'mg',
          perAmount: null,
          perUnit: null,
          isEquivalentExpression: false,
          sourceImageIndex: 0,
        },
      ],
      fieldMeta: [
        {
          field: 'packQuantity',
          certainty: 'CLEAR',
          sourceImageIndex: 0,
          supportingText: 'Each 5ml contains',
          ambiguityNote: null,
        },
      ],
    });

    const service = new OcrAiExtractionService({
      provider: {
        isEnabled: () => true,
        isConfigured: () => true,
        getModel: () => 'gemini-3.5-flash-lite',
        generateContent: vi.fn().mockResolvedValue({
          text: JSON.stringify(confusedPackResp),
          model: 'gemini-3.5-flash-lite',
          durationMs: 40,
          attempts: 1,
        }),
      },
      compositionStore: mockCompositionStore,
    });

    const res = await service.extractMedicineAssisted({
      consentGranted: true,
      images: [{ base64: tinyJpeg, mimeType: 'image/jpeg' }],
    });

    expect(res.extracted.packQuantity.value).toBeNull();
    expect(
      res.validationErrors.some((e) => e.code === 'CONCENTRATION_BASIS_CONFUSED_WITH_PACK_VOLUME'),
    ).toBe(true);
    expect(res.extracted.ingredients[0]?.perAmount).toBe(5);
    expect(res.extracted.ingredients[0]?.perUnit).toBe('ml');
  });

  it('flags a purchase invoice mistakenly uploaded to packaging OCR with DOCUMENT_TYPE_MISMATCH', async () => {
    const tinyJpeg = await makeTinyTestJpegBase64();
    const invoiceInPackagingResp = makeEmptyCompactPackaging({
      documentType: 'PURCHASE_INVOICE',
      documentConfidence: 'HIGH',
      documentReason: 'Image is a multi-column GST distributor tax invoice (Inv.No. A000761).',
      documentIndicators: ['TAX INVOICE', 'GSTIN', 'Inv.No. A000761'],
    });

    const service = new OcrAiExtractionService({
      provider: {
        isEnabled: () => true,
        isConfigured: () => true,
        getModel: () => 'gemini-3.5-flash-lite',
        generateContent: vi.fn().mockResolvedValue({
          text: JSON.stringify(invoiceInPackagingResp),
          model: 'gemini-3.5-flash-lite',
          durationMs: 30,
          attempts: 1,
        }),
      },
      compositionStore: mockCompositionStore,
    });

    const res = await service.extractMedicineAssisted({
      consentGranted: true,
      images: [{ base64: tinyJpeg, mimeType: 'image/jpeg' }],
    });

    expect(res.documentClassification?.documentType).toBe('PURCHASE_INVOICE');
    expect(res.validationErrors.some((e) => e.code === 'DOCUMENT_TYPE_MISMATCH')).toBe(true);
    expect(res.status).toBe('AMBIGUOUS');
  });

  /* ------------------------------------------------------------------------ */
  /* 2. Invoice Classification Gate & Invoice A000761 Commercial Calculations */
  /* ------------------------------------------------------------------------ */

  it('rejects a GEXCE-O carton side panel submitted to purchase-invoices/extract as MEDICINE_PACKAGING (requiresDocumentReview=true) and skips catalogue matching', async () => {
    const tinyJpeg = await makeTinyTestJpegBase64();
    const sidePanelCompact = makeEmptyCompactInvoice({
      documentType: 'MEDICINE_PACKAGING',
      documentConfidence: 'HIGH',
      documentReason:
        'Carton side panel showing Batch No., Mfg. Date, Exp. Date, Max. Retail Price (Per 10 Tablets) and Manufactured by / Manufactured for — no invoice table or GST summary.',
      documentIndicators: [
        'Per 10 Tablets',
        'Manufactured by: Brit Lifescience',
        'Manufactured for: Genuine Bio Life Sciences',
      ],
    });

    const service = new PurchaseInvoiceService({
      provider: {
        isEnabled: () => true,
        isConfigured: () => true,
        getModel: () => 'gemini-3.5-flash-lite',
        generateContent: vi.fn().mockResolvedValue({
          text: JSON.stringify(sidePanelCompact),
          model: 'gemini-3.5-flash-lite',
          durationMs: 55,
          attempts: 1,
        }),
      },
    });

    const result = await service.extractPurchaseInvoice({
      consentGranted: true,
      images: [{ base64: tinyJpeg, mimeType: 'image/jpeg', label: 'Carton Side Panel' }],
    });

    expect(result.documentClassification.documentType).toBe('MEDICINE_PACKAGING');
    expect(result.documentClassification.requiresDocumentReview).toBe(true);
    expect(result.extraction.lineItems).toHaveLength(0);
    expect(
      result.extraction.validationIssues.some((i) => i.code === 'NON_INVOICE_DOCUMENT_DETECTED'),
    ).toBe(true);
  });

  it('deterministically overrides a false PURCHASE_INVOICE classification when carton side-panel cues appear with no invoice number or purchase rate', async () => {
    const tinyJpeg = await makeTinyTestJpegBase64();
    const hallucinatedSidePanel = makeEmptyCompactInvoice({
      documentType: 'PURCHASE_INVOICE',
      documentConfidence: 'MEDIUM',
      documentReason: 'Box side panel',
      documentIndicators: [
        'Manufactured by: Brit Lifescience',
        'Per 10 Tablets',
        'Mfg. Date 07/2026',
      ],
      header: {
        supplierName: 'Genuine Bio Life Sciences Pvt. Ltd.',
        supplierAddress: null,
        supplierGstin: null,
        supplierPhone: null,
        supplierDrugLicense: null,
        invoiceNumber: null,
        invoiceDateRaw: null,
        invoiceDateNormalized: null,
        purchaseOrderNumber: null,
        taxableAmount: null,
        cgstAmount: null,
        sgstAmount: null,
        igstAmount: null,
        totalGstAmount: null,
        totalDiscountAmount: null,
        otherCharges: null,
        invoiceTotal: null,
        headerEvidenceText: 'Manufactured by: Brit Lifescience. Per 10 Tablets',
        sourceImageIndex: 0,
      },
      lineItems: [
        {
          lineIndex: 0,
          productDescription: 'GEXCE-O',
          brandName: 'GEXCE-O',
          manufacturer: 'Brit Lifescience',
          packSizeText: 'Per 10 Tablets',
          hsnCode: null,
          batchNumber: 'BLCT-26088',
          expiryDateRaw: '06/2028',
          expiryDateNormalized: '2028-06',
          quantity: null,
          freeQuantity: null,
          schemeText: null,
          mrp: 250,
          purchaseRate: null,
          ptr: null,
          rateAfterDiscount: null,
          discountPercent: null,
          discountAmount: null,
          sgstPercent: null,
          cgstPercent: null,
          igstPercent: null,
          gstPercent: null,
          gstAmount: null,
          netLineAmount: null,
          rowEvidenceText: 'BLCT-26088 07/2026 06/2028 250.00 Per 10 Tablets',
          sourceImageIndex: 0,
        },
      ],
    });

    const service = new PurchaseInvoiceService({
      provider: {
        isEnabled: () => true,
        isConfigured: () => true,
        getModel: () => 'gemini-3.5-flash-lite',
        generateContent: vi.fn().mockResolvedValue({
          text: JSON.stringify(hallucinatedSidePanel),
          model: 'gemini-3.5-flash-lite',
          durationMs: 45,
          attempts: 1,
        }),
      },
    });

    const result = await service.extractPurchaseInvoice({
      consentGranted: true,
      images: [{ base64: tinyJpeg, mimeType: 'image/jpeg' }],
    });

    expect(result.documentClassification.documentType).toBe('MEDICINE_PACKAGING');
    expect(result.documentClassification.requiresDocumentReview).toBe(true);
    expect(result.catalogueMatch.catalogueLookupPerformed).toBe(false);
  });

  it('extracts Invoice A000761 (GEKOX-AX + GEXCE-O TAB) with derived 4.75% invoice-level discount and transparent -0.11 rounding explanation without overwriting printed values', async () => {
    const tinyJpeg = await makeTinyTestJpegBase64();
    const invoiceA000761 = makeEmptyCompactInvoice({
      documentType: 'PURCHASE_INVOICE',
      documentConfidence: 'HIGH',
      documentReason:
        'GST Tax Invoice with distributor GSTIN, Inv.No. A000761, itemized table and GST summary.',
      documentIndicators: ['TAX INVOICE', 'GSTIN: 07AAECG0761F1ZW', 'Inv.No.: A000761'],
      header: {
        supplierName: 'GENUINE BIO LIFE SCIENCE PRIVATE LIMITED',
        supplierAddress: 'NEW DELHI',
        supplierGstin: '07AAECG0761F1ZW',
        supplierPhone: '9999721320',
        supplierDrugLicense: 'WLF21B2023DL000551/WLF20B2023DL000554',
        invoiceNumber: 'A000761',
        invoiceDateRaw: '08-12-2026',
        invoiceDateNormalized: '2026-12-08',
        purchaseOrderNumber: null,
        taxableAmount: 8477.25,
        cgstAmount: 211.93,
        sgstAmount: 211.93,
        igstAmount: null,
        totalGstAmount: 423.86,
        totalDiscountAmount: 422.75,
        otherCharges: null,
        invoiceTotal: 8901,
        headerEvidenceText: 'SUB TOTAL 8900.00 DISC. 422.75 TOTAL 8477.25 GST 423.86 NET TOTAL 8901.11 PARTY TOTAL 8901',
        sourceImageIndex: 0,
      },
      lineItems: [
        {
          lineIndex: 0,
          productDescription: 'GEKOX-AX',
          brandName: 'GEKOX-AX',
          manufacturer: null,
          packSizeText: '1*100',
          hsnCode: '30049099',
          batchNumber: 'LG26-0243A',
          expiryDateRaw: '2/28',
          expiryDateNormalized: '2028-02',
          quantity: 40,
          freeQuantity: 4,
          schemeText: '40+4',
          mrp: 100,
          purchaseRate: 80,
          ptr: null,
          rateAfterDiscount: null,
          discountPercent: null,
          discountAmount: null,
          sgstPercent: 2.5,
          cgstPercent: 2.5,
          igstPercent: null,
          gstPercent: 5,
          gstAmount: null,
          netLineAmount: 3200,
          rowEvidenceText: '40+4 1*100 30049099 GEKOX-AX LG26-0243A 100.00 2/28 80.00 3200.00 5.00',
          sourceImageIndex: 0,
        },
        {
          lineIndex: 1,
          productDescription: 'GEXCE-O TAB',
          brandName: 'GEXCE-O TAB',
          manufacturer: null,
          packSizeText: '1*10',
          hsnCode: '30041030',
          batchNumber: 'BLCT-26088',
          expiryDateRaw: '6/28',
          expiryDateNormalized: '2028-06',
          quantity: 30,
          freeQuantity: 3,
          schemeText: '30+3',
          mrp: 250,
          purchaseRate: 190,
          ptr: null,
          rateAfterDiscount: null,
          discountPercent: null,
          discountAmount: null,
          sgstPercent: 2.5,
          cgstPercent: 2.5,
          igstPercent: null,
          gstPercent: 5,
          gstAmount: null,
          netLineAmount: 5700,
          rowEvidenceText: '30+3 1*10 30041030 GEXCE-O TAB BLCT-26088 250.00 6/28 190.00 5700.00 5.00',
          sourceImageIndex: 0,
        },
      ],
    });

    const service = new PurchaseInvoiceService({
      provider: {
        isEnabled: () => true,
        isConfigured: () => true,
        getModel: () => 'gemini-3.5-flash-lite',
        generateContent: vi.fn().mockResolvedValue({
          text: JSON.stringify(invoiceA000761),
          model: 'gemini-3.5-flash-lite',
          durationMs: 95,
          attempts: 1,
        }),
      },
      matcher: {
        findCandidates: vi.fn().mockResolvedValue({
          outcome: 'NO_MATCH',
          candidates: [],
          extractedSummary: {},
        }),
      },
    });

    const res = await service.extractPurchaseInvoice({
      consentGranted: true,
      images: [{ base64: tinyJpeg, mimeType: 'image/jpeg', label: 'Invoice A000761' }],
    });

    expect(res.documentClassification.documentType).toBe('PURCHASE_INVOICE');
    expect(res.documentClassification.requiresDocumentReview).toBe(false);
    expect(res.extraction.lineItems).toHaveLength(2);
    expect(res.extraction.calculatedTotals.impliedHeaderDiscountPercent).toBe(4.75);
    expect(res.extraction.header.invoiceTotal.value).toBe(8901);
    expect(res.extraction.calculatedTotals.expectedNetTotal).toBe(8901.11);
    expect(res.extraction.calculatedTotals.roundingDifference).toBe(-0.11);
    expect(res.extraction.calculatedTotals.roundingExplanation).toContain('-0.11');

    // Printed per-line discountPercent stays null (never silently mutated); effectiveDiscountPercent derived cleanly
    const gekoxLine = res.extraction.lineItems[0]!;
    expect(gekoxLine.printed.discountPercent.value).toBeNull();
    expect(gekoxLine.calculated.effectiveDiscountPercent).toBe(4.75);
    expect(gekoxLine.calculated.effectiveDiscountSource).toBe('CALCULATED_FROM_HEADER_DISCOUNT');
    expect(gekoxLine.printed.purchaseRate.value).toBe(80);
    expect(gekoxLine.printed.freeQuantity.value).toBe(4);
    expect(gekoxLine.calculated.commercialMetrics?.effectivePurchaseRate).toBeCloseTo(72.73, 1);

    const gexceLine = res.extraction.lineItems[1]!;
    expect(gexceLine.printed.purchaseRate.value).toBe(190);
    expect(gexceLine.printed.expiryDate.value?.normalized).toBe('2028-06');
    expect(gexceLine.calculated.effectiveDiscountPercent).toBe(4.75);
  });

  /* ------------------------------------------------------------------------ */
  /* 3. Canonical Salt Research Identity, Formulation Safety & Persistent Cache*/
  /* ------------------------------------------------------------------------ */

  it('derives identical canonical research keys across brand names, salt order, and verified spellings, while separating strength, dosage form, route, and concentration basis', async () => {
    const idBrandA = await buildCanonicalResearchIdentity(
      {
        brandName: 'Primeclav-625 LB',
        dosageForm: 'TABLET',
        salts: [
          { name: 'Amoxycillin Trihydrate IP Eq. to Amoxycillin', amount: 500, unit: 'MG' },
          { name: 'Potassium Clavulanate Diluted IP Eq. to Clavulanic Acid', amount: 125, unit: 'MG' },
        ],
      },
      { compositionStore: mockCompositionStore },
    );

    const idBrandBReordered = await buildCanonicalResearchIdentity(
      {
        brandName: 'Moxikind-CV 625',
        dosageForm: 'TABLET',
        salts: [
          { name: 'Clavulanic Acid', amount: 125, unit: 'MG' },
          { name: 'Amoxicillin', amount: 500, unit: 'MG' },
        ],
      },
      { compositionStore: mockCompositionStore },
    );

    const idDifferentStrength = await buildCanonicalResearchIdentity(
      {
        brandName: 'Augmentin 375',
        dosageForm: 'TABLET',
        salts: [
          { name: 'Amoxicillin', amount: 250, unit: 'MG' },
          { name: 'Clavulanic Acid', amount: 125, unit: 'MG' },
        ],
      },
      { compositionStore: mockCompositionStore },
    );

    const idSyrupForm = await buildCanonicalResearchIdentity(
      {
        brandName: 'Augmentin DDS',
        dosageForm: 'SYRUP',
        concentrationBasis: 'Each 5ml contains',
        salts: [
          { name: 'Amoxicillin', amount: 500, unit: 'MG', perAmount: 5, perUnit: 'ML' },
          { name: 'Clavulanic Acid', amount: 125, unit: 'MG', perAmount: 5, perUnit: 'ML' },
        ],
      },
      { compositionStore: mockCompositionStore },
    );

    const idInjectionRoute = await buildCanonicalResearchIdentity(
      {
        brandName: 'Augmentin IV',
        dosageForm: 'INJECTION',
        routeOfAdministration: 'Intravenous',
        salts: [
          { name: 'Amoxicillin', amount: 500, unit: 'MG' },
          { name: 'Clavulanic Acid', amount: 125, unit: 'MG' },
        ],
      },
      { compositionStore: mockCompositionStore },
    );

    expect(idBrandA.keyType).toBe('CANONICAL_SALT_COMBINATION');
    expect(idBrandA.cacheKey).toBe(idBrandBReordered.cacheKey);
    expect(idBrandA.cacheKey).not.toBe(idDifferentStrength.cacheKey);
    expect(idBrandA.cacheKey).not.toBe(idSyrupForm.cacheKey);
    expect(idBrandA.cacheKey).not.toBe(idInjectionRoute.cacheKey);
    expect(idSyrupForm.cacheKey).not.toBe(idInjectionRoute.cacheKey);

    const brandless = medicineResearchRequestSchema.safeParse({
      brandName: null,
      dosageForm: 'SYRUP',
      salts: [
        { name: 'Ambroxol Hydrochloride', amount: 15, unit: 'MG', perAmount: 5, perUnit: 'ML' },
      ],
    });
    expect(brandless.success).toBe(true);
  });

  it('persists validated research across simulated backend restarts, enforces TTL expiration, never caches transient 429/UNAVAILABLE errors, and coalesces concurrent identical requests', async () => {
    const cacheFile = await createTempCacheFile();
    let currentTime = Date.parse('2026-12-10T12:00:00.000Z');
    const now = () => currentTime;

    const compactValid = {
      matchedProductSummary: 'Amoxicillin 500 mg + Clavulanate 125 mg Oral Tablets',
      formulationMatchStatus: 'COMPOSITION_ONLY_MATCH',
      verificationNote: 'Matched FDA/DailyMed oral tablet labeling for active combination.',
      sourceCategory: 'REGULATORY',
      shortDescription: 'Beta-lactam antibiotic / beta-lactamase inhibitor oral tablet.',
      uses: 'Susceptible bacterial respiratory, urinary, and skin infections.',
      recommendedAgeGroup: 'Adults and children over 12',
      routeOfAdministration: 'Oral',
      dosageInformation:
        'As directed by clinician; FDA reference labeling cites 1 tablet every 8–12 hours for adults.',
      precautions: 'Monitor hepatic function and renal dosing.',
      warnings: 'Serious hypersensitivity reactions possible.',
      contraindications: 'History of penicillin anaphylaxis or cholestatic jaundice.',
      commonAdverseEffects: 'Diarrhea, nausea, rash.',
      dosAndDonts: 'Take at the start of a meal.',
      storageInstructions: 'Store below 25°C in a dry place.',
      prescriptionStatus: 'RX_REQUIRED',
      supportingSourceUrls: [
        'https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=test-amox',
      ],
      fieldFlags: [],
      sourceDisagreements: [],
      overallDisclaimer: 'Reference information for pharmacist review only.',
    };

    const doc: RetrievedRegulatoryDocument = {
      id: 'reg-1',
      title: 'FDA / DailyMed Prescribing Label: AMOXICILLIN AND CLAVULANATE POTASSIUM',
      url: 'https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=test-amox',
      publisher: 'dailymed.nlm.nih.gov',
      publishedDate: '2026-01-15',
      matchedBrandNames: ['AUGMENTIN'],
      matchedGenericNames: ['AMOXICILLIN AND CLAVULANATE POTASSIUM'],
      matchedSubstances: ['AMOXICILLIN', 'CLAVULANATE POTASSIUM'],
      dosageForms: ['TABLET'],
      routes: ['ORAL'],
      productType: 'HUMAN PRESCRIPTION DRUG',
      sections: {
        indicationsAndUsage: 'Bacterial infections.',
        dosageAndAdministration: 'One 500/125 mg tablet every 8-12 hours.',
        warnings: 'Hypersensitivity.',
        precautions: 'Hepatic function.',
        contraindications: 'Penicillin allergy.',
        adverseReactions: 'Diarrhea, nausea.',
        storageAndHandling: 'Store below 25°C.',
        patientInformation: 'Take with meal.',
      },
    };

    let retrieveCount = 0;
    let generateCount = 0;

    const makeService = () =>
      new MedicineResearchService({
        cacheStore: new FileBackedMedicineResearchCacheStore({ filePath: cacheFile }),
        compositionStore: mockCompositionStore,
        completeCacheTtlMs: 60_000,
        now,
        provider: {
          isEnabled: () => true,
          isConfigured: () => true,
          getModel: () => 'gemini-3.5-flash-lite',
          generateContent: async () => {
            generateCount += 1;
            await new Promise((r) => setTimeout(r, 20));
            return {
              text: JSON.stringify(compactValid),
              model: 'gemini-3.5-flash-lite',
              durationMs: 25,
              attempts: 1,
            };
          },
        },
        retriever: {
          retrieveAuthoritativeMonographs: async () => {
            retrieveCount += 1;
            return {
              queriesExecuted: ['OpenFDA canonical composition: amoxicillin + clavulanate'],
              documents: [doc],
              coveredSalts: ['Amoxicillin', 'Clavulanic Acid'],
              uncoveredSalts: [],
              retrievalNotes: [],
              matchScope: 'INGREDIENT_LEVEL',
              partialCombinationCoverage: false,
            };
          },
        },
      });

    // 1. Concurrent identical lookups coalesce via single-flight deduplication (1 external call!)
    const svc1 = makeService();
    const req1 = {
      brandName: 'Primeclav-625',
      dosageForm: 'TABLET' as const,
      salts: [
        { name: 'Amoxycillin', amount: 500, unit: 'MG' },
        { name: 'Clavulanic Acid', amount: 125, unit: 'MG' },
      ],
    };
    const [concurrentA, concurrentB] = await Promise.all([
      svc1.researchMedicine(req1),
      svc1.researchMedicine(req1),
    ]);
    expect(retrieveCount).toBe(1);
    expect(generateCount).toBe(1);
    expect(concurrentA.cache.hit).toBe(false);
    expect(concurrentA.cache.status).toBe('COMPLETE');
    expect(concurrentB.research.formProposals.uses).toBe(concurrentA.research.formProposals.uses);

    // 2. Simulated backend restart with DIFFERENT brand name + reordered salts hits persistent cache!
    const svcAfterRestart = makeService();
    const cachedHit = await svcAfterRestart.researchMedicine({
      brandName: 'Moxikind-CV 625',
      dosageForm: 'TABLET',
      salts: [
        { name: 'Clavulanic Acid', amount: 125, unit: 'MG' },
        { name: 'Amoxicillin', amount: 500, unit: 'MG' },
      ],
    });
    expect(cachedHit.cache.hit).toBe(true);
    expect(cachedHit.attempts).toBe(0);
    expect(retrieveCount).toBe(1);
    expect(generateCount).toBe(1);

    // 3. Same salts in SYRUP formulation does NOT reuse tablet cache
    const syrupMiss = await svcAfterRestart.researchMedicine({
      brandName: 'Moxikind-CV Dry Syrup',
      dosageForm: 'SYRUP',
      concentrationBasis: 'Each 5ml contains',
      salts: [
        { name: 'Amoxicillin', amount: 500, unit: 'MG', perAmount: 5, perUnit: 'ML' },
        { name: 'Clavulanic Acid', amount: 125, unit: 'MG', perAmount: 5, perUnit: 'ML' },
      ],
    });
    expect(syrupMiss.cache.hit).toBe(false);
    expect(retrieveCount).toBe(2);
    expect(generateCount).toBe(2);

    // 4. Advance clock past TTL -> expired entry triggers fresh refresh!
    currentTime += 120_000;
    const refreshed = await svcAfterRestart.researchMedicine(req1);
    expect(refreshed.cache.hit).toBe(false);
    expect(retrieveCount).toBe(3);
    expect(generateCount).toBe(3);

    // 5. Quota exhaustion (429) must NOT be cached!
    const failingSvc = new MedicineResearchService({
      cacheStore: new FileBackedMedicineResearchCacheStore({ filePath: cacheFile }),
      compositionStore: mockCompositionStore,
      now,
      provider: {
        isEnabled: () => true,
        isConfigured: () => true,
        getModel: () => 'gemini-3.5-flash-lite',
        generateContent: vi.fn().mockRejectedValue(
          new GeminiProviderError('AI_QUOTA_EXCEEDED', 'Quota exceeded', {
            statusCode: 429,
            providerStatus: 429,
          }),
        ),
      },
      retriever: {
        retrieveAuthoritativeMonographs: async () => ({
          queriesExecuted: ['test'],
          documents: [doc],
          uncoveredSalts: [],
          retrievalNotes: [],
          matchScope: 'INGREDIENT_LEVEL',
          partialCombinationCoverage: false,
        }),
      },
    });
    await expect(
      failingSvc.researchMedicine({
        brandName: 'TransientFailMed',
        dosageForm: 'TABLET',
        salts: [{ name: 'Cefpodoxime', amount: 200, unit: 'MG' }],
      }),
    ).rejects.toMatchObject({ statusCode: 429, code: 'AI_QUOTA_EXCEEDED' });

    const storeCheck = new FileBackedMedicineResearchCacheStore({ filePath: cacheFile });
    const failedIdentity = await buildCanonicalResearchIdentity(
      {
        brandName: 'TransientFailMed',
        dosageForm: 'TABLET',
        salts: [{ name: 'Cefpodoxime', amount: 200, unit: 'MG' }],
      },
      { compositionStore: mockCompositionStore },
    );
    expect(await storeCheck.get(failedIdentity.cacheKey, failedIdentity, now())).toBeNull();
  });

  it('rejects route-incompatible regulatory labels (injection vs oral syrup) and withholds combined dosage on partial multi-ingredient coverage', async () => {
    const injectionDoc: RetrievedRegulatoryDocument = {
      id: 'reg-inj',
      title: 'FDA / DailyMed Prescribing Label: TERBUTALINE SULFATE INJECTION',
      url: 'https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=terb-inj',
      publisher: 'dailymed.nlm.nih.gov',
      publishedDate: '2025-05-01',
      matchedBrandNames: ['BRETHINE'],
      matchedGenericNames: ['TERBUTALINE SULFATE'],
      matchedSubstances: ['TERBUTALINE SULFATE'],
      dosageForms: ['INJECTION, SOLUTION'],
      routes: ['SUBCUTANEOUS'],
      productType: 'HUMAN PRESCRIPTION DRUG',
      sections: {
        indicationsAndUsage: 'Bronchospasm.',
        dosageAndAdministration: '0.25 mg subcutaneously.',
        warnings: 'Tachycardia.',
        precautions: 'Cardiac disease.',
        contraindications: 'Hypersensitivity.',
        adverseReactions: 'Tremor.',
        storageAndHandling: 'Store at 20-25°C.',
        patientInformation: null,
      },
    };

    expect(isDocumentCompatibleWithFormulation(injectionDoc, 'ORAL', 'SYRUP')).toBe(false);
    expect(isDocumentCompatibleWithFormulation(injectionDoc, 'PARENTERAL', 'INJECTION')).toBe(true);

    const cacheFile = await createTempCacheFile();
    const partialSvc = new MedicineResearchService({
      cacheStore: new FileBackedMedicineResearchCacheStore({ filePath: cacheFile }),
      compositionStore: mockCompositionStore,
      provider: {
        isEnabled: () => true,
        isConfigured: () => true,
        getModel: () => 'gemini-3.5-flash-lite',
        generateContent: vi.fn().mockResolvedValue({
          text: JSON.stringify({
            matchedProductSummary: 'Individual oral monographs for Terbutaline & Guaifenesin',
            formulationMatchStatus: 'COMPOSITION_ONLY_MATCH',
            verificationNote: 'Individual active monographs only.',
            sourceCategory: 'REGULATORY',
            shortDescription: 'Bronchodilator and expectorant syrup ingredients.',
            uses: 'Relief of productive cough with bronchospasm.',
            recommendedAgeGroup: null,
            routeOfAdministration: 'Oral',
            dosageInformation: 'Model tried to invent 5 ml three times daily',
            precautions: 'Caution in cardiovascular disorders.',
            warnings: 'Monitor heart rate with beta-agonists.',
            contraindications: 'Hypersensitivity to sympathomimetic amines.',
            commonAdverseEffects: 'Tremor, palpitations, nausea.',
            dosAndDonts: 'Shake well before use.',
            storageInstructions: 'Store below 25°C.',
            prescriptionStatus: 'RX_REQUIRED',
            supportingSourceUrls: [
              'https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=guaif-oral',
            ],
            fieldFlags: [],
            sourceDisagreements: [],
            overallDisclaimer: 'Reference information only.',
          }),
          model: 'gemini-3.5-flash-lite',
          durationMs: 60,
          attempts: 1,
        }),
      },
      retriever: {
        retrieveAuthoritativeMonographs: async () => ({
          queriesExecuted: ['OpenFDA individual active monograph: guaifenesin (ORAL)'],
          documents: [
            {
              ...injectionDoc,
              id: 'reg-1',
              title: 'FDA / DailyMed Prescribing Label: GUAIFENESIN ORAL SYRUP',
              url: 'https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=guaif-oral',
              dosageForms: ['SYRUP'],
              routes: ['ORAL'],
            },
          ],
          coveredSalts: ['Guaifenesin'],
          uncoveredSalts: ['Ambroxol Hydrochloride', 'Terbutaline Sulfate', 'Menthol'],
          retrievalNotes: ['Partial coverage only.'],
          matchScope: 'INGREDIENT_LEVEL',
          partialCombinationCoverage: true,
        }),
      },
    });

    const res = await partialSvc.researchMedicine({
      brandName: 'GEKOX-AX',
      dosageForm: 'SYRUP',
      concentrationBasis: 'Each 5ml contains',
      salts: [
        { name: 'Ambroxol Hydrochloride', amount: 15, unit: 'MG', perAmount: 5, perUnit: 'ML' },
        { name: 'Terbutaline Sulphate', amount: 1.25, unit: 'MG', perAmount: 5, perUnit: 'ML' },
        { name: 'Guaiphenesin', amount: 50, unit: 'MG', perAmount: 5, perUnit: 'ML' },
        { name: 'Menthol', amount: 2.5, unit: 'MG', perAmount: 5, perUnit: 'ML' },
      ],
    });

    expect(res.research.researchScope).toBe('INGREDIENT_LEVEL');
    expect(res.research.partialCombinationCoverage).toBe(true);
    expect(res.research.fields.dosageInformation.value).toBeNull();
    expect(res.research.fields.dosageInformation.status).toBe('UNAVAILABLE');
    expect(res.research.missingFields).toContain('dosageInformation');
    expect(res.cache.status).toBe('PARTIAL');

    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        results: [
          {
            id: 'inj-1',
            set_id: 'terb-inj',
            openfda: {
              brand_name: ['BRETHINE'],
              substance_name: ['TERBUTALINE SULFATE'],
              route: ['SUBCUTANEOUS'],
              dosage_form: ['INJECTION'],
            },
            indications_and_usage: ['Bronchospasm'],
          },
        ],
      }),
    } as unknown as Response);
    const retriever = new RegulatoryRetrievalService(mockFetch);
    const oralRes = await retriever.retrieveAuthoritativeMonographs({
      brandName: 'TestSyrup',
      dosageForm: 'SYRUP',
      salts: [{ name: 'Terbutaline Sulphate', amount: 1.25, unit: 'MG' }],
    });
    expect(oralRes.documents).toHaveLength(0);
    expect(oralRes.retrievalNotes.some((n) => n.includes('incompatible route'))).toBe(true);

    const syrupIdentity = await buildCanonicalResearchIdentity(
      {
        brandName: 'X',
        dosageForm: 'SYRUP',
        salts: [{ name: 'Guaifenesin', amount: 50, unit: 'MG' }],
      },
      { compositionStore: mockCompositionStore },
    );
    expect(
      isCachedRecordCompatibleWithIdentity(
        {
          cacheKey: syrupIdentity.cacheKey,
          cacheVersion: syrupIdentity.cacheVersion,
          canonicalIdentitySummary: 'tablet',
          dosageForm: 'TABLET',
          route: 'ORAL',
          concentrationBasis: null,
          researchStatus: 'COMPLETE',
          researchScope: 'INGREDIENT_LEVEL',
          missingFields: [],
          sourceUrls: [],
          model: 'gemini-3.5-flash-lite',
          promptVersion: '1.2.0',
          retrievedAt: new Date().toISOString(),
          cachedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          research: res.research,
        },
        syrupIdentity,
      ),
    ).toBe(false);
  });

  /* ------------------------------------------------------------------------ */
  /* 4. Commercial Details Batch Lookup & RBAC Authorization Safeguards       */
  /* ------------------------------------------------------------------------ */

  it('prefers the latest batch with commercialDetails (updatedAt desc) even when a newer batch lacks commercialDetails', async () => {
    const findFirst = vi.fn().mockResolvedValue({
      id: 'batch-with-commercial',
      medicineId: 'med-1',
      batchNumber: 'LG26-0243A',
      commercialDetails: {
        id: 'cd-1',
        purchaseRate: 80,
        mrp: 100,
        discountPercent: 4.75,
        gstPercent: 5,
        scheme: { buy: 40, free: 4, description: '40 + 4 Free' },
      },
    });

    const result = await getLatestBatchWithCommercialDetailsForMedicine('med-1', {
      batch: { findFirst },
    } as never);

    expect(result?.id).toBe('batch-with-commercial');
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { medicineId: 'med-1', commercialDetails: { isNot: null } },
        orderBy: [
          { commercialDetails: { updatedAt: 'desc' } },
          { createdAt: 'desc' },
          { id: 'desc' },
        ],
      }),
    );
  });

  it('enforces ADMIN-only authorization on research and purchase invoice endpoints', async () => {
    const employeeToken = await signAccessToken({
      userId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      role: 'EMPLOYEE',
    });

    const researchRes = await request(app)
      .post('/api/v1/medicine-research/lookup')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ salts: [{ name: 'Cefpodoxime', amount: 200, unit: 'MG' }], dosageForm: 'TABLET' });
    expect(researchRes.status).toBe(403);

    const invoiceRes = await request(app)
      .post('/api/v1/purchase-invoices/extract')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ consentGranted: true, images: [{ base64: 'AAAA', mimeType: 'image/jpeg' }] });
    expect(invoiceRes.status).toBe(403);
  });
});
