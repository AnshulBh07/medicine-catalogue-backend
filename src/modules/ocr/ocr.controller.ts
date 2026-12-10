import type { Request, Response } from 'express';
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
  const abortController = new AbortController();
  const handleDisconnect = () => {
    if (!response.writableEnded) {
      abortController.abort();
    }
  };
  request.once('aborted', handleDisconnect);
  response.once('close', handleDisconnect);

  try {
    const result = await extractMedicineAssisted(request.body, {
      signal: abortController.signal,
    });
    if (!response.writableEnded) {
      response.status(200).json(result);
    }
  } finally {
    request.off('aborted', handleDisconnect);
    response.off('close', handleDisconnect);
  }
};
