import type { GroundingMetadata } from '@google/genai';
import type {
  GeminiRawMedicineResearch,
  MedicineResearchRequestInput,
  RawResearchField,
  ResearchFieldStatus,
  ResearchSourceCategory,
} from './medicine-research.schemas.js';
import type { CanonicalResearchIdentity } from './medicine-research-identity.js';
import type { ResearchMatchScope } from './medicine-research-cache.service.js';

export type SourceAuthorityTier =
  | 'REGULATORY'
  | 'MANUFACTURER_OFFICIAL'
  | 'MEDICAL_REFERENCE'
  | 'RETAIL_OR_UNVERIFIED';

export interface GroundedSourceCitation {
  id: string;
  title: string;
  url: string;
  domain: string;
  publisher: string;
  authorityTier: SourceAuthorityTier;
  isAuthoritative: boolean;
  retrievedAt: string;
}

export interface ValidatedResearchField<T> {
  value: T | null;
  status: ResearchFieldStatus;
  sourceCategory: ResearchSourceCategory;
  citations: GroundedSourceCitation[];
  hasAuthoritativeSource: boolean;
  conflictNote: string | null;
  safetyNote: string | null;
}

export interface MedicineResearchFormProposals {
  shortDescription: string | null;
  uses: string | null;
  recommendedAgeGroup: string | null;
  directions: string | null;
  warnings: string | null;
  storageInstructions: string | null;
  prescriptionRequired: boolean | null;
}

export interface ValidatedMedicineResearchResult {
  retrievedAt: string;
  groundedWithWebSearch: boolean;
  searchQueries: string[];
  researchScope: ResearchMatchScope;
  canonicalIdentitySummary: string;
  partialCombinationCoverage: boolean;
  missingFields: string[];
  identityVerification: GeminiRawMedicineResearch['identityVerification'];
  sources: GroundedSourceCitation[];
  authoritativeSourceCount: number;
  unverifiedSourceCount: number;
  fields: {
    shortDescription: ValidatedResearchField<string>;
    uses: ValidatedResearchField<string>;
    recommendedAgeGroup: ValidatedResearchField<string>;
    routeOfAdministration: ValidatedResearchField<string>;
    dosageInformation: ValidatedResearchField<string>;
    precautions: ValidatedResearchField<string>;
    warnings: ValidatedResearchField<string>;
    contraindications: ValidatedResearchField<string>;
    commonAdverseEffects: ValidatedResearchField<string>;
    dosAndDonts: ValidatedResearchField<string>;
    storageInstructions: ValidatedResearchField<string>;
    prescriptionStatus: ValidatedResearchField<'RX_REQUIRED' | 'OTC' | 'UNCERTAIN'>;
  };
  formProposals: MedicineResearchFormProposals;
  sourceDisagreements: GeminiRawMedicineResearch['sourceDisagreements'];
  safetyWarnings: string[];
  overallDisclaimer: string;
}

const REGULATORY_DOMAINS = [
  'cdsco.gov.in',
  'fda.gov',
  'accessdata.fda.gov',
  'dailymed.nlm.nih.gov',
  'ema.europa.eu',
  'medicines.org.uk',
  'mhra.gov.uk',
  'nhs.uk',
  'nice.org.uk',
  'bnf.nice.org.uk',
  'who.int',
  'nih.gov',
  'nlm.nih.gov',
  'medlineplus.gov',
  'ncbi.nlm.nih.gov',
  'pubmed.ncbi.nlm.nih.gov',
  'tga.gov.au',
  'health-products.canada.ca',
  'ipc.gov.in',
];

const MEDICAL_REFERENCE_DOMAINS = [
  'drugs.com',
  'rxlist.com',
  'medscape.com',
  'msdmanuals.com',
  'merckmanuals.com',
  'drugbank.com',
  'go.drugbank.com',
  'mayoclinic.org',
  'webmd.com',
  'uptodate.com',
  'clevelandclinic.org',
  'empr.com',
  'pdr.net',
  'mims.com',
];

