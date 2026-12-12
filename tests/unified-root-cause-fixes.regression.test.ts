import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildOpenFdaSearchUrl,
  isDocumentFormulationFamilyExact,
  mapOpenFdaRecordToDocument,
  mapSaltToSearchTerm,
  RegulatoryRetrievalService,
  stripSaltFormSuffixes,
  type FetchLike,
} from '../src/modules/medicine-research/regulatory-retrieval.service.js';
import {
  buildCanonicalResearchIdentity,
  normalizeStrengthForCacheKey,
} from '../src/modules/medicine-research/medicine-research-identity.js';
import { FileBackedMedicineResearchCacheStore } from '../src/modules/medicine-research/medicine-research-cache.service.js';
import { parseCompactGeminiResearchResilient } from '../src/modules/medicine-research/medicine-research.schemas.js';
import {
  mapAgeGroupToExistingOption,
  validateAndGroundMedicineResearch,
} from '../src/modules/medicine-research/medicine-research-validation.js';
import {
  MedicineResearchService,
  type MedicineResearchAiProvider,
} from '../src/modules/medicine-research/medicine-research.service.js';
import { validateInvoiceDeterministically } from '../src/modules/purchase-invoices/purchase-invoice-validation.js';
import type { GeminiRawInvoiceResponse } from '../src/modules/purchase-invoices/purchase-invoice.schemas.js';
import { selectActiveCommercialBatch } from '../src/modules/medicines/medicine.service.js';

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeRawField<T>(value: T | null) {
  return {
    value,
    status: (value !== null ? 'FOUND' : 'NOT_FOUND') as 'FOUND' | 'NOT_FOUND',
    evidenceText: value !== null ? String(value) : null,
    sourceImageIndex: value !== null ? 0 : null,
    uncertaintyReason: null,
  };
}

function makeMinimalInvoice(lineOverrides: Record<string, unknown> = {}): GeminiRawInvoiceResponse {
  return {
    documentClassification: {
      documentType: 'PURCHASE_INVOICE',
      confidence: 'HIGH',
      reason: 'GST invoice',
      detectedIndicators: ['Tax Invoice'],
    },
    invoiceHeader: {
      supplierName: makeRawField('SANYOG ENTERPRISES'),
      supplierAddress: makeRawField('Delhi'),
      supplierGstin: makeRawField('07AAECS8168D1ZW'),
      supplierPhone: makeRawField(null),
      supplierDrugLicense: makeRawField(null),
      invoiceNumber: makeRawField('INV-100'),
      invoiceDate: makeRawField({
        year: 2026,
        month: 12,
        day: 8,
        precision: 'FULL_DATE',
        normalized: '2026-12-08',
        rawText: '08/12/2026',
      }),
      purchaseOrderNumber: makeRawField(null),
      taxableAmount: makeRawField(null),
      cgstAmount: makeRawField(null),
      sgstAmount: makeRawField(null),
      igstAmount: makeRawField(null),
      totalGstAmount: makeRawField(null),
      totalDiscountAmount: makeRawField(null),
      otherCharges: makeRawField(null),
      invoiceTotal: makeRawField(null),
    },
    lineItems: [
      {
        lineIndex: 0,
        productDescription: makeRawField('TEST MED 500'),
        brandName: makeRawField('TEST MED'),
        manufacturer: makeRawField(null),
        packSizeText: makeRawField('1*10'),
        hsnCode: makeRawField('30049099'),
        batchNumber: makeRawField('B100'),
        expiryDate: makeRawField({
          year: 2028,
          month: 6,
          day: null,
          precision: 'MONTH_YEAR',
          normalized: '2028-06',
          rawText: '06/28',
        }),
        quantity: makeRawField(10),
        freeQuantity: makeRawField(null),
        schemeText: makeRawField(null),
        mrp: makeRawField(200),
        purchaseRate: makeRawField(null),
        ptr: makeRawField(null),
        rateAfterDiscount: makeRawField(null),
        discountPercent: makeRawField(null),
        discountAmount: makeRawField(null),
        sgstPercent: makeRawField(null),
        cgstPercent: makeRawField(null),
        igstPercent: makeRawField(null),
        gstPercent: makeRawField(null),
        gstAmount: makeRawField(null),
        netLineAmount: makeRawField(null),
        ...lineOverrides,
      },
    ],
    warnings: [],
  };
}

