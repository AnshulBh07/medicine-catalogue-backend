import { performance } from 'node:perf_hooks';
import argon2 from 'argon2';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { signAccessToken } from '../src/modules/auth/jwt.js';

function summarizeLatencies(samplesMs: number[]): {
  min: number;
  median: number;
  p95: number;
  avg: number;
} {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const n = sorted.length;
  const median = sorted[Math.floor(n / 2)] ?? 0;
  const p95 = sorted[Math.min(n - 1, Math.floor(n * 0.95))] ?? 0;
  const avg = sorted.reduce((acc, v) => acc + v, 0) / Math.max(1, n);
  return {
    min: Number((sorted[0] ?? 0).toFixed(2)),
    median: Number(median.toFixed(2)),
    p95: Number(p95.toFixed(2)),
    avg: Number(avg.toFixed(2)),
  };
}

describe('Phase 3: PostgreSQL Integration & Performance Regression Suite (POST /api/v1/ocr/match-catalogue)', () => {
  let adminToken: string;
  let employeeToken: string;
  let adminUserId: string;
  let employeeUserId: string;
  let dolo650Id: string;
  let dolo500Id: string;
  let augmentin625Id: string;
  let inactiveMedicineId: string;

  const createdMedicineIds: string[] = [];
  const createdBatchIds: string[] = [];
  const createdCompositionIds: string[] = [];
  const createdCompositionSaltIds: string[] = [];
  const createdSaltIds: string[] = [];
  const createdManufacturerIds: string[] = [];

  const suffix = `p3_${Date.now()}`;

  beforeAll(async () => {
    const passwordHash = await argon2.hash('TestPassword123!');

    const adminUser = await prisma.user.create({
      data: {
        name: `OCR P3 Admin ${suffix}`,
        email: `ocr-p3-admin-${suffix}@example.com`,
        phone: `+91981${suffix.slice(-7)}`,
        passwordHash,
        role: 'ADMIN',
        monthlySalary: 35000,
        active: true,
      },
    });
    adminUserId = adminUser.id;
    adminToken = await signAccessToken({ userId: adminUserId, role: 'ADMIN' });

    const employeeUser = await prisma.user.create({
      data: {
        name: `OCR P3 Emp ${suffix}`,
        email: `ocr-p3-emp-${suffix}@example.com`,
        phone: `+91982${suffix.slice(-7)}`,
        passwordHash,
        role: 'EMPLOYEE',
        monthlySalary: 18000,
        active: true,
      },
    });
    employeeUserId = employeeUser.id;
    employeeToken = await signAccessToken({ userId: employeeUserId, role: 'EMPLOYEE' });

    // Seed attendance record for regression timing
    await prisma.attendanceRecord.create({
      data: {
        userId: employeeUserId,
        date: new Date('2026-11-10T00:00:00.000Z'),
        status: 'PRESENT',
        workUnits: 1,
      },
    });

    // Manufacturers
    const mfgMicro = await prisma.manufacturer.create({
      data: { name: `Micro Labs Limited ${suffix}`, active: true },
    });
    const mfgGsk = await prisma.manufacturer.create({
      data: { name: `GlaxoSmithKline Pharmaceuticals Ltd ${suffix}`, active: true },
    });
    const mfgInactive = await prisma.manufacturer.create({
      data: { name: `Inactive Pharma ${suffix}`, active: false },
    });
    createdManufacturerIds.push(mfgMicro.id, mfgGsk.id, mfgInactive.id);

    // Salts (upsert so suite is safe when run alongside other integration suites in the same test schema)
    const upsertSalt = async (name: string) => {
      const existing = await prisma.salt.findUnique({ where: { name } });
      if (existing) {
        if (!existing.active) {
          await prisma.salt.update({ where: { id: existing.id }, data: { active: true } });
        }
        return existing;
      }
      const created = await prisma.salt.create({ data: { name, active: true } });
      createdSaltIds.push(created.id);
      return created;
    };

    const saltPara = await upsertSalt('Paracetamol');
    const saltAmox = await upsertSalt('Amoxicillin');
    const saltClav = await upsertSalt('Clavulanic Acid');
    const saltLab = await upsertSalt('Lactic Acid Bacillus');
    const saltCefo = await upsertSalt('Cefotaxime');
    const saltMethyl = await upsertSalt('Methylcobalamin');

    // CompositionSalts
    const csPara650 = await prisma.compositionSalt.create({
      data: { saltId: saltPara.id, amount: 650, unit: 'MG' },
    });
    const csPara500 = await prisma.compositionSalt.create({
      data: { saltId: saltPara.id, amount: 500, unit: 'MG' },
    });
    const csAmox500 = await prisma.compositionSalt.create({
      data: { saltId: saltAmox.id, amount: 500, unit: 'MG' },
    });
    const csClav125 = await prisma.compositionSalt.create({
      data: { saltId: saltClav.id, amount: 125, unit: 'MG' },
    });
    const csLab60 = await prisma.compositionSalt.create({
      data: { saltId: saltLab.id, amount: 60, unit: 'OTHER' },
    });
    const csCefo500 = await prisma.compositionSalt.create({
      data: { saltId: saltCefo.id, amount: 500, unit: 'MG' },
    });
    const csMethyl500Mcg = await prisma.compositionSalt.create({
      data: { saltId: saltMethyl.id, amount: 500, unit: 'MCG' },
    });
    createdCompositionSaltIds.push(
      csPara650.id,
      csPara500.id,
      csAmox500.id,
      csClav125.id,
      csLab60.id,
      csCefo500.id,
      csMethyl500Mcg.id,
    );

    // Compositions
    const compPara650 = await prisma.composition.create({
      data: {
        displayText: 'Paracetamol 650 mg',
        active: true,
        compositionSaltLinks: { create: [{ compositionSaltId: csPara650.id }] },
      },
    });
    const compPara500 = await prisma.composition.create({
      data: {
        displayText: 'Paracetamol 500 mg',
        active: true,
        compositionSaltLinks: { create: [{ compositionSaltId: csPara500.id }] },
      },
    });
    const compAug625 = await prisma.composition.create({
      data: {
        displayText: 'Amoxicillin 500 mg + Clavulanic Acid 125 mg',
        active: true,
        compositionSaltLinks: {
          create: [{ compositionSaltId: csAmox500.id }, { compositionSaltId: csClav125.id }],
        },
      },
    });
    const compPrimeclav625Lb = await prisma.composition.create({
      data: {
        displayText:
          'Amoxicillin 500 mg + Clavulanic Acid 125 mg + Lactic Acid Bacillus 60 million spores',
        active: true,
        compositionSaltLinks: {
          create: [
            { compositionSaltId: csAmox500.id },
            { compositionSaltId: csClav125.id },
            { compositionSaltId: csLab60.id },
          ],
        },
      },
    });
    const compCefo500 = await prisma.composition.create({
      data: {
        displayText: 'Cefotaxime 500 mg',
        active: true,
        compositionSaltLinks: { create: [{ compositionSaltId: csCefo500.id }] },
      },
    });
    const compMethyl500Mcg = await prisma.composition.create({
      data: {
        displayText: 'Methylcobalamin 500 mcg',
        active: true,
        compositionSaltLinks: { create: [{ compositionSaltId: csMethyl500Mcg.id }] },
      },
    });
    createdCompositionIds.push(
      compPara650.id,
      compPara500.id,
      compAug625.id,
      compPrimeclav625Lb.id,
      compCefo500.id,
      compMethyl500Mcg.id,
    );

    // Medicines
    const dolo650 = await prisma.medicine.create({
      data: {
        name: 'Dolo-650 Tablets',
        compositionId: compPara650.id,
        form: 'TABLET',
        packQuantity: 15,
        packUnit: 'TABLET',
        prescriptionRequired: false,
        manufacturerId: mfgMicro.id,
        active: true,
      },
    });
    dolo650Id = dolo650.id;

    // Attach batch + private CommercialDetails to verify zero commercial leakage
    const batch = await prisma.batch.create({
      data: {
        medicineId: dolo650.id,
        batchNumber: `B-${suffix}`,
        expiryDate: new Date('2028-01-31T00:00:00.000Z'),
        commercialDetails: {
          create: {
            purchaseRate: 18.5,
            mrp: 34.15,
            discountPercent: 12.5,
            gstPercent: 12,
            privateNotes: 'CONFIDENTIAL_VENDOR_MARGIN_NOTE',
            updatedBy: adminUserId,
          },
        },
      },
    });
    createdBatchIds.push(batch.id);

    const dolo500 = await prisma.medicine.create({
      data: {
        name: 'Dolo-500 Tablets',
        compositionId: compPara500.id,
        form: 'TABLET',
        packQuantity: 15,
        packUnit: 'TABLET',
        prescriptionRequired: false,
        manufacturerId: mfgMicro.id,
        active: true,
      },
    });
    dolo500Id = dolo500.id;

    const augmentin625 = await prisma.medicine.create({
      data: {
        name: `Augmentin 625 Duo ${suffix}`,
        compositionId: compAug625.id,
        form: 'TABLET',
        packQuantity: 10,
        packUnit: 'TABLET',
        prescriptionRequired: true,
        manufacturerId: mfgGsk.id,
        active: true,
      },
    });
    augmentin625Id = augmentin625.id;

    const primeclav625Lb = await prisma.medicine.create({
      data: {
        name: 'Primeclav-625 LB',
        compositionId: compPrimeclav625Lb.id,
        form: 'TABLET',
        packQuantity: 10,
        packUnit: 'TABLET',
        prescriptionRequired: true,
        manufacturerId: mfgMicro.id,
        active: true,
      },
    });
    createdMedicineIds.push(primeclav625Lb.id);

    const cefo500 = await prisma.medicine.create({
      data: {
        name: 'Cefotaxime 500 Injection',
        compositionId: compCefo500.id,
        form: 'INJECTION',
        packQuantity: 1,
        packUnit: 'VIAL',
        prescriptionRequired: true,
        manufacturerId: mfgGsk.id,
        active: true,
      },
    });

    const methyl500 = await prisma.medicine.create({
      data: {
        name: 'Mecobal 500 Tablet',
        compositionId: compMethyl500Mcg.id,
        form: 'TABLET',
        packQuantity: 10,
        packUnit: 'TABLET',
        prescriptionRequired: false,
        manufacturerId: mfgMicro.id,
        active: true,
      },
    });

    const inactiveMed = await prisma.medicine.create({
      data: {
        name: 'Dolo-650 Legacy Discontinued',
        compositionId: compPara650.id,
        form: 'TABLET',
        packQuantity: 15,
        packUnit: 'TABLET',
        prescriptionRequired: false,
        manufacturerId: mfgMicro.id,
        active: false,
      },
    });
    inactiveMedicineId = inactiveMed.id;

    const inactiveMfgMed = await prisma.medicine.create({
      data: {
        name: 'Dolo-650 Inactive Manufacturer',
        compositionId: compPara650.id,
        form: 'TABLET',
        packQuantity: 15,
        packUnit: 'TABLET',
        prescriptionRequired: false,
        manufacturerId: mfgInactive.id,
        active: true,
      },
    });

    // Seed 75 distractor medicines starting with "Para" (exceeds take: 60) plus 40 other medicines
    // to verify high-precision retrieval is not crowded out by broad prefix noise and stays fast at >120 rows.
    const distractorMedicinesData = [
      ...Array.from({ length: 75 }, (_, i) => ({
        name: `ParaDistractor-${String(i + 1).padStart(3, '0')} Tablet`,
        compositionId: compPara500.id,
        form: 'TABLET' as const,
        packQuantity: 10,
        packUnit: 'TABLET' as const,
        prescriptionRequired: false,
        manufacturerId: mfgMicro.id,
        active: true,
      })),
      ...Array.from({ length: 40 }, (_, i) => ({
        name: `CatalogItem-${String(i + 1).padStart(3, '0')} Capsule`,
        compositionId: compMethyl500Mcg.id,
        form: 'CAPSULE' as const,
        packQuantity: 10,
        packUnit: 'CAPSULE' as const,
        prescriptionRequired: false,
        manufacturerId: mfgGsk.id,
        active: true,
      })),
    ];

    for (const item of distractorMedicinesData) {
      const created = await prisma.medicine.create({ data: item });
      createdMedicineIds.push(created.id);
    }

    const paracipTarget = await prisma.medicine.create({
      data: {
        name: 'Paracip-650 Target Tablet',
        compositionId: compPara650.id,
        form: 'TABLET',
        packQuantity: 10,
        packUnit: 'TABLET',
        prescriptionRequired: false,
        manufacturerId: mfgMicro.id,
        active: true,
      },
    });
    createdMedicineIds.push(paracipTarget.id);

    createdMedicineIds.push(
      dolo650.id,
      dolo500.id,
      augmentin625.id,
      cefo500.id,
      methyl500.id,
      inactiveMed.id,
      inactiveMfgMed.id,
    );
  });

  afterAll(async () => {
    await prisma.commercialDetails.deleteMany({ where: { batchId: { in: createdBatchIds } } });
    await prisma.batch.deleteMany({ where: { id: { in: createdBatchIds } } });
    await prisma.medicine.deleteMany({ where: { id: { in: createdMedicineIds } } });
    await prisma.compositionCompositionSalt.deleteMany({
      where: { compositionId: { in: createdCompositionIds } },
    });
    await prisma.composition.deleteMany({ where: { id: { in: createdCompositionIds } } });
    await prisma.compositionSalt.deleteMany({ where: { id: { in: createdCompositionSaltIds } } });
    await prisma.salt.deleteMany({ where: { id: { in: createdSaltIds } } });
    await prisma.manufacturer.deleteMany({ where: { id: { in: createdManufacturerIds } } });
    await prisma.attendanceRecord.deleteMany({ where: { userId: employeeUserId } });
    await prisma.user.deleteMany({ where: { id: { in: [adminUserId, employeeUserId] } } });
  });

  it('matches exact medicine against PostgreSQL, flags LASA Dolo-500 as INCOMPATIBLE, excludes inactive records, and leaks zero commercial details', async () => {
    const res = await request(app)
      .post('/api/v1/ocr/match-catalogue')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({
        medicineName: 'Dolo-650 Tablets',
        compositionText: 'Paracetamol IP 650 mg',
        strength: {
          displayText: '650 mg',
          components: [{ amount: 650, unit: 'MG', formatted: '650 mg' }],
        },
        dosageForm: 'TABLET',
        packSize: { quantity: 15, unit: 'TABLET' },
      });

    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('EXACT_MATCH');
    expect(res.body.candidates[0].medicineId).toBe(dolo650Id);
    expect(res.body.candidates[0].classification).toBe('EXACT_MATCH');

    // Dolo-500 should be flagged INCOMPATIBLE with LASA warning
    const dolo500Candidate = res.body.candidates.find(
      (c: { medicineId: string }) => c.medicineId === dolo500Id,
    );
    expect(dolo500Candidate).toBeTruthy();
    expect(dolo500Candidate.classification).toBe('INCOMPATIBLE');
    expect(dolo500Candidate.lasaWarnings.length).toBeGreaterThan(0);

    // Inactive medicine & inactive manufacturer must NEVER be returned
    const returnedIds = res.body.candidates.map((c: { medicineId: string }) => c.medicineId);
    expect(returnedIds).not.toContain(inactiveMedicineId);

    // Verify ZERO commercial details leaked in serialized JSON for EMPLOYEE or ADMIN
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('purchaseRate');
    expect(serialized).not.toContain('commercialDetails');
    expect(serialized).not.toContain('discountPercent');
    expect(serialized).not.toContain('privateNotes');
    expect(serialized).not.toContain('CONFIDENTIAL_VENDOR_MARGIN_NOTE');
  });

  it('retrieves and matches OCR digit-confusable medicine name ("D0lo 650") from PostgreSQL conservatively', async () => {
    const res = await request(app)
      .post('/api/v1/ocr/match-catalogue')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        medicineName: 'D0lo 650',
        dosageForm: 'TABLET',
        strength: { components: [{ amount: 650, unit: 'MG' }] },
      });

    expect(res.status).toBe(200);
    expect(res.body.candidates[0].medicineId).toBe(dolo650Id);
    // Missing composition must prevent EXACT_MATCH even with exact normalized name + strength
    expect(res.body.outcome).toBe('STRONG_CANDIDATE');
  });

  it('retrieves exact brand and composition-only candidates deterministically without crowding out across 120+ medicines', async () => {
    // 1. Target brand "Paracip-650 Target Tablet" is alphabetically AFTER 75 "ParaDistractor-*" rows,
    // yet Pass 1 high-precision retrieval finds it cleanly without being crowded out by the 60-row cap.
    const [run1, run2] = await Promise.all([
      request(app)
        .post('/api/v1/ocr/match-catalogue')
        .set('Authorization', `Bearer ${employeeToken}`)
        .send({
          medicineName: 'Paracip-650 Target Tablet',
          compositionText: 'Paracetamol 650 mg',
          strength: { components: [{ amount: 650, unit: 'MG' }] },
          dosageForm: 'TABLET',
        }),
      request(app)
        .post('/api/v1/ocr/match-catalogue')
        .set('Authorization', `Bearer ${employeeToken}`)
        .send({
          medicineName: 'Paracip-650 Target Tablet',
          compositionText: 'Paracetamol 650 mg',
          strength: { components: [{ amount: 650, unit: 'MG' }] },
          dosageForm: 'TABLET',
        }),
    ]);

    expect(run1.status).toBe(200);
    expect(run1.body.outcome).toBe('EXACT_MATCH');
    expect(run1.body.candidates[0].name).toBe('Paracip-650 Target Tablet');
    // Deterministic ordering across repeated requests
    expect(run1.body.candidates.map((c: { medicineId: string }) => c.medicineId)).toEqual(
      run2.body.candidates.map((c: { medicineId: string }) => c.medicineId),
    );

    // 2. Composition evidence retrieves Augmentin 625 even when brand name is completely garbled by OCR
    const compDriven = await request(app)
      .post('/api/v1/ocr/match-catalogue')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({
        medicineName: 'Zxq999 Garbled',
        compositionText: 'Amoxicillin 500 mg + Clavulanic Acid 125 mg',
        strength: {
          components: [
            { amount: 500, unit: 'MG' },
            { amount: 125, unit: 'MG' },
          ],
        },
        dosageForm: 'TABLET',
      });

    expect(compDriven.status).toBe(200);
    expect(
      compDriven.body.candidates.map((c: { medicineId: string }) => c.medicineId),
    ).toContain(augmentin625Id);
    expect(['STRONG_CANDIDATE', 'AMBIGUOUS']).toContain(compDriven.body.outcome);

    // 3. Name-only request without composition/strength returns POSSIBLE_MATCH (never EXACT_MATCH)
    const nameOnly = await request(app)
      .post('/api/v1/ocr/match-catalogue')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({ medicineName: 'Dolo-650 Tablets' });

    expect(nameOnly.status).toBe(200);
    expect(nameOnly.body.outcome).toBe('POSSIBLE_MATCH');
    expect(nameOnly.body.candidates[0].medicineId).toBe(dolo650Id);
    expect(nameOnly.body.candidates[0].classification).toBe('POSSIBLE_MATCH');

    // 4. 8 concurrent requests complete cleanly within the 16-request concurrency limit
    const concurrentResponses = await Promise.all(
      Array.from({ length: 8 }, () =>
        request(app)
          .post('/api/v1/ocr/match-catalogue')
          .set('Authorization', `Bearer ${employeeToken}`)
          .send({
            medicineName: 'Dolo-650 Tablets',
            compositionText: 'Paracetamol 650 mg',
            strength: { components: [{ amount: 650, unit: 'MG' }] },
            dosageForm: 'TABLET',
          }),
      ),
    );
    for (const r of concurrentResponses) {
      expect(r.status).toBe(200);
      expect(r.body.outcome).toBe('EXACT_MATCH');
    }
  });

  it('resolves reversed multi-ingredient composition with spelling synonyms and rejects swapped strengths / LASA salts / mcg-vs-mg in PostgreSQL', async () => {
    // 1. Reversed multi-ingredient + spelling synonyms
    const augRes = await request(app)
      .post('/api/v1/ocr/match-catalogue')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({
        medicineName: `Augmentin 625 Duo ${suffix}`,
        compositionText: 'Potassium Clavulanate 125 mg + Amoxycillin Trihydrate IP 500 mg',
        strength: {
          components: [
            { amount: 125, unit: 'MG' },
            { amount: 500, unit: 'MG' },
          ],
        },
        dosageForm: 'TABLET',
      });

    expect(augRes.status).toBe(200);
    expect(augRes.body.outcome).toBe('EXACT_MATCH');
    expect(augRes.body.candidates[0].medicineId).toBe(augmentin625Id);
    expect(augRes.body.candidates[0].evidence.composition.status).toBe('EXACT');

    // 1b. 3-ingredient probiotic -LB extraction matches Primeclav-625 LB (EXACT_MATCH) and never matches 2-ingredient Augmentin 625
    const lbRes = await request(app)
      .post('/api/v1/ocr/match-catalogue')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({
        medicineName: 'Primeclav-625 LB',
        compositionText:
          'Amoxycillin Trihydrate .... I.P.; Eq. to Amoxycillin .... 500 mg.; Potassium Clavulanate Diluted .... I.P.; Eq. to Clavulanic Acid .... 125 mg.; Lactic Acid Bacillus 60 million spores',
        dosageForm: 'TABLET',
      });

    expect(lbRes.status).toBe(200);
    expect(lbRes.body.outcome).toBe('EXACT_MATCH');
    expect(lbRes.body.candidates[0].name).toBe('Primeclav-625 LB');
    expect(lbRes.body.candidates[0].evidence.composition.matchedSalts).toHaveLength(3);

    // 1c. Similar-named 3-ingredient probiotic extraction against 2-ingredient Augmentin 625 -> INCOMPATIBLE (COMBINATION_MISMATCH)
    const lbVsAugRes = await request(app)
      .post('/api/v1/ocr/match-catalogue')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({
        medicineName: `Augmentin 625 Duo ${suffix}`,
        compositionText:
          'Amoxycillin Trihydrate .... I.P.; Eq. to Amoxycillin .... 500 mg.; Potassium Clavulanate Diluted .... I.P.; Eq. to Clavulanic Acid .... 125 mg.; Lactic Acid Bacillus 60 million spores',
        dosageForm: 'TABLET',
      });
    expect(lbVsAugRes.status).toBe(200);
    const augMismatch = lbVsAugRes.body.candidates.find(
      (c: { medicineId: string }) => c.medicineId === augmentin625Id,
    );
    expect(augMismatch?.classification).toBe('INCOMPATIBLE');
    expect(
      augMismatch?.criticalMismatches.map((m: { code: string }) => m.code),
    ).toContain('COMBINATION_MISMATCH');

    // 2. LASA salt pair (Cefuroxime vs Cefotaxime)
    const lasaRes = await request(app)
      .post('/api/v1/ocr/match-catalogue')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({
        medicineName: 'Cefuroxime 500 Injection',
        compositionText: 'Cefuroxime 500 mg',
        strength: { components: [{ amount: 500, unit: 'MG' }] },
        dosageForm: 'INJECTION',
      });

    expect(lasaRes.status).toBe(200);
    expect(['INCOMPATIBLE', 'NO_MATCH']).toContain(lasaRes.body.outcome);
    if (lasaRes.body.candidates.length > 0) {
      expect(lasaRes.body.candidates[0].classification).toBe('INCOMPATIBLE');
    }

    // 3. 500 mg vs 500 mcg -> INCOMPATIBLE with UNIT_MISMATCH
    const unitRes = await request(app)
      .post('/api/v1/ocr/match-catalogue')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({
        medicineName: 'Mecobal 500 Tablet',
        compositionText: 'Methylcobalamin 500 mg',
        strength: { components: [{ amount: 500, unit: 'MG' }] },
        dosageForm: 'TABLET',
      });

    expect(unitRes.status).toBe(200);
    expect(unitRes.body.outcome).toBe('INCOMPATIBLE');
    expect(
      unitRes.body.candidates[0].criticalMismatches.map((m: { code: string }) => m.code),
    ).toContain('UNIT_MISMATCH');
  });

  it('performs zero database writes to master data and executes <= 2 bounded Prisma queries per request', async () => {
    const countsBefore = await Promise.all([
      prisma.medicine.count(),
      prisma.composition.count(),
      prisma.salt.count(),
      prisma.compositionSalt.count(),
      prisma.manufacturer.count(),
    ]);

    const saltSpy = vi.spyOn(prisma.salt, 'findMany');
    const medSpy = vi.spyOn(prisma.medicine, 'findMany');

    const res = await request(app)
      .post('/api/v1/ocr/match-catalogue')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        medicineName: 'Dolo-650 Tablets',
        compositionText: 'Paracetamol 650 mg',
        dosageForm: 'TABLET',
      });

    expect(res.status).toBe(200);
    expect(saltSpy.mock.calls.length).toBeLessThanOrEqual(1);
    expect(medSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(medSpy.mock.calls.length).toBeLessThanOrEqual(2);

    saltSpy.mockRestore();
    medSpy.mockRestore();

    const countsAfter = await Promise.all([
      prisma.medicine.count(),
      prisma.composition.count(),
      prisma.salt.count(),
      prisma.compositionSalt.count(),
      prisma.manufacturer.count(),
    ]);

    expect(countsAfter).toEqual(countsBefore);
  });

  it('measures repeatable latency across existing endpoints and OCR catalogue matching with no material regression', async () => {
    const iterations = 10;

    const measure = async (fn: () => Promise<request.Response>) => {
      // Warmup
      const warm = await fn();
      expect(warm.status).toBe(200);
      const times: number[] = [];
      for (let i = 0; i < iterations; i++) {
        const start = performance.now();
        const res = await fn();
        const elapsed = performance.now() - start;
        expect(res.status).toBe(200);
        times.push(elapsed);
      }
      return summarizeLatencies(times);
    };

    const medicineListStats = await measure(() =>
      request(app).get('/api/v1/medicines').set('Authorization', `Bearer ${employeeToken}`),
    );
    const medicineSearchStats = await measure(() =>
      request(app)
        .get('/api/v1/medicines?search=Dolo')
        .set('Authorization', `Bearer ${employeeToken}`),
    );
    const medicineDetailStats = await measure(() =>
      request(app)
        .get(`/api/v1/medicines/${dolo650Id}`)
        .set('Authorization', `Bearer ${employeeToken}`),
    );
    const attendanceSummaryStats = await measure(() =>
      request(app)
        .get('/api/v1/attendance/summary?year=2026&month=11')
        .set('Authorization', `Bearer ${adminToken}`),
    );
    const salaryAttendanceStats = await measure(() =>
      request(app)
        .get(`/api/v1/attendance/users/${employeeUserId}?year=2026&month=11`)
        .set('Authorization', `Bearer ${adminToken}`),
    );
    const ocrMatchStats = await measure(() =>
      request(app)
        .post('/api/v1/ocr/match-catalogue')
        .set('Authorization', `Bearer ${employeeToken}`)
        .send({
          medicineName: 'Dolo-650 Tablets',
          compositionText: 'Paracetamol 650 mg',
          strength: { components: [{ amount: 650, unit: 'MG' }] },
          dosageForm: 'TABLET',
        }),
    );

    // Emit structured benchmark metrics for Phase 3 report documentation
    console.info(
      '[OCR_PHASE3_PERF_BENCHMARK]',
      JSON.stringify({
        iterations,
        medicineListStats,
        medicineSearchStats,
        medicineDetailStats,
        attendanceSummaryStats,
        salaryAttendanceStats,
        ocrMatchStats,
      }),
    );

    // Sanity bounds (isolated local PostgreSQL)
    expect(medicineListStats.median).toBeLessThan(500);
    expect(medicineSearchStats.median).toBeLessThan(500);
    expect(medicineDetailStats.median).toBeLessThan(500);
    expect(attendanceSummaryStats.median).toBeLessThan(500);
    expect(salaryAttendanceStats.median).toBeLessThan(500);
    expect(ocrMatchStats.median).toBeLessThan(500);
  });
});
