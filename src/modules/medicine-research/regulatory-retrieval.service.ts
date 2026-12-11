import type { GroundingMetadata } from '@google/genai';
import type { MedicineResearchRequestInput } from './medicine-research.schemas.js';
import type {
  CanonicalResearchIdentity,
  CanonicalResearchRoute,
} from './medicine-research-identity.js';
import type { ResearchMatchScope } from './medicine-research-cache.service.js';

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
  isProductSpecificMatch?: boolean;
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
  coveredSalts?: string[];
  uncoveredSalts: string[];
  retrievalNotes: string[];
  matchScope?: ResearchMatchScope;
  partialCombinationCoverage?: boolean;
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
  'salbutamol sulphate': 'albuterol',
  'salbutamol sulfate': 'albuterol',
  levosalbutamol: 'levalbuterol',
  guaiphenesin: 'guaifenesin',
  guaifenesin: 'guaifenesin',
  'terbutaline sulphate': 'terbutaline',
  'terbutaline sulfate': 'terbutaline',
  terbutaline: 'terbutaline',
  'ambroxol hydrochloride': 'ambroxol',
  ambroxol: 'ambroxol',
  'cefpodoxime proxetil': 'cefpodoxime',
  cefpodoxime: 'cefpodoxime',
  ofloxacin: 'ofloxacin',
  menthol: 'menthol',
  'chlorpheniramine maleate': 'chlorpheniramine',
  'phenylephrine hydrochloride': 'phenylephrine',
  'dextromethorphan hydrobromide': 'dextromethorphan',
  'bromhexine hydrochloride': 'bromhexine',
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

function mapRouteToOpenFdaFilter(
  route: CanonicalResearchRoute,
  dosageForm: string | null | undefined,
): string | null {
  switch (route) {
    case 'ORAL':
      return 'ORAL';
    case 'PARENTERAL':
      return 'INTRAVENOUS';
    case 'TOPICAL':
      return 'TOPICAL';
    case 'OPHTHALMIC':
      return 'OPHTHALMIC';
    case 'OTIC':
      return 'AURICULAR';
    case 'NASAL':
      return 'NASAL';
    case 'INHALATION':
      return 'RESPIRATORY (INHALATION)';
    default:
      return mapDosageFormToOpenFda(dosageForm);
  }
}