describe('Unified Root-Cause Fixes — Server Regression Suite', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  describe('Phase 1: OpenFDA URL encoding, diagnostics, dosage-form evidence & salt normalization', () => {
    it('encodes multi-salt and route-filtered OpenFDA queries with valid space-delimited AND (never %2BAND%2B)', async () => {
      const capturedUrls: string[] = [];
      const mockFetch: FetchLike = async (input) => {
        const url = String(input);
        capturedUrls.push(url);
        if (url.includes('api.fda.gov/drug/label.json')) {
          return makeJsonResponse({
            results: [
              {
                id: 'fda-1',
                set_id: 'set-amox-clav',
                openfda: {
                  brand_name: ['AUGMENTIN'],
                  substance_name: ['AMOXICILLIN', 'CLAVULANATE POTASSIUM'],
                  route: ['ORAL'],
                },
                dosage_forms_and_strengths: ['Tablets: 500 mg/125 mg film-coated tablets'],
                indications_and_usage: ['Indicated for bacterial infections.'],
                dosage_and_administration: ['One 500 mg/125 mg tablet every 8 hours.'],
              },
            ],
          });
        }
        return makeJsonResponse({ data: [] });
      };

      const retriever = new RegulatoryRetrievalService(mockFetch);
      const result = await retriever.retrieveAuthoritativeMonographs({
        brandName: 'Primeclav-625 LB',
        dosageForm: 'TABLET',
        salts: [
          { name: 'Amoxycillin Trihydrate', amount: 500, unit: 'MG' },
          { name: 'Potassium Clavulanate Diluted', amount: 125, unit: 'MG' },
        ],
      });

      const openFdaUrls = capturedUrls.filter((u) => u.includes('api.fda.gov/drug/label.json'));
      expect(openFdaUrls.length).toBeGreaterThan(0);
      for (const u of openFdaUrls) {
        expect(u).not.toContain('%2BAND%2B');
        const parsed = new URL(u);
        const search = parsed.searchParams.get('search') ?? '';
        if (search.includes('AND')) {
          expect(search).toMatch(/\sAND\s/);
          expect(search).not.toContain('+AND+');
        }
      }

      expect(result.documents.length).toBe(1);
      // RES-003: openfda.dosage_form was absent, yet dosage_forms_and_strengths established TABLET
      expect(result.documents[0]!.dosageForms).toContain('TABLET');
      expect(result.partialCombinationCoverage).toBe(false);
    });

    it('retrieves Gexce-O (Cefpodoxime + Ofloxacin) and GEKOX-AX individual monographs via valid Step 5 OpenFDA URLs', async () => {
      const capturedUrls: string[] = [];
      const mockFetch: FetchLike = async (input) => {
        const url = String(input);
        capturedUrls.push(url);
        if (url.includes('api.fda.gov/drug/label.json')) {
          const search = new URL(url).searchParams.get('search') ?? '';
          // Combined query fails (not a US FDC), individual salt queries succeed
          if (search.includes('cefpodoxime') && search.includes('ofloxacin')) {
            return makeJsonResponse({ error: { code: 'NOT_FOUND' } }, 404);
          }
          if (search.includes('cefpodoxime')) {
            return makeJsonResponse({
              results: [
                {
                  id: 'cef-1',
                  set_id: 'set-cef',
                  openfda: {
                    brand_name: ['VANTIN'],
                    substance_name: ['CEFPODOXIME PROXETIL'],
                    route: ['ORAL'],
                  },
                  dosage_forms_and_strengths: ['Film-coated tablets 200 mg'],
                  indications_and_usage: ['Cephalosporin antibiotic for respiratory and urinary infections.'],
                },
              ],
            });
          }
          if (search.includes('ofloxacin')) {
            return makeJsonResponse({
              results: [
                {
                  id: 'oflox-1',
                  set_id: 'set-oflox',
                  openfda: {
                    brand_name: ['FLOXIN'],
                    substance_name: ['OFLOXACIN'],
                    route: ['ORAL'],
                  },
                  dosage_forms_and_strengths: ['Tablets 200 mg'],
                  indications_and_usage: ['Fluoroquinolone antibacterial agent.'],
                },
              ],
            });
          }
          if (search.includes('terbutaline') && !search.includes('ambroxol')) {
            return makeJsonResponse({
              results: [
                {
                  id: 'terb-1',
                  set_id: 'set-terb',
                  openfda: {
                    substance_name: ['TERBUTALINE SULFATE'],
                    route: ['ORAL'],
                  },
                  indications_and_usage: ['Bronchodilator for bronchospasm.'],
                },
              ],
            });
          }
          return makeJsonResponse({ error: { code: 'NOT_FOUND' } }, 404);
        }
        return makeJsonResponse({ data: [] });
      };

      const retriever = new RegulatoryRetrievalService(mockFetch);
      const gexce = await retriever.retrieveAuthoritativeMonographs({
        brandName: 'Gexce-O',
        dosageForm: 'TABLET',
        salts: [
          { name: 'Cefpodoxime Proxetil', amount: 200, unit: 'MG' },
          { name: 'Ofloxacin', amount: 200, unit: 'MG' },
        ],
      });

      expect(gexce.documents).toHaveLength(2);
      expect(gexce.partialCombinationCoverage).toBe(true);
      expect(capturedUrls.every((u) => !u.includes('%2BAND%2B'))).toBe(true);

      const gekox = await retriever.retrieveAuthoritativeMonographs({
        brandName: 'GEKOX-AX',
        dosageForm: 'SYRUP',
        salts: [
          { name: 'Ambroxol Hydrochloride', amount: 15, unit: 'MG', perAmount: 5, perUnit: 'ML' },
          { name: 'Terbutaline Sulphate', amount: 1.25, unit: 'MG', perAmount: 5, perUnit: 'ML' },
        ],
      });

      expect(gekox.documents.length).toBeGreaterThanOrEqual(1);
      expect(gekox.partialCombinationCoverage).toBe(true);
      expect(capturedUrls.every((u) => !u.includes('%2BAND%2B'))).toBe(true);
    });

    it('records structured retrieval diagnostics on HTTP 500 / 429 / timeout and preserves partial provider success', async () => {
      const warnSpy = vi.fn();
      const mockFetch: FetchLike = async (input) => {
        const url = String(input);
        if (url.includes('api.fda.gov/drug/label.json') && url.includes('substance_name')) {
          return makeJsonResponse({ error: 'Rate limited' }, 429);
        }
        if (url.includes('dailymed.nlm.nih.gov')) {
          return makeJsonResponse({
            data: [{ setid: 'dm-set-1', title: 'Amoxicillin Tablets' }],
          });
        }
        if (url.includes('set_id')) {
          return makeJsonResponse({
            results: [
              {
                id: 'dm-1',
                set_id: 'dm-set-1',
                openfda: {
                  brand_name: ['AMOXIL'],
                  substance_name: ['AMOXICILLIN'],
                  route: ['ORAL'],
                },
                dosage_forms_and_strengths: ['Capsules and Tablets'],
                indications_and_usage: ['Beta-lactam antibiotic.'],
              },
            ],
          });
        }
        return makeJsonResponse({}, 500);
      };

      const retriever = new RegulatoryRetrievalService(mockFetch, {
        logger: { info: vi.fn(), warn: warnSpy, error: vi.fn(), debug: vi.fn() },
      });
      const res = await retriever.retrieveAuthoritativeMonographs({
        dosageForm: 'TABLET',
        salts: [{ name: 'Amoxicillin', amount: 500, unit: 'MG' }],
      });

      expect(res.documents).toHaveLength(1);
      expect(res.providerErrors).toBeGreaterThan(0);
      expect(res.diagnostics?.some((d) => d.category === 'RATE_LIMITED' && d.statusCode === 429)).toBe(true);
      expect(warnSpy).toHaveBeenCalled();
    });

    it('normalizes salt-form suffixes safely without mutating unrelated active names', () => {
      expect(stripSaltFormSuffixes('Amoxicillin Trihydrate')).toBe('amoxicillin');
      expect(stripSaltFormSuffixes('Cefpodoxime Proxetil')).toBe('cefpodoxime');
      expect(stripSaltFormSuffixes('Ambroxol Hydrochloride')).toBe('ambroxol');
      expect(stripSaltFormSuffixes('Diclofenac Sodium')).toBe('diclofenac');
      expect(mapSaltToSearchTerm('Potassium Clavulanate Diluted IP')).toBe('clavulanate');
      expect(mapSaltToSearchTerm('Amoxycillin Trihydrate')).toBe('amoxicillin');
      expect(buildOpenFdaSearchUrl('openfda.substance_name:"a" AND openfda.route:"ORAL"')).not.toContain('%2BAND%2B');
    });

    it('extracts dosage-form evidence from dosage_forms_and_strengths when openfda.dosage_form is missing', () => {
      const doc = mapOpenFdaRecordToDocument(
        {
          id: 'lbl-1',
          set_id: 'set-1',
          openfda: {
            brand_name: ['AUGMENTIN'],
            substance_name: ['AMOXICILLIN'],
            route: ['ORAL'],
            // openfda.dosage_form intentionally omitted (common in OpenFDA drug/label.json)
          },
          dosage_forms_and_strengths: ['Tablets: 500 mg/125 mg'],
          indications_and_usage: ['Bacterial infections.'],
          dosage_and_administration: ['Adults: 1 tablet every 8 hours.'],
        },
        0,
      );

      expect(doc).not.toBeNull();
      expect(doc!.dosageForms).toContain('TABLET');
      expect(isDocumentFormulationFamilyExact(doc!, 'TABLET')).toBe(true);
      expect(isDocumentFormulationFamilyExact(doc!, 'SYRUP')).toBe(false);
    });
  });

  describe('Phase 2: Resilient Gemini research validation & zero-source messaging', () => {
    it('normalizes empty optional strings to null and maps/nulls overlong recommendedAgeGroup safely', () => {
      const parsed = parseCompactGeminiResearchResilient({
        matchedProductSummary: 'Amoxicillin 500 mg Tablet',
        formulationMatchStatus: 'EXACT_MATCH',
        verificationNote: '',
        sourceCategory: 'REGULATORY',
        shortDescription: 'Oral penicillin antibiotic.',
        uses: 'Bacterial infections.',
        recommendedAgeGroup:
          'Adults and pediatric patients aged 12 years and older weighing at least 40 kg according to official prescribing guidelines',
        routeOfAdministration: 'Oral',
        dosageInformation: '500 mg every 8 hours.',
        precautions: '',
        warnings: 'Hypersensitivity reactions possible.',
        contraindications: null,
        commonAdverseEffects: '',
        dosAndDonts: null,
        storageInstructions: 'Store below 25°C.',
        prescriptionStatus: 'RX_REQUIRED',
        supportingSourceUrls: ['https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=1'],
        fieldFlags: [],
        sourceDisagreements: [],
        overallDisclaimer: 'Reference only.',
      });

      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.precautions).toBeNull();
        expect(parsed.data.commonAdverseEffects).toBeNull();
        expect(mapAgeGroupToExistingOption(parsed.data.recommendedAgeGroup)).toBe(
          'Adults and children over 12',
        );
      }
      // Unmappable age group returns null (never invents an option or returns raw unmapped string)
      expect(mapAgeGroupToExistingOption('Special renal cohort only')).toBeNull();
    });

    it('isolates a single malformed optional field without discarding valid grounded clinical fields', () => {
      const parsed = parseCompactGeminiResearchResilient({
        matchedProductSummary: 'Amoxicillin',
        formulationMatchStatus: 'COMPOSITION_ONLY_MATCH',
        verificationNote: null,
        sourceCategory: 'REGULATORY',
        shortDescription: 'Penicillin antibiotic.',
        uses: 'Bacterial infections.',
        recommendedAgeGroup: 12345, // malformed non-string
        routeOfAdministration: 'Oral',
        dosageInformation: null,
        precautions: null,
        warnings: 'Allergy warning.',
        contraindications: null,
        commonAdverseEffects: null,
        dosAndDonts: null,
        storageInstructions: null,
        prescriptionStatus: 'RX_REQUIRED',
        supportingSourceUrls: [],
        fieldFlags: [],
        sourceDisagreements: [],
        overallDisclaimer: 'Reference only.',
      });

      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.sanitizedFields).toContain('recommendedAgeGroup');
        expect(parsed.data.recommendedAgeGroup).toBeNull();
        expect(parsed.data.uses).toBe('Bacterial infections.');
        expect(parsed.data.warnings).toBe('Allergy warning.');
      }
    });

    it('never mentions Google Search in zero-source warnings and distinguishes retrieval error vs no coverage', () => {
      const noCoverage = validateAndGroundMedicineResearch(
        {
          identityVerification: {
            matchedProductSummary: null,
            formulationMatchStatus: 'UNCERTAIN',
            verificationNote: 'No docs',
          },
          fields: Object.fromEntries(
            [
              'shortDescription',
              'uses',
              'recommendedAgeGroup',
              'routeOfAdministration',
              'dosageInformation',
              'precautions',
              'warnings',
              'contraindications',
              'commonAdverseEffects',
              'dosAndDonts',
              'storageInstructions',
              'prescriptionStatus',
            ].map((k) => [
              k,
              {
                value: null,
                status: 'UNAVAILABLE',
                sourceCategory: 'UNKNOWN',
                supportingSourceTitles: [],
                supportingSourceUrls: [],
                conflictNote: null,
                safetyNote: null,
              },
            ]),
          ) as unknown as Parameters<typeof validateAndGroundMedicineResearch>[0]['fields'],
          sourceDisagreements: [],
          overallDisclaimer: 'Reference only.',
        },
        { brandName: 'IndianFDC' },
        undefined,
        new Date().toISOString(),
        {
          searchedProviders: ['FDA OpenFDA', 'NIH DailyMed', 'NIH PubChem'],
          retrievalHadProviderErrors: false,
        },
      );

      expect(noCoverage.safetyWarnings.join(' ')).not.toMatch(/Google Search/i);
      expect(noCoverage.safetyWarnings.join(' ')).toMatch(/FDA OpenFDA, NIH DailyMed, NIH PubChem/);
    });
  });

  describe('Phase 6: Canonical research cache identity across Create/Edit & equivalent units', () => {
    it('generates identical cacheKey for saltId:null (Create) vs saltId:UUID (Edit), 1 G vs 1000 MG, and reordered salts', async () => {
      const createId = await buildCanonicalResearchIdentity(
        {
          brandName: 'Brand Alpha',
          dosageForm: 'TABLET',
          salts: [
            { name: 'Amoxycillin', amount: 1, unit: 'G' },
            { name: 'Clavulanic Acid', amount: 125, unit: 'MG' },
          ],
        },
        { skipCatalogueLookup: true },
      );

      const editId = await buildCanonicalResearchIdentity(
        {
          brandName: 'Brand Beta',
          dosageForm: 'TABLET',
          salts: [
            { saltId: '22222222-2222-4222-8222-222222222222', name: 'Clavulanic Acid', amount: 125, unit: 'MG' },
            { saltId: '11111111-1111-4111-8111-111111111111', name: 'Amoxicillin', amount: 1000, unit: 'MG' },
          ],
        },
        { skipCatalogueLookup: true },
      );

      expect(createId.cacheKey).toBe(editId.cacheKey);
      expect(createId.cacheKey.startsWith('v3:')).toBe(true);
      expect(normalizeStrengthForCacheKey(1, 'G')).toEqual(normalizeStrengthForCacheKey(1000, 'MG'));
      expect(normalizeStrengthForCacheKey(0.5, 'MG')).toEqual(normalizeStrengthForCacheKey(500, 'MCG'));

      // Tablet vs Syrup and different concentration basis must produce distinct cache keys
      const syrup5ml = await buildCanonicalResearchIdentity(
        {
          dosageForm: 'SYRUP',
          concentrationBasis: 'Each 5 ml contains',
          salts: [{ name: 'Amoxicillin', amount: 250, unit: 'MG', perAmount: 5, perUnit: 'ML' }],
        },
        { skipCatalogueLookup: true },
      );
      const syrup1ml = await buildCanonicalResearchIdentity(
        {
          dosageForm: 'SYRUP',
          concentrationBasis: 'Each 1 ml contains',
          salts: [{ name: 'Amoxicillin', amount: 250, unit: 'MG', perAmount: 1, perUnit: 'ML' }],
        },
        { skipCatalogueLookup: true },
      );
      expect(syrup5ml.cacheKey).not.toBe(createId.cacheKey);
      expect(syrup5ml.cacheKey).not.toBe(syrup1ml.cacheKey);
    });

    it('marks cache entry PARTIAL (not COMPLETE) when dosageInformation is missing and persists across restart', async () => {
      const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'medicina-cache-v3-'));
      tempDirs.push(cacheDir);

      const provider: MedicineResearchAiProvider = {
        isEnabled: () => true,
        isConfigured: () => true,
        getModel: () => 'gemini-3.5-flash-lite',
        generateContent: vi.fn(async () => ({
          text: JSON.stringify({
            matchedProductSummary: 'Amoxicillin',
            formulationMatchStatus: 'COMPOSITION_ONLY_MATCH',
            verificationNote: null,
            sourceCategory: 'REGULATORY',
            shortDescription: 'Beta-lactam antibiotic.',
            uses: 'Bacterial infections.',
            recommendedAgeGroup: 'Adults',
            routeOfAdministration: 'Oral',
            dosageInformation: null,
            precautions: 'Use with caution in renal impairment.',
            warnings: 'Allergy warning.',
            contraindications: null,
            commonAdverseEffects: null,
            dosAndDonts: null,
            storageInstructions: 'Store below 25°C.',
            prescriptionStatus: 'RX_REQUIRED',
            supportingSourceUrls: ['https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=1'],
            fieldFlags: [],
            sourceDisagreements: [],
            overallDisclaimer: 'Reference only.',
          }),
          model: 'gemini-3.5-flash-lite',
          attempts: 1,
          durationMs: 10,
        })),
      };

      const retriever = {
        retrieveAuthoritativeMonographs: vi.fn(async () => ({
          queriesExecuted: ['test'],
          documents: [
            {
              id: 'reg-1',
              title: 'DailyMed Label',
              url: 'https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=1',
              publisher: 'dailymed.nlm.nih.gov',
              publishedDate: null,
              matchedBrandNames: [],
              matchedGenericNames: ['AMOXICILLIN'],
              matchedSubstances: ['AMOXICILLIN'],
              dosageForms: ['TABLET'],
              routes: ['ORAL'],
              productType: 'HUMAN PRESCRIPTION DRUG',
              sections: {
                indicationsAndUsage: 'Bacterial infections.',
                dosageAndAdministration: null,
                warnings: 'Allergy warning.',
                precautions: null,
                contraindications: null,
                adverseReactions: null,
                storageAndHandling: null,
                patientInformation: null,
              },
            },
          ],
          uncoveredSalts: [],
          retrievalNotes: [],
          matchScope: 'INGREDIENT_LEVEL' as const,
          partialCombinationCoverage: false,
        })),
      };

      const cacheFilePath = path.join(cacheDir, 'medicine-research-cache.json');
      const svc1 = new MedicineResearchService({
        provider,
        retriever,
        cacheStore: new FileBackedMedicineResearchCacheStore({ filePath: cacheFilePath }),
        skipCatalogueLookup: true,
      });

      const first = await svc1.researchMedicine({
        dosageForm: 'TABLET',
        salts: [{ name: 'Amoxicillin', amount: 1, unit: 'G' }],
      });
      expect(first.cache.hit).toBe(false);
      expect(first.cache.status).toBe('PARTIAL');

      // Simulated backend restart + Edit mode with saltId & 1000 MG
      const svc2 = new MedicineResearchService({
        provider,
        retriever,
        cacheStore: new FileBackedMedicineResearchCacheStore({ filePath: cacheFilePath }),
        skipCatalogueLookup: true,
      });
      const second = await svc2.researchMedicine({
        dosageForm: 'TABLET',
        salts: [{ saltId: '11111111-1111-4111-8111-111111111111', name: 'Amoxicillin', amount: 1000, unit: 'MG' }],
      });
      expect(second.cache.hit).toBe(true);
      expect(second.attempts).toBe(0);
      expect(provider.generateContent).toHaveBeenCalledTimes(1);
    });
  });

  describe('Phase 4: Invoice commercial recovery (COM-006) & Multi-batch consistency (COM-004)', () => {
    it('recovers purchaseRate from PTR, derives discount% from line discountAmount and GST% from standard slab gstAmount', () => {
      const validated = validateInvoiceDeterministically(
        makeMinimalInvoice({
          quantity: makeRawField(10),
          ptr: makeRawField(100),
          discountAmount: makeRawField(50), // 5% of 1000
          gstAmount: makeRawField(114), // 12% of 950 taxable base
          netLineAmount: makeRawField(1064),
        }),
        1,
      );

      const calc = validated.lineItems[0]!.calculated;
      expect(calc.effectivePurchaseRate).toBe(100);
      expect(calc.effectivePurchaseRateSource).toBe('PRINTED_PTR');
      expect(calc.effectiveDiscountPercent).toBe(5);
      expect(calc.effectiveDiscountSource).toBe('CALCULATED_FROM_LINE_DISCOUNT_AMOUNT');
      expect(calc.effectiveGstPercent).toBe(12);
      expect(calc.effectiveGstSource).toBe('CALCULATED_FROM_GST_AMOUNT');
    });

    it('uses rateAfterDiscount only when no separate discount is printed, and leaves ambiguous GST/discount unset', () => {
      const unambiguous = validateInvoiceDeterministically(
        makeMinimalInvoice({
          rateAfterDiscount: makeRawField(85),
          igstPercent: makeRawField(5),
        }),
        1,
      );
      expect(unambiguous.lineItems[0]!.calculated.effectivePurchaseRate).toBe(85);
      expect(unambiguous.lineItems[0]!.calculated.effectivePurchaseRateSource).toBe(
        'PRINTED_RATE_AFTER_DISCOUNT',
      );
      expect(unambiguous.lineItems[0]!.calculated.effectiveGstPercent).toBe(5);

      const ambiguous = validateInvoiceDeterministically(
        makeMinimalInvoice({
          rateAfterDiscount: makeRawField(85),
          discountPercent: makeRawField(10),
          gstAmount: makeRawField(99), // non-standard slab percentage
        }),
        1,
      );
      expect(ambiguous.lineItems[0]!.calculated.effectivePurchaseRate).toBeNull();
      expect(ambiguous.lineItems[0]!.calculated.effectiveGstPercent).toBeNull();
    });

    it('selects Batch A (older createdAt, newer commercialDetails.updatedAt) over Batch B (newer createdAt, no commercialDetails)', () => {
      const batchA = {
        id: 'batch-a',
        medicineId: 'med-1',
        batchNumber: 'BATCH-A',
        manufacturingDate: null,
        expiryDate: new Date('2028-01-31'),
        createdAt: new Date('2026-01-01T00:00:00Z'),
        updatedAt: new Date('2026-01-01T00:00:00Z'),
        commercialDetails: {
          id: 'cd-a',
          batchId: 'batch-a',
          purchaseRate: 80,
          mrp: 100,
          discountPercent: 5,
          gstPercent: 12,
          scheme: { description: '10+1', buy: 10, free: 1 },
          privateNotes: null,
          updatedBy: 'u1',
          createdAt: new Date('2026-01-01T00:00:00Z'),
          updatedAt: new Date('2026-06-01T00:00:00Z'),
          updatedByUser: { id: 'u1', name: 'Admin' },
        },
      };
      const batchB = {
        id: 'batch-b',
        medicineId: 'med-1',
        batchNumber: 'BATCH-B',
        manufacturingDate: null,
        expiryDate: new Date('2028-12-31'),
        createdAt: new Date('2026-05-01T00:00:00Z'),
        updatedAt: new Date('2026-05-01T00:00:00Z'),
        commercialDetails: null,
      };

      const selected = selectActiveCommercialBatch([batchB, batchA] as unknown as Parameters<
        typeof selectActiveCommercialBatch
      >[0]);
      expect(selected?.id).toBe('batch-a');
      expect(selected?.commercialDetails?.mrp).toBe(100);
    });
  });
});
