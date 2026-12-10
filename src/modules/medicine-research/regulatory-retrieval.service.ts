import type { GroundingMetadata } from '@google/genai';
import type { MedicineResearchRequestInput } from './medicine-research.schemas.js';

export interface RetrievedRegulatoryDocument {
  id: string;
  title: string;
  url: string;
  publisher: string;
  publishedDate: string | null;
  matchedBrandNames: string[];
  matchedGenericNames: string[];
  matchedSubstances: string[];
  dosageForms: string[];
  routes: string[];
  productType: string | null;
  sections: {
    indicationsAndUsage: string | null;
    dosageAndAdministration: string | null;
    warnings: string | null;
    precautions: string | null;
    contraindications: string | null;
    adverseReactions: string | null;
    storageAndHandling: string | null;
    patientInformation: string | null;
  };
}

export interface RegulatoryRetrievalResult {
  queriesExecuted: string[];
  documents: RetrievedRegulatoryDocument[];
  uncoveredSalts: string[];
  retrievalNotes: string[];
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

const OPENFDA_LABEL_ENDPOINT = 'https://api.fda.gov/drug/label.json';
const DAILYMED_SPLS_ENDPOINT = 'https://dailymed.nlm.nih.gov/dailymed/services/v2/spls.json';
const RETRIEVAL_TIMEOUT_MS = 10_000;

/**
 * Deterministic INN / Indian Pharmacopoeia -> USAN search-term equivalents
 * used strictly to locate official FDA/DailyMed monographs. Never mutates user salt names.
 */
const INN_TO_USAN_SEARCH_TERMS: Record<string, string> = {
  amoxycillin: 'amoxicillin',
  'clavulanic acid': 'clavulanate',
  'potassium clavulanate': 'clavulanate',
  paracetamol: 'acetaminophen',
  salbutamol: 'albuterol',
  frusemide: 'furosemide',
  lignocaine: 'lidocaine',
  adrenaline: 'epinephrine',
  noradrenaline: 'norepinephrine',
  pethidine: 'meperidine',
  phenobarbitone: 'phenobarbital',
  cyclosporin: 'cyclosporine',
  cephalexin: 'cephalexin',
  cefalexin: 'cephalexin',
  glibenclamide: 'glyburide',
  thyroxine: 'levothyroxine',
  bendrofluazide: 'bendroflumethiazide',
  dosulepin: 'dothiepin',
  riboflavine: 'riboflavin',
};

const PROBIOTIC_OR_ADJUNCT_PATTERNS = [
  /lactic\s+acid\s+bacillus/i,
  /lactobacillus/i,
  /bacillus\s+clausii/i,
  /saccharomyces\s+boulardii/i,
  /bifidobacterium/i,
  /streptococcus\s+faecalis/i,
];

function sanitizeQueryTerm(raw: string): string {
  return raw
    .replace(/["\\()[\]{}:^~*?]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function mapSaltToSearchTerm(saltName: string): string {
  const cleaned = sanitizeQueryTerm(saltName).toLowerCase();
  for (const [inn, usan] of Object.entries(INN_TO_USAN_SEARCH_TERMS)) {
    if (cleaned === inn || cleaned.includes(inn)) {
      return usan;
    }
  }
  return cleaned;
}

function isProbioticOrAdjunct(saltName: string): boolean {
  return PROBIOTIC_OR_ADJUNCT_PATTERNS.some((p) => p.test(saltName));
}

function mapDosageFormToOpenFda(form: string | null | undefined): string | null {
  if (!form) return null;
  switch (form.toUpperCase()) {
    case 'TABLET':
      return 'TABLET';
    case 'CAPSULE':
      return 'CAPSULE';
    case 'SYRUP':
    case 'SUSPENSION':
    case 'DROPS':
      return 'ORAL';
    case 'INJECTION':
      return 'INJECTION';
    case 'CREAM':
      return 'CREAM';
    case 'OINTMENT':
      return 'OINTMENT';
    case 'GEL':
      return 'GEL';
    case 'INHALER':
      return 'AEROSOL';
    case 'POWDER':
      return 'POWDER';
    default:
      return null;
  }
}

function truncateExcerpt(arr: unknown, maxChars: number): string | null {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const joined = arr
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .join('\n')
    .replace(/\s+/g, ' ')
    .trim();
  if (!joined) return null;
  return joined.length <= maxChars ? joined : `${joined.slice(0, maxChars - 3)}...`;
}

function stringArray(arr: unknown): string[] {
  if (!Array.isArray(arr)) return [];
  return arr.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

function formatOpenFdaDate(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const match = raw.trim().match(/^(\d{4})(\d{2})(\d{2})$/);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

interface OpenFdaLabelRecord {
  id?: string;
  set_id?: string;
  effective_time?: string;
  openfda?: {
    brand_name?: string[];
    generic_name?: string[];
    substance_name?: string[];
    manufacturer_name?: string[];
    route?: string[];
    product_type?: string[];
    dosage_form?: string[];
  };
  indications_and_usage?: string[];
  dosage_and_administration?: string[];
  warnings?: string[];
  warnings_and_cautions?: string[];
  boxed_warning?: string[];
  precautions?: string[];
  general_precautions?: string[];
  pregnancy?: string[];
  nursing_mothers?: string[];
  contraindications?: string[];
  adverse_reactions?: string[];
  storage_and_handling?: string[];
  how_supplied?: string[];
  information_for_patients?: string[];
  patient_medication_information?: string[];
}

function mapOpenFdaRecordToDocument(
  record: OpenFdaLabelRecord,
  index: number,
  fallbackTitle?: string | null,
): RetrievedRegulatoryDocument | null {
  const openfda = record.openfda ?? {};
  const setId = typeof record.set_id === 'string' && record.set_id.trim() ? record.set_id.trim() : null;
  const brandNames = stringArray(openfda.brand_name);
  const genericNames = stringArray(openfda.generic_name);
  const substances = stringArray(openfda.substance_name);
  const manufacturers = stringArray(openfda.manufacturer_name);
  const routes = stringArray(openfda.route);
  const dosageForms = stringArray(openfda.dosage_form);
  const productTypes = stringArray(openfda.product_type);

  const primaryName =
    brandNames[0] ||
    genericNames[0] ||
    substances.join(' + ') ||
    fallbackTitle?.trim() ||
    'FDA Structured Product Label';
  const manufacturerSuffix = manufacturers[0] ? ` (${manufacturers[0]})` : '';
  const url = setId
    ? `https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${encodeURIComponent(setId)}`
    : `https://api.fda.gov/drug/label.json?search=id:${encodeURIComponent(record.id ?? String(index))}`;

  const warningsCombined = [
    ...(record.boxed_warning ?? []),
    ...(record.warnings_and_cautions ?? []),
    ...(record.warnings ?? []),
  ];
  const precautionsCombined = [
    ...(record.precautions ?? []),
    ...(record.general_precautions ?? []),
    ...(record.pregnancy ?? []),
    ...(record.nursing_mothers ?? []),
  ];
  const storageCombined = [
    ...(record.storage_and_handling ?? []),
    ...(record.how_supplied ?? []),
  ];
  const patientInfoCombined = [
    ...(record.information_for_patients ?? []),
    ...(record.patient_medication_information ?? []),
  ];

  const doc: RetrievedRegulatoryDocument = {
    id: `reg-${index + 1}`,
    title: `FDA / DailyMed Prescribing Label: ${primaryName}${manufacturerSuffix}`,
    url,
    publisher: setId ? 'dailymed.nlm.nih.gov' : 'api.fda.gov',
    publishedDate: formatOpenFdaDate(record.effective_time),
    matchedBrandNames: brandNames.slice(0, 3),
    matchedGenericNames: genericNames.slice(0, 3),
    matchedSubstances: substances.slice(0, 6),
    dosageForms: dosageForms.slice(0, 3),
    routes: routes.slice(0, 3),
    productType: productTypes[0] ?? null,
    sections: {
      indicationsAndUsage: truncateExcerpt(record.indications_and_usage, 1400),
      dosageAndAdministration: truncateExcerpt(record.dosage_and_administration, 1600),
      warnings: truncateExcerpt(warningsCombined, 1600),
      precautions: truncateExcerpt(precautionsCombined, 1400),
      contraindications: truncateExcerpt(record.contraindications, 1200),
      adverseReactions: truncateExcerpt(record.adverse_reactions, 1200),
      storageAndHandling: truncateExcerpt(storageCombined, 900),
      patientInformation: truncateExcerpt(patientInfoCombined, 1200),
    },
  };

  // Ensure document actually has usable clinical content
  const hasAnySection = Object.values(doc.sections).some((v) => v !== null);
  return hasAnySection ? doc : null;
}

async function fetchJsonWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  signal?: AbortSignal,
): Promise<unknown | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), RETRIEVAL_TIMEOUT_MS);
  const onParentAbort = () => controller.abort();
  signal?.addEventListener('abort', onParentAbort, { once: true });

  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': 'MedicinaCatalogue/1.0 (Pharmacist Reference Lookup)',
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      return null;
    }
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onParentAbort);
  }
}

