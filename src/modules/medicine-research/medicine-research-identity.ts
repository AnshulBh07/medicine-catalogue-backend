import crypto from 'node:crypto';
import type { CompositionSaltUnit } from '@prisma/client/index';
import type { AiMedicineForm } from '../ocr/ocr-ai-extraction.schemas.js';
import {
  canonicalizeVerifiedSpelling,
  mapRawIngredientUnitToCanonical,
  normalizeSaltNameForResolution,
  resolveExtractedComposition,
  type CompositionResolverStore,
} from '../ocr/ocr-composition-resolver.service.js';
import type { MedicineResearchRequestInput } from './medicine-research.schemas.js';

export const RESEARCH_IDENTITY_CACHE_VERSION = 'v3';

export type CanonicalResearchRoute =
  | 'ORAL'
  | 'PARENTERAL'
  | 'TOPICAL'
  | 'INHALATION'
  | 'OPHTHALMIC'
  | 'OTIC'
  | 'NASAL'
  | 'RECTAL'
  | 'VAGINAL'
  | 'SUBLINGUAL'
  | 'TRANSDERMAL'
  | 'UNSPECIFIED';

export interface CanonicalResearchSaltIdentity {
  canonicalSaltKey: string;
  resolvedSaltId: string | null;
  canonicalName: string;
  printedName: string;
  amount: number | null;
  unit: CompositionSaltUnit | null;
  rawUnit: string | null;
  perAmount: number | null;
  perUnit: CompositionSaltUnit | null;
  rawPerUnit: string | null;
}

export interface CanonicalResearchIdentity {
  cacheVersion: string;
  cacheKey: string;
  keyType: 'CANONICAL_SALT_COMBINATION' | 'BRAND_FALLBACK';
  salts: CanonicalResearchSaltIdentity[];
  dosageForm: AiMedicineForm | 'UNSPECIFIED';
  route: CanonicalResearchRoute;
  concentrationBasis: string | null;
  canonicalIdentitySummary: string;
  secondaryBrandName: string | null;
  secondaryManufacturerName: string | null;
}

export function normalizeRouteOfAdministration(
  explicitRoute: string | null | undefined,
  dosageForm: AiMedicineForm | null | undefined,
): CanonicalResearchRoute {
  const raw = explicitRoute?.trim().toLowerCase() ?? '';
  if (raw) {
    if (/\b(?:oral|by\s+mouth|p\.?o\.?)\b/.test(raw)) return 'ORAL';
    if (/\b(?:iv|im|sc|subcutaneous|intravenous|intramuscular|parenteral|injection|infusion)\b/.test(raw)) {
      return 'PARENTERAL';
    }
    if (/\b(?:ophthalmic|eye)\b/.test(raw)) return 'OPHTHALMIC';
    if (/\b(?:otic|ear)\b/.test(raw)) return 'OTIC';
    if (/\b(?:nasal|intranasal)\b/.test(raw)) return 'NASAL';
    if (/\b(?:inhalation|inhaled|respiratory)\b/.test(raw)) return 'INHALATION';
    if (/\b(?:sublingual|buccal)\b/.test(raw)) return 'SUBLINGUAL';
    if (/\b(?:rectal)\b/.test(raw)) return 'RECTAL';
    if (/\b(?:vaginal)\b/.test(raw)) return 'VAGINAL';
    if (/\b(?:transdermal)\b/.test(raw)) return 'TRANSDERMAL';
    if (/\b(?:topical|external|cutaneous|dermal)\b/.test(raw)) return 'TOPICAL';
  }

  switch (dosageForm) {
    case 'TABLET':
    case 'CAPSULE':
    case 'SYRUP':
    case 'SUSPENSION':
    case 'LIQUID':
      return 'ORAL';
    case 'INJECTION':
      return 'PARENTERAL';
    case 'CREAM':
    case 'OINTMENT':
    case 'GEL':
    case 'LOTION':
      return 'TOPICAL';
    case 'INHALER':
      return 'INHALATION';
    default:
      return 'UNSPECIFIED';
  }
}

function formatExactNumber(n: number): string {
  // Exact decimal representation without trailing zeroes or rounding
  const str = Number(n.toPrecision(12)).toString();
  return str.includes('.') ? str.replace(/\.?0+$/, '') : str;
}

/**
 * Normalizes equivalent mass units (G / MG / MCG) to a single canonical base (MCG)
 * so equivalent strengths such as "1 G" and "1000 MG" or "0.5 MG" and "500 MCG"
 * produce the exact same canonical research cache identity.
 */
