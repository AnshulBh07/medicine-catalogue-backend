import type {
  CompositionSaltUnit,
  MedicineForm,
  MedicinePackUnit,
} from '@prisma/client/index';
import { prisma } from '../../lib/prisma.js';
import type { MatchCatalogueInput } from './ocr.schemas.js';

export type CatalogueMatchOutcome =
  | 'EXACT_MATCH'
  | 'STRONG_CANDIDATE'
  | 'POSSIBLE_MATCH'
  | 'AMBIGUOUS'
  | 'NO_MATCH'
  | 'INCOMPATIBLE';

export type CandidateClassification =
  | 'EXACT_MATCH'
  | 'STRONG_CANDIDATE'
  | 'POSSIBLE_MATCH'
  | 'INCOMPATIBLE';

export type FieldMatchStatus =
  | 'EXACT'
  | 'STRONG'
  | 'PARTIAL'
  | 'UNIT_CONVERTED_MATCH'
  | 'MARKETER_ONLY'
  | 'MISMATCH'
  | 'UNRESOLVED'
  | 'MISSING';

export interface CriticalMismatchRecord {
  field: 'composition' | 'strength' | 'dosageForm' | 'releaseProfile';
  code:
    | 'COMPOSITION_MISMATCH'
    | 'COMBINATION_MISMATCH'
    | 'STRENGTH_MISMATCH'
    | 'UNIT_MISMATCH'
    | 'DOSAGE_FORM_MISMATCH'
    | 'RELEASE_PROFILE_MISMATCH';
  message: string;
}

export interface NameMatchEvidence {
  status: 'EXACT' | 'STRONG' | 'PARTIAL' | 'WEAK' | 'MISSING';
  extractedName: string | null;
  catalogueName: string;
  /** Sørensen-Dice/Jaccard character trigram similarity in [0, 1] — lexical only, not clinical probability. */
  trigramSimilarity: number;
  /** Jaccard token overlap in [0, 1]. */
  tokenOverlap: number;
  /** Normalized Levenshtein edit similarity in [0, 1]. */
  editSimilarity: number;
  releaseProfileMismatch: boolean;
  notes: string[];
}

export interface CompositionMatchEvidence {
  status: 'EXACT' | 'PARTIAL' | 'MISMATCH' | 'UNRESOLVED' | 'MISSING';
  extractedText: string | null;
  catalogueDisplayText: string;
  matchedSalts: Array<{
    extractedSalt: string;
    catalogueSaltId: string;
    catalogueSaltName: string;
    catalogueAmount: number;
    catalogueUnit: CompositionSaltUnit;
    matchType: 'EXACT' | 'SYNONYM' | 'FUZZY';
  }>;
  unmatchedExtractedSalts: string[];
  unmatchedCatalogueSalts: string[];
  combinationMismatch: boolean;
  notes: string[];
}

export interface StrengthMatchEvidence {
  status: 'EXACT' | 'UNIT_CONVERTED_MATCH' | 'MISMATCH' | 'MISSING';
  extractedDisplayText: string | null;
  catalogueStrengths: string[];
  mismatchType?: 'VALUE_DIFFERENCE' | 'UNIT_DIFFERENCE' | 'RATIO_DIFFERENCE' | 'COUNT_DIFFERENCE';
  notes: string[];
}

export interface DosageFormMatchEvidence {
  status: 'EXACT' | 'MISMATCH' | 'MISSING';
  extractedForm: MedicineForm | null;
  catalogueForm: MedicineForm;
  notes: string[];
}

export interface ManufacturerMatchEvidence {
  status: 'EXACT' | 'PARTIAL' | 'MARKETER_ONLY' | 'MISMATCH' | 'MISSING';
  extractedName: string | null;
  extractedRole: 'MANUFACTURER' | 'MARKETER' | 'UNKNOWN' | null;
  catalogueName: string;
  notes: string[];
}

export interface PackSizeMatchEvidence {
  status: 'EXACT' | 'MISMATCH' | 'MISSING';
  extractedDisplayText: string | null;
  catalogueQuantity: number;
  catalogueUnit: MedicinePackUnit;
  notes: string[];
}

export interface CatalogueMatchCandidate {
  medicineId: string;
  name: string;
  form: MedicineForm;
  packQuantity: number;
  packUnit: MedicinePackUnit;
  prescriptionRequired: boolean;
  composition: {
    id: string;
    displayText: string;
    salts: Array<{
      saltId: string;
      saltName: string;
      amount: number;
      unit: CompositionSaltUnit;
    }>;
  };
  manufacturer: {
    id: string;
    name: string;
  };
  classification: CandidateClassification;
  /** Deterministic ranking key derived from compatibility tier and field evidence; NOT a clinical probability. */
  rankScore: number;
  evidence: {
    medicineName: NameMatchEvidence;
    composition: CompositionMatchEvidence;
    strength: StrengthMatchEvidence;
    dosageForm: DosageFormMatchEvidence;
    manufacturer: ManufacturerMatchEvidence;
    packSize: PackSizeMatchEvidence;
  };
  criticalMismatches: CriticalMismatchRecord[];
  lasaWarnings: string[];
}

export interface MatchCatalogueResult {
  outcome: CatalogueMatchOutcome;
  candidates: CatalogueMatchCandidate[];
  ambiguityReasons: string[];
  missingEvidenceFields: string[];
  totalCandidatesEvaluated: number;
  scoringDisclaimer: string;
}

export interface CatalogueMedicineRecord {
  id: string;
  name: string;
  form: MedicineForm;
  packQuantity: number | { toNumber(): number };
  packUnit: MedicinePackUnit;
  prescriptionRequired: boolean;
  active: boolean;
  manufacturer: {
    id: string;
    name: string;
    active: boolean;
  };
  composition: {
    id: string;
    displayText: string;
    active: boolean;
    compositionSaltLinks: Array<{
      compositionSalt: {
        id: string;
        amount: number | { toNumber(): number };
        unit: CompositionSaltUnit;
        salt: {
          id: string;
          name: string;
          active: boolean;
        };
      };
    }>;
  };
}

export interface CatalogueSaltRecord {
  id: string;
  name: string;
  active: boolean;
}

export interface CatalogueMatchStore {
  salt: {
    findMany(args: unknown): Promise<CatalogueSaltRecord[]>;
  };
  medicine: {
    findMany(args: unknown): Promise<CatalogueMedicineRecord[]>;
  };
}

interface ParsedSaltToken {
  rawText: string;
  name: string;
  normalizedName: string;
  amount: number | null;
  unit: CompositionSaltUnit | null;
  rawUnit?: string;
  perAmount?: number;
  perUnit?: CompositionSaltUnit;
}

const MAX_DB_SALT_CANDIDATES = 50;
const MAX_DB_MEDICINE_CANDIDATES = 60;
const MAX_DB_HIGH_PRECISION_CANDIDATES = 30;
const MAX_DB_FALLBACK_CANDIDATES = 30;

/**
 * Explicit, clinically identical pharmaceutical spelling synonyms ONLY.
 * Never maps different therapeutic molecules.
 */
const PHARMACEUTICAL_SPELLING_SYNONYMS: Record<string, string> = {
  amoxycillin: 'amoxicillin',
  'amoxycillin trihydrate': 'amoxicillin',
  'amoxicillin trihydrate': 'amoxicillin',
  acetaminophen: 'paracetamol',
  'potassium clavulanate': 'clavulanic acid',
  'potassium clavulanate diluted': 'clavulanic acid',
  clavulanate: 'clavulanic acid',
  'pantoprazole sodium': 'pantoprazole',
  'pantoprazole sodium sesquihydrate': 'pantoprazole',
  'rabeprazole sodium': 'rabeprazole',
  'omeprazole magnesium': 'omeprazole',
  'cetirizine hydrochloride': 'cetirizine',
  'cetirizine dihydrochloride': 'cetirizine',
  'levocetirizine dihydrochloride': 'levocetirizine',
  'diclofenac sodium': 'diclofenac',
  'diclofenac potassium': 'diclofenac',
  'diclofenac diethylamine': 'diclofenac',
  'ceftriaxone sodium': 'ceftriaxone',
  'anhydrous ceftriaxone': 'ceftriaxone',
  'azithromycin dihydrate': 'azithromycin',
  'metformin hydrochloride': 'metformin',
  'atorvastatin calcium': 'atorvastatin',
  'amlodipine besylate': 'amlodipine',
  'amlodipine besilate': 'amlodipine',
  'telmisartan': 'telmisartan',
  'losartan potassium': 'losartan',
  'montelukast sodium': 'montelukast',
  'domperidone maleate': 'domperidone',
  'ondansetron hydrochloride': 'ondansetron',
  'ciprofloxacin hydrochloride': 'ciprofloxacin',
  'ofloxacin': 'ofloxacin',
  'vitamin d3': 'cholecalciferol',
  colecalciferol: 'cholecalciferol',
  'vitamin b12': 'methylcobalamin',
  mecobalamin: 'methylcobalamin',
};