function classifyDocumentRoute(doc: RetrievedRegulatoryDocument): CanonicalResearchRoute[] {
  const routes = new Set<CanonicalResearchRoute>();
  const combined = [...doc.routes, ...doc.dosageForms, doc.title].join(' ').toUpperCase();

  if (/\b(?:ORAL|ENTERAL)\b/.test(doc.routes.join(' ').toUpperCase())) {
    routes.add('ORAL');
  }
  if (
    /\b(?:INTRAVENOUS|INTRAMUSCULAR|SUBCUTANEOUS|PARENTERAL|INJECTION|INFUSION|INTRADERMAL|INTRATHECAL)\b/.test(
      doc.routes.join(' ').toUpperCase(),
    )
  ) {
    routes.add('PARENTERAL');
  }
  if (/\b(?:OPHTHALMIC)\b/.test(doc.routes.join(' ').toUpperCase())) {
    routes.add('OPHTHALMIC');
  }
  if (/\b(?:OTIC|AURICULAR)\b/.test(doc.routes.join(' ').toUpperCase())) {
    routes.add('OTIC');
  }
  if (/\b(?:NASAL|INTRANASAL)\b/.test(doc.routes.join(' ').toUpperCase())) {
    routes.add('NASAL');
  }
  if (/\b(?:TOPICAL|CUTANEOUS|DERMAL|EXTERNAL)\b/.test(doc.routes.join(' ').toUpperCase())) {
    routes.add('TOPICAL');
  }
  if (/\b(?:RESPIRATORY|INHALATION)\b/.test(doc.routes.join(' ').toUpperCase())) {
    routes.add('INHALATION');
  }
  if (/\b(?:RECTAL)\b/.test(doc.routes.join(' ').toUpperCase())) {
    routes.add('RECTAL');
  }
  if (/\b(?:VAGINAL)\b/.test(doc.routes.join(' ').toUpperCase())) {
    routes.add('VAGINAL');
  }
  if (/\b(?:SUBLINGUAL|BUCCAL)\b/.test(doc.routes.join(' ').toUpperCase())) {
    routes.add('SUBLINGUAL');
  }
  if (/\b(?:TRANSDERMAL)\b/.test(doc.routes.join(' ').toUpperCase())) {
    routes.add('TRANSDERMAL');
  }

  // Fallback to dosageForm / title cues only when OpenFDA route array is empty
  if (routes.size === 0) {
    if (/\b(?:INJECTION|INJECTABLE|INFUSION|INTRAVENOUS|INTRAMUSCULAR|SUBCUTANEOUS)\b/.test(combined)) {
      routes.add('PARENTERAL');
    }
    if (/\b(?:OPHTHALMIC|EYE\s+DROPS)\b/.test(combined)) {
      routes.add('OPHTHALMIC');
    }
    if (/\b(?:OTIC|EAR\s+DROPS)\b/.test(combined)) {
      routes.add('OTIC');
    }
    if (/\b(?:CREAM|OINTMENT|LOTION|TOPICAL|GEL)\b/.test(combined)) {
      routes.add('TOPICAL');
    }
    if (/\b(?:TABLET|CAPSULE|SYRUP|SUSPENSION|ORAL\s+SOLUTION|ORAL\s+DROPS)\b/.test(combined)) {
      routes.add('ORAL');
    }
    if (/\b(?:INHALER|AEROSOL|NEBULIZER)\b/.test(combined)) {
      routes.add('INHALATION');
    }
  }

  return Array.from(routes);
}

/**
 * Verifies that a retrieved regulatory label is route-compatible with the requested formulation.
 * Prevents cross-route contamination (e.g., oral suspension vs injection or ophthalmic drops vs oral tablet).
 */
export function isDocumentCompatibleWithFormulation(
  doc: RetrievedRegulatoryDocument,
  expectedRoute: CanonicalResearchRoute,
  expectedDosageForm?: string | null,
): boolean {
  const docRoutes = classifyDocumentRoute(doc);

  if (expectedRoute !== 'UNSPECIFIED' && docRoutes.length > 0) {
    if (!docRoutes.includes(expectedRoute)) {
      // Allow SUBLINGUAL <-> ORAL only if explicitly matching oral tablet/film, never PARENTERAL/OPHTHALMIC/TOPICAL
      return false;
    }
  }

  // Additional guard: if an injection was requested, reject strictly oral-form documents even if route was blank
  if (expectedDosageForm === 'INJECTION') {
    const formsText = doc.dosageForms.join(' ').toUpperCase();
    if (formsText && !/\b(?:INJECTION|SOLUTION|POWDER|LYOPHILIZED|SUSPENSION|EMULSION|CONCENTRATE)\b/.test(formsText)) {
      return false;
    }
  }

  return true;
}

