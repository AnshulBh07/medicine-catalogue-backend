import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { AppError } from '../../common/errors/app-error.js';
import { logger } from '../../lib/logger.js';
import type { ExtractAssistedRequestInput } from './ocr-ai-extraction.schemas.js';
import { extractMedicineAssisted } from './ocr-ai-extraction.service.js';
import { resolveExtractedComposition } from './ocr-composition-resolver.service.js';
import type {
  MatchCatalogueInput,
  ResolveCompositionRequestInput,
  ScanMedicinePhotosInput,
} from './ocr.schemas.js';
import { matchCatalogueFromExtraction } from './ocr-matcher.service.js';
import { processMedicinePhotos } from './ocr.service.js';

const SAFE_CORRELATION_ID_REGEX = /^[A-Za-z0-9._-]{8,64}$/;

function resolveCorrelationId(request: Pick<Request, 'headers'>): string {
  const rawHeader = request.headers['x-request-id'];
  const candidate = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof candidate === 'string' && SAFE_CORRELATION_ID_REGEX.test(candidate.trim())) {
    return candidate.trim();
  }
  return crypto.randomUUID();
}

export const scanMedicinePhotosController = async (
  request: Request<unknown, unknown, ScanMedicinePhotosInput>,
  response: Response,
): Promise<void> => {
  const result = await processMedicinePhotos(request.body.images);
  response.status(200).json(result);
};

export const matchCatalogueController = async (
  request: Request<unknown, unknown, MatchCatalogueInput>,
  response: Response,
): Promise<void> => {
  const result = await matchCatalogueFromExtraction(request.body);
  response.status(200).json(result);
};

export const resolveCompositionController = async (
  request: Request<unknown, unknown, ResolveCompositionRequestInput>,
  response: Response,
): Promise<void> => {
  const result = await resolveExtractedComposition(request.body.ingredients);
  response.status(200).json(result);
};

export const extractAssistedController = async (
  request: Request<unknown, unknown, ExtractAssistedRequestInput>,
  response: Response,
): Promise<void> => {
  const correlationId = resolveCorrelationId(request);
  const startedAt = Date.now();
  const abortController = new AbortController();
  let clientDisconnected = false;

  const handleDisconnect = (disconnectEvent: 'request.aborted' | 'response.close') => () => {
    if (!response.writableEnded && !abortController.signal.aborted) {
      clientDisconnected = true;
      logger.warn(
        {
          event: 'ocr.request.client_disconnected',
          feature: 'OCR',
          correlationId,
          disconnectEvent,
          elapsedMs: Date.now() - startedAt,
          terminationReason: 'CLIENT_CANCELLED',
        },
        'Client disconnected during assisted OCR HTTP request before response completed',
      );
      abortController.abort();
    }
  };
  const onAborted = handleDisconnect('request.aborted');
  const onClose = handleDisconnect('response.close');
  request.once('aborted', onAborted);
  response.once('close', onClose);

  logger.info(
    {
      event: 'ocr.request.received',
      feature: 'OCR',
      correlationId,
      imageCount: request.body.images?.length ?? 0,
      hasLocalOcrText: Boolean(
        request.body.localOcrText?.trim() ||
          request.body.localOcrByImage?.some((t) => t.trim().length > 0),
      ),
    },
    'Received assisted OCR extraction request',
  );

  try {
    const result = await extractMedicineAssisted(request.body, {
      signal: abortController.signal,
      correlationId,
    });
    const totalDurationMs = Math.max(0, Date.now() - startedAt);
    logger.info(
      {
        event: 'ocr.request.completed',
        feature: 'OCR',
        correlationId,
        statusCode: 200,
        model: result.model,
        attempts: result.attempts,
        photosProcessed: result.photosProcessed,
        totalDurationMs,
        terminationReason: 'SUCCESS',
      },
      'Completed assisted OCR extraction HTTP request',
    );
    if (!response.writableEnded) {
      response.status(200).json(result);
    }
  } catch (error: unknown) {
    const totalDurationMs = Math.max(0, Date.now() - startedAt);
    const details =
      error instanceof AppError &&
      error.details &&
      typeof error.details === 'object' &&
      !Array.isArray(error.details)
        ? (error.details as Record<string, unknown>)
        : undefined;
    const terminationReason =
      typeof details?.terminationReason === 'string'
        ? details.terminationReason
        : clientDisconnected
          ? 'CLIENT_CANCELLED'
          : error instanceof AppError
            ? error.code
            : 'UNKNOWN_ERROR';

    logger.warn(
      {
        event: 'ocr.request.failed',
        feature: 'OCR',
        correlationId,
        statusCode: error instanceof AppError ? error.statusCode : 500,
        code: error instanceof AppError ? error.code : 'INTERNAL_SERVER_ERROR',
        category: typeof details?.category === 'string' ? details.category : undefined,
        clientDisconnected,
        totalDurationMs,
        terminationReason,
      },
      'Assisted OCR extraction HTTP request failed',
    );
    throw error;
  } finally {
    request.off('aborted', onAborted);
    response.off('close', onClose);
  }
};
