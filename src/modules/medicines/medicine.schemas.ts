import { $Enums } from '@prisma/client/index';
import { z } from 'zod';
import {
  boundedJsonValue,
  optionalNullablePositiveInt,
  strictMoney,
  strictPackQuantity,
  strictPercent,
  strictStrengthAmount,
} from '../../common/validation.utils.js';
import { isStripBasedForm } from '../../common/packaging.utils.js';

const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();
const optionalUrl = (max = 2048) => z.string().trim().url().max(max).nullable().optional();
const packQuantity = strictPackQuantity();
const money = strictMoney();
const discountPercent = strictPercent('Discount percent');
const gstPercent = strictPercent('GST percent');
const jsonValue: z.ZodType<unknown> = boundedJsonValue;
const strengthAmount = strictStrengthAmount();

const dateOnly = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must use YYYY-MM-DD format')
  .refine((value) => {
    const [year, month, day] = value.split('-').map(Number);
    const date = new Date(Date.UTC(year!, month! - 1, day!));
    return date.getUTCFullYear() === year
      && date.getUTCMonth() === month! - 1
      && date.getUTCDate() === day;
  }, 'Date is invalid')
  .transform((value) => new Date(`${value}T00:00:00.000Z`));

const validateDateOrder = <T extends { manufacturingDate?: Date | null; expiryDate?: Date }>(
  value: T,
  context: z.RefinementCtx,
): void => {
  if (value.manufacturingDate && value.expiryDate && value.expiryDate <= value.manufacturingDate) {
    context.addIssue({
      code: 'custom',
      path: ['expiryDate'],
      message: 'Expiry date must be after manufacturing date',
    });
  }
};

export const saltInputSchema = z
  .object({
    saltId: z.string().uuid().optional(),
    name: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .transform((v) => v.replace(/\s+/g, ' '))
      .optional(),
    saltName: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .transform((v) => v.replace(/\s+/g, ' '))
      .optional(),
    amount: strengthAmount,
    unit: z.enum($Enums.CompositionSaltUnit),
  })
  .strict()
  .refine((data) => Boolean(data.saltId || data.name || data.saltName), {
    message: 'Either saltId, name, or saltName must be provided',
  });

export const commercialDetailsNestedSchema = z.object({
  purchaseRate: money.optional().default(0),
  mrp: money,
  discountPercent: discountPercent.optional().default(0),
  gstPercent: gstPercent.optional().default(0),
  scheme: jsonValue.nullable().optional(),
  privateNotes: optionalText(100000),
}).strict();

export const updateCommercialDetailsNestedSchema = z.object({
  purchaseRate: money.optional(),
  mrp: money.optional(),
  discountPercent: discountPercent.optional(),
  gstPercent: gstPercent.optional(),
  scheme: jsonValue.nullable().optional(),
  privateNotes: optionalText(100000),
}).strict();

export const firstBatchNestedSchema = z.object({
  batchNumber: z.string().trim().min(1).max(100),
  manufacturingDate: dateOnly.nullable().optional(),
  expiryDate: dateOnly,
  purchaseRate: money.optional().default(0),
  mrp: money.optional(),
  discountPercent: discountPercent.optional().default(0),
  gstPercent: gstPercent.optional().default(0),
  scheme: jsonValue.nullable().optional(),
  privateNotes: optionalText(100000),
  commercialDetails: commercialDetailsNestedSchema.optional(),
}).strict().superRefine(validateDateOrder);

const validateDuplicateSalts = (
  salts: Array<z.infer<typeof saltInputSchema>> | undefined,
  context: z.RefinementCtx,
  pathPrefix: 'salts' | 'compositionSalts',
) => {
  if (!salts || salts.length <= 1) return;
  const seenNames = new Set<string>();
  const seenIds = new Set<string>();
  for (let i = 0; i < salts.length; i++) {
    const s = salts[i];
    if (!s) continue;
    const rawName = (s.name || s.saltName)?.trim().toLowerCase();
    if (rawName) {
      if (seenNames.has(rawName)) {
        context.addIssue({
          code: 'custom',
          path: [pathPrefix, i, s.name ? 'name' : 'saltName'],
          message: `Duplicate salt '${s.name || s.saltName}' provided. Each salt in the composition must be unique`,
        });
      }
      seenNames.add(rawName);
    }
    if (s.saltId) {
      if (seenIds.has(s.saltId)) {
        context.addIssue({
          code: 'custom',
          path: [pathPrefix, i, 'saltId'],
          message: `Duplicate salt ID '${s.saltId}' provided. Each salt in the composition must be unique`,
        });
      }
      seenIds.add(s.saltId);
    }
  }
};