export function isDocumentFormulationFamilyExact(
  doc: RetrievedRegulatoryDocument,
  expectedDosageForm?: string | null,
): boolean {
  if (!expectedDosageForm || expectedDosageForm === 'UNSPECIFIED' || expectedDosageForm === 'OTHER') {
    return true;
  }
  const formsText = [...doc.dosageForms, doc.title].join(' ').toUpperCase();
  if (!formsText.trim()) return true;

  switch (expectedDosageForm) {
    case 'TABLET':
    case 'CAPSULE':
      return /\b(?:TABLET|CAPSULE|CAPLET)\b/.test(formsText);
    case 'SYRUP':
    case 'SUSPENSION':
    case 'LIQUID':
    case 'DROPS':
      return /\b(?:SYRUP|SUSPENSION|SOLUTION|ELIXIR|LIQUID|DROPS|FOR\s+SUSPENSION|ORAL\s+LIQUID)\b/.test(
        formsText,
      );
    case 'INJECTION':
      return /\b(?:INJECTION|INJECTABLE|INFUSION|IV|IM)\b/.test(formsText);
    case 'CREAM':
    case 'OINTMENT':
    case 'GEL':
    case 'LOTION':
      return /\b(?:CREAM|OINTMENT|GEL|LOTION|TOPICAL)\b/.test(formsText);
    case 'INHALER':
      return /\b(?:INHAL|AEROSOL|SPRAY|NEBUL)\b/.test(formsText);
    case 'POWDER':
      return /\b(?:POWDER|GRANULES|SACHET|FOR\s+SUSPENSION|FOR\s+SOLUTION)\b/.test(formsText);
    default:
      return true;
  }
}

export function isProductSpecificDocument(
  doc: RetrievedRegulatoryDocument,
  secondaryBrandName: string | null | undefined,
  secondaryManufacturerName: string | null | undefined,
): boolean {
  if (!secondaryBrandName?.trim()) return false;
  const normBrand = sanitizeQueryTerm(secondaryBrandName)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (normBrand.length < 3) return false;

  const brandMatched = doc.matchedBrandNames.some((b) => {
    const nb = b.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    return nb === normBrand || nb.includes(normBrand) || normBrand.includes(nb);
  });
  if (!brandMatched) return false;

  if (!secondaryManufacturerName?.trim()) {
    return true;
  }
  // If manufacturer is known, check if publisher/title aligns or if brand is an exact match
  const mfgTokens = secondaryManufacturerName
    .toLowerCase()
    .replace(/\b(?:pvt|private|ltd|limited|india|pharma|pharmaceuticals?|life|sciences|labs?|healthcare)\b/g, ' ')
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 4);
  if (mfgTokens.length === 0) return true;
  const titleLower = doc.title.toLowerCase();
  return mfgTokens.some((t) => titleLower.includes(t)) || doc.matchedBrandNames.some((b) => b.toLowerCase().trim() === normBrand);
}

export class RegulatoryRetrievalService {
  private readonly fetchImpl: FetchLike;

  constructor(fetchImpl: FetchLike = fetch) {
    this.fetchImpl = fetchImpl;
  }

