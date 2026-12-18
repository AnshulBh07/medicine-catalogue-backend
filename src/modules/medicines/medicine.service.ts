import { Prisma, type Batch, type CommercialDetails, type Composition, type Manufacturer, type Medicine, type MR, type User } from '@prisma/client/index';
import { calculateCommercialMetrics } from '../../common/commercial.utils.js';
import { AppError } from '../../common/errors/app-error.js';
import {
  calculateTotalUnits,
  isMissingStripPackagingColumnError,
  isStripBasedForm,
  LEGACY_MEDICINE_SCALAR_SELECT,
} from '../../common/packaging.utils.js';
import { logger } from '../../lib/logger.js';
import { prisma } from '../../lib/prisma.js';
import { r2StorageService } from '../../services/storage/r2.service.js';
import { NotificationService } from '../notifications/notification.service.js';
import {
  getLatestBatchForMedicine,
  getLatestBatchWithCommercialDetailsForMedicine,
} from '../batches/batch.service.js';
import { resolveOrCreateCompositionFromSaltsBulk } from '../compositions/composition-resolution.service.js';
import type {
  CreateMedicineInput,
  ListMedicinesInput,
  MedicineSortField,
  SortOrder,
  UpdateMedicineInput,
} from './medicine.schemas.js';

const MEDICINE_TX_OPTIONS = {
  maxWait: 5_000,
  timeout: 10_000,
} as const;

type CompositionReference = Pick<Composition, 'id' | 'displayText'>;
type ManufacturerReference = Pick<Manufacturer, 'id' | 'name'>;
type MrReference = Pick<MR, 'id' | 'name' | 'company' | 'phone'>;
type UserReference = Pick<User, 'id' | 'name'>;

type CommercialDetailsSummary = Pick<
  CommercialDetails,
  'id' | 'batchId' | 'purchaseRate' | 'mrp' | 'discountPercent' | 'gstPercent' | 'scheme' | 'updatedAt'
> & {
  updatedByUser?: UserReference;
  privateNotes?: string | null;
};

type BatchWithCommercial = Batch & {
  commercialDetails: CommercialDetailsSummary | null;
};

type MedicineRecord = Omit<Medicine, 'stripsPerPack' | 'unitsPerStrip'> & {
  stripsPerPack?: number | null;
  unitsPerStrip?: number | null;
  composition: CompositionReference;
  manufacturer: ManufacturerReference;
  mr: MrReference | null;
  batches: BatchWithCommercial[];
};

export type PublicMedicine = {
  id: string;
  name: string;
  composition: CompositionReference;
  form: Medicine['form'];
  packQuantity: number;
  packUnit: Medicine['packUnit'];
  stripsPerPack: number | null;
  unitsPerStrip: number | null;
  totalUnits: number | null;
  shortDescription: string | null;
  imageUrl: string | null;
  uses: string | null;
  recommendedAgeGroup: string | null;
  directions: string | null;
  warnings: string | null;
  storageInstructions: string | null;
  barcode: string | null;
  prescriptionRequired: boolean;
  manufacturer: ManufacturerReference;
  mr: MrReference | null;
  active: boolean;
  mrp: number | null;
  createdAt: Date;
  updatedAt: Date;
};

const medicineInclude = {
  composition: { select: { id: true, displayText: true } },
  manufacturer: { select: { id: true, name: true } },
  mr: { select: { id: true, name: true, company: true, phone: true } },
  batches: {
    orderBy: { createdAt: 'desc' as const },
    take: 20,
    include: {
      commercialDetails: {
        select: {
          id: true,
          batchId: true,
          purchaseRate: true,
          mrp: true,
          discountPercent: true,
          gstPercent: true,
          scheme: true,
          updatedAt: true,
        },
      },
    },
  },
} as const;

const legacyMedicineSelect = {
  ...LEGACY_MEDICINE_SCALAR_SELECT,
  ...medicineInclude,
} as const;

let hasLoggedMissingStripColumnsWarning = false;

const logMissingStripColumnsFallback = (operation: string, error: unknown): void => {
  if (hasLoggedMissingStripColumnsWarning) return;
  hasLoggedMissingStripColumnsWarning = true;
  logger.warn(
    { err: error, operation },
    'Medicine strip packaging columns (stripsPerPack/unitsPerStrip) are missing in the database; falling back to legacy Medicine column selection. Run `npm run prisma:migrate:prod` to apply migration 20261218000000_packaging_strip_fields_and_ci_salt_uniqueness.',
  );
};

const missingStripColumnsWriteError = (): AppError =>
  new AppError(
    503,
    'SCHEMA_MIGRATION_REQUIRED',
    'Strip packaging fields cannot be saved until the pending database migration is applied',
  );

type ReferenceStore = {
  composition: {
    findUnique(args: {
      where: { id: string };
      select: { id: true; displayText: true; active: true };
    }): PromiseLike<Pick<Composition, 'id' | 'displayText' | 'active'> | null>;
  };
  manufacturer: {
    findUnique(args: {
      where: { id: string };
      select: { id: true; name: true; active: true };
    }): PromiseLike<Pick<Manufacturer, 'id' | 'name' | 'active'> | null>;
  };
  mR: {
    findUnique(args: {
      where: { id: string };
      select: { id: true; name: true; company: true; phone: true; active: true };
    }): PromiseLike<Pick<MR, 'id' | 'name' | 'company' | 'phone' | 'active'> | null>;
  };
};

