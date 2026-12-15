import type { CompositionSaltUnit } from '@prisma/client/index';
import { prisma } from '../../lib/prisma.js';
import {
  formatCompositionDisplayText,
  formatSaltAmount,
  getCanonicalCompositionKey,
} from '../compositions/composition.utils.js';
import type { AiIngredientItem } from './ocr-ai-extraction.schemas.js';

export type IngredientResolutionStatus =
  | 'RESOLVED_EXACT'
  | 'RESOLVED_SYNONYM'
  | 'AMBIGUOUS'
  | 'UNRESOLVED'
  | 'MISSING_STRENGTH';

export interface ResolvedSaltCandidate {
  saltId: string;
  saltName: string;
  matchType: 'EXACT' | 'VERIFIED_SPELLING' | 'EXPLICIT_EQUIVALENT';
}

export interface ResolvedCompositionIngredient {
  printedName: string;
  rawText: string;
  activeExpressionName: string;
  amount: number | null;
  unit: CompositionSaltUnit | null;
  rawUnit: string | null;
  strengthText: string | null;
  perAmount: number | null;
  perUnit: string | null;
  isEquivalentExpression: boolean;
  sourceImageIndex: number | null;
  evidence: string;
  resolutionStatus: IngredientResolutionStatus;
  resolvedSaltId: string | null;
  resolvedSaltName: string | null;
  candidates: ResolvedSaltCandidate[];
  reason: string | null;
}

export interface MatchedCatalogueComposition {
  id: string;
  displayText: string;
}

export interface ResolvedCompositionProposal {
  ingredients: ResolvedCompositionIngredient[];
  matchedComposition: MatchedCatalogueComposition | null;
  canonicalDisplayText: string | null;
  canonicalKey: string | null;
  allSaltsResolved: boolean;
  allStrengthsPresent: boolean;
  unresolvedCount: number;
  ambiguousCount: number;
  missingStrengthCount: number;
  requiresManualResolution: boolean;
  catalogueLookupPerformed: boolean;
}

export interface CompositionResolverSaltRecord {
  id: string;
  name: string;
  active: boolean;
}

export interface CompositionResolverCompositionRecord {
  id: string;
  displayText: string;
  active: boolean;
  compositionSaltLinks: Array<{
    compositionSalt: {
      saltId: string;
      amount: number | { toNumber(): number };
      unit: CompositionSaltUnit;
      salt: {
        id: string;
        name: string;
        active: boolean;
      };
    };
  }>;
}

export interface CompositionResolverStore {
  salt: {
    findMany(args: {
      where: { active: boolean };
      select: { id: true; name: true; active: true };
    }): Promise<CompositionResolverSaltRecord[]>;
  };
  composition: {
    findMany(args: {
      where: { active: boolean };
      include: {
        compositionSaltLinks: {
          include: {
            compositionSalt: {
              include: {
                salt: { select: { id: true; name: true; active: true } };
              };
            };
          };
        };
      };
    }): Promise<CompositionResolverCompositionRecord[]>;
  };
}

/**
 * Verified pharmacopoeial pure-spelling equivalents ONLY (identical chemical entity).
 * Never maps distinct salts or free-acid vs salt-form unless an explicit "Eq. to" clause
 * appears verbatim on the packaging.
 */
const VERIFIED_SPELLING_EQUIVALENTS: Record<string, string> = {
  amoxycillin: 'amoxicillin',
  acetaminophen: 'paracetamol',
  colecalciferol: 'cholecalciferol',
  mecobalamin: 'methylcobalamin',
  'amlodipine besilate': 'amlodipine besylate',
  'aluminium hydroxide': 'aluminum hydroxide',
  'sulphamethoxazole': 'sulfamethoxazole',
  'frusemide': 'furosemide',
  'lignocaine': 'lidocaine',
  'adrenaline': 'epinephrine',
  'noradrenaline': 'norepinephrine',
  guaiphenesin: 'guaifenesin',
  'cefalexin': 'cephalexin',
  'ambroxol hcl': 'ambroxol hydrochloride',
  'terbutaline sulphate': 'terbutaline sulfate',
  'salbutamol sulphate': 'salbutamol sulfate',
  'zinc sulphate': 'zinc sulfate',
  'ferrous sulphate': 'ferrous sulfate',
  'magnesium sulphate': 'magnesium sulfate',
};

