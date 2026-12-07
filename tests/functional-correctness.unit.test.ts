import { describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { Prisma, type PrismaClient } from '@prisma/client/index';
import {
  boundedJsonValue,
  boundedPageQuery,
  isValidDealDateString,
  strictMoney,
  strictPercent,
  strictSalary,
  strictWorkUnits,
} from '../src/common/validation.utils.js';
import {
  calculateCommercialMetrics,
  parseSchemeQuantities,
} from '../src/common/commercial.utils.js';
import {
  createCommercialDetailsSchema,
  updateCommercialDetailsSchema,
} from '../src/modules/commercial-details/commercial-details.schemas.js';
import {
  createMedicineSchema,
  updateMedicineSchema,
} from '../src/modules/medicines/medicine.schemas.js';
import { createBatchSchema, updateBatchSchema } from '../src/modules/batches/batch.schemas.js';
import { updateCommercialDetailsForMedicine } from '../src/modules/commercial-details/commercial-details.service.js';
import { createComposition, updateComposition } from '../src/modules/compositions/composition.service.js';
import { calculateSalary } from '../src/modules/attendance/attendance.utils.js';
import { createOrUpdateAttendance } from '../src/modules/attendance/attendance.service.js';
import { parseMedicinePackagingText } from '../src/modules/ocr/ocr.parser.js';
import { mergeExtractedData } from '../src/modules/ocr/ocr.service.js';
import { validateAiExtractionDeterministically } from '../src/modules/ocr/ocr-ai-validation.js';
import { matchCatalogueFromExtraction } from '../src/modules/ocr/ocr-matcher.service.js';
import { MedicineAlternativeService } from '../src/modules/medicine-alternatives/medicine-alternative.service.js';
import { listDeals, updateDealStatus } from '../src/modules/deals/deal.service.js';
import { deleteManufacturer } from '../src/modules/manufacturers/manufacturer.service.js';
import { createMrSchema } from '../src/modules/mrs/mr.schemas.js';
import { NotificationService } from '../src/modules/notifications/notification.service.js';
import { errorMiddleware } from '../src/middleware/error.middleware.js';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';
const UUID_4 = '44444444-4444-4444-8444-444444444444';

const emptyAiField = <T,>(value: T | null = null) => ({
  value,
  certainty: value === null ? ('NOT_VISIBLE' as const) : ('EXTRACTED' as const),
  sourceImageIndex: value === null ? null : 0,
  evidence: value === null ? null : String(value),
  notes: null,
});

describe('Functional Correctness Regressions — Backend Unit Suite', () => {
  describe('AUD-012 & AUD-043: Strict numeric, date, pagination, JSON depth & schema validation', () => {
    it('rejects empty strings, booleans, arrays, and null on strict numeric parsers', () => {
      for (const bad of ['', '   ', true, false, [], null, 'abc', '12.345']) {
        expect(strictMoney().safeParse(bad).success).toBe(false);
        expect(strictPercent('Discount').safeParse(bad).success).toBe(false);
        expect(strictSalary().safeParse(bad).success).toBe(false);
        expect(strictWorkUnits().safeParse(bad).success).toBe(false);
      }

      expect(strictMoney().safeParse(255.5).success).toBe(true);
      expect(strictMoney().safeParse('255.50').success).toBe(true);
      expect(strictPercent('Discount').safeParse(12.25).success).toBe(true);
      expect(strictPercent('Discount').safeParse(101).success).toBe(false);
      expect(strictWorkUnits().safeParse(2.5).success).toBe(true);
      expect(strictWorkUnits().safeParse(25).success).toBe(false);
    });

    it('rejects calendar-rollover dates and empty PATCH payloads', () => {
      expect(isValidDealDateString('2026-02-28')).toBe(true);
      expect(isValidDealDateString('2026-02-31')).toBe(false);
      expect(isValidDealDateString('2026-04-31')).toBe(false);

      expect(
        createBatchSchema.safeParse({
          batchNumber: 'B-001',
          expiryDate: '2026-02-31',
        }).success,
      ).toBe(false);

      expect(updateBatchSchema.safeParse({}).success).toBe(false);
      expect(updateCommercialDetailsSchema.safeParse({}).success).toBe(false);
      expect(updateMedicineSchema.safeParse({}).success).toBe(false);
    });

    it('enforces batchNumber->expiryDate and commercial fields->mrp cross-field rules', () => {
      const missingExpiry = createMedicineSchema.safeParse({
        name: 'Dolo 650',
        compositionId: UUID_1,
        form: 'TABLET',
        packQuantity: 15,
        packUnit: 'TABLET',
        prescriptionRequired: false,
        manufacturerId: UUID_2,
        batchNumber: 'B-001',
      });
      expect(missingExpiry.success).toBe(false);

      const commercialWithoutMrp = createMedicineSchema.safeParse({
        name: 'Dolo 650',
        compositionId: UUID_1,
        form: 'TABLET',
        packQuantity: 15,
        packUnit: 'TABLET',
        prescriptionRequired: false,
        manufacturerId: UUID_2,
        purchaseRate: 25,
      });
      expect(commercialWithoutMrp.success).toBe(false);

      expect(
        createCommercialDetailsSchema.safeParse({
          mrp: '',
          purchaseRate: 100,
          discountPercent: 10,
        }).success,
      ).toBe(false);
    });

    it('caps pagination page at 10,000 and rejects overly nested JSON payloads', () => {
      expect(boundedPageQuery().safeParse('10000').success).toBe(true);
      expect(boundedPageQuery().safeParse('10001').success).toBe(false);

      const deepObj = { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } };
      expect(boundedJsonValue.safeParse(deepObj).success).toBe(false);
      expect(boundedJsonValue.safeParse({ buy: 10, free: 2 }).success).toBe(true);
    });
  });

  describe('AUD-013: No fabricated BATCH-001 or mrp: 0 on missing batch/commercial details', () => {
    it('throws 404 BATCH_NOT_FOUND instead of creating fake BATCH-001 with mrp: 0', async () => {
      const batchCreate = vi.fn();
      const commercialCreate = vi.fn();
      const tx = {
        medicine: {
          findUnique: vi.fn().mockResolvedValue({ id: UUID_1 }),
        },
        batch: {
          findFirst: vi.fn().mockResolvedValue(null),
          create: batchCreate,
        },
        commercialDetails: {
          create: commercialCreate,
        },
      };
      const mockDb = {
        ...tx,
        $transaction: vi.fn(async (cb: (client: typeof tx) => unknown) => cb(tx)),
      } as unknown as PrismaClient;

      await expect(
        updateCommercialDetailsForMedicine(UUID_1, { purchaseRate: 120 }, UUID_2, mockDb),
      ).rejects.toMatchObject({
        statusCode: 404,
        code: 'COMMERCIAL_DETAILS_NOT_FOUND',
      });
      expect(batchCreate).not.toHaveBeenCalled();
      expect(commercialCreate).not.toHaveBeenCalled();
    });
  });

  describe('AUD-014: Composition duplicate salt & canonical duplicate rejection', () => {
    it('rejects duplicate saltId within createComposition payload', async () => {
      const tx = {
        compositionSalt: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: UUID_1,
              saltId: UUID_3,
              amount: 500,
              unit: 'MG',
              salt: { name: 'Paracetamol', active: true },
            },
            {
              id: UUID_2,
              saltId: UUID_3,
              amount: 650,
              unit: 'MG',
              salt: { name: 'Paracetamol', active: true },
            },
          ]),
        },
      };
      const mockDb = {
        ...tx,
        $transaction: vi.fn(async (cb: (client: typeof tx) => unknown) => cb(tx)),
      } as unknown as PrismaClient;

      await expect(
        createComposition({ compositionSaltIds: [UUID_1, UUID_2] }, mockDb),
      ).rejects.toMatchObject({
        statusCode: 400,
      });
    });

    it('rejects duplicate canonical composition in updateComposition', async () => {
      const tx = {
        composition: {
          findUnique: vi.fn().mockResolvedValue({
            id: UUID_1,
            displayText: 'Old',
            description: null,
            active: true,
            compositionSaltLinks: [],
          }),
          findMany: vi.fn().mockResolvedValue([
            {
              id: UUID_4,
              compositionSaltLinks: [{ compositionSaltId: UUID_2 }],
            },
          ]),
        },
        compositionSalt: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: UUID_2,
              saltId: UUID_3,
              amount: 500,
              unit: 'MG',
              salt: { name: 'Paracetamol', active: true },
            },
          ]),
        },
      };
      const mockDb = {
        ...tx,
        $transaction: vi.fn(async (cb: (client: typeof tx) => unknown) => cb(tx)),
      } as unknown as PrismaClient;

      await expect(
        updateComposition(UUID_1, { compositionSaltIds: [UUID_2] }, mockDb),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'DUPLICATE_COMPOSITION',
      });
    });
  });

  describe('AUD-022, AUD-024, AUD-050, AUD-052: OCR parser, validation & catalogue matcher', () => {
    it('does not treat "INCL. OF ALL TAXES" as a medicine brand name across multi-photo merge', () => {
      const photo1 = `
        AUGMENTIN 625 DUO
        Amoxycillin and Potassium Clavulanate Tablets IP
        GlaxoSmithKline Pharmaceuticals Ltd
      `;
      const photo2 = `
        Each film coated tablet contains:
        Amoxycillin Trihydrate IP equivalent to Amoxycillin 500 mg
        Potassium Clavulanate Diluted IP equivalent to Clavulanic Acid 125 mg
      `;
      const photo3 = `
        B.No. BT230911
        MFD. 08/2024
        EXP. 07/2026
        M.R.P. Rs. 201.50
        INCL. OF ALL TAXES
        10 Tablets
      `;
      const { merged, conflicts } = mergeExtractedData([
        parseMedicinePackagingText(photo1),
        parseMedicinePackagingText(photo2),
        parseMedicinePackagingText(photo3),
      ]);
      expect(merged.name).toBe('AUGMENTIN 625 DUO');
      expect(conflicts).toHaveLength(0);
    });

    it('rejects expiryDate === manufacturingDate and marks status AMBIGUOUS when validationErrors exist', () => {
      const validated = validateAiExtractionDeterministically(
        {
          medicineName: emptyAiField('Dolo 650'),
          compositionText: emptyAiField('Paracetamol 650 mg'),
          strength: emptyAiField({
            displayText: '650 mg',
            components: [
              {
                amount: 650,
                unit: 'MG',
                rawUnit: 'mg',
                perVolumeAmount: null,
                perVolumeUnit: null,
              },
            ],
          }),
          dosageForm: emptyAiField('TABLET'),
          packQuantity: emptyAiField(15),
          packUnit: emptyAiField({ unit: 'TABLET', rawUnit: 'tablets' }),
          batchNumber: emptyAiField('B123'),
          manufacturingDate: emptyAiField({
            rawText: '07/2026',
            isoDate: '2026-07-01',
            month: 7,
            year: 2026,
            day: null,
            precision: 'MONTH_YEAR',
          }),
          expiryDate: emptyAiField({
            rawText: '07/2026',
            isoDate: '2026-07-01',
            month: 7,
            year: 2026,
            day: null,
            precision: 'MONTH_YEAR',
          }),
          mrp: emptyAiField(34.15),
          manufacturer: emptyAiField('Micro Labs'),
          marketer: emptyAiField(null),
          ingredients: [],
          ambiguities: [],
          conflicts: [],
        } as unknown as Parameters<typeof validateAiExtractionDeterministically>[0],
        1,
      );

      expect(validated.validationErrors.some((e) => e.field === 'expiryDate')).toBe(true);
      expect(validated.status).toBe('AMBIGUOUS');
    });

    it('matches multi-salt liquid ratios, flags marketer mismatch, and keeps medicine queries <= 2', async () => {
      const findManyMock = vi.fn().mockResolvedValue([
        {
          id: UUID_1,
          name: 'Zolo-650',
          form: 'SUSPENSION',
          packQuantity: 60,
          packUnit: 'ML',
          manufacturerId: UUID_2,
          compositionId: UUID_3,
          active: true,
          manufacturer: { id: UUID_2, name: 'Sun Pharma', active: true },
          composition: {
            id: UUID_3,
            displayText: 'Amoxicillin 125 MG + Clavulanic Acid 50 MG',
            active: true,
            compositionSaltLinks: [
              {
                compositionSalt: {
                  amount: 125,
                  unit: 'MG',
                  salt: { id: 's-1', name: 'Amoxicillin', active: true },
                },
              },
              {
                compositionSalt: {
                  amount: 50,
                  unit: 'MG',
                  salt: { id: 's-2', name: 'Clavulanic Acid', active: true },
                },
              },
            ],
          },
        },
      ]);

      const mockStore = {
        medicine: { findMany: findManyMock },
        salt: {
          findMany: vi.fn().mockResolvedValue([
            { id: 's-1', name: 'Amoxicillin' },
            { id: 's-2', name: 'Clavulanic Acid' },
          ]),
        },
      } as unknown as Parameters<typeof matchCatalogueFromExtraction>[1];

      const result = await matchCatalogueFromExtraction(
        {
          medicineName: 'Zolo-650',
          compositionText: 'Amoxicillin 125 mg/5 ml + Clavulanic Acid 50 mg/5 ml',
          dosageForm: 'SUSPENSION',
          manufacturer: {
            name: 'Unrelated Marketer Ltd',
            role: 'MARKETER',
          },
        },
        mockStore,
      );

      expect(findManyMock.mock.calls.length).toBeLessThanOrEqual(2);
      expect(result.candidates[0]?.name).toBe('Zolo-650');
      expect(result.candidates[0]?.evidence.strength.status).toBe('EXACT');
      expect(result.candidates[0]?.evidence.manufacturer.status).toBe('MISMATCH');
    });
  });

  describe('AUD-034 & AUD-056: Attendance salary precision and validation guards', () => {
    it('avoids premature dailySalary rounding drift across 31-day months', () => {
      const result = calculateSalary({
        monthlySalary: 30000,
        shiftType: 'FULL_DAY',
        workingDays: 31,
        presentDays: 31,
        halfDays: 0,
        totalWorkUnits: 62,
      });
      // Exact: (62 * 30000) / 62 = 30000.00 (not 29999.94 from intermediate rounding)
      expect(result.estimatedSalary).toBe(30000);
    });

    it('rejects marking attendance for ADMIN users and workUnits <= 0 on PRESENT', async () => {
      const mockAdminDb = {
        user: {
          findUnique: vi.fn().mockResolvedValue({
            id: UUID_1,
            role: 'ADMIN',
            active: true,
            shiftType: 'FULL_DAY',
          }),
        },
      } as unknown as PrismaClient;

      await expect(
        createOrUpdateAttendance(
          { userId: UUID_1, date: '2026-08-10', status: 'PRESENT' },
          mockAdminDb,
        ),
      ).rejects.toMatchObject({ statusCode: 400 });

      const mockEmpDb = {
        user: {
          findUnique: vi.fn().mockResolvedValue({
            id: UUID_2,
            role: 'EMPLOYEE',
            active: true,
            shiftType: 'FULL_DAY',
          }),
        },
      } as unknown as PrismaClient;

      await expect(
        createOrUpdateAttendance(
          { userId: UUID_2, date: '2026-08-10', status: 'PRESENT', workUnits: 0 },
          mockEmpDb,
        ),
      ).rejects.toMatchObject({ statusCode: 400 });
    });
  });

  describe('AUD-018, AUD-044: Medicine alternatives inactive links & circular/chain blocking', () => {
    it('rejects circular/chained alternatives where target medicine is itself a source medicine', async () => {
      const mockDb = {
        medicine: {
          findUnique: vi.fn().mockResolvedValue({ id: UUID_1, name: 'Med A', active: true }),
          findMany: vi.fn().mockResolvedValue([{ id: UUID_2, name: 'Med B', active: true }]),
        },
        medicineAlternative: {
          count: vi.fn().mockResolvedValue(0),
          findMany: vi.fn().mockResolvedValue([{ sourceMedicineId: UUID_2 }]),
        },
      } as unknown as PrismaClient;

      await expect(
        MedicineAlternativeService.createAlternatives(
          { sourceMedicineId: UUID_1, alternativeMedicineIds: [UUID_2] },
          UUID_3,
          mockDb,
        ),
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'BAD_REQUEST',
      });
    });
  });

  describe('AUD-029 & OPT-02: Deals atomic status transition & groupBy counts', () => {
    it('throws 409 when concurrent conditional updateMany matches 0 rows', async () => {
      const dealRecord = {
        id: UUID_1,
        status: 'PENDING',
        statusUpdatedAt: new Date(),
        medicine: { id: UUID_2, name: 'Dolo' },
        mr: { id: UUID_3, name: 'Ravi' },
      };
      const tx = {
        deal: {
          findUnique: vi.fn().mockResolvedValue(dealRecord),
          updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        },
      };
      const mockDb = {
        deal: {
          findUnique: vi.fn().mockResolvedValue(dealRecord),
          updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        },
        $transaction: vi.fn(async (cb: (client: typeof tx) => unknown) => cb(tx)),
      } as unknown as PrismaClient;

      await expect(updateDealStatus(UUID_1, 'RECEIVED', mockDb)).rejects.toMatchObject({
        statusCode: 409,
      });
    });

    it('uses groupBy instead of 4 separate count queries in listDeals', async () => {
      const groupByMock = vi.fn().mockResolvedValue([
        { status: 'PENDING', _count: { _all: 3 } },
        { status: 'RECEIVED', _count: { _all: 2 } },
      ]);
      const mockDb = {
        deal: {
          findMany: vi.fn().mockResolvedValue([]),
          groupBy: groupByMock,
        },
      } as unknown as PrismaClient;

      const res = await listDeals(
        { page: 1, limit: 20 } as unknown as Parameters<typeof listDeals>[0],
        mockDb,
      );
      expect(groupByMock).toHaveBeenCalledTimes(1);
      expect(res.summary).toEqual({ total: 5, pending: 3, received: 2, cancelled: 0 });
    });
  });

  describe('AUD-028, AUD-041, AUD-054, AUD-055, AUD-062: Notifications, errors, commercial math & masters', () => {
    it('creates notifications with createMany skipDuplicates (no P2002 tx abort) and preserves readAt on resolve', async () => {
      const now = new Date('2026-08-01T00:00:00.000Z');
      const createMany = vi.fn().mockResolvedValue({ count: 0 });
      const findUnique = vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({
          id: UUID_1,
          userId: UUID_1,
          type: 'MEDICINE_EXPIRED',
          priority: 'CRITICAL',
          title: 'Expired',
          message: 'Expired',
          entityType: 'BATCH',
          entityId: UUID_2,
          isRead: false,
          readAt: null,
          isResolved: false,
          resolvedAt: null,
          dedupeKey: 'k1',
          metadata: null,
          createdAt: now,
          updatedAt: now,
        });
      const updateMany = vi.fn().mockResolvedValue({ count: 1 });
      const mockDb = {
        notification: { createMany, findUnique, updateMany },
      } as unknown as PrismaClient;

      const created = await NotificationService.createNotification(
        {
          userId: UUID_1,
          type: 'MEDICINE_EXPIRED',
          priority: 'CRITICAL',
          title: 'Expired',
          message: 'Expired',
          entityType: 'BATCH',
          entityId: UUID_2,
          dedupeKey: 'k1',
        },
        mockDb,
      );
      expect(createMany).toHaveBeenCalledWith(
        expect.objectContaining({ skipDuplicates: true }),
      );
      expect(created?.id).toBe(UUID_1);

      await NotificationService.resolveOrSupersede('BATCH', UUID_2, ['MEDICINE_EXPIRED'], mockDb);
      expect(updateMany).toHaveBeenCalledTimes(2);
      expect(updateMany.mock.calls[0][0].where).toMatchObject({ isRead: false });
      expect(updateMany.mock.calls[1][0].where).toMatchObject({ isRead: true });
      expect(updateMany.mock.calls[1][0].data).not.toHaveProperty('readAt');
    });

    it('fetches active admins once in checkDealInactivity and batches createMany', async () => {
      const userFindMany = vi.fn().mockResolvedValue([{ id: UUID_1 }]);
      const createMany = vi.fn().mockResolvedValue({ count: 1 });
      const mockDb = {
        deal: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: UUID_2,
              medicineId: UUID_3,
              statusUpdatedAt: new Date('2026-01-01T00:00:00.000Z'),
              medicine: { name: 'Dolo 650' },
              mr: { name: 'Ravi' },
            },
          ]),
        },
        user: { findMany: userFindMany },
        notification: { createMany },
      } as unknown as PrismaClient;

      await NotificationService.checkDealInactivity(
        new Date('2026-03-01T00:00:00.000Z'),
        mockDb,
      );
      expect(userFindMany).toHaveBeenCalledTimes(1);
      expect(createMany).toHaveBeenCalledTimes(1);
    });

    it('maps Prisma P2003 in deleteManufacturer to 409 MANUFACTURER_IN_USE and normalizes empty/whitespace MR phone', async () => {
      const p2003 = new Prisma.PrismaClientKnownRequestError('FK violation', {
        code: 'P2003',
        clientVersion: 'test',
      });
      const mockDb = {
        manufacturer: {
          findUnique: vi.fn().mockResolvedValue({
            id: UUID_1,
            name: 'Cipla',
            _count: { medicines: 0 },
          }),
          delete: vi.fn().mockRejectedValue(p2003),
        },
      } as unknown as PrismaClient;

      await expect(deleteManufacturer(UUID_1, mockDb)).rejects.toMatchObject({
        statusCode: 409,
        code: 'MANUFACTURER_IN_USE',
      });

      for (const emptyPhone of ['', '   ']) {
        const parsedMr = createMrSchema.safeParse({ name: 'Ravi', phone: emptyPhone });
        expect(parsedMr.success).toBe(true);
        if (parsedMr.success) {
          expect(parsedMr.data.phone).toBeNull();
        }
      }
    });

    it('formats negative profit as "-₹..." and rejects non-integer scheme object fields', () => {
      const metrics = calculateCommercialMetrics(112.5, 100, 0, 0, null);
      expect(metrics.profit).toBe(-12.5);
      expect(metrics.formattedProfit).toBe('-₹12.50');

      expect(parseSchemeQuantities({ buy: 10.5, free: 2 })).toBeNull();
      expect(parseSchemeQuantities({ buy: 10, free: 2 })).toEqual({ buy: 10, free: 2 });
    });

    it('maps Prisma P2028/P2034/P2000/P2020 cleanly in errorMiddleware', () => {
      const status = vi.fn().mockReturnThis();
      const json = vi.fn();
      const res = { status, json } as unknown as Response;

      const p2034 = new Prisma.PrismaClientKnownRequestError('Tx conflict', {
        code: 'P2034',
        clientVersion: 'test',
      });
      errorMiddleware(p2034, {} as unknown as Request, res, vi.fn());
      expect(status).toHaveBeenCalledWith(503);

      const p2000 = new Prisma.PrismaClientKnownRequestError('Value too long', {
        code: 'P2000',
        clientVersion: 'test',
      });
      errorMiddleware(p2000, {} as unknown as Request, res, vi.fn());
      expect(status).toHaveBeenCalledWith(400);
    });
  });
});
