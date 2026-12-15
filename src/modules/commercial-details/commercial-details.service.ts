import { Prisma, type Batch, type CommercialDetails, type Medicine, type User } from '@prisma/client/index';
import { AppError } from '../../common/errors/app-error.js';
import { prisma } from '../../lib/prisma.js';
import {
  getLatestBatchForMedicine,
  getLatestBatchWithCommercialDetailsForMedicine,
} from '../batches/batch.service.js';
import type { CreateCommercialDetailsInput, UpdateCommercialDetailsInput } from './commercial-details.schemas.js';

type MedicineReference = Pick<Medicine, 'id' | 'name'>;
type BatchReference = Pick<Batch, 'id' | 'batchNumber' | 'manufacturingDate' | 'expiryDate'>;
type UserReference = Pick<User, 'id' | 'name'>;

type CommercialDetailsRecord = CommercialDetails & {
  batch: BatchReference & { medicine: MedicineReference };
  updatedByUser: UserReference;
};

export type PublicCommercialDetails = {
  id: string;
  batchId: string;
  batch: BatchReference;
  medicine: MedicineReference;
  purchaseRate: number;
  mrp: number;
  discountPercent: number;
  gstPercent: number;
  scheme: Prisma.JsonValue | null;
  privateNotes: string | null;
  updatedAt: Date;
  updatedBy: UserReference;
};

const commercialDetailsInclude = {
  batch: {
    select: {
      id: true,
      batchNumber: true,
      manufacturingDate: true,
      expiryDate: true,
      medicine: { select: { id: true, name: true } },
    },
  },
  updatedByUser: { select: { id: true, name: true } },
} as const;

export type CommercialDetailsStore = typeof prisma;

const commercialDetailsNotFound = (): AppError =>
  new AppError(404, 'COMMERCIAL_DETAILS_NOT_FOUND', 'CommercialDetails not found');

const batchNotFound = (): AppError =>
  new AppError(404, 'BATCH_NOT_FOUND', 'Batch not found');

const medicineNotFound = (): AppError =>
  new AppError(404, 'MEDICINE_NOT_FOUND', 'Medicine not found');

const duplicateCommercialDetails = (): AppError =>
  new AppError(409, 'COMMERCIAL_DETAILS_ALREADY_EXISTS', 'CommercialDetails already exists for this batch');

const toPrismaScheme = (
  scheme: Prisma.InputJsonValue | null | undefined,
): Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput | undefined => {
  if (scheme === undefined) return undefined;
  return scheme === null ? Prisma.DbNull : scheme;
};

const toPublicCommercialDetails = (details: CommercialDetailsRecord): PublicCommercialDetails => ({
  id: details.id,
  batchId: details.batchId,
  batch: {
    id: details.batch.id,
    batchNumber: details.batch.batchNumber,
    manufacturingDate: details.batch.manufacturingDate,
    expiryDate: details.batch.expiryDate,
  },
  medicine: details.batch.medicine,
  purchaseRate: Number(details.purchaseRate),
  mrp: Number(details.mrp),
  discountPercent: Number(details.discountPercent),
  gstPercent: Number(details.gstPercent ?? 0),
  scheme: details.scheme,
  privateNotes: details.privateNotes,
  updatedAt: details.updatedAt,
  updatedBy: details.updatedByUser,
});

export const getCommercialDetails = async (
  batchId: string,
  db: CommercialDetailsStore = prisma,
): Promise<PublicCommercialDetails> => {
  const [batch, details] = await Promise.all([
    db.batch.findUnique({
      where: { id: batchId },
      select: { id: true },
    }),
    db.commercialDetails.findUnique({
      where: { batchId },
      include: commercialDetailsInclude,
    }),
  ]);
  if (!batch) throw batchNotFound();
  if (!details) throw commercialDetailsNotFound();
  return toPublicCommercialDetails(details);
};

export const createCommercialDetails = async (
  batchId: string,
  input: CreateCommercialDetailsInput,
  updatedBy: string,
  db: CommercialDetailsStore = prisma,
): Promise<PublicCommercialDetails> => {
  const [batch, existing] = await Promise.all([
    db.batch.findUnique({
      where: { id: batchId },
      select: { id: true },
    }),
    db.commercialDetails.findUnique({
      where: { batchId },
      select: { id: true },
    }),
  ]);
  if (!batch) throw batchNotFound();
  if (existing) throw duplicateCommercialDetails();

  try {
    const details = await db.commercialDetails.create({
      data: {
        batchId,
        purchaseRate: input.purchaseRate,
        mrp: input.mrp,
        discountPercent: input.discountPercent,
        gstPercent: input.gstPercent ?? 0,
        scheme: toPrismaScheme(input.scheme ?? null) ?? Prisma.DbNull,
        privateNotes: input.privateNotes ?? null,
        updatedBy,
      },
      include: commercialDetailsInclude,
    });
    return toPublicCommercialDetails(details);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw duplicateCommercialDetails();
    }
    throw error;
  }
};

export const updateCommercialDetails = async (
  batchId: string,
  input: UpdateCommercialDetailsInput,
  updatedBy: string,
  db: CommercialDetailsStore = prisma,
): Promise<PublicCommercialDetails> => {
  const existing = await db.commercialDetails.findUnique({
    where: { batchId },
    select: { id: true },
  });
  if (!existing) throw commercialDetailsNotFound();

  const schemeValue = toPrismaScheme(input.scheme);

  const details = await db.commercialDetails.update({
    where: { batchId },
    data: {
      ...(input.purchaseRate === undefined ? {} : { purchaseRate: input.purchaseRate }),
      ...(input.mrp === undefined ? {} : { mrp: input.mrp }),
      ...(input.discountPercent === undefined ? {} : { discountPercent: input.discountPercent }),
      ...(input.gstPercent === undefined ? {} : { gstPercent: input.gstPercent }),
      ...(schemeValue === undefined ? {} : { scheme: schemeValue }),
      ...(input.privateNotes === undefined ? {} : { privateNotes: input.privateNotes }),
      updatedBy,
    },
    include: commercialDetailsInclude,
  });
  return toPublicCommercialDetails(details);
};

