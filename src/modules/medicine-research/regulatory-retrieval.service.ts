import type { GroundingMetadata } from '@google/genai';
import { env } from '../../config/env.js';
import { logger as defaultLogger } from '../../lib/logger.js';
import type { GeminiProviderLogger } from '../../services/ai/gemini.service.js';
import type { MedicineResearchRequestInput } from './medicine-research.schemas.js';
import type {
  CanonicalResearchIdentity,
  CanonicalResearchRoute,
} from './medicine-research-identity.js';
import type { ResearchMatchScope } from './medicine-research-cache.service.js';

export type RetrievalDiagnosticCategory =
  | 'NO_RECORDS'
  | 'HTTP_ERROR'
  | 'RATE_LIMITED'
  | 'TIMEOUT'
  | 'NETWORK_ERROR'
  | 'INVALID_RESPONSE';

export type RetrievalProviderName = 'openfda' | 'dailymed' | 'pubchem';

export interface RetrievalDiagnostic {
  provider: RetrievalProviderName;
  category: RetrievalDiagnosticCategory;
  statusCode?: number;
  queryLabel: string;
  message: string;
}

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
  sourceTier?: 'OFFICIAL_PRODUCT_LABEL' | 'INGREDIENT_REFERENCE';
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
  searchedProviders?: string[];
  diagnostics?: RetrievalDiagnostic[];
  providerErrors?: number;
}

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

const OPENFDA_LABEL_ENDPOINT = 'https://api.fda.gov/drug/label.json';
const DAILYMED_SPLS_ENDPOINT = 'https://dailymed.nlm.nih.gov/dailymed/services/v2/spls.json';
const PUBCHEM_CID_ENDPOINT = 'https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/name';
const PUBCHEM_VIEW_ENDPOINT = 'https://pubchem.ncbi.nlm.nih.gov/rest/pug_view/data/compound';
const RETRIEVAL_TIMEOUT_MS = 4_500;
const OVERALL_RETRIEVAL_BUDGET_MS = 8_000;
const MAX_CONCURRENT_RETRIEVALS = 3;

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
  aceclofenac: 'aceclofenac',
  domperidone: 'domperidone',
  pantoprazole: 'pantoprazole',
  rabeprazole: 'rabeprazole',
  omeprazole: 'omeprazole',
  esomeprazole: 'esomeprazole',
  montelukast: 'montelukast',
  levocetirizine: 'levocetirizine',
  cetirizine: 'cetirizine',
  azithromycin: 'azithromycin',
  diclofenac: 'diclofenac',
  ibuprofen: 'ibuprofen',
  etoricoxib: 'etoricoxib',
  nimesulide: 'nimesulide',
  metformin: 'metformin',
  glimepiride: 'glimepiride',
  atorvastatin: 'atorvastatin',
  rosuvastatin: 'rosuvastatin',
  telmisartan: 'telmisartan',
  amlodipine: 'amlodipine',
  losartan: 'losartan',
  ondansetron: 'ondansetron',
  ciprofloxacin: 'ciprofloxacin',
  levofloxacin: 'levofloxacin',
  ornidazole: 'ornidazole',
  metronidazole: 'metronidazole',
  fluconazole: 'fluconazole',
  itraconazole: 'itraconazole',
  serratiopeptidase: 'serratiopeptidase',
};

/**
 * Recognized pharmacopoeial and salt/ester form suffixes that may be safely stripped
 * strictly when forming external regulatory search queries (NEVER mutates stored composition).
 */
const RECOGNIZED_SALT_FORM_SUFFIXES = [
  'trihydrate',
  'dihydrate',
  'monohydrate',
  'hemihydrate',
  'anhydrous',
  'hydrochloride',
  'dihydrochloride',
  'hcl',
  'hydrobromide',
  'hbr',
  'sodium',
  'potassium',
  'calcium',
  'magnesium',
  'maleate',
  'fumarate',
  'tartrate',
  'citrate',
  'succinate',
  'besylate',
  'besilate',
  'mesylate',
  'mesilate',
  'sulphate',
  'sulfate',
  'phosphate',
  'acetate',
  'propionate',
  'valerate',
  'dipropionate',
  'furoate',
  'proxetil',
  'axetil',
  'pivoxil',
  'medoxomil',
  'diluted',
  'micronized',
  'ip',
  'bp',
  'usp',
  'nf',
];

