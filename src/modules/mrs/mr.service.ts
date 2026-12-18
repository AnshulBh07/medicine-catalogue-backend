import { Prisma, type MR, type Medicine, type Manufacturer } from '@prisma/client/index';
import { AppError } from '../../common/errors/app-error.js';
import {
  calculateTotalUnits,
  isMissingStripPackagingColumnError,
  LEGACY_MEDICINE_SCALAR_SELECT,
} from '../../common/packaging.utils.js';
import { logger } from '../../lib/logger.js';
import { prisma } from '../../lib/prisma.js';
import { NotificationService } from '../notifications/notification.service.js';
import type { PublicMedicine } from '../medicines/medicine.service.js';
import type {
  AssignMrMedicinesInput,
  CreateMrInput,
  ListMrsInput,
  MrSortField,
  SortOrder,
  UpdateMrInput,
} from './mr.schemas.js';

export type AssociatedMedicine = {
  id: string;
  name: string;
  form: Medicine['form'];
  manufacturer: Pick<Manufacturer, 'id' | 'name'>;
};

export type PublicMr = Pick<
  MR,
  'id' | 'name' | 'company' | 'phone' | 'email' | 'notes' | 'active' | 'createdAt' | 'updatedAt'
> & {
  medicinesCount?: number;
  medicines?: AssociatedMedicine[];
};

type MrWithRelations = MR & {
  _count?: {
    medicines: number;
  };
  medicines?: Array<
    Pick<Medicine, 'id' | 'name' | 'form'> & {
      manufacturer: Pick<Manufacturer, 'id' | 'name'>;
    }
  >;
};

export interface MrStore {
  mR: {
    findMany(args: {
      where?: Prisma.MRWhereInput;
      orderBy?: Prisma.MROrderByWithRelationInput;
      skip?: number;
      take?: number;
      include?: {
        _count?: { select: { medicines: boolean } };
        medicines?: {
          where?: Prisma.MedicineWhereInput;
          select?: {
            id: boolean;
            name: boolean;
            form: boolean;
            manufacturer: { select: { id: boolean; name: boolean } };
          };
          orderBy?: Prisma.MedicineOrderByWithRelationInput;
        };
      };
    }): PromiseLike<MrWithRelations[]>;
    findUnique(args: {
      where: { id: string };
      include?: {
        _count?: { select: { medicines: boolean } };
        medicines?: {
          where?: Prisma.MedicineWhereInput;
          select?: {
            id: boolean;
            name: boolean;
            form: boolean;
            manufacturer: { select: { id: boolean; name: boolean } };
          };
          orderBy?: Prisma.MedicineOrderByWithRelationInput;
        };
      };
    }): PromiseLike<MrWithRelations | null>;
    count(args?: { where?: Prisma.MRWhereInput }): PromiseLike<number>;
    create(args: {
      data: {
        name: string;
        company: string | null;
        phone: string | null;
        email: string | null;
        notes: string | null;
        active: true;
      };
    }): PromiseLike<MR>;
    update(args: {
      where: { id: string };
      data: Partial<{
        name: string;
        company: string | null;
        phone: string | null;
        email: string | null;
        notes: string | null;
        active: boolean;
      }>;
    }): PromiseLike<MR>;
  };
}

const toPublicMr = (mr: MrWithRelations): PublicMr => ({
  id: mr.id,
  name: mr.name,
  company: mr.company,
  phone: mr.phone,
  email: mr.email,
  notes: mr.notes,
  active: mr.active,
  medicinesCount: mr._count?.medicines ?? (mr.medicines ? mr.medicines.length : 0),
  medicines: mr.medicines?.map((m) => ({
    id: m.id,
    name: m.name,
    form: m.form,
    manufacturer: {
      id: m.manufacturer.id,
      name: m.manufacturer.name,
    },
  })),
  createdAt: mr.createdAt,
  updatedAt: mr.updatedAt,
});

const mrNotFound = (): AppError => new AppError(404, 'MR_NOT_FOUND', 'MR not found');

const getOrderBy = (
  sortBy: MrSortField = 'name',
  sortOrder: SortOrder = 'asc',
): Prisma.MROrderByWithRelationInput => {
  return { [sortBy]: sortOrder };
};

