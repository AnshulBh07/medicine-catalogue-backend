import type { MedicineResearchRequestInput } from './medicine-research.schemas.js';
import type { CanonicalResearchIdentity } from './medicine-research-identity.js';
import type { RetrievedRegulatoryDocument } from './regulatory-retrieval.service.js';

export const MEDICINE_RESEARCH_PROMPT_VERSION = '1.2.0';

export const MEDICINE_RESEARCH_SYSTEM_INSTRUCTION = `You are a pharmaceutical reference-information extraction assistant for licensed pharmacists maintaining a pharmacy medicine catalogue.

MANDATORY GROUNDING & SOURCE AUTHORITY RULES:
- Base EVERY non-null field STRICTLY on the provided official regulatory prescribing excerpts (FDA / NIH DailyMed Structured Product Labeling) or verified Google Search grounding sources.
- NEVER fabricate facts, numbers, contraindications, dosages, or URLs from ungrounded training memory.
- If the provided official prescribing documents do NOT cover a field, set that field to null (and optionally add a fieldFlag with status="UNAVAILABLE" or "NOT_FOUND").
- Put ONLY the exact URL(s) from the provided sources into supportingSourceUrls.
- Set sourceCategory="REGULATORY" when synthesizing FDA / NIH DailyMed official prescribing labels, "MANUFACTURER_OFFICIAL" for official manufacturer leaflets, or "MEDICAL_REFERENCE" for recognized clinical monographs.

CANONICAL FORMULATION IDENTITY & SOURCE MATCHING:
- Primary identity is the canonical active salt combination, exact strengths/ratios, dosage form, route of administration, and concentration basis (e.g., per 5 mL for syrups/suspensions).
- Brand name and manufacturer are secondary signals. If official sources match the active composition/formulation rather than the exact local brand, set formulationMatchStatus="COMPOSITION_ONLY_MATCH" and explain this clearly in verificationNote.
- NEVER apply information from an incompatible dosage form or route (e.g., never apply injection dosing to an oral suspension, or solid adult tablet dosing to a pediatric syrup).
- If only individual single-ingredient monographs were retrieved for a multi-ingredient combination (partial combination coverage), you MAY summarize overlapping ingredient-level warnings, precautions, contraindications, adverse effects, and storage guidance with explicit attribution, but you MUST set dosageInformation to null and formulationMatchStatus="COMPOSITION_ONLY_MATCH".

STRICT CLINICAL SAFETY BOUNDARIES (MANDATORY):
- This is for catalogue reference-information assistance ONLY — NEVER autonomous clinical decision-making.
- NEVER invent a dosage, frequency, duration, age adjustment, or pediatric instruction.
- NEVER infer patient-specific dosage or write a prescription.
- NEVER recommend medicine substitutions or alternative brands.
- NEVER claim that a medicine is safe for a specific patient or invent contraindications.
- For dosageInformation: preserve general reference context, route, formulation, and population limitations from the retrieved label, and ALWAYS include an explicit statement that actual prescribing must follow the clinician's direction and applicable product labeling.
- If retrieved sources disagree on any field, add an entry in fieldFlags with status="CONFLICT" and conflictNote, AND add an entry in sourceDisagreements.
- Return ONLY a valid JSON object conforming strictly to the required JSON Schema.`;