/**
 * Known Look-Alike / Sound-Alike (LASA) salt pairs that must NEVER be fuzzy-matched
 * to each other even when their edit distance is small.
 */
const LASA_BLOCKED_SALT_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['cefuroxime', 'cefotaxime'],
  ['cefixime', 'cefuroxime'],
  ['cefixime', 'cefotaxime'],
  ['prednisone', 'prednisolone'],
  ['hydralazine', 'hydroxyzine'],
  ['vinblastine', 'vincristine'],
  ['dopamine', 'dobutamine'],
  ['clonidine', 'klonopin'],
  ['clonazepam', 'clobazam'],
  ['glipizide', 'glyburide'],
  ['carvedilol', 'captopril'],
  ['amiodarone', 'amlodipine'],
  ['metoprolol', 'metformin'],
  ['sulfadiazine', 'sulfasalazine'],
];

const RELEASE_PROFILE_PATTERNS: ReadonlyArray<{
  tag: string;
  pattern: RegExp;
}> = [
  { tag: 'SR', pattern: /\b(?:sr|s\.r\.|sustained[\s-]?release)\b/i },
  { tag: 'ER', pattern: /\b(?:er|e\.r\.|extended[\s-]?release)\b/i },
  { tag: 'CR', pattern: /\b(?:cr|c\.r\.|controlled[\s-]?release)\b/i },
  { tag: 'XR', pattern: /\b(?:xr|x\.r\.|xl)\b/i },
  { tag: 'MR', pattern: /\b(?:mr|m\.r\.|modified[\s-]?release)\b/i },
  { tag: 'DR', pattern: /\b(?:dr|d\.r\.|delayed[\s-]?release|gastro[\s-]?resistant|enteric[\s-]?coated)\b/i },
  { tag: 'RETARD', pattern: /\bretard\b/i },
];

const CORPORATE_SUFFIX_PATTERN =
  /\b(?:pvt\.?\s*ltd\.?|private\s+limited|limited|ltd\.?|llp|inc\.?|corp\.?|corporation|pharmaceuticals?|pharma|laboratories|laboratory|labs?|healthcare|health\s+care|india)\b/gi;

const STOP_SEARCH_TOKENS = new Set([
  'tablet',
  'tablets',
  'tab',
  'tabs',
  'capsule',
  'capsules',
  'cap',
  'caps',
  'syrup',
  'suspension',
  'injection',
  'inj',
  'drops',
  'cream',
  'ointment',
  'gel',
  'powder',
  'solution',
  'ip',
  'bp',
  'usp',
  'mg',
  'mcg',
  'ml',
  'iu',
  'each',
  'contains',
  'film',
  'coated',
  'uncoated',
  'oral',
  'eq',
  'to',
  'and',
  'with',
  'for',
  'the',
]);

/* -------------------------------------------------------------------------- */
/* Stage 1: Normalization & Mathematical Lexical Metrics                       */
/* -------------------------------------------------------------------------- */

function toNumeric(val: number | { toNumber(): number }): number {
  return typeof val === 'number' ? val : val.toNumber();
}

export function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s./%]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeOcrConfusablesForComparison(text: string): string {
  return normalizeText(text)
    // First fix digits embedded inside alphabetic words (e.g. "d0lo" -> "dolo", "c1pla" -> "cipla")
    .replace(/(?<=[a-z])0(?=[a-z])/g, 'o')
    .replace(/(?<=[a-z])1(?=[a-z])/g, 'l')
    // Then fix letters adjacent to standalone numbers (e.g. "65O" -> "650", "I00" -> "100")
    .replace(/(?<=\d)[o](?=\d|\b)/g, '0')
    .replace(/(?<=\b|\d)[o](?=\d)/g, '0')
    .replace(/(?<=\d)[il](?=\d|\b)/g, '1')
    .replace(/(?<=\b|\d)[il](?=\d)/g, '1');
}

function tokenize(text: string): string[] {
  return normalizeText(text)
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

function buildTrigrams(text: string): Set<string> {
  const padded = `  ${normalizeText(text)} `;
  const trigrams = new Set<string>();
  for (let i = 0; i <= padded.length - 3; i++) {
    trigrams.add(padded.slice(i, i + 3));
  }
  return trigrams;
}

/**
 * Character trigram Jaccard similarity in [0, 1] (aligned with PostgreSQL pg_trgm).
 */
export function computeTrigramSimilarity(a: string, b: string): number {
  const normA = normalizeText(a);
  const normB = normalizeText(b);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;

  const setA = buildTrigrams(normA);
  const setB = buildTrigrams(normB);
  let intersection = 0;
  for (const tri of setA) {
    if (setB.has(tri)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : Number((intersection / union).toFixed(4));
}

export function computeTokenOverlap(a: string, b: string): number {
  const tokensA = new Set(tokenize(a));
  const tokensB = new Set(tokenize(b));
  if (tokensA.size === 0 || tokensB.size === 0) return 0;

  let intersection = 0;
  for (const tok of tokensA) {
    if (tokensB.has(tok)) intersection += 1;
  }
  const union = tokensA.size + tokensB.size - intersection;
  return union === 0 ? 0 : Number((intersection / union).toFixed(4));
}

export function computeLevenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const prev = new Array<number>(n + 1);
  const curr = new Array<number>(n + 1);

  for (let j = 0; j <= n; j++) prev[j] = j;

  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        (prev[j] ?? 0) + 1,
        (curr[j - 1] ?? 0) + 1,
        (prev[j - 1] ?? 0) + cost,
      );
    }
    for (let j = 0; j <= n; j++) prev[j] = curr[j] ?? 0;
  }

  return prev[n] ?? 0;
}

export function computeEditSimilarity(a: string, b: string): number {
  const normA = normalizeText(a);
  const normB = normalizeText(b);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  const maxLen = Math.max(normA.length, normB.length);
  const dist = computeLevenshteinDistance(normA, normB);
  return Number(Math.max(0, 1 - dist / maxLen).toFixed(4));
}

function extractReleaseProfiles(text: string): Set<string> {
  const tags = new Set<string>();
  for (const entry of RELEASE_PROFILE_PATTERNS) {
    if (entry.pattern.test(text)) {
      tags.add(entry.tag);
    }
  }
  return tags;
}

function areLasaBlockedSalts(normA: string, normB: string): boolean {
  for (const [x, y] of LASA_BLOCKED_SALT_PAIRS) {
    if ((normA === x && normB === y) || (normA === y && normB === x)) {
      return true;
    }
  }
  return false;
}

export function canonicalizeSaltName(rawName: string): string {
  const cleaned = rawName
    .toLowerCase()
    .replace(/\.{3,}/g, ' ')
    .replace(/\b(?:i\.?\s*p\.?|b\.?\s*p\.?|u\.?\s*s\.?\s*p\.?|ph\.?\s*eur\.?)\b/gi, ' ')
    .replace(/\b(?:eq\.?\s*to|equivalent\s+to|anhydrous|diluted|elemental)\b/gi, ' ')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return PHARMACEUTICAL_SPELLING_SYNONYMS[cleaned] ?? cleaned;
}

function mapUnitString(raw?: string | null): CompositionSaltUnit | null {
  if (!raw) return null;
  const u = raw.toLowerCase().replace(/\.$/, '').trim();
  if (u === 'mg') return 'MG';
  if (u === 'mcg' || u === 'µg' || u === 'ug') return 'MCG';
  if (u === 'g' || u === 'gm' || u === 'gms') return 'G';
  if (u === 'ml') return 'ML';
  if (u === 'iu') return 'IU';
  if (u === '%' || u === 'percent' || u.startsWith('%')) return 'PERCENT';
  if (/(?:million|billion|lakh|crore)?\s*(?:spores|cfu)\b/i.test(u)) return 'OTHER';
  return null;
}

function normalizeBiologicalUnit(raw?: string | null): string | null {
  if (!raw) return null;
  const match = raw
    .toLowerCase()
    .match(/\b((?:million|billion|lakh|crore)\s+(?:spores|cfu)|spores|cfu)\b/i);
  return match?.[1] ? match[1].replace(/\s+/g, ' ').trim() : null;
}

/**
 * Parses raw composition text (from Phase 2) into individual salt tokens with optional amounts/units.
 * Handles dotted leaders, multi-line "Eq. to" active-equivalent continuations, and biological/probiotic units
 * (e.g. "Lactic Acid Bacillus 60 million spores") without dropping ingredients or conflating units.
 */