  public async retrieveAuthoritativeMonographs(
    input: MedicineResearchRequestInput,
    options?: { signal?: AbortSignal; identity?: CanonicalResearchIdentity },
  ): Promise<RegulatoryRetrievalResult> {
    const queriesExecuted: string[] = [];
    const retrievalNotes: string[] = [];
    const uncoveredSalts: string[] = [];
    const coveredSalts: string[] = [];

    const expectedRoute: CanonicalResearchRoute =
      options?.identity?.route ??
      (input.dosageForm === 'INJECTION'
        ? 'PARENTERAL'
        : input.dosageForm === 'TABLET' ||
            input.dosageForm === 'CAPSULE' ||
            input.dosageForm === 'SYRUP' ||
            input.dosageForm === 'SUSPENSION' ||
            input.dosageForm === 'LIQUID'
          ? 'ORAL'
          : input.dosageForm === 'CREAM' ||
              input.dosageForm === 'OINTMENT' ||
              input.dosageForm === 'GEL' ||
              input.dosageForm === 'LOTION'
            ? 'TOPICAL'
            : input.dosageForm === 'INHALER'
              ? 'INHALATION'
              : 'UNSPECIFIED');
    const expectedDosageForm = options?.identity?.dosageForm ?? input.dosageForm ?? 'UNSPECIFIED';

    // Prefer canonical salt names from identity when available (handles Eq. to / verified spellings)
    const allSalts =
      options?.identity && options.identity.salts.length > 0
        ? options.identity.salts.map((s) => s.canonicalName)
        : (input.salts ?? []).map((s) => s.name.trim()).filter((name) => name.length > 0);
    const coreSalts = allSalts.filter((s) => !isProbioticOrAdjunct(s));
    const adjunctSalts = allSalts.filter((s) => isProbioticOrAdjunct(s));
    const routeFilter = mapRouteToOpenFdaFilter(expectedRoute, input.dosageForm);
    const secondaryBrand = options?.identity?.secondaryBrandName ?? input.brandName?.trim() ?? null;
    const secondaryMfg =
      options?.identity?.secondaryManufacturerName ?? input.manufacturerName?.trim() ?? null;
    const cleanedBrand = secondaryBrand ? sanitizeQueryTerm(secondaryBrand) : '';

    const candidateQueries: Array<{
      label: string;
      expr: string;
      coversAdjuncts: boolean;
      isBrandQuery?: boolean;
    }> = [];

    // 1. Primary identity: Canonical active salt combination + route/formulation
    if (allSalts.length > 0) {
      const allTerms = Array.from(
        new Set(allSalts.map(mapSaltToSearchTerm).filter((t) => t.length >= 2)),
      );
      if (allTerms.length > 0) {
        const subExpr = allTerms.map((t) => `openfda.substance_name:"${t}"`).join('+AND+');
        if (routeFilter) {
          candidateQueries.push({
            label: `OpenFDA canonical composition+route: ${allTerms.join(' + ')} (${routeFilter})`,
            expr: `${subExpr}+AND+openfda.route:"${routeFilter}"`,
            coversAdjuncts: true,
          });
        }
        candidateQueries.push({
          label: `OpenFDA canonical composition: ${allTerms.join(' + ')}`,
          expr: subExpr,
          coversAdjuncts: true,
        });
      }
    }

    // 2. Core active combination excluding probiotic/adjunct salts (e.g., Amoxicillin + Clavulanate without LAB)
    if (coreSalts.length > 0 && adjunctSalts.length > 0) {
      const coreTerms = Array.from(
        new Set(coreSalts.map(mapSaltToSearchTerm).filter((t) => t.length >= 2)),
      );
      if (coreTerms.length > 0) {
        const coreExpr = coreTerms.map((t) => `openfda.substance_name:"${t}"`).join('+AND+');
        if (routeFilter) {
          candidateQueries.push({
            label: `OpenFDA core active composition+route: ${coreTerms.join(' + ')} (${routeFilter})`,
            expr: `${coreExpr}+AND+openfda.route:"${routeFilter}"`,
            coversAdjuncts: false,
          });
        }
        const formHint =
          input.dosageForm === 'TABLET' ? '+AND+dosage_and_administration:"tablet"' : '';
        candidateQueries.push({
          label: `OpenFDA core active composition: ${coreTerms.join(' + ')}`,
          expr: `${coreExpr}${formHint}`,
          coversAdjuncts: false,
        });
        if (formHint) {
          candidateQueries.push({
            label: `OpenFDA core active composition (broad): ${coreTerms.join(' + ')}`,
            expr: coreExpr,
            coversAdjuncts: false,
          });
        }
      }
    }

    // 3. Secondary signal: Brand / generic name lookup (preferred if product-specific match exists,
    // or fallback when salts were not provided)
    if (cleanedBrand.length >= 3) {
      candidateQueries.push({
        label: `OpenFDA brand name: ${cleanedBrand}`,
        expr: `openfda.brand_name:"${cleanedBrand}"`,
        coversAdjuncts: true,
        isBrandQuery: true,
      });
      if (allSalts.length === 0) {
        candidateQueries.push({
          label: `OpenFDA generic name: ${cleanedBrand}`,
          expr: `openfda.generic_name:"${cleanedBrand}"`,
          coversAdjuncts: true,
        });
      }
    }

    const documents: RetrievedRegulatoryDocument[] = [];
    const seenUrls = new Set<string>();
    let matchedCoveredAdjuncts = true;
    let partialCombinationCoverage = false;
    let rejectedIncompatibleCount = 0;

    for (const q of candidateQueries) {
      queriesExecuted.push(q.label);
      const records = await queryOpenFda(this.fetchImpl, q.expr, options?.signal);
      if (records.length === 0) continue;

      const compatibleDocs: RetrievedRegulatoryDocument[] = [];
      for (const rec of records) {
        const mapped = mapOpenFdaRecordToDocument(rec, compatibleDocs.length);
        if (!mapped) continue;
        if (!isDocumentCompatibleWithFormulation(mapped, expectedRoute, expectedDosageForm)) {
          rejectedIncompatibleCount += 1;
          continue;
        }
        mapped.isProductSpecificMatch = isProductSpecificDocument(
          mapped,
          secondaryBrand,
          secondaryMfg,
        );
        compatibleDocs.push(mapped);
      }

      if (compatibleDocs.length > 0) {
        // Prefer product-specific labels and exact dosage-form family matches first
        compatibleDocs.sort((a, b) => {
          const psDiff = Number(Boolean(b.isProductSpecificMatch)) - Number(Boolean(a.isProductSpecificMatch));
          if (psDiff !== 0) return psDiff;
          const exactDiff =
            Number(isDocumentFormulationFamilyExact(b, expectedDosageForm)) -
            Number(isDocumentFormulationFamilyExact(a, expectedDosageForm));
          return exactDiff;
        });

        for (const doc of compatibleDocs) {
          if (!seenUrls.has(doc.url)) {
            seenUrls.add(doc.url);
            doc.id = `reg-${documents.length + 1}`;
            documents.push(doc);
          }
        }
        matchedCoveredAdjuncts = q.coversAdjuncts;
        if (q.coversAdjuncts) {
          coveredSalts.push(...allSalts);
        } else {
          coveredSalts.push(...coreSalts);
        }
        break;
      }
    }

    // 4. Fallback to NIH DailyMed SPL search for the combined active composition if OpenFDA had 0 compatible docs
    if (documents.length === 0) {
      const fallbackTerm =
        coreSalts.length > 0
          ? coreSalts.map(mapSaltToSearchTerm).join(' ')
          : cleanedBrand;
      if (fallbackTerm.length >= 3) {
        queriesExecuted.push(`DailyMed SPL search: ${fallbackTerm}`);
        const dmDocs = await queryDailyMedFallback(this.fetchImpl, fallbackTerm, options?.signal);
        for (const d of dmDocs) {
          if (!isDocumentCompatibleWithFormulation(d, expectedRoute, expectedDosageForm)) {
            rejectedIncompatibleCount += 1;
            continue;
          }
          d.isProductSpecificMatch = isProductSpecificDocument(d, secondaryBrand, secondaryMfg);
          if (!seenUrls.has(d.url)) {
            seenUrls.add(d.url);
            d.id = `reg-${documents.length + 1}`;
            documents.push(d);
          }
        }
        if (documents.length > 0) {
          if (adjunctSalts.length > 0) {
            matchedCoveredAdjuncts = false;
            coveredSalts.push(...coreSalts);
          } else {
            coveredSalts.push(...allSalts);
          }
        }
      }
    }

    // 5. Multi-ingredient combination fallback: when no single FDA/DailyMed label combines
    // all active ingredients (common for Indian FDCs like Cefpodoxime+Ofloxacin or Ambroxol+Terbutaline+Guaifenesin+Menthol),
    // retrieve route-compatible individual active ingredient monographs transparently and flag partialCombinationCoverage=true.
    if (documents.length === 0 && coreSalts.length > 1) {
      for (const salt of coreSalts) {
        if (documents.length >= 4) break;
        const term = mapSaltToSearchTerm(salt);
        if (term.length < 2) {
          uncoveredSalts.push(salt);
          continue;
        }
        const singleExpr = routeFilter
          ? `openfda.substance_name:"${term}"+AND+openfda.route:"${routeFilter}"`
          : `openfda.substance_name:"${term}"`;
        queriesExecuted.push(
          `OpenFDA individual active monograph: ${term}${routeFilter ? ` (${routeFilter})` : ''}`,
        );
        const records = await queryOpenFda(this.fetchImpl, singleExpr, options?.signal);
        let foundForSalt = false;
        for (const rec of records) {
          const mapped = mapOpenFdaRecordToDocument(rec, documents.length);
          if (!mapped) continue;
          if (!isDocumentCompatibleWithFormulation(mapped, expectedRoute, expectedDosageForm)) {
            rejectedIncompatibleCount += 1;
            continue;
          }
          mapped.isProductSpecificMatch = false;
          if (!seenUrls.has(mapped.url)) {
            seenUrls.add(mapped.url);
            mapped.id = `reg-${documents.length + 1}`;
            documents.push(mapped);
            coveredSalts.push(salt);
            foundForSalt = true;
            break;
          }
        }
        if (!foundForSalt) {
          uncoveredSalts.push(salt);
        }
      }

      if (documents.length > 0) {
        partialCombinationCoverage = true;
        if (adjunctSalts.length > 0) {
          uncoveredSalts.push(...adjunctSalts);
        }
        retrievalNotes.push(
          `No single combined FDA/DailyMed monograph exists for this multi-ingredient combination. Retrieved individual route-compatible active ingredient monographs for: ${coveredSalts.join(', ')}.${uncoveredSalts.length > 0 ? ` No authoritative monograph was found for: ${uncoveredSalts.join(', ')}.` : ''} Combination dosage MUST NOT be synthesized from separate monographs — set dosageInformation to null and mark formulationMatchStatus="COMPOSITION_ONLY_MATCH".`,
        );
      }
    }

    if (!partialCombinationCoverage && !matchedCoveredAdjuncts && adjunctSalts.length > 0 && documents.length > 0) {
      uncoveredSalts.push(...adjunctSalts);
      retrievalNotes.push(
        `Retrieved FDA/DailyMed official labeling covers the core active composition (${coreSalts.join(' + ')}) and does not include the adjunct/probiotic component (${adjunctSalts.join(', ')}). Review as COMPOSITION_ONLY_MATCH.`,
      );
    }

    // Check dosage-form family compatibility (e.g. liquid syrup vs solid tablet oral label)
    if (
      documents.length > 0 &&
      expectedDosageForm !== 'UNSPECIFIED' &&
      !documents.some((d) => isDocumentFormulationFamilyExact(d, expectedDosageForm))
    ) {
      partialCombinationCoverage = true;
      retrievalNotes.push(
        `Retrieved oral/route-compatible regulatory monograph(s) do not exactly match the requested dosage form (${expectedDosageForm}). Do NOT apply dosing instructions from an incompatible dosage form; set dosageInformation to null and mark formulationMatchStatus="COMPOSITION_ONLY_MATCH".`,
      );
    }

    if (rejectedIncompatibleCount > 0) {
      retrievalNotes.push(
        `Excluded ${rejectedIncompatibleCount} regulatory label(s) with an incompatible route or formulation (requested route: ${expectedRoute}, dosage form: ${expectedDosageForm}).`,
      );
    }

    const matchScope: ResearchMatchScope =
      !partialCombinationCoverage &&
      matchedCoveredAdjuncts &&
      documents.some((d) => d.isProductSpecificMatch)
        ? 'PRODUCT_SPECIFIC'
        : 'INGREDIENT_LEVEL';

    if (documents.length === 0) {
      retrievalNotes.push(
        `No authoritative FDA or NIH DailyMed prescribing monograph matching route=${expectedRoute} / form=${expectedDosageForm} was found for this canonical medicine identity.`,
      );
    }

    return {
      queriesExecuted,
      documents,
      coveredSalts,
      uncoveredSalts,
      retrievalNotes,
      matchScope,
      partialCombinationCoverage,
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
