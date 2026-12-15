import {
  type Notification,
  type NotificationPriority,
  type NotificationType,
  Prisma,
  type UserRole,
} from '@prisma/client';
import { AppError } from '../../common/errors/app-error.js';
import {
  addCalendarMonthsUtc,
  formatDateOnlyIsoUtc,
  formatDateOnlyUtc,
  getIstDateParts,
} from '../../common/date.utils.js';
import { logger } from '../../lib/logger.js';
import { prisma } from '../../lib/prisma.js';
import type { ListNotificationsQueryInput } from './notification.schemas.js';

export const DEAL_NOTIFICATION_TYPES: NotificationType[] = [
  'DEAL_CREATED',
  'DEAL_STATUS_CHANGED',
  'DEAL_RECEIVED',
  'DEAL_INACTIVE_30_DAYS',
];

export interface CreateNotificationInput {
  userId: string;
  type: NotificationType;
  priority: NotificationPriority;
  title: string;
  message: string;
  entityType: string;
  entityId?: string | null;
  dedupeKey?: string | null;
  metadata?: Prisma.InputJsonValue | null;
}

export interface PublicNotification {
  id: string;
  userId: string;
  type: NotificationType;
  priority: NotificationPriority;
  title: string;
  message: string;
  entityType: string;
  entityId: string | null;
  isRead: boolean;
  readAt: string | null;
  isResolved: boolean;
  resolvedAt: string | null;
  metadata: unknown;
  createdAt: string;
  updatedAt: string;
}

const toPublicNotification = (notif: Notification): PublicNotification => ({
  id: notif.id,
  userId: notif.userId,
  type: notif.type,
  priority: notif.priority,
  title: notif.title,
  message: notif.message,
  entityType: notif.entityType,
  entityId: notif.entityId,
  isRead: notif.isRead,
  readAt: notif.readAt ? notif.readAt.toISOString() : null,
  isResolved: notif.isResolved,
  resolvedAt: notif.resolvedAt ? notif.resolvedAt.toISOString() : null,
  metadata: notif.metadata,
  createdAt: notif.createdAt.toISOString(),
  updatedAt: notif.updatedAt.toISOString(),
});

export const formatNotificationDate = (date: Date): string => {
  return formatDateOnlyUtc(date);
};

