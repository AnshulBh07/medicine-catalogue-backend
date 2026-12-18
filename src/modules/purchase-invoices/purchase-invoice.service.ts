import crypto from 'node:crypto';
import type { ContentListUnion, Part } from '@google/genai';
import { Prisma } from '@prisma/client/index';
import { parseSchemeQuantities } from '../../common/commercial.utils.js';
import { AppError } from '../../common/errors/app-error.js';
import { logger as defaultLogger } from '../../lib/logger.js';
import { prisma } from '../../lib/prisma.js';
import { GeminiProviderError } from '../../services/ai/gemini.errors.js';
import {
  geminiProviderService,
  type GeminiGenerateContentInput,
  type GeminiGenerateContentResult,
  type GeminiProviderLogger,
} from '../../services/ai/gemini.service.js';
import { SingleFlightCoordinator } from '../../services/ai/single-flight.js';
import { preprocessAssistedOcrImages } from '../ocr/ocr-image-preprocess.service.js';
import {
  buildInvoiceFingerprint,
  matchInvoiceAgainstCatalogue,
  type InvoiceCatalogueMatchResult,
  type InvoiceMatcherStore,
} from './purchase-invoice-matcher.service.js';
import {
  buildPurchaseInvoiceUserPrompt,
  PURCHASE_INVOICE_PROMPT_VERSION,
  PURCHASE_INVOICE_SYSTEM_INSTRUCTION,
} from './purchase-invoice-prompt.js';
import {
  validateInvoiceDeterministically,
  type ValidatedInvoiceDocumentClassification,
  type ValidatedInvoiceExtraction,
} from './purchase-invoice-validation.js';
import {
  compactGeminiInvoiceResponseSchema,
  expandCompactInvoiceToRaw,
  GEMINI_INVOICE_EXTRACTION_JSON_SCHEMA,
  geminiRawInvoiceResponseSchema,
  type ConfirmPurchaseInvoiceInput,
  type ExtractPurchaseInvoiceRequestInput,
  type GeminiRawInvoiceResponse,
} from './purchase-invoice.schemas.js';

export const PURCHASE_INVOICE_TEMPERATURE = 0;
export const PURCHASE_INVOICE_MAX_OUTPUT_TOKENS = 4096;
export const PURCHASE_INVOICE_PRIVACY_NOTICE =
  'Invoice images were processed in memory only and were not stored or uploaded to R2. No database changes occur until you explicitly confirm the reviewed purchase.';

export interface PurchaseInvoiceAiProvider {
  isEnabled: () => boolean;
  isConfigured: () => boolean;
  getModel: () => string;
  generateContent: (
    input: GeminiGenerateContentInput,
  ) => Promise<GeminiGenerateContentResult>;
}

export const PURCHASE_INVOICE_PREPROCESS_MAX_DIMENSION = 1600;
export const PURCHASE_INVOICE_PREPROCESS_JPEG_QUALITY = 88;

export interface PurchaseInvoiceExtractionResponse {
  extractionMethod: 'AI_ASSISTED';
  provider: 'gemini';
  model: string;
  promptVersion: string;
  pagesProcessed: number;
  durationMs: number;
  attempts: number;
  documentClassification: ValidatedInvoiceDocumentClassification;
  extraction: ValidatedInvoiceExtraction;
  catalogueMatch: InvoiceCatalogueMatchResult;
  privacyNotice: string;
}

export interface ConfirmedInvoiceLineOutcome {
  medicineId: string;
  medicineName: string;
  batchId: string | null;
  batchNumber: string;
  action: 'CREATED' | 'UPDATED' | 'SKIPPED';
}

export interface ConfirmPurchaseInvoiceResponse {
  confirmed: true;
  invoiceNumber: string;
  invoiceDate: string;
  distributorId: string | null;
  distributorName: string;
  invoiceFingerprint: string | null;
  summary: {
    createdCount: number;
    updatedCount: number;
    skippedCount: number;
  };
  results: ConfirmedInvoiceLineOutcome[];
}

export interface PurchaseInvoiceServiceDependencies {
  provider?: PurchaseInvoiceAiProvider;
  logger?: GeminiProviderLogger;
  matcherStore?: InvoiceMatcherStore;
  signal?: AbortSignal;
}

// Bounded in-process idempotency cache for concurrent/repeat confirmation taps (TTL 10 minutes)
const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
const recentConfirmations = new Map<
  string,
  { expiresAt: number; response: ConfirmPurchaseInvoiceResponse }
>();

