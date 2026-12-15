import { Prisma, type DealStatus } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { logger } from '../../lib/logger.js';
import { getIstDateString } from '../../common/date.utils.js';
import { AppError } from '../../common/errors/app-error.js';
import { NotificationService } from '../notifications/notification.service.js';
import type {
  CreateDealInput,
  ListDealsInput,
  UpdateDealInput,
} from './deal.schemas.js';

export interface PublicDeal {
  id: string;
  medicineId: string;
  medicine: {
    id: string;
    name: string;
    form: string;
    packQuantity: number;
    packUnit: string;
    manufacturer: {
      id: string;
      name: string;
    } | null;
  };
  mrId: string;
  mr: {
    id: string;
    name: string;
    company: string | null;
    phone: string | null;
    email: string | null;
  };
  dealDate: string;
  agreedMrp: number;
  agreedScheme: string;
  agreedBillDiscount: number;
  mrPhoneSnapshot: string | null;
  status: DealStatus;
  statusUpdatedAt: string;
  notes: string | null;
  createdById: string | null;
  createdBy: {
    id: string;
    name: string;
  } | null;
  createdAt: string;
  updatedAt: string;
}

const dealInclude = {
  medicine: {
    select: {
      id: true,
      name: true,
      form: true,
      packQuantity: true,
      packUnit: true,
      manufacturer: {
        select: {
          id: true,
          name: true,
        },
      },
    },
  },
  mr: {
    select: {
      id: true,
      name: true,
      company: true,
      phone: true,
      email: true,
    },
  },
  createdBy: {
    select: {
      id: true,
      name: true,
    },
  },
} as const;

type DealRecordWithRelations = Prisma.DealGetPayload<{
  include: typeof dealInclude;
}>;

const toPublicDeal = (deal: DealRecordWithRelations): PublicDeal => ({
  id: deal.id,
  medicineId: deal.medicineId,
  medicine: {
    id: deal.medicine.id,
    name: deal.medicine.name,
    form: deal.medicine.form,
    packQuantity: Number(deal.medicine.packQuantity),
    packUnit: deal.medicine.packUnit,
    manufacturer: deal.medicine.manufacturer
      ? {
          id: deal.medicine.manufacturer.id,
          name: deal.medicine.manufacturer.name,
        }
      : null,
  },
  mrId: deal.mrId,
  mr: {
    id: deal.mr.id,
    name: deal.mr.name,
    company: deal.mr.company,
    phone: deal.mr.phone,
    email: deal.mr.email,
  },
  dealDate: deal.dealDate.toISOString(),
  agreedMrp: Number(deal.agreedMrp),
  agreedScheme: deal.agreedScheme,
  agreedBillDiscount: Number(deal.agreedBillDiscount),
  mrPhoneSnapshot: deal.mrPhoneSnapshot,
  status: deal.status,
  statusUpdatedAt: deal.statusUpdatedAt ? deal.statusUpdatedAt.toISOString() : deal.createdAt.toISOString(),
  notes: deal.notes,
  createdById: deal.createdById,
  createdBy: deal.createdBy
    ? {
        id: deal.createdBy.id,
        name: deal.createdBy.name,
      }
    : null,
  createdAt: deal.createdAt.toISOString(),
  updatedAt: deal.updatedAt.toISOString(),
});

export const checkPendingDeal = async (
  medicineId: string,
  mrId: string,
  db = prisma,
): Promise<{ hasPendingDeal: boolean; deal: PublicDeal | null }> => {
  const pendingDeal = await db.deal.findFirst({
    where: {
      medicineId,
      mrId,
      status: 'PENDING',
    },
    include: dealInclude,
    orderBy: { createdAt: 'desc' },
  });

  return {
    hasPendingDeal: pendingDeal !== null,
    deal: pendingDeal ? toPublicDeal(pendingDeal) : null,
  };
};

const MAX_AGREED_SCHEME_LENGTH = 100;

const assertValidDealSchemeLength = (agreedScheme: string): void => {
  if (agreedScheme.length > MAX_AGREED_SCHEME_LENGTH) {
    throw new AppError(
      400,
      'INVALID_SCHEME_LENGTH',
      `Agreed scheme must not exceed ${MAX_AGREED_SCHEME_LENGTH} characters`,
    );
  }
};

const assertValidDealStatusTransition = (current: DealStatus, next: DealStatus): void => {
  if (current === next) return;
  if (current !== 'PENDING') {
    throw new AppError(
      400,
      'INVALID_STATUS_TRANSITION',
      `Cannot transition deal status from ${current} to ${next}`,
    );
  }
};