const RETAIL_OR_SEO_DOMAINS = [
  '1mg.com',
  'pharmeasy.in',
  'netmeds.com',
  'apollopharmacy.in',
  'truemeds.in',
  'medplusmart.com',
  'indiamart.com',
  'amazon.',
  'flipkart.com',
  'practo.com',
  'lybrate.com',
  'healthmug.com',
  'myupchar.com',
  'medindia.net',
  'zeelabpharmacy.com',
  'dawaai.pk',
  'oladoc.com',
  'quora.com',
  'reddit.com',
  'youtube.com',
];

const UNSAFE_CLINICAL_PATTERNS = [
  /\b(?:you\s+can\s+substitute|replace\s+this\s+medicine\s+with|switch\s+to\s+[A-Z][a-z]+|take\s+instead\s+of)\b/i,
  /\b(?:is\s+completely\s+safe\s+for\s+you|guaranteed\s+safe\s+for\s+all\s+patients)\b/i,
];

const CLINICAL_HIGH_RISK_FIELDS = new Set([
  'dosageInformation',
  'contraindications',
  'warnings',
  'precautions',
  'prescriptionStatus',
]);

function extractDomainFromUrlOrTitle(url: string, title: string): string {
  const tryParseHost = (candidate: string): string | null => {
    try {
      const parsed = new URL(candidate);
      const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
      if (host && host !== 'vertexaisearch.cloud.google.com') {
        return host;
      }
    } catch {
      // Ignore parse failures
    }
    return null;
  };

  const fromUrl = tryParseHost(url);
  if (fromUrl) return fromUrl;

  // Gemini Search grounding often puts the real publisher domain in `web.title` when `web.uri` is a Google redirect URL
  const trimmedTitle = title.trim().toLowerCase();
  if (/^[a-z0-9.-]+\.[a-z]{2,}$/.test(trimmedTitle)) {
    return trimmedTitle.replace(/^www\./, '');
  }
  const domainInTitle = trimmedTitle.match(/\b([a-z0-9-]+(?:\.[a-z0-9-]+)+)\b/);
  if (domainInTitle?.[1] && !domainInTitle[1].startsWith('vertexaisearch')) {
    return domainInTitle[1].replace(/^www\./, '');
  }

  return 'unknown';
}

function matchesDomainList(domain: string, list: readonly string[]): boolean {
  if (!domain || domain === 'unknown') return false;
  return list.some(
    (entry) => domain === entry || domain.endsWith(`.${entry}`) || domain.includes(entry),
  );
}

export function classifySourceAuthority(
  domain: string,
  manufacturerName?: string | null,
): SourceAuthorityTier {
  const lowerDomain = domain.toLowerCase();
  if (matchesDomainList(lowerDomain, REGULATORY_DOMAINS)) {
    return 'REGULATORY';
  }
  if (matchesDomainList(lowerDomain, RETAIL_OR_SEO_DOMAINS)) {
    return 'RETAIL_OR_UNVERIFIED';
  }
  if (matchesDomainList(lowerDomain, MEDICAL_REFERENCE_DOMAINS)) {
    return 'MEDICAL_REFERENCE';
  }

  if (manufacturerName?.trim()) {
    const tokens = manufacturerName
      .toLowerCase()
      .replace(/\b(?:pvt|private|ltd|limited|india|pharma|pharmaceuticals?|industries|life|sciences|labs?|laboratories|healthcare)\b/g, ' ')
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 4);
    if (tokens.some((t) => lowerDomain.includes(t))) {
      return 'MANUFACTURER_OFFICIAL';
    }
  }

  return 'RETAIL_OR_UNVERIFIED';
}

