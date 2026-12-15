import sharp from 'sharp';
import request from 'supertest';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../src/app.js';
import { DEFAULT_GEMINI_MODEL } from '../src/config/env.js';
import { prisma } from '../src/lib/prisma.js';
import { signAccessToken } from '../src/modules/auth/jwt.js';
import {
  GEMINI_EXTRACTION_JSON_SCHEMA,
  geminiRawExtractionResponseSchema,
  type GeminiRawExtractionResponse,
} from '../src/modules/ocr/ocr-ai-extraction.schemas.js';
import {
  OcrAiExtractionService,
  ocrAiExtractionService,
} from '../src/modules/ocr/ocr-ai-extraction.service.js';
import {
  MEDICINE_PACKAGING_PROMPT_VERSION,
  MEDICINE_PACKAGING_SYSTEM_INSTRUCTION,
} from '../src/modules/ocr/ocr-ai-prompt.js';
import { validateAiExtractionDeterministically } from '../src/modules/ocr/ocr-ai-validation.js';
import {
  MAX_ASSISTED_OCR_TOTAL_IMAGE_BYTES,
  preprocessAssistedOcrImages,
  TARGET_PREPROCESSED_MAX_DIMENSION,
} from '../src/modules/ocr/ocr-image-preprocess.service.js';
import {
  GeminiProviderService,
  geminiProviderService,
  type GeminiProviderLogger,
  type GeminiSdkClient,
} from '../src/services/ai/gemini.service.js';
import { r2StorageService } from '../src/services/storage/r2.service.js';

interface CapturedLogEntry {
  level: 'info' | 'warn' | 'error' | 'debug';
  obj: Record<string, unknown>;
  msg?: string;
}

function createCapturingLogger(): {
  logger: GeminiProviderLogger;
  entries: CapturedLogEntry[];
} {
  const entries: CapturedLogEntry[] = [];
  return {
    entries,
    logger: {
      info: (obj, msg) => entries.push({ level: 'info', obj, msg }),
      warn: (obj, msg) => entries.push({ level: 'warn', obj, msg }),
      error: (obj, msg) => entries.push({ level: 'error', obj, msg }),
      debug: (obj, msg) => entries.push({ level: 'debug', obj, msg }),
    },
  };
}

async function createTestImageBase64(options: {
  width: number;
  height: number;
  format: 'jpeg' | 'png' | 'webp';
  color?: { r: number; g: number; b: number };
}): Promise<{ base64: string; bytes: number }> {
  const pipeline = sharp({
    create: {
      width: options.width,
      height: options.height,
      channels: 3,
      background: options.color ?? { r: 240, g: 245, b: 250 },
    },
  });

  const buffer =
    options.format === 'jpeg'
      ? await pipeline.jpeg({ quality: 85 }).toBuffer()
      : options.format === 'png'
        ? await pipeline.png().toBuffer()
        : await pipeline.webp({ quality: 85 }).toBuffer();

  return {
    base64: buffer.toString('base64'),
    bytes: buffer.length,
  };
}

