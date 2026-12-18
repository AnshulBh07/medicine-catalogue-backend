import { afterAll, describe, expect, it } from 'vitest';
import { prisma } from '../src/lib/prisma.js';
import {
  calculateTotalUnits,
  formatPackagingNotation,
  isStripBasedForm,
} from '../src/common/packaging.utils.js';
import { normalizeSaltKey, normalizeSaltName } from '../src/common/salt.utils.js';
import {
  createMedicineSchema,
  listMedicinesSchema,
  updateMedicineSchema,
} from '../src/modules/medicines/medicine.schemas.js';
import {
  createMedicine,
  getMedicine,
  listMedicines,
  updateMedicine,
} from '../src/modules/medicines/medicine.service.js';
import { createSalt } from '../src/modules/salts/salt.service.js';
import { resolveOrCreateCompositionFromSaltsBulk } from '../src/modules/compositions/composition-resolution.service.js';

const RUN_TAG = `pkg-salt-${Date.now()}`;
const createdMedicineIds: string[] = [];
const createdCompositionIds: string[] = [];
const createdSaltIds: string[] = [];
const createdManufacturerIds: string[] = [];

const baseMedicinePayload = {
  name: 'Test Medicine',
  form: 'TABLET' as const,
  packUnit: 'TABLET' as const,
  prescriptionRequired: false,
  manufacturerName: `Test Mfg ${RUN_TAG}`,
  salts: [{ name: `BaseSalt ${RUN_TAG}`, amount: 500, unit: 'MG' as const }],
};

describe('Packaging utilities and schema validation', () => {
  it('derives totalUnits and notation for 10x10, 10x15, and 1x10', () => {
    expect(calculateTotalUnits(10, 10)).toBe(100);
    expect(formatPackagingNotation(10, 10)).toBe('10 × 10');

    expect(calculateTotalUnits(10, 15)).toBe(150);
    expect(formatPackagingNotation(10, 15)).toBe('10 × 15');

    expect(calculateTotalUnits(1, 10)).toBe(10);
    expect(formatPackagingNotation(1, 10)).toBe('1 × 10');
  });

  it('rejects zero, negative, and non-integer values for stripsPerPack and unitsPerStrip', () => {
    expect(calculateTotalUnits(0, 10)).toBeNull();
    expect(calculateTotalUnits(10, 0)).toBeNull();
    expect(calculateTotalUnits(-2, 10)).toBeNull();
    expect(calculateTotalUnits(10, -5)).toBeNull();
    expect(calculateTotalUnits(1.5, 10)).toBeNull();
    expect(calculateTotalUnits(10, 2.5)).toBeNull();

    for (const invalid of [0, -1, 1.5, '0', '-3', '2.5', 'abc']) {
      expect(
        createMedicineSchema.safeParse({
          ...baseMedicinePayload,
          stripsPerPack: invalid,
          unitsPerStrip: 10,
        }).success,
      ).toBe(false);

      expect(
        createMedicineSchema.safeParse({
          ...baseMedicinePayload,
          stripsPerPack: 10,
          unitsPerStrip: invalid,
        }).success,
      ).toBe(false);

      expect(
        updateMedicineSchema.safeParse({
          stripsPerPack: invalid,
          unitsPerStrip: 10,
        }).success,
      ).toBe(false);
    }
  });

  it('rejects partial strip packaging (only stripsPerPack or only unitsPerStrip)', () => {
    expect(
      createMedicineSchema.safeParse({
        ...baseMedicinePayload,
        stripsPerPack: 10,
      }).success,
    ).toBe(false);

    expect(
      createMedicineSchema.safeParse({
        ...baseMedicinePayload,
        unitsPerStrip: 10,
      }).success,
    ).toBe(false);
  });

  it('rejects strip packaging on non-strip dosage forms and preserves existing packaging behavior', () => {
    expect(isStripBasedForm('TABLET')).toBe(true);
    expect(isStripBasedForm('CAPSULE')).toBe(true);
    expect(isStripBasedForm('SYRUP')).toBe(false);
    expect(isStripBasedForm('INJECTION')).toBe(false);
    expect(isStripBasedForm('CREAM')).toBe(false);
    expect(isStripBasedForm('OINTMENT')).toBe(false);

    for (const form of ['SYRUP', 'INJECTION', 'CREAM', 'OINTMENT'] as const) {
      expect(
        createMedicineSchema.safeParse({
          ...baseMedicinePayload,
          form,
          packUnit: form === 'SYRUP' ? 'ML' : form === 'INJECTION' ? 'VIAL' : 'TUBE',
          stripsPerPack: 1,
          unitsPerStrip: 10,
        }).success,
      ).toBe(false);

      expect(
        createMedicineSchema.safeParse({
          ...baseMedicinePayload,
          form,
          packQuantity: 100,
          packUnit: form === 'SYRUP' ? 'ML' : form === 'INJECTION' ? 'VIAL' : 'TUBE',
        }).success,
      ).toBe(true);
    }
  });

  it('rejects manually supplied totalUnits field (strict schema)', () => {
    const result = createMedicineSchema.safeParse({
      ...baseMedicinePayload,
      stripsPerPack: 10,
      unitsPerStrip: 10,
      totalUnits: 999,
    });
    expect(result.success).toBe(false);
  });

  it('accepts saltId UUID filter on listMedicinesSchema', () => {
    const validUuid = '11111111-1111-4111-8111-111111111111';
    expect(listMedicinesSchema.parse({ saltId: validUuid }).saltId).toBe(validUuid);
    expect(listMedicinesSchema.safeParse({ saltId: 'not-a-uuid' }).success).toBe(false);
  });
});