const medicineFields = {
  name: z.string().trim().min(1).max(255),
  form: z.enum($Enums.MedicineForm),
  packQuantity: packQuantity.optional(),
  packUnit: z.enum($Enums.MedicinePackUnit),
  stripsPerPack: optionalNullablePositiveInt('Strips per pack'),
  unitsPerStrip: optionalNullablePositiveInt('Units per strip'),
  shortDescription: optionalText(100000),
  imageUrl: optionalUrl(2048),
  uses: optionalText(100000),
  recommendedAgeGroup: optionalText(100),
  directions: optionalText(100000),
  warnings: optionalText(100000),
  storageInstructions: optionalText(100000),
  barcode: z.string().trim().max(100).transform((val) => (val === '' ? null : val)).nullable().optional(),
  prescriptionRequired: z.boolean(),
  manufacturerId: z.string().uuid().optional(),
  manufacturerName: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .transform((v) => v.replace(/\s+/g, ' '))
    .optional(),
  mrId: z.string().uuid().nullable().optional(),
};

export const createMedicineSchema = z
  .object({
    ...medicineFields,
    compositionId: z.string().uuid().optional(),
    salts: z.array(saltInputSchema).min(1).optional(),
    compositionSalts: z.array(saltInputSchema).min(1).optional(),
    firstBatch: firstBatchNestedSchema.optional(),
    batchNumber: z.string().trim().min(1).max(100).optional(),
    manufacturingDate: dateOnly.nullable().optional(),
    expiryDate: dateOnly.optional(),
    commercialDetails: commercialDetailsNestedSchema.optional(),
    purchaseRate: money.optional(),
    mrp: money.optional(),
    discountPercent: discountPercent.optional(),
    gstPercent: gstPercent.optional(),
    scheme: jsonValue.nullable().optional(),
    privateNotes: optionalText(100000),
  })
  .strict()
  .superRefine((data, context) => {
    const hasCompositionId = Boolean(data.compositionId);
    const hasSalts =
      (data.salts && data.salts.length > 0) ||
      (data.compositionSalts && data.compositionSalts.length > 0);
    if (!hasCompositionId && !hasSalts) {
      context.addIssue({
        code: 'custom',
        path: ['compositionId'],
        message: 'Either compositionId or a non-empty list of salts must be provided',
      });
    }

    if (!data.manufacturerId && !data.manufacturerName) {
      context.addIssue({
        code: 'custom',
        path: ['manufacturerId'],
        message: 'Either manufacturerId or manufacturerName must be provided',
      });
    }

    if (data.manufacturingDate && data.expiryDate) {
      validateDateOrder(data as { manufacturingDate: Date; expiryDate: Date }, context);
    }

    if (data.batchNumber && !data.expiryDate && !data.firstBatch) {
      context.addIssue({
        code: 'custom',
        path: ['expiryDate'],
        message: 'Expiry date is required when batchNumber is provided',
      });
    }

    const hasTopLevelCommercial =
      data.purchaseRate !== undefined ||
      data.discountPercent !== undefined ||
      data.gstPercent !== undefined ||
      data.scheme !== undefined ||
      data.privateNotes !== undefined;
    if (
      hasTopLevelCommercial &&
      !data.firstBatch &&
      !data.commercialDetails &&
      data.mrp === undefined
    ) {
      context.addIssue({
        code: 'custom',
        path: ['mrp'],
        message: 'MRP is required when providing initial commercial details',
      });
    }

    if (data.salts) validateDuplicateSalts(data.salts, context, 'salts');
    if (data.compositionSalts) validateDuplicateSalts(data.compositionSalts, context, 'compositionSalts');

    const hasStrips = data.stripsPerPack !== undefined && data.stripsPerPack !== null;
    const hasUnitsPerStrip = data.unitsPerStrip !== undefined && data.unitsPerStrip !== null;

    if (hasStrips !== hasUnitsPerStrip) {
      context.addIssue({
        code: 'custom',
        path: [hasStrips ? 'unitsPerStrip' : 'stripsPerPack'],
        message: 'Both stripsPerPack and unitsPerStrip must be provided together',
      });
    }

    if ((hasStrips || hasUnitsPerStrip) && !isStripBasedForm(data.form)) {
      context.addIssue({
        code: 'custom',
        path: [hasStrips ? 'stripsPerPack' : 'unitsPerStrip'],
        message: 'Strip packaging fields (stripsPerPack, unitsPerStrip) are only applicable to TABLET and CAPSULE dosage forms',
      });
    }

    if (!hasStrips && !hasUnitsPerStrip && data.packQuantity === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['packQuantity'],
        message: 'Pack quantity is required when strip packaging is not provided',
      });
    }
  });

