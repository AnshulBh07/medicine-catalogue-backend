import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { prisma } from '../src/lib/prisma.js';
import {
  geminiRawExtractionResponseSchema,
  type GeminiRawExtractionResponse,
} from '../src/modules/ocr/ocr-ai-extraction.schemas.js';
import { OcrAiExtractionService } from '../src/modules/ocr/ocr-ai-extraction.service.js';
import { validateAiExtractionDeterministically } from '../src/modules/ocr/ocr-ai-validation.js';
import { GeminiProviderService } from '../src/services/ai/gemini.service.js';

const FAKE_API_KEY = 'AIzaSyFakeDateSafetyGateKey_0123456789';

function createSilentLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
}

function buildBaselineRawExtraction(
  overrides?: Partial<GeminiRawExtractionResponse>,
): GeminiRawExtractionResponse {
  return {
    medicineName: {
      value: 'Primeclav-625 LB',
      supportingText: 'Primeclav-625 LB',
      sourceImageIndex: 0,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    compositionText: {
      value:
        'Amoxycillin Trihydrate I.P. Eq. to Amoxycillin 500 mg + Potassium Clavulanate Diluted I.P. Eq. to Clavulanic Acid 125 mg + Lactic Acid Bacillus 60 million spores',
      supportingText:
        'Amoxycillin Trihydrate I.P. Eq. to Amoxycillin 500 mg + Potassium Clavulanate Diluted I.P. Eq. to Clavulanic Acid 125 mg + Lactic Acid Bacillus 60 million spores',
      sourceImageIndex: 1,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    ingredients: [
      {
        rawText: 'Amoxycillin Trihydrate I.P. Eq. to Amoxycillin 500 mg',
        name: 'Amoxycillin',
        strengthText: '500 mg',
        amount: 500,
        unit: 'MG',
        isEquivalentExpression: true,
        sourceImageIndex: 1,
      },
      {
        rawText: 'Potassium Clavulanate Diluted I.P. Eq. to Clavulanic Acid 125 mg',
        name: 'Clavulanic Acid',
        strengthText: '125 mg',
        amount: 125,
        unit: 'MG',
        isEquivalentExpression: true,
        sourceImageIndex: 1,
      },
      {
        rawText: 'Lactic Acid Bacillus 60 million spores',
        name: 'Lactic Acid Bacillus',
        strengthText: '60 million spores',
        amount: 60,
        unit: 'OTHER',
        isEquivalentExpression: false,
        sourceImageIndex: 1,
      },
    ],
    strength: {
      value: {
        displayText: '500 mg + 125 mg + 60 million spores',
        components: [
          {
            amount: 500,
            unit: 'MG',
            rawUnit: 'mg',
            perAmount: null,
            perUnit: null,
            rawPerUnit: null,
            formatted: '500 mg',
          },
          {
            amount: 125,
            unit: 'MG',
            rawUnit: 'mg',
            perAmount: null,
            perUnit: null,
            rawPerUnit: null,
            formatted: '125 mg',
          },
          {
            amount: 60,
            unit: 'OTHER',
            rawUnit: 'million spores',
            perAmount: null,
            perUnit: null,
            rawPerUnit: null,
            formatted: '60 million spores',
          },
        ],
      },
      supportingText: '500 mg + 125 mg + 60 million spores',
      sourceImageIndex: 1,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    dosageForm: {
      value: { form: 'TABLET', rawText: 'Tablets' },
      supportingText: 'Tablets',
      sourceImageIndex: 0,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    packQuantity: {
      value: 10,
      supportingText: '10 x 1 x 10 Tablets',
      sourceImageIndex: 0,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    packUnit: {
      value: { unit: 'TABLET', rawUnit: 'Tablets' },
      supportingText: '10 x 1 x 10 Tablets',
      sourceImageIndex: 0,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    batchNumber: {
      value: 'TB260451F',
      supportingText: 'B.No. TB260451F',
      sourceImageIndex: 2,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    manufacturingDate: {
      value: {
        year: 2026,
        month: 7,
        day: null,
        precision: 'MONTH_YEAR',
        normalized: '2026-07',
        rawText: '07/2026',
      },
      supportingText: 'MFG 07/2026',
      sourceImageIndex: 2,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    expiryDate: {
      value: {
        year: 2028,
        month: 6,
        day: null,
        precision: 'MONTH_YEAR',
        normalized: '2028-06',
        rawText: '06/2028',
      },
      supportingText: 'EXP 06/2028',
      sourceImageIndex: 2,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    mrp: {
      value: {
        amount: 257,
        currency: 'INR',
        currencySymbol: '₹',
        priceBasis: 'PER_PACK',
        priceBasisText: 'Per 10 Tablets',
        formatted: '₹257.00',
      },
      supportingText: 'M.R.P. ₹ 257.00',
      sourceImageIndex: 2,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    manufacturer: {
      value: 'Polestar Power Industries',
      supportingText: 'Mfd. in India by : Polestar Power Industries',
      sourceImageIndex: 1,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    marketer: {
      value: 'Curiton Life Sciences Private Limited',
      supportingText: 'Marketed by: Curiton Life Sciences Private Limited',
      sourceImageIndex: 2,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    ambiguities: [],
    conflicts: [],
    ...overrides,
  };
}

describe('Phase G.2: Deterministic Date Safety Gate (Server-Side)', () => {
  let smallJpegBase64: string;

  beforeAll(async () => {
    const buf = await sharp({
      create: {
        width: 120,
        height: 80,
        channels: 3,
        background: { r: 245, g: 245, b: 245 },
      },
    })
      .jpeg({ quality: 80 })
      .toBuffer();
    smallJpegBase64 = buf.toString('base64');
  });

  it('1. preserves CLEAR manufacturing date (both MONTH_YEAR and FULL_DATE)', () => {
    const monthYear = validateAiExtractionDeterministically(buildBaselineRawExtraction(), 3);
    expect(monthYear.extracted.manufacturingDate.value).toEqual({
      year: 2026,
      month: 7,
      day: null,
      precision: 'MONTH_YEAR',
      normalized: '2026-07',
      rawText: '07/2026',
    });
    expect(monthYear.extracted.manufacturingDate.certainty).toBe('CLEAR');
    expect(monthYear.validationErrors).toHaveLength(0);

    const fullDate = validateAiExtractionDeterministically(
      buildBaselineRawExtraction({
        manufacturingDate: {
          value: {
            year: 2026,
            month: 7,
            day: 15,
            precision: 'FULL_DATE',
            normalized: '2026-07-15',
            rawText: '15/07/2026',
          },
          supportingText: 'MFG 15/07/2026',
          sourceImageIndex: 2,
          certainty: 'CLEAR',
          ambiguityNote: null,
        },
      }),
      3,
    );
    expect(fullDate.extracted.manufacturingDate.value).toEqual({
      year: 2026,
      month: 7,
      day: 15,
      precision: 'FULL_DATE',
      normalized: '2026-07-15',
      rawText: '15/07/2026',
    });
    expect(fullDate.validationErrors).toHaveLength(0);
  });

  it('2. preserves CLEAR expiry date (and preserves CLEAR with null date)', () => {
    const validExp = validateAiExtractionDeterministically(buildBaselineRawExtraction(), 3);
    expect(validExp.extracted.expiryDate.value).toEqual({
      year: 2028,
      month: 6,
      day: null,
      precision: 'MONTH_YEAR',
      normalized: '2028-06',
      rawText: '06/2028',
    });
    expect(validExp.extracted.expiryDate.certainty).toBe('CLEAR');
    expect(validExp.validationErrors).toHaveLength(0);

    const clearNull = validateAiExtractionDeterministically(
      buildBaselineRawExtraction({
        expiryDate: {
          value: null,
          supportingText: null,
          sourceImageIndex: null,
          certainty: 'CLEAR',
          ambiguityNote: null,
        },
      }),
      3,
    );
    expect(clearNull.extracted.expiryDate.value).toBeNull();
    expect(clearNull.extracted.expiryDate.certainty).toBe('CLEAR');
    expect(clearNull.validationErrors).toHaveLength(0);
  });

  it('3. nulls UNCERTAIN manufacturing date and emits MANUFACTURING_DATE_REJECTED_UNCERTAIN', () => {
    const raw = buildBaselineRawExtraction({
      manufacturingDate: {
        value: {
          year: 2024,
          month: 3,
          day: null,
          precision: 'MONTH_YEAR',
          normalized: '2024-03',
          rawText: '03/2024',
        },
        supportingText: '03/2024',
        sourceImageIndex: 2,
        certainty: 'UNCERTAIN',
        ambiguityNote: 'Dot-matrix overprint is low contrast.',
      },
    });

    const result = validateAiExtractionDeterministically(raw, 3);
    expect(result.extracted.manufacturingDate.value).toBeNull();
    expect(result.extracted.manufacturingDate.certainty).toBe('UNCERTAIN');
    expect(result.missingFields).toContain('manufacturingDate');
    expect(result.status).toBe('AMBIGUOUS');
    expect(result.validationErrors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: 'manufacturingDate',
          code: 'MANUFACTURING_DATE_REJECTED_UNCERTAIN',
          supportingText: '03/2024',
          sourceImageIndex: 2,
        }),
      ]),
    );
  });

  it('4. nulls UNCERTAIN expiry date and emits EXPIRY_DATE_REJECTED_UNCERTAIN', () => {
    const raw = buildBaselineRawExtraction({
      expiryDate: {
        value: {
          year: 2026,
          month: 2,
          day: null,
          precision: 'MONTH_YEAR',
          normalized: '2026-02',
          rawText: '02/2026',
        },
        supportingText: '02/2026',
        sourceImageIndex: 2,
        certainty: 'UNCERTAIN',
        ambiguityNote: 'Dot-matrix overprint is low contrast.',
      },
    });

    const result = validateAiExtractionDeterministically(raw, 3);
    expect(result.extracted.expiryDate.value).toBeNull();
    expect(result.extracted.expiryDate.certainty).toBe('UNCERTAIN');
    expect(result.missingFields).toContain('expiryDate');
    expect(result.status).toBe('AMBIGUOUS');
    expect(result.validationErrors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: 'expiryDate',
          code: 'EXPIRY_DATE_REJECTED_UNCERTAIN',
          supportingText: '02/2026',
          sourceImageIndex: 2,
        }),
      ]),
    );
  });

  it('5. nulls UNREADABLE expiry date when non-null value is returned', () => {
    const raw = buildBaselineRawExtraction({
      expiryDate: {
        value: {
          year: 2026,
          month: 6,
          day: null,
          precision: 'MONTH_YEAR',
          normalized: '2026-06',
          rawText: '06/2026',
        },
        supportingText: '06/2026',
        sourceImageIndex: 2,
        certainty: 'UNREADABLE',
        ambiguityNote: 'Smudged dot-matrix digits.',
      },
    });

    const result = validateAiExtractionDeterministically(raw, 3);
    expect(result.extracted.expiryDate.value).toBeNull();
    expect(result.extracted.expiryDate.certainty).toBe('UNREADABLE');
    expect(result.missingFields).toContain('expiryDate');
    expect(
      result.validationErrors.some(
        (e) => e.field === 'expiryDate' && e.code === 'VALUE_REJECTED_BY_CERTAINTY',
      ),
    ).toBe(true);
  });

  it('6. nulls NOT_VISIBLE expiry date when non-null value is returned', () => {
    const raw = buildBaselineRawExtraction({
      expiryDate: {
        value: {
          year: 2028,
          month: 12,
          day: null,
          precision: 'MONTH_YEAR',
          normalized: '2028-12',
          rawText: '12/2028',
        },
        supportingText: '12/2028',
        sourceImageIndex: 2,
        certainty: 'NOT_VISIBLE',
        ambiguityNote: null,
      },
    });

    const result = validateAiExtractionDeterministically(raw, 3);
    expect(result.extracted.expiryDate.value).toBeNull();
    expect(result.extracted.expiryDate.certainty).toBe('NOT_VISIBLE');
    expect(result.missingFields).toContain('expiryDate');
    expect(
      result.validationErrors.some(
        (e) => e.field === 'expiryDate' && e.code === 'VALUE_REJECTED_BY_CERTAINTY',
      ),
    ).toBe(true);
  });

  it('7. rejects any non-null date with non-CLEAR, missing, or unsupported certainty', () => {
    // 7a. Missing certainty is rejected by Zod schema (no unsafe default)
    const missingCertaintyRaw = buildBaselineRawExtraction();
    const withMissingCertainty = {
      ...missingCertaintyRaw,
      expiryDate: {
        value: missingCertaintyRaw.expiryDate.value,
        supportingText: 'EXP 06/2028',
        sourceImageIndex: 2,
        ambiguityNote: null,
      },
    };
    expect(geminiRawExtractionResponseSchema.safeParse(withMissingCertainty).success).toBe(false);

    // 7b. Even if deterministic validator is called directly with missing/unknown certainty, it rejects the date
    const directMissing = validateAiExtractionDeterministically(
      withMissingCertainty as unknown as GeminiRawExtractionResponse,
      3,
    );
    expect(directMissing.extracted.expiryDate.value).toBeNull();
    expect(directMissing.validationErrors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: 'expiryDate',
          code: 'EXPIRY_DATE_REJECTED_UNCERTAIN',
        }),
      ]),
    );

    // 7c. CLEAR date without supportingText is downgraded to UNCERTAIN and therefore rejected as a usable date
    const unsupportedClear = validateAiExtractionDeterministically(
      buildBaselineRawExtraction({
        manufacturingDate: {
          value: {
            year: 2026,
            month: 7,
            day: null,
            precision: 'MONTH_YEAR',
            normalized: '2026-07',
            rawText: '07/2026',
          },
          supportingText: null,
          sourceImageIndex: 2,
          certainty: 'CLEAR',
          ambiguityNote: null,
        },
      }),
      3,
    );
    expect(unsupportedClear.extracted.manufacturingDate.value).toBeNull();
    expect(unsupportedClear.extracted.manufacturingDate.certainty).toBe('UNCERTAIN');
    expect(unsupportedClear.validationErrors.map((e) => e.code)).toEqual(
      expect.arrayContaining(['MISSING_SUPPORTING_EVIDENCE', 'MANUFACTURING_DATE_REJECTED_UNCERTAIN']),
    );
  });

  it('8. rejects invalid manufacturing and expiry dates with MANUFACTURING_DATE_INVALID / EXPIRY_DATE_INVALID', () => {
    const raw = buildBaselineRawExtraction({
      manufacturingDate: {
        value: {
          year: 1950, // out of valid 1970..2100 range
          month: 13, // impossible month
          day: null,
          precision: 'MONTH_YEAR',
          normalized: '1950-13',
          rawText: '13/1950',
        },
        supportingText: 'MFG 13/1950',
        sourceImageIndex: 2,
        certainty: 'CLEAR',
        ambiguityNote: null,
      },
      expiryDate: {
        value: {
          year: 2026,
          month: 2,
          day: 30, // impossible calendar day
          precision: 'FULL_DATE',
          normalized: '2026-02-30',
          rawText: '30/02/2026',
        },
        supportingText: 'EXP 30/02/2026',
        sourceImageIndex: 2,
        certainty: 'CLEAR',
        ambiguityNote: null,
      },
    });

    const result = validateAiExtractionDeterministically(raw, 3);
    expect(result.extracted.manufacturingDate.value).toBeNull();
    expect(result.extracted.expiryDate.value).toBeNull();
    expect(result.validationErrors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: 'manufacturingDate',
          code: 'MANUFACTURING_DATE_INVALID',
        }),
        expect.objectContaining({
          field: 'expiryDate',
          code: 'EXPIRY_DATE_INVALID',
        }),
      ]),
    );
  });

  it('9. produces deterministic validation flags across repeated runs without mutating input', () => {
    const raw = buildBaselineRawExtraction({
      manufacturingDate: {
        value: {
          year: 2024,
          month: 3,
          day: null,
          precision: 'MONTH_YEAR',
          normalized: '2024-03',
          rawText: '03/2024',
        },
        supportingText: '03/2024',
        sourceImageIndex: 2,
        certainty: 'UNCERTAIN',
        ambiguityNote: 'Faint dot matrix.',
      },
      expiryDate: {
        value: {
          year: 2026,
          month: 2,
          day: null,
          precision: 'MONTH_YEAR',
          normalized: '2026-02',
          rawText: '02/2026',
        },
        supportingText: '02/2026',
        sourceImageIndex: 2,
        certainty: 'UNCERTAIN',
        ambiguityNote: 'Faint dot matrix.',
      },
    });
    const snapshotBefore = JSON.stringify(raw);

    const run1 = validateAiExtractionDeterministically(raw, 3);
    const run2 = validateAiExtractionDeterministically(raw, 3);

    expect(run1).toEqual(run2);
    expect(JSON.stringify(raw)).toBe(snapshotBefore);
  });

  it('10. preserves diagnostic evidence without exposing rejected date as usable data, and distinguishes rejected vs genuinely unreadable', () => {
    const raw = buildBaselineRawExtraction({
      manufacturingDate: {
        value: {
          year: 2024,
          month: 3,
          day: null,
          precision: 'MONTH_YEAR',
          normalized: '2024-03',
          rawText: '03/2024',
        },
        supportingText: '03/2024',
        sourceImageIndex: 2,
        certainty: 'UNCERTAIN',
        ambiguityNote: 'Dot-matrix overprint is low contrast.',
      },
      expiryDate: {
        value: null,
        supportingText: null,
        sourceImageIndex: 2,
        certainty: 'UNREADABLE',
        ambiguityNote: 'Expiry digits completely illegible.',
      },
      ambiguities: [
        {
          field: 'manufacturingDate',
          reason: 'Dot-matrix ink spread makes reading moderately uncertain.',
          candidates: ['03/2024'],
        },
      ],
    });

    const result = validateAiExtractionDeterministically(raw, 3);

    // Rejected uncertain date: usable value is null, but evidence & rejection flag remain intact
    expect(result.extracted.manufacturingDate.value).toBeNull();
    expect(result.extracted.manufacturingDate.certainty).toBe('UNCERTAIN');
    expect(result.extracted.manufacturingDate.supportingText).toBe('03/2024');
    expect(result.extracted.manufacturingDate.sourceImageIndex).toBe(2);
    expect(result.extracted.manufacturingDate.ambiguityNote).toContain(
      'Dot-matrix overprint is low contrast.',
    );
    expect(result.extracted.manufacturingDate.ambiguityNote).toMatch(/Rejected as usable date/i);
    expect(result.ambiguities).toHaveLength(1);

    // Genuinely unreadable date: value is null, certainty is UNREADABLE, and NO rejection flag emitted
    expect(result.extracted.expiryDate.value).toBeNull();
    expect(result.extracted.expiryDate.certainty).toBe('UNREADABLE');
    expect(result.validationErrors.filter((e) => e.field === 'expiryDate')).toHaveLength(0);
    expect(result.validationErrors.filter((e) => e.field === 'manufacturingDate')).toHaveLength(1);
  });

  it('11 & 12. gates archived Phase G.1 PKG-001-v1.1.json uncertain dates to null while preserving all valid high-contrast fields, schema compatibility, and zero DB writes', async () => {
    const archivePath = path.resolve(
      process.cwd(),
      '..',
      'docs',
      'ocr-test-results',
      'gemini-responses',
      'PKG-001-v1.1.json',
    );
    const archived = JSON.parse(fs.readFileSync(archivePath, 'utf8')) as {
      responseBody: {
        extracted: GeminiRawExtractionResponse & { ingredientCount?: number };
        ambiguities: GeminiRawExtractionResponse['ambiguities'];
        conflicts: GeminiRawExtractionResponse['conflicts'];
      };
    };

    // Reconstruct raw Gemini JSON payload from archived Phase G.1 response
    const extractedCopy = { ...archived.responseBody.extracted };
    delete extractedCopy.ingredientCount;
    const rawArchivedGeminiPayload: GeminiRawExtractionResponse = {
      ...extractedCopy,
      ambiguities: archived.responseBody.ambiguities,
      conflicts: archived.responseBody.conflicts,
    };

    // Confirm archived fixture indeed had both uncertain dates before Phase G.2 gate
    expect(rawArchivedGeminiPayload.manufacturingDate.value?.rawText).toBe('03/2024');
    expect(rawArchivedGeminiPayload.manufacturingDate.certainty).toBe('UNCERTAIN');
    expect(rawArchivedGeminiPayload.expiryDate.value?.rawText).toBe('02/2026');
    expect(rawArchivedGeminiPayload.expiryDate.certainty).toBe('UNCERTAIN');

    // Schema compatibility check
    const zodParsed = geminiRawExtractionResponseSchema.safeParse(rawArchivedGeminiPayload);
    expect(zodParsed.success).toBe(true);

    // Run through full OcrAiExtractionService with mocked provider (ZERO live Gemini calls)
    const medCreateSpy = vi.spyOn(prisma.medicine, 'create');
    const mockGenerate = vi.fn().mockResolvedValue({
      text: JSON.stringify(rawArchivedGeminiPayload),
      usageMetadata: { promptTokenCount: 5501, candidatesTokenCount: 1944, totalTokenCount: 7445 },
    });
    const provider = new GeminiProviderService(
      { enabled: true, apiKey: FAKE_API_KEY, retryDelayMs: 0 },
      {
        clientFactory: () => ({ models: { generateContent: mockGenerate } }),
        logger: createSilentLogger(),
      },
    );
    const service = new OcrAiExtractionService({
      provider,
      logger: createSilentLogger(),
    });

    const response = await service.extractMedicineAssisted({
      consentGranted: true,
      images: [
        { base64: smallJpegBase64, mimeType: 'image/jpeg', label: 'Front' },
        { base64: smallJpegBase64, mimeType: 'image/jpeg', label: 'Back' },
        { base64: smallJpegBase64, mimeType: 'image/jpeg', label: 'Side' },
      ],
    });

    // Both uncertain dates are forced to null as usable values
    expect(response.extracted.manufacturingDate.value).toBeNull();
    expect(response.extracted.manufacturingDate.certainty).toBe('UNCERTAIN');
    expect(response.extracted.manufacturingDate.supportingText).toBe('03/2024');
    expect(response.extracted.expiryDate.value).toBeNull();
    expect(response.extracted.expiryDate.certainty).toBe('UNCERTAIN');
    expect(response.extracted.expiryDate.supportingText).toBe('02/2026');

    expect(response.validationErrors.map((e) => e.code)).toEqual(
      expect.arrayContaining([
        'MANUFACTURING_DATE_REJECTED_UNCERTAIN',
        'EXPIRY_DATE_REJECTED_UNCERTAIN',
      ]),
    );
    expect(response.missingFields).toEqual(
      expect.arrayContaining(['manufacturingDate', 'expiryDate']),
    );
    expect(response.fieldsExtractedCount).toBe(10);
    expect(response.status).toBe('AMBIGUOUS');

    // All valid high-contrast extraction fields remain unchanged
    expect(response.extracted.medicineName.value).toBe('Primeclav-625 LB');
    expect(response.extracted.ingredients).toHaveLength(3);
    expect(response.extracted.ingredientCount).toBe(3);
    expect(response.extracted.strength.value?.displayText).toBe(
      '500 mg + 125 mg + 60 million spores',
    );
    expect(response.extracted.strength.value?.components).toHaveLength(3);
    expect(response.extracted.dosageForm.value?.form).toBe('TABLET');
    expect(response.extracted.packQuantity.value).toBe(10);
    expect(response.extracted.packUnit.value?.unit).toBe('TABLET');
    expect(response.extracted.batchNumber.value).toBe('TB260451F');
    expect(response.extracted.mrp.value?.amount).toBe(257);
    expect(response.extracted.manufacturer.value).toBe('Polestar Power Industries');
    expect(response.extracted.marketer.value).toBe('Curiton Life Sciences Private Limited');

    // Zero DB writes
    expect(medCreateSpy).not.toHaveBeenCalled();
  });
});
