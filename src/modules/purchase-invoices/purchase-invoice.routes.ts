import { Router, type NextFunction, type Request, type Response } from 'express';
import { AppError } from '../../common/errors/app-error.js';
import { authenticate } from '../../middleware/auth.middleware.js';
import { requireRole } from '../../middleware/role.middleware.js';
import { validateBody } from '../../middleware/validate.middleware.js';
import { MAX_ASSISTED_OCR_REQUEST_BODY_BYTES } from '../ocr/ocr-image-preprocess.service.js';
import {
  confirmPurchaseInvoiceController,
  extractPurchaseInvoiceController,
} from './purchase-invoice.controller.js';
import {
  confirmPurchaseInvoiceSchema,
  extractPurchaseInvoiceRequestSchema,
} from './purchase-invoice.schemas.js';

function enforceInvoicePayloadLimit(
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
          'Purchase invoice extraction payload exceeds the maximum allowed size.',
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
          'Purchase invoice extraction payload exceeds the maximum allowed size.',
        ),
      );
      return;
    }
  }

  next();
}

export const purchaseInvoicesRouter = Router();

// Strictly ADMIN-only: purchase invoices expose confidential purchase rates, trade discounts, and schemes
purchaseInvoicesRouter.use(authenticate, requireRole('ADMIN'));

purchaseInvoicesRouter.post(
  '/extract',
  enforceInvoicePayloadLimit,
  validateBody(extractPurchaseInvoiceRequestSchema),
  extractPurchaseInvoiceController,
);

purchaseInvoicesRouter.post(
  '/confirm',
  validateBody(confirmPurchaseInvoiceSchema),
  confirmPurchaseInvoiceController,
);