export interface MedicineStore extends ReferenceStore {
  medicine: {
    findMany(args: {
      where: {
        active?: boolean;
        name?: { contains: string; mode: 'insensitive' };
        form?: Medicine['form'];
        manufacturerId?: string;
        mrId?: string;
        composition?: {
          compositionSaltLinks?: {
            some?: {
              compositionSalt?: {
                saltId?: string;
              };
            };
          };
        };
        batches?: {
          some?: {
            commercialDetails?: {
              mrp?: {
                gte?: number;
                lte?: number;
              };
            };
          };
        };
      };
      include: typeof medicineInclude;
      orderBy?:
        | { name?: 'asc' | 'desc' }
        | { packQuantity?: 'asc' | 'desc' }
        | { createdAt?: 'asc' | 'desc' }
        | { updatedAt?: 'asc' | 'desc' }
        | Record<string, unknown>;
      take?: number;
    }): PromiseLike<MedicineRecord[]>;
    findUnique(args: {
      where: { id: string };
      include: typeof medicineInclude;
    }): PromiseLike<MedicineRecord | null>;
    create(args: {
      data: {
        name: string;
        compositionId: string;
        form: Medicine['form'];
        packQuantity: number;
        packUnit: Medicine['packUnit'];
        stripsPerPack: number | null;
        unitsPerStrip: number | null;
        shortDescription: string | null;
        imageUrl: string | null;
        uses: string | null;
        recommendedAgeGroup: string | null;
        directions: string | null;
        warnings: string | null;
        storageInstructions: string | null;
        barcode: string | null;
        prescriptionRequired: boolean;
        manufacturerId: string;
        mrId: string | null;
        active: true;
      };
      include: typeof medicineInclude;
    }): PromiseLike<MedicineRecord>;
    update(args: {
      where: { id: string };
      data: Partial<{
        name: string;
        compositionId: string;
        form: Medicine['form'];
        packQuantity: number;
        packUnit: Medicine['packUnit'];
        stripsPerPack: number | null;
        unitsPerStrip: number | null;
        shortDescription: string | null;
        imageUrl: string | null;
        uses: string | null;
        recommendedAgeGroup: string | null;
        directions: string | null;
        warnings: string | null;
        storageInstructions: string | null;
        barcode: string | null;
        prescriptionRequired: boolean;
        manufacturerId: string;
        mrId: string | null;
        active: boolean;
      }>;
      include: typeof medicineInclude;
    }): PromiseLike<MedicineRecord>;
  };
}

/**
 * Consistent active-batch selection strategy aligned with getLatestBatchWithCommercialDetailsForMedicine:
 * prefers the batch carrying CommercialDetails with the newest commercialDetails.updatedAt
 * (tie-breaking by batch.createdAt desc), falling back to the newest batch by createdAt.
 */
export const selectActiveCommercialBatch = (
  batches: readonly BatchWithCommercial[] | undefined,
): BatchWithCommercial | null => {
  if (!batches || batches.length === 0) return null;
  const withCommercial = batches.filter((b) => b.commercialDetails !== null);
  if (withCommercial.length === 0) {
    return batches[0] ?? null;
  }
  const sorted = [...withCommercial].sort((a, b) => {
    const updA = a.commercialDetails?.updatedAt ? new Date(a.commercialDetails.updatedAt).getTime() : 0;
    const updB = b.commercialDetails?.updatedAt ? new Date(b.commercialDetails.updatedAt).getTime() : 0;
    if (updA !== updB) return updB - updA;
    const crtA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const crtB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    return crtB - crtA;
  });
  return sorted[0] ?? null;
};

const toPublicMedicine = (medicine: MedicineRecord): PublicMedicine => {
  const activeBatch = selectActiveCommercialBatch(medicine.batches);
  const commDetails = activeBatch?.commercialDetails || null;
  const stripsPerPack = medicine.stripsPerPack ?? null;
  const unitsPerStrip = medicine.unitsPerStrip ?? null;
  const totalUnits = calculateTotalUnits(stripsPerPack, unitsPerStrip);

  return {
    id: medicine.id,
    name: medicine.name,
    composition: medicine.composition,
    form: medicine.form,
    packQuantity: totalUnits ?? Number(medicine.packQuantity),
    packUnit: medicine.packUnit,
    stripsPerPack,
    unitsPerStrip,
    totalUnits,
    shortDescription: medicine.shortDescription,
    imageUrl: medicine.imageUrl,
    uses: medicine.uses,
    recommendedAgeGroup: medicine.recommendedAgeGroup,
    directions: medicine.directions,
    warnings: medicine.warnings,
    storageInstructions: medicine.storageInstructions,
    barcode: medicine.barcode,
    prescriptionRequired: medicine.prescriptionRequired,
    manufacturer: medicine.manufacturer,
    mr: medicine.mr,
    active: medicine.active,
    mrp: commDetails ? Number(commDetails.mrp) : null,
    createdAt: medicine.createdAt,
    updatedAt: medicine.updatedAt,
  };
};

const medicineNotFound = (): AppError =>
  new AppError(404, 'MEDICINE_NOT_FOUND', 'Medicine not found');

const referenceNotFound = (reference: string): AppError =>
  new AppError(404, `${reference.toUpperCase()}_NOT_FOUND`, `${reference} not found`);

const inactiveReference = (reference: string): AppError =>
  new AppError(409, `INACTIVE_${reference.toUpperCase()}`, `${reference} must be active`);

const getOrderBy = (
  sortBy: MedicineSortField = 'name',
  sortOrder: SortOrder = 'asc',
) => {
  switch (sortBy) {
    case 'packQuantity':
      return { packQuantity: sortOrder };
    case 'createdAt':
      return { createdAt: sortOrder };
    case 'updatedAt':
      return { updatedAt: sortOrder };
    case 'name':
    default:
      return { name: sortOrder };
  }
};

const getMedicineMarginPercent = (medicine: MedicineRecord): number | null => {
  const activeBatch = selectActiveCommercialBatch(medicine.batches);
  const comm = activeBatch?.commercialDetails ?? null;
  if (!comm) {
    return null;
  }

  const metrics = calculateCommercialMetrics(
    Number(comm.purchaseRate),
    Number(comm.mrp),
    Number(comm.discountPercent ?? 0),
    comm.scheme,
    Number(comm.gstPercent ?? 0),
  );

  return typeof metrics.marginPercent === 'number' && Number.isFinite(metrics.marginPercent)
    ? metrics.marginPercent
    : null;
};

