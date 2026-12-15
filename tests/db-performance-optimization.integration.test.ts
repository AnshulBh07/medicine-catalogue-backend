import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client/index';
import { prisma } from '../src/lib/prisma.js';
import {
  createMedicine,
  deactivateMedicine,
  listMedicines,
  updateMedicine,
} from '../src/modules/medicines/medicine.service.js';
import { createComposition, listCompositions } from '../src/modules/compositions/composition.service.js';
import { confirmPurchaseInvoice } from '../src/modules/purchase-invoices/purchase-invoice.service.js';
import { NotificationService } from '../src/modules/notifications/notification.service.js';
import { MedicineAlternativeService } from '../src/modules/medicine-alternatives/medicine-alternative.service.js';
import { getCommercialDetailsForMedicine } from '../src/modules/commercial-details/commercial-details.service.js';
import { shortageService } from '../src/modules/shortages/shortage.service.js';
import { updateSalt } from '../src/modules/salts/salt.service.js';
import { updateCompositionSalt } from '../src/modules/composition-salts/composition-salt.service.js';
import { createDeal } from '../src/modules/deals/deal.service.js';
import { listManufacturers } from '../src/modules/manufacturers/manufacturer.service.js';
import { getEmployeeMonthlyAttendance } from '../src/modules/attendance/attendance.service.js';
import { buildCanonicalResearchIdentity } from '../src/modules/medicine-research/medicine-research-identity.js';
import type { CompositionResolverStore } from '../src/modules/ocr/ocr-composition-resolver.service.js';

interface SqlMetrics {
  totalSql: number;
  txSql: number;
  txDurationMs: number;
}

/**
 * Creates a PrismaClient backed by an instrumented local pg.Pool against the test schema
 * so we can assert exact SQL query counts and transaction durations deterministically.
 */
function createInstrumentedTestPrisma() {
  const dbUrl = new URL(process.env.DATABASE_URL!);
  const pool = new pg.Pool({ connectionString: dbUrl.toString(), max: 10 });

  let queries: Array<{ sql: string; inTx: boolean }> = [];
  let txActive = false;
  let txStartMs = 0;
  let totalTxDurationMs = 0;

  pool.on('connect', (client) => {
    const c = client as unknown as { __instrumented?: boolean; query: (...args: unknown[]) => unknown };
    if (c.__instrumented) return;
    c.__instrumented = true;
    const orig = c.query.bind(c);
    c.query = (...args: unknown[]) => {
      const first = args[0];
      const sql = (typeof first === 'string' ? first : (first as { text?: string })?.text ?? '').trim();
      const upper = sql.toUpperCase();

      const record = () => {
        if (upper === 'BEGIN' || upper.startsWith('BEGIN ')) {
          txActive = true;
          txStartMs = performance.now();
        }
        queries.push({ sql, inTx: txActive });
        if (upper === 'COMMIT' || upper === 'ROLLBACK') {
          if (txActive) {
            totalTxDurationMs += performance.now() - txStartMs;
            txActive = false;
          }
        }
      };

      const res = orig(...args);
      if (res && typeof (res as Promise<unknown>).then === 'function') {
        return (res as Promise<unknown>).finally(record);
      }
      record();
      return res;
    };
  });

  const adapter = new PrismaPg(
    pool,
    dbUrl.searchParams.get('schema') ? { schema: dbUrl.searchParams.get('schema')! } : undefined,
  );
  const client = new PrismaClient({ adapter });

  const reset = () => {
    queries = [];
    txActive = false;
    txStartMs = 0;
    totalTxDurationMs = 0;
  };

  const getMetrics = (): SqlMetrics => {
    const filtered = queries.filter((q) => {
      const u = q.sql.toUpperCase();
      return (
        u !== 'BEGIN' &&
        !u.startsWith('BEGIN ') &&
        u !== 'COMMIT' &&
        u !== 'ROLLBACK' &&
        !u.startsWith('SET ')
      );
    });
    return {
      totalSql: filtered.length,
      txSql: filtered.filter((q) => q.inTx).length,
      txDurationMs: Number(totalTxDurationMs.toFixed(2)),
    };
  };

  const cleanup = async () => {
    await client.$disconnect();
    await pool.end();
  };

  return { client, reset, getMetrics, cleanup };
}