function pruneIdempotencyCache(): void {
  const now = Date.now();
  for (const [key, entry] of recentConfirmations.entries()) {
    if (entry.expiresAt <= now) {
      recentConfirmations.delete(key);
    }
  }
}

export function clearPurchaseInvoiceIdempotencyCache(): void {
  recentConfirmations.clear();
}

function mapProviderErrorToAppError(error: GeminiProviderError): AppError {
  return new AppError(error.statusCode, error.code, error.message, error.toAppErrorDetails());
}

function buildInvoiceExtractionSingleFlightKey(params: {
  model: string;
  promptVersion: string;
  preprocessedImages: ReadonlyArray<{ base64Data: string; label?: string }>;
}): string {
  const hash = crypto.createHash('sha256');
  hash.update(`inv-v1|${params.promptVersion}|${params.model}|`);
  for (const img of params.preprocessedImages) {
    hash.update(`img:${img.label ?? ''}:`);
    hash.update(img.base64Data);
    hash.update('|');
  }
  return hash.digest('hex').slice(0, 32);
}

function buildSchemeJson(
  schemeText: string | null | undefined,
  quantity?: number | null,
  freeQuantity?: number | null,
): Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput {
  const trimmed = schemeText?.trim();
  if (trimmed) {
    const parsed = parseSchemeQuantities(trimmed);
    if (parsed) {
      return {
        description: trimmed,
        buy: parsed.buy,
        free: parsed.free,
      };
    }
    return { description: trimmed };
  }
  if (
    typeof quantity === 'number' &&
    quantity > 0 &&
    typeof freeQuantity === 'number' &&
    freeQuantity > 0
  ) {
    return {
      description: `${quantity}+${freeQuantity}`,
      buy: quantity,
      free: freeQuantity,
    };
  }
  return Prisma.DbNull;
}

function buildInvoiceAuditNote(params: {
  fingerprint: string | null;
  invoiceNumber: string;
  invoiceDate: string;
  distributorName: string;
  distributorGstin?: string | null;
  quantity?: number | null;
  freeQuantity?: number | null;
  hsnCode?: string | null;
  netLineAmount?: number | null;
  userNotes?: string | null;
  existingNotes?: string | null;
}): string {
  const parts: string[] = [
    `Invoice: ${params.invoiceNumber}`,
    `Date: ${params.invoiceDate}`,
    `Distributor: ${params.distributorName}`,
  ];
  if (params.distributorGstin) parts.push(`GSTIN: ${params.distributorGstin}`);
  if (params.quantity != null) {
    const qtyStr =
      params.freeQuantity && params.freeQuantity > 0
        ? `${params.quantity}+${params.freeQuantity}`
        : String(params.quantity);
    parts.push(`Qty: ${qtyStr}`);
  }
  if (params.hsnCode) parts.push(`HSN: ${params.hsnCode}`);
  if (params.netLineAmount != null) parts.push(`Net: ₹${params.netLineAmount.toFixed(2)}`);

  const marker = params.fingerprint ? `[InvoiceKey:${params.fingerprint}] ` : '';
  const invoiceLine = `${marker}[${parts.join(' | ')}]`;

  const sections: string[] = [];
  if (params.existingNotes?.trim()) {
    sections.push(params.existingNotes.trim());
  }
  sections.push(invoiceLine);
  if (params.userNotes?.trim()) {
    sections.push(params.userNotes.trim());
  }
  return sections.join('\n');
}

export class PurchaseInvoiceService {
  private readonly provider: PurchaseInvoiceAiProvider;
  private readonly log: GeminiProviderLogger;
  private readonly matcherStore?: InvoiceMatcherStore;
  private readonly singleFlight = new SingleFlightCoordinator<{
    model: string;
    attempts: number;
    validated: ValidatedInvoiceExtraction;
  }>();

  constructor(dependencies?: PurchaseInvoiceServiceDependencies) {
    this.provider = dependencies?.provider ?? geminiProviderService;
    this.log = dependencies?.logger ?? defaultLogger;
    this.matcherStore = dependencies?.matcherStore;
  }