/**
 * Look-Alike / Sound-Alike (LASA) salt pairs that must never be equated.
 */
const LASA_BLOCKED_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['cefuroxime', 'cefotaxime'],
  ['cefixime', 'cefuroxime'],
  ['cefixime', 'cefotaxime'],
  ['cefpodoxime', 'cefixime'],
  ['cefpodoxime', 'cefuroxime'],
  ['cefpodoxime', 'cefotaxime'],
  ['prednisone', 'prednisolone'],
  ['hydralazine', 'hydroxyzine'],
  ['vinblastine', 'vincristine'],
  ['dopamine', 'dobutamine'],
  ['clonazepam', 'clobazam'],
  ['glipizide', 'glyburide'],
  ['carvedilol', 'captopril'],
  ['amiodarone', 'amlodipine'],
  ['metoprolol', 'metformin'],
  ['sulfadiazine', 'sulfasalazine'],
];

function isLasaBlocked(a: string, b: string): boolean {
  for (const [x, y] of LASA_BLOCKED_PAIRS) {
    if ((a === x && b === y) || (a === y && b === x)) {
      return true;
    }
  }
  return false;
}

export function normalizeSaltNameForResolution(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\.{2,}/g, ' ')
    .replace(/\b(?:i\.?\s*p\.?|b\.?\s*p\.?|u\.?\s*s\.?\s*p\.?|ph\.?\s*eur\.?)\b/gi, ' ')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function canonicalizeVerifiedSpelling(normalizedName: string): string {
  const direct = VERIFIED_SPELLING_EQUIVALENTS[normalizedName];
  if (direct) return direct;
  // Pure British IP vs USAN spelling normalization for identical sulphate/sulfate & sulphur/sulfur ions
  const britishNormalized = normalizedName
    .replace(/\bsulphate\b/g, 'sulfate')
    .replace(/\bsulphur\b/g, 'sulfur')
    .replace(/\bhcl\b/g, 'hydrochloride');
  return VERIFIED_SPELLING_EQUIVALENTS[britishNormalized] ?? britishNormalized;
}

export function mapRawIngredientUnitToCanonical(
  rawUnit: string | null | undefined,
): CompositionSaltUnit | null {
  if (!rawUnit || !rawUnit.trim()) return null;
  const cleaned = rawUnit.trim().toLowerCase().replace(/\.$/, '').replace(/\s+/g, ' ');
  if (cleaned === 'mg' || cleaned === 'milligram' || cleaned === 'milligrams') return 'MG';
  if (
    cleaned === 'mcg' ||
    cleaned === 'µg' ||
    cleaned === 'μg' ||
    cleaned === 'ug' ||
    cleaned === 'microgram' ||
    cleaned === 'micrograms'
  ) {
    return 'MCG';
  }
  if (cleaned === 'g' || cleaned === 'gm' || cleaned === 'gms' || cleaned === 'gram' || cleaned === 'grams') {
    return 'G';
  }
  if (cleaned === 'ml' || cleaned === 'milliliter' || cleaned === 'milliliters') return 'ML';
  if (cleaned === 'iu' || cleaned === 'i.u') return 'IU';
  if (
    cleaned === '%' ||
    cleaned === 'percent' ||
    cleaned === '% w/v' ||
    cleaned === '% w/w' ||
    cleaned === '% v/v' ||
    cleaned.startsWith('%')
  ) {
    return 'PERCENT';
  }
  if (
    /(?:million|billion|lakh|crore)?\s*(?:spores|cfu)\b/i.test(cleaned) ||
    cleaned === 'other'
  ) {
    return 'OTHER';
  }
  return 'OTHER';
}

