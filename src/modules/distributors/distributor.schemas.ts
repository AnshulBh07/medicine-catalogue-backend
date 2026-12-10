import { z } from 'zod';

const optionalTrimmed = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => (v === '' ? null : v))
    .nullable()
    .optional();

export const listDistributorsSchema = z.object({
  search: z.string().trim().max(255).optional(),
  includeInactive: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

export const createDistributorSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1, 'Distributor name is required')
      .max(255)
      .transform((v) => v.replace(/\s+/g, ' ')),
    contactPerson: optionalTrimmed(150),
    phone: optionalTrimmed(20),
    email: optionalTrimmed(255),
    address: optionalTrimmed(2000),
    gstin: z
      .string()
      .trim()
      .max(20)
      .transform((v) => (v === '' ? null : v.toUpperCase()))
      .nullable()
      .optional(),
    drugLicenseNumber: optionalTrimmed(100),
    notes: optionalTrimmed(5000),
  })
  .strict();

export type ListDistributorsInput = z.infer<typeof listDistributorsSchema>;
export type CreateDistributorInput = z.infer<typeof createDistributorSchema>;