export function normalizeStrengthForCacheKey(
  amount: number | null,
  unit: CompositionSaltUnit | null,
): { normalizedAmount: string; normalizedUnit: string } {
  if (amount === null || !Number.isFinite(amount) || !unit) {
    return {
      normalizedAmount: amount !== null && Number.isFinite(amount) ? formatExactNumber(amount) : 'UNSPEC',
      normalizedUnit: unit ?? 'UNSPEC',
    };
  }

  switch (unit) {
    case 'G':
      return {
        normalizedAmount: formatExactNumber(amount * 1_000_000),
        normalizedUnit: 'MCG',
      };
    case 'MG':
      return {
        normalizedAmount: formatExactNumber(amount * 1_000),
        normalizedUnit: 'MCG',
      };
    case 'MCG':
      return {
        normalizedAmount: formatExactNumber(amount),
        normalizedUnit: 'MCG',
      };
    default:
      return {
        normalizedAmount: formatExactNumber(amount),
        normalizedUnit: unit,
      };
  }
}

function normalizeConcentrationBasisString(
  explicitBasis: string | null | undefined,
  salts: readonly CanonicalResearchSaltIdentity[],
  strengthText: string | null | undefined,
): string | null {
  if (explicitBasis && explicitBasis.trim()) {
    const m = explicitBasis.match(/(\d+(?:\.\d+)?)?\s*(ml|g|gm|mg)\b/i);
    if (m?.[2]) {
      const amt = m[1] ? formatExactNumber(Number(m[1])) : '1';
      const u = mapRawIngredientUnitToCanonical(m[2]) ?? m[2].toUpperCase();
      return `PER_${amt}_${u}`;
    }
    return explicitBasis.trim().toUpperCase().replace(/\s+/g, '_');
  }

  const ratios = salts
    .filter((s) => s.perAmount !== null && s.perUnit !== null)
    .map((s) => `PER_${formatExactNumber(s.perAmount!)}_${s.perUnit!}`);
  if (ratios.length > 0) {
    const unique = Array.from(new Set(ratios)).sort();
    return unique.join('+');
  }

  if (strengthText && /\/\s*\d*(?:\.\d+)?\s*(?:ml|g|gm)\b/i.test(strengthText)) {
    const m = strengthText.match(/\/\s*(\d+(?:\.\d+)?)?\s*(ml|g|gm)\b/i);
    if (m?.[2]) {
      const amt = m[1] ? formatExactNumber(Number(m[1])) : '1';
      const u = mapRawIngredientUnitToCanonical(m[2]) ?? m[2].toUpperCase();
      return `PER_${amt}_${u}`;
    }
  }

  return null;
}

/**
 * Builds a deterministic canonical research identity anchored on normalized
 * active salts, exact strengths/ratios, dosage form, route, and concentration basis.
 *
 * Brand name is retained strictly as a secondary verification/source-ranking signal
 * and is NEVER used as the primary cache key when canonical salts exist.
 */
