import { z } from 'zod';
import {
  boundedJsonValue,
  strictMoney,
  strictPercent,
} from '../../common/validation.utils.js';

const money = strictMoney();
const discountPercent = strictPercent('Discount percent');
const gstPercent = strictPercent('GST percent');
const jsonValue = boundedJsonValue;

export const commercialDetailsMedicineIdSchema = z.object({
  medicineId: z.string().uuid(),
});

export const commercialDetailsBatchIdSchema = z.object({
  batchId: z.string().uuid(),
});

const commercialDetailsBaseFields = {
  purchaseRate: money,
  mrp: money,
  discountPercent,
  gstPercent,
  scheme: jsonValue.nullable().optional(),
  privateNotes: z.string().trim().max(100000).nullable().optional(),
};

export const createCommercialDetailsSchema = z
  .object({
    ...commercialDetailsBaseFields,
    gstPercent: gstPercent.optional().default(0),
  })
  .strict();

export const updateCommercialDetailsSchema = z
  .object(commercialDetailsBaseFields)
  .partial()
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be provided',
  });

export type CreateCommercialDetailsInput = z.infer<typeof createCommercialDetailsSchema>;
export type UpdateCommercialDetailsInput = z.infer<typeof updateCommercialDetailsSchema>;