export const listMrs = async (
  input: ListMrsInput,
  db: MrStore = prisma,
): Promise<{ mrs: PublicMr[]; total: number; page: number; limit: number }> => {
  const where: Prisma.MRWhereInput = {
    ...(input.includeInactive ? {} : { active: true }),
  };

  if (input.company) {
    where.company = { contains: input.company, mode: 'insensitive' };
  }

  if (input.search) {
    const term = input.search;
    where.OR = [
      { name: { contains: term, mode: 'insensitive' } },
      { company: { contains: term, mode: 'insensitive' } },
      { phone: { contains: term, mode: 'insensitive' } },
      { email: { contains: term, mode: 'insensitive' } },
      { medicines: { some: { name: { contains: term, mode: 'insensitive' } } } },
    ];
  }

  const page = Math.max(1, Number(input.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(input.limit) || 50));
  const skip = (page - 1) * limit;

  const [mrs, total] = await Promise.all([
    db.mR.findMany({
      where,
      orderBy: getOrderBy(input.sortBy, input.sortOrder),
      skip,
      take: limit,
      include: {
        _count: {
          select: { medicines: true },
        },
      },
    }),
    db.mR.count({ where }),
  ]);

  return {
    mrs: mrs.map(toPublicMr),
    total,
    page,
    limit,
  };
};

export const getMr = async (
  id: string,
  includeInactive: boolean,
  db: MrStore = prisma,
): Promise<PublicMr> => {
  const mr = await db.mR.findUnique({
    where: { id },
    include: {
      _count: {
        select: { medicines: true },
      },
      medicines: {
        where: includeInactive ? {} : { active: true },
        select: {
          id: true,
          name: true,
          form: true,
          manufacturer: {
            select: { id: true, name: true },
          },
        },
        orderBy: { name: 'asc' },
      },
    },
  });

  if (!mr || (!includeInactive && !mr.active)) throw mrNotFound();
  return toPublicMr(mr);
};

export const createMr = async (
  input: CreateMrInput,
): Promise<PublicMr> => {
  const uniqueIds = input.medicineIds ? [...new Set(input.medicineIds)] : [];

  try {
    const createdMr = await prisma.$transaction(async (tx) => {
      if (uniqueIds.length > 0) {
        const existingMedicines = await tx.medicine.findMany({
          where: { id: { in: uniqueIds } },
          select: {
            id: true,
            name: true,
            mrId: true,
            mr: { select: { id: true, name: true } },
          },
        });

        if (existingMedicines.length !== uniqueIds.length) {
          throw new AppError(404, 'MEDICINE_NOT_FOUND', 'One or more specified medicines do not exist');
        }

        // Check for conflict with other MR assignments inside transaction (AUD-041)
        const conflicting = existingMedicines.filter((m) => m.mrId !== null);
        if (conflicting.length > 0 && !input.allowReassign) {
          const firstConflict = conflicting[0]!;
          throw new AppError(
            409,
            'ASSIGNMENT_CONFLICT',
            `Medicine '${firstConflict.name}' is already assigned to representative '${firstConflict.mr?.name || 'another representative'}'.`,
          );
        }
      }

      const mr = await tx.mR.create({
        data: {
          name: input.name,
          company: input.company ?? null,
          phone: input.phone ?? null,
          email: input.email ?? null,
          notes: input.notes ?? null,
          active: true,
        },
      });

      if (uniqueIds.length > 0) {
        await tx.medicine.updateMany({
          where: { id: { in: uniqueIds } },
          data: { mrId: mr.id },
        });
      }

      return tx.mR.findUnique({
        where: { id: mr.id },
        include: {
          _count: {
            select: { medicines: true },
          },
          medicines: {
            where: { active: true },
            select: {
              id: true,
              name: true,
              form: true,
              manufacturer: {
                select: { id: true, name: true },
              },
            },
            orderBy: { name: 'asc' },
          },
        },
      });
    });

    if (!createdMr) {
      throw new AppError(500, 'INTERNAL_SERVER_ERROR', 'Failed to create MR');
    }

    const publicMr = toPublicMr(createdMr);

    try {
      await NotificationService.createForRole(
        'ALL',
        {
          type: 'MR_CREATED',
          priority: 'UPDATE',
          title: 'Representative added',
          message: `${publicMr.name} was added as a\nmedical representative.`,
          entityType: 'MR',
          entityId: publicMr.id,
          dedupeKey: `MR_CREATED:${publicMr.id}`,
          metadata: { mrId: publicMr.id, mrName: publicMr.name, company: publicMr.company },
        },
      );
    } catch (notifErr) {
      logger.warn({ err: notifErr, mrId: publicMr.id }, 'Failed to emit MR_CREATED notification');
    }

    return publicMr;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new AppError(409, 'DUPLICATE_MR', 'MR conflicts with an existing record');
    }
    throw error;
  }
};

