import { Router } from 'express';
import { authenticate } from '../../middleware/auth.middleware.js';
import { requireRole } from '../../middleware/role.middleware.js';
import { validateBody } from '../../middleware/validate.middleware.js';
import { researchMedicineController } from './medicine-research.controller.js';
import { medicineResearchRequestSchema } from './medicine-research.schemas.js';

export const medicineResearchRouter = Router();

medicineResearchRouter.post(
  '/lookup',
  authenticate,
  requireRole('ADMIN'),
  validateBody(medicineResearchRequestSchema),
  researchMedicineController,
);