export class NotificationService {
  /**
   * Create a single notification for a specific user.
   * If dedupeKey is provided, guarantees idempotency at the database level.
   */
  static async createNotification(
    input: CreateNotificationInput,
    db: Prisma.TransactionClient | typeof prisma = prisma,
  ): Promise<PublicNotification | null> {
    try {
      const notifData = {
        userId: input.userId,
        type: input.type,
        priority: input.priority,
        title: input.title,
        message: input.message,
        entityType: input.entityType,
        entityId: input.entityId ?? null,
        dedupeKey: input.dedupeKey ?? null,
        metadata:
          input.metadata === undefined || input.metadata === null
            ? Prisma.DbNull
            : input.metadata,
        isRead: false,
        readAt: null,
        isResolved: false,
        resolvedAt: null,
      };

      if (input.dedupeKey) {
        const existing = await db.notification.findUnique({
          where: {
            userId_dedupeKey: {
              userId: input.userId,
              dedupeKey: input.dedupeKey,
            },
          },
        });
        if (existing) {
          return toPublicNotification(existing);
        }

        // Use createMany({ skipDuplicates: true }) when available to avoid raising
        // P2002 / PostgreSQL 25P02 inside surrounding transactions (AUD-041).
        if (typeof db.notification.createMany === 'function') {
          await db.notification.createMany({
            data: [notifData],
            skipDuplicates: true,
          });
          const resolved = await db.notification.findUnique({
            where: {
              userId_dedupeKey: {
                userId: input.userId,
                dedupeKey: input.dedupeKey,
              },
            },
          });
          return resolved ? toPublicNotification(resolved) : null;
        }
      }

      const notif = await db.notification.create({
        data: notifData,
      });

      return toPublicNotification(notif);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        // Unique constraint violation on [userId, dedupeKey] - return existing safely
        if (input.dedupeKey) {
          const existing = await db.notification.findUnique({
            where: {
              userId_dedupeKey: {
                userId: input.userId,
                dedupeKey: input.dedupeKey,
              },
            },
          });
          if (existing) {
            return toPublicNotification(existing);
          }
        }
      }
      logger.error({ err: error, input }, 'Failed to create notification');
      throw error;
    }
  }

  /**
   * Create notifications for an explicit list of user IDs.
   * Uses bulk createMany / createManyAndReturn to avoid N+1 per-user DB round-trips.
   */
  static async createForUsers(
    userIds: string[],
    data: Omit<CreateNotificationInput, 'userId'>,
    db: Prisma.TransactionClient | typeof prisma = prisma,
  ): Promise<PublicNotification[]> {
    const uniqueUserIds = Array.from(new Set(userIds));
    if (uniqueUserIds.length === 0) return [];

    const metadataValue =
      data.metadata === undefined || data.metadata === null
        ? Prisma.DbNull
        : data.metadata;

    const buildRow = (userId: string) => ({
      userId,
      type: data.type,
      priority: data.priority,
      title: data.title,
      message: data.message,
      entityType: data.entityType,
      entityId: data.entityId ?? null,
      dedupeKey: data.dedupeKey ?? null,
      metadata: metadataValue,
      isRead: false,
      readAt: null,
      isResolved: false,
      resolvedAt: null,
    });

    const notifDelegate = db.notification as typeof db.notification & {
      createManyAndReturn?: (args: {
        data: ReturnType<typeof buildRow>[];
        skipDuplicates?: boolean;
      }) => Promise<Notification[]>;
    };

    if (typeof db.notification?.createMany === 'function') {
      const CHUNK_SIZE = 500;
      const rows = uniqueUserIds.map(buildRow);

      if (data.dedupeKey) {
        if (typeof db.notification.findMany === 'function') {
          for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
            await db.notification.createMany({
              data: rows.slice(i, i + CHUNK_SIZE),
              skipDuplicates: true,
            });
          }
          const resolved = await db.notification.findMany({
            where: {
              userId: { in: uniqueUserIds },
              dedupeKey: data.dedupeKey,
            },
          });
          return resolved.map(toPublicNotification);
        }
      } else if (typeof notifDelegate.createManyAndReturn === 'function') {
        const createdAll: Notification[] = [];
        for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
          const chunkCreated = await notifDelegate.createManyAndReturn({
            data: rows.slice(i, i + CHUNK_SIZE),
          });
          createdAll.push(...chunkCreated);
        }
        return createdAll.map(toPublicNotification);
      }
    }

    // Fallback for lightweight unit-test mocks without bulk notification methods
    const results: PublicNotification[] = [];
    for (const userId of uniqueUserIds) {
      const created = await this.createNotification({ ...data, userId }, db);
      if (created) {
        results.push(created);
      }
    }
    return results;
  }

  /**
   * Create notifications for active users of a given role (or all roles).
   * Deal notifications are strictly ADMIN-only.
   */
  static async createForRole(
    targetRole: UserRole | 'ALL',
    data: Omit<CreateNotificationInput, 'userId'>,
    options?: {
      excludeUserId?: string;
      db?: Prisma.TransactionClient | typeof prisma;
    },
  ): Promise<PublicNotification[]> {
    const db = options?.db ?? prisma;

    // Strict security rule: If this is a deal notification, never target non-admins
    const isDealNotif = DEAL_NOTIFICATION_TYPES.includes(data.type);
    const effectiveRole = isDealNotif ? 'ADMIN' : targetRole;

    const users = await db.user.findMany({
      where: {
        active: true,
        ...(effectiveRole !== 'ALL' ? { role: effectiveRole } : {}),
        ...(options?.excludeUserId ? { id: { not: options.excludeUserId } } : {}),
      },
      select: { id: true },
    });

    return this.createForUsers(
      users.map((u) => u.id),
      data,
      db,
    );
  }

  /**
   * List paginated notifications for the authenticated user with role-based visibility.
   */
  static async getNotifications(
    userId: string,
    userRole: UserRole,
    query: ListNotificationsQueryInput,
    db: typeof prisma = prisma,
  ): Promise<{
    notifications: PublicNotification[];
    pagination: {
      total: number;
      page: number;
      limit: number;
      totalPages: number;
      hasMore: boolean;
    };
    unreadCount: number;
  }> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const skip = (page - 1) * limit;

    const baseWhere: Prisma.NotificationWhereInput = {
      userId,
      ...(userRole !== 'ADMIN' ? { type: { notIn: DEAL_NOTIFICATION_TYPES } } : {}),
    };

    const filterWhere: Prisma.NotificationWhereInput = { ...baseWhere };

    if (query.filter === 'unread') {
      filterWhere.isRead = false;
    } else if (query.filter === 'critical') {
      filterWhere.priority = 'CRITICAL';
    } else if (query.filter === 'updates') {
      filterWhere.priority = { in: ['UPDATE', 'ATTENTION'] };
    }

    const [notifications, totalMatching, unreadCount] = await Promise.all([
      db.notification.findMany({
        where: filterWhere,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      db.notification.count({ where: filterWhere }),
      db.notification.count({
        where: {
          ...baseWhere,
          isRead: false,
        },
      }),
    ]);

    const totalPages = Math.ceil(totalMatching / limit) || 1;

    return {
      notifications: notifications.map(toPublicNotification),
      pagination: {
        total: totalMatching,
        page,
        limit,
        totalPages,
        hasMore: page < totalPages,
      },
      unreadCount,
    };
  }

  /**
   * Get unread notification count for the authenticated user, respecting role restrictions.
   */
  static async getUnreadCount(
    userId: string,
    userRole: UserRole,
    db: typeof prisma = prisma,
  ): Promise<number> {
    return db.notification.count({
      where: {
        userId,
        isRead: false,
        ...(userRole !== 'ADMIN' ? { type: { notIn: DEAL_NOTIFICATION_TYPES } } : {}),
      },
    });
  }

  /**
   * Mark a single notification as read.
   * Enforces that the notification belongs to the authenticated user.
   */
  static async markAsRead(
    notificationId: string,
    userId: string,
    db: typeof prisma = prisma,
  ): Promise<PublicNotification> {
    const existing = await db.notification.findUnique({
      where: { id: notificationId },
    });

    if (!existing || existing.userId !== userId) {
      throw new AppError(404, 'NOTIFICATION_NOT_FOUND', 'Notification not found');
    }

    if (existing.isRead) {
      return toPublicNotification(existing);
    }

    const updated = await db.notification.update({
      where: { id: notificationId },
      data: {
        isRead: true,
        readAt: new Date(),
      },
    });

    return toPublicNotification(updated);
  }

  /**
   * Mark all unread notifications for the authenticated user as read.
   */
  static async markAllAsRead(
    userId: string,
    userRole: UserRole,
    db: typeof prisma = prisma,
  ): Promise<{ count: number }> {
    const now = new Date();
    const result = await db.notification.updateMany({
      where: {
        userId,
        isRead: false,
        ...(userRole !== 'ADMIN' ? { type: { notIn: DEAL_NOTIFICATION_TYPES } } : {}),
      },
      data: {
        isRead: true,
        readAt: now,
      },
    });

    return { count: result.count };
  }

  /**
   * Resolve / supersede prior notifications for a single entity.
   */
  static async resolveOrSupersede(
    entityType: string,
    entityId: string,
    types?: NotificationType[],
    db: Prisma.TransactionClient | typeof prisma = prisma,
  ): Promise<number> {
    return this.resolveOrSupersedeMany(entityType, [entityId], types, db);
  }

  /**
   * Bulk-resolve / supersede prior notifications for multiple entity IDs in a single pair
   * of updateMany queries (preserves original readAt on already-read notifications).
   */
  static async resolveOrSupersedeMany(
    entityType: string,
    entityIds: readonly string[],
    types?: NotificationType[],
    db: Prisma.TransactionClient | typeof prisma = prisma,
  ): Promise<number> {
    const uniqueIds = Array.from(new Set(entityIds.filter(Boolean)));
    if (uniqueIds.length === 0) return 0;

    const now = new Date();
    const baseWhere: Prisma.NotificationWhereInput = {
      entityType,
      entityId: uniqueIds.length === 1 ? uniqueIds[0]! : { in: uniqueIds },
      ...(types && types.length > 0 ? { type: { in: types } } : {}),
      isResolved: false,
    };

    // Preserve original readAt timestamp for notifications that were already read (AUD-056)
    const [unreadRes, readRes] = await Promise.all([
      db.notification.updateMany({
        where: { ...baseWhere, isRead: false },
        data: {
          isResolved: true,
          resolvedAt: now,
          isRead: true,
          readAt: now,
        },
      }),
      db.notification.updateMany({
        where: { ...baseWhere, isRead: true },
        data: {
          isResolved: true,
          resolvedAt: now,
        },
      }),
    ]);

    return unreadRes.count + readRes.count;
  }

  /**
   * Scheduled/Condition Check: Medicine Batch Expiry (CRITICAL).
   * - Batch expired: batch.expiryDate <= today (IST business calendar)
   * - Batch expiring soon: today < batch.expiryDate <= 2 calendar months ahead (clamped to month-end)
   * Filters at DB level, eliminates N+1 user/insert queries, and keys dedupeKey by batchId + expiryDate
   * so corrected expiry dates can trigger legitimate future alerts.
   */
  static async checkExpiryConditions(
    currentDate: Date = new Date(),
    db: typeof prisma = prisma,
  ): Promise<{ expiredCount: number; expiringSoonCount: number }> {
    const { year, month, day } = getIstDateParts(currentDate);
    const todayDateOnly = new Date(Date.UTC(year, month - 1, day));
    const twoMonthsAheadDateOnly = addCalendarMonthsUtc(year, month, day, 2);

    // Restrict DB selection to active medicines within the expiry window (no full-table scan)
    const batches = await db.batch.findMany({
      where: {
        medicine: { active: true },
        expiryDate: { lte: twoMonthsAheadDateOnly },
      },
      include: {
        medicine: { select: { id: true, name: true } },
      },
    });

    if (batches.length === 0) {
      return { expiredCount: 0, expiringSoonCount: 0 };
    }

    // Fetch active recipients once (eliminates N+1 user queries)
    const activeUsers = await db.user.findMany({
      where: { active: true },
      select: { id: true },
    });

    if (activeUsers.length === 0) {
      return { expiredCount: 0, expiringSoonCount: 0 };
    }

    const activeUserIds = activeUsers.map((u) => u.id);
    const expiredBatchIds: string[] = [];
    const notificationsToInsert: Prisma.NotificationCreateManyInput[] = [];
    const expiredDedupeKeys = new Set<string>();
    const expiringSoonDedupeKeys = new Set<string>();

    for (const batch of batches) {
      const rawExpiry = new Date(batch.expiryDate);
      const expiryDateOnly = new Date(
        Date.UTC(rawExpiry.getUTCFullYear(), rawExpiry.getUTCMonth(), rawExpiry.getUTCDate()),
      );
      const expiryIso = formatDateOnlyIsoUtc(expiryDateOnly);
      const formattedDate = formatNotificationDate(expiryDateOnly);

      if (expiryDateOnly <= todayDateOnly) {
        expiredBatchIds.push(batch.id);
        const dedupeKey = `MEDICINE_EXPIRED:${batch.id}:${expiryIso}`;
        expiredDedupeKeys.add(dedupeKey);

        const title = 'Medicine expired';
        const message = `${batch.medicine.name} (Batch #${batch.batchNumber})\nexpired on ${formattedDate}.`;
        const metadata: Prisma.InputJsonValue = {
          medicineId: batch.medicine.id,
          medicineName: batch.medicine.name,
          batchId: batch.id,
          batchNumber: batch.batchNumber,
          expiryDate: expiryDateOnly.toISOString(),
        };

        for (const userId of activeUserIds) {
          notificationsToInsert.push({
            userId,
            type: 'MEDICINE_EXPIRED',
            priority: 'CRITICAL',
            title,
            message,
            entityType: 'MEDICINE_BATCH',
            entityId: batch.id,
            dedupeKey,
            metadata,
            isRead: false,
            readAt: null,
            isResolved: false,
            resolvedAt: null,
          });
        }
      } else if (expiryDateOnly <= twoMonthsAheadDateOnly) {
        const diffMs = expiryDateOnly.getTime() - todayDateOnly.getTime();
        const daysRemaining = Math.max(0, Math.round(diffMs / (1000 * 60 * 60 * 24)));
        const dedupeKey = `MEDICINE_EXPIRING_SOON:${batch.id}:${expiryIso}`;
        expiringSoonDedupeKeys.add(dedupeKey);

        const title = 'Medicine expiring soon';
        const message = `${batch.medicine.name} (Batch #${batch.batchNumber}) expires\non ${formattedDate} (in ${daysRemaining} days).`;
        const metadata: Prisma.InputJsonValue = {
          medicineId: batch.medicine.id,
          medicineName: batch.medicine.name,
          batchId: batch.id,
          batchNumber: batch.batchNumber,
          expiryDate: expiryDateOnly.toISOString(),
          daysRemaining,
        };

        for (const userId of activeUserIds) {
          notificationsToInsert.push({
            userId,
            type: 'MEDICINE_EXPIRING_SOON',
            priority: 'CRITICAL',
            title,
            message,
            entityType: 'MEDICINE_BATCH',
            entityId: batch.id,
            dedupeKey,
            metadata,
            isRead: false,
            readAt: null,
            isResolved: false,
            resolvedAt: null,
          });
        }
      }
    }

    // Batch-supersede earlier expiring-soon alerts for all expired batches in a single query
    if (expiredBatchIds.length > 0) {
      await db.notification.updateMany({
        where: {
          entityType: 'MEDICINE_BATCH',
          entityId: { in: expiredBatchIds },
          type: 'MEDICINE_EXPIRING_SOON',
          isResolved: false,
        },
        data: {
          isResolved: true,
          resolvedAt: currentDate,
          isRead: true,
          readAt: currentDate,
        },
      });
    }

    // Chunk bulk inserts to prevent exceeding Postgres parameter limits at scale (AUD-028, OPT-03)
    const CHUNK_SIZE = 500;
    for (let i = 0; i < notificationsToInsert.length; i += CHUNK_SIZE) {
      await db.notification.createMany({
        data: notificationsToInsert.slice(i, i + CHUNK_SIZE),
        skipDuplicates: true,
      });
    }

    return {
      expiredCount: expiredDedupeKeys.size,
      expiringSoonCount: expiringSoonDedupeKeys.size,
    };
  }

  /**
   * Scheduled/Condition Check: Deal Inactivity (ATTENTION, ADMIN ONLY).
   * Finds PENDING deals where current date >= statusUpdatedAt + 30 days.
   * Deterministically deduplicated by dealId + statusUpdatedAt.
   */
  static async checkDealInactivity(
    currentDate: Date = new Date(),
    db: typeof prisma = prisma,
  ): Promise<{ inactiveDealsCount: number }> {
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    const thresholdDate = new Date(currentDate.getTime() - thirtyDaysMs);

    const inactiveDeals = await db.deal.findMany({
      where: {
        status: 'PENDING',
        statusUpdatedAt: { lte: thresholdDate },
      },
      include: {
        medicine: { select: { id: true, name: true } },
        mr: { select: { id: true, name: true, company: true } },
      },
    });

    if (inactiveDeals.length === 0) {
      return { inactiveDealsCount: 0 };
    }

    // Fetch active ADMIN recipients once (eliminates N+1 queries per deal, AUD-028 / OPT-03)
    const activeAdmins = await db.user.findMany({
      where: { active: true, role: 'ADMIN' },
      select: { id: true },
    });
    if (activeAdmins.length === 0) {
      return { inactiveDealsCount: 0 };
    }

    const adminIds = activeAdmins.map((u) => u.id);

    if (typeof db.notification.createMany === 'function') {
      const notificationsToInsert: Prisma.NotificationCreateManyInput[] = [];
      for (const deal of inactiveDeals) {
        const title = 'Deal needs attention';
        const message = `${deal.medicine.name} deal has had no\nstatus change for 30 days.`;
        const dedupeKey = `DEAL_INACTIVE_30_DAYS:${deal.id}:${deal.statusUpdatedAt.getTime()}`;
        const metadata: Prisma.InputJsonValue = {
          dealId: deal.id,
          medicineId: deal.medicineId,
          medicineName: deal.medicine.name,
          mrId: deal.mrId,
          mrName: deal.mr.name,
          status: deal.status,
          statusUpdatedAt: deal.statusUpdatedAt.toISOString(),
        };

        for (const userId of adminIds) {
          notificationsToInsert.push({
            userId,
            type: 'DEAL_INACTIVE_30_DAYS',
            priority: 'ATTENTION',
            title,
            message,
            entityType: 'MEDICINE_DEAL',
            entityId: deal.id,
            dedupeKey,
            metadata,
            isRead: false,
            readAt: null,
            isResolved: false,
            resolvedAt: null,
          });
        }
      }

      let totalInserted = 0;
      const CHUNK_SIZE = 500;
      for (let i = 0; i < notificationsToInsert.length; i += CHUNK_SIZE) {
        const res = await db.notification.createMany({
          data: notificationsToInsert.slice(i, i + CHUNK_SIZE),
          skipDuplicates: true,
        });
        totalInserted += res.count;
      }

      const inactiveDealsCount = Math.ceil(totalInserted / adminIds.length);
      return { inactiveDealsCount };
    }

    let inactiveDealsCount = 0;
    for (const deal of inactiveDeals) {
      const title = 'Deal needs attention';
      const message = `${deal.medicine.name} deal has had no\nstatus change for 30 days.`;
      const dedupeKey = `DEAL_INACTIVE_30_DAYS:${deal.id}:${deal.statusUpdatedAt.getTime()}`;

      const created = await this.createForUsers(
        adminIds,
        {
          type: 'DEAL_INACTIVE_30_DAYS',
          priority: 'ATTENTION',
          title,
          message,
          entityType: 'MEDICINE_DEAL',
          entityId: deal.id,
          dedupeKey,
          metadata: {
            dealId: deal.id,
            medicineId: deal.medicineId,
            medicineName: deal.medicine.name,
            mrId: deal.mrId,
            mrName: deal.mr.name,
            status: deal.status,
            statusUpdatedAt: deal.statusUpdatedAt.toISOString(),
          },
        },
        db,
      );

      if (created.length > 0) inactiveDealsCount++;
    }

    return { inactiveDealsCount };
  }
}