export const createDeal = async (
  input: CreateDealInput,
  createdById?: string,
  db = prisma,
): Promise<{ deal: PublicDeal; warning?: string }> => {
  assertValidDealSchemeLength(input.agreedScheme);

  const [medicine, mr, existingPending] = await Promise.all([
    db.medicine.findUnique({
      where: { id: input.medicineId },
      select: { id: true, name: true, active: true },
    }),
    db.mR.findUnique({
      where: { id: input.mrId },
      select: { id: true, name: true, phone: true, company: true, active: true },
    }),
    typeof db.deal?.findFirst === 'function'
      ? db.deal.findFirst({
          where: {
            medicineId: input.medicineId,
            mrId: input.mrId,
            status: 'PENDING',
          },
          select: { id: true, dealDate: true },
        })
      : Promise.resolve(null),
  ]);

  if (!medicine) {
    throw new AppError(404, 'NOT_FOUND', 'Medicine not found');
  }
  if (!medicine.active) {
    throw new AppError(409, 'INACTIVE_MEDICINE', 'Cannot create a deal for an inactive medicine');
  }

  if (!mr) {
    throw new AppError(404, 'NOT_FOUND', 'Medical representative not found');
  }
  if (!mr.active) {
    throw new AppError(409, 'INACTIVE_MR', 'Cannot create a deal with an inactive medical representative');
  }

  const effectivePhoneSnapshot =
    input.mrPhoneSnapshot !== undefined
      ? input.mrPhoneSnapshot
      : mr.phone || null;

  const deal = await db.deal.create({
    data: {
      medicineId: input.medicineId,
      mrId: input.mrId,
      dealDate: input.dealDate ?? new Date(),
      agreedMrp: input.agreedMrp,
      agreedScheme: input.agreedScheme,
      agreedBillDiscount: input.agreedBillDiscount,
      mrPhoneSnapshot: effectivePhoneSnapshot,
      status: input.status ?? 'PENDING',
      notes: input.notes ?? null,
      createdById: createdById ?? null,
    },
    include: dealInclude,
  });

  let warning: string | undefined;
  if (existingPending) {
    const formattedDate = getIstDateString(existingPending.dealDate);
    warning = `Note: An existing pending deal for ${medicine.name} with ${mr.name} is already on record (created on ${formattedDate}).`;
  }

  try {
    await NotificationService.createForRole(
      'ADMIN',
      {
        type: 'DEAL_CREATED',
        priority: 'UPDATE',
        title: 'Deal created',
        message: `A deal was recorded for ${deal.medicine.name} with ${deal.mr.company || deal.mr.name}.`,
        entityType: 'MEDICINE_DEAL',
        entityId: deal.id,
        dedupeKey: `DEAL_CREATED:${deal.id}`,
        metadata: {
          dealId: deal.id,
          medicineId: deal.medicineId,
          medicineName: deal.medicine.name,
          mrId: deal.mrId,
          mrName: deal.mr.name,
        },
      },
      { db },
    );
  } catch (err) {
    logger.warn({ err, dealId: deal.id }, 'Failed to emit DEAL_CREATED notification');
  }

  return {
    deal: toPublicDeal(deal),
    ...(warning ? { warning } : {}),
  };
};

export const getDeal = async (
  id: string,
  db = prisma,
): Promise<PublicDeal> => {
  const deal = await db.deal.findUnique({
    where: { id },
    include: dealInclude,
  });
  if (!deal) {
    throw new AppError(404, 'NOT_FOUND', 'Deal not found');
  }
  return toPublicDeal(deal);
};