const SALT_FORM_SUFFIX_REGEX = new RegExp(
  `(?:\\s+(?:${RECOGNIZED_SALT_FORM_SUFFIXES.join('|')}))+$`,
  'i',
);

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

/**
 * Safely strips recognized trailing salt/ester/pharmacopoeial qualifiers
 * (e.g., "Amoxicillin Trihydrate" -> "amoxicillin", "Cefpodoxime Proxetil" -> "cefpodoxime",
 * "Potassium Clavulanate Diluted" -> "potassium clavulanate") only if a meaningful
 * base active name (>= 3 chars) remains. Never mutates stored MedicineForm composition.
 */
export function stripSaltFormSuffixes(rawTerm: string): string {
  const cleaned = sanitizeQueryTerm(rawTerm).toLowerCase();
  if (!cleaned) return '';
  const stripped = cleaned.replace(SALT_FORM_SUFFIX_REGEX, '').trim();
  return stripped.length >= 3 ? stripped : cleaned;
}

export function mapSaltToSearchTerm(saltName: string): string {
  const cleaned = sanitizeQueryTerm(saltName).toLowerCase();
  if (!cleaned) return '';
  if (INN_TO_USAN_SEARCH_TERMS[cleaned]) {
    return INN_TO_USAN_SEARCH_TERMS[cleaned];
  }
  const stripped = stripSaltFormSuffixes(cleaned);
  if (INN_TO_USAN_SEARCH_TERMS[stripped]) {
    return INN_TO_USAN_SEARCH_TERMS[stripped];
  }
  for (const [inn, usan] of Object.entries(INN_TO_USAN_SEARCH_TERMS)) {
    if (cleaned.includes(inn) || stripped.includes(inn)) {
      return usan;
    }
  }
  return stripped;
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
  dosage_forms_and_strengths?: string[];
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

const DOSAGE_FORM_EVIDENCE_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'TABLET', regex: /\btablets?\b/i },
  { label: 'CAPSULE', regex: /\bcapsules?\b/i },
  { label: 'SYRUP', regex: /\bsyrups?\b/i },
  { label: 'ORAL SUSPENSION', regex: /\b(?:oral\s+suspension|for\s+oral\s+suspension|for\s+suspension|suspensions?)\b/i },
  { label: 'ORAL SOLUTION', regex: /\b(?:oral\s+solution|oral\s+liquid|elixir|solutions?)\b/i },
  { label: 'DROPS', regex: /\bdrops?\b/i },
  { label: 'INJECTION', regex: /\b(?:injections?|injectable|infusions?|intravenous|intramuscular)\b/i },
  { label: 'CREAM', regex: /\bcreams?\b/i },
  { label: 'OINTMENT', regex: /\bointments?\b/i },
  { label: 'GEL', regex: /\bgels?\b/i },
  { label: 'LOTION', regex: /\blotions?\b/i },
  { label: 'INHALER', regex: /\b(?:inhaler|inhalation\s+aerosol|inhalation\s+powder|nebulizer)\b/i },
  { label: 'SPRAY', regex: /\bsprays?\b/i },
  { label: 'POWDER', regex: /\b(?:powders?|granules?|sachets?)\b/i },
];

/**
 * Extracts dosage-form evidence from OpenFDA label records without inventing a dosage form.
 * Inspects openfda.dosage_form first, then dosage_forms_and_strengths[], and finally the
 * opening text of dosage_and_administration[] when structured dosage_form metadata is absent.
 */
