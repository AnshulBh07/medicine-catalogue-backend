import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { app } from '../src/app.js';
import { signAccessToken } from '../src/modules/auth/jwt.js';
import {
  classifySourceAuthority,
  validateAndGroundMedicineResearch,
} from '../src/modules/medicine-research/medicine-research-validation.js';
import type { GeminiRawMedicineResearch } from '../src/modules/medicine-research/medicine-research.schemas.js';
import { MedicineResearchService } from '../src/modules/medicine-research/medicine-research.service.js';

function makeResearchField<T>(
  value: T | null,
  status: 'FOUND' | 'NOT_FOUND' | 'UNCERTAIN' | 'CONFLICT' | 'UNAVAILABLE' = 'FOUND',
  overrides: Partial<{
    sourceCategory:
      | 'MANUFACTURER_OFFICIAL'
      | 'REGULATORY'
      | 'MEDICAL_REFERENCE'
      | 'GENERAL_REFERENCE'
      | 'UNKNOWN';
    supportingSourceTitles: string[];
    supportingSourceUrls: string[];
    conflictNote: string | null;
    safetyNote: string | null;
  }> = {},
) {
  return {
    value,
    status,
    sourceCategory: overrides.sourceCategory ?? 'REGULATORY',
    supportingSourceTitles: overrides.supportingSourceTitles ?? ['dailymed.nlm.nih.gov'],
    supportingSourceUrls: overrides.supportingSourceUrls ?? [
      'https://dailymed.nlm.nih.gov/dailymed/',
    ],
    conflictNote: overrides.conflictNote ?? null,
    safetyNote: overrides.safetyNote ?? null,
  };
}

function buildValidRawResearch(): GeminiRawMedicineResearch {
  return {
    identityVerification: {
      matchedProductSummary:
        'Amoxicillin 500 mg + Clavulanic Acid 125 mg Film-Coated Oral Tablets (plus Lactic Acid Bacillus 60 million spores)',
      formulationMatchStatus: 'COMPOSITION_ONLY_MATCH',
      verificationNote:
        'Authoritative clinical labeling referenced for Amoxicillin/Clavulanate 500/125 mg oral tablets.',
    },
    fields: {
      shortDescription: makeResearchField(
        'Broad-spectrum beta-lactam/beta-lactamase inhibitor antibiotic tablet with probiotic.',
      ),
      uses: makeResearchField(
        'Bacterial respiratory tract, urinary tract, skin, and soft-tissue infections caused by susceptible organisms.',
      ),
      recommendedAgeGroup: makeResearchField('Adults and children over 12'),
      routeOfAdministration: makeResearchField('Oral'),
      dosageInformation: makeResearchField(
        'As directed by a physician; standard adult reference labeling for Amoxicillin 500 mg / Clavulanic Acid 125 mg tablets is one tablet every 8 or 12 hours depending on infection severity.',
      ),
      precautions: makeResearchField(
        'Use with caution in hepatic or severe renal impairment; monitor for Clostridioides difficile-associated diarrhea.',
      ),
      warnings: makeResearchField(
        'Serious hypersensitivity reactions including anaphylaxis may occur in penicillin-allergic patients.',
      ),
      contraindications: makeResearchField(
        'History of serious hypersensitivity to penicillins/beta-lactams or history of cholestatic jaundice associated with amoxicillin-clavulanate.',
      ),
      commonAdverseEffects: makeResearchField('Diarrhea, nausea, skin rash, candidiasis.'),
      dosAndDonts: makeResearchField(
        'Take at the start of a meal to reduce gastrointestinal intolerance; complete the prescribed course.',
      ),
      storageInstructions: makeResearchField(
        'Store in a cool, dry place below 25-30°C, protected from moisture.',
      ),
      prescriptionStatus: makeResearchField('RX_REQUIRED' as const),
    },
    sourceDisagreements: [],
    overallDisclaimer: 'Reference information for pharmacist review only.',
  };
}