export const updateMr = async (
  id: string,
  input: UpdateMrInput,
  db: MrStore = prisma,
): Promise<PublicMr> => {
  const existing = await db.mR.findUnique({ where: { id } });
  if (!existing) throw mrNotFound();

  try {
    const updated = await db.mR.update({
      where: { id },
      data: {
        name: input.name,
        company: input.company !== undefined ? input.company : existing.company,
        phone: input.phone !== undefined ? input.phone : existing.phone,
        email: input.email !== undefined ? input.email : existing.email,
        notes: input.notes !== undefined ? input.notes : existing.notes,
        active: input.active !== undefined ? input.active : existing.active,
      },
    });

    const publicMr = toPublicMr(updated);

    try {
      await NotificationService.createForRole(
        'ALL',
        {
          type: 'MR_UPDATED',
          priority: 'UPDATE',
          title: 'Representative updated',
          message: `${publicMr.name}'s information\nwas updated.`,
          entityType: 'MR',
          entityId: publicMr.id,
          dedupeKey: `MR_UPDATED:${publicMr.id}:${new Date(publicMr.updatedAt).getTime()}`,
          metadata: { mrId: publicMr.id, mrName: publicMr.name, company: publicMr.company },
        },
      );
    } catch (notifErr) {
      logger.warn({ err: notifErr, mrId: publicMr.id }, 'Failed to emit MR_CREATED notification');
    }

    return publicMr;
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new AppError(409, 'DUPLICATE_MR', 'MR conflicts with an existing record');
    }
    throw error;
  }
};

export const deactivateMr = async (
  id: string,
  db: MrStore = prisma,
): Promise<PublicMr> => {
  const existing = await db.mR.findUnique({ where: { id } });
  if (!existing) throw mrNotFound();
  if (!existing.active) return toPublicMr(existing);

  const updated = await db.mR.update({ where: { id }, data: { active: false } });
  const publicMr = toPublicMr(updated);

  try {
    await NotificationService.createForRole(
      'ALL',
      {
        type: 'MR_DELETED',
        priority: 'UPDATE',
        title: 'Representative removed',
        message: `${publicMr.name} was removed.`,
        entityType: 'MR',
        entityId: publicMr.id,
        dedupeKey: `MR_DELETED:${publicMr.id}:${Date.now()}`,
        metadata: { mrId: publicMr.id, mrName: publicMr.name },
      },
    );
  } catch {
    // Non-blocking notification
  }

  return publicMr;
};

const mrMedicineInclude = {
  composition: { select: { id: true, displayText: true } },
  manufacturer: { select: { id: true, name: true } },
  mr: { select: { id: true, name: true, company: true, phone: true } },
  batches: {
    orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }],
    take: 1,
    include: {
      commercialDetails: { select: { mrp: true } },
    },
  },
} satisfies Prisma.MedicineInclude;

const legacyMrMedicineSelect = {
  ...LEGACY_MEDICINE_SCALAR_SELECT,
  ...mrMedicineInclude,
} satisfies Prisma.MedicineSelect;

type MrMedicineRecord = Omit<Medicine, 'stripsPerPack' | 'unitsPerStrip'> & {
  stripsPerPack?: number | null;
  unitsPerStrip?: number | null;
  composition: { id: string; displayText: string };
  manufacturer: { id: string; name: string };
  mr: { id: string; name: string; company: string | null; phone: string | null } | null;
  batches: Array<{ commercialDetails: { mrp: Prisma.Decimal } | null }>;
};

export const getMrMedicines = async (
  mrId: string,
  includeInactive: boolean = false,
): Promise<{ medicines: PublicMedicine[]; count: number }> => {
  const medicineWhere = {
    mrId,
    ...(includeInactive ? {} : { active: true }),
  };

  const [mr, medicines] = await Promise.all([
    prisma.mR.findUnique({
      where: { id: mrId },
      select: { id: true, active: true },
    }),
    (async (): Promise<MrMedicineRecord[]> => {
      try {
        return await prisma.medicine.findMany({
          where: medicineWhere,
          include: mrMedicineInclude,
          orderBy: { name: 'asc' },
        });
      } catch (error) {
        if (!isMissingStripPackagingColumnError(error)) {
          throw error;
        }
        logger.warn(
          { err: error, mrId },
          'Medicine strip packaging columns missing in database; falling back to legacy select in getMrMedicines',
        );
        return await prisma.medicine.findMany({
          where: medicineWhere,
          select: legacyMrMedicineSelect,
          orderBy: { name: 'asc' },
        });
      }
    })(),
  ]);
  if (!mr || (!includeInactive && !mr.active)) throw mrNotFound();

  const publicMedicines: PublicMedicine[] = medicines.map((m) => {
    const stripsPerPack = m.stripsPerPack ?? null;
    const unitsPerStrip = m.unitsPerStrip ?? null;
    const totalUnits = calculateTotalUnits(stripsPerPack, unitsPerStrip);
    return {
      id: m.id,
      name: m.name,
      composition: m.composition,
      form: m.form,
      packQuantity: totalUnits ?? Number(m.packQuantity),
      packUnit: m.packUnit,
      stripsPerPack,
      unitsPerStrip,
      totalUnits,
      shortDescription: m.shortDescription,
      imageUrl: m.imageUrl,
      uses: m.uses,
      recommendedAgeGroup: m.recommendedAgeGroup,
      directions: m.directions,
      warnings: m.warnings,
      storageInstructions: m.storageInstructions,
      barcode: m.barcode,
      prescriptionRequired: m.prescriptionRequired,
      manufacturer: m.manufacturer,
      mr: m.mr,
      active: m.active,
      mrp: m.batches[0]?.commercialDetails ? Number(m.batches[0].commercialDetails.mrp) : null,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
    };
  });

  return {
    medicines: publicMedicines,
    count: publicMedicines.length,
  };
};