async function queryOpenFda(
  fetchImpl: FetchLike,
  searchExpression: string,
  signal?: AbortSignal,
): Promise<OpenFdaLabelRecord[]> {
  const url = `${OPENFDA_LABEL_ENDPOINT}?search=${encodeURIComponent(searchExpression)}&limit=3`;
  const data = (await fetchJsonWithTimeout(fetchImpl, url, signal)) as {
    results?: OpenFdaLabelRecord[];
  } | null;
  return Array.isArray(data?.results) ? data.results : [];
}

async function queryDailyMedFallback(
  fetchImpl: FetchLike,
  drugName: string,
  signal?: AbortSignal,
): Promise<RetrievedRegulatoryDocument[]> {
  const url = `${DAILYMED_SPLS_ENDPOINT}?drug_name=${encodeURIComponent(drugName)}&pagesize=2`;
  const data = (await fetchJsonWithTimeout(fetchImpl, url, signal)) as {
    data?: Array<{ setid?: string; title?: string; published_date?: string }>;
  } | null;
  if (!Array.isArray(data?.data) || data.data.length === 0) return [];

  // Look up the setid in OpenFDA to retrieve full structured prescribing sections
  const results: RetrievedRegulatoryDocument[] = [];
  for (const item of data.data) {
    if (!item.setid) continue;
    const records = await queryOpenFda(fetchImpl, `set_id:"${sanitizeQueryTerm(item.setid)}"`, signal);
    for (const rec of records) {
      const mapped = mapOpenFdaRecordToDocument(rec, results.length, item.title);
      if (mapped) {
        results.push(mapped);
      }
    }
  }
  return results;
}

