import { prisma } from '../../lib/prisma.js';
import { AppError } from '../../common/errors/app-error.js';
import { getIstDateString, parseDateOnlyToUtc } from '../../common/date.utils.js';
import type { ShortageStatus, ShortageUnit, Prisma } from '@prisma/client';
import type {
  CreateShortageItemInput,
  PatchShortageItemInput,
  ShortageDateQuery,
} from './shortage.schemas.js';

export function getUtcDateString(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export function parseDateToUtc(dateStr: string): Date {
  return parseDateOnlyToUtc(dateStr);
}

export interface ShortageSummaryCounts {
  total: number;
  pending: number;
  ordered: number;
  completed: number;
}

export interface FormattedShortageItem {
  id: string;
  medicineId: string;
  date: string;
  quantity: number;
  currentQuantity: number | null;
  unit: ShortageUnit;
  status: ShortageStatus;
  note: string | null;
  createdById: string | null;
  createdAt: string;
  updatedAt: string;
  medicine: {
    id: string;
    name: string;
    form: string;
    packQuantity: number;
    packUnit: string;
    imageUrl: string | null;
    shortDescription: string | null;
    composition: {
      id: string;
      displayText: string;
    };
    manufacturer: {
      id: string;
      name: string;
    };
    mr: {
      id: string;
      name: string;
      company: string | null;
      phone: string | null;
      email: string | null;
      active: boolean;
    } | null;
  };
  createdBy: {
    id: string;
    name: string;
    email: string | null;
    role: string;
  } | null;
}

export interface DailyShortageResult {
  date: string;
  summary: ShortageSummaryCounts;
  items: FormattedShortageItem[];
}

const shortageItemInclude = {
  medicine: {
    select: {
      id: true,
      name: true,
      form: true,
      packQuantity: true,
      packUnit: true,
      imageUrl: true,
      shortDescription: true,
      composition: {
        select: { id: true, displayText: true },
      },
      manufacturer: {
        select: { id: true, name: true },
      },
      mr: {
        select: {
          id: true,
          name: true,
          company: true,
          phone: true,
          email: true,
          active: true,
        },
      },
    },
  },
  createdBy: {
    select: {
      id: true,
      name: true,
      email: true,
      role: true,
    },
  },
} as const;

function formatShortageItem(
  item: Prisma.ShortageItemGetPayload<{
    include: typeof shortageItemInclude;
  }>,
): FormattedShortageItem {
  const dateStr = item.date instanceof Date ? item.date.toISOString().slice(0, 10) : String(item.date);

  return {
    id: item.id,
    medicineId: item.medicineId,
    date: dateStr,
    quantity: item.quantity,
    currentQuantity: item.currentQuantity,
    unit: item.unit,
    status: item.status,
    note: item.note,
    createdById: item.createdById,
    createdAt: item.createdAt.toISOString(),
    updatedAt: item.updatedAt.toISOString(),
    medicine: {
      id: item.medicine.id,
      name: item.medicine.name,
      form: item.medicine.form,
      packQuantity: Number(item.medicine.packQuantity),
      packUnit: item.medicine.packUnit,
      imageUrl: item.medicine.imageUrl,
      shortDescription: item.medicine.shortDescription,
      composition: {
        id: item.medicine.composition.id,
        displayText: item.medicine.composition.displayText,
      },
      manufacturer: {
        id: item.medicine.manufacturer.id,
        name: item.medicine.manufacturer.name,
      },
      mr: item.medicine.mr
        ? {
            id: item.medicine.mr.id,
            name: item.medicine.mr.name,
            company: item.medicine.mr.company,
            phone: item.medicine.mr.phone,
            email: item.medicine.mr.email,
            active: item.medicine.mr.active,
          }
        : null,
    },
    createdBy: item.createdBy
      ? {
          id: item.createdBy.id,
          name: item.createdBy.name,
          email: item.createdBy.email,
          role: item.createdBy.role,
        }
      : null,
  };
}

export const shortageService = {
  async getDailyShortages(
    query: ShortageDateQuery,
    db: typeof prisma = prisma,
    now: Date = new Date(),
  ): Promise<DailyShortageResult> {
    const targetDateStr = query.date || getIstDateString(now);
    const targetDate = parseDateToUtc(targetDateStr);

    const hasFilters = Boolean(query.status || query.search);

    const where: Prisma.ShortageItemWhereInput = {
      date: targetDate,
    };

    if (query.status) {
      where.status = query.status as ShortageStatus;
    }

    if (query.search) {
      const search = query.search.trim();
      where.OR = [
        {
          medicine: {
            name: {
              contains: search,
              mode: 'insensitive',
            },
          },
        },
        {
          medicine: {
            manufacturer: {
              name: {
                contains: search,
                mode: 'insensitive',
              },
            },
          },
        },
        {
          medicine: {
            composition: {
              displayText: {
                contains: search,
                mode: 'insensitive',
              },
            },
          },
        },
      ];
    }

    // When unfiltered (default daily list), compute summary directly from the fetched items
    // in a single query instead of scanning the same date twice.
    if (!hasFilters) {
      const items = await db.shortageItem.findMany({
        where,
        include: shortageItemInclude,
        orderBy: [{ createdAt: 'asc' }],
      });

      let pending = 0;
      let ordered = 0;
      let completed = 0;
      for (const item of items) {
        if (item.status === 'PENDING') pending++;
        else if (item.status === 'ORDERED') ordered++;
        else if (item.status === 'COMPLETED') completed++;
      }

      return {
        date: targetDateStr,
        summary: {
          total: items.length,
          pending,
          ordered,
          completed,
        },
        items: items.map(formatShortageItem),
      };
    }

    // When filtered, fetch unfiltered date summary (via groupBy when available) and filtered items in parallel
    const summaryPromise: Promise<ShortageSummaryCounts> =
      typeof db.shortageItem.groupBy === 'function'
        ? db.shortageItem
            .groupBy({
              by: ['status'],
              where: { date: targetDate },
              _count: { _all: true },
            })
            .then((rows) => {
              let total = 0;
              let pending = 0;
              let ordered = 0;
              let completed = 0;
              for (const row of rows) {
                const count = row._count._all;
                total += count;
                if (row.status === 'PENDING') pending = count;
                else if (row.status === 'ORDERED') ordered = count;
                else if (row.status === 'COMPLETED') completed = count;
              }
              return { total, pending, ordered, completed };
            })
        : db.shortageItem
            .findMany({
              where: { date: targetDate },
              select: { status: true },
            })
            .then((allDateItems) => ({
              total: allDateItems.length,
              pending: allDateItems.filter((i) => i.status === 'PENDING').length,
              ordered: allDateItems.filter((i) => i.status === 'ORDERED').length,
              completed: allDateItems.filter((i) => i.status === 'COMPLETED').length,
            }));

    const [summary, items] = await Promise.all([
      summaryPromise,
      db.shortageItem.findMany({
        where,
        include: shortageItemInclude,
        orderBy: [{ createdAt: 'asc' }],
      }),
    ]);

    return {
      date: targetDateStr,
      summary,
      items: items.map(formatShortageItem),
    };
  },

  async getShortageItemById(id: string): Promise<FormattedShortageItem> {
    const item = await prisma.shortageItem.findUnique({
      where: { id },
      include: shortageItemInclude,
    });

    if (!item) {
      throw new AppError(404, 'NOT_FOUND', 'Shortage item not found');
    }

    return formatShortageItem(item);
  },

  async createShortageItem(
    userId: string,
    input: CreateShortageItemInput,
    db: typeof prisma = prisma,
    now: Date = new Date(),
  ): Promise<FormattedShortageItem> {
    const todayStr = getIstDateString(now);
    const targetDateStr = input.date || todayStr;

    if (targetDateStr < todayStr) {
      throw new AppError(
        400,
        'PAST_DATE_NOT_ALLOWED',
        'Cannot add shortage items for past dates',
      );
    }

    const targetDate = parseDateToUtc(targetDateStr);

    // Run independent medicine verification and duplicate check in parallel
    const [medicine, existing] = await Promise.all([
      db.medicine.findUnique({
        where: { id: input.medicineId },
        select: { id: true, name: true, active: true },
      }),
      db.shortageItem.findUnique({
        where: {
          medicineId_date: {
            medicineId: input.medicineId,
            date: targetDate,
          },
        },
        select: { id: true },
      }),
    ]);

    if (!medicine) {
      throw new AppError(404, 'NOT_FOUND', 'Medicine not found');
    }

    if (!medicine.active) {
      throw new AppError(
        400,
        'INACTIVE_MEDICINE',
        'Cannot add an inactive medicine to the shortage list',
      );
    }

    if (existing) {
      throw new AppError(
        409,
        'DUPLICATE_SHORTAGE_ITEM',
        `${medicine.name} is already on the shortage list for ${targetDateStr}. You can update its quantity instead.`,
      );
    }

    const created = await db.shortageItem.create({
      data: {
        medicineId: input.medicineId,
        date: targetDate,
        quantity: input.quantity,
        currentQuantity: input.currentQuantity !== undefined ? input.currentQuantity : null,
        unit: (input.unit as ShortageUnit) || 'PACK',
        note: input.note ? input.note.trim() : null,
        status: (input.status as ShortageStatus) || 'PENDING',
        createdById: userId,
      },
      include: shortageItemInclude,
    });

    return formatShortageItem(created);
  },

  async patchShortageItem(
    id: string,
    input: PatchShortageItemInput,
    db: typeof prisma = prisma,
  ): Promise<FormattedShortageItem> {
    const existing = await db.shortageItem.findUnique({
      where: { id },
      select: { id: true },
    });

    if (!existing) {
      throw new AppError(404, 'NOT_FOUND', 'Shortage item not found');
    }

    const updateData: Prisma.ShortageItemUpdateInput = {};

    if (input.quantity !== undefined) {
      updateData.quantity = input.quantity;
    }

    if (input.currentQuantity !== undefined) {
      updateData.currentQuantity = input.currentQuantity;
    }

    if (input.unit !== undefined) {
      updateData.unit = input.unit as ShortageUnit;
    }

    if (input.status !== undefined) {
      updateData.status = input.status as ShortageStatus;
    }

    if (input.note !== undefined) {
      updateData.note = input.note ? input.note.trim() : null;
    }

    const updated = await db.shortageItem.update({
      where: { id },
      data: updateData,
      include: shortageItemInclude,
    });

    return formatShortageItem(updated);
  },

  async deleteShortageItem(id: string): Promise<{ message: string }> {
    const existing = await prisma.shortageItem.findUnique({
      where: { id },
    });

    if (!existing) {
      throw new AppError(404, 'NOT_FOUND', 'Shortage item not found');
    }

    await prisma.shortageItem.delete({
      where: { id },
    });

    return { message: 'Shortage item removed successfully' };
  },
};
