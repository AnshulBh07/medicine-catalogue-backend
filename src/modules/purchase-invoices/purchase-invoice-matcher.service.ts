import { prisma } from '../../lib/prisma.js';
import {
  computeEditSimilarity,
  computeTokenOverlap,
  computeTrigramSimilarity,
  normalizeText,
} from '../ocr/ocr-matcher.service.js';
import type { ValidatedInvoiceExtraction } from './purchase-invoice-validation.js';

export type DistributorMatchOutcome = 'EXACT_MATCH' | 'CANDIDATES' | 'AMBIGUOUS' | 'NO_MATCH';
export type InvoiceMedicineMatchOutcome =
  | 'EXACT_MATCH'
  | 'STRONG_CANDIDATE'
  | 'AMBIGUOUS'
  | 'NO_MATCH';

export interface DistributorMatchCandidate {
  distributorId: string;
  name: string;
  gstin: string | null;
  phone: string | null;
  address: string | null;
  matchType: 'EXACT_GSTIN' | 'EXACT_NAME' | 'FUZZY_NAME';
  similarityScore: number;
  reasons: string[];
}

export interface DistributorMatchResult {
  outcome: DistributorMatchOutcome;
  /** Non-null ONLY when an unambiguous exact GSTIN or unique exact normalized name matched. */
  recommendedDistributorId: string | null;
  candidates: DistributorMatchCandidate[];
  requiresManualSelection: boolean;
  notes: string[];
}

export interface ExistingBatchSnapshot {
  batchId: string;
  batchNumber: string;
  expiryDate: string;
  manufacturingDate: string | null;
  commercialDetails: {
    purchaseRate: number;
    mrp: number;
    discountPercent: number;
    gstPercent: number;
    scheme: unknown;
  } | null;
}

export interface InvoiceMedicineCandidate {
  medicineId: string;
  name: string;
  form: string;
  packQuantity: number;
  packUnit: string;
  manufacturerName: string;
  compositionDisplayText: string;
  confidenceLabel: 'HIGH' | 'MEDIUM' | 'LOW';
  rankScore: number;
  matchReasons: string[];
  warnings: string[];
  existingBatch: ExistingBatchSnapshot | null;
}

export interface InvoiceLineMedicineMatch {
  lineIndex: number;
  outcome: InvoiceMedicineMatchOutcome;
  /** Non-null ONLY for unambiguous EXACT_MATCH with no critical mismatch warnings. */
  recommendedMedicineId: string | null;
  requiresManualSelection: boolean;
  candidates: InvoiceMedicineCandidate[];
  notes: string[];
}

export interface DuplicateInvoiceWarning {
  isDuplicate: boolean;
  fingerprint: string | null;
  matchingBatchCount: number;
  message: string | null;
}

export interface InvoiceCatalogueMatchResult {
  distributorMatch: DistributorMatchResult;
  lineMatches: InvoiceLineMedicineMatch[];
  duplicateCheck: DuplicateInvoiceWarning;
  catalogueLookupPerformed: boolean;
}

export interface InvoiceMatcherDistributorRecord {
  id: string;
  name: string;
  gstin: string | null;
  phone: string | null;
  address: string | null;
  active: boolean;
}

export interface InvoiceMatcherMedicineRecord {
  id: string;
  name: string;
  form: string;
  packQuantity: number | { toNumber(): number };
  packUnit: string;
  active: boolean;
  manufacturer: { id: string; name: string };
  composition: { id: string; displayText: string };
  batches: Array<{
    id: string;
    batchNumber: string;
    manufacturingDate: Date | null;
    expiryDate: Date;
    commercialDetails: {
      purchaseRate: number | { toNumber(): number };
      mrp: number | { toNumber(): number };
      discountPercent: number | { toNumber(): number };
      gstPercent: number | { toNumber(): number };
      scheme: unknown;
    } | null;
  }>;
}

export interface InvoiceMatcherStore {
  distributor: {
    findMany(args: unknown): Promise<InvoiceMatcherDistributorRecord[]>;
  };
  medicine: {
    findMany(args: unknown): Promise<InvoiceMatcherMedicineRecord[]>;
  };
  commercialDetails: {
    count(args: unknown): Promise<number>;
  };
}