describe('Feature B: Grounded Medicine Information Research', () => {
  it('classifies regulatory, official manufacturer, medical reference, and retail domains accurately', () => {
    expect(classifySourceAuthority('dailymed.nlm.nih.gov')).toBe('REGULATORY');
    expect(classifySourceAuthority('medicines.org.uk')).toBe('REGULATORY');
    expect(classifySourceAuthority('drugs.com')).toBe('MEDICAL_REFERENCE');
    expect(classifySourceAuthority('polestarpharma.com', 'Polestar Power Industries')).toBe(
      'MANUFACTURER_OFFICIAL',
    );
    expect(classifySourceAuthority('1mg.com')).toBe('RETAIL_OR_UNVERIFIED');
    expect(classifySourceAuthority('pharmeasy.in')).toBe('RETAIL_OR_UNVERIFIED');
  });

  it('retains authoritative grounded sources (including redirect URLs via title domain) and maps to MedicineForm fields', () => {
    const validated = validateAndGroundMedicineResearch(
      buildValidRawResearch(),
      {
        brandName: 'Primeclav-625 LB',
        manufacturerName: 'Polestar Power Industries',
        dosageForm: 'TABLET',
      },
      {
        webSearchQueries: ['Amoxicillin 500 mg Clavulanic Acid 125 mg DailyMed'],
        groundingChunks: [
          {
            web: {
              uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc123',
              title: 'dailymed.nlm.nih.gov',
            },
          },
          {
            web: {
              uri: 'https://www.drugs.com/dosage/amoxicillin-clavulanate.html',
              title: 'Amoxicillin and Clavulanate Dosage Guide - Drugs.com',
            },
          },
        ],
      },
    );

    expect(validated.groundedWithWebSearch).toBe(true);
    expect(validated.authoritativeSourceCount).toBe(2);
    expect(validated.fields.dosageInformation.status).toBe('FOUND');
    expect(validated.fields.dosageInformation.safetyNote).toContain(
      'Never use as a patient-specific prescription',
    );
    expect(validated.formProposals.shortDescription).toContain('antibiotic');
    expect(validated.formProposals.directions).toContain('Route: Oral');
    expect(validated.formProposals.warnings).toContain('Contraindications:');
    expect(validated.formProposals.prescriptionRequired).toBe(true);
  });

  it('withholds ALL claims when Google Search returns zero grounding chunks', () => {
    const validated = validateAndGroundMedicineResearch(
      buildValidRawResearch(),
      { brandName: 'Primeclav-625 LB' },
      { groundingChunks: [] },
    );

    expect(validated.groundedWithWebSearch).toBe(false);
    expect(validated.fields.dosageInformation.value).toBeNull();
    expect(validated.fields.dosageInformation.status).toBe('UNAVAILABLE');
    expect(validated.formProposals.uses).toBeNull();
    expect(validated.formProposals.warnings).toBeNull();
  });

  it('withholds high-risk clinical fields when ONLY retail/SEO sources are retrieved', () => {
    const raw = buildValidRawResearch();
    const validated = validateAndGroundMedicineResearch(
      raw,
      { brandName: 'Primeclav-625 LB' },
      {
        groundingChunks: [
          { web: { uri: 'https://www.1mg.com/drugs/primeclav-625-lb', title: '1mg.com' } },
          { web: { uri: 'https://pharmeasy.in/online-medicine-order/primeclav', title: 'pharmeasy.in' } },
        ],
      },
    );

    expect(validated.authoritativeSourceCount).toBe(0);
    expect(validated.unverifiedSourceCount).toBe(2);
    expect(validated.fields.dosageInformation.value).toBeNull();
    expect(validated.fields.dosageInformation.status).toBe('UNAVAILABLE');
    expect(validated.fields.contraindications.value).toBeNull();
    expect(validated.fields.warnings.value).toBeNull();
    expect(validated.fields.prescriptionStatus.value).toBeNull();
    // Non-dosing descriptive field marked UNCERTAIN rather than authoritative FOUND
    expect(validated.fields.shortDescription.status).toBe('UNCERTAIN');
  });

  it('withholds ALL fields on formulation mismatch and strips substitution recommendations', () => {
    const mismatched = buildValidRawResearch();
    mismatched.identityVerification.formulationMatchStatus = 'MISMATCH';
    const mismatchRes = validateAndGroundMedicineResearch(
      mismatched,
      { brandName: 'Primeclav-625 LB', dosageForm: 'TABLET' },
      {
        groundingChunks: [
          { web: { uri: 'https://dailymed.nlm.nih.gov/suspension', title: 'dailymed.nlm.nih.gov' } },
        ],
      },
    );
    expect(mismatchRes.formProposals.directions).toBeNull();
    expect(mismatchRes.formProposals.uses).toBeNull();

    const unsafe = buildValidRawResearch();
    unsafe.fields.dosAndDonts = makeResearchField(
      'You can substitute this medicine with Augmentin 625 Duo.',
    );
    const unsafeRes = validateAndGroundMedicineResearch(
      unsafe,
      { brandName: 'Primeclav-625 LB' },
      {
        groundingChunks: [
          { web: { uri: 'https://dailymed.nlm.nih.gov/doc', title: 'dailymed.nlm.nih.gov' } },
        ],
      },
    );
    expect(unsafeRes.fields.dosAndDonts.value).toBeNull();
    expect(unsafeRes.fields.dosAndDonts.status).toBe('UNAVAILABLE');
  });

  it('maps adult + pediatric >=40kg labeling to Adults and children over 12 (never Pediatric)', () => {
    const raw = buildValidRawResearch();
    raw.fields.recommendedAgeGroup = makeResearchField(
      'Adults and pediatric patients weighing 40 kg or more who can swallow tablets whole.',
    );
    const validated = validateAndGroundMedicineResearch(
      raw,
      { brandName: 'Primeclav-625 LB', dosageForm: 'TABLET' },
      {
        groundingChunks: [
          {
            web: {
              uri: 'https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=abc',
              title: 'FDA / DailyMed Prescribing Label: AMOXICILLIN AND CLAVULANATE POTASSIUM',
            },
          },
        ],
      },
    );
    expect(validated.formProposals.recommendedAgeGroup).toBe('Adults and children over 12');
  });

  it('uses free FDA/DailyMed retrieval by default, parses compact schema, enforces COMPOSITION_ONLY_MATCH for adjuncts, and skips Gemini when 0 sources found', async () => {
    const compactResponse = {
      matchedProductSummary: 'Amoxicillin 500 mg + Clavulanate Potassium 125 mg Tablets',
      formulationMatchStatus: 'EXACT_MATCH',
      verificationNote: 'Matched FDA prescribing label.',
      sourceCategory: 'REGULATORY',
      shortDescription: 'Beta-lactam antibiotic and beta-lactamase inhibitor tablet.',
      uses: 'Specified bacterial infections.',
      recommendedAgeGroup: 'Adults and pediatric patients weighing 40 kg or more.',
      routeOfAdministration: 'Oral',
      dosageInformation: 'As directed by physician; standard reference dosing every 8-12 hours.',
      precautions: 'Monitor hepatic function.',
      warnings: 'Serious hypersensitivity reactions.',
      contraindications: 'Penicillin hypersensitivity or prior amoxicillin-clavulanate jaundice.',
      commonAdverseEffects: 'Diarrhea, nausea, rash.',
      dosAndDonts: 'Take at the start of a meal.',
      storageInstructions: 'Store at 20-25°C in a tight container.',
      prescriptionStatus: 'RX_REQUIRED',
      supportingSourceUrls: [
        'https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=af4c2ea8',
      ],
      fieldFlags: [],
      sourceDisagreements: [],
      overallDisclaimer: 'Reference information for pharmacist review only.',
    };

    const generateContent = vi.fn().mockResolvedValue({
      text: JSON.stringify(compactResponse),
      model: 'gemini-3.5-flash-lite',
      durationMs: 180,
      attempts: 1,
    });

    const service = new MedicineResearchService({
      provider: {
        isEnabled: () => true,
        isConfigured: () => true,
        getModel: () => 'gemini-3.5-flash-lite',
        generateContent,
      },
      retriever: {
        retrieveAuthoritativeMonographs: async () => ({
          queriesExecuted: ['DailyMed SPL search: amoxicillin clavulanate'],
          documents: [
            {
              id: 'reg-1',
              title: 'FDA / DailyMed Prescribing Label: AMOXICILLIN AND CLAVULANATE POTASSIUM',
              url: 'https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=af4c2ea8',
              publisher: 'dailymed.nlm.nih.gov',
              publishedDate: '2025-11-01',
              matchedBrandNames: ['AUGMENTIN'],
              matchedGenericNames: ['AMOXICILLIN AND CLAVULANATE POTASSIUM'],
              matchedSubstances: ['AMOXICILLIN', 'CLAVULANATE POTASSIUM'],
              dosageForms: ['TABLET'],
              routes: ['ORAL'],
              productType: 'HUMAN PRESCRIPTION DRUG',
              sections: {
                indicationsAndUsage: 'Indicated for bacterial infections.',
                dosageAndAdministration: 'One 500/125 mg tablet every 12 hours or 8 hours.',
                warnings: 'Hypersensitivity reactions.',
                precautions: 'Hepatic monitoring.',
                contraindications: 'Penicillin allergy.',
                adverseReactions: 'Diarrhea, nausea.',
                storageAndHandling: 'Store at 20-25°C.',
                patientInformation: 'Take with meals.',
              },
            },
          ],
          uncoveredSalts: ['Lactic Acid Bacillus'],
          retrievalNotes: ['Covers core active composition only.'],
        }),
      },
    });

    const res = await service.researchMedicine({
      brandName: 'Primeclav-625 LB',
      dosageForm: 'TABLET',
      salts: [
        { name: 'Amoxicillin', amount: 500, unit: 'MG' },
        { name: 'Clavulanic Acid', amount: 125, unit: 'MG' },
        { name: 'Lactic Acid Bacillus', amount: 60, unit: 'million spores' },
      ],
    });

    expect(res.research.groundedWithWebSearch).toBe(true);
    expect(res.research.authoritativeSourceCount).toBe(1);
    expect(res.research.identityVerification.formulationMatchStatus).toBe(
      'COMPOSITION_ONLY_MATCH',
    );
    expect(res.research.formProposals.recommendedAgeGroup).toBe('Adults and children over 12');
    // Default free-tier mode does NOT send paid googleSearch tool and delegates transient retry policy to GeminiProviderService
    expect(generateContent.mock.calls[0]?.[0]?.tools).toBeUndefined();
    expect(generateContent.mock.calls[0]?.[0]?.maxAttempts).toBeUndefined();

    // Zero regulatory docs returned -> UNAVAILABLE without calling Gemini
    const emptyGen = vi.fn();
    const emptyService = new MedicineResearchService({
      provider: {
        isEnabled: () => true,
        isConfigured: () => true,
        getModel: () => 'gemini-3.5-flash-lite',
        generateContent: emptyGen,
      },
      retriever: {
        retrieveAuthoritativeMonographs: async () => ({
          queriesExecuted: ['OpenFDA brand name: UnknownBrandXYZ'],
          documents: [],
          uncoveredSalts: [],
          retrievalNotes: ['No monograph found.'],
        }),
      },
    });

    const unavailable = await emptyService.researchMedicine({ brandName: 'UnknownBrandXYZ' });
    expect(emptyGen).not.toHaveBeenCalled();
    expect(unavailable.attempts).toBe(0);
    expect(unavailable.research.groundedWithWebSearch).toBe(false);
    expect(unavailable.research.fields.dosageInformation.status).toBe('UNAVAILABLE');
  });

  it('supports optional googleSearch tool mode when explicitly enabled and rejects EMPLOYEE role with 403', async () => {
    const generateContent = vi.fn().mockResolvedValue({
      text: JSON.stringify(buildValidRawResearch()),
      model: 'gemini-3.5-flash-lite',
      durationMs: 250,
      attempts: 1,
      groundingMetadata: {
        groundingChunks: [
          { web: { uri: 'https://dailymed.nlm.nih.gov/amox', title: 'dailymed.nlm.nih.gov' } },
        ],
      },
    });

    const service = new MedicineResearchService({
      useGeminiGoogleSearch: true,
      provider: {
        isEnabled: () => true,
        isConfigured: () => true,
        getModel: () => 'gemini-3.5-flash-lite',
        generateContent,
      },
    });

    const response = await service.researchMedicine({
      brandName: 'Primeclav-625 LB',
      dosageForm: 'TABLET',
      salts: [{ name: 'Amoxicillin', amount: 500, unit: 'MG' }],
    });

    expect(response.research.groundedWithWebSearch).toBe(true);
    expect(generateContent).toHaveBeenCalledTimes(1);
    expect(generateContent.mock.calls[0]?.[0]?.tools).toEqual([{ googleSearch: {} }]);
    expect(generateContent.mock.calls[0]?.[0]?.maxAttempts).toBeUndefined();

    const employeeToken = await signAccessToken({
      userId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      role: 'EMPLOYEE',
    });
    const res = await request(app)
      .post('/api/v1/medicine-research/lookup')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ brandName: 'Primeclav-625 LB' });
    expect(res.status).toBe(403);
  });
});
