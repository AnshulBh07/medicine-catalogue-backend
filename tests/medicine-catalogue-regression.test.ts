import { Prisma } from '@prisma/client/index';
import argon2 from 'argon2';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app.js';
import {
  isMissingStripPackagingColumnError,
  LEGACY_MEDICINE_SCALAR_SELECT,
} from '../src/common/packaging.utils.js';
import { prisma } from '../src/lib/prisma.js';
import { signAccessToken } from '../src/modules/auth/jwt.js';
import {
  createMedicine,
  deactivateMedicine,
  getMedicine,
  listMedicines,
  updateMedicine,
  type MedicineStore,
} from '../src/modules/medicines/medicine.service.js';

const createMissingStripColumnP2022Error = (column = 'Medicine.stripsPerPack') =>
  new Prisma.PrismaClientKnownRequestError(
    `The column \`${column}\` does not exist in the current database.`,
    {
      code: 'P2022',
      clientVersion: '7.10.0',
      meta: {
        modelName: 'Medicine',
        driverAdapterError: {
          name: 'DriverAdapterError',
          cause: {
            originalCode: '42703',
            originalMessage: `column ${column} does not exist`,
            kind: 'ColumnNotFound',
            column,
          },
        },
      },
    },
  );

describe('Medicine Catalogue HTTP 500 Regression & Schema-Drift Resilience', () => {
  const suffix = `${Date.now().toString().slice(-6)}${Math.floor(Math.random() * 90 + 10)}`;

  let adminToken: string;
  let adminUserId: string;
  let employeeToken: string;
  let employeeUserId: string;

  let mfgAlphaId: string;
  let mfgBetaId: string;
  let saltParacetamolId: string;
  let saltIbuprofenId: string;
  let compAlphaId: string;
  let compBetaId: string;
  let medActiveAId: string;
  let medActiveBId: string;
  let medInactiveId: string;

  beforeAll(async () => {
    const passwordHash = await argon2.hash('TestPassword123!');

    const [adminUser, employeeUser] = await Promise.all([
      prisma.user.create({
        data: {
          name: `Cat Admin ${suffix}`,
          email: `cat-admin-${suffix}@example.com`,
          phone: `+9181${suffix}`,
          passwordHash,
          role: 'ADMIN',
          active: true,
        },
      }),
      prisma.user.create({
        data: {
          name: `Cat Employee ${suffix}`,
          email: `cat-emp-${suffix}@example.com`,
          phone: `+9182${suffix}`,
          passwordHash,
          role: 'EMPLOYEE',
          active: true,
        },
      }),
    ]);

    adminUserId = adminUser.id;
    employeeUserId = employeeUser.id;

    [adminToken, employeeToken] = await Promise.all([
      signAccessToken({ userId: adminUserId, email: adminUser.email!, role: 'ADMIN' }),
      signAccessToken({ userId: employeeUserId, email: employeeUser.email!, role: 'EMPLOYEE' }),
    ]);

    const [mfgAlpha, mfgBeta] = await Promise.all([
      prisma.manufacturer.create({ data: { name: `CatMfgAlpha ${suffix}`, active: true } }),
      prisma.manufacturer.create({ data: { name: `CatMfgBeta ${suffix}`, active: true } }),
    ]);
    mfgAlphaId = mfgAlpha.id;
    mfgBetaId = mfgBeta.id;

    const [saltA, saltB] = await Promise.all([
      prisma.salt.create({ data: { name: `CatSaltA ${suffix}`, active: true } }),
      prisma.salt.create({ data: { name: `CatSaltB ${suffix}`, active: true } }),
    ]);
    saltParacetamolId = saltA.id;
    saltIbuprofenId = saltB.id;

    const [csA, csB] = await Promise.all([
      prisma.compositionSalt.create({
        data: { saltId: saltParacetamolId, amount: 500, unit: 'MG' },
      }),
      prisma.compositionSalt.create({
        data: { saltId: saltIbuprofenId, amount: 400, unit: 'MG' },
      }),
    ]);

    const [compA, compB] = await Promise.all([
      prisma.composition.create({
        data: {
          displayText: `CatSaltA ${suffix} 500mg`,
          active: true,
          compositionSaltLinks: { create: [{ compositionSaltId: csA.id }] },
        },
      }),
      prisma.composition.create({
        data: {
          displayText: `CatSaltB ${suffix} 400mg`,
          active: true,
          compositionSaltLinks: { create: [{ compositionSaltId: csB.id }] },
        },
      }),
    ]);
    compAlphaId = compA.id;
    compBetaId = compB.id;

    const medA = await prisma.medicine.create({
      data: {
        name: `CatMed Alpha ${suffix}`,
        compositionId: compAlphaId,
        manufacturerId: mfgAlphaId,
        form: 'TABLET',
        packQuantity: 100,
        packUnit: 'TABLET',
        stripsPerPack: 10,
        unitsPerStrip: 10,
        prescriptionRequired: false,
        active: true,
      },
    });
    const medB = await prisma.medicine.create({
      data: {
        name: `CatMed Beta ${suffix}`,
        compositionId: compBetaId,
        manufacturerId: mfgBetaId,
        form: 'SYRUP',
        packQuantity: 100,
        packUnit: 'ML',
        prescriptionRequired: true,
        active: true,
      },
    });
    const medInactive = await prisma.medicine.create({
      data: {
        name: `CatMed Inactive ${suffix}`,
        compositionId: compAlphaId,
        manufacturerId: mfgAlphaId,
        form: 'TABLET',
        packQuantity: 10,
        packUnit: 'TABLET',
        prescriptionRequired: false,
        active: false,
      },
    });

    medActiveAId = medA.id;
    medActiveBId = medB.id;
    medInactiveId = medInactive.id;
  });

  afterAll(async () => {
    await prisma.medicine.deleteMany({
      where: { id: { in: [medActiveAId, medActiveBId, medInactiveId] } },
    });
    await prisma.compositionCompositionSalt.deleteMany({
      where: { compositionId: { in: [compAlphaId, compBetaId] } },
    });
    await prisma.composition.deleteMany({
      where: { id: { in: [compAlphaId, compBetaId] } },
    });
    await prisma.compositionSalt.deleteMany({
      where: { saltId: { in: [saltParacetamolId, saltIbuprofenId] } },
    });
    await prisma.salt.deleteMany({
      where: { id: { in: [saltParacetamolId, saltIbuprofenId] } },
    });
    await prisma.manufacturer.deleteMany({
      where: { id: { in: [mfgAlphaId, mfgBetaId] } },
    });
    await prisma.user.deleteMany({
      where: { id: { in: [adminUserId, employeeUserId] } },
    });
  });

  describe('HTTP endpoint regression coverage (/api/v1/medicines)', () => {
    it('1 & 2. loads medicine catalogue with no filters and default sort params', async () => {
      const noFilterRes = await request(app)
        .get('/api/v1/medicines')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(noFilterRes.status).toBe(200);
      expect(Array.isArray(noFilterRes.body.medicines)).toBe(true);
      const ids = noFilterRes.body.medicines.map((m: { id: string }) => m.id);
      expect(ids).toContain(medActiveAId);
      expect(ids).toContain(medActiveBId);
      expect(ids).not.toContain(medInactiveId);

      const defaultMobileRes = await request(app)
        .get('/api/v1/medicines?sortBy=name&sortOrder=asc')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(defaultMobileRes.status).toBe(200);
      const alpha = defaultMobileRes.body.medicines.find(
        (m: { id: string }) => m.id === medActiveAId,
      );
      expect(alpha).toBeDefined();
      expect(alpha.stripsPerPack).toBe(10);
      expect(alpha.unitsPerStrip).toBe(10);
      expect(alpha.totalUnits).toBe(100);
      expect(alpha.packQuantity).toBe(100);
    });

    it('3. searches medicines by name', async () => {
      const res = await request(app)
        .get(`/api/v1/medicines?search=${encodeURIComponent(`CatMed Alpha ${suffix}`)}`)
        .set('Authorization', `Bearer ${employeeToken}`);

      expect(res.status).toBe(200);
      expect(res.body.medicines).toHaveLength(1);
      expect(res.body.medicines[0].id).toBe(medActiveAId);
    });

    it('4. filters medicines by saltId', async () => {
      const res = await request(app)
        .get(`/api/v1/medicines?saltId=${saltIbuprofenId}`)
        .set('Authorization', `Bearer ${employeeToken}`);

      expect(res.status).toBe(200);
      expect(res.body.medicines).toHaveLength(1);
      expect(res.body.medicines[0].id).toBe(medActiveBId);
    });

    it('5. filters medicines by manufacturerId', async () => {
      const res = await request(app)
        .get(`/api/v1/medicines?manufacturerId=${mfgAlphaId}`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.medicines).toHaveLength(1);
      expect(res.body.medicines[0].id).toBe(medActiveAId);
    });

    it('6. supports limit (pagination) and sorting', async () => {
      const descRes = await request(app)
        .get(`/api/v1/medicines?search=${encodeURIComponent(`CatMed`)}&sortBy=name&sortOrder=desc&limit=1`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(descRes.status).toBe(200);
      expect(descRes.body.medicines).toHaveLength(1);
      expect(descRes.body.medicines[0].id).toBe(medActiveBId);

      const ascRes = await request(app)
        .get(`/api/v1/medicines?search=${encodeURIComponent(`CatMed`)}&sortBy=name&sortOrder=asc&limit=1`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(ascRes.status).toBe(200);
      expect(ascRes.body.medicines).toHaveLength(1);
      expect(ascRes.body.medicines[0].id).toBe(medActiveAId);
    });

    it('7. opens medicine details by id', async () => {
      const res = await request(app)
        .get(`/api/v1/medicines/${medActiveAId}`)
        .set('Authorization', `Bearer ${employeeToken}`);

      expect(res.status).toBe(200);
      expect(res.body.medicine.id).toBe(medActiveAId);
      expect(res.body.medicine.name).toBe(`CatMed Alpha ${suffix}`);
      expect(res.body.medicine.manufacturer.id).toBe(mfgAlphaId);
    });

    it('8. preserves ADMIN and EMPLOYEE permissions', async () => {
      const unauthRes = await request(app).get('/api/v1/medicines');
      expect(unauthRes.status).toBe(401);

      const empActiveRes = await request(app)
        .get(`/api/v1/medicines?manufacturerId=${mfgAlphaId}`)
        .set('Authorization', `Bearer ${employeeToken}`);
      expect(empActiveRes.status).toBe(200);
      expect(empActiveRes.body.medicines.map((m: { id: string }) => m.id)).toEqual([medActiveAId]);

      const empInactiveRes = await request(app)
        .get('/api/v1/medicines?includeInactive=true')
        .set('Authorization', `Bearer ${employeeToken}`);
      expect(empInactiveRes.status).toBe(403);

      const adminInactiveRes = await request(app)
        .get(`/api/v1/medicines?manufacturerId=${mfgAlphaId}&includeInactive=true`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(adminInactiveRes.status).toBe(200);
      const ids = adminInactiveRes.body.medicines.map((m: { id: string }) => m.id);
      expect(ids).toContain(medActiveAId);
      expect(ids).toContain(medInactiveId);
    });

    it('9. returns empty catalogue array cleanly when no records match', async () => {
      const res = await request(app)
        .get(`/api/v1/medicines?search=${encodeURIComponent(`NoSuchMedicine_${suffix}_XYZ`)}`)
        .set('Authorization', `Bearer ${employeeToken}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ medicines: [] });
    });

    it('10. validates invalid query params with 400 instead of 500', async () => {
      const res = await request(app)
        .get('/api/v1/medicines?saltId=not-a-uuid')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('Pre-migration schema-drift fallback (P2022 missing strip columns)', () => {
    const sampleLegacyRow = {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Legacy Dolo 650',
      compositionId: '22222222-2222-4222-8222-222222222222',
      form: 'TABLET' as const,
      packQuantity: new Prisma.Decimal(15),
      packUnit: 'TABLET' as const,
      shortDescription: null,
      imageUrl: null,
      uses: null,
      recommendedAgeGroup: null,
      directions: null,
      warnings: null,
      storageInstructions: null,
      barcode: null,
      prescriptionRequired: false,
      manufacturerId: '33333333-3333-4333-8333-333333333333',
      mrId: null,
      active: true,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
      composition: { id: '22222222-2222-4222-8222-222222222222', displayText: 'Paracetamol 650mg' },
      manufacturer: { id: '33333333-3333-4333-8333-333333333333', name: 'Micro Labs' },
      mr: null,
      batches: [],
    };

    it('identifies P2022 errors for missing stripsPerPack/unitsPerStrip columns only', () => {
      expect(isMissingStripPackagingColumnError(createMissingStripColumnP2022Error('Medicine.stripsPerPack'))).toBe(true);
      expect(isMissingStripPackagingColumnError(createMissingStripColumnP2022Error('Medicine.unitsPerStrip'))).toBe(true);
      expect(isMissingStripPackagingColumnError(createMissingStripColumnP2022Error('Medicine.otherColumn'))).toBe(false);
      expect(isMissingStripPackagingColumnError(new Error('stripsPerPack'))).toBe(false);
      expect(isMissingStripPackagingColumnError(null)).toBe(false);
    });

    it('falls back to legacy Medicine select on listMedicines when stripsPerPack column is missing', async () => {
      const findMany = vi
        .fn()
        .mockRejectedValueOnce(createMissingStripColumnP2022Error('Medicine.stripsPerPack'))
        .mockResolvedValueOnce([sampleLegacyRow]);

      const mockDb = {
        medicine: { findMany },
      } as unknown as MedicineStore;

      const medicines = await listMedicines(
        { search: 'Dolo', sortBy: 'name', sortOrder: 'asc', includeInactive: false },
        mockDb,
      );

      expect(findMany).toHaveBeenCalledTimes(2);
      const fallbackArgs = findMany.mock.calls[1]![0] as { select?: Record<string, unknown> };
      expect(fallbackArgs.select).toBeDefined();
      expect(fallbackArgs.select).toMatchObject(LEGACY_MEDICINE_SCALAR_SELECT);
      expect(fallbackArgs.select).not.toHaveProperty('stripsPerPack');
      expect(fallbackArgs.select).not.toHaveProperty('unitsPerStrip');

      expect(medicines).toHaveLength(1);
      expect(medicines[0]).toMatchObject({
        id: sampleLegacyRow.id,
        name: 'Legacy Dolo 650',
        packQuantity: 15,
        packUnit: 'TABLET',
        stripsPerPack: null,
        unitsPerStrip: null,
        totalUnits: null,
      });
    });

    it('falls back to legacy Medicine select on getMedicine and deactivateMedicine', async () => {
      const findUnique = vi
        .fn()
        .mockRejectedValueOnce(createMissingStripColumnP2022Error('Medicine.stripsPerPack'))
        .mockResolvedValueOnce(sampleLegacyRow);

      const mockDb = {
        medicine: { findUnique },
      } as unknown as MedicineStore;

      const med = await getMedicine(sampleLegacyRow.id, false, mockDb);
      expect(med.id).toBe(sampleLegacyRow.id);
      expect(med.stripsPerPack).toBeNull();
      expect(med.unitsPerStrip).toBeNull();

      const deactFindUnique = vi
        .fn()
        .mockRejectedValueOnce(createMissingStripColumnP2022Error('Medicine.unitsPerStrip'))
        .mockResolvedValueOnce(sampleLegacyRow);
      const deactUpdate = vi.fn().mockResolvedValueOnce({ ...sampleLegacyRow, active: false });

      const deactivated = await deactivateMedicine(sampleLegacyRow.id, {
        medicine: { findUnique: deactFindUnique, update: deactUpdate },
      } as unknown as MedicineStore);

      expect(deactivated.active).toBe(false);
      expect(deactUpdate).toHaveBeenCalledTimes(1);
      expect((deactUpdate.mock.calls[0]![0] as { select?: Record<string, unknown> }).select).toMatchObject(
        LEGACY_MEDICINE_SCALAR_SELECT,
      );
    });

    it('rethrows unrelated database errors without swallowing them', async () => {
      const unrelatedError = createMissingStripColumnP2022Error('Medicine.nonExistentOtherCol');
      const findMany = vi.fn().mockRejectedValueOnce(unrelatedError);

      await expect(
        listMedicines(
          { sortBy: 'name', sortOrder: 'asc', includeInactive: false },
          { medicine: { findMany } } as unknown as MedicineStore,
        ),
      ).rejects.toThrow('Medicine.nonExistentOtherCol');
      expect(findMany).toHaveBeenCalledTimes(1);
    });

    it('returns 503 SCHEMA_MIGRATION_REQUIRED if explicit strip packaging is saved against pre-migration DB', async () => {
      const txMock = {
        manufacturer: {
          findUnique: vi.fn().mockResolvedValue({
            id: sampleLegacyRow.manufacturerId,
            name: 'Micro Labs',
            active: true,
          }),
        },
        composition: {
          findUnique: vi.fn().mockResolvedValue({
            id: sampleLegacyRow.compositionId,
            displayText: 'Paracetamol 650mg',
            active: true,
          }),
        },
        medicine: {
          create: vi.fn().mockRejectedValueOnce(createMissingStripColumnP2022Error()),
        },
      };

      const dbMock = {
        $transaction: vi.fn(async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)),
      } as unknown as typeof prisma;

      await expect(
        createMedicine(
          {
            name: 'Strip Tablet',
            form: 'TABLET',
            packUnit: 'TABLET',
            stripsPerPack: 10,
            unitsPerStrip: 10,
            prescriptionRequired: false,
            manufacturerId: sampleLegacyRow.manufacturerId,
            compositionId: sampleLegacyRow.compositionId,
          },
          undefined,
          dbMock,
        ),
      ).rejects.toMatchObject({
        statusCode: 503,
        code: 'SCHEMA_MIGRATION_REQUIRED',
      });
    });

    it('allows legacy medicine updates without strip fields when strip columns are missing', async () => {
      const findUnique = vi
        .fn()
        .mockRejectedValueOnce(createMissingStripColumnP2022Error())
        .mockResolvedValueOnce({
          id: sampleLegacyRow.id,
          imageUrl: null,
          form: 'SYRUP',
          packQuantity: new Prisma.Decimal(100),
        });
      const update = vi.fn().mockResolvedValueOnce({
        ...sampleLegacyRow,
        form: 'SYRUP',
        packQuantity: new Prisma.Decimal(150),
        packUnit: 'ML',
      });
      const txMock = { medicine: { findUnique, update } };
      const dbMock = {
        $transaction: vi.fn(async (cb: (tx: typeof txMock) => Promise<unknown>) => cb(txMock)),
      } as unknown as MedicineStore;

      const updated = await updateMedicine(
        sampleLegacyRow.id,
        { packQuantity: 150 },
        undefined,
        dbMock,
      );

      expect(updated.packQuantity).toBe(150);
      expect(updated.stripsPerPack).toBeNull();
      expect(update).toHaveBeenCalledTimes(1);
      expect((update.mock.calls[0]![0] as { select?: Record<string, unknown> }).select).toMatchObject(
        LEGACY_MEDICINE_SCALAR_SELECT,
      );
    });
  });
});