export class RegulatoryRetrievalService {
  private readonly fetchImpl: FetchLike;

  constructor(fetchImpl: FetchLike = fetch) {
    this.fetchImpl = fetchImpl;
  }

  public async retrieveAuthoritativeMonographs(
    input: MedicineResearchRequestInput,
    options?: { signal?: AbortSignal },
  ): Promise<RegulatoryRetrievalResult> {
    const queriesExecuted: string[] = [];
    const retrievalNotes: string[] = [];
    const uncoveredSalts: string[] = [];

    const allSalts = (input.salts ?? [])
      .map((s) => s.name.trim())
      .filter((name) => name.length > 0);
    const coreSalts = allSalts.filter((s) => !isProbioticOrAdjunct(s));
    const adjunctSalts = allSalts.filter((s) => isProbioticOrAdjunct(s));
    const formFilter = mapDosageFormToOpenFda(input.dosageForm);

    const candidateQueries: Array<{ label: string; expr: string; coversAdjuncts: boolean }> = [];

    if (allSalts.length > 0) {
      const allTerms = allSalts.map(mapSaltToSearchTerm).filter((t) => t.length >= 2);
      if (allTerms.length > 0) {
        const subExpr = allTerms.map((t) => `openfda.substance_name:"${t}"`).join('+AND+');
        if (formFilter) {
          candidateQueries.push({
            label: `OpenFDA substance+form: ${allTerms.join(' + ')} (${formFilter})`,
            expr: `${subExpr}+AND+openfda.route:"${formFilter === 'TABLET' || formFilter === 'CAPSULE' ? 'ORAL' : formFilter}"`,
            coversAdjuncts: true,
          });
        }
        candidateQueries.push({
          label: `OpenFDA substance: ${allTerms.join(' + ')}`,
          expr: subExpr,
          coversAdjuncts: true,
        });
      }
    }

    if (coreSalts.length > 0 && adjunctSalts.length > 0) {
      const coreTerms = coreSalts.map(mapSaltToSearchTerm).filter((t) => t.length >= 2);
      if (coreTerms.length > 0) {
        const coreExpr = coreTerms.map((t) => `openfda.substance_name:"${t}"`).join('+AND+');
        const strengthHint = input.dosageForm === 'TABLET' ? '+AND+dosage_and_administration:"tablet"' : '';
        candidateQueries.push({
          label: `OpenFDA core active composition: ${coreTerms.join(' + ')}`,
          expr: `${coreExpr}${strengthHint}`,
          coversAdjuncts: false,
        });
        candidateQueries.push({
          label: `OpenFDA core active composition (broad): ${coreTerms.join(' + ')}`,
          expr: coreExpr,
          coversAdjuncts: false,
        });
      }
    }

    // Also try brand/generic name search when salts weren't provided or yielded no direct match
    const cleanedBrand = sanitizeQueryTerm(input.brandName);
    if (cleanedBrand.length >= 3) {
      candidateQueries.push({
        label: `OpenFDA brand name: ${cleanedBrand}`,
        expr: `openfda.brand_name:"${cleanedBrand}"`,
        coversAdjuncts: true,
      });
      candidateQueries.push({
        label: `OpenFDA generic name: ${cleanedBrand}`,
        expr: `openfda.generic_name:"${cleanedBrand}"`,
        coversAdjuncts: true,
      });
    }

    let rawRecords: OpenFdaLabelRecord[] = [];
    let matchedCoveredAdjuncts = true;

    for (const q of candidateQueries) {
      queriesExecuted.push(q.label);
      const records = await queryOpenFda(this.fetchImpl, q.expr, options?.signal);
      if (records.length > 0) {
        rawRecords = records;
        matchedCoveredAdjuncts = q.coversAdjuncts;
        break;
      }
    }

    const documents: RetrievedRegulatoryDocument[] = [];
    const seenUrls = new Set<string>();
    for (const rec of rawRecords) {
      const doc = mapOpenFdaRecordToDocument(rec, documents.length);
      if (doc && !seenUrls.has(doc.url)) {
        seenUrls.add(doc.url);
        documents.push(doc);
      }
    }

    // Fallback to NIH DailyMed SPL search if OpenFDA returned 0 records
    if (documents.length === 0) {
      const fallbackTerm =
        coreSalts.length > 0
          ? coreSalts.map(mapSaltToSearchTerm).join(' ')
          : cleanedBrand;
      if (fallbackTerm.length >= 3) {
        queriesExecuted.push(`DailyMed SPL search: ${fallbackTerm}`);
        const dmDocs = await queryDailyMedFallback(this.fetchImpl, fallbackTerm, options?.signal);
        for (const d of dmDocs) {
          if (!seenUrls.has(d.url)) {
            seenUrls.add(d.url);
            documents.push(d);
          }
        }
        if (adjunctSalts.length > 0) {
          matchedCoveredAdjuncts = false;
        }
      }
    }

    if (!matchedCoveredAdjuncts && adjunctSalts.length > 0 && documents.length > 0) {
      uncoveredSalts.push(...adjunctSalts);
      retrievalNotes.push(
        `Retrieved FDA/DailyMed official labeling covers the core active composition (${coreSalts.join(' + ')}) and does not include the adjunct/probiotic component (${adjunctSalts.join(', ')}). Review as COMPOSITION_ONLY_MATCH.`,
      );
    }

    if (documents.length === 0) {
      retrievalNotes.push(
        'No authoritative FDA or NIH DailyMed prescribing monograph was found for this medicine identity.',
      );
    }

    return {
      queriesExecuted,
      documents,
      uncoveredSalts,
      retrievalNotes,
    };
  }
}

export function buildGroundingMetadataFromRegulatoryDocs(
  result: RegulatoryRetrievalResult,
): GroundingMetadata | undefined {
  if (result.documents.length === 0) {
    return undefined;
  }
  return {
    webSearchQueries: result.queriesExecuted,
    groundingChunks: result.documents.map((doc) => ({
      web: {
        uri: doc.url,
        title: doc.title,
      },
    })),
  };
}

export const regulatoryRetrievalService = new RegulatoryRetrievalService();
