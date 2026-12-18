import type { $Enums } from '@prisma/client/index';

export const STRIP_BASED_FORMS: ReadonlySet<$Enums.MedicineForm> = new Set([
  'TABLET',
  'CAPSULE',
]);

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