  public async extractPurchaseInvoice(
    input: ExtractPurchaseInvoiceRequestInput,
    options?: { signal?: AbortSignal },
  ): Promise<PurchaseInvoiceExtractionResponse> {
    if (input.consentGranted !== true) {
      throw new AppError(
        400,
        'AI_CONSENT_REQUIRED',
        'Explicit user consent is required before sending purchase invoice images to Gemini AI.',
      );
    }

    if (!this.provider.isEnabled()) {
      throw new AppError(
        503,
        'AI_DISABLED',
        'Gemini AI extraction is currently disabled in server configuration.',
        { category: 'INVALID_REQUEST', retryable: false, alreadyRetried: false, configError: true },
      );
    }

    if (!this.provider.isConfigured()) {
      throw new AppError(
        503,
        'AI_NOT_CONFIGURED',
        'Gemini AI provider is not configured on the server.',
        {
          category: 'AUTHENTICATION_ERROR',
          retryable: false,
          alreadyRetried: false,
          configError: true,
        },
      );
    }

    const startedAt = Date.now();

    // 1. Preprocess strictly in memory at invoice-optimized resolution (zero disk, zero R2, zero DB writes)
    const preprocessedImages = await preprocessAssistedOcrImages(input.images, {
      maxDimension: PURCHASE_INVOICE_PREPROCESS_MAX_DIMENSION,
      jpegQuality: PURCHASE_INVOICE_PREPROCESS_JPEG_QUALITY,
    });

    const singleFlightKey = buildInvoiceExtractionSingleFlightKey({
      model: this.provider.getModel(),
      promptVersion: PURCHASE_INVOICE_PROMPT_VERSION,
      preprocessedImages,
    });

    // 2. Coalesce identical concurrent invoice extractions while isolating per-caller aborts
    const extractionOutcome = await this.singleFlight.run(
      singleFlightKey,
      async (sharedSignal) => {
        const userPrompt = buildPurchaseInvoiceUserPrompt({
          images: preprocessedImages.map((img) => ({
            index: img.index,
            label: img.label,
          })),
        });

        const parts: Part[] = [{ text: userPrompt }];
        for (const img of preprocessedImages) {
          parts.push({
            inlineData: {
              mimeType: img.mimeType,
              data: img.base64Data,
            },
          });
        }

        const contents: ContentListUnion = [{ role: 'user', parts }];

        this.log.info(
          {
            event: 'purchase_invoice.ai_extraction.started',
            model: this.provider.getModel(),
            promptVersion: PURCHASE_INVOICE_PROMPT_VERSION,
            pagesProcessed: preprocessedImages.length,
            totalProcessedImageBytes: preprocessedImages.reduce(
              (sum, img) => sum + img.processedBytes,
              0,
            ),
          },
          'Starting Gemini purchase invoice extraction',
        );

        // 3. Call Gemini with strict structured output (transient backoff/fallback handled safely by provider)
        let providerResult: GeminiGenerateContentResult;
        try {
          providerResult = await this.provider.generateContent({
            feature: 'PURCHASE_INVOICE',
            contents,
            systemInstruction: PURCHASE_INVOICE_SYSTEM_INSTRUCTION,
            responseMimeType: 'application/json',
            responseJsonSchema: GEMINI_INVOICE_EXTRACTION_JSON_SCHEMA,
            temperature: PURCHASE_INVOICE_TEMPERATURE,
            maxOutputTokens: PURCHASE_INVOICE_MAX_OUTPUT_TOKENS,
            signal: sharedSignal,
          });
        } catch (error: unknown) {
          if (error instanceof GeminiProviderError) {
            this.log.warn(
              {
                event: 'purchase_invoice.ai_extraction.provider_failed',
                code: error.code,
                category: error.category,
                statusCode: error.statusCode,
                providerStatus: error.providerStatus,
                attempts: error.attempts,
                fallbackUsed: error.fallbackUsed,
                durationMs: Date.now() - startedAt,
              },
              'Purchase invoice extraction failed at Gemini provider',
            );
            throw mapProviderErrorToAppError(error);
          }
          if (error instanceof AppError) {
            throw error;
          }
          throw new AppError(
            502,
            'AI_PROVIDER_ERROR',
            'Purchase invoice AI extraction failed. Please enter purchase details manually.',
            { category: 'UNKNOWN_ERROR', retryable: true, alreadyRetried: false },
          );
        }

        // 4. Strict JSON parse
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(providerResult.text);
        } catch {
          throw new AppError(
            502,
            'AI_INVALID_RESPONSE',
            'AI invoice extraction returned malformed JSON. Please try again or enter purchase details manually.',
            { category: 'RESPONSE_VALIDATION_ERROR', retryable: true, alreadyRetried: false },
          );
        }

        if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
          throw new AppError(
            502,
            'AI_INVALID_RESPONSE',
            'AI invoice extraction returned an invalid JSON structure. Please try again or enter purchase details manually.',
            { category: 'RESPONSE_VALIDATION_ERROR', retryable: true, alreadyRetried: false },
          );
        }

        // 5. Strict Zod schema validation (accepts compact Gemini wire format OR expanded format)
        let rawInvoiceData: GeminiRawInvoiceResponse;
        const compactResult = compactGeminiInvoiceResponseSchema.safeParse(parsedJson);
        if (compactResult.success) {
          rawInvoiceData = expandCompactInvoiceToRaw(compactResult.data);
        } else {
          const expandedResult = geminiRawInvoiceResponseSchema.safeParse(parsedJson);
          if (!expandedResult.success) {
            this.log.warn(
              {
                event: 'purchase_invoice.ai_extraction.schema_validation_failed',
                issueCount: compactResult.error.issues.length,
                invalidPaths: Array.from(
                  new Set(compactResult.error.issues.map((i) => String(i.path[0] ?? 'root'))),
                ),
              },
              'Purchase invoice extraction failed strict Zod validation',
            );
            throw new AppError(
              502,
              'AI_SCHEMA_VALIDATION_FAILED',
              'AI invoice extraction response failed strict schema validation. Please try again or enter details manually.',
              { category: 'RESPONSE_VALIDATION_ERROR', retryable: true, alreadyRetried: false },
            );
          }
          rawInvoiceData = expandedResult.data;
        }

        // 6. Deterministic invoice & commercial validation
        const validated = validateInvoiceDeterministically(
          rawInvoiceData,
          preprocessedImages.length,
        );

        this.log.info(
          {
            event: 'purchase_invoice.ai_extraction.succeeded',
            model: providerResult.model,
            ...(providerResult.fallbackUsed ? { fallbackUsed: true } : {}),
            documentType: validated.documentClassification.documentType,
            documentConfidence: validated.documentClassification.confidence,
            pagesProcessed: preprocessedImages.length,
            lineItemCount: validated.lineItems.length,
            validationIssueCount: validated.validationIssues.length,
            durationMs: Math.max(0, Date.now() - startedAt),
            totalTokenCount: providerResult.usageMetadata?.totalTokenCount,
          },
          'Gemini purchase invoice extraction completed',
        );

        return {
          model: providerResult.model,
          attempts: Math.max(1, providerResult.attempts),
          validated,
        };
      },
      {
        signal: options?.signal,
        onCoalesced: () => {
          this.log.info(
            {
              event: 'purchase_invoice.ai_extraction.coalesced',
              singleFlightKey,
            },
            'Coalescing concurrent identical purchase invoice extraction request',
          );
        },
      },
    );

    const validated = extractionOutcome.validated;

    // 7. Read-only matching against Distributor, Medicine, Batch, and duplicate invoice check
    // Skip catalogue auto-matching if document classification flagged a non-invoice document
    const skipMatchForNonInvoice =
      validated.documentClassification.documentType !== 'PURCHASE_INVOICE';
    const catalogueMatch = await matchInvoiceAgainstCatalogue(
      validated,
      skipMatchForNonInvoice
        ? { skipCatalogueLookup: true }
        : this.matcherStore
          ? { store: this.matcherStore }
          : undefined,
    );

    const totalDurationMs = Math.max(0, Date.now() - startedAt);

    return {
      extractionMethod: 'AI_ASSISTED',
      provider: 'gemini',
      model: extractionOutcome.model,
      promptVersion: PURCHASE_INVOICE_PROMPT_VERSION,
      pagesProcessed: preprocessedImages.length,
      durationMs: totalDurationMs,
      attempts: extractionOutcome.attempts,
      documentClassification: validated.documentClassification,
      extraction: validated,
      catalogueMatch,
      privacyNotice: PURCHASE_INVOICE_PRIVACY_NOTICE,
    };
  }
}