function extractDosageFormEvidence(record: OpenFdaLabelRecord): string[] {
  const fromOpenFda = stringArray(record.openfda?.dosage_form);
  if (fromOpenFda.length > 0) {
    return fromOpenFda.slice(0, 4);
  }

  const detected = new Set<string>();
  const scanText = (text: string) => {
    for (const pattern of DOSAGE_FORM_EVIDENCE_PATTERNS) {
      if (pattern.regex.test(text)) {
        detected.add(pattern.label);
      }
    }
  };

  const dfsText = stringArray(record.dosage_forms_and_strengths).join(' ').slice(0, 800);
  if (dfsText) {
    scanText(dfsText);
  }

  if (detected.size === 0) {
    const howSupplied = stringArray(record.how_supplied).join(' ').slice(0, 400);
    if (howSupplied) {
      scanText(howSupplied);
    }
  }

  if (detected.size === 0) {
    const dosageLead = stringArray(record.dosage_and_administration).join(' ').slice(0, 350);
    if (dosageLead) {
      scanText(dosageLead);
    }
  }

  return Array.from(detected).slice(0, 4);
}

export function mapOpenFdaRecordToDocument(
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
  const dosageForms = extractDosageFormEvidence(record);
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
    dosageForms: dosageForms.slice(0, 4),
    routes: routes.slice(0, 3),
    productType: productTypes[0] ?? null,
    sourceTier: 'OFFICIAL_PRODUCT_LABEL',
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

type FetchJsonOutcome =
  | { ok: true; data: unknown }
  | {
      ok: false;
      category: RetrievalDiagnosticCategory;
      statusCode?: number;
      message: string;
    };

async function fetchJsonWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  provider: RetrievalProviderName,
  signal?: AbortSignal,
): Promise<FetchJsonOutcome> {
  if (signal?.aborted) {
    return {
      ok: false,
      category: 'TIMEOUT',
      message: `${provider} retrieval aborted by overall budget`,
    };
  }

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
      // OpenFDA & PubChem return HTTP 404 when no matching records exist
      if (response.status === 404 && (provider === 'openfda' || provider === 'pubchem')) {
        return {
          ok: false,
          category: 'NO_RECORDS',
          statusCode: 404,
          message: `No matching records in ${provider}`,
        };
      }
      if (response.status === 429) {
        return {
          ok: false,
          category: 'RATE_LIMITED',
          statusCode: 429,
          message: `${provider} rate limit exceeded (HTTP 429)`,
        };
      }
      return {
        ok: false,
        category: 'HTTP_ERROR',
        statusCode: response.status,
        message: `${provider} returned HTTP ${response.status}`,
      };
    }
    try {
      const data = await response.json();
      return { ok: true, data };
    } catch {
      return {
        ok: false,
        category: 'INVALID_RESPONSE',
        statusCode: response.status,
        message: `${provider} returned malformed JSON`,
      };
    }
  } catch (err: unknown) {
    const isAbort =
      (err instanceof Error && err.name === 'AbortError') ||
      controller.signal.aborted ||
      Boolean(signal?.aborted);
    if (isAbort) {
      return {
        ok: false,
        category: 'TIMEOUT',
        message: `${provider} request timed out`,
      };
    }
    return {
      ok: false,
      category: 'NETWORK_ERROR',
      message: err instanceof Error ? err.message : `${provider} network failure`,
    };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onParentAbort);
  }
}

export function buildOpenFdaSearchUrl(
  searchExpression: string,
  limit = 3,
  apiKey?: string,
): string {
  const params = [`search=${encodeURIComponent(searchExpression)}`, `limit=${limit}`];
  if (apiKey && apiKey.trim()) {
    params.push(`api_key=${encodeURIComponent(apiKey.trim())}`);
  }
  return `${OPENFDA_LABEL_ENDPOINT}?${params.join('&')}`;
}

interface DiagnosticRecorder {
  record: (diag: RetrievalDiagnostic) => void;
}

