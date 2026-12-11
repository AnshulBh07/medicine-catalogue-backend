import sharp from 'sharp';
import { AppError } from '../../common/errors/app-error.js';

export const MAX_ASSISTED_OCR_IMAGES = 4;
export const MAX_ASSISTED_OCR_TOTAL_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB total decoded image payload
export const MAX_ASSISTED_OCR_REQUEST_BODY_BYTES = 15 * 1024 * 1024; // Accommodates <= 10 MB base64 images + OCR text
export const MAX_DECODED_IMAGE_DIMENSION = 12_000;
export const MAX_DECODED_IMAGE_PIXELS = 40_000_000; // 40 MP memory protection cap
export const TARGET_PREPROCESSED_MAX_DIMENSION = 1280;
export const TARGET_PREPROCESSED_JPEG_QUALITY = 80;

export const ALLOWED_ASSISTED_IMAGE_MIME_TYPES = [
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
] as const;

export type AllowedAssistedImageMimeType = (typeof ALLOWED_ASSISTED_IMAGE_MIME_TYPES)[number];

type DetectedImageFormat = 'jpeg' | 'png' | 'webp' | 'heif';

export interface IncomingAssistedImage {
  base64: string;
  mimeType: string;
  label?: string;
}

export interface PreprocessedAssistedImage {
  index: number;
  label?: string;
  mimeType: 'image/jpeg';
  base64Data: string;
  originalBytes: number;
  processedBytes: number;
  originalWidth: number;
  originalHeight: number;
  processedWidth: number;
  processedHeight: number;
}

const MIME_TO_EXPECTED_FORMAT: Record<AllowedAssistedImageMimeType, DetectedImageFormat> = {
  'image/jpeg': 'jpeg',
  'image/jpg': 'jpeg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heif',
  'image/heif': 'heif',
};

const HEIF_BRANDS = new Set([
  'heic',
  'heix',
  'hevc',
  'hevx',
  'heim',
  'heis',
  'mif1',
  'msf1',
]);

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export function isAllowedAssistedImageMimeType(
  mimeType: string,
): mimeType is AllowedAssistedImageMimeType {
  return (ALLOWED_ASSISTED_IMAGE_MIME_TYPES as readonly string[]).includes(
    mimeType.trim().toLowerCase(),
  );
}

/**
 * Inspects actual binary magic bytes rather than trusting the client-supplied MIME type.
 */
export function detectImageFormatFromMagicBytes(buf: Buffer): DetectedImageFormat | null {
  if (buf.length < 12) {
    return null;
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png';
  }

  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'webp';
  }

  // HEIC / HEIF ISO BMFF container: ....ftyp<brand>
  if (
    buf[4] === 0x66 &&
    buf[5] === 0x74 &&
    buf[6] === 0x79 &&
    buf[7] === 0x70
  ) {
    const brand = buf.subarray(8, 12).toString('ascii').toLowerCase();
    if (HEIF_BRANDS.has(brand)) {
      return 'heif';
    }
  }

  return null;
}

