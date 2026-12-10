import { describe, expect, it } from 'vitest';
import {
  resolveExtractedComposition,
  type CompositionResolverStore,
} from '../src/modules/ocr/ocr-composition-resolver.service.js';
import type {
  AiIngredientItem,
  GeminiRawExtractionResponse,
} from '../src/modules/ocr/ocr-ai-extraction.schemas.js';
import { validateAiExtractionDeterministically } from '../src/modules/ocr/ocr-ai-validation.js';

function createMockCompositionStore(): CompositionResolverStore {
  const salts = [
    { id: '11111111-1111-4111-8111-111111111111', name: 'Amoxicillin', active: true },
    { id: '22222222-2222-4222-8222-222222222222', name: 'Clavulanic Acid', active: true },
    { id: '33333333-3333-4333-8333-333333333333', name: 'Lactic Acid Bacillus', active: true },
    { id: '44444444-4444-4444-8444-444444444444', name: 'Cefuroxime', active: true },
    { id: '55555555-5555-4555-8555-555555555555', name: 'Prednisolone', active: true },
  ];

  const compositions = [
    {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      displayText: 'Amoxicillin 500 MG + Clavulanic Acid 125 MG + Lactic Acid Bacillus 60 OTHER',
      active: true,
      compositionSaltLinks: [
        {
          compositionSalt: {
            saltId: salts[0]!.id,
            amount: 500,
            unit: 'MG' as const,
            salt: salts[0]!,
          },
        },
        {
          compositionSalt: {
            saltId: salts[1]!.id,
            amount: 125,
            unit: 'MG' as const,
            salt: salts[1]!,
          },
        },
        {
          compositionSalt: {
            saltId: salts[2]!.id,
            amount: 60,
            unit: 'OTHER' as const,
            salt: salts[2]!,
          },
        },
      ],
    },
  ];

  return {
    salt: {
      findMany: async () => salts,
    },
    composition: {
      findMany: async () => compositions,
    },
  };
}

