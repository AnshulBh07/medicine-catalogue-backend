import type { MedicineForm } from '@prisma/client';
import { AppError } from '../../common/errors/app-error.js';
import { logger } from '../../lib/logger.js';
import { prisma } from '../../lib/prisma.js';
import { NotificationService } from '../notifications/notification.service.js';
import type {
  CreateMedicineAlternativeInput,
  ListMedicineAlternativesQueryInput,
  UpdateMedicineAlternativeInput,
} from './medicine-alternative.schemas.js';

export interface AlternativeMedicineSummary {
  id: string;
  name: string;
  form: MedicineForm;
  packQuantity: number;
  packUnit: string;
  compositionText: string;
  active: boolean;
}

export interface PublicAlternativeGroup {
  sourceMedicine: AlternativeMedicineSummary;
  alternatives: Array<{
    id: string;
    medicine: AlternativeMedicineSummary;
    createdAt: string;
  }>;
  createdAt: string;
  updatedAt: string;
}

const medicineSelect = {
  id: true,
  name: true,
  form: true,
  packQuantity: true,
  packUnit: true,
  active: true,
  composition: {
    select: {
      id: true,
      displayText: true,
    },
  },
};

export class MedicineAlternativeService {
  /**
   * List all medicine alternative groups with optional search and filtering.
   */
  static async listAlternatives(
    query?: ListMedicineAlternativesQueryInput,
    db: typeof prisma = prisma,
  ): Promise<PublicAlternativeGroup[]> {
    const rawItems = await db.medicineAlternative.findMany({
      where: {
        ...(query?.sourceMedicineId ? { sourceMedicineId: query.sourceMedicineId } : {}),
        sourceMedicine: { active: true },
        alternativeMedicine: { active: true },
      },
      include: {
        sourceMedicine: { select: medicineSelect },
        alternativeMedicine: { select: medicineSelect },
      },
      orderBy: { createdAt: 'desc' },
    });

    // Group items by sourceMedicineId
    const groupMap = new Map<string, PublicAlternativeGroup>();

    for (const item of rawItems) {
      const sourceId = item.sourceMedicineId;
      if (!groupMap.has(sourceId)) {
        groupMap.set(sourceId, {
          sourceMedicine: {
            id: item.sourceMedicine.id,
            name: item.sourceMedicine.name,
            form: item.sourceMedicine.form,
            packQuantity: Number(item.sourceMedicine.packQuantity),
            packUnit: item.sourceMedicine.packUnit,
            compositionText: item.sourceMedicine.composition.displayText,
            active: item.sourceMedicine.active,
          },
          alternatives: [],
          createdAt: item.createdAt.toISOString(),
          updatedAt: item.updatedAt.toISOString(),
        });
      }

      const group = groupMap.get(sourceId)!;
      group.alternatives.push({
        id: item.id,
        medicine: {
          id: item.alternativeMedicine.id,
          name: item.alternativeMedicine.name,
          form: item.alternativeMedicine.form,
          packQuantity: Number(item.alternativeMedicine.packQuantity),
          packUnit: item.alternativeMedicine.packUnit,
          compositionText: item.alternativeMedicine.composition.displayText,
          active: item.alternativeMedicine.active,
        },
        createdAt: item.createdAt.toISOString(),
      });

      // Keep latest updatedAt on group
      if (new Date(item.updatedAt).getTime() > new Date(group.updatedAt).getTime()) {
        group.updatedAt = item.updatedAt.toISOString();
      }
    }

    let groups = Array.from(groupMap.values());

    // Apply search filter across source name, source composition, and alternatives
    const search = query?.search?.trim().toLowerCase();
    if (search) {
      groups = groups.filter((group) => {
        const sourceNameMatch = group.sourceMedicine.name.toLowerCase().includes(search);
        const sourceCompMatch = group.sourceMedicine.compositionText.toLowerCase().includes(search);
        const altMatch = group.alternatives.some(
          (alt) =>
            alt.medicine.name.toLowerCase().includes(search) ||
            alt.medicine.compositionText.toLowerCase().includes(search),
        );
        return sourceNameMatch || sourceCompMatch || altMatch;
      });
    }

    return groups;
  }