function decodeBase64Image(
  rawBase64: string,
  suppliedMimeType: AllowedAssistedImageMimeType,
  imageIndex: number,
): Buffer {
  const trimmed = rawBase64.trim();

  // Reject URLs or non-base64 references explicitly
  if (/^(?:https?|file|ftp|content):\/\//i.test(trimmed)) {
    throw new AppError(
      400,
      'INVALID_IMAGE_CONTENT',
      `Image ${imageIndex + 1} must be provided as base64 image data, not a URL.`,
    );
  }

  let payload = trimmed;
  const dataUriMatch = trimmed.match(/^data:([^;]+);base64,(.*)$/is);
  if (dataUriMatch) {
    const dataUriMime = dataUriMatch[1]?.trim().toLowerCase() ?? '';
    if (!isAllowedAssistedImageMimeType(dataUriMime)) {
      throw new AppError(
        400,
        'UNSUPPORTED_IMAGE_MIME_TYPE',
        `Image ${imageIndex + 1} has an unsupported MIME type.`,
      );
    }
    if (MIME_TO_EXPECTED_FORMAT[dataUriMime] !== MIME_TO_EXPECTED_FORMAT[suppliedMimeType]) {
      throw new AppError(
        400,
        'INVALID_IMAGE_CONTENT',
        `Image ${imageIndex + 1} data URI MIME type does not match the declared MIME type.`,
      );
    }
    payload = dataUriMatch[2] ?? '';
  }

  const compact = payload.replace(/\s+/g, '');
  if (compact.length === 0 || compact.length % 4 !== 0 || !BASE64_PATTERN.test(compact)) {
    throw new AppError(
      400,
      'INVALID_IMAGE_CONTENT',
      `Image ${imageIndex + 1} contains invalid base64 image data.`,
    );
  }

  // Fast upper-bound byte estimate before allocating large buffers
  const estimatedBytes = Math.floor((compact.length * 3) / 4);
  if (estimatedBytes > MAX_ASSISTED_OCR_TOTAL_IMAGE_BYTES) {
    throw new AppError(
      413,
      'PAYLOAD_TOO_LARGE',
      'Total incoming image payload exceeds the 10 MB limit.',
    );
  }

  const buffer = Buffer.from(compact, 'base64');
  if (buffer.length === 0) {
    throw new AppError(
      400,
      'INVALID_IMAGE_CONTENT',
      `Image ${imageIndex + 1} decoded to an empty buffer.`,
    );
  }

  return buffer;
}

/**
 * Validates and preprocesses 1..4 medicine packaging images strictly in memory:
 * - Enforces image count, allowed MIME types, total decoded byte cap (10 MB),
 *   magic-byte verification, and decoded dimension/pixel limits.
 * - Auto-orients via EXIF, resizes to max 1280px preserving aspect ratio
 *   without enlargement, and encodes to JPEG at 80% quality.
 * - Never writes to disk, Cloudflare R2, or PostgreSQL; clears intermediate buffers.
 */
export interface PreprocessImageOptions {
  maxDimension?: number;
  jpegQuality?: number;
}