describe('Salt normalization utilities', () => {
  it('trims leading/trailing whitespace and collapses internal spaces without altering chemical names', () => {
    expect(normalizeSaltName('  Paracetamol  ')).toBe('Paracetamol');
    expect(normalizeSaltName('Clavulanic   Acid')).toBe('Clavulanic Acid');
    expect(normalizeSaltKey('  PARACETAMOL ')).toBe('paracetamol');
    expect(normalizeSaltKey('Amoxicillin Trihydrate')).not.toBe(normalizeSaltKey('Amoxicillin'));
  });
});

describe('Database integration: Packaging, Salt Normalization, and Concurrency', () => {
  afterAll(async () => {
    try {
      if (createdMedicineIds.length > 0) {
        await prisma.batch.deleteMany({ where: { medicineId: { in: createdMedicineIds } } });
        await prisma.medicine.deleteMany({ where: { id: { in: createdMedicineIds } } });
      }
      if (createdCompositionIds.length > 0) {
        await prisma.compositionCompositionSalt.deleteMany({
          where: { compositionId: { in: createdCompositionIds } },
        });
        await prisma.composition.deleteMany({ where: { id: { in: createdCompositionIds } } });
      }
      if (createdSaltIds.length > 0) {
        await prisma.compositionCompositionSalt.deleteMany({
          where: { compositionSalt: { saltId: { in: createdSaltIds } } },
        });
        await prisma.compositionSalt.deleteMany({
          where: { saltId: { in: createdSaltIds } },
        });
        await prisma.salt.deleteMany({ where: { id: { in: createdSaltIds } } });
      }
      if (createdManufacturerIds.length > 0) {
        await prisma.manufacturer.deleteMany({ where: { id: { in: createdManufacturerIds } } });
      }
    } finally {
      await prisma.$disconnect();
    }
  });

  it('persists 10x10=100, 10x15=150, 1x10=10, non-strip syrup, and legacy tablet records', async () => {
    const mfg = await prisma.manufacturer.create({
      data: { name: `PkgTest Mfg ${RUN_TAG}`, active: true },
    });
    createdManufacturerIds.push(mfg.id);

    const salt = await createSalt({ name: `PkgTestSalt ${RUN_TAG}` });
    createdSaltIds.push(salt.id);

    const med10x10 = await createMedicine({
      name: `Tab 10x10 ${RUN_TAG}`,
      form: 'TABLET',
      packUnit: 'TABLET',
      stripsPerPack: 10,
      unitsPerStrip: 10,
      prescriptionRequired: false,
      manufacturerId: mfg.id,
      salts: [{ saltId: salt.id, amount: 500, unit: 'MG' }],
    });
    createdMedicineIds.push(med10x10.id);
    createdCompositionIds.push(med10x10.composition.id);

    expect(med10x10.stripsPerPack).toBe(10);
    expect(med10x10.unitsPerStrip).toBe(10);
    expect(med10x10.totalUnits).toBe(100);
    expect(med10x10.packQuantity).toBe(100);

    const med10x15 = await createMedicine({
      name: `Cap 10x15 ${RUN_TAG}`,
      form: 'CAPSULE',
      packUnit: 'CAPSULE',
      stripsPerPack: 10,
      unitsPerStrip: 15,
      prescriptionRequired: false,
      manufacturerId: mfg.id,
      compositionId: med10x10.composition.id,
    });
    createdMedicineIds.push(med10x15.id);

    expect(med10x15.stripsPerPack).toBe(10);
    expect(med10x15.unitsPerStrip).toBe(15);
    expect(med10x15.totalUnits).toBe(150);
    expect(med10x15.packQuantity).toBe(150);

    const med1x10 = await createMedicine({
      name: `Tab 1x10 ${RUN_TAG}`,
      form: 'TABLET',
      packUnit: 'TABLET',
      stripsPerPack: 1,
      unitsPerStrip: 10,
      prescriptionRequired: false,
      manufacturerId: mfg.id,
      compositionId: med10x10.composition.id,
    });
    createdMedicineIds.push(med1x10.id);

    expect(med1x10.totalUnits).toBe(10);
    expect(med1x10.packQuantity).toBe(10);

    // Non-strip syrup retains existing packaging behavior
    const syrup = await createMedicine({
      name: `Syrup 100ml ${RUN_TAG}`,
      form: 'SYRUP',
      packQuantity: 100,
      packUnit: 'ML',
      prescriptionRequired: false,
      manufacturerId: mfg.id,
      compositionId: med10x10.composition.id,
    });
    createdMedicineIds.push(syrup.id);

    expect(syrup.stripsPerPack).toBeNull();
    expect(syrup.unitsPerStrip).toBeNull();
    expect(syrup.totalUnits).toBeNull();
    expect(syrup.packQuantity).toBe(100);
    expect(syrup.packUnit).toBe('ML');

    // Legacy tablet record without stripsPerPack/unitsPerStrip remains readable
    const legacyTablet = await createMedicine({
      name: `Legacy Tab ${RUN_TAG}`,
      form: 'TABLET',
      packQuantity: 12,
      packUnit: 'TABLET',
      prescriptionRequired: false,
      manufacturerId: mfg.id,
      compositionId: med10x10.composition.id,
    });
    createdMedicineIds.push(legacyTablet.id);

    const fetchedLegacy = await getMedicine(legacyTablet.id, false);
    expect(fetchedLegacy.stripsPerPack).toBeNull();
    expect(fetchedLegacy.unitsPerStrip).toBeNull();
    expect(fetchedLegacy.totalUnits).toBeNull();
    expect(fetchedLegacy.packQuantity).toBe(12);

    // Updating strip fields recalculates derived totalUnits and packQuantity
    const updated = await updateMedicine(med1x10.id, { stripsPerPack: 10, unitsPerStrip: 15 });
    expect(updated.stripsPerPack).toBe(10);
    expect(updated.unitsPerStrip).toBe(15);
    expect(updated.totalUnits).toBe(150);
    expect(updated.packQuantity).toBe(150);

    // Filtering medicines by saltId returns matching medicines
    const filtered = await listMedicines({ saltId: salt.id, includeInactive: false });
    const filteredIds = new Set(filtered.map((m) => m.id));
    expect(filteredIds.has(med10x10.id)).toBe(true);
    expect(filteredIds.has(syrup.id)).toBe(true);
  });

  it('normalizes capitalization and whitespace and prevents concurrent case-only duplicate salts', async () => {
    const baseName = `NormTestSalt_${RUN_TAG}`;

    // Concurrent direct salt creation with differing case and whitespace
    const directResults = await Promise.allSettled([
      createSalt({ name: baseName }),
      createSalt({ name: baseName.toUpperCase() }),
      createSalt({ name: baseName.toLowerCase() }),
      createSalt({ name: `  ${baseName}  ` }),
    ]);

    const fulfilled = directResults.filter((r) => r.status === 'fulfilled');
    const rejected = directResults.filter((r) => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(3);

    const createdSalt = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof createSalt>>>).value;
    createdSaltIds.push(createdSalt.id);

    // Verify DB contains strictly 1 matching salt
    const dbRows = await prisma.salt.findMany({
      where: { name: { equals: baseName, mode: 'insensitive' } },
    });
    expect(dbRows).toHaveLength(1);

    // Concurrent composition resolution with case/whitespace variants resolves to the exact same salt
    const compSaltBase = `CompConcSalt_${RUN_TAG}`;
    const [compA, compB, compC] = await Promise.all([
      prisma.$transaction((tx) =>
        resolveOrCreateCompositionFromSaltsBulk(tx, [
          { name: compSaltBase, amount: 250, unit: 'MG' },
        ]),
      ),
      prisma.$transaction((tx) =>
        resolveOrCreateCompositionFromSaltsBulk(tx, [
          { name: compSaltBase.toUpperCase(), amount: 250, unit: 'MG' },
        ]),
      ),
      prisma.$transaction((tx) =>
        resolveOrCreateCompositionFromSaltsBulk(tx, [
          { name: `  ${compSaltBase.toLowerCase()}  `, amount: 250, unit: 'MG' },
        ]),
      ),
    ]);

    createdCompositionIds.push(compA.id);
    expect(compB.id).toBe(compA.id);
    expect(compC.id).toBe(compA.id);

    const compSaltRows = await prisma.salt.findMany({
      where: { name: { equals: compSaltBase, mode: 'insensitive' } },
    });
    expect(compSaltRows).toHaveLength(1);
    createdSaltIds.push(compSaltRows[0]!.id);

    // Different genuine salt names remain distinct
    const distinctSalt = await createSalt({ name: `${baseName} Hydrochloride` });
    createdSaltIds.push(distinctSalt.id);
    expect(distinctSalt.id).not.toBe(createdSalt.id);
  });
});