export function parseCompositionTokens(compositionText: string): ParsedSaltToken[] {
  const withoutLeaders = compositionText
    .replace(/\.{3,}/g, ' ')
    .replace(/(?:\.\s+){2,}\./g, ' ');

  const strippedHeader = withoutLeaders
    .replace(
      /^(?:composition|active\s+ingredients?|ingredients?|contains|each\s+[^:]+?\s+contains)\s*[:.-]?\s*/i,
      '',
    )
    .replace(
      /^(?:each\s+[^:]+?\s+contains)\s*[:.-]?\s*/i,
      '',
    )
    .trim();

  if (!strippedHeader) return [];

  const rawSegments = strippedHeader
    .split(/(?:\s*\+\s*|\s*;\s*|\r?\n|\s*&\s*|\s+and\s+|,\s*(?=[A-Za-z]))/i)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length >= 2 && !/^(?:excipients|colou?r)\b/i.test(s));

  // Coalesce standalone "Eq. to ..." continuation segments with their preceding salt-form segment
  const segments: string[] = [];
  for (const seg of rawSegments) {
    if (/^(?:eq\.?\s*to|equivalent\s+to)\b/i.test(seg) && segments.length > 0) {
      segments[segments.length - 1] = `${segments[segments.length - 1]} ${seg}`;
    } else {
      segments.push(seg);
    }
  }

  const results: ParsedSaltToken[] = [];
  const indexByCanonical = new Map<string, number>();

  const upsertToken = (token: ParsedSaltToken) => {
    const existingIdx = indexByCanonical.get(token.normalizedName);
    if (existingIdx === undefined) {
      indexByCanonical.set(token.normalizedName, results.length);
      results.push(token);
      return;
    }
    // If earlier duplicate had no quantified strength and later equivalent provides one, retain the quantified token
    const existing = results[existingIdx];
    if (existing && existing.amount === null && token.amount !== null) {
      results[existingIdx] = token;
    }
  };

  const stripPharmacopoeia = (raw: string) =>
    raw
      .replace(/\b(?:i\.?\s*p\.?|b\.?\s*p\.?|u\.?\s*s\.?\s*p\.?)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();

  for (const segment of segments) {
    // Handle "Amoxicillin Trihydrate IP eq. to Amoxicillin 500 mg" -> prefer the active "eq. to ..." portion
    const eqMatch = segment.match(/(?:eq\.?\s*to|equivalent\s+to)\s+(.+)$/i);
    const workingSegment = eqMatch?.[1] ? eqMatch[1].trim() : segment;

    // 1. Ratio concentration: "Cetirizine 5 mg/5 ml"
    const ratioMatch = workingSegment.match(
      /^([A-Za-z][A-Za-z0-9\s\-()]+?)\s+(\d+(?:\.\d+)?)\s*(mg|mcg|µg|ug|g|gm|iu)\s*(?:\/|\bper\b)\s*(\d+(?:\.\d+)?)?\s*(ml|g|gm)\b/i,
    );
    if (ratioMatch && ratioMatch[1] && ratioMatch[2] && ratioMatch[3] && ratioMatch[5]) {
      const name = stripPharmacopoeia(ratioMatch[1]);
      const normalizedName = canonicalizeSaltName(name);
      if (normalizedName) {
        upsertToken({
          rawText: segment,
          name,
          normalizedName,
          amount: Number(ratioMatch[2]),
          unit: mapUnitString(ratioMatch[3]),
          perAmount: ratioMatch[4] ? Number(ratioMatch[4]) : 1,
          perUnit: mapUnitString(ratioMatch[5]) ?? undefined,
        });
      }
      continue;
    }

    // 2. Biological / probiotic unit: "Lactic Acid Bacillus 60 million spores", "Bacillus clausii 2 billion CFU"
    const bioMatch = workingSegment.match(
      /^([A-Za-z][A-Za-z0-9\s\-()]+?)\s+(\d+(?:\.\d+)?)\s*((?:million|billion|lakh|crore)\s+(?:spores|cfu)|spores|cfu)\b/i,
    );
    if (bioMatch && bioMatch[1] && bioMatch[2] && bioMatch[3]) {
      const name = stripPharmacopoeia(bioMatch[1]);
      const normalizedName = canonicalizeSaltName(name);
      const normalizedRawUnit = bioMatch[3].toLowerCase().replace(/\s+/g, ' ').trim();
      if (normalizedName) {
        upsertToken({
          rawText: segment,
          name,
          normalizedName,
          amount: Number(bioMatch[2]),
          unit: 'OTHER',
          rawUnit: normalizedRawUnit,
        });
      }
      continue;
    }

    // 3. Standard salt + strength: "Paracetamol IP 650 mg." or "Diclofenac 1.16% w/w"
    const standardMatch = workingSegment.match(
      /^([A-Za-z][A-Za-z0-9\s\-()]+?)\s+(\d+(?:\.\d+)?)\s*(mg|mcg|µg|ug|g|gm|iu|ml|%)(?=\b|\s|$|[,;)+/.])/i,
    );
    if (standardMatch && standardMatch[1] && standardMatch[2] && standardMatch[3]) {
      const name = stripPharmacopoeia(standardMatch[1]);
      const normalizedName = canonicalizeSaltName(name);
      if (normalizedName) {
        upsertToken({
          rawText: segment,
          name,
          normalizedName,
          amount: Number(standardMatch[2]),
          unit: mapUnitString(standardMatch[3]),
        });
      }
      continue;
    }

    // 4. Salt / biological organism name without explicit strength on the same segment
    const plainName = stripPharmacopoeia(workingSegment)
      .replace(/\b(?:tablets?|capsules?|syrup|suspension|injection)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    const normalizedName = canonicalizeSaltName(plainName);
    if (normalizedName.length >= 3 && /^[a-z]/.test(normalizedName)) {
      upsertToken({
        rawText: segment,
        name: plainName,
        normalizedName,
        amount: null,
        unit: null,
      });
    }
  }

  return results;
}

/**
 * Converts exact SI mass units (G, MG, MCG) to milligrams for lossless comparison.
 * Returns null for non-mass units (ML, IU, PERCENT, OTHER) so incompatible units are never conflated.
 */
function toMilligrams(amount: number, unit: CompositionSaltUnit): number | null {
  if (unit === 'G') return amount * 1000;
  if (unit === 'MG') return amount;
  if (unit === 'MCG') return amount / 1000;
  return null;
}

function compareStrengthValues(
  aAmount: number,
  aUnit: CompositionSaltUnit,
  bAmount: number,
  bUnit: CompositionSaltUnit,
): 'EXACT' | 'UNIT_CONVERTED_MATCH' | 'MISMATCH' {
  if (aUnit === bUnit) {
    return Math.abs(aAmount - bAmount) < 1e-6 ? 'EXACT' : 'MISMATCH';
  }

  const aMg = toMilligrams(aAmount, aUnit);
  const bMg = toMilligrams(bAmount, bUnit);
  if (aMg !== null && bMg !== null && Math.abs(aMg - bMg) < 1e-6) {
    return 'UNIT_CONVERTED_MATCH';
  }

  return 'MISMATCH';
}

/* -------------------------------------------------------------------------- */
/* Stage 2: Field-Level Compatibility Evaluators                               */
/* -------------------------------------------------------------------------- */