export async function buildCanonicalResearchIdentity(
  input: MedicineResearchRequestInput,
  options?: {
    compositionStore?: CompositionResolverStore;
    skipCatalogueLookup?: boolean;
  },
): Promise<CanonicalResearchIdentity> {
  const dosageForm: AiMedicineForm | 'UNSPECIFIED' = input.dosageForm ?? 'UNSPECIFIED';
  const route = normalizeRouteOfAdministration(input.routeOfAdministration, input.dosageForm);
  const secondaryBrandName = input.brandName?.trim() || null;
  const secondaryManufacturerName = input.manufacturerName?.trim() || null;

  const rawSalts = (input.salts ?? []).filter((s) => s.name.trim().length > 0);

  let canonicalSalts: CanonicalResearchSaltIdentity[] = [];
  if (rawSalts.length > 0) {
    const resolved = await resolveExtractedComposition(
      rawSalts.map((s) => ({
        rawText:
          s.amount && s.unit
            ? `${s.name.trim()} ${s.amount} ${s.unit}${s.perAmount && s.perUnit ? `/${s.perAmount} ${s.perUnit}` : ''}`
            : s.name.trim(),
        name: s.name.trim(),
        strengthText: s.amount && s.unit ? `${s.amount} ${s.unit}` : null,
        amount: s.amount ?? null,
        unit: s.unit ?? null,
        perAmount: s.perAmount ?? null,
        perUnit: s.perUnit ?? null,
        isEquivalentExpression: /\b(?:eq\.?\s*to|equivalent\s+to)\b/i.test(s.name),
        sourceImageIndex: null,
      })),
      {
        store: options?.compositionStore,
        skipCatalogueLookup: options?.skipCatalogueLookup,
        skipCompositionLookup: true,
      },
    );

    canonicalSalts = resolved.ingredients.map((ing, idx) => {
      const orig = rawSalts[idx];
      const normName = normalizeSaltNameForResolution(
        ing.resolvedSaltName ?? ing.activeExpressionName ?? ing.printedName,
      );
      const canonName = canonicalizeVerifiedSpelling(normName);
      const resolvedId = ing.resolvedSaltId ?? orig?.saltId?.trim() ?? null;
      // Always anchor canonicalSaltKey on the canonical normalized INN name (NEVER salt UUID)
      // so Create mode (saltId: null) and Edit mode (saltId: <uuid>) hit the exact same cache entry.
      const canonicalSaltKey = `name:${canonName}`;
      const perUnitCanonical = ing.perUnit ? mapRawIngredientUnitToCanonical(ing.perUnit) : null;
      return {
        canonicalSaltKey,
        resolvedSaltId: resolvedId,
        canonicalName: ing.resolvedSaltName ?? canonName,
        printedName: orig?.name.trim() ?? ing.printedName,
        amount: ing.amount,
        unit: ing.unit,
        rawUnit: ing.rawUnit,
        perAmount: ing.perAmount,
        perUnit: perUnitCanonical,
        rawPerUnit: ing.perUnit,
      };
    });

    // Deterministic order-independent sort for canonical cache identity
    canonicalSalts.sort((a, b) => {
      if (a.canonicalSaltKey !== b.canonicalSaltKey) {
        return a.canonicalSaltKey.localeCompare(b.canonicalSaltKey);
      }
      const normA = normalizeStrengthForCacheKey(a.amount, a.unit);
      const normB = normalizeStrengthForCacheKey(b.amount, b.unit);
      if (normA.normalizedUnit !== normB.normalizedUnit) {
        return normA.normalizedUnit.localeCompare(normB.normalizedUnit);
      }
      return normA.normalizedAmount.localeCompare(normB.normalizedAmount);
    });
  }

  const concentrationBasis = normalizeConcentrationBasisString(
    input.concentrationBasis,
    canonicalSalts,
    input.strengthText,
  );

  const keyType: CanonicalResearchIdentity['keyType'] =
    canonicalSalts.length > 0 ? 'CANONICAL_SALT_COMBINATION' : 'BRAND_FALLBACK';

  const keyMaterial =
    keyType === 'CANONICAL_SALT_COMBINATION'
      ? {
          v: RESEARCH_IDENTITY_CACHE_VERSION,
          t: keyType,
          salts: canonicalSalts.map((s) => {
            const normStrength = normalizeStrengthForCacheKey(s.amount, s.unit);
            const normPer = normalizeStrengthForCacheKey(s.perAmount, s.perUnit);
            return {
              k: s.canonicalSaltKey,
              a: normStrength.normalizedAmount,
              u: normStrength.normalizedUnit,
              ru: s.unit === 'OTHER' ? (s.rawUnit?.toLowerCase().trim() ?? '') : '',
              pa: s.perAmount !== null ? normPer.normalizedAmount : '',
              pu: s.perUnit !== null ? normPer.normalizedUnit : '',
            };
          }),
          f: dosageForm,
          r: route,
          cb: concentrationBasis ?? '',
        }
      : {
          v: RESEARCH_IDENTITY_CACHE_VERSION,
          t: keyType,
          b: normalizeSaltNameForResolution(secondaryBrandName ?? ''),
          f: dosageForm,
          r: route,
          s: (input.strengthText ?? '').trim().toLowerCase().replace(/\s+/g, ' '),
          cb: concentrationBasis ?? '',
        };

  const digest = crypto
    .createHash('sha256')
    .update(JSON.stringify(keyMaterial))
    .digest('hex')
    .slice(0, 32);
  const cacheKey = `${RESEARCH_IDENTITY_CACHE_VERSION}:${digest}`;

  const saltsSummary =
    canonicalSalts.length > 0
      ? canonicalSalts
          .map((s) => {
            const qty =
              s.amount !== null && s.unit
                ? ` ${formatExactNumber(s.amount)} ${s.unit === 'OTHER' && s.rawUnit ? s.rawUnit : s.unit}`
                : '';
            const per =
              s.perAmount !== null && s.rawPerUnit
                ? `/${formatExactNumber(s.perAmount)} ${s.rawPerUnit}`
                : '';
            return `${s.canonicalName}${qty}${per}`;
          })
          .join(' + ')
      : secondaryBrandName ?? 'Unknown Medicine';

  const canonicalIdentitySummary = [
    saltsSummary,
    dosageForm !== 'UNSPECIFIED' ? dosageForm : null,
    route !== 'UNSPECIFIED' ? route : null,
    concentrationBasis ? concentrationBasis : null,
  ]
    .filter(Boolean)
    .join(' | ');

  return {
    cacheVersion: RESEARCH_IDENTITY_CACHE_VERSION,
    cacheKey,
    keyType,
    salts: canonicalSalts,
    dosageForm,
    route,
    concentrationBasis,
    canonicalIdentitySummary,
    secondaryBrandName,
    secondaryManufacturerName,
  };
}