export const listDeals = async (
  input: ListDealsInput,
  db = prisma,
): Promise<{
  deals: PublicDeal[];
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
  summary: {
    total: number;
    pending: number;
    received: number;
    cancelled: number;
  };
}> => {
  const page = input.page ?? 1;
  const limit = input.limit ?? 50;
  const skip = (page - 1) * limit;

  const where: Prisma.DealWhereInput = {};

  if (input.medicineId) {
    where.medicineId = input.medicineId;
  }

  if (input.mrId) {
    where.mrId = input.mrId;
  }

  if (input.status && input.status !== 'ALL') {
    where.status = input.status as DealStatus;
  }

  if (input.search) {
    const search = input.search.trim();
    where.OR = [
      { medicine: { name: { contains: search, mode: 'insensitive' } } },
      { mr: { name: { contains: search, mode: 'insensitive' } } },
      { mr: { company: { contains: search, mode: 'insensitive' } } },
      { notes: { contains: search, mode: 'insensitive' } },
      { agreedScheme: { contains: search, mode: 'insensitive' } },
    ];
  }

  let orderBy: Prisma.DealOrderByWithRelationInput;
  switch (input.sortBy) {
    case 'medicineName':
      orderBy = { medicine: { name: input.sortOrder ?? 'asc' } };
      break;
    case 'mrName':
      orderBy = { mr: { name: input.sortOrder ?? 'asc' } };
      break;
    case 'createdAt':
      orderBy = { createdAt: input.sortOrder ?? 'desc' };
      break;
    case 'dealDate':
    default:
      orderBy = { dealDate: input.sortOrder ?? 'desc' };
      break;
  }

  // Base where for summary counters matching medicineId and mrId if provided
  const baseFilter: Prisma.DealWhereInput = {};
  if (input.medicineId) baseFilter.medicineId = input.medicineId;
  if (input.mrId) baseFilter.mrId = input.mrId;
  if (input.search) {
    const search = input.search.trim();
    baseFilter.OR = [
      { medicine: { name: { contains: search, mode: 'insensitive' } } },
      { mr: { name: { contains: search, mode: 'insensitive' } } },
      { mr: { company: { contains: search, mode: 'insensitive' } } },
      { notes: { contains: search, mode: 'insensitive' } },
      { agreedScheme: { contains: search, mode: 'insensitive' } },
    ];
  }

  let deals: DealRecordWithRelations[];
  let totalMatching = 0;
  let totalAll = 0;
  let pendingCount = 0;
  let receivedCount = 0;
  let cancelledCount = 0;

  if (typeof db.deal.groupBy === 'function') {
    const [fetchedDeals, groupedCounts] = await Promise.all([
      db.deal.findMany({
        where,
        include: dealInclude,
        orderBy,
        skip,
        take: limit,
      }),
      db.deal.groupBy({
        by: ['status'],
        where: baseFilter,
        _count: { _all: true },
      }),
    ]);
    deals = fetchedDeals;
    for (const row of groupedCounts) {
      const count = row._count._all;
      totalAll += count;
      if (row.status === 'PENDING') pendingCount = count;
      else if (row.status === 'RECEIVED') receivedCount = count;
      else if (row.status === 'CANCELLED') cancelledCount = count;
    }
    if (!input.status || input.status === 'ALL') {
      totalMatching = totalAll;
    } else if (input.status === 'PENDING') {
      totalMatching = pendingCount;
    } else if (input.status === 'RECEIVED') {
      totalMatching = receivedCount;
    } else if (input.status === 'CANCELLED') {
      totalMatching = cancelledCount;
    }
  } else {
    [deals, totalMatching, totalAll, pendingCount, receivedCount, cancelledCount] =
      await Promise.all([
        db.deal.findMany({
          where,
          include: dealInclude,
          orderBy,
          skip,
          take: limit,
        }),
        db.deal.count({ where }),
        db.deal.count({ where: baseFilter }),
        db.deal.count({ where: { ...baseFilter, status: 'PENDING' } }),
        db.deal.count({ where: { ...baseFilter, status: 'RECEIVED' } }),
        db.deal.count({ where: { ...baseFilter, status: 'CANCELLED' } }),
      ]);
  }

  return {
    deals: deals.map(toPublicDeal),
    pagination: {
      total: totalMatching,
      page,
      limit,
      totalPages: Math.ceil(totalMatching / limit) || 1,
    },
    summary: {
      total: totalAll,
      pending: pendingCount,
      received: receivedCount,
      cancelled: cancelledCount,
    },
  };
};