function evaluateNameMatch(
  extractedName: string | null | undefined,
  catalogueName: string,
): NameMatchEvidence {
  if (!extractedName || !extractedName.trim()) {
    return {
      status: 'MISSING',
      extractedName: null,
      catalogueName,
      trigramSimilarity: 0,
      tokenOverlap: 0,
      editSimilarity: 0,
      releaseProfileMismatch: false,
      notes: ['No medicine name was extracted from OCR text.'],
    };
  }

  const normExtracted = normalizeOcrConfusablesForComparison(extractedName);
  const normCatalogue = normalizeOcrConfusablesForComparison(catalogueName);

  // Strip dosage form suffixes for brand-core comparison without losing release profiles
  const stripFormWords = (s: string) =>
    s
      .replace(
        /\b(?:tablets?|tabs?|capsules?|caps?|syrup|suspension|injection|inj|drops|cream|ointment|gel|powder|solution|ip|bp|usp)\b/gi,
        ' ',
      )
      .replace(/\s+/g, ' ')
      .trim();

  const coreExtracted = stripFormWords(normExtracted);
  const coreCatalogue = stripFormWords(normCatalogue);

  const trigramFull = computeTrigramSimilarity(normExtracted, normCatalogue);
  const trigramCore = computeTrigramSimilarity(coreExtracted, coreCatalogue);
  const trigramSimilarity = Math.max(trigramFull, trigramCore);

  const tokenFull = computeTokenOverlap(normExtracted, normCatalogue);
  const tokenCore = computeTokenOverlap(coreExtracted, coreCatalogue);
  const tokenOverlap = Math.max(tokenFull, tokenCore);

  const editFull = computeEditSimilarity(normExtracted, normCatalogue);
  const editCore = computeEditSimilarity(coreExtracted, coreCatalogue);
  const editSimilarity = Math.max(editFull, editCore);

  const extractedRelease = extractReleaseProfiles(extractedName);
  const catalogueRelease = extractReleaseProfiles(catalogueName);
  const releaseProfileMismatch =
    extractedRelease.size !== catalogueRelease.size ||
    Array.from(extractedRelease).some((t) => !catalogueRelease.has(t));

  const notes: string[] = [];
  if (releaseProfileMismatch) {
    notes.push(
      `Release profile differs (extracted: ${Array.from(extractedRelease).join(', ') || 'immediate/unspecified'}; catalogue: ${Array.from(catalogueRelease).join(', ') || 'immediate/unspecified'}).`,
    );
  }

  let status: NameMatchEvidence['status'];
  if (normExtracted === normCatalogue || (coreExtracted.length > 0 && coreExtracted === coreCatalogue)) {
    status = 'EXACT';
    notes.push('Exact normalized medicine name match.');
  } else if (trigramSimilarity >= 0.65 || editSimilarity >= 0.8 || tokenOverlap >= 0.75) {
    status = 'STRONG';
    notes.push('Strong lexical name similarity.');
  } else if (trigramSimilarity >= 0.35 || tokenOverlap >= 0.4 || editSimilarity >= 0.6) {
    status = 'PARTIAL';
    notes.push('Partial lexical name similarity.');
  } else {
    status = 'WEAK';
    notes.push('Low lexical name similarity.');
  }

  return {
    status,
    extractedName,
    catalogueName,
    trigramSimilarity,
    tokenOverlap,
    editSimilarity,
    releaseProfileMismatch,
    notes,
  };
}

function evaluateCompositionMatch(
  extractedCompositionText: string | null | undefined,
  parsedSalts: readonly ParsedSaltToken[],
  catalogueComposition: CatalogueMedicineRecord['composition'],
): CompositionMatchEvidence {
  const allCatalogueSalts = catalogueComposition.compositionSaltLinks.map(
    (link) => link.compositionSalt,
  );
  const hasInactiveSalt = allCatalogueSalts.some((cs) => !cs.salt.active);
  const activeCatalogueSalts = allCatalogueSalts.filter((cs) => cs.salt.active);

  if (hasInactiveSalt) {
    return {
      status: 'UNRESOLVED',
      extractedText: extractedCompositionText ?? null,
      catalogueDisplayText: catalogueComposition.displayText,
      matchedSalts: [],
      unmatchedExtractedSalts: parsedSalts.map((s) => s.name),
      unmatchedCatalogueSalts: allCatalogueSalts.map((s) => s.salt.name),
      combinationMismatch: false,
      notes: [
        'Catalogue composition contains one or more inactive salts; manual verification required.',
      ],
    };
  }

  if (!extractedCompositionText || !extractedCompositionText.trim()) {
    return {
      status: 'MISSING',
      extractedText: null,
      catalogueDisplayText: catalogueComposition.displayText,
      matchedSalts: [],
      unmatchedExtractedSalts: [],
      unmatchedCatalogueSalts: activeCatalogueSalts.map((s) => s.salt.name),
      combinationMismatch: false,
      notes: ['No composition text was extracted from OCR text.'],
    };
  }

  if (parsedSalts.length === 0) {
    return {
      status: 'UNRESOLVED',
      extractedText: extractedCompositionText,
      catalogueDisplayText: catalogueComposition.displayText,
      matchedSalts: [],
      unmatchedExtractedSalts: [extractedCompositionText],
      unmatchedCatalogueSalts: activeCatalogueSalts.map((s) => s.salt.name),
      combinationMismatch: false,
      notes: ['Composition text could not be resolved into structured salt entries.'],
    };
  }

  const matchedSalts: CompositionMatchEvidence['matchedSalts'] = [];
  const usedCatalogueIds = new Set<string>();
  const unmatchedExtractedSalts: string[] = [];
  const notes: string[] = [];

  for (const extSalt of parsedSalts) {
    let bestMatch: {
      cs: (typeof activeCatalogueSalts)[number];
      matchType: 'EXACT' | 'SYNONYM' | 'FUZZY';
      score: number;
    } | null = null;

    for (const cs of activeCatalogueSalts) {
      if (usedCatalogueIds.has(cs.salt.id)) continue;

      const rawCatLower = cs.salt.name.toLowerCase().trim();
      const canonCat = canonicalizeSaltName(cs.salt.name);

      // Block known LASA salt pairs from ever fuzzy-matching
      if (
        areLasaBlockedSalts(extSalt.normalizedName, canonCat) ||
        areLasaBlockedSalts(extSalt.name.toLowerCase().trim(), rawCatLower)
      ) {
        continue;
      }

      if (extSalt.name.toLowerCase().trim() === rawCatLower) {
        bestMatch = { cs, matchType: 'EXACT', score: 1 };
        break;
      }

      if (extSalt.normalizedName === canonCat) {
        bestMatch = { cs, matchType: 'SYNONYM', score: 0.98 };
        break;
      }

      // Strict single-character OCR typo tolerance only:
      // - minimum 8 chars on both sides
      // - identical first 3 characters (prevents prefix-different drug classes)
      // - Levenshtein distance === 1 and editSimilarity >= 0.90
      const minLen = Math.min(extSalt.normalizedName.length, canonCat.length);
      if (
        minLen >= 8 &&
        extSalt.normalizedName.slice(0, 3) === canonCat.slice(0, 3)
      ) {
        const dist = computeLevenshteinDistance(extSalt.normalizedName, canonCat);
        const editSim = computeEditSimilarity(extSalt.normalizedName, canonCat);
        if (dist === 1 && editSim >= 0.9 && (!bestMatch || editSim > bestMatch.score)) {
          bestMatch = { cs, matchType: 'FUZZY', score: editSim };
        }
      }
    }

    if (bestMatch) {
      usedCatalogueIds.add(bestMatch.cs.salt.id);
      matchedSalts.push({
        extractedSalt: extSalt.name,
        catalogueSaltId: bestMatch.cs.salt.id,
        catalogueSaltName: bestMatch.cs.salt.name,
        catalogueAmount: toNumeric(bestMatch.cs.amount),
        catalogueUnit: bestMatch.cs.unit,
        matchType: bestMatch.matchType,
      });
    } else {
      unmatchedExtractedSalts.push(extSalt.name);
    }
  }

  const unmatchedCatalogueSalts = activeCatalogueSalts
    .filter((cs) => !usedCatalogueIds.has(cs.salt.id))
    .map((cs) => cs.salt.name);

  const combinationMismatch =
    activeCatalogueSalts.length > 0 &&
    parsedSalts.length !== activeCatalogueSalts.length;

  let status: CompositionMatchEvidence['status'];
  if (
    activeCatalogueSalts.length > 0 &&
    matchedSalts.length === activeCatalogueSalts.length &&
    unmatchedExtractedSalts.length === 0
  ) {
    status = 'EXACT';
    notes.push('All active salts resolved cleanly against catalogue composition.');
  } else if (matchedSalts.length > 0) {
    status = combinationMismatch ? 'MISMATCH' : 'PARTIAL';
    if (combinationMismatch) {
      notes.push(
        `Ingredient count mismatch: extracted ${parsedSalts.length} salt(s) vs catalogue ${activeCatalogueSalts.length} salt(s).`,
      );
    } else {
      notes.push('Only a subset of composition salts matched the catalogue record.');
    }
  } else {
    status = activeCatalogueSalts.length > 0 ? 'MISMATCH' : 'UNRESOLVED';
    notes.push('Extracted composition salts did not match catalogue composition.');
  }

  return {
    status,
    extractedText: extractedCompositionText,
    catalogueDisplayText: catalogueComposition.displayText,
    matchedSalts,
    unmatchedExtractedSalts,
    unmatchedCatalogueSalts,
    combinationMismatch,
    notes,
  };
}

