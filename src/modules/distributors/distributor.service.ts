import type { Distributor, Prisma } from '@prisma/client/index';
import { AppError } from '../../common/errors/app-error.js';
import { prisma } from '../../lib/prisma.js';
import type { CreateDistributorInput, ListDistributorsInput } from './distributor.schemas.js';

export type PublicDistributor = {
  id: string;
  name: string;
  contactPerson: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  gstin: string | null;
  drugLicenseNumber: string | null;
  notes: string | null;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
};

const toPublicDistributor = (d: Distributor): PublicDistributor => ({
  id: d.id,
  name: d.name,
  contactPerson: d.contactPerson,
  phone: d.phone,
  email: d.email,
  address: d.address,
  gstin: d.gstin,
  drugLicenseNumber: d.drugLicenseNumber,
  notes: d.notes,
  active: d.active,
  createdAt: d.createdAt,
  updatedAt: d.updatedAt,
});

export const listDistributors = async (
  input: ListDistributorsInput,
  db = prisma,
): Promise<PublicDistributor[]> => {
  const where: Prisma.DistributorWhereInput = {
    ...(input.includeInactive ? {} : { active: true }),
    ...(input.search
      ? {
          OR: [
            { name: { contains: input.search, mode: 'insensitive' } },
            { gstin: { contains: input.search, mode: 'insensitive' } },
            { phone: { contains: input.search, mode: 'insensitive' } },
          ],
        }
      : {}),
  };

  const rows = await db.distributor.findMany({
    where,
    orderBy: { name: 'asc' },
  });

  return rows.map(toPublicDistributor);
};

export const createDistributor = async (
  input: CreateDistributorInput,
  db = prisma,
): Promise<PublicDistributor> => {
  const [existingByGstin, existingByName] = await Promise.all([
    input.gstin
      ? db.distributor.findFirst({
          where: {
            gstin: { equals: input.gstin, mode: 'insensitive' },
            active: true,
          },
          select: { id: true, name: true },
        })
      : Promise.resolve(null),
    db.distributor.findFirst({
      where: {
        name: { equals: input.name, mode: 'insensitive' },
        active: true,
      },
      select: { id: true, name: true },
    }),
  ]);

  if (existingByGstin) {
    throw new AppError(
      409,
      'DUPLICATE_DISTRIBUTOR_GSTIN',
      `An active distributor with GSTIN "${input.gstin}" already exists (${existingByGstin.name}).`,
    );
  }

  if (existingByName) {
    throw new AppError(
      409,
      'DUPLICATE_DISTRIBUTOR_NAME',
      `An active distributor named "${existingByName.name}" already exists.`,
    );
  }

  const created = await db.distributor.create({
    data: {
      name: input.name,
      contactPerson: input.contactPerson ?? null,
      phone: input.phone ?? null,
      email: input.email ?? null,
      address: input.address ?? null,
      gstin: input.gstin ?? null,
      drugLicenseNumber: input.drugLicenseNumber ?? null,
      notes: input.notes ?? null,
      active: true,
    },
  });

  return toPublicDistributor(created);
};
