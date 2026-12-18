import { Prisma, type $Enums } from '@prisma/client/index';

export const STRIP_BASED_FORMS: ReadonlySet<$Enums.MedicineForm> = new Set([
  'TABLET',
  'CAPSULE',
]);

/**
 * Explicit scalar field selection for Medicine matching the schema prior to migration
 * `20261218000000_packaging_strip_fields_and_ci_salt_uniqueness` (omits `stripsPerPack` and `unitsPerStrip`).
 * Used as a read/write resilience fallback if the backend runs against a database where
 * the optional strip-packaging columns have not yet been migrated.
 */
export const LEGACY_MEDICINE_SCALAR_SELECT = {
  id: true,
  name: true,
  compositionId: true,
  form: true,
  packQuantity: true,
  packUnit: true,
  shortDescription: true,
  imageUrl: true,
  uses: true,
  recommendedAgeGroup: true,
  directions: true,
  warnings: true,
  storageInstructions: true,
  barcode: true,
  prescriptionRequired: true,
  manufacturerId: true,
  mrId: true,
  active: true,
  createdAt: true,
  updatedAt: true,
} as const;

export const isMissingStripPackagingColumnError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') {
    return false;
  }

  const code =
    error instanceof Prisma.PrismaClientKnownRequestError
      ? error.code
      : (error as { code?: unknown }).code;

  if (code !== 'P2022' && code !== '42703') {
    return false;
  }

  const message = typeof (error as { message?: unknown }).message === 'string'
    ? (error as { message: string }).message
    : '';

  let metaText = '';
  if ('meta' in error && (error as { meta?: unknown }).meta !== undefined) {
    try {
      metaText = JSON.stringify((error as { meta?: unknown }).meta);
    } catch {
      metaText = '';
    }
  }

  const combined = `${message} ${metaText}`;
  return combined.includes('stripsPerPack') || combined.includes('unitsPerStrip');
};

export const isStripBasedForm = (form: $Enums.MedicineForm | string): boolean =>
  STRIP_BASED_FORMS.has(form as $Enums.MedicineForm);

export const calculateTotalUnits = (
  stripsPerPack: number | null | undefined,
  unitsPerStrip: number | null | undefined,
): number | null => {
  if (
    typeof stripsPerPack === 'number' &&
    Number.isInteger(stripsPerPack) &&
    stripsPerPack > 0 &&
    typeof unitsPerStrip === 'number' &&
    Number.isInteger(unitsPerStrip) &&
    unitsPerStrip > 0
  ) {
    return stripsPerPack * unitsPerStrip;
  }
  return null;
};

export const formatPackagingNotation = (
  stripsPerPack: number | null | undefined,
  unitsPerStrip: number | null | undefined,
): string | null => {
  const total = calculateTotalUnits(stripsPerPack, unitsPerStrip);
  if (total === null) return null;
  return `${stripsPerPack} × ${unitsPerStrip}`;
};