function evaluateStrengthMatch(
  input: MatchCatalogueInput,
  parsedSalts: readonly ParsedSaltToken[],
  compositionEvidence: CompositionMatchEvidence,
  catalogueComposition: CatalogueMedicineRecord['composition'],
): StrengthMatchEvidence {
  const activeCatalogueSalts = catalogueComposition.compositionSaltLinks
    .map((link) => link.compositionSalt)
    .filter((cs) => cs.salt.active);

  const catalogueStrengths = activeCatalogueSalts.map(
    (cs) => `${toNumeric(cs.amount)} ${cs.unit}`,
  );

  // Collect extracted strength components from explicit Phase 2 strength or parsed composition salts
  const extractedComponents: Array<{
    amount: number;
    unit: CompositionSaltUnit;
    perAmount?: number;
    perUnit?: CompositionSaltUnit;
    saltHint?: string;
    formatted: string;
  }> = [];

  if (input.strength?.components && input.strength.components.length > 0) {
    for (const c of input.strength.components) {
      extractedComponents.push({
        amount: c.amount,
        unit: c.unit,
        perAmount: c.perAmount,
        perUnit: c.perUnit,
        formatted: c.formatted ?? `${c.amount} ${c.unit}`,
      });
    }
  } else {
    for (const ps of parsedSalts) {
      if (ps.amount !== null && ps.unit !== null) {
        extractedComponents.push({
          amount: ps.amount,
          unit: ps.unit,
          perAmount: ps.perAmount,
          perUnit: ps.perUnit,
          saltHint: ps.normalizedName,
          formatted: ps.perUnit
            ? `${ps.amount} ${ps.unit}/${ps.perAmount ?? 1} ${ps.perUnit}`
            : ps.rawUnit
              ? `${ps.amount} ${ps.rawUnit}`
              : `${ps.amount} ${ps.unit}`,
        });
      }
    }
  }

  if (extractedComponents.length === 0) {
    return {
      status: 'MISSING',
      extractedDisplayText: input.strength?.displayText ?? null,
      catalogueStrengths,
      notes: ['No strength was extracted; missing strength is not treated as a match.'],
    };
  }

  const extractedDisplayText =
    input.strength?.displayText ??
    extractedComponents.map((c) => c.formatted).join(' + ');

  if (activeCatalogueSalts.length === 0) {
    return {
      status: 'MISSING',
      extractedDisplayText,
      catalogueStrengths,
      notes: ['Catalogue record has no structured salt strengths to compare against.'],
    };
  }

  // Check concentration ratio differences against catalogue displayText when ratios are present
  // (e.g. "5 mg/5 ml" vs "10 mg/5 ml", and multi-salt liquids like "125 mg/5 ml + 50 mg/5 ml")
  const notes: string[] = [];
  const ratioRegex =
    /(\d+(?:\.\d+)?)\s*(mg|mcg|µg|ug|g|gm|iu)\s*(?:\/|\bper\b)\s*(\d+(?:\.\d+)?)?\s*(ml|g|gm)\b/gi;
  const catalogueRatios: Array<{
    raw: string;
    num: number;
    numUnit: CompositionSaltUnit;
    den: number;
    denUnit: CompositionSaltUnit;
  }> = [];
  for (const match of catalogueComposition.displayText.matchAll(ratioRegex)) {
    const catNum = Number(match[1]);
    const catNumUnit = mapUnitString(match[2]);
    const catDen = match[3] ? Number(match[3]) : 1;
    const catDenUnit = mapUnitString(match[4]);
    if (catNumUnit && catDenUnit && Number.isFinite(catNum) && Number.isFinite(catDen)) {
      catalogueRatios.push({
        raw: match[0],
        num: catNum,
        numUnit: catNumUnit,
        den: catDen,
        denUnit: catDenUnit,
      });
    }
  }

  if (catalogueRatios.length > 0) {
    const usedRatioIndices = new Set<number>();
    for (const comp of extractedComponents) {
      if (comp.perUnit && comp.perAmount) {
        const matchedIdx = catalogueRatios.findIndex((catRatio, idx) => {
          if (usedRatioIndices.has(idx)) return false;
          const numCmp = compareStrengthValues(comp.amount, comp.unit, catRatio.num, catRatio.numUnit);
          const denMatch =
            catRatio.denUnit === comp.perUnit && Math.abs(catRatio.den - comp.perAmount!) < 1e-6;
          return numCmp !== 'MISMATCH' && denMatch;
        });

        if (matchedIdx !== -1) {
          usedRatioIndices.add(matchedIdx);
        } else {
          const catSummary = catalogueRatios.map((r) => r.raw).join(' + ');
          return {
            status: 'MISMATCH',
            mismatchType: 'RATIO_DIFFERENCE',
            extractedDisplayText,
            catalogueStrengths,
            notes: [
              `Concentration ratio mismatch: extracted ${comp.formatted} vs catalogue "${catSummary}".`,
            ],
          };
        }
      }
    }
  }

  // Check biological unit scale mismatches when CompositionSaltUnit is 'OTHER'
  // (e.g. "60 million spores" vs "60 billion spores" or "60 million cfu")
  const catBioUnit = normalizeBiologicalUnit(catalogueComposition.displayText);
  if (catBioUnit) {
    for (const comp of extractedComponents) {
      if (comp.unit === 'OTHER') {
        const extBioUnit = normalizeBiologicalUnit(comp.formatted);
        if (extBioUnit && extBioUnit !== catBioUnit) {
          return {
            status: 'MISMATCH',
            mismatchType: 'UNIT_DIFFERENCE',
            extractedDisplayText,
            catalogueStrengths,
            notes: [
              `Biological unit mismatch: extracted "${extBioUnit}" vs catalogue "${catBioUnit}".`,
            ],
          };
        }
      }
    }
  }

  // Per-salt strength pairing check: when parsedSalts carry explicit amounts/units AND
  // matchedSalts mapped them to specific catalogue salts, verify each salt's own strength
  // (catches swapped strengths in combinations, e.g., Amoxicillin 125 mg + Clavulanic Acid 500 mg).
  if (compositionEvidence.matchedSalts.length > 0) {
    const parsedByRaw = new Map<string, ParsedSaltToken>();
    for (const ps of parsedSalts) {
      if (ps.amount !== null && ps.unit !== null) {
        parsedByRaw.set(ps.name.toLowerCase(), ps);
      }
    }

    for (const ms of compositionEvidence.matchedSalts) {
      const parsed = parsedByRaw.get(ms.extractedSalt.toLowerCase());
      if (!parsed || parsed.amount === null || parsed.unit === null) continue;

      const cmp = compareStrengthValues(
        parsed.amount,
        parsed.unit,
        ms.catalogueAmount,
        ms.catalogueUnit,
      );
      if (cmp === 'MISMATCH') {
        const isUnitMismatch =
          parsed.unit !== ms.catalogueUnit &&
          (Math.abs(parsed.amount - ms.catalogueAmount) < 1e-6 ||
            toMilligrams(parsed.amount, parsed.unit) === null ||
            toMilligrams(ms.catalogueAmount, ms.catalogueUnit) === null);
        return {
          status: 'MISMATCH',
          mismatchType: isUnitMismatch ? 'UNIT_DIFFERENCE' : 'VALUE_DIFFERENCE',
          extractedDisplayText,
          catalogueStrengths,
          notes: [
            `Salt strength mismatch for ${ms.catalogueSaltName}: extracted ${parsed.amount} ${parsed.unit} vs catalogue ${ms.catalogueAmount} ${ms.catalogueUnit}.`,
          ],
        };
      }
    }
  }

  // Match extracted strength components against catalogue salt strengths (1-to-1)
  const usedCatIdx = new Set<number>();
  let usedUnitConversion = false;

  for (const extComp of extractedComponents) {
    let matchedIdx = -1;
    let matchedType: 'EXACT' | 'UNIT_CONVERTED_MATCH' | null = null;

    for (let i = 0; i < activeCatalogueSalts.length; i++) {
      if (usedCatIdx.has(i)) continue;
      const catSalt = activeCatalogueSalts[i];
      if (!catSalt) continue;
      const cmp = compareStrengthValues(
        extComp.amount,
        extComp.unit,
        toNumeric(catSalt.amount),
        catSalt.unit,
      );
      if (cmp === 'EXACT') {
        matchedIdx = i;
        matchedType = 'EXACT';
        break;
      }
      if (cmp === 'UNIT_CONVERTED_MATCH' && matchedIdx === -1) {
        matchedIdx = i;
        matchedType = 'UNIT_CONVERTED_MATCH';
      }
    }

    if (matchedIdx === -1) {
      const hasSameAmountDiffUnit = activeCatalogueSalts.some(
        (cs) =>
          Math.abs(toNumeric(cs.amount) - extComp.amount) < 1e-6 &&
          cs.unit !== extComp.unit,
      );
      const hasIncompatibleUnitDimension = activeCatalogueSalts.every(
        (cs) =>
          cs.unit !== extComp.unit &&
          (toMilligrams(extComp.amount, extComp.unit) === null ||
            toMilligrams(toNumeric(cs.amount), cs.unit) === null),
      );
      notes.push(
        `Strength mismatch: extracted "${extComp.formatted}" does not match catalogue strengths (${catalogueStrengths.join(', ')}).`,
      );
      return {
        status: 'MISMATCH',
        mismatchType:
          hasSameAmountDiffUnit || hasIncompatibleUnitDimension
            ? 'UNIT_DIFFERENCE'
            : 'VALUE_DIFFERENCE',
        extractedDisplayText,
        catalogueStrengths,
        notes,
      };
    }

    usedCatIdx.add(matchedIdx);
    if (matchedType === 'UNIT_CONVERTED_MATCH') {
      usedUnitConversion = true;
    }
  }

  if (extractedComponents.length !== activeCatalogueSalts.length) {
    notes.push(
      `Strength component count mismatch: extracted ${extractedComponents.length} vs catalogue ${activeCatalogueSalts.length}.`,
    );
    return {
      status: 'MISMATCH',
      mismatchType: 'COUNT_DIFFERENCE',
      extractedDisplayText,
      catalogueStrengths,
      notes,
    };
  }

  if (usedUnitConversion) {
    notes.push('Strength matched after exact SI mass unit conversion (e.g., 1 g = 1000 mg).');
    return {
      status: 'UNIT_CONVERTED_MATCH',
      extractedDisplayText,
      catalogueStrengths,
      notes,
    };
  }

  notes.push('Exact strength and unit match.');
  return {
    status: 'EXACT',
    extractedDisplayText,
    catalogueStrengths,
    notes,
  };
}