async function queryOpenFda(
  fetchImpl: FetchLike,
  searchExpression: string,
  queryLabel: string,
  recorder: DiagnosticRecorder,
  apiKey?: string,
  signal?: AbortSignal,
): Promise<OpenFdaLabelRecord[]> {
  const url = buildOpenFdaSearchUrl(searchExpression, 3, apiKey);
  const outcome = await fetchJsonWithTimeout(fetchImpl, url, 'openfda', signal);
  if (!outcome.ok) {
    recorder.record({
      provider: 'openfda',
      category: outcome.category,
      statusCode: outcome.statusCode,
      queryLabel,
      message: outcome.message,
    });
    return [];
  }
  const data = outcome.data as { results?: OpenFdaLabelRecord[] } | null;
  if (!Array.isArray(data?.results) || data.results.length === 0) {
    recorder.record({
      provider: 'openfda',
      category: 'NO_RECORDS',
      queryLabel,
      message: 'No matching records in openfda',
    });
    return [];
  }
  return data.results;
}

async function queryDailyMedFallback(
  fetchImpl: FetchLike,
  drugName: string,
  queryLabel: string,
  recorder: DiagnosticRecorder,
  apiKey?: string,
  signal?: AbortSignal,
): Promise<RetrievedRegulatoryDocument[]> {
  const url = `${DAILYMED_SPLS_ENDPOINT}?drug_name=${encodeURIComponent(drugName)}&pagesize=2`;
  const outcome = await fetchJsonWithTimeout(fetchImpl, url, 'dailymed', signal);
  if (!outcome.ok) {
    recorder.record({
      provider: 'dailymed',
      category: outcome.category,
      statusCode: outcome.statusCode,
      queryLabel,
      message: outcome.message,
    });
    return [];
  }
  const data = outcome.data as {
    data?: Array<{ setid?: string; title?: string; published_date?: string }>;
  } | null;
  if (!Array.isArray(data?.data) || data.data.length === 0) {
    recorder.record({
      provider: 'dailymed',
      category: 'NO_RECORDS',
      queryLabel,
      message: 'No matching SPL records in dailymed',
    });
    return [];
  }

  // Look up matched setids in OpenFDA concurrently (at most 2) to retrieve full prescribing sections
  const validItems = data.data.filter((item): item is { setid: string; title?: string } =>
    Boolean(item.setid),
  );
  const resolvedLists = await Promise.all(
    validItems.map(async (item) => {
      const records = await queryOpenFda(
        fetchImpl,
        `set_id:"${sanitizeQueryTerm(item.setid)}"`,
        `OpenFDA DailyMed set_id lookup`,
        recorder,
        apiKey,
        signal,
      );
      return records
        .map((rec, idx) => mapOpenFdaRecordToDocument(rec, idx, item.title))
        .filter((d): d is RetrievedRegulatoryDocument => d !== null);
    }),
  );

  return resolvedLists.flat();
}

/**
 * Free public NIH PubChem PUG-View ingredient reference fallback for non-US active molecules
 * (e.g., Ambroxol, Aceclofenac, Domperidone, Etoricoxib, Nimesulide) when FDA OpenFDA & DailyMed
 * have 0 monographs. Clearly marked as INGREDIENT_REFERENCE so dosage is never fabricated.
 */
function extractPubChemStrings(node: unknown, out: string[], maxItems = 6): void {
  if (!node || out.length >= maxItems) return;
  if (typeof node === 'object') {
    const rec = node as Record<string, unknown>;
    if (Array.isArray(rec.StringWithMarkup)) {
      for (const item of rec.StringWithMarkup) {
        if (out.length >= maxItems) break;
        if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).String === 'string') {
          const text = ((item as Record<string, unknown>).String as string).trim();
          if (text.length >= 20) {
            out.push(text);
          }
        }
      }
    }
    if (Array.isArray(rec.Section)) {
      for (const child of rec.Section) {
        extractPubChemStrings(child, out, maxItems);
      }
    }
    if (Array.isArray(rec.Information)) {
      for (const info of rec.Information) {
        if (info && typeof info === 'object') {
          extractPubChemStrings((info as Record<string, unknown>).Value, out, maxItems);
        }
      }
    }
    if (rec.Record && typeof rec.Record === 'object') {
      extractPubChemStrings(rec.Record, out, maxItems);
    }
  }
}