export const listMedicines = async (
  input: ListMedicinesInput,
  db: MedicineStore = prisma,
): Promise<PublicMedicine[]> => {
  const minPrice = input.minPrice ?? input.minMrp;
  const maxPrice = input.maxPrice ?? input.maxMrp;
  const sortBy = input.sortBy ?? 'name';
  const sortOrder = input.sortOrder ?? 'asc';

  const canApplyDbTake =
    input.limit !== undefined &&
    minPrice === undefined &&
    maxPrice === undefined &&
    sortBy !== 'mrp' &&
    sortBy !== 'margin';

  const where = {
    ...(input.includeInactive ? {} : { active: true }),
    ...(input.search
      ? {
          OR: [
            { name: { contains: input.search, mode: 'insensitive' as const } },
            { manufacturer: { name: { contains: input.search, mode: 'insensitive' as const } } },
            { composition: { displayText: { contains: input.search, mode: 'insensitive' as const } } },
          ],
        }
      : {}),
    ...(input.form ? { form: input.form } : {}),
    ...(input.manufacturerId ? { manufacturerId: input.manufacturerId } : {}),
    ...(input.mrId ? { mrId: input.mrId } : {}),
    ...(input.saltId
      ? {
          composition: {
            compositionSaltLinks: {
              some: {
                compositionSalt: {
                  saltId: input.saltId,
                },
              },
            },
          },
        }
      : {}),
  };
  const orderBy = getOrderBy(sortBy, sortOrder);
  const takeArg = canApplyDbTake ? { take: input.limit } : {};

  let medicines: MedicineRecord[];
  try {
    medicines = await db.medicine.findMany({
      where,
      include: medicineInclude,
      orderBy,
      ...takeArg,
    });
  } catch (error) {
    if (!isMissingStripPackagingColumnError(error)) {
      throw error;
    }
    logMissingStripColumnsFallback('listMedicines', error);
    medicines = await (
      db.medicine.findMany as unknown as (args: {
        where: typeof where;
        select: typeof legacyMedicineSelect;
        orderBy: typeof orderBy;
        take?: number;
      }) => PromiseLike<MedicineRecord[]>
    )({
      where,
      select: legacyMedicineSelect,
      orderBy,
      ...takeArg,
    });
  }

  let entries = medicines.map((medicine) => ({
    medicine: toPublicMedicine(medicine),
    marginPercent: getMedicineMarginPercent(medicine),
  }));

  if (minPrice !== undefined || maxPrice !== undefined) {
    entries = entries.filter(({ medicine }) => {
      if (medicine.mrp === null) return false;
      if (minPrice !== undefined && medicine.mrp < minPrice) return false;
      if (maxPrice !== undefined && medicine.mrp > maxPrice) return false;
      return true;
    });
  }

  if (sortBy === 'mrp') {
    entries.sort((a, b) => {
      if (a.medicine.mrp === null && b.medicine.mrp === null) return 0;
      if (a.medicine.mrp === null) return 1;
      if (b.medicine.mrp === null) return -1;
      return sortOrder === 'desc'
        ? b.medicine.mrp - a.medicine.mrp
        : a.medicine.mrp - b.medicine.mrp;
    });
  } else if (sortBy === 'margin') {
    entries.sort((a, b) => {
      if (a.marginPercent === null && b.marginPercent === null) {
        return a.medicine.name.localeCompare(b.medicine.name);
      }
      if (a.marginPercent === null) return 1;
      if (b.marginPercent === null) return -1;
      if (a.marginPercent !== b.marginPercent) {
        return sortOrder === 'desc'
          ? b.marginPercent - a.marginPercent
          : a.marginPercent - b.marginPercent;
      }
      return a.medicine.name.localeCompare(b.medicine.name);
    });
  }

  const sliced = input.limit !== undefined && !canApplyDbTake ? entries.slice(0, input.limit) : entries;
  return sliced.map(({ medicine }) => medicine);
};

export const getMedicine = async (
  id: string,
  includeInactive: boolean,
  db: MedicineStore = prisma,
): Promise<PublicMedicine> => {
  let medicine: MedicineRecord | null;
  try {
    medicine = await db.medicine.findUnique({ where: { id }, include: medicineInclude });
  } catch (error) {
    if (!isMissingStripPackagingColumnError(error)) {
      throw error;
    }
    logMissingStripColumnsFallback('getMedicine', error);
    medicine = await (
      db.medicine.findUnique as unknown as (args: {
        where: { id: string };
        select: typeof legacyMedicineSelect;
      }) => PromiseLike<MedicineRecord | null>
    )({
      where: { id },
      select: legacyMedicineSelect,
    });
  }
  if (!medicine || (!includeInactive && !medicine.active)) throw medicineNotFound();
  return toPublicMedicine(medicine);
};

const resolveManufacturer = async (
  tx: Prisma.TransactionClient,
  input: { manufacturerId?: string; manufacturerName?: string },
): Promise<ManufacturerReference> => {
  const rawName = input.manufacturerName?.trim();

  if (input.manufacturerId) {
    const manufacturer = await tx.manufacturer.findUnique({
      where: { id: input.manufacturerId },
      select: { id: true, name: true, active: true },
    });
    if (manufacturer) {
      if (!manufacturer.active) throw inactiveReference('manufacturer');
      if (!rawName || manufacturer.name.toLowerCase() === rawName.toLowerCase()) {
        return { id: manufacturer.id, name: manufacturer.name };
      }
    } else if (!rawName) {
      throw referenceNotFound('manufacturer');
    }
  }

  if (rawName) {
    const existing = await tx.manufacturer.findFirst({
      where: { name: { equals: rawName, mode: 'insensitive' } },
      select: { id: true, name: true, active: true },
    });

    if (existing) {
      if (!existing.active) {
        throw inactiveReference('manufacturer');
      }
      return { id: existing.id, name: existing.name };
    }

    // Use ON CONFLICT DO NOTHING (createManyAndReturn / createMany skipDuplicates) to avoid
    // aborting the PostgreSQL transaction (SQLSTATE 25P02) on concurrent inserts of the same name.
    const mfgDelegate = tx.manufacturer as typeof tx.manufacturer & {
      createManyAndReturn?: (args: {
        data: Array<{ name: string; active: true }>;
        skipDuplicates: true;
        select: { id: true; name: true; active: true };
      }) => Promise<Array<{ id: string; name: string; active: boolean }>>;
    };

    if (typeof mfgDelegate.createManyAndReturn === 'function') {
      const inserted = await mfgDelegate.createManyAndReturn({
        data: [{ name: rawName, active: true }],
        skipDuplicates: true,
        select: { id: true, name: true, active: true },
      });
      if (inserted[0]) {
        return { id: inserted[0].id, name: inserted[0].name };
      }
    } else {
      await tx.manufacturer.createMany({
        data: [{ name: rawName, active: true }],
        skipDuplicates: true,
      });
    }

    const resolved = await tx.manufacturer.findFirst({
      where: { name: { equals: rawName, mode: 'insensitive' } },
      select: { id: true, name: true, active: true },
    });
    if (resolved) {
      if (!resolved.active) throw inactiveReference('manufacturer');
      return { id: resolved.id, name: resolved.name };
    }
  }

  throw referenceNotFound('manufacturer');
};

