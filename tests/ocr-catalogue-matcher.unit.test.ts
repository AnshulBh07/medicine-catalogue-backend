import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { app } from '../src/app.js';
import { signAccessToken } from '../src/modules/auth/jwt.js';
import {
  matchCatalogueFromExtraction,
  type CatalogueMatchStore,
  type CatalogueMedicineRecord,
  type CatalogueSaltRecord,
} from '../src/modules/ocr/ocr-matcher.service.js';

function makeMedicine(
  overrides: Partial<CatalogueMedicineRecord> & {
    id: string;
    name: string;
    salts: Array<{
      id: string;
      name: string;
      amount: number;
      unit: 'MG' | 'MCG' | 'G' | 'ML' | 'IU' | 'PERCENT' | 'OTHER';
      active?: boolean;
    }>;
    displayText?: string;
    manufacturerName?: string;
  },
): CatalogueMedicineRecord {
  const {
    id,
    name,
    salts,
    displayText,
    manufacturerName = 'Micro Labs Limited',
    ...rest
  } = overrides;

  return {
    id,
    name,
    form: rest.form ?? 'TABLET',
    packQuantity: rest.packQuantity ?? 15,
    packUnit: rest.packUnit ?? 'TABLET',
    prescriptionRequired: rest.prescriptionRequired ?? false,
    active: rest.active ?? true,
    manufacturer: rest.manufacturer ?? {
      id: `mfg-${id}`,
      name: manufacturerName,
      active: true,
    },
    composition: rest.composition ?? {
      id: `comp-${id}`,
      displayText:
        displayText ?? salts.map((s) => `${s.name} ${s.amount} ${s.unit}`).join(' + '),
      active: true,
      compositionSaltLinks: salts.map((s, idx) => ({
        compositionSalt: {
          id: `cs-${id}-${idx}`,
          amount: s.amount,
          unit: s.unit,
          salt: {
            id: s.id,
            name: s.name,
            active: s.active ?? true,
          },
        },
      })),
    },
  };
}

function createMockStore(
  medicines: CatalogueMedicineRecord[],
  salts: CatalogueSaltRecord[] = [],
): CatalogueMatchStore {
  return {
    salt: {
      findMany: vi.fn().mockResolvedValue(salts),
    },
    medicine: {
      findMany: vi.fn().mockResolvedValue(medicines),
    },
  };
}

