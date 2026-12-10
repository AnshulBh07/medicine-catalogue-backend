import type { Request, Response } from 'express';
import type { MedicineResearchRequestInput } from './medicine-research.schemas.js';
import { researchMedicineInfo } from './medicine-research.service.js';

export const researchMedicineController = async (
  request: Request<unknown, unknown, MedicineResearchRequestInput>,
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
    const result = await researchMedicineInfo(request.body, {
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