export const assignMrMedicines = async (
  mrId: string,
  input: AssignMrMedicinesInput,
): Promise<{ medicines: PublicMedicine[]; count: number }> => {
  const uniqueIds = [...new Set(input.medicineIds)];

  // Execute validation + assignment atomically inside transaction (AUD-041)
  const runAssign = (useLegacySchema: boolean): Promise<MrMedicineRecord[]> =>
    prisma.$transaction(async (tx) => {
      const mr = await tx.mR.findUnique({ where: { id: mrId } });
      if (!mr) throw mrNotFound();
      if (!mr.active) {
        throw new AppError(409, 'INACTIVE_MR', 'Cannot assign medicines to an inactive representative');
      }

      if (uniqueIds.length > 0) {
        const existingMedicines = await tx.medicine.findMany({
          where: { id: { in: uniqueIds } },
          select: {
            id: true,
            name: true,
            mrId: true,
            mr: { select: { id: true, name: true } },
          },
        });

        if (existingMedicines.length !== uniqueIds.length) {
          throw new AppError(404, 'MEDICINE_NOT_FOUND', 'One or more specified medicines do not exist');
        }

        // Check for conflict with other MR assignments
        const conflicting = existingMedicines.filter((m) => m.mrId && m.mrId !== mrId);
        if (conflicting.length > 0 && !input.allowReassign) {
          const firstConflict = conflicting[0]!;
          throw new AppError(
            409,
            'ASSIGNMENT_CONFLICT',
            `Medicine '${firstConflict.name}' is already assigned to representative '${firstConflict.mr?.name || 'another representative'}'.`,
          );
        }
      }

      // 1. Unassign medicines previously assigned to this MR that are not in uniqueIds
      await tx.medicine.updateMany({
        where: {
          mrId,
          id: { notIn: uniqueIds },
        },
        data: { mrId: null },
      });

      // 2. Assign medicines in uniqueIds to this MR
      if (uniqueIds.length > 0) {
        await tx.medicine.updateMany({
          where: { id: { in: uniqueIds } },
          data: { mrId },
        });
      }

      // 3. Return updated list of medicines
      if (useLegacySchema) {
        return tx.medicine.findMany({
          where: { mrId, active: true },
          select: legacyMrMedicineSelect,
          orderBy: { name: 'asc' },
        });
      }
      return tx.medicine.findMany({
        where: { mrId, active: true },
        include: mrMedicineInclude,
        orderBy: { name: 'asc' },
      });
    });

  let updatedMedicines: MrMedicineRecord[];
  try {
    updatedMedicines = await runAssign(false);
  } catch (error) {
    if (!isMissingStripPackagingColumnError(error)) {
      throw error;
    }
    logger.warn(
      { err: error, mrId },
      'Medicine strip packaging columns missing in database; falling back to legacy select in assignMrMedicines',
    );
    updatedMedicines = await runAssign(true);
  }

  const publicMedicines: PublicMedicine[] = updatedMedicines.map((m) => {
    const stripsPerPack = m.stripsPerPack ?? null;
    const unitsPerStrip = m.unitsPerStrip ?? null;
    const totalUnits = calculateTotalUnits(stripsPerPack, unitsPerStrip);
    return {
      id: m.id,
      name: m.name,
      composition: m.composition,
      form: m.form,
      packQuantity: totalUnits ?? Number(m.packQuantity),
      packUnit: m.packUnit,
      stripsPerPack,
      unitsPerStrip,
      totalUnits,
      shortDescription: m.shortDescription,
      imageUrl: m.imageUrl,
      uses: m.uses,
      recommendedAgeGroup: m.recommendedAgeGroup,
      directions: m.directions,
      warnings: m.warnings,
      storageInstructions: m.storageInstructions,
      barcode: m.barcode,
      prescriptionRequired: m.prescriptionRequired,
      manufacturer: m.manufacturer,
      mr: m.mr,
      active: m.active,
      mrp: m.batches[0]?.commercialDetails ? Number(m.batches[0].commercialDetails.mrp) : null,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
    };
  });

  return {
    medicines: publicMedicines,
    count: publicMedicines.length,
  };
};