function evaluateDosageFormMatch(
  extractedForm: MedicineForm | null | undefined,
  catalogueForm: MedicineForm,
): DosageFormMatchEvidence {
  if (!extractedForm) {
    return {
      status: 'MISSING',
      extractedForm: null,
      catalogueForm,
      notes: ['No dosage form was extracted from OCR text.'],
    };
  }

  if (extractedForm === catalogueForm) {
    return {
      status: 'EXACT',
      extractedForm,
      catalogueForm,
      notes: [`Dosage form matches (${catalogueForm}).`],
    };
  }

  return {
    status: 'MISMATCH',
    extractedForm,
    catalogueForm,
    notes: [`Dosage form mismatch: extracted ${extractedForm} vs catalogue ${catalogueForm}.`],
  };
}

function normalizeCompanyName(name: string): string {
  return name
    .toLowerCase()
    .replace(CORPORATE_SUFFIX_PATTERN, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function evaluateManufacturerMatch(
  extracted: MatchCatalogueInput['manufacturer'],
  catalogueName: string,
): ManufacturerMatchEvidence {
  if (!extracted || !extracted.name.trim()) {
    return {
      status: 'MISSING',
      extractedName: null,
      extractedRole: null,
      catalogueName,
      notes: ['Manufacturer not recognized; candidate is not penalized.'],
    };
  }

  const normExt = normalizeCompanyName(extracted.name);
  const normCat = normalizeCompanyName(catalogueName);
  const role = extracted.role ?? 'UNKNOWN';

  if (normExt && normExt === normCat) {
    return {
      status: role === 'MARKETER' ? 'MARKETER_ONLY' : 'EXACT',
      extractedName: extracted.name,
      extractedRole: role,
      catalogueName,
      notes:
        role === 'MARKETER'
          ? ['Extracted marketer name matches catalogue manufacturer name; marketer vs manufacturer distinction preserved.']
          : ['Manufacturer name matches catalogue record.'],
    };
  }

  const sim = computeTrigramSimilarity(normExt, normCat);
  const overlap = computeTokenOverlap(normExt, normCat);
  if (sim >= 0.55 || overlap >= 0.6) {
    return {
      status: role === 'MARKETER' ? 'MARKETER_ONLY' : 'PARTIAL',
      extractedName: extracted.name,
      extractedRole: role,
      catalogueName,
      notes: ['Partial manufacturer name match.'],
    };
  }

  // If manufacturer didn't match, check whether extracted marketerName matches catalogue manufacturer
  if (extracted.marketerName) {
    const normMkt = normalizeCompanyName(extracted.marketerName);
    if (normMkt && (normMkt === normCat || computeTokenOverlap(normMkt, normCat) >= 0.6)) {
      return {
        status: 'MARKETER_ONLY',
        extractedName: extracted.name,
        extractedRole: role,
        catalogueName,
        notes: [
          `Printed manufacturer ("${extracted.name}") differs from catalogue ("${catalogueName}"), but printed marketer ("${extracted.marketerName}") matches.`,
        ],
      };
    }
  }

  return {
    status: 'MISMATCH',
    extractedName: extracted.name,
    extractedRole: role,
    catalogueName,
    notes: [
      role === 'MARKETER'
        ? `Printed marketer ("${extracted.name}") differs from catalogue manufacturer ("${catalogueName}").`
        : `Manufacturer differs (extracted "${extracted.name}" vs catalogue "${catalogueName}").`,
    ],
  };
}

function evaluatePackSizeMatch(
  extractedPack: MatchCatalogueInput['packSize'],
  catalogueQuantity: number,
  catalogueUnit: MedicinePackUnit,
): PackSizeMatchEvidence {
  if (!extractedPack) {
    return {
      status: 'MISSING',
      extractedDisplayText: null,
      catalogueQuantity,
      catalogueUnit,
      notes: ['Pack size not recognized; candidate is not penalized.'],
    };
  }

  const extractedDisplayText = `${extractedPack.quantity} ${extractedPack.unit}`;
  const sameUnit = extractedPack.unit === catalogueUnit;
  const sameQty = Math.abs(extractedPack.quantity - catalogueQuantity) < 1e-6;

  if (sameUnit && sameQty) {
    return {
      status: 'EXACT',
      extractedDisplayText,
      catalogueQuantity,
      catalogueUnit,
      notes: [`Pack size matches (${catalogueQuantity} ${catalogueUnit}).`],
    };
  }

  return {
    status: 'MISMATCH',
    extractedDisplayText,
    catalogueQuantity,
    catalogueUnit,
    notes: [
      `Pack size differs (extracted ${extractedDisplayText} vs catalogue ${catalogueQuantity} ${catalogueUnit}).`,
    ],
  };
}

/* -------------------------------------------------------------------------- */
/* Stage 3: Classification, LASA Safety & Ranking                              */
/* -------------------------------------------------------------------------- */

function classifyCandidate(
  evidence: CatalogueMatchCandidate['evidence'],
): {
  classification: CandidateClassification;
  rankScore: number;
  criticalMismatches: CriticalMismatchRecord[];
  lasaWarnings: string[];
} {
  const criticalMismatches: CriticalMismatchRecord[] = [];
  const lasaWarnings: string[] = [];

  if (evidence.composition.combinationMismatch) {
    criticalMismatches.push({
      field: 'composition',
      code: 'COMBINATION_MISMATCH',
      message:
        'Single-ingredient versus combination-product mismatch between OCR composition and catalogue record.',
    });
  } else if (evidence.composition.status === 'MISMATCH') {
    criticalMismatches.push({
      field: 'composition',
      code: 'COMPOSITION_MISMATCH',
      message: 'Extracted active composition does not match catalogue composition.',
    });
  }

  if (evidence.strength.status === 'MISMATCH') {
    const isUnitMismatch = evidence.strength.mismatchType === 'UNIT_DIFFERENCE';
    criticalMismatches.push({
      field: 'strength',
      code: isUnitMismatch ? 'UNIT_MISMATCH' : 'STRENGTH_MISMATCH',
      message:
        evidence.strength.notes[0] ??
        (isUnitMismatch
          ? 'Extracted strength unit is incompatible with catalogue strength unit.'
          : 'Extracted strength/concentration does not match catalogue strength.'),
    });
  }

  if (evidence.dosageForm.status === 'MISMATCH') {
    criticalMismatches.push({
      field: 'dosageForm',
      code: 'DOSAGE_FORM_MISMATCH',
      message:
        evidence.dosageForm.notes[0] ??
        'Extracted dosage form does not match catalogue dosage form.',
    });
  }

  if (evidence.medicineName.releaseProfileMismatch) {
    criticalMismatches.push({
      field: 'releaseProfile',
      code: 'RELEASE_PROFILE_MISMATCH',
      message:
        evidence.medicineName.notes[0] ??
        'Release profile mismatch (e.g., immediate-release vs SR/ER/XR).',
    });
  }

  // LASA Safety: high lexical name similarity combined with any critical clinical mismatch
  const hasSimilarName =
    evidence.medicineName.status === 'EXACT' ||
    evidence.medicineName.status === 'STRONG' ||
    evidence.medicineName.trigramSimilarity >= 0.45 ||
    evidence.medicineName.tokenOverlap >= 0.5;

  if (hasSimilarName && criticalMismatches.length > 0) {
    lasaWarnings.push(
      `LASA Safety Warning: "${evidence.medicineName.catalogueName}" has a similar name to "${evidence.medicineName.extractedName ?? ''}" but differs in critical clinical attributes (${criticalMismatches.map((m) => m.code).join(', ')}). Do not treat as equivalent.`,
    );
  }

  // Deterministic classification — confirmed critical mismatch ALWAYS forces INCOMPATIBLE.
  // Conservative clinical rule: EXACT_MATCH requires confirmed medicine name, composition
  // (without fuzzy-only salt guesses), AND strength compatibility. Name-only matches
  // without composition and strength are capped at POSSIBLE_MATCH and require human review.
  let classification: CandidateClassification;
  if (criticalMismatches.length > 0) {
    classification = 'INCOMPATIBLE';
  } else {
    const nameExact = evidence.medicineName.status === 'EXACT';
    const nameStrong = evidence.medicineName.status === 'STRONG';
    const compExact = evidence.composition.status === 'EXACT';
    const hasFuzzySalt = evidence.composition.matchedSalts.some((s) => s.matchType === 'FUZZY');
    const compConfirmed = compExact && !hasFuzzySalt;
    const strengthOk =
      evidence.strength.status === 'EXACT' ||
      evidence.strength.status === 'UNIT_CONVERTED_MATCH';
    const formExact = evidence.dosageForm.status === 'EXACT';

    if (nameExact && compConfirmed && strengthOk) {
      classification = 'EXACT_MATCH';
    } else if (
      (nameExact && (compExact || strengthOk)) ||
      (nameStrong && compExact && strengthOk) ||
      (compExact && strengthOk && (formExact || evidence.dosageForm.status === 'MISSING'))
    ) {
      classification = 'STRONG_CANDIDATE';
    } else {
      classification = 'POSSIBLE_MATCH';
    }
  }

  // Transparent additive ranking key (strictly for deterministic ordering; NOT a clinical probability)
  const tierBase: Record<CandidateClassification, number> = {
    EXACT_MATCH: 300,
    STRONG_CANDIDATE: 200,
    POSSIBLE_MATCH: 100,
    INCOMPATIBLE: 0,
  };

  let rankScore = tierBase[classification];
  rankScore += Math.round(evidence.medicineName.trigramSimilarity * 40);
  rankScore += Math.round(evidence.medicineName.tokenOverlap * 20);
  if (evidence.composition.status === 'EXACT') rankScore += 30;
  else if (evidence.composition.status === 'PARTIAL') rankScore += 10;
  if (evidence.strength.status === 'EXACT') rankScore += 20;
  else if (evidence.strength.status === 'UNIT_CONVERTED_MATCH') rankScore += 18;
  if (evidence.dosageForm.status === 'EXACT') rankScore += 10;
  if (evidence.manufacturer.status === 'EXACT') rankScore += 8;
  else if (evidence.manufacturer.status === 'PARTIAL' || evidence.manufacturer.status === 'MARKETER_ONLY') rankScore += 4;
  if (evidence.packSize.status === 'EXACT') rankScore += 4;

  return { classification, rankScore, criticalMismatches, lasaWarnings };
}

/* -------------------------------------------------------------------------- */
/* Stage 4: Bounded PostgreSQL Retrieval & Orchestration                       */
/* -------------------------------------------------------------------------- */

function extractSearchTerms(text?: string | null): string[] {
  if (!text) return [];
  const baseTokens = tokenize(text).filter(
    (t) => t.length >= 3 && !STOP_SEARCH_TOKENS.has(t) && !/^\d+$/.test(t),
  );
  const expanded: string[] = [];
  const seen = new Set<string>();

  for (const token of baseTokens) {
    if (!seen.has(token)) {
      seen.add(token);
      expanded.push(token);
    }
    // Expand common OCR digit-in-word confusables (e.g. "d0lo" -> "dolo", "c1pla" -> "cipla")
    if (/[a-z]/.test(token) && /[01]/.test(token)) {
      const zeroToO = token.replace(/0/g, 'o');
      const oneToI = zeroToO.replace(/1/g, 'i');
      const oneToL = zeroToO.replace(/1/g, 'l');
      for (const variant of [zeroToO, oneToI, oneToL]) {
        if (variant.length >= 3 && !seen.has(variant)) {
          seen.add(variant);
          expanded.push(variant);
        }
      }
    }
  }

  return expanded.slice(0, 8);
}

export async function matchCatalogueFromExtraction(
  input: MatchCatalogueInput,
  store: CatalogueMatchStore = prisma as unknown as CatalogueMatchStore,
): Promise<MatchCatalogueResult> {
  const maxCandidates = input.maxCandidates ?? 5;
  const parsedSalts = input.compositionText
    ? parseCompositionTokens(input.compositionText)
    : [];

  const missingEvidenceFields: string[] = [];
  if (!input.medicineName?.trim()) missingEvidenceFields.push('medicineName');
  if (!input.compositionText?.trim()) missingEvidenceFields.push('compositionText');
  if (!input.strength?.components?.length && !parsedSalts.some((s) => s.amount !== null)) {
    missingEvidenceFields.push('strength');
  }
  if (!input.dosageForm) missingEvidenceFields.push('dosageForm');
  if (!input.manufacturer?.name?.trim()) missingEvidenceFields.push('manufacturer');
  if (!input.packSize) missingEvidenceFields.push('packSize');

  // 1. Bounded, deterministically ordered salt lookup against active Salt records
  const saltSearchTokens = Array.from(
    new Set(
      parsedSalts.flatMap((s) => [
        s.name,
        s.normalizedName,
        ...extractSearchTerms(s.normalizedName),
      ]),
    ),
  )
    .filter((t) => t.length >= 3)
    .slice(0, 12);

  let matchedSaltIds: string[] = [];
  if (saltSearchTokens.length > 0) {
    const saltRecords = await store.salt.findMany({
      where: {
        active: true,
        OR: saltSearchTokens.map((token) => ({
          name: { contains: token, mode: 'insensitive' },
        })),
      },
      select: { id: true, name: true, active: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take: MAX_DB_SALT_CANDIDATES,
    });
    matchedSaltIds = saltRecords.filter((s) => s.active).map((s) => s.id);
  }

  // 2. Bounded, two-pass deterministic medicine candidate lookup
  // Pass 1 (high-precision): full name, full name tokens (including OCR confusable variants),
  // and exact active saltId matches so composition evidence retrieves candidates independently
  // of brand OCR errors and cannot be crowded out by broad 4-char prefix noise.
  // Pass 2 (broadened fallback): 4-char prefixes, composition displayText tokens, and
  // manufacturer-only fallback when Pass 1 has remaining candidate budget.
  const nameTerms = extractSearchTerms(input.medicineName);
  const compTerms = extractSearchTerms(input.compositionText);
  const mfgTerms = extractSearchTerms(input.manufacturer?.name);

  const nameHighPrecisionOr: Array<Record<string, unknown>> = [];
  const saltHighPrecisionOr: Array<Record<string, unknown>> = [];
  const broadenedOr: Array<Record<string, unknown>> = [];

  const trimmedName = input.medicineName?.trim() ?? '';
  if (trimmedName) {
    nameHighPrecisionOr.push({
      name: { contains: trimmedName, mode: 'insensitive' },
    });
    const confusableName = normalizeOcrConfusablesForComparison(trimmedName);
    if (confusableName && confusableName !== trimmedName.toLowerCase()) {
      nameHighPrecisionOr.push({
        name: { contains: confusableName, mode: 'insensitive' },
      });
    }
  }
  for (const term of nameTerms) {
    nameHighPrecisionOr.push({
      name: { contains: term, mode: 'insensitive' },
    });
    // 4-char prefix belongs in broadened fallback pass so low-quality prefix matches never crowd out exact hits
    if (term.length >= 5) {
      broadenedOr.push({
        name: { contains: term.slice(0, 4), mode: 'insensitive' },
      });
    }
  }
  if (matchedSaltIds.length > 0) {
    saltHighPrecisionOr.push({
      composition: {
        compositionSaltLinks: {
          some: {
            compositionSalt: {
              saltId: { in: matchedSaltIds },
            },
          },
        },
      },
    });
  }
  for (const term of compTerms.slice(0, 4)) {
    broadenedOr.push({
      composition: {
        displayText: { contains: term, mode: 'insensitive' },
      },
    });
  }
  if (
    nameHighPrecisionOr.length === 0 &&
    saltHighPrecisionOr.length === 0 &&
    broadenedOr.length === 0 &&
    mfgTerms.length > 0
  ) {
    for (const term of mfgTerms.slice(0, 3)) {
      nameHighPrecisionOr.push({
        manufacturer: {
          name: { contains: term, mode: 'insensitive' },
        },
      });
    }
  }

  if (
    nameHighPrecisionOr.length === 0 &&
    saltHighPrecisionOr.length === 0 &&
    broadenedOr.length === 0
  ) {
    return {
      outcome: 'NO_MATCH',
      candidates: [],
      ambiguityReasons: ['Insufficient searchable OCR text provided for catalogue matching.'],
      missingEvidenceFields,
      totalCandidatesEvaluated: 0,
      scoringDisclaimer:
        'Scores represent lexical and structural attribute comparison only, not clinical equivalence or dispensing authorization.',
    };
  }

  const medicineSelect = {
    id: true,
    name: true,
    form: true,
    packQuantity: true,
    packUnit: true,
    prescriptionRequired: true,
    active: true,
    manufacturer: {
      select: { id: true, name: true, active: true },
    },
    composition: {
      select: {
        id: true,
        displayText: true,
        active: true,
        compositionSaltLinks: {
          select: {
            compositionSalt: {
              select: {
                id: true,
                amount: true,
                unit: true,
                salt: {
                  select: { id: true, name: true, active: true },
                },
              },
            },
          },
        },
      },
    },
  } as const;

  const medicineOrderBy = [{ name: 'asc' as const }, { id: 'asc' as const }];

  // Deduplicate by medicineId and defensively filter out any inactive/soft-deleted records
  const uniqueMedicines = new Map<string, CatalogueMedicineRecord>();

  // Pass 1: High-precision medicine name lookup first so common salts (>30 medicines)
  // can never alphabetically crowd out exact brand matches (AUD-024). If no name terms
  // were extracted, use saltHighPrecisionOr as Pass 1 instead.
  const pass1Or = nameHighPrecisionOr.length > 0 ? nameHighPrecisionOr : saltHighPrecisionOr;
  const pass2Or =
    nameHighPrecisionOr.length > 0
      ? [...saltHighPrecisionOr, ...broadenedOr]
      : broadenedOr;

  if (pass1Or.length > 0) {
    const pass1 = await store.medicine.findMany({
      where: {
        active: true,
        composition: { active: true },
        manufacturer: { active: true },
        OR: pass1Or,
      },
      select: medicineSelect,
      orderBy: medicineOrderBy,
      take:
        nameHighPrecisionOr.length > 0
          ? Math.min(20, MAX_DB_HIGH_PRECISION_CANDIDATES)
          : MAX_DB_HIGH_PRECISION_CANDIDATES,
    });
    for (const med of pass1) {
      if (med.active && med.composition.active && med.manufacturer.active) {
        uniqueMedicines.set(med.id, med);
      }
    }
  }

  // Pass 2: Salt-based and broadened fallback lookup within remaining candidate budget
  // (keeps total medicine.findMany queries bounded to <= 2).
  const remainingBudget = MAX_DB_MEDICINE_CANDIDATES - uniqueMedicines.size;
  const shouldRunPass2 =
    pass2Or.length > 0 &&
    remainingBudget > 0 &&
    (saltHighPrecisionOr.length > 0 || uniqueMedicines.size < MAX_DB_HIGH_PRECISION_CANDIDATES);
  if (shouldRunPass2) {
    const existingIds = Array.from(uniqueMedicines.keys());
    const pass2Take =
      saltHighPrecisionOr.length > 0
        ? remainingBudget
        : Math.min(MAX_DB_FALLBACK_CANDIDATES, remainingBudget);
    const pass2 = await store.medicine.findMany({
      where: {
        active: true,
        composition: { active: true },
        manufacturer: { active: true },
        ...(existingIds.length > 0 ? { id: { notIn: existingIds } } : {}),
        OR: pass2Or,
      },
      select: medicineSelect,
      orderBy: medicineOrderBy,
      take: pass2Take,
    });
    for (const med of pass2) {
      if (med.active && med.composition.active && med.manufacturer.active) {
        uniqueMedicines.set(med.id, med);
      }
    }
  }

  const evaluated: CatalogueMatchCandidate[] = [];

  for (const med of uniqueMedicines.values()) {
    const nameEvidence = evaluateNameMatch(input.medicineName, med.name);
    const compositionEvidence = evaluateCompositionMatch(
      input.compositionText,
      parsedSalts,
      med.composition,
    );
    const strengthEvidence = evaluateStrengthMatch(
      input,
      parsedSalts,
      compositionEvidence,
      med.composition,
    );
    const dosageFormEvidence = evaluateDosageFormMatch(
      input.dosageForm,
      med.form,
    );
    const manufacturerEvidence = evaluateManufacturerMatch(
      input.manufacturer,
      med.manufacturer.name,
    );
    const packSizeEvidence = evaluatePackSizeMatch(
      input.packSize,
      toNumeric(med.packQuantity),
      med.packUnit,
    );

    const evidence = {
      medicineName: nameEvidence,
      composition: compositionEvidence,
      strength: strengthEvidence,
      dosageForm: dosageFormEvidence,
      manufacturer: manufacturerEvidence,
      packSize: packSizeEvidence,
    };

    const { classification, rankScore, criticalMismatches, lasaWarnings } =
      classifyCandidate(evidence);

    // Filter out completely irrelevant records (weak name AND no composition match AND no LASA warning)
    const isRelevant =
      nameEvidence.status !== 'WEAK' && nameEvidence.status !== 'MISSING'
        ? true
        : compositionEvidence.status === 'EXACT' ||
            compositionEvidence.status === 'PARTIAL' ||
            lasaWarnings.length > 0 ||
            (nameEvidence.status === 'MISSING' &&
              compositionEvidence.status === 'MISSING' &&
              (manufacturerEvidence.status === 'EXACT' ||
                manufacturerEvidence.status === 'PARTIAL'));

    if (!isRelevant) {
      continue;
    }

    evaluated.push({
      medicineId: med.id,
      name: med.name,
      form: med.form,
      packQuantity: toNumeric(med.packQuantity),
      packUnit: med.packUnit,
      prescriptionRequired: med.prescriptionRequired,
      composition: {
        id: med.composition.id,
        displayText: med.composition.displayText,
        salts: med.composition.compositionSaltLinks
          .map((l) => l.compositionSalt)
          .filter((cs) => cs.salt.active)
          .map((cs) => ({
            saltId: cs.salt.id,
            saltName: cs.salt.name,
            amount: toNumeric(cs.amount),
            unit: cs.unit,
          })),
      },
      manufacturer: {
        id: med.manufacturer.id,
        name: med.manufacturer.name,
      },
      classification,
      rankScore,
      evidence,
      criticalMismatches,
      lasaWarnings,
    });
  }

  evaluated.sort((a, b) => {
    if (b.rankScore !== a.rankScore) return b.rankScore - a.rankScore;
    if (b.evidence.medicineName.trigramSimilarity !== a.evidence.medicineName.trigramSimilarity) {
      return b.evidence.medicineName.trigramSimilarity - a.evidence.medicineName.trigramSimilarity;
    }
    const nameCmp = a.name.localeCompare(b.name);
    if (nameCmp !== 0) return nameCmp;
    return a.medicineId.localeCompare(b.medicineId);
  });

  const topCandidates = evaluated.slice(0, maxCandidates);
  const ambiguityReasons: string[] = [];

  let outcome: CatalogueMatchOutcome;
  if (topCandidates.length === 0) {
    outcome = 'NO_MATCH';
  } else {
    const compatible = topCandidates.filter((c) => c.classification !== 'INCOMPATIBLE');
    const incompatible = topCandidates.filter((c) => c.classification === 'INCOMPATIBLE');
    const topCompatible = compatible[0];
    const secondCompatible = compatible[1];

    if (!topCompatible) {
      outcome = 'INCOMPATIBLE';
      ambiguityReasons.push(
        `All ${incompatible.length} candidate(s) have critical clinical mismatches (strength, composition, dosage form, or release profile).`,
      );
    } else if (
      secondCompatible &&
      topCompatible.classification === secondCompatible.classification &&
      Math.abs(topCompatible.rankScore - secondCompatible.rankScore) <= 8
    ) {
      outcome = 'AMBIGUOUS';
      ambiguityReasons.push(
        `Multiple compatible candidates ("${topCompatible.name}" and "${secondCompatible.name}") ranked closely without a single unambiguous winner.`,
      );
    } else {
      outcome = topCompatible.classification;
      const missingCriticalClinicalFields = missingEvidenceFields.filter(
        (f) => f === 'compositionText' || f === 'strength',
      );
      if (missingCriticalClinicalFields.length > 0 && outcome !== 'EXACT_MATCH') {
        ambiguityReasons.push(
          `Human verification required: missing critical clinical evidence (${missingCriticalClinicalFields.join(', ')}) prevents a confirmed EXACT_MATCH.`,
        );
      }
      if (incompatible.some((c) => c.lasaWarnings.length > 0)) {
        ambiguityReasons.push(
          'One or more similar-named catalogue entries were marked INCOMPATIBLE due to critical clinical differences (LASA safety).',
        );
      }
    }
  }

  return {
    outcome,
    candidates: topCandidates,
    ambiguityReasons,
    missingEvidenceFields,
    totalCandidatesEvaluated: uniqueMedicines.size,
    scoringDisclaimer:
      'Candidate rankings reflect deterministic lexical and structural field comparison only. They do not represent clinical equivalence, therapeutic substitution, or dispensing approval.',
  };
}