describe('Phase 3: Medicine Catalogue Matching & Salt Resolution Engine', () => {
  const dolo650 = makeMedicine({
    id: 'med-dolo-650',
    name: 'Dolo-650 Tablets',
    form: 'TABLET',
    packQuantity: 15,
    packUnit: 'TABLET',
    manufacturerName: 'Micro Labs Limited',
    salts: [{ id: 'salt-para', name: 'Paracetamol', amount: 650, unit: 'MG' }],
  });

  const dolo500 = makeMedicine({
    id: 'med-dolo-500',
    name: 'Dolo-500 Tablets',
    form: 'TABLET',
    packQuantity: 15,
    packUnit: 'TABLET',
    manufacturerName: 'Micro Labs Limited',
    salts: [{ id: 'salt-para', name: 'Paracetamol', amount: 500, unit: 'MG' }],
  });

  const augmentin625 = makeMedicine({
    id: 'med-aug-625',
    name: 'Augmentin 625 Duo',
    form: 'TABLET',
    packQuantity: 10,
    packUnit: 'TABLET',
    manufacturerName: 'GlaxoSmithKline Pharmaceuticals Ltd',
    salts: [
      { id: 'salt-amox', name: 'Amoxicillin', amount: 500, unit: 'MG' },
      { id: 'salt-clav', name: 'Clavulanic Acid', amount: 125, unit: 'MG' },
    ],
  });

  const amox500Single = makeMedicine({
    id: 'med-amox-500',
    name: 'Mox 500 Capsule',
    form: 'CAPSULE',
    packQuantity: 15,
    packUnit: 'CAPSULE',
    manufacturerName: 'Sun Pharmaceutical Industries Ltd',
    salts: [{ id: 'salt-amox', name: 'Amoxicillin', amount: 500, unit: 'MG' }],
  });

  it('matches exact medicine name, composition, strength, dosage form, manufacturer, and pack size as EXACT_MATCH', async () => {
    const store = createMockStore([dolo650, dolo500]);

    const result = await matchCatalogueFromExtraction(
      {
        medicineName: 'Dolo-650 Tablets',
        compositionText: 'Paracetamol IP 650 mg',
        strength: {
          displayText: '650 mg',
          components: [{ amount: 650, unit: 'MG', formatted: '650 mg' }],
        },
        dosageForm: 'TABLET',
        packSize: { quantity: 15, unit: 'TABLET' },
        manufacturer: { name: 'Micro Labs Limited', role: 'MANUFACTURER' },
      },
      store,
    );

    expect(result.outcome).toBe('EXACT_MATCH');
    expect(result.candidates[0].medicineId).toBe('med-dolo-650');
    expect(result.candidates[0].classification).toBe('EXACT_MATCH');
    expect(result.candidates[0].evidence.medicineName.status).toBe('EXACT');
    expect(result.candidates[0].evidence.composition.status).toBe('EXACT');
    expect(result.candidates[0].evidence.strength.status).toBe('EXACT');
    expect(result.candidates[0].evidence.dosageForm.status).toBe('EXACT');
    expect(result.candidates[0].evidence.manufacturer.status).toBe('EXACT');
    expect(result.candidates[0].evidence.packSize.status).toBe('EXACT');
    expect(result.candidates[0].criticalMismatches).toEqual([]);

    // Similar-named Dolo-500 must be flagged INCOMPATIBLE with LASA warning
    const dolo500Candidate = result.candidates.find((c) => c.medicineId === 'med-dolo-500');
    expect(dolo500Candidate?.classification).toBe('INCOMPATIBLE');
    expect(dolo500Candidate?.lasaWarnings.length).toBeGreaterThan(0);

    // Ensure no private commercial details are leaked
    expect(result.candidates[0]).not.toHaveProperty('commercialDetails');
    expect(result.candidates[0]).not.toHaveProperty('purchaseRate');
  });

  it('handles case, punctuation variations, and minor OCR spelling typos conservatively', async () => {
    const store = createMockStore([dolo650]);

    // Exact normalized name with known strength but missing composition -> STRONG_CANDIDATE (never EXACT_MATCH)
    const punctResult = await matchCatalogueFromExtraction(
      {
        medicineName: 'dolo 650',
        dosageForm: 'TABLET',
        strength: { components: [{ amount: 650, unit: 'MG' }] },
      },
      store,
    );
    expect(punctResult.outcome).toBe('STRONG_CANDIDATE');
    expect(punctResult.candidates[0].evidence.medicineName.status).toBe('EXACT');
    expect(punctResult.candidates[0].evidence.composition.status).toBe('MISSING');

    // Minor OCR typo in brand + single-char OCR drop in salt ("Paracetmol") -> STRONG_CANDIDATE (requires pharmacist review)
    const typoResult = await matchCatalogueFromExtraction(
      {
        medicineName: 'D0lo 650 Tablt',
        compositionText: 'Paracetmol 650 mg',
        dosageForm: 'TABLET',
        strength: { components: [{ amount: 650, unit: 'MG' }] },
      },
      store,
    );
    expect(typoResult.candidates[0].medicineId).toBe('med-dolo-650');
    expect(typoResult.outcome).toBe('STRONG_CANDIDATE');
    expect(typoResult.candidates[0].evidence.composition.status).toBe('EXACT');
    expect(typoResult.candidates[0].evidence.composition.matchedSalts[0]?.matchType).toBe('FUZZY');
  });

  it('enforces conservative Phase 3.1 classification rules across all 7 clinical evidence scenarios', async () => {
    // 1. Exact name with missing composition and missing strength -> POSSIBLE_MATCH (never EXACT_MATCH)
    const nameOnly = await matchCatalogueFromExtraction(
      { medicineName: 'Dolo-650 Tablets' },
      createMockStore([dolo650]),
    );
    expect(nameOnly.outcome).toBe('POSSIBLE_MATCH');
    expect(nameOnly.candidates[0].classification).toBe('POSSIBLE_MATCH');
    expect(nameOnly.candidates[0].evidence.medicineName.status).toBe('EXACT');
    expect(nameOnly.candidates[0].evidence.composition.status).toBe('MISSING');
    expect(nameOnly.candidates[0].evidence.strength.status).toBe('MISSING');
    expect(nameOnly.ambiguityReasons.some((r) => /human verification required/i.test(r))).toBe(true);

    // 2. Exact name with missing composition but known strength -> STRONG_CANDIDATE (not EXACT_MATCH)
    const missingComp = await matchCatalogueFromExtraction(
      {
        medicineName: 'Dolo-650 Tablets',
        strength: { components: [{ amount: 650, unit: 'MG' }] },
      },
      createMockStore([dolo650]),
    );
    expect(missingComp.outcome).toBe('STRONG_CANDIDATE');
    expect(missingComp.candidates[0].classification).toBe('STRONG_CANDIDATE');
    expect(missingComp.candidates[0].evidence.composition.status).toBe('MISSING');
    expect(missingComp.candidates[0].evidence.strength.status).toBe('EXACT');

    // 3. Exact name with known composition (no strength) -> STRONG_CANDIDATE (not EXACT_MATCH)
    const missingStrength = await matchCatalogueFromExtraction(
      {
        medicineName: 'Dolo-650 Tablets',
        compositionText: 'Paracetamol',
      },
      createMockStore([dolo650]),
    );
    expect(missingStrength.outcome).toBe('STRONG_CANDIDATE');
    expect(missingStrength.candidates[0].classification).toBe('STRONG_CANDIDATE');
    expect(missingStrength.candidates[0].evidence.composition.status).toBe('EXACT');
    expect(missingStrength.candidates[0].evidence.strength.status).toBe('MISSING');

    // 4. Exact name with confirmed composition and strength -> EXACT_MATCH
    const confirmed = await matchCatalogueFromExtraction(
      {
        medicineName: 'Dolo-650 Tablets',
        compositionText: 'Paracetamol 650 mg',
        strength: { components: [{ amount: 650, unit: 'MG' }] },
        dosageForm: 'TABLET',
      },
      createMockStore([dolo650]),
    );
    expect(confirmed.outcome).toBe('EXACT_MATCH');
    expect(confirmed.candidates[0].classification).toBe('EXACT_MATCH');

    // 5. Exact name with conflicting strength -> INCOMPATIBLE
    const conflictingStrength = await matchCatalogueFromExtraction(
      {
        medicineName: 'Dolo-650 Tablets',
        compositionText: 'Paracetamol 500 mg',
        strength: { components: [{ amount: 500, unit: 'MG' }] },
      },
      createMockStore([dolo650]),
    );
    expect(conflictingStrength.outcome).toBe('INCOMPATIBLE');
    expect(conflictingStrength.candidates[0].classification).toBe('INCOMPATIBLE');
    expect(conflictingStrength.candidates[0].criticalMismatches.map((m) => m.code)).toContain(
      'STRENGTH_MISMATCH',
    );

    // 6. Similar name with different composition (including non-listed LASA pair Dexamethasone vs Betamethasone) -> INCOMPATIBLE
    const betaMed = makeMedicine({
      id: 'med-beta-05',
      name: 'Betnesol 0.5 Tablet',
      form: 'TABLET',
      salts: [{ id: 'salt-beta', name: 'Betamethasone', amount: 0.5, unit: 'MG' }],
    });
    const diffComp = await matchCatalogueFromExtraction(
      {
        medicineName: 'Betnesol 0.5 Tablet',
        compositionText: 'Dexamethasone 0.5 mg',
        strength: { components: [{ amount: 0.5, unit: 'MG' }] },
        dosageForm: 'TABLET',
      },
      createMockStore([betaMed]),
    );
    expect(diffComp.outcome).toBe('INCOMPATIBLE');
    expect(diffComp.candidates[0].evidence.composition.status).toBe('MISMATCH');
    expect(diffComp.candidates[0].lasaWarnings.length).toBeGreaterThan(0);

    // 7. Multiple catalogue records with the same/similar name -> AMBIGUOUS
    const dolo650AltPack = makeMedicine({
      id: 'med-dolo-650-b',
      name: 'Dolo-650 Tablets',
      form: 'TABLET',
      packQuantity: 10,
      packUnit: 'TABLET',
      manufacturerName: 'Micro Labs Limited',
      salts: [{ id: 'salt-para', name: 'Paracetamol', amount: 650, unit: 'MG' }],
    });
    const duplicateNames = await matchCatalogueFromExtraction(
      { medicineName: 'Dolo-650 Tablets' },
      createMockStore([dolo650, dolo650AltPack]),
    );
    expect(duplicateNames.outcome).toBe('AMBIGUOUS');
    expect(duplicateNames.candidates).toHaveLength(2);
    expect(duplicateNames.ambiguityReasons.length).toBeGreaterThan(0);
  });

  it('returns NO_MATCH when no relevant catalogue medicines exist', async () => {
    const store = createMockStore([]);

    const result = await matchCatalogueFromExtraction(
      { medicineName: 'UnknownBrand 999' },
      store,
    );

    expect(result.outcome).toBe('NO_MATCH');
    expect(result.candidates).toEqual([]);
  });

  it('resolves multi-ingredient composition regardless of ingredient ordering and spelling synonyms', async () => {
    const store = createMockStore([augmentin625, amox500Single]);

    const result = await matchCatalogueFromExtraction(
      {
        medicineName: 'Augmentin 625 Duo',
        // Reversed order + "Amoxycillin" spelling synonym + "Potassium Clavulanate"
        compositionText: 'Potassium Clavulanate 125 mg + Amoxycillin Trihydrate IP 500 mg',
        strength: {
          components: [
            { amount: 125, unit: 'MG' },
            { amount: 500, unit: 'MG' },
          ],
        },
        dosageForm: 'TABLET',
      },
      store,
    );

    expect(result.outcome).toBe('EXACT_MATCH');
    expect(result.candidates[0].medicineId).toBe('med-aug-625');
    expect(result.candidates[0].evidence.composition.status).toBe('EXACT');
    expect(result.candidates[0].evidence.composition.matchedSalts).toHaveLength(2);
    expect(result.candidates[0].evidence.strength.status).toBe('EXACT');

    // Single-ingredient Amoxicillin 500 must be flagged as COMBINATION_MISMATCH
    const singleCandidate = result.candidates.find((c) => c.medicineId === 'med-amox-500');
    if (singleCandidate) {
      expect(singleCandidate.classification).toBe('INCOMPATIBLE');
      expect(singleCandidate.criticalMismatches.map((m) => m.code)).toContain(
        'COMBINATION_MISMATCH',
      );
    }

    // Swapped per-salt strengths (Amoxicillin 125 mg + Clavulanic Acid 500 mg) must be flagged INCOMPATIBLE
    const swappedResult = await matchCatalogueFromExtraction(
      {
        medicineName: 'Augmentin 625 Duo',
        compositionText: 'Amoxicillin 125 mg + Clavulanic Acid 500 mg',
        strength: {
          components: [
            { amount: 125, unit: 'MG' },
            { amount: 500, unit: 'MG' },
          ],
        },
        dosageForm: 'TABLET',
      },
      createMockStore([augmentin625]),
    );
    expect(swappedResult.outcome).toBe('INCOMPATIBLE');
    expect(swappedResult.candidates[0].evidence.strength.status).toBe('MISMATCH');
    expect(swappedResult.candidates[0].criticalMismatches.map((m) => m.code)).toContain(
      'STRENGTH_MISMATCH',
    );
  });

  it('blocks LASA salt pairs (Cefuroxime vs Cefotaxime) from fuzzy-matching and marks INCOMPATIBLE', async () => {
    const cefotaxime = makeMedicine({
      id: 'med-cefotaxime',
      name: 'Cefotaxime 500 Injection',
      form: 'INJECTION',
      packQuantity: 1,
      packUnit: 'VIAL',
      salts: [{ id: 'salt-cefo', name: 'Cefotaxime', amount: 500, unit: 'MG' }],
    });

    const store = createMockStore([cefotaxime]);

    const result = await matchCatalogueFromExtraction(
      {
        medicineName: 'Cefuroxime 500 Injection',
        compositionText: 'Cefuroxime 500 mg',
        strength: { components: [{ amount: 500, unit: 'MG' }] },
        dosageForm: 'INJECTION',
      },
      store,
    );

    expect(result.outcome).toBe('INCOMPATIBLE');
    expect(result.candidates[0].classification).toBe('INCOMPATIBLE');
    expect(result.candidates[0].evidence.composition.status).toBe('MISMATCH');
    expect(result.candidates[0].lasaWarnings.length).toBeGreaterThan(0);
  });

  it('marks unresolved composition cleanly without fabricating salt matches', async () => {
    const store = createMockStore([dolo650]);

    const result = await matchCatalogueFromExtraction(
      {
        medicineName: 'Dolo-650 Tablets',
        compositionText: '??? 12345',
      },
      store,
    );

    expect(result.candidates[0].evidence.composition.status).toBe('UNRESOLVED');
    expect(result.candidates[0].evidence.strength.status).toBe('MISSING');
  });

  it('preserves clinically critical strength, unit, dosage form, ratio, and release-profile distinctions', async () => {
    // 1. 5 mg vs 50 mg -> INCOMPATIBLE
    const amlo5 = makeMedicine({
      id: 'med-amlo-5',
      name: 'Amlong 5 Tablet',
      form: 'TABLET',
      salts: [{ id: 'salt-amlo', name: 'Amlodipine', amount: 5, unit: 'MG' }],
    });
    const res5vs50 = await matchCatalogueFromExtraction(
      {
        medicineName: 'Amlong 50 Tablet',
        compositionText: 'Amlodipine 50 mg',
        strength: { components: [{ amount: 50, unit: 'MG' }] },
        dosageForm: 'TABLET',
      },
      createMockStore([amlo5]),
    );
    expect(res5vs50.outcome).toBe('INCOMPATIBLE');
    expect(res5vs50.candidates[0].criticalMismatches.map((m) => m.code)).toContain(
      'STRENGTH_MISMATCH',
    );

    // 2. 500 mcg vs 500 mg -> INCOMPATIBLE (never conflate mcg with mg)
    const methyl500Mcg = makeMedicine({
      id: 'med-methyl-500mcg',
      name: 'Mecobal 500 Tablet',
      form: 'TABLET',
      salts: [{ id: 'salt-methyl', name: 'Methylcobalamin', amount: 500, unit: 'MCG' }],
    });
    const resMcgVsMg = await matchCatalogueFromExtraction(
      {
        medicineName: 'Mecobal 500 Tablet',
        compositionText: 'Methylcobalamin 500 mg',
        strength: { components: [{ amount: 500, unit: 'MG' }] },
        dosageForm: 'TABLET',
      },
      createMockStore([methyl500Mcg]),
    );
    expect(resMcgVsMg.outcome).toBe('INCOMPATIBLE');
    expect(resMcgVsMg.candidates[0].criticalMismatches.map((m) => m.code)).toContain(
      'UNIT_MISMATCH',
    );

    // 3. Exact lossless SI conversion: 1 g === 1000 mg -> UNIT_CONVERTED_MATCH
    const ceftriaxone1000Mg = makeMedicine({
      id: 'med-monocef-1g',
      name: 'Monocef 1 g Injection',
      form: 'INJECTION',
      packQuantity: 1,
      packUnit: 'VIAL',
      salts: [{ id: 'salt-cef', name: 'Ceftriaxone', amount: 1000, unit: 'MG' }],
    });
    const resUnitConv = await matchCatalogueFromExtraction(
      {
        medicineName: 'Monocef 1 g Injection',
        compositionText: 'Ceftriaxone 1 g',
        strength: { components: [{ amount: 1, unit: 'G' }] },
        dosageForm: 'INJECTION',
      },
      createMockStore([ceftriaxone1000Mg]),
    );
    expect(resUnitConv.outcome).toBe('EXACT_MATCH');
    expect(resUnitConv.candidates[0].evidence.strength.status).toBe(
      'UNIT_CONVERTED_MATCH',
    );

    // 4. Tablet vs Capsule -> INCOMPATIBLE
    const resFormMismatch = await matchCatalogueFromExtraction(
      {
        medicineName: 'Dolo-650',
        dosageForm: 'CAPSULE',
        strength: { components: [{ amount: 650, unit: 'MG' }] },
      },
      createMockStore([dolo650]),
    );
    expect(resFormMismatch.outcome).toBe('INCOMPATIBLE');
    expect(resFormMismatch.candidates[0].criticalMismatches.map((m) => m.code)).toContain(
      'DOSAGE_FORM_MISMATCH',
    );

    // 5. Concentration ratio mismatch: 5 mg/5 ml vs 10 mg/5 ml -> INCOMPATIBLE
    const syrup5 = makeMedicine({
      id: 'med-cet-syrup',
      name: 'Cetirizine Syrup',
      form: 'SYRUP',
      packQuantity: 60,
      packUnit: 'ML',
      displayText: 'Cetirizine 5 mg/5 ml',
      salts: [{ id: 'salt-cet', name: 'Cetirizine', amount: 5, unit: 'MG' }],
    });
    const resRatioMismatch = await matchCatalogueFromExtraction(
      {
        medicineName: 'Cetirizine Syrup',
        dosageForm: 'SYRUP',
        strength: {
          displayText: '10 mg/5 ml',
          components: [{ amount: 10, unit: 'MG', perAmount: 5, perUnit: 'ML' }],
        },
      },
      createMockStore([syrup5]),
    );
    expect(resRatioMismatch.outcome).toBe('INCOMPATIBLE');

    // 6. Immediate-release vs SR -> RELEASE_PROFILE_MISMATCH (INCOMPATIBLE)
    const pantopSr = makeMedicine({
      id: 'med-pantop-sr',
      name: 'Pantop 40 SR',
      form: 'TABLET',
      salts: [{ id: 'salt-panto', name: 'Pantoprazole', amount: 40, unit: 'MG' }],
    });
    const resReleaseMismatch = await matchCatalogueFromExtraction(
      {
        medicineName: 'Pantop 40',
        compositionText: 'Pantoprazole 40 mg',
        strength: { components: [{ amount: 40, unit: 'MG' }] },
        dosageForm: 'TABLET',
      },
      createMockStore([pantopSr]),
    );
    expect(resReleaseMismatch.outcome).toBe('INCOMPATIBLE');
    expect(resReleaseMismatch.candidates[0].criticalMismatches.map((m) => m.code)).toContain(
      'RELEASE_PROFILE_MISMATCH',
    );
  });

  it('distinguishes manufacturer vs marketer, tolerates missing manufacturer/pack size, and flags different pack size as non-critical', async () => {
    const store = createMockStore([dolo650]);

    // Missing manufacturer & missing pack size must NOT reject an exact match
    const missingMeta = await matchCatalogueFromExtraction(
      {
        medicineName: 'Dolo-650 Tablets',
        compositionText: 'Paracetamol 650 mg',
        strength: { components: [{ amount: 650, unit: 'MG' }] },
        dosageForm: 'TABLET',
      },
      store,
    );
    expect(missingMeta.outcome).toBe('EXACT_MATCH');
    expect(missingMeta.candidates[0].evidence.manufacturer.status).toBe('MISSING');
    expect(missingMeta.candidates[0].evidence.packSize.status).toBe('MISSING');

    // Marketer-only & different pack size
    const marketerDiffPack = await matchCatalogueFromExtraction(
      {
        medicineName: 'Dolo-650 Tablets',
        compositionText: 'Paracetamol 650 mg',
        strength: { components: [{ amount: 650, unit: 'MG' }] },
        dosageForm: 'TABLET',
        manufacturer: { name: 'Micro Labs Limited', role: 'MARKETER' },
        packSize: { quantity: 10, unit: 'TABLET' },
      },
      store,
    );
    expect(marketerDiffPack.outcome).toBe('EXACT_MATCH');
    expect(marketerDiffPack.candidates[0].evidence.manufacturer.status).toBe('MARKETER_ONLY');
    expect(marketerDiffPack.candidates[0].evidence.packSize.status).toBe('MISMATCH');
  });

  it('flags AMBIGUOUS when multiple compatible candidates tie closely', async () => {
    const brandA = makeMedicine({
      id: 'med-para-a',
      name: 'Paracip 500 Tablet',
      form: 'TABLET',
      manufacturerName: 'Cipla Ltd',
      salts: [{ id: 'salt-para', name: 'Paracetamol', amount: 500, unit: 'MG' }],
    });
    const brandB = makeMedicine({
      id: 'med-para-b',
      name: 'Paracin 500 Tablet',
      form: 'TABLET',
      manufacturerName: 'Alkem Labs',
      salts: [{ id: 'salt-para', name: 'Paracetamol', amount: 500, unit: 'MG' }],
    });

    const result = await matchCatalogueFromExtraction(
      {
        compositionText: 'Paracetamol 500 mg',
        strength: { components: [{ amount: 500, unit: 'MG' }] },
        dosageForm: 'TABLET',
      },
      createMockStore([brandA, brandB]),
    );

    expect(result.outcome).toBe('AMBIGUOUS');
    expect(result.candidates).toHaveLength(2);
    expect(result.ambiguityReasons.length).toBeGreaterThan(0);
  });

  it('excludes inactive / soft-deleted medicines, compositions, and manufacturers', async () => {
    const inactiveMed = makeMedicine({
      id: 'med-inactive',
      name: 'Dolo-650 Tablets',
      active: false,
      salts: [{ id: 'salt-para', name: 'Paracetamol', amount: 650, unit: 'MG' }],
    });
    const inactiveMfgMed = makeMedicine({
      id: 'med-inactive-mfg',
      name: 'Dolo-650 Tablets',
      manufacturer: { id: 'mfg-x', name: 'Micro Labs', active: false },
      salts: [{ id: 'salt-para', name: 'Paracetamol', amount: 650, unit: 'MG' }],
    });

    const result = await matchCatalogueFromExtraction(
      { medicineName: 'Dolo-650 Tablets' },
      createMockStore([inactiveMed, inactiveMfgMed]),
    );

    expect(result.outcome).toBe('NO_MATCH');
    expect(result.candidates).toEqual([]);
  });

  it('enforces biological/probiotic composition safety (3-ingredient -LB vs 2-ingredient plain antibiotic) and multi-line dotted-leader Eq. to parsing', async () => {
    const primeclav625Lb = makeMedicine({
      id: 'med-primeclav-625-lb',
      name: 'Primeclav-625 LB',
      form: 'TABLET',
      packQuantity: 10,
      packUnit: 'TABLET',
      manufacturerName: 'Polestar Power Industries',
      displayText: 'Amoxicillin 500 mg + Clavulanic Acid 125 mg + Lactic Acid Bacillus 60 million spores',
      salts: [
        { id: 'salt-amox', name: 'Amoxicillin', amount: 500, unit: 'MG' },
        { id: 'salt-clav', name: 'Clavulanic Acid', amount: 125, unit: 'MG' },
        { id: 'salt-lab', name: 'Lactic Acid Bacillus', amount: 60, unit: 'OTHER' },
      ],
    });

    // 1. 3-ingredient -LB OCR extraction (with dotted leaders + multi-line Eq. to) against 2-ingredient Augmentin 625 ONLY:
    // MUST be INCOMPATIBLE (COMBINATION_MISMATCH), NEVER EXACT_MATCH!
    const threeVsTwo = await matchCatalogueFromExtraction(
      {
        medicineName: 'Augmentin 625 Duo',
        compositionText:
          'Amoxycillin Trihydrate ........ I.P.; Eq. to Amoxycillin ........ 500 mg.; Potassium Clavulanate Diluted .... I.P.; Eq. to Clavulanic Acid .... 125 mg.; Lactic Acid Bacillus 60 million spores',
        strength: {
          displayText: '500 mg + 125 mg + 60 million spores',
          components: [
            { amount: 500, unit: 'MG', formatted: '500 mg' },
            { amount: 125, unit: 'MG', formatted: '125 mg' },
            { amount: 60, unit: 'OTHER', formatted: '60 million spores' },
          ],
        },
        dosageForm: 'TABLET',
      },
      createMockStore([augmentin625]),
    );
    expect(threeVsTwo.outcome).toBe('INCOMPATIBLE');
    expect(threeVsTwo.candidates[0].classification).toBe('INCOMPATIBLE');
    expect(threeVsTwo.candidates[0].evidence.composition.combinationMismatch).toBe(true);
    expect(threeVsTwo.candidates[0].criticalMismatches.map((m) => m.code)).toContain(
      'COMBINATION_MISMATCH',
    );

    // 2. 3-ingredient -LB OCR extraction against both Primeclav-625 LB and 2-ingredient Augmentin 625:
    // Primeclav-625 LB -> EXACT_MATCH; Augmentin 625 -> INCOMPATIBLE!
    const threeVsBoth = await matchCatalogueFromExtraction(
      {
        medicineName: 'Primeclav-625® LB',
        compositionText:
          'Amoxycillin Trihydrate ........ I.P.\nEq. to Amoxycillin ........ 500 mg.\nPotassium Clavulanate Diluted .... I.P.\nEq. to Clavulanic Acid .... 125 mg.\nLactic Acid Bacillus 60 million spores',
        dosageForm: 'TABLET',
      },
      createMockStore([primeclav625Lb, augmentin625]),
    );
    expect(threeVsBoth.outcome).toBe('EXACT_MATCH');
    expect(threeVsBoth.candidates[0].medicineId).toBe('med-primeclav-625-lb');
    expect(threeVsBoth.candidates[0].evidence.composition.status).toBe('EXACT');
    expect(threeVsBoth.candidates[0].evidence.composition.matchedSalts).toHaveLength(3);
    expect(threeVsBoth.candidates[0].evidence.strength.status).toBe('EXACT');

    const augInList = threeVsBoth.candidates.find((c) => c.medicineId === 'med-aug-625');
    if (augInList) {
      expect(augInList.classification).toBe('INCOMPATIBLE');
    }

    // 3. Biological scale mismatch (60 billion spores vs 60 million spores) -> INCOMPATIBLE (UNIT_MISMATCH)
    const bioScaleMismatch = await matchCatalogueFromExtraction(
      {
        medicineName: 'Primeclav-625 LB',
        compositionText:
          'Amoxicillin 500 mg + Clavulanic Acid 125 mg + Lactic Acid Bacillus 60 billion spores',
        dosageForm: 'TABLET',
      },
      createMockStore([primeclav625Lb]),
    );
    expect(bioScaleMismatch.outcome).toBe('INCOMPATIBLE');
    expect(bioScaleMismatch.candidates[0].criticalMismatches.map((m) => m.code)).toContain(
      'UNIT_MISMATCH',
    );
  });

  it('enforces bounded, deterministically ordered query caps (<= 1 salt + <= 2 medicine findMany calls, zero N+1)', async () => {
    const store = createMockStore(
      [dolo650, dolo500],
      [{ id: 'salt-para', name: 'Paracetamol', active: true }],
    );

    await matchCatalogueFromExtraction(
      {
        medicineName: 'Dolo-650 Tablets',
        compositionText: 'Paracetamol 650 mg',
        strength: { components: [{ amount: 650, unit: 'MG' }] },
        dosageForm: 'TABLET',
      },
      store,
    );

    expect(store.salt.findMany).toHaveBeenCalledTimes(1);
    const medCalls = (store.medicine.findMany as ReturnType<typeof vi.fn>).mock.calls;
    expect(medCalls.length).toBeGreaterThanOrEqual(1);
    expect(medCalls.length).toBeLessThanOrEqual(2);

    const saltArgs = (store.salt.findMany as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
      take?: number;
      orderBy?: unknown;
    };
    const medArgs = medCalls[0]?.[0] as {
      take?: number;
      orderBy?: unknown;
    };
    expect(saltArgs.take).toBeLessThanOrEqual(50);
    expect(saltArgs.orderBy).toEqual([{ name: 'asc' }, { id: 'asc' }]);
    expect(medArgs.take).toBeLessThanOrEqual(30);
    expect(medArgs.orderBy).toEqual([{ name: 'asc' }, { id: 'asc' }]);
  });

  describe('POST /api/v1/ocr/match-catalogue HTTP Auth & Validation', () => {
    it('rejects unauthenticated requests with 401', async () => {
      const res = await request(app)
        .post('/api/v1/ocr/match-catalogue')
        .send({ medicineName: 'Dolo 650' });

      expect(res.status).toBe(401);
    });

    it('rejects malformed payloads, image uploads, empty criteria, excessive maxCandidates, and oversized payloads', async () => {
      const token = await signAccessToken({
        userId: '00000000-0000-4000-8000-000000000001',
        role: 'EMPLOYEE',
      });

      // Empty payload (no searchable signal)
      const emptyRes = await request(app)
        .post('/api/v1/ocr/match-catalogue')
        .set('Authorization', `Bearer ${token}`)
        .send({});
      expect(emptyRes.status).toBe(400);

      // Excessively large maxCandidates (> 20)
      const largeRes = await request(app)
        .post('/api/v1/ocr/match-catalogue')
        .set('Authorization', `Bearer ${token}`)
        .send({ medicineName: 'Dolo 650', maxCandidates: 100 });
      expect(largeRes.status).toBe(400);

      // Unexpected image/base64 field rejected by .strict()
      const imageRes = await request(app)
        .post('/api/v1/ocr/match-catalogue')
        .set('Authorization', `Bearer ${token}`)
        .send({ medicineName: 'Dolo 650', base64: 'iVBORw0KGgo=' });
      expect(imageRes.status).toBe(400);

      // Oversized payload (> 32 KB) rejected with 413 PAYLOAD_TOO_LARGE
      const oversizedRes = await request(app)
        .post('/api/v1/ocr/match-catalogue')
        .set('Authorization', `Bearer ${token}`)
        .send({ medicineName: 'Dolo 650', compositionText: 'A'.repeat(35000) });
      expect(oversizedRes.status).toBe(413);
    });
  });
});