type InitialBatchPayload = {
  batchNumber: string;
  manufacturingDate: Date | null;
  expiryDate: Date;
  commData?: {
    purchaseRate: number;
    mrp: number;
    discountPercent: number;
    gstPercent: number;
    scheme?: Prisma.InputJsonValue | null;
    privateNotes?: string | null;
  };
};

const extractInitialBatchPayload = (input: CreateMedicineInput): InitialBatchPayload | null => {
  let batchNumber: string | undefined;
  let manufacturingDate: Date | null = null;
  let expiryDate: Date | undefined;
  let commData: InitialBatchPayload['commData'];

  if (input.firstBatch) {
    batchNumber = input.firstBatch.batchNumber;
    manufacturingDate = input.firstBatch.manufacturingDate ?? null;
    expiryDate = input.firstBatch.expiryDate;
    const fbComm = input.firstBatch.commercialDetails;
    if (fbComm) {
      commData = {
        purchaseRate: fbComm.purchaseRate ?? 0,
        mrp: fbComm.mrp,
        discountPercent: fbComm.discountPercent ?? 0,
        gstPercent: fbComm.gstPercent ?? 0,
        scheme: fbComm.scheme as Prisma.InputJsonValue,
        privateNotes: fbComm.privateNotes,
      };
    } else if (input.firstBatch.mrp !== undefined) {
      commData = {
        purchaseRate: input.firstBatch.purchaseRate ?? 0,
        mrp: input.firstBatch.mrp,
        discountPercent: input.firstBatch.discountPercent ?? 0,
        gstPercent: input.firstBatch.gstPercent ?? 0,
        scheme: input.firstBatch.scheme as Prisma.InputJsonValue,
        privateNotes: input.firstBatch.privateNotes,
      };
    }
  } else if (input.batchNumber && input.expiryDate) {
    batchNumber = input.batchNumber;
    manufacturingDate = input.manufacturingDate ?? null;
    expiryDate = input.expiryDate;
    if (input.commercialDetails) {
      commData = {
        purchaseRate: input.commercialDetails.purchaseRate ?? 0,
        mrp: input.commercialDetails.mrp,
        discountPercent: input.commercialDetails.discountPercent ?? 0,
        gstPercent: input.commercialDetails.gstPercent ?? 0,
        scheme: input.commercialDetails.scheme as Prisma.InputJsonValue,
        privateNotes: input.commercialDetails.privateNotes,
      };
    } else if (input.mrp !== undefined) {
      commData = {
        purchaseRate: input.purchaseRate ?? 0,
        mrp: input.mrp,
        discountPercent: input.discountPercent ?? 0,
        gstPercent: input.gstPercent ?? 0,
        scheme: input.scheme as Prisma.InputJsonValue,
        privateNotes: input.privateNotes,
      };
    }
  } else if (input.commercialDetails || input.mrp !== undefined) {
    batchNumber = 'BATCH-001';
    manufacturingDate = input.manufacturingDate ?? null;
    expiryDate = input.expiryDate ?? new Date(Date.now() + 2 * 365 * 24 * 60 * 60 * 1000);
    if (input.commercialDetails) {
      commData = {
        purchaseRate: input.commercialDetails.purchaseRate ?? 0,
        mrp: input.commercialDetails.mrp,
        discountPercent: input.commercialDetails.discountPercent ?? 0,
        gstPercent: input.commercialDetails.gstPercent ?? 0,
        scheme: input.commercialDetails.scheme as Prisma.InputJsonValue,
        privateNotes: input.commercialDetails.privateNotes,
      };
    } else {
      commData = {
        purchaseRate: input.purchaseRate ?? 0,
        mrp: input.mrp!,
        discountPercent: input.discountPercent ?? 0,
        gstPercent: input.gstPercent ?? 0,
        scheme: input.scheme as Prisma.InputJsonValue,
        privateNotes: input.privateNotes,
      };
    }
  }

  if (!batchNumber || !expiryDate) {
    return null;
  }

  if (manufacturingDate && expiryDate <= manufacturingDate) {
    throw new AppError(400, 'INVALID_DATES', 'Expiry date must be after manufacturing date');
  }

  return { batchNumber, manufacturingDate, expiryDate, commData };
};

const supportsNotificationDb = (db: unknown): boolean => {
  const candidate = db as {
    user?: { findMany?: unknown };
    notification?: { createMany?: unknown };
  } | null;
  return (
    typeof candidate?.user?.findMany === 'function' &&
    typeof candidate?.notification?.createMany === 'function'
  );
};