async function queryPubChemIngredientReference(
  fetchImpl: FetchLike,
  saltTerm: string,
  recorder: DiagnosticRecorder,
  signal?: AbortSignal,
): Promise<RetrievedRegulatoryDocument | null> {
  const queryLabel = `NIH PubChem ingredient reference: ${saltTerm}`;
  const cidUrl = `${PUBCHEM_CID_ENDPOINT}/${encodeURIComponent(saltTerm)}/cids/JSON`;
  const cidOutcome = await fetchJsonWithTimeout(fetchImpl, cidUrl, 'pubchem', signal);
  if (!cidOutcome.ok) {
    recorder.record({
      provider: 'pubchem',
      category: cidOutcome.category,
      statusCode: cidOutcome.statusCode,
      queryLabel,
      message: cidOutcome.message,
    });
    return null;
  }

  const cidData = cidOutcome.data as { IdentifierList?: { CID?: number[] } } | null;
  const cid = cidData?.IdentifierList?.CID?.[0];
  if (typeof cid !== 'number' || !Number.isFinite(cid)) {
    recorder.record({
      provider: 'pubchem',
      category: 'NO_RECORDS',
      queryLabel,
      message: 'No PubChem CID found',
    });
    return null;
  }

  const viewUrl = `${PUBCHEM_VIEW_ENDPOINT}/${cid}/JSON/?heading=Pharmacology+and+Biochemistry`;
  const viewOutcome = await fetchJsonWithTimeout(fetchImpl, viewUrl, 'pubchem', signal);
  if (!viewOutcome.ok) {
    recorder.record({
      provider: 'pubchem',
      category: viewOutcome.category,
      statusCode: viewOutcome.statusCode,
      queryLabel,
      message: viewOutcome.message,
    });
    return null;
  }

  const snippets: string[] = [];
  extractPubChemStrings(viewOutcome.data, snippets, 5);
  if (snippets.length === 0) {
    return null;
  }

  const combinedSummary = truncateExcerpt(snippets, 1400);
  if (!combinedSummary) return null;

  return {
    id: `pubchem-${cid}`,
    title: `NIH PubChem Ingredient Pharmacology Reference: ${saltTerm} (CID ${cid})`,
    url: `https://pubchem.ncbi.nlm.nih.gov/compound/${cid}`,
    publisher: 'pubchem.ncbi.nlm.nih.gov',
    publishedDate: null,
    matchedBrandNames: [],
    matchedGenericNames: [saltTerm],
    matchedSubstances: [saltTerm],
    dosageForms: [],
    routes: [],
    productType: 'INGREDIENT_REFERENCE',
    sourceTier: 'INGREDIENT_REFERENCE',
    isProductSpecificMatch: false,
    sections: {
      indicationsAndUsage: combinedSummary,
      dosageAndAdministration: null,
      warnings: null,
      precautions: null,
      contraindications: null,
      adverseReactions: null,
      storageAndHandling: null,
      patientInformation: null,
    },
  };
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx]!, idx);
    }
  });
  await Promise.all(runners);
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
  if (doc.sourceTier === 'INGREDIENT_REFERENCE') {
    return false;
  }
  const dosageLead = doc.sections.dosageAndAdministration?.slice(0, 300) ?? '';
  const formsText = [...doc.dosageForms, doc.title, dosageLead].join(' ').toUpperCase();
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
  private readonly log: GeminiProviderLogger;
  private readonly openFdaApiKey?: string;
  private readonly overallBudgetMs: number;

  constructor(
    fetchImpl: FetchLike = fetch,
    options?: {
      logger?: GeminiProviderLogger;
      openFdaApiKey?: string;
      overallBudgetMs?: number;
    },
  ) {
    this.fetchImpl = fetchImpl;
    this.log = options?.logger ?? defaultLogger;
    this.openFdaApiKey = options?.openFdaApiKey ?? env.OPENFDA_API_KEY;
    this.overallBudgetMs = options?.overallBudgetMs ?? OVERALL_RETRIEVAL_BUDGET_MS;
  }

  public async retrieveAuthoritativeMonographs(
    input: MedicineResearchRequestInput,
    options?: { signal?: AbortSignal; identity?: CanonicalResearchIdentity },
  ): Promise<RegulatoryRetrievalResult> {
    const queriesExecuted: string[] = [];
    const retrievalNotes: string[] = [];
    const uncoveredSalts: string[] = [];
    const coveredSalts: string[] = [];
    const diagnostics: RetrievalDiagnostic[] = [];
    const loggedErrorKeys = new Set<string>();
    const searchedProvidersSet = new Set<string>(['FDA OpenFDA', 'NIH DailyMed']);

    const recorder: DiagnosticRecorder = {
      record: (diag) => {
        diagnostics.push(diag);
        if (diag.category !== 'NO_RECORDS') {
          const dedupKey = `${diag.provider}|${diag.category}|${diag.statusCode ?? ''}`;
          if (!loggedErrorKeys.has(dedupKey)) {
            loggedErrorKeys.add(dedupKey);
            this.log.warn(
              {
                event: 'medicine_research.retrieval.provider_diagnostic',
                provider: diag.provider,
                category: diag.category,
                statusCode: diag.statusCode ?? null,
                queryLabel: diag.queryLabel,
                message: diag.message,
              },
              'External drug reference retrieval diagnostic',
            );
          }
        }
      },
    };

    const budgetController = new AbortController();
    const budgetTimer = setTimeout(() => budgetController.abort(), this.overallBudgetMs);
    const onParentAbort = () => budgetController.abort();
    options?.signal?.addEventListener('abort', onParentAbort, { once: true });

    try {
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
      // IMPORTANT: Use space-delimited ' AND ' before encodeURIComponent() so OpenFDA receives valid Lucene syntax!
      if (allSalts.length > 0) {
        const allTerms = Array.from(
          new Set(allSalts.map(mapSaltToSearchTerm).filter((t) => t.length >= 2)),
        );
        if (allTerms.length > 0) {
          const subExpr = allTerms.map((t) => `openfda.substance_name:"${t}"`).join(' AND ');
          if (routeFilter) {
            candidateQueries.push({
              label: `OpenFDA canonical composition+route: ${allTerms.join(' + ')} (${routeFilter})`,
              expr: `${subExpr} AND openfda.route:"${routeFilter}"`,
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
          const coreExpr = coreTerms.map((t) => `openfda.substance_name:"${t}"`).join(' AND ');
          if (routeFilter) {
            candidateQueries.push({
              label: `OpenFDA core active composition+route: ${coreTerms.join(' + ')} (${routeFilter})`,
              expr: `${coreExpr} AND openfda.route:"${routeFilter}"`,
              coversAdjuncts: false,
            });
          }
          const formHint =
            input.dosageForm === 'TABLET' ? ' AND dosage_and_administration:"tablet"' : '';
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

      // 3. Secondary signal: Brand / generic name lookup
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

      // Run OpenFDA candidate queries + DailyMed combined fallback with bounded concurrency (max 3)
      // while preserving deterministic source priority (OpenFDA candidate order > DailyMed combined).
      const dailyMedTerm =
        coreSalts.length > 0
          ? coreSalts.map(mapSaltToSearchTerm).join(' ')
          : cleanedBrand;

      type CombinedTask =
        | { kind: 'openfda'; query: (typeof candidateQueries)[number] }
        | { kind: 'dailymed'; term: string; label: string };

      const combinedTasks: CombinedTask[] = candidateQueries.map((query) => ({
        kind: 'openfda' as const,
        query,
      }));
      if (dailyMedTerm.length >= 3) {
        combinedTasks.push({
          kind: 'dailymed',
          term: dailyMedTerm,
          label: `DailyMed SPL search: ${dailyMedTerm}`,
        });
      }

      const taskResults = await runWithConcurrency(
        combinedTasks,
        MAX_CONCURRENT_RETRIEVALS,
        async (task) => {
          if (task.kind === 'openfda') {
            queriesExecuted.push(task.query.label);
            const records = await queryOpenFda(
              this.fetchImpl,
              task.query.expr,
              task.query.label,
              recorder,
              this.openFdaApiKey,
              budgetController.signal,
            );
            return { task, records, dailyMedDocs: [] as RetrievedRegulatoryDocument[] };
          }
          queriesExecuted.push(task.label);
          const dailyMedDocs = await queryDailyMedFallback(
            this.fetchImpl,
            task.term,
            task.label,
            recorder,
            this.openFdaApiKey,
            budgetController.signal,
          );
          return { task, records: [] as OpenFdaLabelRecord[], dailyMedDocs };
        },
      );

      // Select highest-priority task that yielded compatible documents (preserving deterministic ranking)
      for (const res of taskResults) {
        if (documents.length > 0) break;

        if (res.task.kind === 'openfda') {
          if (res.records.length === 0) continue;
          const compatibleDocs: RetrievedRegulatoryDocument[] = [];
          for (const rec of res.records) {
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
            compatibleDocs.sort((a, b) => {
              const psDiff =
                Number(Boolean(b.isProductSpecificMatch)) - Number(Boolean(a.isProductSpecificMatch));
              if (psDiff !== 0) return psDiff;
              return (
                Number(isDocumentFormulationFamilyExact(b, expectedDosageForm)) -
                Number(isDocumentFormulationFamilyExact(a, expectedDosageForm))
              );
            });

            // Keep at most the top 2 ranked compatible labels for a single-combination query
            // to avoid stuffing 3 redundant generic SPLs (~31 KB / 8,500+ tokens) into Gemini.
            for (const doc of compatibleDocs) {
              if (documents.length >= 2) break;
              if (!seenUrls.has(doc.url)) {
                seenUrls.add(doc.url);
                doc.id = `reg-${documents.length + 1}`;
                documents.push(doc);
              }
            }
            matchedCoveredAdjuncts = res.task.query.coversAdjuncts;
            if (res.task.query.coversAdjuncts) {
              coveredSalts.push(...allSalts);
            } else {
              coveredSalts.push(...coreSalts);
            }
          }
        } else {
          for (const d of res.dailyMedDocs) {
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

      // 5. Multi-ingredient combination fallback: retrieve route-compatible individual active ingredient
      // monographs in parallel (bounded concurrency) when no single FDA/DailyMed label combines all salts.
      if (documents.length === 0 && coreSalts.length > 1 && !budgetController.signal.aborted) {
        const individualResults = await runWithConcurrency(
          coreSalts.slice(0, 6),
          MAX_CONCURRENT_RETRIEVALS,
          async (salt) => {
            const term = mapSaltToSearchTerm(salt);
            if (term.length < 2) {
              return { salt, doc: null as RetrievedRegulatoryDocument | null };
            }
            const singleExpr = routeFilter
              ? `openfda.substance_name:"${term}" AND openfda.route:"${routeFilter}"`
              : `openfda.substance_name:"${term}"`;
            const label = `OpenFDA individual active monograph: ${term}${routeFilter ? ` (${routeFilter})` : ''}`;
            queriesExecuted.push(label);
            const records = await queryOpenFda(
              this.fetchImpl,
              singleExpr,
              label,
              recorder,
              this.openFdaApiKey,
              budgetController.signal,
            );
            for (const rec of records) {
              const mapped = mapOpenFdaRecordToDocument(rec, 0);
              if (!mapped) continue;
              if (!isDocumentCompatibleWithFormulation(mapped, expectedRoute, expectedDosageForm)) {
                rejectedIncompatibleCount += 1;
                continue;
              }
              mapped.isProductSpecificMatch = false;
              return { salt, doc: mapped };
            }
            return { salt, doc: null as RetrievedRegulatoryDocument | null };
          },
        );

        for (const item of individualResults) {
          if (item.doc && documents.length < 4 && !seenUrls.has(item.doc.url)) {
            seenUrls.add(item.doc.url);
            item.doc.id = `reg-${documents.length + 1}`;
            documents.push(item.doc);
            coveredSalts.push(item.salt);
          } else if (!item.doc) {
            uncoveredSalts.push(item.salt);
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

      // 6. Free public NIH PubChem ingredient pharmacology reference fallback for non-US active molecules
      // (e.g., Ambroxol, Aceclofenac, Domperidone, Nimesulide, Etoricoxib) when FDA/DailyMed had 0 docs.
      if (documents.length === 0 && coreSalts.length > 0 && !budgetController.signal.aborted) {
        searchedProvidersSet.add('NIH PubChem');
        const pubchemResults = await runWithConcurrency(
          coreSalts.slice(0, 4),
          MAX_CONCURRENT_RETRIEVALS,
          async (salt) => {
            const term = mapSaltToSearchTerm(salt);
            if (term.length < 2) return { salt, doc: null as RetrievedRegulatoryDocument | null };
            queriesExecuted.push(`NIH PubChem ingredient reference: ${term}`);
            const doc = await queryPubChemIngredientReference(
              this.fetchImpl,
              term,
              recorder,
              budgetController.signal,
            );
            return { salt, doc };
          },
        );

        const pubchemUncovered: string[] = [];
        for (const item of pubchemResults) {
          if (item.doc && documents.length < 4 && !seenUrls.has(item.doc.url)) {
            seenUrls.add(item.doc.url);
            item.doc.id = `ref-${documents.length + 1}`;
            documents.push(item.doc);
            coveredSalts.push(item.salt);
          } else if (!item.doc) {
            pubchemUncovered.push(item.salt);
          }
        }

        if (documents.length > 0) {
          partialCombinationCoverage = true;
          uncoveredSalts.length = 0;
          uncoveredSalts.push(...pubchemUncovered, ...adjunctSalts);
          retrievalNotes.push(
            `No US FDA/DailyMed prescribing monograph was found for this formulation. Retrieved free NIH PubChem ingredient-level pharmacology reference(s) for: ${coveredSalts.join(', ')}. Treat strictly as INGREDIENT_LEVEL reference only — do NOT synthesize product-specific dosage (set dosageInformation to null and mark formulationMatchStatus="COMPOSITION_ONLY_MATCH").`,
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

      const providerErrors = diagnostics.filter((d) => d.category !== 'NO_RECORDS').length;
      const searchedProviders = Array.from(searchedProvidersSet);

      if (documents.length === 0) {
        if (providerErrors > 0) {
          retrievalNotes.push(
            `External public drug reference lookup (${searchedProviders.join(', ')}) encountered ${providerErrors} provider/network error(s) before returning matching monographs.`,
          );
        } else {
          retrievalNotes.push(
            `No authoritative monograph matching route=${expectedRoute} / form=${expectedDosageForm} was found across ${searchedProviders.join(', ')} for this canonical medicine identity.`,
          );
        }
      }

      return {
        queriesExecuted,
        documents,
        coveredSalts,
        uncoveredSalts,
        retrievalNotes,
        matchScope,
        partialCombinationCoverage,
        searchedProviders,
        diagnostics,
        providerErrors,
      };
    } finally {
      clearTimeout(budgetTimer);
      options?.signal?.removeEventListener('abort', onParentAbort);
    }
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