  /**
   * Get alternative status for a specific medicine (both as source and as target).
   */
  static async getByMedicineId(
    medicineId: string,
    db: typeof prisma = prisma,
  ): Promise<{
    doNotUse: PublicAlternativeGroup | null;
    isAlternativeFor: Array<{
      sourceMedicineId: string;
      sourceMedicineName: string;
      sourceForm: MedicineForm;
      sourceCompositionText: string;
    }>;
  }> {
    const [sourceAlternatives, targetAlternatives] = await Promise.all([
      db.medicineAlternative.findMany({
        where: {
          sourceMedicineId: medicineId,
          sourceMedicine: { active: true },
          alternativeMedicine: { active: true },
        },
        include: {
          sourceMedicine: { select: medicineSelect },
          alternativeMedicine: { select: medicineSelect },
        },
        orderBy: { createdAt: 'asc' },
      }),
      db.medicineAlternative.findMany({
        where: {
          alternativeMedicineId: medicineId,
          sourceMedicine: { active: true },
          alternativeMedicine: { active: true },
        },
        include: {
          sourceMedicine: { select: medicineSelect },
        },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    let doNotUse: PublicAlternativeGroup | null = null;
    if (sourceAlternatives.length > 0) {
      const first = sourceAlternatives[0];
      const last = sourceAlternatives[sourceAlternatives.length - 1];
      if (first && last) {
        doNotUse = {
          sourceMedicine: {
            id: first.sourceMedicine.id,
            name: first.sourceMedicine.name,
            form: first.sourceMedicine.form,
            packQuantity: Number(first.sourceMedicine.packQuantity),
            packUnit: first.sourceMedicine.packUnit,
            compositionText: first.sourceMedicine.composition.displayText,
            active: first.sourceMedicine.active,
          },
          alternatives: sourceAlternatives.map((item) => ({
            id: item.id,
            medicine: {
              id: item.alternativeMedicine.id,
              name: item.alternativeMedicine.name,
              form: item.alternativeMedicine.form,
              packQuantity: Number(item.alternativeMedicine.packQuantity),
              packUnit: item.alternativeMedicine.packUnit,
              compositionText: item.alternativeMedicine.composition.displayText,
              active: item.alternativeMedicine.active,
            },
            createdAt: item.createdAt.toISOString(),
          })),
          createdAt: first.createdAt.toISOString(),
          updatedAt: last.updatedAt.toISOString(),
        };
      }
    }

    const isAlternativeFor = targetAlternatives.map((item) => ({
      sourceMedicineId: item.sourceMedicine.id,
      sourceMedicineName: item.sourceMedicine.name,
      sourceForm: item.sourceMedicine.form,
      sourceCompositionText: item.sourceMedicine.composition.displayText,
    }));

    return { doNotUse, isAlternativeFor };
  }

  /**
   * Create approved alternatives for a source medicine (Admin only).
   */
  static async createAlternatives(
    userId: string,
    input: CreateMedicineAlternativeInput,
    db: typeof prisma = prisma,
  ): Promise<PublicAlternativeGroup> {
    const uniqueAlternativeIds = [...new Set(input.alternativeMedicineIds)];
    if (uniqueAlternativeIds.includes(input.sourceMedicineId)) {
      throw new AppError(400, 'BAD_REQUEST', 'A medicine cannot be an alternative to itself');
    }

    // 1-3b. Execute independent validation reads concurrently via Promise.all
    const [sourceMedicine, existingActiveCount, altMedicines, conflictingLinks] = await Promise.all([
      db.medicine.findUnique({
        where: { id: input.sourceMedicineId },
        select: medicineSelect,
      }),
      db.medicineAlternative.count({
        where: {
          sourceMedicineId: input.sourceMedicineId,
          alternativeMedicine: { active: true },
        },
      }),
      db.medicine.findMany({
        where: {
          id: { in: uniqueAlternativeIds },
          active: true,
        },
        select: medicineSelect,
      }),
      typeof db.medicineAlternative.findMany === 'function'
        ? db.medicineAlternative.findMany({
            where: {
              OR: [
                {
                  sourceMedicineId: { in: uniqueAlternativeIds },
                  alternativeMedicine: { active: true },
                },
                {
                  sourceMedicineId: { in: uniqueAlternativeIds },
                  alternativeMedicineId: input.sourceMedicineId,
                },
              ],
            },
            select: { sourceMedicineId: true, alternativeMedicineId: true },
            take: 1,
          })
        : Promise.resolve([]),
    ]);

    if (!sourceMedicine || !sourceMedicine.active) {
      throw new AppError(404, 'NOT_FOUND', 'Source medicine not found or inactive');
    }

    if (existingActiveCount > 0) {
      throw new AppError(
        409,
        'CONFLICT',
        'Approved alternatives already exist for this medicine. Please edit the existing entry.',
      );
    }

    if (altMedicines.length !== uniqueAlternativeIds.length) {
      throw new AppError(
        400,
        'BAD_REQUEST',
        'One or more selected alternative medicines could not be found or are inactive',
      );
    }

    // Block circular / chained recommendations (AUD-044)
    if (conflictingLinks.length > 0) {
      throw new AppError(
        400,
        'CIRCULAR_OR_CHAINED_ALTERNATIVE',
        'Selected alternative medicine is itself marked as Do Not Use or creates a circular recommendation.',
      );
    }

    // 4. Bulk-create in transaction (cleaning up any orphaned links to inactive medicines first)
    const createdRows = await db.$transaction(async (tx) => {
      await tx.medicineAlternative.deleteMany({
        where: { sourceMedicineId: input.sourceMedicineId },
      });

      const altDelegate = tx.medicineAlternative as typeof tx.medicineAlternative & {
        createManyAndReturn?: (args: {
          data: Array<{
            sourceMedicineId: string;
            alternativeMedicineId: string;
            createdById: string;
          }>;
          select: {
            id: true;
            alternativeMedicineId: true;
            createdAt: true;
            updatedAt: true;
          };
        }) => Promise<
          Array<{
            id: string;
            alternativeMedicineId: string;
            createdAt: Date;
            updatedAt: Date;
          }>
        >;
      };

      const rowsData = uniqueAlternativeIds.map((altId) => ({
        sourceMedicineId: input.sourceMedicineId,
        alternativeMedicineId: altId,
        createdById: userId,
      }));

      if (typeof altDelegate.createManyAndReturn === 'function') {
        return altDelegate.createManyAndReturn({
          data: rowsData,
          select: {
            id: true,
            alternativeMedicineId: true,
            createdAt: true,
            updatedAt: true,
          },
        });
      }

      await tx.medicineAlternative.createMany({ data: rowsData });
      return tx.medicineAlternative.findMany({
        where: { sourceMedicineId: input.sourceMedicineId },
        select: {
          id: true,
          alternativeMedicineId: true,
          createdAt: true,
          updatedAt: true,
        },
        orderBy: { createdAt: 'asc' },
      });
    });

    // 5. Send exactly one notification to all active users
    const altMedById = new Map(altMedicines.map((m) => [m.id, m]));
    const altNames = altMedicines.map((m) => m.name);
    try {
      await NotificationService.createForRole(
        'ALL',
        {
          type: 'MEDICINE_ALTERNATIVE_CREATED',
          priority: 'UPDATE',
          title: 'Medicine Alternative Added',
          message: `Do Not Use: ${sourceMedicine.name} → Approved Alternative(s): ${altNames.join(', ')}`,
          entityType: 'MEDICINE_ALTERNATIVE',
          entityId: input.sourceMedicineId,
          metadata: {
            sourceMedicineId: input.sourceMedicineId,
            sourceMedicineName: sourceMedicine.name,
            alternativeMedicineIds: uniqueAlternativeIds,
            alternativeMedicineNames: altNames,
          },
        },
        { db },
      );
    } catch (err) {
      logger.warn({ err, sourceMedicineId: input.sourceMedicineId }, 'Failed to emit MEDICINE_ALTERNATIVE_CREATED notification');
    }

    const first = createdRows[0];
    if (!first) {
      throw new AppError(500, 'INTERNAL_SERVER_ERROR', 'Failed to create alternative items');
    }

    return {
      sourceMedicine: {
        id: sourceMedicine.id,
        name: sourceMedicine.name,
        form: sourceMedicine.form,
        packQuantity: Number(sourceMedicine.packQuantity),
        packUnit: sourceMedicine.packUnit,
        compositionText: sourceMedicine.composition.displayText,
        active: sourceMedicine.active,
      },
      alternatives: createdRows.map((item) => {
        const altMed = altMedById.get(item.alternativeMedicineId)!;
        return {
          id: item.id,
          medicine: {
            id: altMed.id,
            name: altMed.name,
            form: altMed.form,
            packQuantity: Number(altMed.packQuantity),
            packUnit: altMed.packUnit,
            compositionText: altMed.composition.displayText,
            active: altMed.active,
          },
          createdAt: item.createdAt.toISOString(),
        };
      }),
      createdAt: first.createdAt.toISOString(),
      updatedAt: first.updatedAt.toISOString(),
    };
  }

  /**
   * Update approved alternatives for a source medicine (Admin only).
   */
  static async updateAlternatives(
    userId: string,
    sourceMedicineId: string,
    input: UpdateMedicineAlternativeInput,
    db: typeof prisma = prisma,
  ): Promise<PublicAlternativeGroup> {
    const uniqueAlternativeIds = [...new Set(input.alternativeMedicineIds)];

    if (uniqueAlternativeIds.includes(sourceMedicineId)) {
      throw new AppError(400, 'BAD_REQUEST', 'A medicine cannot be an alternative to itself');
    }

    // 1-3b. Execute independent validation reads concurrently via Promise.all
    const [sourceMedicine, existingCount, altMedicines, conflictingLinks] = await Promise.all([
      db.medicine.findUnique({
        where: { id: sourceMedicineId },
        select: medicineSelect,
      }),
      db.medicineAlternative.count({
        where: { sourceMedicineId },
      }),
      db.medicine.findMany({
        where: {
          id: { in: uniqueAlternativeIds },
          active: true,
        },
        select: medicineSelect,
      }),
      typeof db.medicineAlternative.findMany === 'function'
        ? db.medicineAlternative.findMany({
            where: {
              OR: [
                {
                  sourceMedicineId: { in: uniqueAlternativeIds },
                  alternativeMedicine: { active: true },
                },
                {
                  sourceMedicineId: { in: uniqueAlternativeIds },
                  alternativeMedicineId: sourceMedicineId,
                },
              ],
            },
            select: { sourceMedicineId: true, alternativeMedicineId: true },
            take: 1,
          })
        : Promise.resolve([]),
    ]);

    if (!sourceMedicine || !sourceMedicine.active) {
      throw new AppError(404, 'NOT_FOUND', 'Source medicine not found or inactive');
    }

    if (existingCount === 0) {
      throw new AppError(404, 'NOT_FOUND', 'No existing alternatives found for this medicine');
    }

    if (altMedicines.length !== uniqueAlternativeIds.length) {
      throw new AppError(
        400,
        'BAD_REQUEST',
        'One or more selected alternative medicines could not be found or are inactive',
      );
    }

    // Block circular / chained recommendations (AUD-044)
    if (conflictingLinks.length > 0) {
      throw new AppError(
        400,
        'CIRCULAR_OR_CHAINED_ALTERNATIVE',
        'Selected alternative medicine is itself marked as Do Not Use or creates a circular recommendation.',
      );
    }

    // 4. Bulk-update atomically in transaction
    const createdRows = await db.$transaction(async (tx) => {
      await tx.medicineAlternative.deleteMany({
        where: { sourceMedicineId },
      });

      const altDelegate = tx.medicineAlternative as typeof tx.medicineAlternative & {
        createManyAndReturn?: (args: {
          data: Array<{
            sourceMedicineId: string;
            alternativeMedicineId: string;
            createdById: string;
          }>;
          select: {
            id: true;
            alternativeMedicineId: true;
            createdAt: true;
            updatedAt: true;
          };
        }) => Promise<
          Array<{
            id: string;
            alternativeMedicineId: string;
            createdAt: Date;
            updatedAt: Date;
          }>
        >;
      };

      const rowsData = uniqueAlternativeIds.map((altId) => ({
        sourceMedicineId,
        alternativeMedicineId: altId,
        createdById: userId,
      }));

      if (typeof altDelegate.createManyAndReturn === 'function') {
        return altDelegate.createManyAndReturn({
          data: rowsData,
          select: {
            id: true,
            alternativeMedicineId: true,
            createdAt: true,
            updatedAt: true,
          },
        });
      }

      await tx.medicineAlternative.createMany({ data: rowsData });
      return tx.medicineAlternative.findMany({
        where: { sourceMedicineId },
        select: {
          id: true,
          alternativeMedicineId: true,
          createdAt: true,
          updatedAt: true,
        },
        orderBy: { createdAt: 'asc' },
      });
    });

    // 5. Send notification
    const altMedById = new Map(altMedicines.map((m) => [m.id, m]));
    const altNames = altMedicines.map((m) => m.name);
    try {
      await NotificationService.createForRole(
        'ALL',
        {
          type: 'MEDICINE_ALTERNATIVE_UPDATED',
          priority: 'UPDATE',
          title: 'Medicine Alternative Updated',
          message: `Updated approved alternatives for ${sourceMedicine.name}: ${altNames.join(', ')}`,
          entityType: 'MEDICINE_ALTERNATIVE',
          entityId: sourceMedicineId,
          metadata: {
            sourceMedicineId,
            sourceMedicineName: sourceMedicine.name,
            alternativeMedicineIds: uniqueAlternativeIds,
            alternativeMedicineNames: altNames,
          },
        },
        { db },
      );
    } catch (err) {
      logger.warn({ err, sourceMedicineId }, 'Failed to emit MEDICINE_ALTERNATIVE_UPDATED notification');
    }

    const first = createdRows[0];
    if (!first) {
      throw new AppError(500, 'INTERNAL_SERVER_ERROR', 'Failed to update alternative items');
    }

    return {
      sourceMedicine: {
        id: sourceMedicine.id,
        name: sourceMedicine.name,
        form: sourceMedicine.form,
        packQuantity: Number(sourceMedicine.packQuantity),
        packUnit: sourceMedicine.packUnit,
        compositionText: sourceMedicine.composition.displayText,
        active: sourceMedicine.active,
      },
      alternatives: createdRows.map((item) => {
        const altMed = altMedById.get(item.alternativeMedicineId)!;
        return {
          id: item.id,
          medicine: {
            id: altMed.id,
            name: altMed.name,
            form: altMed.form,
            packQuantity: Number(altMed.packQuantity),
            packUnit: altMed.packUnit,
            compositionText: altMed.composition.displayText,
            active: altMed.active,
          },
          createdAt: item.createdAt.toISOString(),
        };
      }),
      createdAt: first.createdAt.toISOString(),
      updatedAt: first.updatedAt.toISOString(),
    };
  }

  /**
   * Delete all alternatives for a source medicine (Admin only).
   */
  static async deleteAlternatives(
    _userId: string,
    sourceMedicineId: string,
    db: typeof prisma = prisma,
  ): Promise<{ success: boolean; message: string }> {
    const existing = await db.medicineAlternative.findFirst({
      where: { sourceMedicineId },
      include: {
        sourceMedicine: { select: { name: true } },
      },
    });

    if (!existing) {
      throw new AppError(404, 'NOT_FOUND', 'No alternatives found for this medicine');
    }

    const sourceMedicineName = existing.sourceMedicine.name;

    await db.medicineAlternative.deleteMany({
      where: { sourceMedicineId },
    });

    try {
      await NotificationService.createForRole(
        'ALL',
        {
          type: 'MEDICINE_ALTERNATIVE_DELETED',
          priority: 'UPDATE',
          title: 'Medicine Alternative Removed',
          message: `Alternative recommendations removed for ${sourceMedicineName}`,
          entityType: 'MEDICINE_ALTERNATIVE',
          entityId: sourceMedicineId,
          metadata: {
            sourceMedicineId,
            sourceMedicineName,
          },
        },
        { db },
      );
    } catch (err) {
      logger.warn({ err, sourceMedicineId }, 'Failed to emit MEDICINE_ALTERNATIVE_DELETED notification');
    }

    return { success: true, message: 'Medicine alternatives removed successfully' };
  }
}