export const updateDeal = async (
  id: string,
  input: UpdateDealInput,
  db = prisma,
): Promise<PublicDeal> => {
  const existing = await db.deal.findUnique({
    where: { id },
  });
  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Deal not found');
  }

  if (input.agreedScheme !== undefined) {
    assertValidDealSchemeLength(input.agreedScheme);
  }

  if (input.status !== undefined) {
    assertValidDealStatusTransition(existing.status, input.status);
  }

  const needMedicineCheck = Boolean(input.medicineId && input.medicineId !== existing.medicineId);
  const needMrCheck = Boolean(input.mrId && input.mrId !== existing.mrId);

  const [checkedMedicine, checkedMr] = await Promise.all([
    needMedicineCheck
      ? db.medicine.findUnique({
          where: { id: input.medicineId! },
          select: { id: true, active: true },
        })
      : Promise.resolve(undefined),
    needMrCheck
      ? db.mR.findUnique({
          where: { id: input.mrId! },
          select: { id: true, active: true, phone: true },
        })
      : Promise.resolve(undefined),
  ]);

  if (needMedicineCheck) {
    if (!checkedMedicine) {
      throw new AppError(404, 'NOT_FOUND', 'Medicine not found');
    }
    if (!checkedMedicine.active) {
      throw new AppError(409, 'INACTIVE_MEDICINE', 'Cannot assign an inactive medicine to a deal');
    }
  }

  let nextPhoneSnapshot: string | null | undefined = input.mrPhoneSnapshot;
  if (needMrCheck) {
    if (!checkedMr) {
      throw new AppError(404, 'NOT_FOUND', 'Medical representative not found');
    }
    if (!checkedMr.active) {
      throw new AppError(409, 'INACTIVE_MR', 'Cannot assign an inactive medical representative to a deal');
    }
    if (nextPhoneSnapshot === undefined) {
      nextPhoneSnapshot = checkedMr.phone ?? null;
    }
  }

  const isStatusChanged = input.status !== undefined && input.status !== existing.status;
  const newStatusUpdatedAt = isStatusChanged ? new Date() : undefined;

  const updateData = {
    ...(input.medicineId !== undefined ? { medicineId: input.medicineId } : {}),
    ...(input.mrId !== undefined ? { mrId: input.mrId } : {}),
    ...(input.dealDate !== undefined ? { dealDate: input.dealDate } : {}),
    ...(input.agreedMrp !== undefined ? { agreedMrp: input.agreedMrp } : {}),
    ...(input.agreedScheme !== undefined ? { agreedScheme: input.agreedScheme } : {}),
    ...(input.agreedBillDiscount !== undefined ? { agreedBillDiscount: input.agreedBillDiscount } : {}),
    ...(nextPhoneSnapshot !== undefined ? { mrPhoneSnapshot: nextPhoneSnapshot } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(newStatusUpdatedAt ? { statusUpdatedAt: newStatusUpdatedAt } : {}),
    ...(input.notes !== undefined ? { notes: input.notes } : {}),
  };

  let updated: DealRecordWithRelations;
  if (isStatusChanged && typeof db.deal.updateMany === 'function') {
    const runAtomic = async (tx: typeof db): Promise<DealRecordWithRelations> => {
      const result = await tx.deal.updateMany({
        where: { id, status: existing.status },
        data: updateData,
      });
      if (result.count === 0) {
        throw new AppError(
          409,
          'INVALID_STATUS_TRANSITION',
          'Deal status was concurrently modified and can no longer be transitioned',
        );
      }
      const reloaded = await tx.deal.findUnique({
        where: { id },
        include: dealInclude,
      });
      if (!reloaded) {
        throw new AppError(404, 'NOT_FOUND', 'Deal not found');
      }
      return reloaded;
    };
    updated =
      typeof db.$transaction === 'function'
        ? await db.$transaction((tx) => runAtomic(tx as unknown as typeof db))
        : await runAtomic(db);
  } else {
    updated = await db.deal.update({
      where: { id },
      data: updateData,
      include: dealInclude,
    });
  }

  if (isStatusChanged) {
    try {
      const notifPayload =
        updated.status === 'RECEIVED'
          ? {
              type: 'DEAL_RECEIVED' as const,
              priority: 'UPDATE' as const,
              title: 'Deal received',
              message: `${updated.medicine.name} deal has been marked as received.`,
              entityType: 'MEDICINE_DEAL',
              entityId: updated.id,
              dedupeKey: `DEAL_RECEIVED:${updated.id}:${updated.statusUpdatedAt.getTime()}`,
              metadata: {
                dealId: updated.id,
                medicineId: updated.medicineId,
                medicineName: updated.medicine.name,
                mrId: updated.mrId,
                mrName: updated.mr.name,
                status: updated.status,
              },
            }
          : {
              type: 'DEAL_STATUS_CHANGED' as const,
              priority: 'UPDATE' as const,
              title: 'Deal status updated',
              message: `${updated.medicine.name} deal status was changed.`,
              entityType: 'MEDICINE_DEAL',
              entityId: updated.id,
              dedupeKey: `DEAL_STATUS_CHANGED:${updated.id}:${updated.status}:${updated.statusUpdatedAt.getTime()}`,
              metadata: {
                dealId: updated.id,
                medicineId: updated.medicineId,
                medicineName: updated.medicine.name,
                mrId: updated.mrId,
                mrName: updated.mr.name,
                status: updated.status,
              },
            };

      await Promise.all([
        NotificationService.resolveOrSupersede('MEDICINE_DEAL', updated.id, ['DEAL_INACTIVE_30_DAYS'], db),
        NotificationService.createForRole('ADMIN', notifPayload, { db }),
      ]);
    } catch (err) {
      logger.warn({ err, dealId: updated.id }, 'Failed to emit deal update notification');
    }
  }

  return toPublicDeal(updated);
};

