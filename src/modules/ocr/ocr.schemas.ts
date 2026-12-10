import { z } from 'zod';

export const scanMedicinePhotoItemSchema = z.object({
  uri: z.string().optional(),
  base64: z.string().optional(),
  text: z.string().optional(),
  label: z.string().optional(),
});

export const scanMedicinePhotosSchema = z.object({
  images: z.array(scanMedicinePhotoItemSchema).min(1, 'At least one photo or text is required'),
});

export type ScanMedicinePhotosInput = z.infer<typeof scanMedicinePhotosSchema>;
export type ScanMedicinePhotoItem = z.infer<typeof scanMedicinePhotoItemSchema>;

const medicineFormEnum = z.enum([
  'TABLET',
  'CAPSULE',
  'SYRUP',
  'LIQUID',
  'SUSPENSION',
  'OINTMENT',
  'CREAM',
  'GEL',
  'POWDER',
  'INJECTION',
  'DROPS',
  'SPRAY',
  'INHALER',
  'LOTION',
  'SOLUTION',
  'OTHER',
]);

const medicinePackUnitEnum = z.enum([
  'TABLET',
  'CAPSULE',
  'ML',
  'MG',
  'G',
  'PIECE',
  'VIAL',
  'AMPULE',
  'BOTTLE',
  'TUBE',
  'SACHET',
  'OTHER',
]);

const compositionSaltUnitEnum = z.enum([
  'MG',
  'MCG',
  'G',
  'ML',
  'IU',
  'PERCENT',
  'OTHER',
]);

export const strengthComponentSchema = z.object({
  amount: z.number().positive().max(1000000),
  unit: compositionSaltUnitEnum,
  perAmount: z.number().positive().max(100000).optional(),
  perUnit: compositionSaltUnitEnum.optional(),
  formatted: z.string().max(100).optional(),
});

export const matchCatalogueSchema = z
  .object({
    medicineName: z.string().trim().min(1).max(255).nullable().optional(),
    compositionText: z.string().trim().min(1).max(2000).nullable().optional(),
    strength: z
      .object({
        displayText: z.string().trim().max(255).optional(),
        components: z.array(strengthComponentSchema).max(10),
      })
      .nullable()
      .optional(),
    dosageForm: medicineFormEnum.nullable().optional(),
    packSize: z
      .object({
        quantity: z.number().positive().max(100000),
        unit: medicinePackUnitEnum,
      })
      .nullable()
      .optional(),
    manufacturer: z
      .object({
        name: z.string().trim().min(1).max(255),
        role: z.enum(['MANUFACTURER', 'MARKETER', 'UNKNOWN']).optional(),
        marketerName: z.string().trim().max(255).nullable().optional(),
      })
      .nullable()
      .optional(),
    maxCandidates: z.number().int().min(1).max(20).optional(),
  })
  .strict()
  .refine(
    (data) =>
      Boolean(
        data.medicineName ||
          data.compositionText ||
          (data.strength && data.strength.components.length > 0) ||
          data.manufacturer?.name,
      ),
    {
      message:
        'At least one structured extraction field (medicineName, compositionText, strength, or manufacturer) is required for catalogue matching.',
    },
  );

export const resolveCompositionRequestSchema = z
  .object({
    ingredients: z
      .array(
        z
          .object({
            rawText: z.string().trim().min(1).max(300),
            name: z.string().trim().min(1).max(200),
            strengthText: z.string().trim().min(1).max(120).nullable().optional().default(null),
            amount: z.number().finite().positive().max(1_000_000).nullable().optional().default(null),
            unit: z.string().trim().min(1).max(60).nullable().optional().default(null),
            perAmount: z.number().finite().positive().max(100_000).nullable().optional(),
            perUnit: z.string().trim().min(1).max(60).nullable().optional(),
            isEquivalentExpression: z.boolean().optional().default(false),
            sourceImageIndex: z.number().int().min(0).max(3).nullable().optional().default(null),
          })
          .strict(),
      )
      .min(1, 'At least one ingredient is required')
      .max(20),
  })
  .strict();

export type ResolveCompositionRequestInput = z.infer<typeof resolveCompositionRequestSchema>;
export type MatchCatalogueInput = z.infer<typeof matchCatalogueSchema>;
