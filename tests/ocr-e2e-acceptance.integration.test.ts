import argon2 from 'argon2';
import sharp from 'sharp';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app.js';
import { prisma } from '../src/lib/prisma.js';
import { signAccessToken } from '../src/modules/auth/jwt.js';
import {
  ocrAiExtractionService,
  type AssistedOcrExtractionResponse,
} from '../src/modules/ocr/ocr-ai-extraction.service.js';
import { r2StorageService } from '../src/services/storage/r2.service.js';

describe('Phase F: Backend End-to-End OCR Acceptance & Persistence Verification', () => {
  const runSuffix = `phasef-${Date.now()}`;
  const createdMedicineIds: string[] = [];
  const createdUserIds: string[] = [];
  const createdManufacturerIds: string[] = [];
  const createdSaltIds: string[] = [];
  const createdCompositionIds: string[] = [];

  let adminToken = '';
  let employeeToken = '';

  async function createSmallJpegBase64(): Promise<string> {
    const buf = await sharp({
      create: {
        width: 120,
        height: 80,
        channels: 3,
        background: { r: 245, g: 248, b: 250 },
      },
    })
      .jpeg({ quality: 80 })
      .toBuffer();
    return buf.toString('base64');
  }

  beforeAll(async () => {
    const passwordHash = await argon2.hash('PhaseF-Test-Pass-123!');
    const adminUser = await prisma.user.create({
      data: {
        name: `PhaseF Admin ${runSuffix}`,
        email: `admin-${runSuffix}@example.com`,
        passwordHash,
        role: 'ADMIN',
        active: true,
      },
    });
    const employeeUser = await prisma.user.create({
      data: {
        name: `PhaseF Employee ${runSuffix}`,
        email: `emp-${runSuffix}@example.com`,
        passwordHash,
        role: 'EMPLOYEE',
        active: true,
      },
    });
    createdUserIds.push(adminUser.id, employeeUser.id);

    adminToken = await signAccessToken({ userId: adminUser.id, role: 'ADMIN' });
    employeeToken = await signAccessToken({ userId: employeeUser.id, role: 'EMPLOYEE' });
  });

  afterAll(async () => {
    vi.restoreAllMocks();

    // Clean up all isolated Phase F test data safely in FK order
    if (createdMedicineIds.length > 0) {
      await prisma.notification.deleteMany({
        where: { entityId: { in: createdMedicineIds } },
      });
      const batches = await prisma.batch.findMany({
        where: { medicineId: { in: createdMedicineIds } },
        select: { id: true },
      });
      const batchIds = batches.map((b) => b.id);
      if (batchIds.length > 0) {
        await prisma.commercialDetails.deleteMany({ where: { batchId: { in: batchIds } } });
        await prisma.batch.deleteMany({ where: { id: { in: batchIds } } });
      }
      await prisma.medicine.deleteMany({ where: { id: { in: createdMedicineIds } } });
    }

    if (createdCompositionIds.length > 0) {
      await prisma.compositionCompositionSalt.deleteMany({
        where: { compositionId: { in: createdCompositionIds } },
      });
      await prisma.composition.deleteMany({ where: { id: { in: createdCompositionIds } } });
    }

    if (createdSaltIds.length > 0) {
      await prisma.compositionSalt.deleteMany({ where: { saltId: { in: createdSaltIds } } });
      await prisma.salt.deleteMany({ where: { id: { in: createdSaltIds } } });
    }

    if (createdManufacturerIds.length > 0) {
      await prisma.manufacturer.deleteMany({ where: { id: { in: createdManufacturerIds } } });
    }

    if (createdUserIds.length > 0) {
      await prisma.notification.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
  });

  it('1. POST /api/v1/ocr/extract-assisted and /match-catalogue perform ZERO medicine DB writes and ZERO R2 uploads', async () => {
    const beforeMedicineCount = await prisma.medicine.count();
    const r2Spy = vi.spyOn(r2StorageService, 'getS3Client');
    const mockAssistedResponse: AssistedOcrExtractionResponse = {
      extractionMethod: 'AI_ASSISTED',
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      promptVersion: '1.0.0',
      photosProcessed: 1,
      durationMs: 120,
      attempts: 1,
      extracted: {
        medicineName: {
          value: `PhaseF-Primeclav-${runSuffix}`,
          supportingText: `PhaseF-Primeclav-${runSuffix}`,
          sourceImageIndex: 0,
          certainty: 'CLEAR',
          ambiguityNote: null,
        },
        compositionText: {
          value: 'Amoxycillin 500 mg + Clavulanic Acid 125 mg',
          supportingText: 'Amoxycillin 500 mg + Clavulanic Acid 125 mg',
          sourceImageIndex: 0,
          certainty: 'CLEAR',
          ambiguityNote: null,
        },
        ingredients: [
          {
            rawText: 'Amoxycillin 500 mg',
            name: 'Amoxycillin',
            strengthText: '500 mg',
            amount: 500,
            unit: 'mg',
            isEquivalentExpression: false,
            sourceImageIndex: 0,
          },
          {
            rawText: 'Clavulanic Acid 125 mg',
            name: 'Clavulanic Acid',
            strengthText: '125 mg',
            amount: 125,
            unit: 'mg',
            isEquivalentExpression: false,
            sourceImageIndex: 0,
          },
        ],
        ingredientCount: 2,
        strength: {
          value: {
            displayText: '500 mg + 125 mg',
            components: [
              { amount: 500, unit: 'MG', rawUnit: 'mg', perAmount: null, perUnit: null, rawPerUnit: null, formatted: '500 mg' },
              { amount: 125, unit: 'MG', rawUnit: 'mg', perAmount: null, perUnit: null, rawPerUnit: null, formatted: '125 mg' },
            ],
          },
          supportingText: '500 mg + 125 mg',
          sourceImageIndex: 0,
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
          supportingText: '10 Tablets',
          sourceImageIndex: 0,
          certainty: 'CLEAR',
          ambiguityNote: null,
        },
        packUnit: {
          value: { unit: 'TABLET', rawUnit: 'Tablets' },
          supportingText: '10 Tablets',
          sourceImageIndex: 0,
          certainty: 'CLEAR',
          ambiguityNote: null,
        },
        batchNumber: {
          value: 'PF2601A',
          supportingText: 'B.No. PF2601A',
          sourceImageIndex: 0,
          certainty: 'CLEAR',
          ambiguityNote: null,
        },
        manufacturingDate: {
          value: { year: 2026, month: 7, day: null, precision: 'MONTH_YEAR', normalized: '2026-07', rawText: '07/2026' },
          supportingText: 'MFG 07/2026',
          sourceImageIndex: 0,
          certainty: 'CLEAR',
          ambiguityNote: null,
        },
        expiryDate: {
          value: { year: 2028, month: 6, day: null, precision: 'MONTH_YEAR', normalized: '2028-06', rawText: '06/2028' },
          supportingText: 'EXP 06/2028',
          sourceImageIndex: 0,
          certainty: 'CLEAR',
          ambiguityNote: null,
        },
        mrp: {
          value: { amount: 257, currency: 'INR', currencySymbol: '₹', priceBasis: 'PER_PACK', priceBasisText: 'Per 10 Tablets', formatted: '₹257.00' },
          supportingText: 'MRP Rs. 257.00',
          sourceImageIndex: 0,
          certainty: 'CLEAR',
          ambiguityNote: null,
        },
        manufacturer: {
          value: `PhaseF Pharma Labs ${runSuffix}`,
          supportingText: `Mfd. by: PhaseF Pharma Labs ${runSuffix}`,
          sourceImageIndex: 0,
          certainty: 'CLEAR',
          ambiguityNote: null,
        },
        marketer: {
          value: `PhaseF Marketer Corp ${runSuffix}`,
          supportingText: `Mkt. by: PhaseF Marketer Corp ${runSuffix}`,
          sourceImageIndex: 0,
          certainty: 'CLEAR',
          ambiguityNote: null,
        },
      },
      validationErrors: [],
      ambiguities: [],
      conflicts: [],
      missingFields: [],
      fieldsExtractedCount: 12,
      status: 'EXTRACTED',
      privacyNotice: 'Images processed in memory only.',
    };

    const extractSpy = vi
      .spyOn(ocrAiExtractionService, 'extractMedicineAssisted')
      .mockResolvedValueOnce(mockAssistedResponse);

    const base64Image = await createSmallJpegBase64();
    const extractRes = await request(app)
      .post('/api/v1/ocr/extract-assisted')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        consentGranted: true,
        images: [{ base64: base64Image, mimeType: 'image/jpeg', label: 'Front Packaging' }],
      });

    expect(extractRes.status).toBe(200);
    expect(extractRes.body.model).toBe('gemini-3.5-flash-lite');
    expect(extractSpy).toHaveBeenCalledTimes(1);

    // Catalogue matching read-only lookup
    const matchRes = await request(app)
      .post('/api/v1/ocr/match-catalogue')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        medicineName: `PhaseF-Primeclav-${runSuffix}`,
        compositionText: 'Amoxycillin 500 mg + Clavulanic Acid 125 mg',
        dosageForm: 'TABLET',
        packSize: { quantity: 10, unit: 'TABLET' },
      });

    expect(matchRes.status).toBe(200);
    expect(matchRes.body.outcome).toBeDefined();

    // ZERO DB medicine writes and ZERO R2 uploads!
    expect(await prisma.medicine.count()).toBe(beforeMedicineCount);
    expect(r2Spy).not.toHaveBeenCalled();
  });

  it('2. EMPLOYEE is blocked with HTTP 403 on POST /api/v1/medicines even when submitting valid confirmed OCR payload', async () => {
    const beforeCount = await prisma.medicine.count();

    const res = await request(app)
      .post('/api/v1/medicines')
      .set('Authorization', `Bearer ${employeeToken}`)
      .send({
        name: `Unauthorized-Med-${runSuffix}`,
        form: 'TABLET',
        packQuantity: 10,
        packUnit: 'TABLET',
        prescriptionRequired: true,
        manufacturerName: `Unauthorized Mfg ${runSuffix}`,
        salts: [{ name: `UnauthorizedSalt-${runSuffix}`, amount: 500, unit: 'MG' }],
        firstBatch: {
          batchNumber: 'UNAUTH-01',
          manufacturingDate: '2026-07-01',
          expiryDate: '2028-06-01',
          commercialDetails: { mrp: 257 },
        },
        commercialDetails: { mrp: 257 },
      });

    expect(res.status).toBe(403);
    expect(await prisma.medicine.count()).toBe(beforeCount);
  });

  it('3. ADMIN explicit Save persists exact pharmacist-confirmed OCR values in PostgreSQL without corrupting records on subsequent failed save', async () => {
    const medName = `PhaseF-Confirmed-${runSuffix}`;
    const mfgName = `PhaseF-Mfg-${runSuffix}`;
    const salt1Name = `PhaseF-Amoxycillin-${runSuffix}`;
    const salt2Name = `PhaseF-Clavulanate-${runSuffix}`;
    const uniqueBarcode = `890${String(Date.now()).slice(-10)}`;

    const saveRes = await request(app)
      .post('/api/v1/medicines')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: medName,
        form: 'TABLET',
        packQuantity: 10,
        packUnit: 'TABLET',
        barcode: uniqueBarcode,
        prescriptionRequired: true,
        manufacturerName: mfgName,
        salts: [
          { name: salt1Name, amount: 500, unit: 'MG' },
          { name: salt2Name, amount: 125, unit: 'MG' },
        ],
        firstBatch: {
          batchNumber: 'PF2607A',
          manufacturingDate: '2026-07-01',
          expiryDate: '2028-06-01',
          commercialDetails: {
            mrp: 257,
            purchaseRate: 0,
            discountPercent: 0,
            gstPercent: 0,
          },
        },
        commercialDetails: {
          mrp: 257,
          purchaseRate: 0,
          discountPercent: 0,
          gstPercent: 0,
        },
      });

    expect(saveRes.status).toBe(201);
    const createdId = saveRes.body.medicine.id as string;
    createdMedicineIds.push(createdId);

    // Inspect actual persisted PostgreSQL record
    const persisted = await prisma.medicine.findUnique({
      where: { id: createdId },
      include: {
        manufacturer: true,
        composition: {
          include: {
            compositionSaltLinks: {
              include: {
                compositionSalt: { include: { salt: true } },
              },
            },
          },
        },
        batches: {
          include: { commercialDetails: true },
        },
      },
    });

    expect(persisted).not.toBeNull();
    expect(persisted!.name).toBe(medName);
    expect(persisted!.form).toBe('TABLET');
    expect(Number(persisted!.packQuantity)).toBe(10);
    expect(persisted!.packUnit).toBe('TABLET');
    expect(persisted!.manufacturer.name).toBe(mfgName);
    expect(persisted!.batches).toHaveLength(1);
    expect(persisted!.batches[0].batchNumber).toBe('PF2607A');
    expect(Number(persisted!.batches[0].commercialDetails?.mrp)).toBe(257);

    createdManufacturerIds.push(persisted!.manufacturerId);
    createdCompositionIds.push(persisted!.compositionId);
    for (const link of persisted!.composition.compositionSaltLinks) {
      createdSaltIds.push(link.compositionSalt.saltId);
    }

    // Failed save (duplicate barcode -> 409 / validation failure -> 400) must NOT corrupt existing record
    const dupRes = await request(app)
      .post('/api/v1/medicines')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: `Duplicate-Barcode-Med-${runSuffix}`,
        form: 'TABLET',
        packQuantity: 10,
        packUnit: 'TABLET',
        barcode: uniqueBarcode,
        prescriptionRequired: false,
        manufacturerId: persisted!.manufacturerId,
        compositionId: persisted!.compositionId,
        firstBatch: {
          batchNumber: 'DUP-01',
          manufacturingDate: '2026-07-01',
          expiryDate: '2028-06-01',
          commercialDetails: { mrp: 100 },
        },
        commercialDetails: { mrp: 100 },
      });

    expect(dupRes.status).toBe(409);

    // Invalid date ordering (expiry before manufacturing -> 400)
    const badDateRes = await request(app)
      .post('/api/v1/medicines')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: `Bad-Date-Med-${runSuffix}`,
        form: 'TABLET',
        packQuantity: 10,
        packUnit: 'TABLET',
        prescriptionRequired: false,
        manufacturerId: persisted!.manufacturerId,
        compositionId: persisted!.compositionId,
        firstBatch: {
          batchNumber: 'BAD-DATE-01',
          manufacturingDate: '2028-07-01',
          expiryDate: '2026-06-01',
          commercialDetails: { mrp: 100 },
        },
        commercialDetails: { mrp: 100 },
      });

    expect(badDateRes.status).toBe(400);

    // Verify original persisted medicine record is completely untouched
    const reloaded = await prisma.medicine.findUnique({
      where: { id: createdId },
      include: { batches: true },
    });
    expect(reloaded?.name).toBe(medName);
    expect(reloaded?.batches).toHaveLength(1);
    expect(reloaded?.batches[0].batchNumber).toBe('PF2607A');
  });
});