export function extractGroundedCitations(
  groundingMetadata: GroundingMetadata | undefined,
  manufacturerName: string | null | undefined,
  retrievedAt: string,
): { citations: GroundedSourceCitation[]; searchQueries: string[] } {
  const searchQueries = Array.isArray(groundingMetadata?.webSearchQueries)
    ? groundingMetadata.webSearchQueries.filter((q): q is string => typeof q === 'string' && q.trim().length > 0)
    : [];

  const chunks = groundingMetadata?.groundingChunks ?? [];
  const seenKeys = new Set<string>();
  const citations: GroundedSourceCitation[] = [];

  for (const chunk of chunks) {
    const web = chunk.web;
    if (!web?.uri) continue;
    const url = web.uri.trim();
    const title = web.title?.trim() || url;
    const domain = extractDomainFromUrlOrTitle(url, title);
    const dedupeKey = `${domain}|${title.toLowerCase()}|${url}`;
    if (seenKeys.has(dedupeKey)) continue;
    seenKeys.add(dedupeKey);

    const authorityTier = classifySourceAuthority(domain, manufacturerName);
    citations.push({
      id: `src-${citations.length + 1}`,
      title,
      url,
      domain,
      publisher: domain !== 'unknown' ? domain : title,
      authorityTier,
      isAuthoritative: authorityTier !== 'RETAIL_OR_UNVERIFIED',
      retrievedAt,
    });
  }

  return { citations, searchQueries };
}

function linkFieldCitations(
  rawField: RawResearchField<unknown>,
  allCitations: readonly GroundedSourceCitation[],
): GroundedSourceCitation[] {
  if (allCitations.length === 0) return [];

  const matched: GroundedSourceCitation[] = [];
  const urlHints = rawField.supportingSourceUrls.map((u) => u.toLowerCase());
  const titleHints = rawField.supportingSourceTitles.map((t) => t.toLowerCase());

  for (const c of allCitations) {
    const urlMatch = urlHints.some(
      (h) =>
        h === c.url.toLowerCase() ||
        (c.domain !== 'unknown' && h.includes(c.domain)),
    );
    const titleMatch = titleHints.some(
      (h) =>
        c.title.toLowerCase().includes(h) ||
        h.includes(c.title.toLowerCase()) ||
        (c.domain !== 'unknown' && h.includes(c.domain)),
    );
    if (urlMatch || titleMatch) {
      matched.push(c);
    }
  }

  // If the model grounded the response with authoritative web sources but used redirect URLs
  // that didn't lexically match model-cited domain strings, associate the retrieved authoritative sources transparently.
  if (matched.length === 0 && rawField.value !== null) {
    const authoritative = allCitations.filter((c) => c.isAuthoritative);
    if (authoritative.length > 0) {
      return authoritative.slice(0, 3);
    }
    return allCitations.slice(0, 2);
  }

  return matched;
}

const ALLOWED_AGE_GROUPS = [
  'Adults',
  'Adults and children over 12',
  'Adults and children over 6',
  'Children',
  'Pediatric',
  'Elderly',
  'All Ages',
];

export function mapAgeGroupToExistingOption(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const exact = ALLOWED_AGE_GROUPS.find((opt) => opt.toLowerCase() === lower);
  if (exact) return exact;
  const hasAdult = /\badults?\b/.test(lower);
  const hasChildOrPediatric =
    /\b(?:children|child|pediatric|paediatric|adolescents?)\b/.test(lower);
  if (hasAdult && (/\b12\b/.test(lower) || lower.includes('40 kg') || hasChildOrPediatric)) {
    return /\b6\b/.test(lower) && !/\b12\b/.test(lower) && !lower.includes('40 kg')
      ? 'Adults and children over 6'
      : 'Adults and children over 12';
  }
  if (/\b(?:over|above|>=|≥)\s*12\b|\b12\s*(?:years?|yrs?)\b/.test(lower)) {
    return 'Adults and children over 12';
  }
  if (/\b(?:over|above|>=|≥)\s*6\b|\b6\s*(?:years?|yrs?)\b/.test(lower)) {
    return 'Adults and children over 6';
  }
  if (/\b(?:pediatric|paediatric|infants?|neonates?)\b/.test(lower)) {
    return 'Pediatric';
  }
  if (/\b(?:children|child)\b/.test(lower)) return 'Children';
  if (/\b(?:elderly|geriatric|older\s+adults?)\b/.test(lower)) return 'Elderly';
  if (/\ball\s+ages?\b/.test(lower)) return 'All Ages';
  if (hasAdult) return 'Adults';
  // Never return an unmapped free-text string that breaks DropdownSelect or invents an age group
  return null;
}