export const purchaseInvoiceService = new PurchaseInvoiceService();

export async function extractPurchaseInvoice(
  input: ExtractPurchaseInvoiceRequestInput,
  dependencies?: PurchaseInvoiceServiceDependencies,
): Promise<PurchaseInvoiceExtractionResponse> {
  if (
    dependencies &&
    (dependencies.provider || dependencies.logger || dependencies.matcherStore)
  ) {
    const scoped = new PurchaseInvoiceService(dependencies);
    return scoped.extractPurchaseInvoice(input, { signal: dependencies.signal });
  }
  return purchaseInvoiceService.extractPurchaseInvoice(input, {
    signal: dependencies?.signal,
  });
}

const PURCHASE_INVOICE_CONFIRM_TX_OPTIONS = {
  maxWait: 5_000,
  timeout: 15_000,
} as const;

/**
 * Persists a pharmacist-confirmed purchase invoice atomically through the existing
 * Batch + CommercialDetails schema. Never runs during extraction or review.
 */
export async function confirmPurchaseInvoice(
  input: ConfirmPurchaseInvoiceInput,
  userId: string,
  db = prisma,
): Promise<ConfirmPurchaseInvoiceResponse> {
  pruneIdempotencyCache();
  if (input.idempotencyKey) {
    const cached = recentConfirmations.get(input.idempotencyKey);
    if (cached) {
      return cached.response;
    }
  }

  // Pre-parse and validate all line-item dates before opening a DB transaction
  const parsedLines = input.lineItems.map((line) => {
    const batchNumber = line.batchNumber.trim();
    const expiryDate = new Date(`${line.expiryDate}T00:00:00.000Z`);
    const manufacturingDate = line.manufacturingDate
      ? new Date(`${line.manufacturingDate}T00:00:00.000Z`)
      : null;

    if (manufacturingDate && expiryDate <= manufacturingDate) {
      throw new AppError(
        400,
        'INVALID_DATES',
        `Expiry date must be after manufacturing date for batch "${batchNumber}".`,
      );
    }

    return { line, batchNumber, expiryDate, manufacturingDate };
  });

  const fingerprint = buildInvoiceFingerprint(
    input.distributorGstin ?? input.distributorName,
    input.invoiceNumber,
    input.invoiceDate,
  );

  const response = await (db as unknown as typeof prisma).$transaction(async (tx) => {
    // 1. Validate optional Distributor reference (never auto-creates distributor!)
    let resolvedDistributorId: string | null = null;
    let resolvedDistributorName = input.distributorName.trim();
    let resolvedDistributorGstin = input.distributorGstin?.trim().toUpperCase() || null;

    if (input.distributorId) {
      const distributor = await tx.distributor.findUnique({
        where: { id: input.distributorId },
        select: { id: true, name: true, gstin: true, active: true },
      });
      if (!distributor) {
        throw new AppError(404, 'DISTRIBUTOR_NOT_FOUND', 'Selected distributor was not found.');
      }
      if (!distributor.active) {
        throw new AppError(
          409,
          'INACTIVE_DISTRIBUTOR',
          'Selected distributor is inactive and cannot be used.',
        );
      }
      resolvedDistributorId = distributor.id;
      resolvedDistributorName = distributor.name;
      resolvedDistributorGstin = resolvedDistributorGstin ?? distributor.gstin;
    }

    // 2. Duplicate invoice check before any write
    if (fingerprint && !input.allowDuplicateInvoice) {
      const existingCount = await tx.commercialDetails.count({
        where: {
          privateNotes: { contains: `[InvoiceKey:${fingerprint}]` },
        },
      });
      if (existingCount > 0) {
        throw new AppError(
          409,
          'DUPLICATE_INVOICE',
          `Purchase invoice "${input.invoiceNumber}" (${input.invoiceDate}) from "${resolvedDistributorName}" has already been recorded. Review existing batches before resubmitting.`,
        );
      }
    }

    // 3. Bulk-fetch all referenced medicines and existing batches in O(1) queries
    const canBulkRead =
      typeof tx.medicine?.findMany === 'function' &&
      typeof tx.batch?.findMany === 'function';

    const medicineMap = new Map<string, { id: string; name: string; active: boolean }>();
    const existingBatchMap = new Map<
      string,
      {
        id: string;
        medicineId: string;
        batchNumber: string;
        commercialDetails: { privateNotes: string | null } | null;
      }
    >();
    const batchPairKey = (medicineId: string, batchNumber: string): string =>
      `${medicineId}\u0000${batchNumber}`;

    if (canBulkRead) {
      const uniqueMedicineIds = Array.from(new Set(parsedLines.map((p) => p.line.medicineId)));
      const medicines = await tx.medicine.findMany({
        where: { id: { in: uniqueMedicineIds } },
        select: { id: true, name: true, active: true },
      });
      for (const m of medicines) {
        medicineMap.set(m.id, m);
      }

      // Validate all medicines exist and are active in original line order
      for (const { line } of parsedLines) {
        const medicine = medicineMap.get(line.medicineId);
        if (!medicine) {
          throw new AppError(
            404,
            'MEDICINE_NOT_FOUND',
            `Medicine ID "${line.medicineId}" was not found.`,
          );
        }
        if (!medicine.active) {
          throw new AppError(
            409,
            'INACTIVE_MEDICINE',
            `Medicine "${medicine.name}" is inactive and cannot receive purchase batches.`,
          );
        }
      }

      const uniquePairsMap = new Map<string, { medicineId: string; batchNumber: string }>();
      for (const { line, batchNumber } of parsedLines) {
        const key = batchPairKey(line.medicineId, batchNumber);
        if (!uniquePairsMap.has(key)) {
          uniquePairsMap.set(key, { medicineId: line.medicineId, batchNumber });
        }
      }

      const existingBatches = await tx.batch.findMany({
        where: {
          OR: Array.from(uniquePairsMap.values()),
        },
        select: {
          id: true,
          medicineId: true,
          batchNumber: true,
          commercialDetails: {
            select: { privateNotes: true },
          },
        },
      });
      for (const b of existingBatches) {
        existingBatchMap.set(batchPairKey(b.medicineId, b.batchNumber), b);
      }
    }

    // Check if any (medicineId, batchNumber) pair appears more than once in the same invoice payload
    const pairOccurrences = new Map<string, number>();
    for (const { line, batchNumber } of parsedLines) {
      const key = batchPairKey(line.medicineId, batchNumber);
      pairOccurrences.set(key, (pairOccurrences.get(key) ?? 0) + 1);
    }
    const hasIntraInvoiceDuplicatePairs = Array.from(pairOccurrences.values()).some((c) => c > 1);

    const batchDelegate = tx.batch as typeof tx.batch & {
      createManyAndReturn?: (args: {
        data: Array<{
          medicineId: string;
          batchNumber: string;
          manufacturingDate: Date | null;
          expiryDate: Date;
        }>;
        select: { id: true; medicineId: true; batchNumber: true };
      }) => Promise<Array<{ id: string; medicineId: string; batchNumber: string }>>;
    };

    const canBulkCreate =
      canBulkRead &&
      !hasIntraInvoiceDuplicatePairs &&
      typeof batchDelegate.createManyAndReturn === 'function' &&
      typeof tx.commercialDetails?.createMany === 'function';

    const results: ConfirmedInvoiceLineOutcome[] = new Array(parsedLines.length);
    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;

    if (canBulkCreate) {
      // Pre-validate all existing batch actions BEFORE performing any writes
      const linesToCreate: Array<{
        index: number;
        medicine: { id: string; name: string; active: boolean };
        parsed: (typeof parsedLines)[number];
      }> = [];
      const linesToUpdate: Array<{
        index: number;
        medicine: { id: string; name: string; active: boolean };
        existingBatch: NonNullable<ReturnType<typeof existingBatchMap.get>>;
        parsed: (typeof parsedLines)[number];
      }> = [];

      for (let i = 0; i < parsedLines.length; i++) {
        const parsed = parsedLines[i]!;
        const { line, batchNumber } = parsed;
        const medicine = medicineMap.get(line.medicineId)!;
        const existingBatch = existingBatchMap.get(batchPairKey(medicine.id, batchNumber));

        if (existingBatch) {
          if (line.existingBatchAction === 'SKIP') {
            skippedCount += 1;
            results[i] = {
              medicineId: medicine.id,
              medicineName: medicine.name,
              batchId: existingBatch.id,
              batchNumber,
              action: 'SKIPPED',
            };
          } else if (line.existingBatchAction !== 'UPDATE_EXISTING') {
            throw new AppError(
              409,
              'DUPLICATE_BATCH_NUMBER',
              `Batch "${batchNumber}" already exists for "${medicine.name}". Explicitly choose Update Existing Batch or Skip during review to avoid silent overwrites.`,
            );
          } else {
            linesToUpdate.push({ index: i, medicine, existingBatch, parsed });
          }
        } else {
          linesToCreate.push({ index: i, medicine, parsed });
        }
      }

      // Bulk-create all new batches + their commercial details in 2 SQL statements total
      if (linesToCreate.length > 0) {
        const createdBatches = await batchDelegate.createManyAndReturn!({
          data: linesToCreate.map(({ medicine, parsed }) => ({
            medicineId: medicine.id,
            batchNumber: parsed.batchNumber,
            manufacturingDate: parsed.manufacturingDate,
            expiryDate: parsed.expiryDate,
          })),
          select: { id: true, medicineId: true, batchNumber: true },
        });

        const createdIdByPair = new Map<string, string>();
        for (const cb of createdBatches) {
          createdIdByPair.set(batchPairKey(cb.medicineId, cb.batchNumber), cb.id);
        }

        const commercialRows: Prisma.CommercialDetailsCreateManyInput[] = [];
        for (const { index, medicine, parsed } of linesToCreate) {
          const { line, batchNumber } = parsed;
          const batchId = createdIdByPair.get(batchPairKey(medicine.id, batchNumber))!;
          const schemeJson = buildSchemeJson(line.scheme, line.quantity, line.freeQuantity);
          const notes = buildInvoiceAuditNote({
            fingerprint,
            invoiceNumber: input.invoiceNumber,
            invoiceDate: input.invoiceDate,
            distributorName: resolvedDistributorName,
            distributorGstin: resolvedDistributorGstin,
            quantity: line.quantity,
            freeQuantity: line.freeQuantity,
            hsnCode: line.hsnCode,
            netLineAmount: line.netLineAmount,
            userNotes: line.privateNotes,
          });

          commercialRows.push({
            batchId,
            purchaseRate: line.purchaseRate,
            mrp: line.mrp,
            discountPercent: line.discountPercent,
            gstPercent: line.gstPercent,
            scheme: schemeJson,
            privateNotes: notes,
            updatedBy: userId,
          });

          createdCount += 1;
          results[index] = {
            medicineId: medicine.id,
            medicineName: medicine.name,
            batchId,
            batchNumber,
            action: 'CREATED',
          };
        }

        await tx.commercialDetails.createMany({
          data: commercialRows,
        });
      }

      // Apply updates for explicitly confirmed UPDATE_EXISTING lines
      const commercialToCreateForExisting: Prisma.CommercialDetailsCreateManyInput[] = [];
      for (const { index, medicine, existingBatch, parsed } of linesToUpdate) {
        const { line, batchNumber, expiryDate, manufacturingDate } = parsed;
        const schemeJson = buildSchemeJson(line.scheme, line.quantity, line.freeQuantity);

        await tx.batch.update({
          where: { id: existingBatch.id },
          data: {
            expiryDate,
            ...(manufacturingDate !== null ? { manufacturingDate } : {}),
          },
        });

        const mergedNotes = buildInvoiceAuditNote({
          fingerprint,
          invoiceNumber: input.invoiceNumber,
          invoiceDate: input.invoiceDate,
          distributorName: resolvedDistributorName,
          distributorGstin: resolvedDistributorGstin,
          quantity: line.quantity,
          freeQuantity: line.freeQuantity,
          hsnCode: line.hsnCode,
          netLineAmount: line.netLineAmount,
          userNotes: line.privateNotes,
          existingNotes: existingBatch.commercialDetails?.privateNotes,
        });

        if (existingBatch.commercialDetails) {
          await tx.commercialDetails.update({
            where: { batchId: existingBatch.id },
            data: {
              purchaseRate: line.purchaseRate,
              mrp: line.mrp,
              discountPercent: line.discountPercent,
              gstPercent: line.gstPercent,
              scheme: schemeJson,
              privateNotes: mergedNotes,
              updatedBy: userId,
            },
          });
        } else {
          commercialToCreateForExisting.push({
            batchId: existingBatch.id,
            purchaseRate: line.purchaseRate,
            mrp: line.mrp,
            discountPercent: line.discountPercent,
            gstPercent: line.gstPercent,
            scheme: schemeJson,
            privateNotes: mergedNotes,
            updatedBy: userId,
          });
        }

        updatedCount += 1;
        results[index] = {
          medicineId: medicine.id,
          medicineName: medicine.name,
          batchId: existingBatch.id,
          batchNumber,
          action: 'UPDATED',
        };
      }

      if (commercialToCreateForExisting.length > 0) {
        await tx.commercialDetails.createMany({
          data: commercialToCreateForExisting,
        });
      }
    } else {
      // Sequential path (for intra-invoice duplicate batch pairs or lightweight unit-test mocks)
      for (let i = 0; i < parsedLines.length; i++) {
        const { line, batchNumber, expiryDate, manufacturingDate } = parsedLines[i]!;
        const medicine = canBulkRead
          ? medicineMap.get(line.medicineId) ?? null
          : await tx.medicine.findUnique({
              where: { id: line.medicineId },
              select: { id: true, name: true, active: true },
            });
        if (!medicine) {
          throw new AppError(
            404,
            'MEDICINE_NOT_FOUND',
            `Medicine ID "${line.medicineId}" was not found.`,
          );
        }
        if (!medicine.active) {
          throw new AppError(
            409,
            'INACTIVE_MEDICINE',
            `Medicine "${medicine.name}" is inactive and cannot receive purchase batches.`,
          );
        }

        const pairKey = batchPairKey(medicine.id, batchNumber);
        const existingBatch = canBulkRead
          ? existingBatchMap.get(pairKey) ?? null
          : await tx.batch.findUnique({
              where: {
                medicineId_batchNumber: {
                  medicineId: medicine.id,
                  batchNumber,
                },
              },
              include: { commercialDetails: true },
            });

        const schemeJson = buildSchemeJson(line.scheme, line.quantity, line.freeQuantity);

        if (existingBatch) {
          if (line.existingBatchAction === 'SKIP') {
            skippedCount += 1;
            results[i] = {
              medicineId: medicine.id,
              medicineName: medicine.name,
              batchId: existingBatch.id,
              batchNumber,
              action: 'SKIPPED',
            };
            continue;
          }

          if (line.existingBatchAction !== 'UPDATE_EXISTING') {
            throw new AppError(
              409,
              'DUPLICATE_BATCH_NUMBER',
              `Batch "${batchNumber}" already exists for "${medicine.name}". Explicitly choose Update Existing Batch or Skip during review to avoid silent overwrites.`,
            );
          }

          await tx.batch.update({
            where: { id: existingBatch.id },
            data: {
              expiryDate,
              ...(manufacturingDate !== null ? { manufacturingDate } : {}),
            },
          });

          const mergedNotes = buildInvoiceAuditNote({
            fingerprint,
            invoiceNumber: input.invoiceNumber,
            invoiceDate: input.invoiceDate,
            distributorName: resolvedDistributorName,
            distributorGstin: resolvedDistributorGstin,
            quantity: line.quantity,
            freeQuantity: line.freeQuantity,
            hsnCode: line.hsnCode,
            netLineAmount: line.netLineAmount,
            userNotes: line.privateNotes,
            existingNotes: existingBatch.commercialDetails?.privateNotes,
          });

          if (existingBatch.commercialDetails) {
            await tx.commercialDetails.update({
              where: { batchId: existingBatch.id },
              data: {
                purchaseRate: line.purchaseRate,
                mrp: line.mrp,
                discountPercent: line.discountPercent,
                gstPercent: line.gstPercent,
                scheme: schemeJson,
                privateNotes: mergedNotes,
                updatedBy: userId,
              },
            });
          } else {
            await tx.commercialDetails.create({
              data: {
                batchId: existingBatch.id,
                purchaseRate: line.purchaseRate,
                mrp: line.mrp,
                discountPercent: line.discountPercent,
                gstPercent: line.gstPercent,
                scheme: schemeJson,
                privateNotes: mergedNotes,
                updatedBy: userId,
              },
            });
          }

          existingBatchMap.set(pairKey, {
            id: existingBatch.id,
            medicineId: medicine.id,
            batchNumber,
            commercialDetails: { privateNotes: mergedNotes },
          });

          updatedCount += 1;
          results[i] = {
            medicineId: medicine.id,
            medicineName: medicine.name,
            batchId: existingBatch.id,
            batchNumber,
            action: 'UPDATED',
          };
        } else {
          const createdBatch = await tx.batch.create({
            data: {
              medicineId: medicine.id,
              batchNumber,
              manufacturingDate,
              expiryDate,
            },
          });

          const notes = buildInvoiceAuditNote({
            fingerprint,
            invoiceNumber: input.invoiceNumber,
            invoiceDate: input.invoiceDate,
            distributorName: resolvedDistributorName,
            distributorGstin: resolvedDistributorGstin,
            quantity: line.quantity,
            freeQuantity: line.freeQuantity,
            hsnCode: line.hsnCode,
            netLineAmount: line.netLineAmount,
            userNotes: line.privateNotes,
          });

          await tx.commercialDetails.create({
            data: {
              batchId: createdBatch.id,
              purchaseRate: line.purchaseRate,
              mrp: line.mrp,
              discountPercent: line.discountPercent,
              gstPercent: line.gstPercent,
              scheme: schemeJson,
              privateNotes: notes,
              updatedBy: userId,
            },
          });

          existingBatchMap.set(pairKey, {
            id: createdBatch.id,
            medicineId: medicine.id,
            batchNumber,
            commercialDetails: { privateNotes: notes },
          });

          createdCount += 1;
          results[i] = {
            medicineId: medicine.id,
            medicineName: medicine.name,
            batchId: createdBatch.id,
            batchNumber,
            action: 'CREATED',
          };
        }
      }
    }

    return {
      confirmed: true as const,
      invoiceNumber: input.invoiceNumber,
      invoiceDate: input.invoiceDate,
      distributorId: resolvedDistributorId,
      distributorName: resolvedDistributorName,
      invoiceFingerprint: fingerprint,
      summary: {
        createdCount,
        updatedCount,
        skippedCount,
      },
      results,
    };
  }, PURCHASE_INVOICE_CONFIRM_TX_OPTIONS);

  if (input.idempotencyKey) {
    recentConfirmations.set(input.idempotencyKey, {
      expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
      response,
    });
  }

  return response;
}