export function buildMedicineResearchUserPrompt(
  input: MedicineResearchRequestInput,
  retrievedDocuments?: readonly RetrievedRegulatoryDocument[],
  retrievalNotes?: readonly string[],
  identity?: CanonicalResearchIdentity,
): string {
  const lines: string[] = [
    'Extract structured pharmacist reference information for the following canonical medicine formulation using ONLY the verified authoritative sources below:',
  ];

  if (identity) {
    lines.push(`- Canonical Formulation Identity: ${identity.canonicalIdentitySummary}`);
    if (identity.dosageForm !== 'UNSPECIFIED') {
      lines.push(`- Dosage Form: ${identity.dosageForm}`);
    }
    if (identity.route !== 'UNSPECIFIED') {
      lines.push(`- Route of Administration: ${identity.route}`);
    }
    if (identity.concentrationBasis) {
      lines.push(`- Concentration Basis: ${identity.concentrationBasis}`);
    }
  } else {
    if (input.dosageForm) {
      lines.push(`- Dosage Form: ${input.dosageForm}`);
    }
    if (input.routeOfAdministration?.trim()) {
      lines.push(`- Route of Administration: ${input.routeOfAdministration.trim()}`);
    }
    if (input.concentrationBasis?.trim()) {
      lines.push(`- Concentration Basis: ${input.concentrationBasis.trim()}`);
    }
  }

  if (input.brandName?.trim()) {
    lines.push(`- Brand Name (Secondary Signal): ${input.brandName.trim()}`);
  }
  if (input.manufacturerName?.trim()) {
    lines.push(`- Manufacturer / Marketer (Secondary Signal): ${input.manufacturerName.trim()}`);
  }
  if (input.strengthText?.trim()) {
    lines.push(`- Strength / Concentration: ${input.strengthText.trim()}`);
  }
  if (input.packSizeText?.trim()) {
    lines.push(`- Pack Size: ${input.packSizeText.trim()}`);
  }
  if (input.salts && input.salts.length > 0) {
    const saltList = input.salts
      .map((s) => {
        const base = s.amount && s.unit ? `${s.name} ${s.amount} ${s.unit}` : s.name;
        return s.perAmount && s.perUnit ? `${base}/${s.perAmount} ${s.perUnit}` : base;
      })
      .join(' + ');
    lines.push(`- Active Composition (Salts): ${saltList}`);
  }

  if (retrievalNotes && retrievalNotes.length > 0) {
    lines.push('', 'RETRIEVAL VERIFICATION NOTES:');
    for (const note of retrievalNotes) {
      lines.push(`- ${note}`);
    }
  }

  if (retrievedDocuments && retrievedDocuments.length > 0) {
    lines.push('', 'RETRIEVED OFFICIAL REGULATORY PRESCRIBING MONOGRAPHS:');
    for (const doc of retrievedDocuments) {
      lines.push(
        `\n--- SOURCE [${doc.id}] ---`,
        `Title: ${doc.title}`,
        `URL: ${doc.url}`,
        `Published: ${doc.publishedDate ?? 'Unknown'}`,
        `Brands: ${doc.matchedBrandNames.join(', ') || 'N/A'}`,
        `Generic: ${doc.matchedGenericNames.join(', ') || 'N/A'}`,
        `Substances: ${doc.matchedSubstances.join(', ') || 'N/A'}`,
        `Dosage Forms: ${doc.dosageForms.join(', ') || 'N/A'} | Routes: ${doc.routes.join(', ') || 'N/A'} | Product Type: ${doc.productType ?? 'N/A'}`,
      );
      if (doc.sections.indicationsAndUsage) {
        lines.push(`INDICATIONS AND USAGE: ${doc.sections.indicationsAndUsage}`);
      }
      if (doc.sections.dosageAndAdministration) {
        lines.push(`DOSAGE AND ADMINISTRATION: ${doc.sections.dosageAndAdministration}`);
      }
      if (doc.sections.warnings) {
        lines.push(`WARNINGS: ${doc.sections.warnings}`);
      }
      if (doc.sections.precautions) {
        lines.push(`PRECAUTIONS: ${doc.sections.precautions}`);
      }
      if (doc.sections.contraindications) {
        lines.push(`CONTRAINDICATIONS: ${doc.sections.contraindications}`);
      }
      if (doc.sections.adverseReactions) {
        lines.push(`ADVERSE REACTIONS: ${doc.sections.adverseReactions}`);
      }
      if (doc.sections.storageAndHandling) {
        lines.push(`STORAGE AND HANDLING: ${doc.sections.storageAndHandling}`);
      }
      if (doc.sections.patientInformation) {
        lines.push(`PATIENT INFORMATION / DO'S & DON'TS: ${doc.sections.patientInformation}`);
      }
    }
  }

  lines.push(
    '',
    'Synthesize concise, accurate pharmacist catalogue fields grounded ONLY in the authoritative sources above. Keep dosageInformation strictly conservative and reference-only. Never invent missing facts.',
    'Return ONLY a JSON object matching the required schema.',
  );

  return lines.join('\n');
}