function buildValidGeminiExtraction(
  overrides: Partial<GeminiRawExtractionResponse> = {},
): GeminiRawExtractionResponse {
  return {
    medicineName: {
      value: 'Primeclav-625 LB',
      supportingText: 'Primeclav-625 LB Tablets',
      sourceImageIndex: 0,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    compositionText: {
      value:
        'Amoxycillin Trihydrate IP Eq. to Amoxycillin 500 mg + Potassium Clavulanate Diluted IP Eq. to Clavulanic Acid 125 mg + Lactic Acid Bacillus 60 million spores',
      supportingText:
        'Each film coated tablet contains: Amoxycillin Trihydrate IP Eq. to Amoxycillin 500 mg, Potassium Clavulanate Diluted IP Eq. to Clavulanic Acid 125 mg, Lactic Acid Bacillus 60 million spores',
      sourceImageIndex: 1,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    strength: {
      value: {
        displayText: '500 mg + 125 mg + 60 million spores',
        components: [
          {
            amount: 500,
            unit: 'MG',
            rawUnit: 'mg',
            perAmount: null,
            perUnit: null,
            rawPerUnit: null,
            formatted: '500 mg',
          },
          {
            amount: 125,
            unit: 'MG',
            rawUnit: 'mg',
            perAmount: null,
            perUnit: null,
            rawPerUnit: null,
            formatted: '125 mg',
          },
          {
            amount: 60,
            unit: 'OTHER',
            rawUnit: 'million spores',
            perAmount: null,
            perUnit: null,
            rawPerUnit: null,
            formatted: '60 million spores',
          },
        ],
      },
      supportingText: '500 mg / 125 mg / 60 million spores',
      sourceImageIndex: 1,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    dosageForm: {
      value: {
        form: 'TABLET',
        rawText: 'Film Coated Tablets',
      },
      supportingText: 'Film Coated Tablets',
      sourceImageIndex: 0,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    packQuantity: {
      value: 10,
      supportingText: '10 Tablets',
      sourceImageIndex: 0,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    packUnit: {
      value: {
        unit: 'TABLET',
        rawUnit: 'Tablets',
      },
      supportingText: '10 Tablets',
      sourceImageIndex: 0,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    batchNumber: {
      value: 'PC2604A',
      supportingText: 'B.No. PC2604A',
      sourceImageIndex: 2,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    manufacturingDate: {
      value: {
        year: 2026,
        month: 4,
        day: null,
        precision: 'MONTH_YEAR',
        normalized: '2026-04',
        rawText: 'APR 2026',
      },
      supportingText: 'Mfg. Dt.: APR 2026',
      sourceImageIndex: 2,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    expiryDate: {
      value: {
        year: 2028,
        month: 3,
        day: null,
        precision: 'MONTH_YEAR',
        normalized: '2028-03',
        rawText: 'MAR 2028',
      },
      supportingText: 'Exp. Dt.: MAR 2028',
      sourceImageIndex: 2,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    mrp: {
      value: {
        amount: 257.0,
        currency: 'INR',
        currencySymbol: '₹',
        priceBasis: 'PER_PACK',
        priceBasisText: 'Per 10 Tabs Incl. of all taxes',
        formatted: '₹ 257.00',
      },
      supportingText: 'M.R.P. ₹ 257.00 Per 10 Tabs Incl. of all taxes',
      sourceImageIndex: 2,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    manufacturer: {
      value: 'Polestar Power Industries',
      supportingText: 'Mfd. in India by: Polestar Power Industries',
      sourceImageIndex: 1,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    marketer: {
      value: 'Curiton Life Sciences',
      supportingText: 'Marketed by: Curiton Life Sciences',
      sourceImageIndex: 2,
      certainty: 'CLEAR',
      ambiguityNote: null,
    },
    ingredients: [
      {
        rawText: 'Amoxycillin Trihydrate IP Eq. to Amoxycillin 500 mg',
        name: 'Amoxycillin',
        strengthText: '500 mg',
        amount: 500,
        unit: 'mg',
        isEquivalentExpression: true,
        sourceImageIndex: 1,
      },
      {
        rawText: 'Potassium Clavulanate Diluted IP Eq. to Clavulanic Acid 125 mg',
        name: 'Clavulanic Acid',
        strengthText: '125 mg',
        amount: 125,
        unit: 'mg',
        isEquivalentExpression: true,
        sourceImageIndex: 1,
      },
      {
        rawText: 'Lactic Acid Bacillus 60 million spores',
        name: 'Lactic Acid Bacillus',
        strengthText: '60 million spores',
        amount: 60,
        unit: 'million spores',
        isEquivalentExpression: false,
        sourceImageIndex: 1,
      },
    ],
    ambiguities: [],
    conflicts: [],
    ...overrides,
  };
}

describe('Phase B: Gemini-Assisted Medicine Packaging Image Extraction', () => {
  const FAKE_API_KEY = 'FAKE_PHASE_B_TEST_KEY_NEVER_LOG_54321';
  let adminToken: string;
  let employeeToken: string;
  let smallJpegBase64: string;
  let smallPngBase64: string;
  let smallWebpBase64: string;
  let largeLandscapeJpegBase64: string;

  beforeAll(async () => {
    adminToken = await signAccessToken({ userId: '00000000-0000-4000-8000-000000000001', role: 'ADMIN' });
    employeeToken = await signAccessToken({ userId: '00000000-0000-4000-8000-000000000002', role: 'EMPLOYEE' });

    const [jpeg, png, webp, largeJpeg] = await Promise.all([
      createTestImageBase64({ width: 400, height: 300, format: 'jpeg' }),
      createTestImageBase64({ width: 500, height: 400, format: 'png' }),
      createTestImageBase64({ width: 450, height: 350, format: 'webp' }),
      createTestImageBase64({ width: 2560, height: 1280, format: 'jpeg' }),
    ]);
    smallJpegBase64 = jpeg.base64;
    smallPngBase64 = png.base64;
    smallWebpBase64 = webp.base64;
    largeLandscapeJpegBase64 = largeJpeg.base64;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /* ------------------------------------------------------------------------ */
  /* 1. HTTP Endpoint Auth, Consent, Limits, and Disabled-by-Default Guards   */
  /* ------------------------------------------------------------------------ */

  describe('POST /api/v1/ocr/extract-assisted HTTP contract & security', () => {
    it('rejects unauthenticated requests with 401', async () => {
      const res = await request(app)
        .post('/api/v1/ocr/extract-assisted')
        .send({
          consentGranted: true,
          images: [{ base64: smallJpegBase64, mimeType: 'image/jpeg' }],
        });

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    });

    it('rejects requests when consentGranted is missing or false', async () => {
      const missingRes = await request(app)
        .post('/api/v1/ocr/extract-assisted')
        .set('Authorization', `Bearer ${employeeToken}`)
        .send({
          images: [{ base64: smallJpegBase64, mimeType: 'image/jpeg' }],
        });

      expect(missingRes.status).toBe(400);
      expect(missingRes.body.error.code).toBe('VALIDATION_ERROR');

      const falseRes = await request(app)
        .post('/api/v1/ocr/extract-assisted')
        .set('Authorization', `Bearer ${employeeToken}`)
        .send({
          consentGranted: false,
          images: [{ base64: smallJpegBase64, mimeType: 'image/jpeg' }],
        });

      expect(falseRes.status).toBe(400);
      expect(falseRes.body.error.code).toBe('AI_CONSENT_REQUIRED');
    });

    it('returns safe 503 AI_DISABLED when GEMINI_OCR_ENABLED is false (default)', async () => {
      const generateSpy = vi.spyOn(geminiProviderService, 'generateContent');

      const res = await request(app)
        .post('/api/v1/ocr/extract-assisted')
        .set('Authorization', `Bearer ${employeeToken}`)
        .send({
          consentGranted: true,
          images: [{ base64: smallJpegBase64, mimeType: 'image/jpeg' }],
        });

      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('AI_DISABLED');
      expect(generateSpy).not.toHaveBeenCalled();
    });

    it('rejects more than 4 images, unsupported MIME types, and arbitrary URLs', async () => {
      // 5 images -> 400
      const fiveImagesRes = await request(app)
        .post('/api/v1/ocr/extract-assisted')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          consentGranted: true,
          images: Array.from({ length: 5 }, () => ({
            base64: smallJpegBase64,
            mimeType: 'image/jpeg',
          })),
        });
      expect(fiveImagesRes.status).toBe(400);
      expect(fiveImagesRes.body.error.code).toBe('VALIDATION_ERROR');

      // Invalid MIME type -> 400
      const invalidMimeRes = await request(app)
        .post('/api/v1/ocr/extract-assisted')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          consentGranted: true,
          images: [{ base64: smallJpegBase64, mimeType: 'application/pdf' }],
        });
      expect(invalidMimeRes.status).toBe(400);
      expect(invalidMimeRes.body.error.code).toBe('VALIDATION_ERROR');

      // Arbitrary URL field rejected by strict schema -> 400
      const urlFieldRes = await request(app)
        .post('/api/v1/ocr/extract-assisted')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          consentGranted: true,
          images: [
            {
              url: 'https://evil.example.com/photo.jpg',
              base64: smallJpegBase64,
              mimeType: 'image/jpeg',
            },
          ],
        });
      expect(urlFieldRes.status).toBe(400);
      expect(urlFieldRes.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('rejects oversized requests before Gemini processing with 413', async () => {
      const generateSpy = vi.spyOn(geminiProviderService, 'generateContent');
      vi.spyOn(geminiProviderService, 'isEnabled').mockReturnValue(true);
      vi.spyOn(geminiProviderService, 'isConfigured').mockReturnValue(true);

      // Build > 10 MB decoded payload (4 x ~2.7 MB base64 strings = ~10.8 MB decoded, < 15 MB body)
      const chunkBytes = Math.ceil((MAX_ASSISTED_OCR_TOTAL_IMAGE_BYTES + 400_000) / 4);
      const fakeJpeg = Buffer.alloc(chunkBytes, 0xaa);
      fakeJpeg[0] = 0xff;
      fakeJpeg[1] = 0xd8;
      fakeJpeg[2] = 0xff;
      const bigBase64 = fakeJpeg.toString('base64');

      const res = await request(app)
        .post('/api/v1/ocr/extract-assisted')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          consentGranted: true,
          images: [
            { base64: bigBase64, mimeType: 'image/jpeg' },
            { base64: bigBase64, mimeType: 'image/jpeg' },
            { base64: bigBase64, mimeType: 'image/jpeg' },
            { base64: bigBase64, mimeType: 'image/jpeg' },
          ],
        });

      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
      expect(generateSpy).not.toHaveBeenCalled();
    });

    it('rejects spoofed/invalid image content rather than trusting declared MIME type', async () => {
      vi.spyOn(geminiProviderService, 'isEnabled').mockReturnValue(true);
      vi.spyOn(geminiProviderService, 'isConfigured').mockReturnValue(true);
      const generateSpy = vi.spyOn(geminiProviderService, 'generateContent');

      // Plain text disguised as image/jpeg
      const textRes = await request(app)
        .post('/api/v1/ocr/extract-assisted')
        .set('Authorization', `Bearer ${employeeToken}`)
        .send({
          consentGranted: true,
          images: [
            {
              base64: Buffer.from('<html>not an image</html>').toString('base64'),
              mimeType: 'image/jpeg',
            },
          ],
        });
      expect(textRes.status).toBe(400);
      expect(textRes.body.error.code).toBe('INVALID_IMAGE_CONTENT');

      // PNG bytes misdeclared as image/jpeg
      const mismatchRes = await request(app)
        .post('/api/v1/ocr/extract-assisted')
        .set('Authorization', `Bearer ${employeeToken}`)
        .send({
          consentGranted: true,
          images: [{ base64: smallPngBase64, mimeType: 'image/jpeg' }],
        });
      expect(mismatchRes.status).toBe(400);
      expect(mismatchRes.body.error.code).toBe('INVALID_IMAGE_CONTENT');

      // URL string placed inside base64 field
      const urlInBase64Res = await request(app)
        .post('/api/v1/ocr/extract-assisted')
        .set('Authorization', `Bearer ${employeeToken}`)
        .send({
          consentGranted: true,
          images: [{ base64: 'https://example.com/box.jpg', mimeType: 'image/jpeg' }],
        });
      expect(urlInBase64Res.status).toBe(400);
      expect(urlInBase64Res.body.error.code).toBe('INVALID_IMAGE_CONTENT');

      expect(generateSpy).not.toHaveBeenCalled();
    });

    it('succeeds for authenticated employee & admin with valid images, zero DB writes, and zero R2 uploads', async () => {
      vi.spyOn(geminiProviderService, 'isEnabled').mockReturnValue(true);
      vi.spyOn(geminiProviderService, 'isConfigured').mockReturnValue(true);
      vi.spyOn(geminiProviderService, 'generateContent').mockResolvedValue({
        text: JSON.stringify(buildValidGeminiExtraction()),
        model: DEFAULT_GEMINI_MODEL,
        durationMs: 210,
        attempts: 1,
        usageMetadata: {
          promptTokenCount: 420,
          candidatesTokenCount: 180,
          totalTokenCount: 600,
        },
      });

      const r2Spy = vi.spyOn(r2StorageService, 'getS3Client');
      const medCreateSpy = vi.spyOn(prisma.medicine, 'create');
      const medUpdateSpy = vi.spyOn(prisma.medicine, 'update');
      const batchCreateSpy = vi.spyOn(prisma.batch, 'create');

      const res = await request(app)
        .post('/api/v1/ocr/extract-assisted')
        .set('Authorization', `Bearer ${employeeToken}`)
        .send({
          consentGranted: true,
          images: [
            { base64: smallJpegBase64, mimeType: 'image/jpeg', label: 'Front Packaging' },
            { base64: smallPngBase64, mimeType: 'image/png', label: 'Back / Composition' },
            { base64: smallWebpBase64, mimeType: 'image/webp', label: 'Side Flap' },
          ],
          localOcrText: 'Primeclav-625 LB\nM.R.P. Rs. 257.00',
        });

      expect(res.status).toBe(200);
      expect(res.body.extractionMethod).toBe('AI_ASSISTED');
      expect(res.body.provider).toBe('gemini');
      expect(res.body.model).toBe(DEFAULT_GEMINI_MODEL);
      expect(res.body.promptVersion).toBe(MEDICINE_PACKAGING_PROMPT_VERSION);
      expect(res.body.photosProcessed).toBe(3);
      expect(res.body.extracted.medicineName.value).toBe('Primeclav-625 LB');
      expect(res.body.extracted.ingredientCount).toBe(3);
      expect(res.body.extracted.manufacturer.value).toBe('Polestar Power Industries');
      expect(res.body.extracted.marketer.value).toBe('Curiton Life Sciences');
      expect(res.body.extracted.expiryDate.value.precision).toBe('MONTH_YEAR');
      expect(res.body.extracted.expiryDate.value.day).toBeNull();
      expect(res.body.privacyNotice).toMatch(/Free Tier/i);

      // Zero image persistence and zero DB writes
      expect(r2Spy).not.toHaveBeenCalled();
      expect(medCreateSpy).not.toHaveBeenCalled();
      expect(medUpdateSpy).not.toHaveBeenCalled();
      expect(batchCreateSpy).not.toHaveBeenCalled();

      // Admin also allowed
      const adminRes = await request(app)
        .post('/api/v1/ocr/extract-assisted')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          consentGranted: true,
          images: [{ base64: smallJpegBase64, mimeType: 'image/jpeg' }],
        });
      expect(adminRes.status).toBe(200);
      expect(ocrAiExtractionService).toBeDefined();
    });
  });

  /* ------------------------------------------------------------------------ */
  /* 2. Image Preprocessing (Aspect Ratio, No Enlargement, In-Memory Only)    */
  /* ------------------------------------------------------------------------ */

  describe('Server-side image preprocessing', () => {
    it('resizes oversized images preserving aspect ratio, encodes JPEG, and never enlarges smaller images', async () => {
      const results = await preprocessAssistedOcrImages([
        {
          base64: largeLandscapeJpegBase64,
          mimeType: 'image/jpeg',
          label: 'Large Landscape',
        },
        {
          base64: smallPngBase64,
          mimeType: 'image/png',
          label: 'Small PNG',
        },
      ]);

      expect(results).toHaveLength(2);

      // 2560x1280 (2:1) -> 1280x640 JPEG
      expect(results[0].mimeType).toBe('image/jpeg');
      expect(results[0].originalWidth).toBe(2560);
      expect(results[0].originalHeight).toBe(1280);
      expect(results[0].processedWidth).toBe(TARGET_PREPROCESSED_MAX_DIMENSION);
      expect(results[0].processedHeight).toBe(640);

      // Verify output bytes are real JPEG
      const outBuf0 = Buffer.from(results[0].base64Data, 'base64');
      expect(outBuf0[0]).toBe(0xff);
      expect(outBuf0[1]).toBe(0xd8);
      expect(outBuf0[2]).toBe(0xff);

      // 500x400 PNG -> stays 500x400 (withoutEnlargement: true), encoded as JPEG
      expect(results[1].mimeType).toBe('image/jpeg');
      expect(results[1].processedWidth).toBe(500);
      expect(results[1].processedHeight).toBe(400);
    });
  });

  /* ------------------------------------------------------------------------ */
  /* 3. Gemini SDK Call Contract, Retries, Timeouts, Validation & Privacy     */
  /* ------------------------------------------------------------------------ */

  describe('Gemini provider integration, structured output, retries, and privacy', () => {
    it('passes gemini-3.5-flash-lite, structured JSON schema, systemInstruction, and multiple preprocessed images', async () => {
      const generateContentMock = vi.fn().mockResolvedValue({
        text: JSON.stringify(buildValidGeminiExtraction()),
        usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 150, totalTokenCount: 450 },
      });
      const clientFactory = vi.fn<({ apiKey }: { apiKey: string }) => GeminiSdkClient>(() => ({
        models: { generateContent: generateContentMock },
      }));
      const { logger, entries } = createCapturingLogger();

      const provider = new GeminiProviderService(
        {
          enabled: true,
          apiKey: FAKE_API_KEY,
          retryDelayMs: 0,
        },
        { clientFactory, logger },
      );
      const service = new OcrAiExtractionService({ provider, logger });

      const secretOcrSnippet = 'SECRET_LOCAL_OCR_LINE_SHOULD_NOT_BE_LOGGED_XYZ';
      const result = await service.extractMedicineAssisted({
        consentGranted: true,
        images: [
          { base64: smallJpegBase64, mimeType: 'image/jpeg', label: 'Front' },
          { base64: smallPngBase64, mimeType: 'image/png', label: 'Back' },
          { base64: smallWebpBase64, mimeType: 'image/webp', label: 'Side' },
        ],
        localOcrText: secretOcrSnippet,
      });

      expect(result.model).toBe('gemini-3.5-flash-lite');
      expect(generateContentMock).toHaveBeenCalledTimes(1);

      const sdkCallArg = generateContentMock.mock.calls[0][0];
      expect(sdkCallArg.model).toBe('gemini-3.5-flash-lite');
      expect(sdkCallArg.config?.responseMimeType).toBe('application/json');
      expect(sdkCallArg.config?.responseJsonSchema).toEqual(GEMINI_EXTRACTION_JSON_SCHEMA);
      expect(typeof sdkCallArg.config?.systemInstruction).toBe('string');
      expect(sdkCallArg.config?.temperature).toBe(0);

      // Verify all 3 preprocessed JPEG inlineData parts were transmitted
      const contents = sdkCallArg.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
      expect(contents).toHaveLength(1);
      expect(contents[0].parts).toHaveLength(4); // 1 text prompt + 3 inlineData images
      expect(contents[0].parts[1]).toMatchObject({
        inlineData: { mimeType: 'image/jpeg' },
      });
      expect(contents[0].parts[2]).toMatchObject({
        inlineData: { mimeType: 'image/jpeg' },
      });
      expect(contents[0].parts[3]).toMatchObject({
        inlineData: { mimeType: 'image/jpeg' },
      });

      // Privacy verification: logs must NEVER contain API key, image base64, local OCR text, prompt, or model JSON
      const serializedLogs = JSON.stringify(entries);
      expect(serializedLogs).not.toContain(FAKE_API_KEY);
      expect(serializedLogs).not.toContain(smallJpegBase64.slice(0, 32));
      expect(serializedLogs).not.toContain(secretOcrSnippet);
      expect(serializedLogs).not.toContain('Primeclav-625 LB');
      expect(serializedLogs).not.toContain('Polestar Power Industries');
    });

    it('rejects malformed model JSON and Zod schema violations without fabricating values', async () => {
      const generateContentMock = vi
        .fn()
        .mockResolvedValueOnce({ text: '{not valid json' })
        .mockResolvedValueOnce({
          text: JSON.stringify({
            ...buildValidGeminiExtraction(),
            unexpectedDiagnosis: 'Bacterial infection', // forbidden extra field
          }),
        })
        .mockResolvedValueOnce({
          text: JSON.stringify({
            ...buildValidGeminiExtraction(),
            dosageForm: {
              value: { form: 'INVALID_FORM', rawText: 'Weird' },
              supportingText: 'Weird',
              sourceImageIndex: 0,
              certainty: 'CLEAR',
              ambiguityNote: null,
            },
          }),
        });

      const provider = new GeminiProviderService(
        { enabled: true, apiKey: FAKE_API_KEY, retryDelayMs: 0 },
        { clientFactory: () => ({ models: { generateContent: generateContentMock } }), logger: createCapturingLogger().logger },
      );
      const service = new OcrAiExtractionService({ provider, logger: createCapturingLogger().logger });

      const payload = {
        consentGranted: true,
        images: [{ base64: smallJpegBase64, mimeType: 'image/jpeg' as const }],
      };

      await expect(service.extractMedicineAssisted(payload)).rejects.toMatchObject({
        statusCode: 502,
        code: 'AI_INVALID_RESPONSE',
      });

      await expect(service.extractMedicineAssisted(payload)).rejects.toMatchObject({
        statusCode: 502,
        code: 'AI_SCHEMA_VALIDATION_FAILED',
      });

      await expect(service.extractMedicineAssisted(payload)).rejects.toMatchObject({
        statusCode: 502,
        code: 'AI_SCHEMA_VALIDATION_FAILED',
      });
    });

    it('enforces 429 zero-retry, 503 bounded single-retry, and timeout handling with zero DB writes', async () => {
      const medCreateSpy = vi.spyOn(prisma.medicine, 'create');

      // 1. 429 quota error -> NOT retried (1 attempt only)
      const mock429 = vi.fn().mockRejectedValue({ status: 429, message: 'RESOURCE_EXHAUSTED' });
      const provider429 = new GeminiProviderService(
        { enabled: true, apiKey: FAKE_API_KEY, retryDelayMs: 0 },
        { clientFactory: () => ({ models: { generateContent: mock429 } }), logger: createCapturingLogger().logger },
      );
      const service429 = new OcrAiExtractionService({ provider: provider429, logger: createCapturingLogger().logger });

      await expect(
        service429.extractMedicineAssisted({
          consentGranted: true,
          images: [{ base64: smallJpegBase64, mimeType: 'image/jpeg' }],
        }),
      ).rejects.toMatchObject({
        statusCode: 429,
        code: 'AI_QUOTA_EXCEEDED',
      });
      expect(mock429).toHaveBeenCalledTimes(1);

      // 2. 503 error -> bounded exponential retries (default 2 retries = 3 total attempts)
      const mock503Fail = vi.fn().mockRejectedValue({ status: 503, message: 'Service Unavailable' });
      const provider503Fail = new GeminiProviderService(
        { enabled: true, apiKey: FAKE_API_KEY, retryDelayMs: 0 },
        { clientFactory: () => ({ models: { generateContent: mock503Fail } }), logger: createCapturingLogger().logger },
      );
      const service503Fail = new OcrAiExtractionService({ provider: provider503Fail, logger: createCapturingLogger().logger });

      await expect(
        service503Fail.extractMedicineAssisted({
          consentGranted: true,
          images: [{ base64: smallJpegBase64, mimeType: 'image/jpeg' }],
        }),
      ).rejects.toMatchObject({
        statusCode: 503,
        code: 'AI_MODEL_UNAVAILABLE',
      });
      expect(mock503Fail).toHaveBeenCalledTimes(3);

      // 2b. 503 transient -> succeeds on 2nd attempt
      const mock503Recover = vi
        .fn()
        .mockRejectedValueOnce({ status: 503, message: 'Service Unavailable' })
        .mockResolvedValueOnce({ text: JSON.stringify(buildValidGeminiExtraction({
          compositionText: {
            value: 'Paracetamol 650 mg',
            supportingText: 'Paracetamol 650 mg',
            sourceImageIndex: 0,
            certainty: 'CLEAR',
            ambiguityNote: null,
          },
          strength: {
            value: {
              displayText: '650 mg',
              components: [{
                amount: 650,
                unit: 'MG',
                rawUnit: 'mg',
                perAmount: null,
                perUnit: null,
                rawPerUnit: null,
                formatted: '650 mg',
              }],
            },
            supportingText: '650 mg',
            sourceImageIndex: 0,
            certainty: 'CLEAR',
            ambiguityNote: null,
          },
          batchNumber: {
            value: 'B123',
            supportingText: 'B.No. B123',
            sourceImageIndex: 0,
            certainty: 'CLEAR',
            ambiguityNote: null,
          },
          manufacturingDate: {
            value: { year: 2026, month: 1, day: null, precision: 'MONTH_YEAR', normalized: '2026-01', rawText: '01/2026' },
            supportingText: 'MFG 01/2026',
            sourceImageIndex: 0,
            certainty: 'CLEAR',
            ambiguityNote: null,
          },
          expiryDate: {
            value: { year: 2028, month: 1, day: null, precision: 'MONTH_YEAR', normalized: '2028-01', rawText: '01/2028' },
            supportingText: 'EXP 01/2028',
            sourceImageIndex: 0,
            certainty: 'CLEAR',
            ambiguityNote: null,
          },
          mrp: {
            value: { amount: 34.15, currency: 'INR', currencySymbol: '₹', priceBasis: 'PER_PACK', priceBasisText: 'Per 15 Tabs', formatted: '₹ 34.15' },
            supportingText: 'MRP ₹ 34.15',
            sourceImageIndex: 0,
            certainty: 'CLEAR',
            ambiguityNote: null,
          },
          manufacturer: {
            value: 'Micro Labs',
            supportingText: 'Mfd. by Micro Labs',
            sourceImageIndex: 0,
            certainty: 'CLEAR',
            ambiguityNote: null,
          },
          marketer: {
            value: null,
            supportingText: null,
            sourceImageIndex: null,
            certainty: 'NOT_VISIBLE',
            ambiguityNote: null,
          },
          ingredients: [{
            rawText: 'Paracetamol 650 mg',
            name: 'Paracetamol',
            strengthText: '650 mg',
            amount: 650,
            unit: 'mg',
            isEquivalentExpression: false,
            sourceImageIndex: 0,
          }],
        })) });
      const provider503Recover = new GeminiProviderService(
        { enabled: true, apiKey: FAKE_API_KEY, retryDelayMs: 0 },
        { clientFactory: () => ({ models: { generateContent: mock503Recover } }), logger: createCapturingLogger().logger },
      );
      const service503Recover = new OcrAiExtractionService({ provider: provider503Recover, logger: createCapturingLogger().logger });

      const recovered = await service503Recover.extractMedicineAssisted({
        consentGranted: true,
        images: [{ base64: smallJpegBase64, mimeType: 'image/jpeg' }],
      });
      expect(recovered.attempts).toBe(2);
      expect(mock503Recover).toHaveBeenCalledTimes(2);

      // 3. Timeout -> 504 AI_TIMEOUT, NOT retried
      const mockTimeout = vi.fn().mockImplementation(() => new Promise(() => {}));
      const providerTimeout = new GeminiProviderService(
        { enabled: true, apiKey: FAKE_API_KEY, timeoutMs: 40, retryDelayMs: 0 },
        { clientFactory: () => ({ models: { generateContent: mockTimeout } }), logger: createCapturingLogger().logger },
      );
      const serviceTimeout = new OcrAiExtractionService({ provider: providerTimeout, logger: createCapturingLogger().logger });

      await expect(
        serviceTimeout.extractMedicineAssisted({
          consentGranted: true,
          images: [{ base64: smallJpegBase64, mimeType: 'image/jpeg' }],
        }),
      ).rejects.toMatchObject({
        statusCode: 504,
        code: 'AI_TIMEOUT',
      });
      expect(mockTimeout).toHaveBeenCalledTimes(1);
      expect(medCreateSpy).not.toHaveBeenCalled();
    });
  });

  /* ------------------------------------------------------------------------ */
  /* 4. Deterministic Post-Gemini Pharmaceutical Validation                   */
  /* ------------------------------------------------------------------------ */

  describe('Deterministic validation rules', () => {
    it('rejects impossible calendar dates, PTR non-MRP prices, strength mcg-vs-mg conflicts, date-as-batch, and misclassified marketer', () => {
      const raw = buildValidGeminiExtraction({
        expiryDate: {
          value: {
            year: 2026,
            month: 2,
            day: 30, // impossible Feb 30
            precision: 'FULL_DATE',
            normalized: '2026-02-30',
            rawText: '30/02/2026',
          },
          supportingText: 'EXP 30/02/2026',
          sourceImageIndex: 0,
          certainty: 'CLEAR',
          ambiguityNote: null,
        },
        strength: {
          value: {
            displayText: '500 mcg',
            components: [
              {
                amount: 500,
                unit: 'MG', // dangerous 1000x conflict with rawUnit 'mcg'
                rawUnit: 'mcg',
                perAmount: null,
                perUnit: null,
                rawPerUnit: null,
                formatted: '500 mcg',
              },
            ],
          },
          supportingText: '500 mcg',
          sourceImageIndex: 0,
          certainty: 'CLEAR',
          ambiguityNote: null,
        },
        mrp: {
          value: {
            amount: 185.0,
            currency: 'INR',
            currencySymbol: '₹',
            priceBasis: 'PER_PACK',
            priceBasisText: null,
            formatted: '₹ 185.00',
          },
          supportingText: 'PTR ₹ 185.00',
          sourceImageIndex: 0,
          certainty: 'CLEAR',
          ambiguityNote: null,
        },
        batchNumber: {
          value: '04/2026',
          supportingText: '04/2026',
          sourceImageIndex: 0,
          certainty: 'CLEAR',
          ambiguityNote: null,
        },
        manufacturer: {
          value: 'Curiton Life Sciences',
          supportingText: 'Marketed by: Curiton Life Sciences',
          sourceImageIndex: 0,
          certainty: 'CLEAR',
          ambiguityNote: null,
        },
        marketer: {
          value: null,
          supportingText: null,
          sourceImageIndex: null,
          certainty: 'NOT_VISIBLE',
          ambiguityNote: null,
        },
      });

      const result = validateAiExtractionDeterministically(raw, 3);
      const codes = result.validationErrors.map((e) => e.code);

      expect(codes).toContain('EXPIRY_DATE_INVALID');
      expect(result.extracted.expiryDate.value).toBeNull();

      expect(codes).toContain('STRENGTH_UNIT_CONFLICT');
      expect(result.extracted.strength.value).toBeNull();

      expect(codes).toContain('NON_MRP_PRICE_REJECTED');
      expect(result.extracted.mrp.value).toBeNull();

      expect(codes).toContain('INVALID_BATCH_NUMBER');
      expect(result.extracted.batchNumber.value).toBeNull();

      expect(codes).toContain('MARKETER_MISCLASSIFIED_AS_MANUFACTURER');
      expect(result.extracted.manufacturer.value).toBeNull();
      expect(result.extracted.marketer.value).toBe('Curiton Life Sciences');
    });

    it('flags expiry preceding manufacturing date without inventing replacement dates', () => {
      const raw = buildValidGeminiExtraction({
        manufacturingDate: {
          value: {
            year: 2027,
            month: 6,
            day: null,
            precision: 'MONTH_YEAR',
            normalized: '2027-06',
            rawText: 'JUN 2027',
          },
          supportingText: 'MFG JUN 2027',
          sourceImageIndex: 0,
          certainty: 'CLEAR',
          ambiguityNote: null,
        },
        expiryDate: {
          value: {
            year: 2026,
            month: 5,
            day: null,
            precision: 'MONTH_YEAR',
            normalized: '2026-05',
            rawText: 'MAY 2026',
          },
          supportingText: 'EXP MAY 2026',
          sourceImageIndex: 0,
          certainty: 'CLEAR',
          ambiguityNote: null,
        },
      });

      const result = validateAiExtractionDeterministically(raw, 3);
      expect(result.validationErrors.map((e) => e.code)).toContain('EXPIRY_BEFORE_MANUFACTURING');
    });
  });
  /* ------------------------------------------------------------------------ */
  /* 6. Phase G.1 Prompt v1.1.0 Hardening & Deterministic Regression Tests    */
  /* ------------------------------------------------------------------------ */

  describe('Phase G.1: Prompt v1.1.0 dot-matrix, expiry protection & biological strength rules', () => {
    it('enforces prompt v1.1.0 safety instructions for dot-matrix overprints, expiry protection, independent MFG/MRP reading, Eq. to preservation, and biological strength completeness', () => {
      expect(MEDICINE_PACKAGING_PROMPT_VERSION).toBe('1.3.0');

      // 1. Unreadable expiry must not be inferred or calculated
      expect(MEDICINE_PACKAGING_SYSTEM_INSTRUCTION).toMatch(/NEVER calculate expiry date from manufacturing date/i);
      expect(MEDICINE_PACKAGING_SYSTEM_INSTRUCTION).toMatch(/NEVER assume a standard pharmaceutical shelf life/i);
      expect(MEDICINE_PACKAGING_SYSTEM_INSTRUCTION).toMatch(/NEVER substitute another date printed on the package/i);

      // 2. Manufacturing date read independently without inferring year from batch/expiry
      expect(MEDICINE_PACKAGING_SYSTEM_INSTRUCTION).toMatch(/NEVER infer the manufacturing year from batch-number patterns/i);

      // 3. Dot-matrix caution & ambiguous MRP/digit protection (never CLEAR)
      expect(MEDICINE_PACKAGING_SYSTEM_INSTRUCTION).toMatch(/HIGH-RISK DOT-MATRIX/i);
      expect(MEDICINE_PACKAGING_SYSTEM_INSTRUCTION).toMatch(/NEVER label that field certainty="CLEAR"/i);
      expect(MEDICINE_PACKAGING_SYSTEM_INSTRUCTION).toMatch(/Strictly ignore PTR, PTS, purchase price\/rate, trade discounts, GST/i);

      // 4. Every ingredient biological strength represented in structured strength output
      expect(MEDICINE_PACKAGING_SYSTEM_INSTRUCTION).toMatch(/EVERY active ingredient listed in "ingredients\[\]" that has a printed strength MUST also be represented/i);
      expect(MEDICINE_PACKAGING_SYSTEM_INSTRUCTION).toMatch(/million spores/i);
      expect(MEDICINE_PACKAGING_SYSTEM_INSTRUCTION).toMatch(/CFU/i);

      // 5. Existing Eq. to relationships & high-contrast extraction rules remain intact
      expect(MEDICINE_PACKAGING_SYSTEM_INSTRUCTION).toMatch(/Potassium Clavulanate Diluted I\.P\. Eq\. to Clavulanic Acid 125 mg/i);
      expect(MEDICINE_PACKAGING_SYSTEM_INSTRUCTION).toMatch(/manufacturer into "manufacturer" and marketer into "marketer" separately/i);
    });

    it('accepts v1.1.0 schema-compatible output with UNREADABLE null expiry, complete 3-component biological strength, and flags omitted biological strength deterministically', () => {
      const completePrimeclav = buildValidGeminiExtraction({
        expiryDate: {
          value: null,
          supportingText: '0?/2028',
          sourceImageIndex: 2,
          certainty: 'UNREADABLE',
          ambiguityNote: 'Second month digit of dot-matrix expiry is degraded and cannot be read reliably.',
        },
        ambiguities: [
          {
            field: 'expiryDate',
            reason: 'Degraded dot-matrix expiry month digit',
            candidates: ['03/2028', '06/2028', '08/2028'],
          },
        ],
      });

      const parsed = geminiRawExtractionResponseSchema.safeParse(completePrimeclav);
      expect(parsed.success).toBe(true);

      const validated = validateAiExtractionDeterministically(completePrimeclav, 3);
      expect(validated.extracted.expiryDate.value).toBeNull();
      expect(validated.extracted.expiryDate.certainty).toBe('UNREADABLE');
      expect(validated.extracted.strength.value?.components).toHaveLength(3);
      expect(validated.extracted.ingredients).toHaveLength(3);
      expect(validated.validationErrors).toHaveLength(0);
      expect(validated.status).toBe('AMBIGUOUS');

      // Deterministic check catches if a biological strength (60 million spores) is dropped from strength.components[]
      const omittedBioStrength = buildValidGeminiExtraction({
        strength: {
          value: {
            displayText: '500 mg / 125 mg',
            components: [
              {
                amount: 500,
                unit: 'MG',
                rawUnit: 'mg',
                perAmount: null,
                perUnit: null,
                rawPerUnit: null,
                formatted: '500 mg',
              },
              {
                amount: 125,
                unit: 'MG',
                rawUnit: 'mg',
                perAmount: null,
                perUnit: null,
                rawPerUnit: null,
                formatted: '125 mg',
              },
            ],
          },
          supportingText: '500 mg / 125 mg',
          sourceImageIndex: 1,
          certainty: 'CLEAR',
          ambiguityNote: null,
        },
      });
      const omittedValidated = validateAiExtractionDeterministically(omittedBioStrength, 3);
      expect(
        omittedValidated.validationErrors.some(
          (e) => e.code === 'STRENGTH_BIOLOGICAL_COMPONENT_OMITTED',
        ),
      ).toBe(true);

      // Deterministic check rejects non-null expiry value if model marked UNREADABLE
      const leakedUnreadableExpiry = buildValidGeminiExtraction({
        expiryDate: {
          value: {
            year: 2026,
            month: 6,
            day: null,
            precision: 'MONTH_YEAR',
            normalized: '2026-06',
            rawText: '06 2026',
          },
          supportingText: '06 2026',
          sourceImageIndex: 2,
          certainty: 'UNREADABLE',
          ambiguityNote: 'Faint dot matrix',
        },
      });
      const rejectedExpiry = validateAiExtractionDeterministically(leakedUnreadableExpiry, 3);
      expect(rejectedExpiry.extracted.expiryDate.value).toBeNull();
      expect(
        rejectedExpiry.validationErrors.some((e) => e.code === 'VALUE_REJECTED_BY_CERTAINTY'),
      ).toBe(true);
    });
  });
});
