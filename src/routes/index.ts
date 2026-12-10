import { Router } from 'express';
import { prisma } from '../lib/prisma.js';
import { authRouter } from '../modules/auth/auth.routes.js';
import { usersRouter } from '../modules/users/user.routes.js';
import { saltsRouter } from '../modules/salts/salt.routes.js';
import { compositionSaltsRouter } from '../modules/composition-salts/composition-salt.routes.js';
import { compositionsRouter } from '../modules/compositions/composition.routes.js';
import { medicinesRouter } from '../modules/medicines/medicine.routes.js';
import { batchesRouter } from '../modules/batches/batch.routes.js';
import {
  batchCommercialDetailsRouter,
  commercialDetailsRouter,
} from '../modules/commercial-details/commercial-details.routes.js';
import { mrsRouter } from '../modules/mrs/mr.routes.js';
import { manufacturersRouter } from '../modules/manufacturers/manufacturer.routes.js';
import { uploadsRouter } from '../modules/uploads/upload.routes.js';
import { ocrRouter } from '../modules/ocr/ocr.routes.js';
import { distributorsRouter } from '../modules/distributors/distributor.routes.js';
import { purchaseInvoicesRouter } from '../modules/purchase-invoices/purchase-invoice.routes.js';
import { medicineResearchRouter } from '../modules/medicine-research/medicine-research.routes.js';
import { attendanceRouter } from '../modules/attendance/attendance.routes.js';
import { shortagesRouter } from '../modules/shortages/shortage.routes.js';
import { dealsRouter } from '../modules/deals/deal.routes.js';
import { notificationsRouter } from '../modules/notifications/notification.routes.js';
import { medicineAlternativesRouter } from '../modules/medicine-alternatives/medicine-alternative.routes.js';

export const router = Router();

router.use('/auth', authRouter);
router.use('/users', usersRouter);
router.use('/attendance', attendanceRouter);
router.use('/shortages', shortagesRouter);
router.use('/deals', dealsRouter);
router.use('/notifications', notificationsRouter);
router.use('/medicine-alternatives', medicineAlternativesRouter);
router.use('/salts', saltsRouter);
router.use('/composition-salts', compositionSaltsRouter);
router.use('/compositions', compositionsRouter);
router.use('/medicines', medicinesRouter);
router.use('/batches', batchesRouter);
router.use('/batches', batchCommercialDetailsRouter);
router.use('/medicines', commercialDetailsRouter);
router.use('/mrs', mrsRouter);
router.use('/manufacturers', manufacturersRouter);
router.use('/uploads', uploadsRouter);
router.use('/ocr', ocrRouter);
router.use('/distributors', distributorsRouter);
router.use('/purchase-invoices', purchaseInvoicesRouter);
router.use('/medicine-research', medicineResearchRouter);

const HEALTH_CHECK_TIMEOUT_MS = 3000;

router.get('/health', async (_request, response) => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      prisma.$queryRaw`SELECT 1`,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Health check timed out')), HEALTH_CHECK_TIMEOUT_MS);
      }),
    ]);

    response.status(200).json({
      status: 'ok',
      api: 'ok',
      database: 'reachable',
    });
  } catch {
    response.status(503).json({
      status: 'degraded',
      api: 'ok',
      database: 'unreachable',
    });
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
});