export const updateDealStatus = async (
  id: string,
  status: DealStatus,
  db = prisma,
): Promise<PublicDeal> => {
  const existing = await db.deal.findUnique({
    where: { id },
  });
  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Deal not found');
  }

  assertValidDealStatusTransition(existing.status, status);

  const isStatusChanged = status !== existing.status;
  const statusUpdatedAt = isStatusChanged ? new Date() : existing.statusUpdatedAt;

  let updated: DealRecordWithRelations;
  if (isStatusChanged && typeof db.deal.updateMany === 'function') {
    const runAtomic = async (tx: typeof db): Promise<DealRecordWithRelations> => {
      const result = await tx.deal.updateMany({
        where: { id, status: existing.status },
        data: { status, statusUpdatedAt },
      });
      if (result.count === 0) {
        throw new AppError(
          409,
          'INVALID_STATUS_TRANSITION',
          'Deal status was concurrently modified and can no longer be transitioned',
        );
      }
      const reloaded = await tx.deal.findUnique({
        where: { id },
        include: dealInclude,
      });
      if (!reloaded) {
        throw new AppError(404, 'NOT_FOUND', 'Deal not found');
      }
      return reloaded;
    };
    updated =
      typeof db.$transaction === 'function'
        ? await db.$transaction((tx) => runAtomic(tx as unknown as typeof db))
        : await runAtomic(db);
  } else {
    updated = await db.deal.update({
      where: { id },
      data: {
        status,
        ...(isStatusChanged ? { statusUpdatedAt } : {}),
      },
      include: dealInclude,
    });
  }

  if (isStatusChanged) {
    try {
      const notifPayload =
        updated.status === 'RECEIVED'
          ? {
              type: 'DEAL_RECEIVED' as const,
              priority: 'UPDATE' as const,
              title: 'Deal received',
              message: `${updated.medicine.name} deal has been marked as received.`,
              entityType: 'MEDICINE_DEAL',
              entityId: updated.id,
              dedupeKey: `DEAL_RECEIVED:${updated.id}:${updated.statusUpdatedAt.getTime()}`,
              metadata: {
                dealId: updated.id,
                medicineId: updated.medicineId,
                medicineName: updated.medicine.name,
                mrId: updated.mrId,
                mrName: updated.mr.name,
                status: updated.status,
              },
            }
          : {
              type: 'DEAL_STATUS_CHANGED' as const,
              priority: 'UPDATE' as const,
              title: 'Deal status updated',
              message: `${updated.medicine.name} deal status was changed.`,
              entityType: 'MEDICINE_DEAL',
              entityId: updated.id,
              dedupeKey: `DEAL_STATUS_CHANGED:${updated.id}:${updated.status}:${updated.statusUpdatedAt.getTime()}`,
              metadata: {
                dealId: updated.id,
                medicineId: updated.medicineId,
                medicineName: updated.medicine.name,
                mrId: updated.mrId,
                mrName: updated.mr.name,
                status: updated.status,
              },
            };

      await Promise.all([
        NotificationService.resolveOrSupersede('MEDICINE_DEAL', updated.id, ['DEAL_INACTIVE_30_DAYS'], db),
        NotificationService.createForRole('ADMIN', notifPayload, { db }),
      ]);
    } catch (err) {
      logger.warn({ err, dealId: updated.id }, 'Failed to emit deal status notification');
    }
  }

  return toPublicDeal(updated);
};

export const deleteDeal = async (
  id: string,
  db = prisma,
): Promise<{ message: string; id: string }> => {
  const existing = await db.deal.findUnique({
    where: { id },
  });
  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Deal not found');
  }

  await db.deal.delete({
    where: { id },
  });

  try {
    await NotificationService.resolveOrSupersede('MEDICINE_DEAL', id, ['DEAL_INACTIVE_30_DAYS'], db);
  } catch (err) {
    logger.warn({ err, dealId: id }, 'Failed to resolve deal notifications on delete');
  }

  return { message: 'Deal deleted successfully', id };
};
