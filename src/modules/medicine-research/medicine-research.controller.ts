import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { AppError } from '../../common/errors/app-error.js';
import { logger } from '../../lib/logger.js';
import type { MedicineResearchRequestInput } from './medicine-research.schemas.js';
import { researchMedicineInfo } from './medicine-research.service.js';

const SAFE_CORRELATION_ID_REGEX = /^[A-Za-z0-9._-]{8,64}$/;

function resolveCorrelationId(request: Pick<Request, 'headers'>): string {
  const rawHeader = request.headers['x-request-id'];
  const candidate = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof candidate === 'string' && SAFE_CORRELATION_ID_REGEX.test(candidate.trim())) {
    return candidate.trim();
  }
  return crypto.randomUUID();
}

export const researchMedicineController = async (
  request: Request<unknown, unknown, MedicineResearchRequestInput>,
  response: Response,
): Promise<void> => {
  const correlationId = resolveCorrelationId(request);
  const startedAt = Date.now();
  const receivedAt = new Date(startedAt).toISOString();
  const abortController = new AbortController();
  let clientDisconnected = false;

  const handleAborted = () => {
    if (!response.writableEnded && !abortController.signal.aborted) {
      clientDisconnected = true;
      logger.warn(
        {
          event: 'medicine_research.request.client_disconnected',
          correlationId,
          disconnectEvent: 'request.aborted',
          elapsedMs: Date.now() - startedAt,
          terminationReason: 'CLIENT_CANCELLED',
        },
        'Client aborted medicine research HTTP request before response completed',
      );
      abortController.abort();
    }
  };

  const handleClose = () => {
    if (!response.writableEnded && !abortController.signal.aborted) {
      clientDisconnected = true;
      logger.warn(
        {
          event: 'medicine_research.request.client_disconnected',
          correlationId,
          disconnectEvent: 'response.close',
          elapsedMs: Date.now() - startedAt,
          terminationReason: 'CLIENT_CANCELLED',
        },
        'Client or proxy closed medicine research HTTP connection before response completed',
      );
      abortController.abort();
    }
  };

  request.once('aborted', handleAborted);
  response.once('close', handleClose);

  logger.info(
    {
      event: 'medicine_research.request.received',
      correlationId,
      receivedAt,
      saltCount: request.body.salts?.length ?? 0,
      hasBrandName: Boolean(request.body.brandName?.trim()),
      dosageForm: request.body.dosageForm ?? null,
      bypassCache: Boolean(request.body.bypassCache),
    },
    'Received medicine research lookup request',
  );

  try {
    const result = await researchMedicineInfo(request.body, {
      signal: abortController.signal,
      correlationId,
      receivedAt,
    });
    const totalDurationMs = Math.max(0, Date.now() - startedAt);
    logger.info(
      {
        event: 'medicine_research.request.completed',
        correlationId,
        receivedAt,
        statusCode: 200,
        cacheHit: result.cache.hit,
        model: result.model,
        attempts: result.attempts,
        totalDurationMs,
        terminationReason: result.cache.hit ? 'CACHE_HIT' : 'SUCCESS',
      },
      'Completed medicine research lookup HTTP request',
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
        event: 'medicine_research.request.failed',
        correlationId,
        receivedAt,
        statusCode: error instanceof AppError ? error.statusCode : 500,
        code: error instanceof AppError ? error.code : 'INTERNAL_SERVER_ERROR',
        category: typeof details?.category === 'string' ? details.category : undefined,
        clientDisconnected,
        totalDurationMs,
        terminationReason,
      },
      'Medicine research lookup HTTP request failed',
    );
    throw error;
  } finally {
    request.off('aborted', handleAborted);
    response.off('close', handleClose);
  }
};