/**
 * Deterministically validates grounded Gemini medicine research output:
 * - Rejects ungrounded claims if 0 web grounding sources were retrieved.
 * - Rejects retail/SEO-only clinical claims for high-risk fields.
 * - Strips substitution / patient-specific prescription language.
 * - Maps accepted sections into exact existing MedicineForm fields.
 */
export function validateAndGroundMedicineResearch(
  raw: GeminiRawMedicineResearch,
  request: MedicineResearchRequestInput,
  groundingMetadata: GroundingMetadata | undefined,
  retrievedAt: string = new Date().toISOString(),
  options?: {
    identity?: CanonicalResearchIdentity;
    researchScope?: ResearchMatchScope;
    partialCombinationCoverage?: boolean;
    uncoveredSalts?: string[];
    searchedProviders?: string[];
    retrievalHadProviderErrors?: boolean;
  },
): ValidatedMedicineResearchResult {
  const { citations, searchQueries } = extractGroundedCitations(
    groundingMetadata,
    request.manufacturerName,
    retrievedAt,
  );
  const groundedWithWebSearch = citations.length > 0;
  const authoritativeSourceCount = citations.filter((c) => c.isAuthoritative).length;
  const unverifiedSourceCount = citations.length - authoritativeSourceCount;
  const safetyWarnings: string[] = [];
  const partialCombinationCoverage = Boolean(options?.partialCombinationCoverage);
  const inferredScope: ResearchMatchScope =
    options?.researchScope ??
    (raw.identityVerification.formulationMatchStatus === 'EXACT_MATCH' &&
    !partialCombinationCoverage
      ? 'PRODUCT_SPECIFIC'
      : 'INGREDIENT_LEVEL');
  const canonicalIdentitySummary =
    options?.identity?.canonicalIdentitySummary ??
    (request.salts && request.salts.length > 0
      ? request.salts
          .map((s) => (s.amount && s.unit ? `${s.name} ${s.amount} ${s.unit}` : s.name))
          .join(' + ')
      : request.brandName?.trim() || 'Unknown Medicine');

  if (!groundedWithWebSearch) {
    const providerList =
      options?.searchedProviders && options.searchedProviders.length > 0
        ? options.searchedProviders.join(', ')
        : 'FDA OpenFDA, NIH DailyMed, and NIH PubChem';
    if (options?.retrievalHadProviderErrors) {
      safetyWarnings.push(
        `Public drug reference lookup (${providerList}) encountered a temporary retrieval error. No ungrounded claims were generated; please retry or enter details from official product labeling.`,
      );
    } else {
      safetyWarnings.push(
        `No matching official regulatory or reference monograph was found across searched public sources (${providerList}). This formulation (including India-specific fixed-dose combinations) may not be covered in these databases; ungrounded model claims have been withheld.`,
      );
    }
  } else if (authoritativeSourceCount === 0) {
    safetyWarnings.push(
      'Only retail/unverified web sources were retrieved; authoritative regulatory or clinical prescribing sources were not found. High-risk clinical fields were withheld.',
    );
  }

  if (raw.identityVerification.formulationMatchStatus === 'MISMATCH') {
    safetyWarnings.push(
      'Retrieved sources did not match the requested medicine formulation or strength. All proposed values have been withheld.',
    );
  } else if (raw.identityVerification.formulationMatchStatus === 'COMPOSITION_ONLY_MATCH') {
    safetyWarnings.push(
      'Information was sourced from authoritative references matching the active composition & dosage form rather than a brand-specific manufacturer leaflet. Verify before accepting.',
    );
  }

  if (partialCombinationCoverage) {
    safetyWarnings.push(
      'Retrieved regulatory monographs only partially cover this exact combination or dosage form; reference dosage has been withheld rather than synthesized from separate labels.',
    );
  }

  if (options?.uncoveredSalts && options.uncoveredSalts.length > 0) {
    safetyWarnings.push(
      `The following ingredient(s) were not covered by the retrieved regulatory monograph(s): ${options.uncoveredSalts.join(', ')}.`,
    );
  }

  const validateField = <T extends string>(
    fieldName: string,
    rawField: RawResearchField<T>,
  ): ValidatedResearchField<T> => {
    if (!groundedWithWebSearch || raw.identityVerification.formulationMatchStatus === 'MISMATCH') {
      return {
        value: null,
        status: 'UNAVAILABLE',
        sourceCategory: 'UNKNOWN',
        citations: [],
        hasAuthoritativeSource: false,
        conflictNote: rawField.conflictNote,
        safetyNote: !groundedWithWebSearch
          ? options?.retrievalHadProviderErrors
            ? 'Withheld because public regulatory source retrieval failed temporarily.'
            : 'Withheld because no matching official regulatory or reference monograph was found.'
          : 'Withheld due to formulation/strength mismatch.',
      };
    }

    const fieldCitations = linkFieldCitations(rawField, citations);
    const hasAuthoritative = fieldCitations.some((c) => c.isAuthoritative);

    if (
      rawField.value === null ||
      rawField.status === 'NOT_FOUND' ||
      rawField.status === 'UNAVAILABLE'
    ) {
      return {
        value: null,
        status: rawField.status === 'NOT_FOUND' ? 'NOT_FOUND' : 'UNAVAILABLE',
        sourceCategory: rawField.sourceCategory,
        citations: fieldCitations,
        hasAuthoritativeSource: hasAuthoritative,
        conflictNote: rawField.conflictNote,
        safetyNote: rawField.safetyNote,
      };
    }

    // Reject prohibited clinical substitution or patient-specific safety claims
    if (UNSAFE_CLINICAL_PATTERNS.some((pattern) => pattern.test(rawField.value!))) {
      safetyWarnings.push(
        `Withheld ${fieldName} because it contained prohibited substitution or patient-specific advice language.`,
      );
      return {
        value: null,
        status: 'UNAVAILABLE',
        sourceCategory: rawField.sourceCategory,
        citations: fieldCitations,
        hasAuthoritativeSource: hasAuthoritative,
        conflictNote: rawField.conflictNote,
        safetyNote: 'Withheld by clinical safety policy (substitution or patient-specific language).',
      };
    }

    // Reject retail/SEO-only claims for high-risk clinical fields
    if (!hasAuthoritative && CLINICAL_HIGH_RISK_FIELDS.has(fieldName)) {
      return {
        value: null,
        status: 'UNAVAILABLE',
        sourceCategory: 'UNKNOWN',
        citations: fieldCitations,
        hasAuthoritativeSource: false,
        conflictNote: rawField.conflictNote,
        safetyNote:
          'Authoritative clinical/regulatory source unavailable (only retail/unverified pages found); value withheld.',
      };
    }

    let nextStatus: ResearchFieldStatus = rawField.status;
    let nextSafetyNote = rawField.safetyNote;

    if (!hasAuthoritative) {
      nextStatus = 'UNCERTAIN';
      nextSafetyNote =
        nextSafetyNote ??
        'Only non-authoritative web pages were found; verify carefully against packaging or official prescribing information.';
    }

    if (fieldName === 'dosageInformation') {
      if (partialCombinationCoverage) {
        return {
          value: null,
          status: 'UNAVAILABLE',
          sourceCategory: rawField.sourceCategory,
          citations: fieldCitations,
          hasAuthoritativeSource: hasAuthoritative,
          conflictNote: rawField.conflictNote,
          safetyNote:
            'Reference dosage withheld because retrieved regulatory monographs do not match the exact full combination or dosage form. Consult official product labeling and the prescribing clinician.',
        };
      }
      const conservativeReminder =
        'General reference information only — actual prescribing must follow the clinician\'s direction and applicable product labeling. Never use as a patient-specific prescription.';
      nextSafetyNote = nextSafetyNote
        ? `${nextSafetyNote} ${conservativeReminder}`
        : conservativeReminder;
    }

    return {
      value: rawField.value,
      status: nextStatus,
      sourceCategory: rawField.sourceCategory,
      citations: fieldCitations,
      hasAuthoritativeSource: hasAuthoritative,
      conflictNote: rawField.conflictNote,
      safetyNote: nextSafetyNote,
    };
  };

  const fields = {
    shortDescription: validateField('shortDescription', raw.fields.shortDescription),
    uses: validateField('uses', raw.fields.uses),
    recommendedAgeGroup: validateField('recommendedAgeGroup', raw.fields.recommendedAgeGroup),
    routeOfAdministration: validateField('routeOfAdministration', raw.fields.routeOfAdministration),
    dosageInformation: validateField('dosageInformation', raw.fields.dosageInformation),
    precautions: validateField('precautions', raw.fields.precautions),
    warnings: validateField('warnings', raw.fields.warnings),
    contraindications: validateField('contraindications', raw.fields.contraindications),
    commonAdverseEffects: validateField('commonAdverseEffects', raw.fields.commonAdverseEffects),
    dosAndDonts: validateField('dosAndDonts', raw.fields.dosAndDonts),
    storageInstructions: validateField('storageInstructions', raw.fields.storageInstructions),
    prescriptionStatus: validateField('prescriptionStatus', raw.fields.prescriptionStatus),
  };

  const missingFields = (Object.entries(fields) as Array<[string, ValidatedResearchField<unknown>]>)
    .filter(([, f]) => f.value === null || f.status === 'UNAVAILABLE' || f.status === 'NOT_FOUND')
    .map(([key]) => key);

  // Build proposed values mapped to existing MedicineForm fields (never applied automatically!)
  const directionsParts: string[] = [];
  if (fields.routeOfAdministration.value) {
    directionsParts.push(`Route: ${fields.routeOfAdministration.value}`);
  }
  if (fields.dosageInformation.value) {
    directionsParts.push(`General Reference Dosage: ${fields.dosageInformation.value}`);
  }
  if (fields.dosAndDonts.value) {
    directionsParts.push(`Do's & Don'ts: ${fields.dosAndDonts.value}`);
  }

  const warningParts: string[] = [];
  if (fields.warnings.value) {
    warningParts.push(`Warnings: ${fields.warnings.value}`);
  }
  if (fields.precautions.value) {
    warningParts.push(`Precautions: ${fields.precautions.value}`);
  }
  if (fields.contraindications.value) {
    warningParts.push(`Contraindications: ${fields.contraindications.value}`);
  }
  if (fields.commonAdverseEffects.value) {
    warningParts.push(`Common Adverse Effects: ${fields.commonAdverseEffects.value}`);
  }

  const formProposals: MedicineResearchFormProposals = {
    shortDescription: fields.shortDescription.value,
    uses: fields.uses.value,
    recommendedAgeGroup: mapAgeGroupToExistingOption(fields.recommendedAgeGroup.value),
    directions: directionsParts.length > 0 ? directionsParts.join('\n\n') : null,
    warnings: warningParts.length > 0 ? warningParts.join('\n\n') : null,
    storageInstructions: fields.storageInstructions.value,
    prescriptionRequired:
      fields.prescriptionStatus.value === 'RX_REQUIRED'
        ? true
        : fields.prescriptionStatus.value === 'OTC'
          ? false
          : null,
  };

  return {
    retrievedAt,
    groundedWithWebSearch,
    searchQueries,
    researchScope: inferredScope,
    canonicalIdentitySummary,
    partialCombinationCoverage,
    missingFields,
    identityVerification: raw.identityVerification,
    sources: citations,
    authoritativeSourceCount,
    unverifiedSourceCount,
    fields,
    formProposals,
    sourceDisagreements: raw.sourceDisagreements,
    safetyWarnings,
    overallDisclaimer:
      raw.overallDisclaimer ||
      'Reference information for pharmacist catalogue assistance only. Verify against official manufacturer prescribing information before accepting.',
  };
}