export const getCommercialDetailsForMedicine = async (
  medicineId: string,
  db = prisma,
): Promise<PublicCommercialDetails> => {
  const [medicine, latestBatch] = await Promise.all([
    db.medicine.findUnique({
      where: { id: medicineId },
      select: { id: true, name: true },
    }),
    getLatestBatchWithCommercialDetailsForMedicine(medicineId, db),
  ]);
  if (!medicine) throw medicineNotFound();

  if (!latestBatch || !latestBatch.commercialDetails) {
    throw commercialDetailsNotFound();
  }

  const cd = latestBatch.commercialDetails;
  return toPublicCommercialDetails({
    ...cd,
    batch: {
      id: latestBatch.id,
      batchNumber: latestBatch.batchNumber,
      manufacturingDate: latestBatch.manufacturingDate,
      expiryDate: latestBatch.expiryDate,
      medicine: {
        id: latestBatch.medicine?.id ?? medicine.id,
        name: latestBatch.medicine?.name ?? medicine.name,
      },
    },
  });
};

export const createCommercialDetailsForMedicine = async (
  medicineId: string,
  input: CreateCommercialDetailsInput,
  updatedBy: string,
  db = prisma,
): Promise<PublicCommercialDetails> => {
  const medicine = await db.medicine.findUnique({
    where: { id: medicineId },
    select: { id: true, name: true },
  });
  if (!medicine) throw medicineNotFound();

  return (db as unknown as typeof prisma).$transaction(async (tx) => {
    let latestBatch = await getLatestBatchForMedicine(medicineId, tx);

    if (!latestBatch) {
      const now = new Date();
      const mfgDateUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
      const expiryDateUtc = new Date(Date.UTC(now.getUTCFullYear() + 2, now.getUTCMonth(), now.getUTCDate()));
      try {
        latestBatch = await tx.batch.create({
          data: {
            medicineId,
            batchNumber: 'BATCH-001',
            manufacturingDate: mfgDateUtc,
            expiryDate: expiryDateUtc,
          },
          include: {
            medicine: { select: { id: true, name: true, active: true } },
            commercialDetails: {
              include: {
                updatedByUser: { select: { id: true, name: true } },
              },
            },
          },
        });
      } catch (error) {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          throw duplicateCommercialDetails();
        }
        throw error;
      }
    }

    if (latestBatch.commercialDetails) {
      throw duplicateCommercialDetails();
    }

    try {
      const details = await tx.commercialDetails.create({
        data: {
          batchId: latestBatch.id,
          purchaseRate: input.purchaseRate,
          mrp: input.mrp,
          discountPercent: input.discountPercent,
          gstPercent: input.gstPercent ?? 0,
          scheme: toPrismaScheme(input.scheme ?? null) ?? Prisma.DbNull,
          privateNotes: input.privateNotes ?? null,
          updatedBy,
        },
        include: commercialDetailsInclude,
      });

      return toPublicCommercialDetails(details);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw duplicateCommercialDetails();
      }
      throw error;
    }
  });
};

export const updateCommercialDetailsForMedicine = async (
  medicineId: string,
  input: UpdateCommercialDetailsInput,
  updatedBy: string,
  db = prisma,
): Promise<PublicCommercialDetails> => {
  const medicine = await db.medicine.findUnique({
    where: { id: medicineId },
    select: { id: true, name: true },
  });
  if (!medicine) throw medicineNotFound();

  return (db as unknown as typeof prisma).$transaction(async (tx) => {
    const latestBatch = await getLatestBatchWithCommercialDetailsForMedicine(medicineId, tx);

    if (!latestBatch) {
      throw commercialDetailsNotFound();
    }

    const schemeValue = toPrismaScheme(input.scheme);

    if (latestBatch.commercialDetails) {
      const details = await tx.commercialDetails.update({
        where: { batchId: latestBatch.id },
        data: {
          ...(input.purchaseRate === undefined ? {} : { purchaseRate: input.purchaseRate }),
          ...(input.mrp === undefined ? {} : { mrp: input.mrp }),
          ...(input.discountPercent === undefined ? {} : { discountPercent: input.discountPercent }),
          ...(input.gstPercent === undefined ? {} : { gstPercent: input.gstPercent }),
          ...(schemeValue === undefined ? {} : { scheme: schemeValue }),
          ...(input.privateNotes === undefined ? {} : { privateNotes: input.privateNotes }),
          updatedBy,
        },
        include: commercialDetailsInclude,
      });
      return toPublicCommercialDetails(details);
    }

    if (input.mrp === undefined) {
      throw commercialDetailsNotFound();
    }

    const details = await tx.commercialDetails.create({
      data: {
        batchId: latestBatch.id,
        purchaseRate: input.purchaseRate ?? 0,
        mrp: input.mrp,
        discountPercent: input.discountPercent ?? 0,
        gstPercent: input.gstPercent ?? 0,
        scheme: schemeValue ?? Prisma.DbNull,
        privateNotes: input.privateNotes ?? null,
        updatedBy,
      },
      include: commercialDetailsInclude,
    });
    return toPublicCommercialDetails(details);
  });
};