export const createMedicine = async (
  input: CreateMedicineInput,
  userId?: string,
  db = prisma,
): Promise<PublicMedicine> => {
  const saltInputs = input.salts ?? input.compositionSalts;
  // Validate initial batch dates and assemble payload before opening a DB transaction
  const initialBatch = extractInitialBatchPayload(input);

  const runCreate = async (
    tx: Prisma.TransactionClient,
    useLegacySchema: boolean,
  ): Promise<PublicMedicine> => {
    const resolvedManufacturer = await resolveManufacturer(tx, {
      manufacturerId: input.manufacturerId,
      manufacturerName: input.manufacturerName,
    });

    let resolvedMr: MrReference | null = null;
    if (input.mrId) {
      const mr = await tx.mR.findUnique({
        where: { id: input.mrId },
        select: { id: true, name: true, company: true, phone: true, active: true },
      });
      if (!mr) throw referenceNotFound('mr');
      if (!mr.active) throw inactiveReference('mr');
      resolvedMr = { id: mr.id, name: mr.name, company: mr.company, phone: mr.phone };
    }

    let resolvedComposition: CompositionReference;
    if (saltInputs && saltInputs.length > 0) {
      resolvedComposition = await resolveOrCreateCompositionFromSaltsBulk(tx, saltInputs);
    } else if (input.compositionId) {
      const composition = await tx.composition.findUnique({
        where: { id: input.compositionId },
        select: { id: true, displayText: true, active: true },
      });
      if (!composition) throw referenceNotFound('composition');
      if (!composition.active) throw inactiveReference('composition');
      resolvedComposition = { id: composition.id, displayText: composition.displayText };
    } else {
      throw referenceNotFound('composition');
    }

    const hasStripPackaging =
      isStripBasedForm(input.form) &&
      input.stripsPerPack !== undefined &&
      input.stripsPerPack !== null &&
      input.unitsPerStrip !== undefined &&
      input.unitsPerStrip !== null;

    if (useLegacySchema && hasStripPackaging) {
      throw missingStripColumnsWriteError();
    }

    const resolvedStripsPerPack = hasStripPackaging ? input.stripsPerPack! : null;
    const resolvedUnitsPerStrip = hasStripPackaging ? input.unitsPerStrip! : null;
    const derivedTotalUnits = calculateTotalUnits(resolvedStripsPerPack, resolvedUnitsPerStrip);
    const resolvedPackQuantity = derivedTotalUnits ?? input.packQuantity;

    if (resolvedPackQuantity === undefined || resolvedPackQuantity === null) {
      throw new AppError(
        400,
        'PACK_QUANTITY_REQUIRED',
        'Pack quantity is required when strip packaging is not provided',
      );
    }

    let createdMedicine: Omit<Medicine, 'stripsPerPack' | 'unitsPerStrip'> & {
      stripsPerPack?: number | null;
      unitsPerStrip?: number | null;
    };
    const baseData = {
      name: input.name,
      compositionId: resolvedComposition.id,
      form: input.form,
      packQuantity: resolvedPackQuantity,
      packUnit: input.packUnit,
      shortDescription: input.shortDescription ?? null,
      imageUrl: input.imageUrl ?? null,
      uses: input.uses ?? null,
      recommendedAgeGroup: input.recommendedAgeGroup ?? null,
      directions: input.directions ?? null,
      warnings: input.warnings ?? null,
      storageInstructions: input.storageInstructions ?? null,
      barcode: input.barcode ? (input.barcode.trim() || null) : null,
      prescriptionRequired: input.prescriptionRequired,
      manufacturerId: resolvedManufacturer.id,
      mrId: input.mrId ?? null,
      active: true as const,
    };

    try {
      if (useLegacySchema) {
        createdMedicine = await tx.medicine.create({
          data: baseData,
          select: LEGACY_MEDICINE_SCALAR_SELECT,
        });
      } else {
        createdMedicine = await tx.medicine.create({
          data: {
            ...baseData,
            stripsPerPack: resolvedStripsPerPack,
            unitsPerStrip: resolvedUnitsPerStrip,
          },
        });
      }
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new AppError(409, 'DUPLICATE_BARCODE', 'A medicine with this barcode already exists');
      }
      throw error;
    }

    if (initialBatch) {
      const { batchNumber, manufacturingDate, expiryDate, commData } = initialBatch;
      await tx.batch.create({
        data: {
          medicineId: createdMedicine.id,
          batchNumber,
          manufacturingDate,
          expiryDate,
          ...(commData && userId
            ? {
                commercialDetails: {
                  create: {
                    purchaseRate: commData.purchaseRate ?? 0,
                    mrp: commData.mrp,
                    discountPercent: commData.discountPercent ?? 0,
                    gstPercent: commData.gstPercent ?? 0,
                    scheme:
                      commData.scheme === undefined || commData.scheme === null
                        ? Prisma.DbNull
                        : (commData.scheme as Prisma.InputJsonValue),
                    privateNotes: commData.privateNotes ?? null,
                    updatedBy: userId,
                  },
                },
              }
            : {}),
        },
      });
    }

    return {
      id: createdMedicine.id,
      name: createdMedicine.name,
      composition: resolvedComposition,
      form: createdMedicine.form,
      packQuantity: derivedTotalUnits ?? Number(createdMedicine.packQuantity),
      packUnit: createdMedicine.packUnit,
      stripsPerPack: createdMedicine.stripsPerPack ?? null,
      unitsPerStrip: createdMedicine.unitsPerStrip ?? null,
      totalUnits: calculateTotalUnits(createdMedicine.stripsPerPack, createdMedicine.unitsPerStrip),
      shortDescription: createdMedicine.shortDescription,
      imageUrl: createdMedicine.imageUrl,
      uses: createdMedicine.uses,
      recommendedAgeGroup: createdMedicine.recommendedAgeGroup,
      directions: createdMedicine.directions,
      warnings: createdMedicine.warnings,
      storageInstructions: createdMedicine.storageInstructions,
      barcode: createdMedicine.barcode,
      prescriptionRequired: createdMedicine.prescriptionRequired,
      manufacturer: resolvedManufacturer,
      mr: resolvedMr,
      active: createdMedicine.active,
      mrp: initialBatch?.commData && userId ? Number(initialBatch.commData.mrp) : null,
      createdAt: createdMedicine.createdAt,
      updatedAt: createdMedicine.updatedAt,
    };
  };

  let created: PublicMedicine;
  try {
    created = await (db as unknown as typeof prisma).$transaction(
      (tx) => runCreate(tx, false),
      MEDICINE_TX_OPTIONS,
    );
  } catch (error) {
    if (!isMissingStripPackagingColumnError(error)) {
      throw error;
    }
    logMissingStripColumnsFallback('createMedicine', error);
    created = await (db as unknown as typeof prisma).$transaction(
      (tx) => runCreate(tx, true),
      MEDICINE_TX_OPTIONS,
    );
  }

  try {
    await NotificationService.createForRole(
      'ALL',
      {
        type: 'MEDICINE_CREATED',
        priority: 'UPDATE',
        title: 'Medicine added',
        message: `${created.name} was added to the\ncatalogue.`,
        entityType: 'MEDICINE',
        entityId: created.id,
        dedupeKey: `MEDICINE_CREATED:${created.id}`,
        metadata: { medicineId: created.id, medicineName: created.name },
      },
      supportsNotificationDb(db) ? { db: db as typeof prisma } : undefined,
    );
  } catch (notifErr) {
    logger.warn({ err: notifErr, medicineId: created.id }, 'Failed to emit MEDICINE_CREATED notification');
  }

  return created;
};