describe('Composition & Salt Resolution + Hardened Gemini OCR Contract', () => {
  it('resolves Primeclav-625 LB ingredients (spelling variant, explicit Eq. to, and biological spores) and reuses existing Composition regardless of ingredient order', async () => {
    const store = createMockCompositionStore();

    // Reverse order from DB to verify order-independent exact reuse
    const ingredients: AiIngredientItem[] = [
      {
        rawText: 'Lactic Acid Bacillus 60 million spores',
        name: 'Lactic Acid Bacillus',
        strengthText: '60 million spores',
        amount: 60,
        unit: 'million spores',
        perAmount: null,
        perUnit: null,
        isEquivalentExpression: false,
        sourceImageIndex: 1,
      },
      {
        rawText: 'Potassium Clavulanate Diluted I.P. Eq. to Clavulanic Acid 125 mg',
        name: 'Potassium Clavulanate Diluted',
        strengthText: '125 mg',
        amount: 125,
        unit: 'mg',
        perAmount: null,
        perUnit: null,
        isEquivalentExpression: true,
        sourceImageIndex: 1,
      },
      {
        rawText: 'Amoxycillin Trihydrate I.P. Eq. to Amoxycillin 500 mg',
        name: 'Amoxycillin Trihydrate',
        strengthText: '500 mg',
        amount: 500,
        unit: 'mg',
        perAmount: null,
        perUnit: null,
        isEquivalentExpression: true,
        sourceImageIndex: 1,
      },
    ];

    const resolved = await resolveExtractedComposition(ingredients, { store });

    expect(resolved.catalogueLookupPerformed).toBe(true);
    expect(resolved.allSaltsResolved).toBe(true);
    expect(resolved.allStrengthsPresent).toBe(true);
    expect(resolved.requiresManualResolution).toBe(false);
    expect(resolved.ingredients).toHaveLength(3);

    expect(resolved.ingredients[0]).toMatchObject({
      resolvedSaltId: '33333333-3333-4333-8333-333333333333',
      resolvedSaltName: 'Lactic Acid Bacillus',
      amount: 60,
      unit: 'OTHER',
      rawUnit: 'million spores',
      resolutionStatus: 'RESOLVED_EXACT',
    });
    expect(resolved.ingredients[1]).toMatchObject({
      resolvedSaltId: '22222222-2222-4222-8222-222222222222',
      resolvedSaltName: 'Clavulanic Acid',
      amount: 125,
      unit: 'MG',
      resolutionStatus: 'RESOLVED_SYNONYM',
    });
    expect(resolved.ingredients[2]).toMatchObject({
      resolvedSaltId: '11111111-1111-4111-8111-111111111111',
      resolvedSaltName: 'Amoxicillin',
      amount: 500,
      unit: 'MG',
      resolutionStatus: 'RESOLVED_SYNONYM',
    });

    // Exact existing Composition reused order-independently
    expect(resolved.matchedComposition).toEqual({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      displayText: 'Amoxicillin 500 MG + Clavulanic Acid 125 MG + Lactic Acid Bacillus 60 OTHER',
    });
  });

  it('never equates salt forms (Potassium Clavulanate) without an explicit Eq. to clause and never merges LASA salts', async () => {
    const store = createMockCompositionStore();

    const ingredients: AiIngredientItem[] = [
      {
        rawText: 'Potassium Clavulanate 125 mg',
        name: 'Potassium Clavulanate',
        strengthText: '125 mg',
        amount: 125,
        unit: 'mg',
        isEquivalentExpression: false,
        sourceImageIndex: 1,
      },
      {
        rawText: 'Cefotaxime 250 mg',
        name: 'Cefotaxime',
        strengthText: '250 mg',
        amount: 250,
        unit: 'mg',
        isEquivalentExpression: false,
        sourceImageIndex: 1,
      },
      {
        rawText: 'Prednisone 10 mg',
        name: 'Prednisone',
        strengthText: '10 mg',
        amount: 10,
        unit: 'mg',
        isEquivalentExpression: false,
        sourceImageIndex: 1,
      },
    ];

    const resolved = await resolveExtractedComposition(ingredients, { store });

    expect(resolved.allSaltsResolved).toBe(false);
    expect(resolved.unresolvedCount).toBe(3);
    expect(resolved.requiresManualResolution).toBe(true);
    expect(resolved.matchedComposition).toBeNull();
    expect(resolved.ingredients.every((i) => i.resolutionStatus === 'UNRESOLVED')).toBe(true);
    expect(resolved.ingredients.every((i) => i.resolvedSaltId === null)).toBe(true);
  });

  it('never infers missing strength and marks ingredient MISSING_STRENGTH', async () => {
    const store = createMockCompositionStore();

    const ingredients: AiIngredientItem[] = [
      {
        rawText: 'Amoxycillin',
        name: 'Amoxycillin',
        strengthText: null,
        amount: null,
        unit: null,
        isEquivalentExpression: false,
        sourceImageIndex: 0,
      },
    ];

    const resolved = await resolveExtractedComposition(ingredients, { store });

    expect(resolved.allStrengthsPresent).toBe(false);
    expect(resolved.missingStrengthCount).toBe(1);
    expect(resolved.requiresManualResolution).toBe(true);
    expect(resolved.matchedComposition).toBeNull();
    expect(resolved.ingredients[0]).toMatchObject({
      resolvedSaltId: '11111111-1111-4111-8111-111111111111',
      resolutionStatus: 'MISSING_STRENGTH',
      amount: null,
      unit: null,
    });
  });

  it('attaches explicit FOUND/NOT_FOUND/UNREADABLE/AMBIGUOUS/CONFLICT statuses and rejects inferred expiry dates', () => {
    const raw: GeminiRawExtractionResponse = {
      medicineName: {
        value: 'Primeclav-625 LB',
        supportingText: 'Primeclav-625 LB',
        sourceImageIndex: 0,
        certainty: 'CLEAR',
        ambiguityNote: null,
      },
      compositionText: {
        value: 'Amoxycillin 500 mg + Clavulanic Acid 125 mg + Lactic Acid Bacillus 60 million spores',
        supportingText: 'Each film coated tablet contains...',
        sourceImageIndex: 1,
        certainty: 'CLEAR',
        ambiguityNote: null,
      },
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
        supportingText: '500 mg / 125 mg / 60 million spores',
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
        supportingText: 'Tablets',
        sourceImageIndex: 0,
        certainty: 'CLEAR',
        ambiguityNote: null,
      },
      batchNumber: {
        value: 'TB260451F',
        supportingText: 'TB260451F',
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
        supportingText: '07/2026',
        sourceImageIndex: 2,
        certainty: 'CLEAR',
        ambiguityNote: null,
      },
      expiryDate: {
        value: {
          year: 2028,
          month: 7,
          day: null,
          precision: 'MONTH_YEAR',
          normalized: '2028-07',
          rawText: '07/2028',
        },
        supportingText: '0?/2028',
        sourceImageIndex: 2,
        certainty: 'CLEAR',
        ambiguityNote: 'Extrapolated using standard shelf life of 24 months from MFG date.',
      },
      mrp: {
        value: null,
        supportingText: null,
        sourceImageIndex: 2,
        certainty: 'UNREADABLE',
        ambiguityNote: 'Dot-matrix digits obscured by glare.',
      },
      manufacturer: {
        value: 'Polestar Power Industries',
        supportingText: 'Mfd. in India by : Polestar Power Industries',
        sourceImageIndex: 1,
        certainty: 'CLEAR',
        ambiguityNote: null,
      },
      marketer: {
        value: null,
        supportingText: null,
        sourceImageIndex: null,
        certainty: 'NOT_VISIBLE',
        ambiguityNote: null,
      },
      ingredients: [
        {
          rawText: 'Lactic Acid Bacillus 60 million spores',
          name: 'Lactic Acid Bacillus',
          strengthText: '60 million spores',
          amount: 60,
          unit: 'million spores',
          isEquivalentExpression: false,
          sourceImageIndex: 1,
        },
      ],
      ambiguities: [],
      conflicts: [],
    };

    const validated = validateAiExtractionDeterministically(raw, 3);

    expect(validated.extracted.medicineName.status).toBe('FOUND');
    expect(validated.extracted.mrp.status).toBe('UNREADABLE');
    expect(validated.extracted.marketer.status).toBe('NOT_FOUND');

    // Extrapolated expiry date must be rejected deterministically!
    expect(validated.extracted.expiryDate.value).toBeNull();
    expect(validated.extracted.expiryDate.status).toBe('UNREADABLE');
    expect(
      validated.validationErrors.some((e) => e.code === 'DATE_INFERENCE_REJECTED'),
    ).toBe(true);
  });
});