const STRENGTH_SUFFIX_PATTERN =
  /\s*\d+(?:\.\d+)?\s*(?:million\s+spores|billion\s+spores|million\s+cfu|billion\s+cfu|spores|cfu|mg|mcg|µg|μg|ug|gms?|grams?|g|ml|iu|i\.u\.?|%\s*(?:w\/v|w\/w|v\/v)?)(?:\s*(?:\/|\bper\b)\s*\d*(?:\.\d+)?\s*(?:ml|g|gm|mg))?\.?\s*$/i;

/**
 * Extracts explicit active ingredient name when "Eq. to <active>" / "Equivalent to <active>"
 * appears verbatim in rawText. Returns null when no explicit equivalence statement is present.
 */
export function extractExplicitEquivalentActiveName(rawText: string): string | null {
  const eqMatch = rawText.match(/\b(?:eq\.?\s*to|equivalent\s+to)\s+(.+)$/i);
  if (!eqMatch?.[1]) {
    return null;
  }
  const stripped = eqMatch[1]
    .replace(/\.{2,}/g, ' ')
    .replace(STRENGTH_SUFFIX_PATTERN, '')
    .replace(/\b(?:i\.?\s*p\.?|b\.?\s*p\.?|u\.?\s*s\.?\s*p\.?|ph\.?\s*eur\.?)\b/gi, ' ')
    .replace(/[:;,.-]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  return stripped.length >= 2 ? stripped : null;
}

function toNumeric(val: number | { toNumber(): number }): number {
  return typeof val === 'number' ? val : val.toNumber();
}

function findSaltCandidates(
  printedName: string,
  explicitEqActiveName: string | null,
  activeSalts: readonly CompositionResolverSaltRecord[],
): ResolvedSaltCandidate[] {
  const normPrinted = normalizeSaltNameForResolution(printedName);
  const canonPrinted = canonicalizeVerifiedSpelling(normPrinted);
  const normEq = explicitEqActiveName
    ? normalizeSaltNameForResolution(explicitEqActiveName)
    : null;
  const canonEq = normEq ? canonicalizeVerifiedSpelling(normEq) : null;

  // Priority 1: Exact normalized match on printed name or explicit Eq. to active name
  const exactMatches: ResolvedSaltCandidate[] = [];
  for (const salt of activeSalts) {
    const normSalt = normalizeSaltNameForResolution(salt.name);
    if (!normSalt) continue;
    if (normEq && normSalt === normEq) {
      exactMatches.push({
        saltId: salt.id,
        saltName: salt.name,
        matchType: 'EXPLICIT_EQUIVALENT',
      });
    } else if (normPrinted && normSalt === normPrinted) {
      exactMatches.push({
        saltId: salt.id,
        saltName: salt.name,
        matchType: 'EXACT',
      });
    }
  }
  if (exactMatches.length > 0) {
    return exactMatches;
  }

  // Priority 2: Verified spelling equivalent on explicit Eq. to active name OR printed name
  const spellingMatches: ResolvedSaltCandidate[] = [];
  for (const salt of activeSalts) {
    const normSalt = normalizeSaltNameForResolution(salt.name);
    if (!normSalt) continue;
    const canonSalt = canonicalizeVerifiedSpelling(normSalt);

    if (
      (normPrinted && isLasaBlocked(normPrinted, normSalt)) ||
      (normEq && isLasaBlocked(normEq, normSalt))
    ) {
      continue;
    }

    if (canonEq && canonSalt === canonEq) {
      spellingMatches.push({
        saltId: salt.id,
        saltName: salt.name,
        matchType: 'EXPLICIT_EQUIVALENT',
      });
    } else if (canonPrinted && canonSalt === canonPrinted) {
      spellingMatches.push({
        saltId: salt.id,
        saltName: salt.name,
        matchType: 'VERIFIED_SPELLING',
      });
    }
  }

  return spellingMatches;
}

/**
 * Resolves structured extracted ingredients against existing active Salt and Composition
 * records in PostgreSQL (strictly read-only). Never invents missing strengths, never
 * creates duplicate salts/compositions, and marks unresolved/ambiguous ingredients explicitly.
 */
export async function resolveExtractedComposition(
  ingredients: readonly AiIngredientItem[],
  options?: {
    store?: CompositionResolverStore;
    skipCatalogueLookup?: boolean;
    /** Skip full Composition table join when caller only needs Salt resolution (e.g. medicine research identity). */
    skipCompositionLookup?: boolean;
  },
): Promise<ResolvedCompositionProposal> {
  if (!ingredients || ingredients.length === 0) {
    return {
      ingredients: [],
      matchedComposition: null,
      canonicalDisplayText: null,
      canonicalKey: null,
      allSaltsResolved: false,
      allStrengthsPresent: false,
      unresolvedCount: 0,
      ambiguousCount: 0,
      missingStrengthCount: 0,
      requiresManualResolution: false,
      catalogueLookupPerformed: false,
    };
  }

  let activeSalts: CompositionResolverSaltRecord[] = [];
  let activeCompositions: CompositionResolverCompositionRecord[] = [];
  let catalogueLookupPerformed = false;

  if (!options?.skipCatalogueLookup) {
    const db = options?.store ?? (prisma as unknown as CompositionResolverStore);
    try {
      const saltsPromise = db.salt.findMany({
        where: { active: true },
        select: { id: true, name: true, active: true },
      });
      const compositionsPromise = options?.skipCompositionLookup
        ? Promise.resolve<CompositionResolverCompositionRecord[]>([])
        : db.composition.findMany({
            where: { active: true },
            include: {
              compositionSaltLinks: {
                include: {
                  compositionSalt: {
                    include: {
                      salt: { select: { id: true, name: true, active: true } },
                    },
                  },
                },
              },
            },
          });

      [activeSalts, activeCompositions] = await Promise.all([saltsPromise, compositionsPromise]);
      catalogueLookupPerformed = true;
    } catch {
      // Graceful degradation when DB is unavailable (e.g. isolated unit tests)
      catalogueLookupPerformed = false;
    }
  }

  const resolvedIngredients: ResolvedCompositionIngredient[] = ingredients.map((item) => {
    const rawText = item.rawText.trim();
    const printedName = item.name.trim();
    const explicitEqName = extractExplicitEquivalentActiveName(rawText);
    const activeExpressionName = explicitEqName ?? printedName;

    const amount =
      typeof item.amount === 'number' && Number.isFinite(item.amount) && item.amount > 0
        ? item.amount
        : null;
    const rawUnit = item.unit?.trim() || null;
    const canonicalUnit = mapRawIngredientUnitToCanonical(rawUnit);
    const hasStrength = amount !== null && canonicalUnit !== null;

    const candidates = catalogueLookupPerformed
      ? findSaltCandidates(printedName, explicitEqName, activeSalts)
      : [];

    let resolutionStatus: IngredientResolutionStatus;
    let resolvedSaltId: string | null = null;
    let resolvedSaltName: string | null = null;
    let reason: string | null = null;

    if (candidates.length === 1) {
      const winner = candidates[0]!;
      resolvedSaltId = winner.saltId;
      resolvedSaltName = winner.saltName;
      if (!hasStrength) {
        resolutionStatus = 'MISSING_STRENGTH';
        reason = `Salt "${winner.saltName}" resolved, but strength amount or unit is missing and must be entered manually.`;
      } else {
        resolutionStatus =
          winner.matchType === 'EXACT' ? 'RESOLVED_EXACT' : 'RESOLVED_SYNONYM';
        if (winner.matchType === 'EXPLICIT_EQUIVALENT') {
          reason = `Resolved via explicit packaging "Eq. to ${explicitEqName}" expression.`;
        } else if (winner.matchType === 'VERIFIED_SPELLING') {
          reason = `Resolved via verified pharmaceutical spelling equivalent to "${winner.saltName}".`;
        }
      }
    } else if (candidates.length > 1) {
      resolutionStatus = 'AMBIGUOUS';
      reason = `Multiple catalogue salts matched "${activeExpressionName}"; manual selection is required.`;
    } else if (!hasStrength) {
      resolutionStatus = 'MISSING_STRENGTH';
      reason = catalogueLookupPerformed
        ? `Salt "${activeExpressionName}" was not found in active catalogue and strength is missing.`
        : `Strength amount or unit is missing for "${activeExpressionName}".`;
    } else {
      resolutionStatus = 'UNRESOLVED';
      reason = catalogueLookupPerformed
        ? `No active catalogue salt matched "${activeExpressionName}"; manual selection or verification is required.`
        : 'Catalogue salt lookup was not available; verify salt selection manually.';
    }

    return {
      printedName,
      rawText,
      activeExpressionName,
      amount,
      unit: canonicalUnit,
      rawUnit,
      strengthText: item.strengthText?.trim() || (amount !== null && rawUnit ? `${formatSaltAmount(amount)} ${rawUnit}` : null),
      perAmount: item.perAmount ?? null,
      perUnit: item.perUnit?.trim() || null,
      isEquivalentExpression: item.isEquivalentExpression || Boolean(explicitEqName),
      sourceImageIndex: item.sourceImageIndex,
      evidence: rawText,
      resolutionStatus,
      resolvedSaltId,
      resolvedSaltName,
      candidates,
      reason,
    };
  });

  const unresolvedCount = resolvedIngredients.filter(
    (i) => i.resolutionStatus === 'UNRESOLVED',
  ).length;
  const ambiguousCount = resolvedIngredients.filter(
    (i) => i.resolutionStatus === 'AMBIGUOUS',
  ).length;
  const missingStrengthCount = resolvedIngredients.filter(
    (i) => i.resolutionStatus === 'MISSING_STRENGTH' || i.amount === null || i.unit === null,
  ).length;

  const allSaltsResolved =
    resolvedIngredients.length > 0 &&
    resolvedIngredients.every((i) => i.resolvedSaltId !== null);
  const allStrengthsPresent =
    resolvedIngredients.length > 0 &&
    resolvedIngredients.every((i) => i.amount !== null && i.unit !== null);

  // Build canonical display text matching existing composition.utils.ts format
  const canonicalDisplayText = allStrengthsPresent
    ? formatCompositionDisplayText(
        resolvedIngredients.map((i) => ({
          saltId: i.resolvedSaltId ?? undefined,
          name: i.resolvedSaltName ?? i.activeExpressionName,
          amount: i.amount!,
          unit: i.unit!,
        })),
      )
    : null;

  // Check for exact order-independent existing Composition reuse ONLY when all salts & strengths
  // are resolved and all salt IDs are unique (never match by displayText similarity!)
  let matchedComposition: MatchedCatalogueComposition | null = null;
  let canonicalKey: string | null = null;

  if (allSaltsResolved && allStrengthsPresent) {
    const saltIdSet = new Set(resolvedIngredients.map((i) => i.resolvedSaltId!));
    if (saltIdSet.size === resolvedIngredients.length) {
      canonicalKey = getCanonicalCompositionKey(
        resolvedIngredients.map((i) => ({
          saltId: i.resolvedSaltId!,
          amount: i.amount!,
          unit: i.unit!,
        })),
      );

      if (catalogueLookupPerformed) {
        for (const comp of activeCompositions) {
          if (!comp.active) continue;
          const links = comp.compositionSaltLinks;
          if (links.length !== resolvedIngredients.length) continue;
          if (links.some((l) => !l.compositionSalt.salt.active)) continue;

          const compKey = getCanonicalCompositionKey(
            links.map((l) => ({
              saltId: l.compositionSalt.saltId,
              amount: toNumeric(l.compositionSalt.amount),
              unit: l.compositionSalt.unit,
            })),
          );

          if (compKey === canonicalKey) {
            matchedComposition = {
              id: comp.id,
              displayText: comp.displayText,
            };
            break;
          }
        }
      }
    }
  }

  return {
    ingredients: resolvedIngredients,
    matchedComposition,
    canonicalDisplayText,
    canonicalKey,
    allSaltsResolved,
    allStrengthsPresent,
    unresolvedCount,
    ambiguousCount,
    missingStrengthCount,
    requiresManualResolution: !allSaltsResolved || !allStrengthsPresent || ambiguousCount > 0,
    catalogueLookupPerformed,
  };
}