export const updateMedicineSchema = z
  .object({
    ...medicineFields,
    compositionId: z.string().uuid().optional(),
    salts: z.array(saltInputSchema).min(1).optional(),
    compositionSalts: z.array(saltInputSchema).min(1).optional(),
    commercialDetailsBatchId: z.string().uuid().optional(),
    commercialDetails: updateCommercialDetailsNestedSchema.optional(),
    purchaseRate: money.optional(),
    mrp: money.optional(),
    discountPercent: discountPercent.optional(),
    gstPercent: gstPercent.optional(),
    scheme: jsonValue.nullable().optional(),
    privateNotes: optionalText(100000),
    active: z.boolean().optional(),
  })
  .partial()
  .strict()
  .superRefine((data, context) => {
    if (Object.keys(data).length === 0) {
      context.addIssue({
        code: 'custom',
        message: 'At least one field must be provided',
      });
    }
    if (data.salts) validateDuplicateSalts(data.salts, context, 'salts');
    if (data.compositionSalts) validateDuplicateSalts(data.compositionSalts, context, 'compositionSalts');

    const hasStrips = data.stripsPerPack !== undefined && data.stripsPerPack !== null;
    const hasUnitsPerStrip = data.unitsPerStrip !== undefined && data.unitsPerStrip !== null;
    const clearedStrips = data.stripsPerPack === null;
    const clearedUnitsPerStrip = data.unitsPerStrip === null;

    if (hasStrips && clearedUnitsPerStrip) {
      context.addIssue({
        code: 'custom',
        path: ['unitsPerStrip'],
        message: 'Both stripsPerPack and unitsPerStrip must be provided together',
      });
    }
    if (hasUnitsPerStrip && clearedStrips) {
      context.addIssue({
        code: 'custom',
        path: ['stripsPerPack'],
        message: 'Both stripsPerPack and unitsPerStrip must be provided together',
      });
    }
    if ((hasStrips || hasUnitsPerStrip) && data.form !== undefined && !isStripBasedForm(data.form)) {
      context.addIssue({
        code: 'custom',
        path: [hasStrips ? 'stripsPerPack' : 'unitsPerStrip'],
        message: 'Strip packaging fields (stripsPerPack, unitsPerStrip) are only applicable to TABLET and CAPSULE dosage forms',
      });
    }
  });

export const medicineIdSchema = z.object({
  id: z.string().uuid(),
});

export const medicineSortFieldSchema = z.enum([
  'name',
  'mrp',
  'margin',
  'packQuantity',
  'createdAt',
  'updatedAt',
]);

export const sortOrderSchema = z.enum(['asc', 'desc']);

export const listMedicinesSchema = z.object({
  search: z.string().trim().optional(),
  form: z.enum($Enums.MedicineForm).optional(),
  manufacturerId: z.string().uuid().optional(),
  mrId: z.string().uuid().optional(),
  saltId: z.string().uuid().optional(),
  minPrice: z.coerce.number().min(0).optional(),
  maxPrice: z.coerce.number().min(0).optional(),
  minMrp: z.coerce.number().min(0).optional(),
  maxMrp: z.coerce.number().min(0).optional(),
  sortBy: medicineSortFieldSchema.default('name').optional(),
  sortOrder: sortOrderSchema.default('asc').optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  includeInactive: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
});

export type MedicineSortField = z.infer<typeof medicineSortFieldSchema>;
export type SortOrder = z.infer<typeof sortOrderSchema>;
export type CreateMedicineInput = z.infer<typeof createMedicineSchema>;
export type UpdateMedicineInput = z.infer<typeof updateMedicineSchema>;
export type ListMedicinesInput = z.infer<typeof listMedicinesSchema>;