export const updateMedicine = async (
  id: string,
  input: UpdateMedicineInput,
  userId?: string,
  db: MedicineStore = prisma,
): Promise<PublicMedicine> => {
  let oldImageUrlToDelete: string | null = null;

  const runUpdate = async (
    tx: Prisma.TransactionClient,
    useLegacySchema: boolean,
  ): Promise<PublicMedicine> => {
    const existing = useLegacySchema
      ? await tx.medicine.findUnique({
          where: { id },
          select: {
            id: true,
            imageUrl: true,
            form: true,
            packQuantity: true,
          },
        }).then((row) => (row ? { ...row, stripsPerPack: null, unitsPerStrip: null } : null))
      : await tx.medicine.findUnique({
          where: { id },
          select: {
            id: true,
            imageUrl: true,
            form: true,
            stripsPerPack: true,
            unitsPerStrip: true,
            packQuantity: true,
          },
        });
    if (!existing) throw medicineNotFound();

    if (
      input.imageUrl !== undefined &&
      input.imageUrl !== existing.imageUrl &&
      existing.imageUrl
    ) {
      oldImageUrlToDelete = existing.imageUrl;
    }

    let resolvedManufacturerId: string | undefined;
    if (input.manufacturerId !== undefined || input.manufacturerName !== undefined) {
      const resolvedMfg = await resolveManufacturer(tx, {
        manufacturerId: input.manufacturerId,
        manufacturerName: input.manufacturerName,
      });
      resolvedManufacturerId = resolvedMfg.id;
    }

    if (input.mrId !== undefined && input.mrId !== null) {
      const mr = await tx.mR.findUnique({
        where: { id: input.mrId },
        select: { id: true, name: true, company: true, phone: true, active: true },
      });
      if (!mr) throw referenceNotFound('mr');
      if (!mr.active) throw inactiveReference('mr');
    }

    let resolvedCompositionId = input.compositionId;
    const saltInputs = input.salts ?? input.compositionSalts;

    if (saltInputs && saltInputs.length > 0) {
      const resolvedComp = await resolveOrCreateCompositionFromSaltsBulk(tx, saltInputs);
      resolvedCompositionId = resolvedComp.id;
    } else if (input.compositionId !== undefined) {
      const composition = await tx.composition.findUnique({
        where: { id: input.compositionId },
        select: { id: true, displayText: true, active: true },
      });
      if (!composition) throw referenceNotFound('composition');
      if (!composition.active) throw inactiveReference('composition');
    }

    const barcode =
      input.barcode !== undefined
        ? input.barcode
          ? input.barcode.trim() || null
          : null
        : undefined;

    const effectiveForm = input.form ?? existing.form;
    const dataToUpdate: Record<string, unknown> = {};
    if (input.name !== undefined) dataToUpdate.name = input.name;
    if (input.form !== undefined) dataToUpdate.form = input.form;
    if (input.packUnit !== undefined) dataToUpdate.packUnit = input.packUnit;

    const hasExplicitNonNullStripInput =
      (input.stripsPerPack !== undefined && input.stripsPerPack !== null) ||
      (input.unitsPerStrip !== undefined && input.unitsPerStrip !== null);

    if (useLegacySchema) {
      if (hasExplicitNonNullStripInput) {
        throw missingStripColumnsWriteError();
      }
      if (input.packQuantity !== undefined) {
        dataToUpdate.packQuantity = input.packQuantity;
      }
    } else if (!isStripBasedForm(effectiveForm)) {
      if (hasExplicitNonNullStripInput) {
        throw new AppError(
          400,
          'INVALID_PACKAGING',
          'Strip packaging fields (stripsPerPack, unitsPerStrip) are only applicable to TABLET and CAPSULE dosage forms',
        );
      }
      if (existing.stripsPerPack !== null || existing.unitsPerStrip !== null) {
        dataToUpdate.stripsPerPack = null;
        dataToUpdate.unitsPerStrip = null;
      }
      if (input.packQuantity !== undefined) {
        dataToUpdate.packQuantity = input.packQuantity;
      }
    } else if (input.stripsPerPack !== undefined || input.unitsPerStrip !== undefined) {
      if (input.stripsPerPack === null && (input.unitsPerStrip === null || input.unitsPerStrip === undefined)) {
        dataToUpdate.stripsPerPack = null;
        dataToUpdate.unitsPerStrip = null;
        if (input.packQuantity !== undefined) {
          dataToUpdate.packQuantity = input.packQuantity;
        }
      } else if (input.unitsPerStrip === null && (input.stripsPerPack === null || input.stripsPerPack === undefined)) {
        dataToUpdate.stripsPerPack = null;
        dataToUpdate.unitsPerStrip = null;
        if (input.packQuantity !== undefined) {
          dataToUpdate.packQuantity = input.packQuantity;
        }
      } else {
        const nextStrips = input.stripsPerPack !== undefined ? input.stripsPerPack : existing.stripsPerPack;
        const nextUnits = input.unitsPerStrip !== undefined ? input.unitsPerStrip : existing.unitsPerStrip;
        if (nextStrips === null || nextUnits === null) {
          throw new AppError(
            400,
            'INVALID_PACKAGING',
            'Both stripsPerPack and unitsPerStrip must be provided together',
          );
        }
        dataToUpdate.stripsPerPack = nextStrips;
        dataToUpdate.unitsPerStrip = nextUnits;
        dataToUpdate.packQuantity = nextStrips * nextUnits;
      }
    } else if (input.packQuantity !== undefined) {
      // Only apply packQuantity directly when strip packaging is not active
      if (existing.stripsPerPack === null && existing.unitsPerStrip === null) {
        dataToUpdate.packQuantity = input.packQuantity;
      }
    }
    if (input.shortDescription !== undefined) dataToUpdate.shortDescription = input.shortDescription;
    if (input.imageUrl !== undefined) dataToUpdate.imageUrl = input.imageUrl;
    if (input.uses !== undefined) dataToUpdate.uses = input.uses;
    if (input.recommendedAgeGroup !== undefined) dataToUpdate.recommendedAgeGroup = input.recommendedAgeGroup;
    if (input.directions !== undefined) dataToUpdate.directions = input.directions;
    if (input.warnings !== undefined) dataToUpdate.warnings = input.warnings;
    if (input.storageInstructions !== undefined) dataToUpdate.storageInstructions = input.storageInstructions;
    if (input.prescriptionRequired !== undefined) dataToUpdate.prescriptionRequired = input.prescriptionRequired;
    if (input.active !== undefined) dataToUpdate.active = input.active;
    if (barcode !== undefined) dataToUpdate.barcode = barcode;
    if (resolvedManufacturerId !== undefined) dataToUpdate.manufacturerId = resolvedManufacturerId;
    if (input.mrId !== undefined) dataToUpdate.mrId = input.mrId;
    if (resolvedCompositionId !== undefined) dataToUpdate.compositionId = resolvedCompositionId;

    let updatedMedicine: MedicineRecord;
    try {
      updatedMedicine = useLegacySchema
        ? ((await tx.medicine.update({
            where: { id },
            data: dataToUpdate,
            select: legacyMedicineSelect,
          })) as MedicineRecord)
        : ((await tx.medicine.update({
            where: { id },
            data: dataToUpdate,
            include: medicineInclude,
          })) as MedicineRecord);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new AppError(409, 'DUPLICATE_BARCODE', 'A medicine with this barcode already exists');
      }
      throw error;
    }

    const hasTopLevelCommercial =
      input.purchaseRate !== undefined ||
      input.mrp !== undefined ||
      input.discountPercent !== undefined ||
      input.gstPercent !== undefined ||
      input.scheme !== undefined ||
      input.privateNotes !== undefined;

    const commData = input.commercialDetails || (hasTopLevelCommercial ? {
      purchaseRate: input.purchaseRate,
      mrp: input.mrp,
      discountPercent: input.discountPercent,
      gstPercent: input.gstPercent,
      scheme: input.scheme,
      privateNotes: input.privateNotes,
    } : undefined);

    if (commData && userId) {
      let latestBatch: Awaited<ReturnType<typeof getLatestBatchWithCommercialDetailsForMedicine>>;
      if (input.commercialDetailsBatchId) {
        const explicitBatch = await tx.batch.findUnique({
          where: { id: input.commercialDetailsBatchId },
          include: {
            medicine: { select: { id: true, name: true, active: true } },
            commercialDetails: {
              include: {
                updatedByUser: { select: { id: true, name: true } },
              },
            },
          },
        });
        if (!explicitBatch || explicitBatch.medicineId !== id) {
          throw new AppError(
            400,
            'INVALID_BATCH_FOR_MEDICINE',
            'The specified commercialDetailsBatchId does not belong to this medicine',
          );
        }
        latestBatch = explicitBatch;
      } else {
        latestBatch = await getLatestBatchWithCommercialDetailsForMedicine(
          id,
          tx as unknown as typeof prisma,
        );
        if (!latestBatch) {
          latestBatch = await getLatestBatchForMedicine(id, tx as unknown as typeof prisma);
        }
      }
      if (!latestBatch) {
        if (commData.mrp === undefined) {
          throw new AppError(
            400,
            'MRP_REQUIRED',
            'MRP is required when creating initial commercial details for a medicine without batches',
          );
        }
        const now = new Date();
        const mfgDateUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
        const expiryDateUtc = new Date(Date.UTC(now.getUTCFullYear() + 2, now.getUTCMonth(), now.getUTCDate()));
        latestBatch = await tx.batch.create({
          data: {
            medicineId: id,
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
      }

      let updatedMrp: number | null;
      if (latestBatch.commercialDetails) {
        const nextMrp =
          commData.mrp !== undefined ? commData.mrp : Number(latestBatch.commercialDetails.mrp);
        await tx.commercialDetails.update({
          where: { batchId: latestBatch.id },
          data: {
            purchaseRate: commData.purchaseRate !== undefined
              ? commData.purchaseRate
              : latestBatch.commercialDetails.purchaseRate,
            mrp: commData.mrp !== undefined ? commData.mrp : latestBatch.commercialDetails.mrp,
            discountPercent: commData.discountPercent !== undefined
              ? commData.discountPercent
              : latestBatch.commercialDetails.discountPercent,
            gstPercent: commData.gstPercent !== undefined
              ? commData.gstPercent
              : latestBatch.commercialDetails.gstPercent,
            scheme:
              commData.scheme === undefined
                ? (latestBatch.commercialDetails.scheme === null
                  ? Prisma.DbNull
                  : (latestBatch.commercialDetails.scheme as Prisma.InputJsonValue))
                : commData.scheme === null
                ? Prisma.DbNull
                : (commData.scheme as Prisma.InputJsonValue),
            privateNotes:
              commData.privateNotes !== undefined
                ? commData.privateNotes
                : latestBatch.commercialDetails.privateNotes,
            updatedBy: userId,
          },
        });
        updatedMrp = nextMrp;
      } else if (commData.mrp !== undefined) {
        await tx.commercialDetails.create({
          data: {
            batchId: latestBatch.id,
            purchaseRate: commData.purchaseRate ?? 0,
            mrp: commData.mrp,
            discountPercent: commData.discountPercent ?? 0,
            gstPercent: commData.gstPercent ?? 0,
            scheme:
              commData.scheme === undefined || commData.scheme === null
                ? Prisma.DbNull
                : (commData.scheme as Prisma.InputJsonValue),
            privateNotes: commData.privateNotes ?? null,
            updatedBy: userId,
          },
        });
        updatedMrp = Number(commData.mrp);
      } else {
        throw new AppError(
          400,
          'MRP_REQUIRED',
          'MRP is required when creating initial commercial details',
        );
      }

      return {
        ...toPublicMedicine(updatedMedicine),
        mrp: updatedMrp,
      };
    }

    return toPublicMedicine(updatedMedicine);
  };

  let result: PublicMedicine;
  try {
    result = await (db as unknown as typeof prisma).$transaction(
      (tx) => runUpdate(tx, false),
      MEDICINE_TX_OPTIONS,
    );
  } catch (error) {
    if (!isMissingStripPackagingColumnError(error)) {
      throw error;
    }
    logMissingStripColumnsFallback('updateMedicine', error);
    oldImageUrlToDelete = null;
    result = await (db as unknown as typeof prisma).$transaction(
      (tx) => runUpdate(tx, true),
      MEDICINE_TX_OPTIONS,
    );
  }

  if (oldImageUrlToDelete) {
    try {
      await r2StorageService.deleteObjectByPublicUrl(oldImageUrlToDelete);
    } catch (storageErr) {
      logger.warn(
        { err: storageErr, medicineId: result.id },
        'Failed to delete replaced medicine image from R2 storage',
      );
    }
  }

  try {
    await NotificationService.createForRole(
      'ALL',
      {
        type: 'MEDICINE_UPDATED',
        priority: 'UPDATE',
        title: 'Medicine updated',
        message: `${result.name} information\nwas updated.`,
        entityType: 'MEDICINE',
        entityId: result.id,
        dedupeKey: `MEDICINE_UPDATED:${result.id}:${new Date(result.updatedAt).getTime()}`,
        metadata: { medicineId: result.id, medicineName: result.name },
      },
      supportsNotificationDb(db) ? { db: db as unknown as typeof prisma } : undefined,
    );
  } catch (notifErr) {
    logger.warn({ err: notifErr, medicineId: result.id }, 'Failed to emit MEDICINE_UPDATED notification');
  }

  return result;
};

export const deactivateMedicine = async (
  id: string,
  db: MedicineStore = prisma,
): Promise<PublicMedicine> => {
  let useLegacySchema = false;
  let existing: MedicineRecord | null;
  try {
    existing = await db.medicine.findUnique({ where: { id }, include: medicineInclude });
  } catch (error) {
    if (!isMissingStripPackagingColumnError(error)) {
      throw error;
    }
    logMissingStripColumnsFallback('deactivateMedicine', error);
    useLegacySchema = true;
    existing = await (
      db.medicine.findUnique as unknown as (args: {
        where: { id: string };
        select: typeof legacyMedicineSelect;
      }) => PromiseLike<MedicineRecord | null>
    )({
      where: { id },
      select: legacyMedicineSelect,
    });
  }
  if (!existing) throw medicineNotFound();
  if (!existing.active) return toPublicMedicine(existing);

  const updateData = { active: false, ...(existing.imageUrl ? { imageUrl: null } : {}) };
  let updatedRecord: MedicineRecord;
  if (useLegacySchema) {
    updatedRecord = await (
      db.medicine.update as unknown as (args: {
        where: { id: string };
        data: typeof updateData;
        select: typeof legacyMedicineSelect;
      }) => PromiseLike<MedicineRecord>
    )({
      where: { id },
      data: updateData,
      select: legacyMedicineSelect,
    });
  } else {
    try {
      updatedRecord = (await db.medicine.update({
        where: { id },
        data: updateData,
        include: medicineInclude,
      })) as MedicineRecord;
    } catch (error) {
      if (!isMissingStripPackagingColumnError(error)) {
        throw error;
      }
      logMissingStripColumnsFallback('deactivateMedicine', error);
      updatedRecord = await (
        db.medicine.update as unknown as (args: {
          where: { id: string };
          data: typeof updateData;
          select: typeof legacyMedicineSelect;
        }) => PromiseLike<MedicineRecord>
      )({
        where: { id },
        data: updateData,
        select: legacyMedicineSelect,
      });
    }
  }

  const result = toPublicMedicine(updatedRecord);

  if (existing.imageUrl) {
    try {
      await r2StorageService.deleteObjectByPublicUrl(existing.imageUrl);
    } catch (storageErr) {
      logger.warn(
        { err: storageErr, medicineId: result.id },
        'Failed to delete deactivated medicine image from R2 storage',
      );
    }
  }

  // Bulk-resolve any active expiry notifications for batches belonging to this deactivated medicine (AUD-042)
  if (existing.batches && existing.batches.length > 0) {
    try {
      const batchIds = existing.batches.map((b) => b.id);
      const resolveFn =
        typeof NotificationService.resolveOrSupersedeMany === 'function'
          ? () =>
              NotificationService.resolveOrSupersedeMany(
                'MEDICINE_BATCH',
                batchIds,
                ['MEDICINE_EXPIRED', 'MEDICINE_EXPIRING_SOON'],
                supportsNotificationDb(db) ? (db as unknown as typeof prisma) : undefined,
              )
          : async () => {
              for (const batchId of batchIds) {
                await NotificationService.resolveOrSupersede(
                  'MEDICINE_BATCH',
                  batchId,
                  ['MEDICINE_EXPIRED', 'MEDICINE_EXPIRING_SOON'],
                );
              }
            };
      await resolveFn();
    } catch (notifErr) {
      logger.warn(
        { err: notifErr, medicineId: result.id },
        'Failed to resolve batch expiry notifications on medicine deactivation',
      );
    }
  }

  try {
    await NotificationService.createForRole(
      'ALL',
      {
        type: 'MEDICINE_DELETED',
        priority: 'UPDATE',
        title: 'Medicine removed',
        message: `${result.name} was removed\nfrom the catalogue.`,
        entityType: 'MEDICINE',
        entityId: result.id,
        dedupeKey: `MEDICINE_DELETED:${result.id}:${Date.now()}`,
        metadata: { medicineId: result.id, medicineName: result.name },
      },
      supportsNotificationDb(db) ? { db: db as unknown as typeof prisma } : undefined,
    );
  } catch (notifErr) {
    logger.warn({ err: notifErr, medicineId: result.id }, 'Failed to emit MEDICINE_DELETED notification');
  }

  return result;
};