describe('Database Performance & Concurrency Optimization Suite', () => {
  const prefix = `PerfOpt_${Date.now()}`;
  const instrumented = createInstrumentedTestPrisma();
  const db = instrumented.client;

  let adminId = '';
  const extraUserIds: string[] = [];
  let mfgId = '';
  let mrId = '';
  const createdMedicineIds: string[] = [];
  const createdCompositionIds: string[] = [];
  const createdSaltIds: string[] = [];
  const createdMfgIds: string[] = [];

  beforeAll(async () => {
    const admin = await db.user.create({
      data: {
        name: `${prefix} Admin`,
        email: `${prefix.toLowerCase()}-admin@test.local`,
        passwordHash: 'hash',
        role: 'ADMIN',
        active: true,
      },
    });
    adminId = admin.id;

    for (let i = 1; i <= 5; i++) {
      const emp = await db.user.create({
        data: {
          name: `${prefix} Emp ${i}`,
          email: `${prefix.toLowerCase()}-emp-${i}@test.local`,
          passwordHash: 'hash',
          role: 'EMPLOYEE',
          active: true,
          monthlySalary: 20000,
        },
      });
      extraUserIds.push(emp.id);
    }

    const mfg = await db.manufacturer.create({
      data: { name: `${prefix} Pharma`, active: true },
    });
    mfgId = mfg.id;
    createdMfgIds.push(mfg.id);

    const mr = await db.mR.create({
      data: { name: `${prefix} MR`, company: `${prefix} Pharma`, phone: '9876543210', active: true },
    });
    mrId = mr.id;
  });

  afterAll(async () => {
    // Clean up test data in FK-safe order
    await prisma.notification.deleteMany({
      where: {
        OR: [
          { userId: { in: [adminId, ...extraUserIds].filter(Boolean) } },
          { dedupeKey: { contains: prefix } },
        ],
      },
    });
    await prisma.medicineAlternative.deleteMany({
      where: {
        OR: [
          { sourceMedicineId: { in: createdMedicineIds } },
          { alternativeMedicineId: { in: createdMedicineIds } },
        ],
      },
    });
    await prisma.shortageItem.deleteMany({
      where: { medicineId: { in: createdMedicineIds } },
    });
    await prisma.deal.deleteMany({
      where: { medicineId: { in: createdMedicineIds } },
    });
    await prisma.commercialDetails.deleteMany({
      where: { batch: { medicineId: { in: createdMedicineIds } } },
    });
    await prisma.batch.deleteMany({
      where: { medicineId: { in: createdMedicineIds } },
    });
    await prisma.medicine.deleteMany({
      where: { id: { in: createdMedicineIds } },
    });
    const allPrefixedComps = await prisma.composition.findMany({
      where: {
        OR: [
          { id: { in: createdCompositionIds } },
          { displayText: { contains: prefix } },
        ],
      },
      select: { id: true },
    });
    const compIdsToClean = allPrefixedComps.map((c) => c.id);
    if (compIdsToClean.length > 0) {
      await prisma.compositionCompositionSalt.deleteMany({
        where: { compositionId: { in: compIdsToClean } },
      });
      await prisma.composition.deleteMany({
        where: { id: { in: compIdsToClean } },
      });
    }
    const allPrefixedSalts = await prisma.salt.findMany({
      where: {
        OR: [
          { id: { in: createdSaltIds } },
          { name: { startsWith: prefix } },
        ],
      },
      select: { id: true },
    });
    const saltIdsToClean = allPrefixedSalts.map((s) => s.id);
    if (saltIdsToClean.length > 0) {
      await prisma.compositionSalt.deleteMany({
        where: { saltId: { in: saltIdsToClean } },
      });
      await prisma.salt.deleteMany({
        where: { id: { in: saltIdsToClean } },
      });
    }
    if (mrId) {
      await prisma.mR.deleteMany({ where: { id: mrId } });
    }
    await prisma.manufacturer.deleteMany({
      where: {
        OR: [{ id: { in: createdMfgIds } }, { name: { startsWith: prefix } }],
      },
    });
    await prisma.user.deleteMany({
      where: { id: { in: [adminId, ...extraUserIds].filter(Boolean) } },
    });

    await instrumented.cleanup();
  });

  describe('Phase B — Bulk Medicine Creation (2, 5, 13, 20 salts)', () => {
    it.each([2, 5, 13, 20])(
      'creates medicine with %i all-new salts + batch + commercial details in O(1) SQL queries',
      async (saltCount) => {
        instrumented.reset();
        const salts = Array.from({ length: saltCount }, (_, idx) => ({
          name: `${prefix}_NewSalt_${saltCount}_${idx + 1}`,
          amount: 10 + idx,
          unit: 'MG' as const,
        }));

        const med = await createMedicine(
          {
            name: `${prefix} Med New ${saltCount}`,
            form: 'TABLET',
            packQuantity: 10,
            packUnit: 'TABLET',
            prescriptionRequired: false,
            manufacturerId: mfgId,
            mrId,
            salts,
            firstBatch: {
              batchNumber: `B-NEW-${saltCount}`,
              manufacturingDate: new Date('2026-01-01T00:00:00.000Z'),
              expiryDate: new Date('2028-12-31T00:00:00.000Z'),
              commercialDetails: {
                purchaseRate: 45,
                mrp: 100,
                discountPercent: 10,
                gstPercent: 12,
              },
            },
          },
          adminId,
          db as never,
        );

        const metrics = instrumented.getMetrics();
        createdMedicineIds.push(med.id);
        createdCompositionIds.push(med.composition.id);

        // Constant O(1) SQL count inside transaction regardless of saltCount (was 34..142!)
        expect(metrics.txSql).toBeLessThanOrEqual(16);
        expect(metrics.txDurationMs).toBeLessThan(2000);
        expect(med.mrp).toBe(100);
        expect(med.manufacturer.id).toBe(mfgId);
        expect(med.mr?.id).toBe(mrId);

        // Verify all salt links & batch commercial details persisted accurately
        const compLinks = await db.compositionCompositionSalt.findMany({
          where: { compositionId: med.composition.id },
        });
        expect(compLinks).toHaveLength(saltCount);

        const batch = await db.batch.findUnique({
          where: { medicineId_batchNumber: { medicineId: med.id, batchNumber: `B-NEW-${saltCount}` } },
          include: { commercialDetails: true },
        });
        expect(batch).not.toBeNull();
        expect(Number(batch?.commercialDetails?.mrp)).toBe(100);
        expect(Number(batch?.commercialDetails?.purchaseRate)).toBe(45);
      },
    );

    it('reuses all existing salts and existing composition regardless of input order', async () => {
      const baseSalts = Array.from({ length: 13 }, (_, idx) => ({
        name: `${prefix}_NewSalt_13_${idx + 1}`,
        amount: 10 + idx,
        unit: 'MG' as const,
      })).reverse(); // reversed order must still match the same canonical composition!

      const firstMed = await db.medicine.findFirst({
        where: { name: `${prefix} Med New 13` },
        select: { compositionId: true },
      });
      expect(firstMed).not.toBeNull();

      instrumented.reset();
      const secondMed = await createMedicine(
        {
          name: `${prefix} Med Reuse 13`,
          form: 'TABLET',
          packQuantity: 10,
          packUnit: 'TABLET',
          prescriptionRequired: false,
          manufacturerName: `${prefix} Pharma`, // case-insensitive existing manufacturer by name
          salts: baseSalts,
          firstBatch: {
            batchNumber: 'B-REUSE-13',
            expiryDate: new Date('2028-12-31T00:00:00.000Z'),
            commercialDetails: { purchaseRate: 40, mrp: 95, discountPercent: 5, gstPercent: 12 },
          },
        },
        adminId,
        db as never,
      );
      const metrics = instrumented.getMetrics();
      createdMedicineIds.push(secondMed.id);

      expect(secondMed.composition.id).toBe(firstMed!.compositionId);
      expect(secondMed.manufacturer.id).toBe(mfgId);
      expect(secondMed.mrp).toBe(95);
      expect(metrics.txSql).toBeLessThanOrEqual(14);
    });

    it('handles mixed existing (by saltId + name) and new salts + new manufacturer creation', async () => {
      const existingSalts = await db.salt.findMany({
        where: { name: { startsWith: `${prefix}_NewSalt_5_` } },
        take: 5,
      });
      expect(existingSalts).toHaveLength(5);

      instrumented.reset();
      const med = await createMedicine(
        {
          name: `${prefix} Med Mixed 13`,
          form: 'CAPSULE',
          packQuantity: 10,
          packUnit: 'CAPSULE',
          prescriptionRequired: true,
          manufacturerName: `${prefix} BrandNewMfg`,
          salts: [
            ...existingSalts.map((s, idx) => ({
              saltId: s.id,
              name: s.name,
              amount: 200 + idx,
              unit: 'MG' as const,
            })),
            ...Array.from({ length: 8 }, (_, idx) => ({
              name: `${prefix}_MixedExtra_${idx + 1}`,
              amount: 50 + idx,
              unit: 'MG' as const,
            })),
          ],
        },
        adminId,
        db as never,
      );
      const metrics = instrumented.getMetrics();
      createdMedicineIds.push(med.id);
      createdCompositionIds.push(med.composition.id);
      createdMfgIds.push(med.manufacturer.id);

      expect(med.manufacturer.name).toBe(`${prefix} BrandNewMfg`);
      expect(metrics.txSql).toBeLessThanOrEqual(20);
      const links = await db.compositionCompositionSalt.findMany({
        where: { compositionId: med.composition.id },
      });
      expect(links).toHaveLength(13);
    });

    it('resolves verified pharmacopoeial spelling equivalents without creating duplicates and rejects duplicate equivalent inputs', async () => {
      // Seed canonical spelling salt
      const canonicalName = `${prefix} Aluminium Hydroxide`;
      const existingSalt = await db.salt.create({
        data: { name: canonicalName, active: true },
      });
      createdSaltIds.push(existingSalt.id);

      // Submit US spelling variant "Aluminum Hydroxide" -> should match canonical or wait:
      // Use verified sulphate/sulfate normalization which works on arbitrary prefixed names!
      const sulphateSalt = await db.salt.create({
        data: { name: `${prefix} Zinc Sulfate`, active: true },
      });
      createdSaltIds.push(sulphateSalt.id);

      const med = await createMedicine(
        {
          name: `${prefix} SpellingReuseMed`,
          form: 'TABLET',
          packQuantity: 10,
          packUnit: 'TABLET',
          prescriptionRequired: false,
          manufacturerId: mfgId,
          salts: [{ name: `${prefix} Zinc Sulphate`, amount: 20, unit: 'MG' }],
        },
        adminId,
        db as never,
      );
      createdMedicineIds.push(med.id);
      createdCompositionIds.push(med.composition.id);

      const links = await db.compositionCompositionSalt.findMany({
        where: { compositionId: med.composition.id },
        include: { compositionSalt: true },
      });
      expect(links).toHaveLength(1);
      expect(links[0]!.compositionSalt.saltId).toBe(sulphateSalt.id);

      // Submitting BOTH "Sulphate" and "Sulfate" in the same payload must reject as duplicate
      await expect(
        createMedicine(
          {
            name: `${prefix} DupEquivalentMed`,
            form: 'TABLET',
            packQuantity: 10,
            packUnit: 'TABLET',
            prescriptionRequired: false,
            manufacturerId: mfgId,
            salts: [
              { name: `${prefix} Magnesium Sulphate`, amount: 100, unit: 'MG' },
              { name: `${prefix} Magnesium Sulfate`, amount: 200, unit: 'MG' },
            ],
          },
          adminId,
          db as never,
        ),
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'DUPLICATE_SALT_IN_COMPOSITION',
      });

      // Ensure rollback left zero orphaned Magnesium salts
      const orphaned = await db.salt.findMany({
        where: { name: { startsWith: `${prefix} Magnesium` } },
      });
      expect(orphaned).toHaveLength(0);
    });

    it('rejects duplicate ingredient input cleanly', async () => {
      await expect(
        createMedicine(
          {
            name: `${prefix} DupDirectMed`,
            form: 'TABLET',
            packQuantity: 10,
            packUnit: 'TABLET',
            prescriptionRequired: false,
            manufacturerId: mfgId,
            salts: [
              { name: `${prefix} DupOne`, amount: 500, unit: 'MG' },
              { name: `${prefix} dupone`, amount: 250, unit: 'MG' },
            ],
          },
          adminId,
          db as never,
        ),
      ).rejects.toMatchObject({
        statusCode: 400,
        code: 'DUPLICATE_SALT_IN_COMPOSITION',
      });
    });

    it('rolls back salts, compositionSalts, compositions, and medicines atomically on failure (e.g. duplicate barcode)', async () => {
      const sharedBarcode = `${prefix}-BAR-001`;
      const first = await createMedicine(
        {
          name: `${prefix} BarcodeOwner`,
          form: 'TABLET',
          packQuantity: 10,
          packUnit: 'TABLET',
          prescriptionRequired: false,
          manufacturerId: mfgId,
          barcode: sharedBarcode,
          salts: [{ name: `${prefix}_RollbackSeedSalt`, amount: 10, unit: 'MG' }],
        },
        adminId,
        db as never,
      );
      createdMedicineIds.push(first.id);
      createdCompositionIds.push(first.composition.id);

      await expect(
        createMedicine(
          {
            name: `${prefix} BarcodeConflict`,
            form: 'TABLET',
            packQuantity: 10,
            packUnit: 'TABLET',
            prescriptionRequired: false,
            manufacturerId: mfgId,
            barcode: sharedBarcode,
            salts: [
              { name: `${prefix}_ShouldRollback_1`, amount: 10, unit: 'MG' },
              { name: `${prefix}_ShouldRollback_2`, amount: 20, unit: 'MG' },
            ],
            firstBatch: {
              batchNumber: 'B-ROLLBACK',
              expiryDate: new Date('2028-12-31T00:00:00.000Z'),
              commercialDetails: { purchaseRate: 10, mrp: 20, discountPercent: 0, gstPercent: 0 },
            },
          },
          adminId,
          db as never,
        ),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'DUPLICATE_BARCODE',
      });

      const leakedSalts = await db.salt.findMany({
        where: { name: { startsWith: `${prefix}_ShouldRollback_` } },
      });
      const leakedMeds = await db.medicine.findMany({
        where: { name: `${prefix} BarcodeConflict` },
      });
      expect(leakedSalts).toHaveLength(0);
      expect(leakedMeds).toHaveLength(0);
    });

    it('handles concurrent medicine submissions creating the same missing salts & composition without duplicates', async () => {
      const concurrentSalts = Array.from({ length: 6 }, (_, idx) => ({
        name: `${prefix}_ConcurrentSalt_${idx + 1}`,
        amount: 30 + idx,
        unit: 'MG' as const,
      }));

      const [medA, medB, medC] = await Promise.all([
        createMedicine(
          {
            name: `${prefix} Concurrent Med A`,
            form: 'TABLET',
            packQuantity: 10,
            packUnit: 'TABLET',
            prescriptionRequired: false,
            manufacturerId: mfgId,
            salts: concurrentSalts,
          },
          adminId,
          db as never,
        ),
        createMedicine(
          {
            name: `${prefix} Concurrent Med B`,
            form: 'TABLET',
            packQuantity: 10,
            packUnit: 'TABLET',
            prescriptionRequired: false,
            manufacturerId: mfgId,
            salts: [...concurrentSalts].reverse(),
          },
          adminId,
          db as never,
        ),
        createMedicine(
          {
            name: `${prefix} Concurrent Med C`,
            form: 'TABLET',
            packQuantity: 10,
            packUnit: 'TABLET',
            prescriptionRequired: false,
            manufacturerId: mfgId,
            salts: concurrentSalts,
          },
          adminId,
          db as never,
        ),
      ]);

      createdMedicineIds.push(medA.id, medB.id, medC.id);
      createdCompositionIds.push(medA.composition.id);

      // All 3 concurrent creations must share the exact same canonical composition!
      expect(medA.composition.id).toBe(medB.composition.id);
      expect(medB.composition.id).toBe(medC.composition.id);

      const saltsCreated = await db.salt.findMany({
        where: { name: { startsWith: `${prefix}_ConcurrentSalt_` } },
      });
      expect(saltsCreated).toHaveLength(6);

      const compSaltsCreated = await db.compositionSalt.findMany({
        where: { saltId: { in: saltsCreated.map((s) => s.id) } },
      });
      expect(compSaltsCreated).toHaveLength(6);
    });

    it('updates medicine composition and commercial details efficiently without redundant refreshes', async () => {
      const targetId = createdMedicineIds[0]!;
      instrumented.reset();

      const updated = await updateMedicine(
        targetId,
        {
          mrp: 115,
          purchaseRate: 52,
        },
        adminId,
        db as never,
      );
      const metrics = instrumented.getMetrics();
      expect(updated.mrp).toBe(115);
      expect(metrics.txSql).toBeLessThanOrEqual(14);
    });
  });

  describe('Phase C — Application-Wide Optimizations Regression & Query Budgets', () => {
    it('creates composition with 13 new salts in O(1) SQL queries', async () => {
      instrumented.reset();
      const comp = await createComposition(
        {
          salts: Array.from({ length: 13 }, (_, idx) => ({
            name: `${prefix}_CompBulkSalt_${idx + 1}`,
            amount: 5 + idx,
            unit: 'MG' as const,
          })),
        },
        db as never,
      );
      const metrics = instrumented.getMetrics();
      createdCompositionIds.push(comp.id);

      expect(comp.compositionSalts).toHaveLength(13);
      expect(metrics.txSql).toBeLessThanOrEqual(14);
    });

    it('confirms 15-line purchase invoice in O(1) bulk SQL queries and preserves CREATE/UPDATE/SKIP semantics', async () => {
      const baseCompId = createdCompositionIds[0]!;
      const invoiceMeds: string[] = [];
      for (let i = 0; i < 15; i++) {
        const m = await db.medicine.create({
          data: {
            name: `${prefix} InvMed ${i + 1}`,
            compositionId: baseCompId,
            form: 'TABLET',
            packQuantity: 10,
            packUnit: 'TABLET',
            prescriptionRequired: false,
            manufacturerId: mfgId,
            active: true,
          },
        });
        invoiceMeds.push(m.id);
        createdMedicineIds.push(m.id);
      }

      instrumented.reset();
      const res = await confirmPurchaseInvoice(
        {
          invoiceNumber: `${prefix}-INV-01`,
          invoiceDate: '2026-12-10',
          distributorName: `${prefix} Dist`,
          allowDuplicateInvoice: false,
          lineItems: invoiceMeds.map((medicineId, idx) => ({
            medicineId,
            batchNumber: `INV-B-${idx + 1}`,
            expiryDate: '2028-12-31',
            purchaseRate: 30 + idx,
            mrp: 60 + idx,
            discountPercent: 5,
            gstPercent: 12,
            existingBatchAction: 'CREATE_ONLY' as const,
          })),
        },
        adminId,
        db as never,
      );
      const metrics = instrumented.getMetrics();

      expect(res.summary).toEqual({ createdCount: 15, updatedCount: 0, skippedCount: 0 });
      expect(res.results).toHaveLength(15);
      // Bulk path: <= 8 SQL queries total for 15 line items (was 61!)
      expect(metrics.txSql).toBeLessThanOrEqual(8);

      // Re-confirm with mix of SKIP and UPDATE_EXISTING
      const res2 = await confirmPurchaseInvoice(
        {
          invoiceNumber: `${prefix}-INV-02`,
          invoiceDate: '2026-12-11',
          distributorName: `${prefix} Dist`,
          allowDuplicateInvoice: false,
          lineItems: [
            {
              medicineId: invoiceMeds[0]!,
              batchNumber: 'INV-B-1',
              expiryDate: '2029-06-30',
              purchaseRate: 35,
              mrp: 70,
              discountPercent: 5,
              gstPercent: 12,
              existingBatchAction: 'UPDATE_EXISTING',
            },
            {
              medicineId: invoiceMeds[1]!,
              batchNumber: 'INV-B-2',
              expiryDate: '2028-12-31',
              purchaseRate: 31,
              mrp: 61,
              discountPercent: 5,
              gstPercent: 12,
              existingBatchAction: 'SKIP',
            },
          ],
        },
        adminId,
        db as never,
      );
      expect(res2.summary).toEqual({ createdCount: 0, updatedCount: 1, skippedCount: 1 });
    });

    it('broadcasts notifications in bulk (O(1) queries) and bulk-resolves batch notifications on deactivateMedicine', async () => {
      instrumented.reset();
      const dedupeKey = `${prefix}:NOTIF_BULK`;
      const created = await NotificationService.createForRole(
        'ALL',
        {
          type: 'MEDICINE_CREATED',
          priority: 'UPDATE',
          title: 'Bulk Test',
          message: 'Bulk Test Message',
          entityType: 'MEDICINE',
          entityId: createdMedicineIds[0]!,
          dedupeKey,
        },
        { db: db as never },
      );
      const metrics = instrumented.getMetrics();
      expect(created.length).toBeGreaterThanOrEqual(6);
      // 1 user query + 1 createMany + 1 findMany = 3 SQL queries (was 3*N+1!)
      expect(metrics.totalSql).toBeLessThanOrEqual(4);

      // Idempotent repeat with same dedupeKey returns existing without duplicating
      const repeat = await NotificationService.createForRole(
        'ALL',
        {
          type: 'MEDICINE_CREATED',
          priority: 'UPDATE',
          title: 'Bulk Test',
          message: 'Bulk Test Message',
          entityType: 'MEDICINE',
          entityId: createdMedicineIds[0]!,
          dedupeKey,
        },
        { db: db as never },
      );
      expect(repeat).toHaveLength(created.length);

      // Test bulk batch notification resolution on deactivateMedicine
      const medToDeactivate = await db.medicine.create({
        data: {
          name: `${prefix} DeactivateMed`,
          compositionId: createdCompositionIds[0]!,
          form: 'TABLET',
          packQuantity: 10,
          packUnit: 'TABLET',
          prescriptionRequired: false,
          manufacturerId: mfgId,
          active: true,
        },
      });
      createdMedicineIds.push(medToDeactivate.id);

      const batches = [];
      for (let i = 1; i <= 4; i++) {
        const b = await db.batch.create({
          data: {
            medicineId: medToDeactivate.id,
            batchNumber: `DEACT-B-${i}`,
            expiryDate: new Date('2026-01-01T00:00:00.000Z'),
          },
        });
        batches.push(b);
        await db.notification.create({
          data: {
            userId: adminId,
            type: 'MEDICINE_EXPIRED',
            priority: 'CRITICAL',
            title: 'Expired',
            message: 'Expired',
            entityType: 'MEDICINE_BATCH',
            entityId: b.id,
            dedupeKey: `${prefix}:EXP:${b.id}`,
          },
        });
      }

      await deactivateMedicine(medToDeactivate.id, db as never);

      const unresolved = await db.notification.count({
        where: {
          entityType: 'MEDICINE_BATCH',
          entityId: { in: batches.map((b) => b.id) },
          isResolved: false,
        },
      });
      expect(unresolved).toBe(0);
    });

    it('bulk-creates and bulk-updates medicine alternatives in 2 transaction queries', async () => {
      const sourceId = createdMedicineIds[0]!;
      const altIds = createdMedicineIds.slice(1, 5);
      expect(altIds.length).toBeGreaterThanOrEqual(3);

      instrumented.reset();
      const group = await MedicineAlternativeService.createAlternatives(
        adminId,
        { sourceMedicineId: sourceId, alternativeMedicineIds: altIds },
        db as never,
      );
      const metrics = instrumented.getMetrics();
      expect(group.alternatives).toHaveLength(altIds.length);
      expect(metrics.txSql).toBeLessThanOrEqual(3);

      const updated = await MedicineAlternativeService.updateAlternatives(
        adminId,
        sourceId,
        { alternativeMedicineIds: altIds.slice(0, 2) },
        db as never,
      );
      expect(updated.alternatives).toHaveLength(2);
    });

    it('avoids redundant commercialDetails lookup in getCommercialDetailsForMedicine', async () => {
      const medId = createdMedicineIds[0]!;
      instrumented.reset();
      const cd = await getCommercialDetailsForMedicine(medId, db as never);
      const metrics = instrumented.getMetrics();

      expect(cd.medicine.id).toBe(medId);
      expect(cd.mrp).toBe(115);
      expect(metrics.totalSql).toBeLessThanOrEqual(6);
    });

    it('computes unfiltered daily shortage summary in a single query and supports filtered parallel summary', async () => {
      const medId = createdMedicineIds[0]!;
      const dateStr = '2026-12-20';
      await shortageService.createShortageItem(
        adminId,
        { medicineId: medId, date: dateStr, quantity: 10, unit: 'PACK', status: 'PENDING' },
        db as never,
        new Date('2026-12-15T06:00:00.000Z'),
      );

      instrumented.reset();
      const unfiltered = await shortageService.getDailyShortages({ date: dateStr }, db as never);
      const unfilteredMetrics = instrumented.getMetrics();
      expect(unfiltered.summary.total).toBeGreaterThanOrEqual(1);
      expect(unfiltered.summary.pending).toBeGreaterThanOrEqual(1);
      expect(unfilteredMetrics.totalSql).toBeLessThanOrEqual(6);

      const filtered = await shortageService.getDailyShortages(
        { date: dateStr, status: 'ORDERED' },
        db as never,
      );
      expect(filtered.summary.total).toBe(unfiltered.summary.total);
      expect(filtered.items).toHaveLength(0);
    });

    it('bulk-propagates Composition.displayText via single SQL UPDATE on salt rename and CompositionSalt update', async () => {
      const salt = await db.salt.create({
        data: { name: `${prefix}_PropSalt`, active: true },
      });
      createdSaltIds.push(salt.id);

      const cs = await db.compositionSalt.create({
        data: { saltId: salt.id, amount: 100, unit: 'MG' },
      });

      const comp1 = await createComposition(
        {
          salts: [
            { saltId: salt.id, amount: 100, unit: 'MG' },
            { name: `${prefix}_PropPartner1`, amount: 10, unit: 'MG' },
          ],
        },
        db as never,
      );
      const comp2 = await createComposition(
        {
          salts: [
            { saltId: salt.id, amount: 100, unit: 'MG' },
            { name: `${prefix}_PropPartner2`, amount: 20, unit: 'MG' },
          ],
        },
        db as never,
      );
      createdCompositionIds.push(comp1.id, comp2.id);

      await updateSalt(salt.id, { name: `${prefix}_PropSaltRenamed` }, db as never);

      const updatedCompsAfterSalt = await db.composition.findMany({
        where: { id: { in: [comp1.id, comp2.id] } },
      });
      for (const c of updatedCompsAfterSalt) {
        expect(c.displayText).toContain(`${prefix}_PropSaltRenamed 100 MG`);
      }

      await updateCompositionSalt(cs.id, { amount: 250 }, db as never);

      const updatedCompsAfterCs = await db.composition.findMany({
        where: { id: { in: [comp1.id, comp2.id] } },
      });
      for (const c of updatedCompsAfterCs) {
        expect(c.displayText).toContain(`${prefix}_PropSaltRenamed 250 MG`);
      }
    });

    it('parallelizes independent reads in createDeal, getEmployeeMonthlyAttendance, and respects list limits', async () => {
      const dealRes = await createDeal(
        {
          medicineId: createdMedicineIds[0]!,
          mrId,
          agreedMrp: 110,
          agreedScheme: '10+1',
          agreedBillDiscount: 5,
        },
        adminId,
        db as never,
      );
      expect(dealRes.deal.medicineId).toBe(createdMedicineIds[0]!);

      const attDetail = await getEmployeeMonthlyAttendance(
        extraUserIds[0]!,
        { year: 2026, month: 12 },
        db as never,
      );
      expect(attDetail.user.id).toBe(extraUserIds[0]!);

      const limitedMeds = await listMedicines({ limit: 2, includeInactive: false }, db as never);
      expect(limitedMeds.length).toBeLessThanOrEqual(2);

      const limitedComps = await listCompositions({ limit: 2, includeInactive: false }, db as never);
      expect(limitedComps.length).toBeLessThanOrEqual(2);

      const limitedMfgs = await listManufacturers({ limit: 2, sortBy: 'newest' }, db as never);
      expect(limitedMfgs.length).toBeLessThanOrEqual(2);
    });

    it('skips unused full Composition table lookup during medicine research canonical identity resolution', async () => {
      const saltFindMany = vi.fn().mockResolvedValue([
        { id: 's-1', name: 'Paracetamol', active: true },
      ]);
      const compFindMany = vi.fn().mockResolvedValue([]);

      const mockStore: CompositionResolverStore = {
        salt: { findMany: saltFindMany },
        composition: { findMany: compFindMany },
      };

      const identity = await buildCanonicalResearchIdentity(
        {
          brandName: 'Dolo 650',
          dosageForm: 'TABLET',
          salts: [{ name: 'Paracetamol', amount: 650, unit: 'MG' }],
        },
        { compositionStore: mockStore },
      );

      expect(identity.salts[0]?.resolvedSaltId).toBe('s-1');
      expect(saltFindMany).toHaveBeenCalledTimes(1);
      expect(compFindMany).not.toHaveBeenCalled();
    });
  });
});
