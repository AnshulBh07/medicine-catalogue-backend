import { Router, type NextFunction, type Request, type Response } from 'express';
import { AppError } from '../../common/errors/app-error.js';
import { authenticate } from '../../middleware/auth.middleware.js';
import { validateBody } from '../../middleware/validate.middleware.js';
import {
  extractAssistedController,
  matchCatalogueController,
  resolveCompositionController,
  scanMedicinePhotosController,
} from './ocr.controller.js';
import { extractAssistedRequestSchema } from './ocr-ai-extraction.schemas.js';
import { MAX_ASSISTED_OCR_REQUEST_BODY_BYTES } from './ocr-image-preprocess.service.js';
import {
  matchCatalogueSchema,
  resolveCompositionRequestSchema,
  scanMedicinePhotosSchema,
} from './ocr.schemas.js';

const MAX_MATCH_CATALOGUE_PAYLOAD_BYTES = 32 * 1024; // 32 KB — structured text only, never images
const MAX_CONCURRENT_MATCH_REQUESTS = 16;
let inFlightMatchRequests = 0;

function enforceAssistedExtractionPayloadLimit(
  request: Request,
  _response: Response,
  next: NextFunction,
): void {
  const contentLengthHeader = request.get('content-length');
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader);
    if (
      Number.isFinite(declaredBytes) &&
      declaredBytes > MAX_ASSISTED_OCR_REQUEST_BODY_BYTES
    ) {
      next(
        new AppError(
          413,
          'PAYLOAD_TOO_LARGE',
          'Assisted extraction request payload exceeds the maximum allowed size.',
        ),
      );
      return;
    }
  }

  if (request.body !== undefined) {
    const serializedSize = Buffer.byteLength(JSON.stringify(request.body), 'utf8');
    if (serializedSize > MAX_ASSISTED_OCR_REQUEST_BODY_BYTES) {
      next(
        new AppError(
          413,
          'PAYLOAD_TOO_LARGE',
          'Assisted extraction request payload exceeds the maximum allowed size.',
        ),
      );
      return;
    }
  }

  next();
}

function enforceMatchPayloadLimit(
  request: Request,
  _response: Response,
  next: NextFunction,
): void {
  const contentLengthHeader = request.get('content-length');
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_MATCH_CATALOGUE_PAYLOAD_BYTES) {
      next(
        new AppError(
          413,
          'PAYLOAD_TOO_LARGE',
          'Catalogue matching payload exceeds the 32 KB structured-text limit.',
        ),
      );
      return;
    }
  }

  if (request.body !== undefined) {
    const serializedSize = Buffer.byteLength(JSON.stringify(request.body), 'utf8');
    if (serializedSize > MAX_MATCH_CATALOGUE_PAYLOAD_BYTES) {
      next(
        new AppError(
          413,
          'PAYLOAD_TOO_LARGE',
          'Catalogue matching payload exceeds the 32 KB structured-text limit.',
        ),
      );
      return;
    }
  }

  next();
}

function enforceMatchConcurrencyLimit(
  _request: Request,
  response: Response,
  next: NextFunction,
): void {
  if (inFlightMatchRequests >= MAX_CONCURRENT_MATCH_REQUESTS) {
    next(
      new AppError(
        503,
        'SERVICE_BUSY',
        'Catalogue matching is temporarily busy. Please retry shortly.',
      ),
    );
    return;
  }

  inFlightMatchRequests += 1;
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      inFlightMatchRequests = Math.max(0, inFlightMatchRequests - 1);
    }
  };

  response.once('finish', release);
  response.once('close', release);
  next();
}

export const ocrRouter = Router();

ocrRouter.post(
  '/scan-medicine',
  authenticate,
  validateBody(scanMedicinePhotosSchema),
  scanMedicinePhotosController,
);

ocrRouter.post(
  '/match-catalogue',
  authenticate,
  enforceMatchPayloadLimit,
  enforceMatchConcurrencyLimit,
  validateBody(matchCatalogueSchema),
  matchCatalogueController,
);

ocrRouter.post(
  '/resolve-composition',
  authenticate,
  enforceMatchPayloadLimit,
  validateBody(resolveCompositionRequestSchema),
  resolveCompositionController,
);

ocrRouter.post(
  '/extract-assisted',
  authenticate,
  enforceAssistedExtractionPayloadLimit,
  validateBody(extractAssistedRequestSchema),
  extractAssistedController,
);
