import type { Request, Response } from 'express';
import { AppError } from '../../common/errors/app-error.js';
import type {
  ConfirmPurchaseInvoiceInput,
  ExtractPurchaseInvoiceRequestInput,
} from './purchase-invoice.schemas.js';
import {
  confirmPurchaseInvoice,
  extractPurchaseInvoice,
} from './purchase-invoice.service.js';

export const extractPurchaseInvoiceController = async (
  request: Request<unknown, unknown, ExtractPurchaseInvoiceRequestInput>,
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
    const result = await extractPurchaseInvoice(request.body, {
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

export const confirmPurchaseInvoiceController = async (
  request: Request<unknown, unknown, ConfirmPurchaseInvoiceInput>,
  response: Response,
): Promise<void> => {
  const userId = request.auth?.userId;
  if (!userId) {
    throw new AppError(401, 'UNAUTHORIZED', 'Authentication is required');
  }
  const result = await confirmPurchaseInvoice(request.body, userId);
  response.status(201).json(result);
};