function toNumeric(v: number | { toNumber(): number }): number {
  return typeof v === 'number' ? v : v.toNumber();
}

function toDateOnly(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function buildInvoiceFingerprint(
  supplierIdentifier: string | null | undefined,
  invoiceNumber: string | null | undefined,
  invoiceDate: string | null | undefined,
): string | null {
  const normSupplier = (supplierIdentifier ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  const normInv = (invoiceNumber ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  const normDate = (invoiceDate ?? '').trim();
  if (!normSupplier || !normInv || !normDate) {
    return null;
  }
  return `${normSupplier}|${normInv}|${normDate}`;
}

function normalizeBusinessName(raw: string): string {
  return normalizeText(raw)
    .replace(/\b(?:m\/s|ms|pvt|private|ltd|limited|pharma|pharmaceuticals?|distributors?|enterprises?)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractPackCountHint(packSizeText: string | null): number | null {
  if (!packSizeText) return null;
  // Handle "1*10", "10x10", "10 x 1 x 10", "15's", "100 ml"
  const multiMatch = packSizeText.match(/(\d+)\s*[*x×X]\s*(\d+)(?:\s*[*x×X]\s*(\d+))?/);
  if (multiMatch) {
    const inner = multiMatch[3] ? Number(multiMatch[3]) : Number(multiMatch[2]);
    return Number.isFinite(inner) && inner > 0 ? inner : null;
  }
  const singleMatch = packSizeText.match(/(\d+(?:\.\d+)?)/);
  if (singleMatch?.[1]) {
    const num = Number(singleMatch[1]);
    return Number.isFinite(num) && num > 0 ? num : null;
  }
  return null;
}

const RELEASE_TAGS = ['SR', 'ER', 'CR', 'XR', 'XL', 'MR', 'DR', 'LB', 'CV', 'DS', 'FORTE', 'PLUS'];

function extractModifierTags(name: string): Set<string> {
  const tokens = normalizeText(name).toUpperCase().split(/\s+/);
  return new Set(tokens.filter((t) => RELEASE_TAGS.includes(t)));
}

function extractStrengthNumbers(name: string): string[] {
  const matches = name.match(/\d+(?:\.\d+)?/g);
  return matches ? matches.sort() : [];
}

export function matchDistributorConservatively(
  supplierName: string | null,
  supplierGstin: string | null,
  distributors: readonly InvoiceMatcherDistributorRecord[],
): DistributorMatchResult {
  const active = distributors.filter((d) => d.active);
  const normGstin = supplierGstin?.trim().replace(/\s+/g, '').toUpperCase() || null;
  const normName = supplierName ? normalizeText(supplierName) : null;
  const coreName = supplierName ? normalizeBusinessName(supplierName) : null;

  if (!normGstin && !normName) {
    return {
      outcome: 'NO_MATCH',
      recommendedDistributorId: null,
      candidates: [],
      requiresManualSelection: true,
      notes: ['Supplier name and GSTIN were not extracted; select distributor manually.'],
    };
  }

  // 1. Exact GSTIN match
  if (normGstin) {
    const gstinMatches = active.filter(
      (d) => d.gstin && d.gstin.trim().replace(/\s+/g, '').toUpperCase() === normGstin,
    );
    if (gstinMatches.length === 1) {
      const d = gstinMatches[0]!;
      return {
        outcome: 'EXACT_MATCH',
        recommendedDistributorId: d.id,
        candidates: [
          {
            distributorId: d.id,
            name: d.name,
            gstin: d.gstin,
            phone: d.phone,
            address: d.address,
            matchType: 'EXACT_GSTIN',
            similarityScore: 1,
            reasons: [`Exact GSTIN match (${normGstin}).`],
          },
        ],
        requiresManualSelection: false,
        notes: ['Matched existing distributor by exact GSTIN; confirm before saving.'],
      };
    }
    if (gstinMatches.length > 1) {
      return {
        outcome: 'AMBIGUOUS',
        recommendedDistributorId: null,
        candidates: gstinMatches.map((d) => ({
          distributorId: d.id,
          name: d.name,
          gstin: d.gstin,
          phone: d.phone,
          address: d.address,
          matchType: 'EXACT_GSTIN',
          similarityScore: 1,
          reasons: [`Multiple active distributors share GSTIN ${normGstin}.`],
        })),
        requiresManualSelection: true,
        notes: ['Multiple active distributors matched the extracted GSTIN; manual selection required.'],
      };
    }
  }

  // 2. Exact normalized name match
  if (normName) {
    const exactNameMatches = active.filter((d) => normalizeText(d.name) === normName);
    if (exactNameMatches.length === 1) {
      const d = exactNameMatches[0]!;
      const gstinConflict =
        Boolean(normGstin && d.gstin) &&
        d.gstin!.trim().replace(/\s+/g, '').toUpperCase() !== normGstin;
      if (!gstinConflict) {
        return {
          outcome: 'EXACT_MATCH',
          recommendedDistributorId: d.id,
          candidates: [
            {
              distributorId: d.id,
              name: d.name,
              gstin: d.gstin,
              phone: d.phone,
              address: d.address,
              matchType: 'EXACT_NAME',
              similarityScore: 1,
              reasons: ['Exact normalized distributor name match.'],
            },
          ],
          requiresManualSelection: false,
          notes: ['Matched existing distributor by exact normalized name; confirm before saving.'],
        };
      }
    } else if (exactNameMatches.length > 1) {
      return {
        outcome: 'AMBIGUOUS',
        recommendedDistributorId: null,
        candidates: exactNameMatches.map((d) => ({
          distributorId: d.id,
          name: d.name,
          gstin: d.gstin,
          phone: d.phone,
          address: d.address,
          matchType: 'EXACT_NAME',
          similarityScore: 1,
          reasons: ['Exact normalized name match (ambiguous duplicate record).'],
        })),
        requiresManualSelection: true,
        notes: ['Multiple distributors matched this name; manual selection required.'],
      };
    }
  }

  // 3. Conservative fuzzy name candidates ONLY (never auto-selected!)
  const fuzzyCandidates: DistributorMatchCandidate[] = [];
  if (normName) {
    for (const d of active) {
      const fullTri = computeTrigramSimilarity(normName, d.name);
      const tokenOv = computeTokenOverlap(normName, d.name);
      const editSim = computeEditSimilarity(normName, d.name);
      const coreTri =
        coreName && normalizeBusinessName(d.name)
          ? computeTrigramSimilarity(coreName, normalizeBusinessName(d.name))
          : 0;
      const bestScore = Math.max(fullTri, tokenOv, editSim, coreTri);
      if (bestScore >= 0.55) {
        const reasons: string[] = [
          `Fuzzy name similarity ${(bestScore * 100).toFixed(0)}% (manual confirmation required).`,
        ];
        if (normGstin && d.gstin && d.gstin.toUpperCase() !== normGstin) {
          reasons.push(`Warning: recorded GSTIN (${d.gstin}) differs from invoice GSTIN (${normGstin}).`);
        }
        fuzzyCandidates.push({
          distributorId: d.id,
          name: d.name,
          gstin: d.gstin,
          phone: d.phone,
          address: d.address,
          matchType: 'FUZZY_NAME',
          similarityScore: Number(bestScore.toFixed(4)),
          reasons,
        });
      }
    }
  }

  fuzzyCandidates.sort((a, b) => b.similarityScore - a.similarityScore);
  const topCandidates = fuzzyCandidates.slice(0, 5);

  if (topCandidates.length > 0) {
    return {
      outcome: topCandidates.length > 1 ? 'AMBIGUOUS' : 'CANDIDATES',
      recommendedDistributorId: null, // Never auto-select fuzzy distributor!
      candidates: topCandidates,
      requiresManualSelection: true,
      notes: [
        'Fuzzy distributor candidate(s) found. Verify and select manually or create a new distributor.',
      ],
    };
  }

  return {
    outcome: 'NO_MATCH',
    recommendedDistributorId: null,
    candidates: [],
    requiresManualSelection: true,
    notes: [
      'No existing distributor matched. Select an existing distributor manually or create one explicitly.',
    ],
  };
}

export function matchInvoiceLineToMedicines(
  lineIndex: number,
  params: {
    brandName: string | null;
    productDescription: string | null;
    manufacturer: string | null;
    packSizeText: string | null;
    batchNumber: string | null;
  },
  medicines: readonly InvoiceMatcherMedicineRecord[],
): InvoiceLineMedicineMatch {
  const queryName = params.brandName?.trim() || params.productDescription?.trim() || '';
  if (!queryName) {
    return {
      lineIndex,
      outcome: 'NO_MATCH',
      recommendedMedicineId: null,
      requiresManualSelection: true,
      candidates: [],
      notes: ['Line item has no extracted medicine name or description; select medicine manually.'],
    };
  }

  const normQuery = normalizeText(queryName);
  const queryModifiers = extractModifierTags(queryName);
  const queryNumbers = extractStrengthNumbers(queryName);
  const packHint = extractPackCountHint(params.packSizeText);
  const normMfg = params.manufacturer ? normalizeText(params.manufacturer) : null;
  const normBatch = params.batchNumber?.trim().toUpperCase() || null;

  const scored: InvoiceMedicineCandidate[] = [];

  for (const med of medicines) {
    if (!med.active) continue;
    const normMed = normalizeText(med.name);
    const exactName = normMed === normQuery;
    const trigram = computeTrigramSimilarity(normQuery, med.name);
    const tokenOv = computeTokenOverlap(normQuery, med.name);
    const editSim = computeEditSimilarity(normQuery, med.name);
    const lexicalScore = exactName ? 1 : Math.max(trigram, tokenOv, editSim);

    if (lexicalScore < 0.42) continue;

    const matchReasons: string[] = [];
    const warnings: string[] = [];
    let score = lexicalScore * 60;

    if (exactName) {
      matchReasons.push('Exact normalized brand name match.');
      score += 20;
    } else if (lexicalScore >= 0.72) {
      matchReasons.push(`Strong brand name similarity (${(lexicalScore * 100).toFixed(0)}%).`);
    } else {
      matchReasons.push(`Partial brand name similarity (${(lexicalScore * 100).toFixed(0)}%).`);
    }

    // Modifier / release profile safety check (e.g. LB vs plain, SR vs plain, 625 vs 375)
    const medModifiers = extractModifierTags(med.name);
    const modifierMismatch =
      queryModifiers.size !== medModifiers.size ||
      Array.from(queryModifiers).some((tag) => !medModifiers.has(tag));
    if (modifierMismatch) {
      warnings.push(
        `Variant/release suffix differs (invoice: ${Array.from(queryModifiers).join(', ') || 'none'} vs catalogue: ${Array.from(medModifiers).join(', ') || 'none'}).`,
      );
      score -= 25;
    }

    const medNumbers = extractStrengthNumbers(med.name);
    if (
      queryNumbers.length > 0 &&
      medNumbers.length > 0 &&
      queryNumbers.join(',') !== medNumbers.join(',')
    ) {
      warnings.push(
        `Strength/numeric suffix differs (invoice: ${queryNumbers.join('/')} vs catalogue: ${medNumbers.join('/')}).`,
      );
      score -= 30;
    }

    // Pack size check
    const medPackQty = toNumeric(med.packQuantity);
    if (packHint !== null) {
      if (Math.abs(medPackQty - packHint) < 1e-6) {
        matchReasons.push(`Pack size matches (${medPackQty} ${med.packUnit}).`);
        score += 10;
      } else {
        warnings.push(
          `Pack size differs (invoice: ${params.packSizeText} vs catalogue: ${medPackQty} ${med.packUnit}).`,
        );
        score -= 10;
      }
    }

    // Manufacturer check when available on invoice
    if (normMfg) {
      const mfgSim = Math.max(
        computeTrigramSimilarity(normMfg, med.manufacturer.name),
        computeTokenOverlap(normMfg, med.manufacturer.name),
      );
      if (mfgSim >= 0.6) {
        matchReasons.push(`Manufacturer matches (${med.manufacturer.name}).`);
        score += 10;
      } else {
        warnings.push(
          `Manufacturer differs (invoice: ${params.manufacturer} vs catalogue: ${med.manufacturer.name}).`,
        );
        score -= 8;
      }
    }

    // Check existing batch match (helpful evidence + prevents accidental overwrite!)
    let existingBatch: ExistingBatchSnapshot | null = null;
    if (normBatch) {
      const foundBatch = med.batches.find(
        (b) => b.batchNumber.trim().toUpperCase() === normBatch,
      );
      if (foundBatch) {
        existingBatch = {
          batchId: foundBatch.id,
          batchNumber: foundBatch.batchNumber,
          expiryDate: toDateOnly(foundBatch.expiryDate),
          manufacturingDate: foundBatch.manufacturingDate
            ? toDateOnly(foundBatch.manufacturingDate)
            : null,
          commercialDetails: foundBatch.commercialDetails
            ? {
                purchaseRate: toNumeric(foundBatch.commercialDetails.purchaseRate),
                mrp: toNumeric(foundBatch.commercialDetails.mrp),
                discountPercent: toNumeric(foundBatch.commercialDetails.discountPercent),
                gstPercent: toNumeric(foundBatch.commercialDetails.gstPercent),
                scheme: foundBatch.commercialDetails.scheme,
              }
            : null,
        };
        warnings.push(
          `Batch ${foundBatch.batchNumber} already exists for this medicine — review before updating.`,
        );
      }
    }

    const confidenceLabel: InvoiceMedicineCandidate['confidenceLabel'] =
      exactName && warnings.filter((w) => !w.startsWith('Batch ')).length === 0
        ? 'HIGH'
        : score >= 55 && warnings.filter((w) => !w.startsWith('Batch ')).length === 0
          ? 'MEDIUM'
          : 'LOW';

    scored.push({
      medicineId: med.id,
      name: med.name,
      form: med.form,
      packQuantity: medPackQty,
      packUnit: med.packUnit,
      manufacturerName: med.manufacturer.name,
      compositionDisplayText: med.composition.displayText,
      confidenceLabel,
      rankScore: Number(Math.max(0, score).toFixed(2)),
      matchReasons,
      warnings,
      existingBatch,
    });
  }

  scored.sort((a, b) => b.rankScore - a.rankScore);
  const top = scored.slice(0, 5);

  if (top.length === 0) {
    return {
      lineIndex,
      outcome: 'NO_MATCH',
      recommendedMedicineId: null,
      requiresManualSelection: true,
      candidates: [],
      notes: ['No active catalogue medicine matched this invoice line item; select manually.'],
    };
  }

  const best = top[0]!;
  const second = top[1];
  const bestHasNonBatchWarnings = best.warnings.some((w) => !w.startsWith('Batch '));

  if (
    best.confidenceLabel === 'HIGH' &&
    !bestHasNonBatchWarnings &&
    (!second || best.rankScore - second.rankScore >= 12)
  ) {
    return {
      lineIndex,
      outcome: 'EXACT_MATCH',
      recommendedMedicineId: best.medicineId,
      requiresManualSelection: false,
      candidates: top,
      notes: ['Exact medicine match proposed; review before confirming.'],
    };
  }

  if (
    top.length > 1 &&
    second &&
    Math.abs(best.rankScore - second.rankScore) < 12
  ) {
    return {
      lineIndex,
      outcome: 'AMBIGUOUS',
      recommendedMedicineId: null,
      requiresManualSelection: true,
      candidates: top,
      notes: ['Multiple closely ranked catalogue medicines matched; manual selection required.'],
    };
  }

  if (best.confidenceLabel === 'MEDIUM' && !bestHasNonBatchWarnings) {
    return {
      lineIndex,
      outcome: 'STRONG_CANDIDATE',
      recommendedMedicineId: null, // Conservative: require pharmacist selection for non-exact match
      requiresManualSelection: true,
      candidates: top,
      notes: ['Strong candidate found, but not an exact match; select manually to confirm.'],
    };
  }

  return {
    lineIndex,
    outcome: 'AMBIGUOUS',
    recommendedMedicineId: null,
    requiresManualSelection: true,
    candidates: top,
    notes: ['Only partial or mismatched candidates found; verify carefully and select manually.'],
  };
}

export async function matchInvoiceAgainstCatalogue(
  validated: ValidatedInvoiceExtraction,
  options?: { store?: InvoiceMatcherStore; skipCatalogueLookup?: boolean },
): Promise<InvoiceCatalogueMatchResult> {
  const fingerprint = buildInvoiceFingerprint(
    validated.header.supplierGstin.value ?? validated.header.supplierName.value,
    validated.header.invoiceNumber.value,
    validated.header.invoiceDate.value?.normalized,
  );

  if (options?.skipCatalogueLookup) {
    return {
      distributorMatch: matchDistributorConservatively(
        validated.header.supplierName.value,
        validated.header.supplierGstin.value,
        [],
      ),
      lineMatches: validated.lineItems.map((li) =>
        matchInvoiceLineToMedicines(
          li.lineIndex,
          {
            brandName: li.printed.brandName.value,
            productDescription: li.printed.productDescription.value,
            manufacturer: li.printed.manufacturer.value,
            packSizeText: li.printed.packSizeText.value,
            batchNumber: li.printed.batchNumber.value,
          },
          [],
        ),
      ),
      duplicateCheck: {
        isDuplicate: false,
        fingerprint,
        matchingBatchCount: 0,
        message: null,
      },
      catalogueLookupPerformed: false,
    };
  }

  const db = options?.store ?? (prisma as unknown as InvoiceMatcherStore);
  try {
    const [distributors, medicines, duplicateCount] = await Promise.all([
      db.distributor.findMany({
        where: { active: true },
        select: {
          id: true,
          name: true,
          gstin: true,
          phone: true,
          address: true,
          active: true,
        },
      }),
      db.medicine.findMany({
        where: { active: true },
        select: {
          id: true,
          name: true,
          form: true,
          packQuantity: true,
          packUnit: true,
          active: true,
          manufacturer: { select: { id: true, name: true } },
          composition: { select: { id: true, displayText: true } },
          batches: {
            select: {
              id: true,
              batchNumber: true,
              manufacturingDate: true,
              expiryDate: true,
              commercialDetails: {
                select: {
                  purchaseRate: true,
                  mrp: true,
                  discountPercent: true,
                  gstPercent: true,
                  scheme: true,
                },
              },
            },
          },
        },
      }),
      fingerprint
        ? db.commercialDetails.count({
            where: {
              privateNotes: { contains: `[InvoiceKey:${fingerprint}]` },
            },
          })
        : Promise.resolve(0),
    ]);

    const distributorMatch = matchDistributorConservatively(
      validated.header.supplierName.value,
      validated.header.supplierGstin.value,
      distributors,
    );

    const lineMatches = validated.lineItems.map((li) =>
      matchInvoiceLineToMedicines(
        li.lineIndex,
        {
          brandName: li.printed.brandName.value,
          productDescription: li.printed.productDescription.value,
          manufacturer: li.printed.manufacturer.value,
          packSizeText: li.printed.packSizeText.value,
          batchNumber: li.printed.batchNumber.value,
        },
        medicines,
      ),
    );

    return {
      distributorMatch,
      lineMatches,
      duplicateCheck: {
        isDuplicate: duplicateCount > 0,
        fingerprint,
        matchingBatchCount: duplicateCount,
        message:
          duplicateCount > 0
            ? `Invoice ${validated.header.invoiceNumber.value} (${validated.header.invoiceDate.value?.normalized}) appears to have already been recorded (${duplicateCount} existing commercial record(s)).`
            : null,
      },
      catalogueLookupPerformed: true,
    };
  } catch {
    return {
      distributorMatch: matchDistributorConservatively(
        validated.header.supplierName.value,
        validated.header.supplierGstin.value,
        [],
      ),
      lineMatches: validated.lineItems.map((li) =>
        matchInvoiceLineToMedicines(
          li.lineIndex,
          {
            brandName: li.printed.brandName.value,
            productDescription: li.printed.productDescription.value,
            manufacturer: li.printed.manufacturer.value,
            packSizeText: li.printed.packSizeText.value,
            batchNumber: li.printed.batchNumber.value,
          },
          [],
        ),
      ),
      duplicateCheck: {
        isDuplicate: false,
        fingerprint,
        matchingBatchCount: 0,
        message: null,
      },
      catalogueLookupPerformed: false,
    };
  }
}