export async function preprocessAssistedOcrImages(
  images: readonly IncomingAssistedImage[],
  options?: PreprocessImageOptions,
): Promise<PreprocessedAssistedImage[]> {
  const maxDimension = options?.maxDimension ?? TARGET_PREPROCESSED_MAX_DIMENSION;
  const jpegQuality = options?.jpegQuality ?? TARGET_PREPROCESSED_JPEG_QUALITY;
  if (!Array.isArray(images) || images.length === 0) {
    throw new AppError(400, 'VALIDATION_ERROR', 'At least one packaging image is required.');
  }

  if (images.length > MAX_ASSISTED_OCR_IMAGES) {
    throw new AppError(
      400,
      'TOO_MANY_IMAGES',
      `A maximum of ${MAX_ASSISTED_OCR_IMAGES} images is allowed per extraction request.`,
    );
  }

  const decodedItems: Array<{
    index: number;
    label?: string;
    expectedFormat: DetectedImageFormat;
    buffer: Buffer;
  }> = [];

  let totalDecodedBytes = 0;

  try {
    // Phase 1: Validate MIME, decode base64, enforce total 10 MB cap, and check magic bytes
    for (let i = 0; i < images.length; i += 1) {
      const item = images[i];
      const normalizedMime = item.mimeType.trim().toLowerCase();
      if (!isAllowedAssistedImageMimeType(normalizedMime)) {
        throw new AppError(
          400,
          'UNSUPPORTED_IMAGE_MIME_TYPE',
          `Image ${i + 1} has an unsupported MIME type. Allowed formats: JPEG, PNG, WebP, HEIC, HEIF.`,
        );
      }

      const buffer = decodeBase64Image(item.base64, normalizedMime, i);
      totalDecodedBytes += buffer.length;

      if (totalDecodedBytes > MAX_ASSISTED_OCR_TOTAL_IMAGE_BYTES) {
        buffer.fill(0);
        throw new AppError(
          413,
          'PAYLOAD_TOO_LARGE',
          'Total incoming image payload exceeds the 10 MB limit.',
        );
      }

      const detectedFormat = detectImageFormatFromMagicBytes(buffer);
      const expectedFormat = MIME_TO_EXPECTED_FORMAT[normalizedMime];

      if (!detectedFormat) {
        buffer.fill(0);
        throw new AppError(
          400,
          'INVALID_IMAGE_CONTENT',
          `Image ${i + 1} content is not a valid supported image file.`,
        );
      }

      if (detectedFormat !== expectedFormat) {
        buffer.fill(0);
        throw new AppError(
          400,
          'INVALID_IMAGE_CONTENT',
          `Image ${i + 1} content does not match its declared MIME type.`,
        );
      }

      decodedItems.push({
        index: i,
        label: item.label,
        expectedFormat,
        buffer,
      });
    }

    // Phase 2: Inspect metadata, enforce pixel/dimension bounds, orient, resize, and JPEG encode
    const processedResults: PreprocessedAssistedImage[] = [];

    for (const decoded of decodedItems) {
      let processedBuffer: Buffer | null = null;
      try {
        const metadata = await sharp(decoded.buffer, {
          limitInputPixels: MAX_DECODED_IMAGE_PIXELS,
          failOn: 'error',
        }).metadata();

        const sharpFormat = metadata.format;
        const formatMatches =
          (decoded.expectedFormat === 'jpeg' && sharpFormat === 'jpeg') ||
          (decoded.expectedFormat === 'png' && sharpFormat === 'png') ||
          (decoded.expectedFormat === 'webp' && sharpFormat === 'webp') ||
          (decoded.expectedFormat === 'heif' && sharpFormat === 'heif');

        if (!formatMatches) {
          throw new AppError(
            400,
            'INVALID_IMAGE_CONTENT',
            `Image ${decoded.index + 1} could not be verified as a valid ${decoded.expectedFormat.toUpperCase()} image.`,
          );
        }

        const originalWidth = metadata.width ?? 0;
        const originalHeight = metadata.height ?? 0;
        if (originalWidth <= 0 || originalHeight <= 0) {
          throw new AppError(
            400,
            'INVALID_IMAGE_CONTENT',
            `Image ${decoded.index + 1} has invalid dimensions.`,
          );
        }

        if (
          originalWidth > MAX_DECODED_IMAGE_DIMENSION ||
          originalHeight > MAX_DECODED_IMAGE_DIMENSION ||
          originalWidth * originalHeight > MAX_DECODED_IMAGE_PIXELS
        ) {
          throw new AppError(
            400,
            'IMAGE_DIMENSIONS_EXCEEDED',
            `Image ${decoded.index + 1} exceeds the maximum allowed dimensions or pixel count.`,
          );
        }

        const output = await sharp(decoded.buffer, {
          limitInputPixels: MAX_DECODED_IMAGE_PIXELS,
          failOn: 'error',
        })
          .rotate()
          .resize({
            width: maxDimension,
            height: maxDimension,
            fit: 'inside',
            withoutEnlargement: true,
          })
          .jpeg({ quality: jpegQuality })
          .toBuffer({ resolveWithObject: true });

        processedBuffer = output.data;

        processedResults.push({
          index: decoded.index,
          label: decoded.label,
          mimeType: 'image/jpeg',
          base64Data: processedBuffer.toString('base64'),
          originalBytes: decoded.buffer.length,
          processedBytes: processedBuffer.length,
          originalWidth,
          originalHeight,
          processedWidth: output.info.width,
          processedHeight: output.info.height,
        });
      } catch (error: unknown) {
        if (error instanceof AppError) {
          throw error;
        }
        const message = error instanceof Error ? error.message.toLowerCase() : '';
        if (message.includes('pixel limit') || message.includes('exceeds')) {
          throw new AppError(
            400,
            'IMAGE_DIMENSIONS_EXCEEDED',
            `Image ${decoded.index + 1} exceeds the maximum allowed pixel count.`,
          );
        }
        throw new AppError(
          422,
          'IMAGE_PREPROCESSING_FAILED',
          `Image ${decoded.index + 1} could not be preprocessed for AI extraction.`,
        );
      } finally {
        if (processedBuffer) {
          processedBuffer.fill(0);
          processedBuffer = null;
        }
      }
    }

    return processedResults;
  } finally {
    // Release raw incoming decoded image buffers immediately
    for (const item of decodedItems) {
      item.buffer.fill(0);
    }
  }
}
