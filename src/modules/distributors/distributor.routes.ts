import { Router } from 'express';
import { authenticate } from '../../middleware/auth.middleware.js';
import { requireRole } from '../../middleware/role.middleware.js';
import { validateBody, validateQuery } from '../../middleware/validate.middleware.js';
import {
  createDistributorController,
  listDistributorsController,
} from './distributor.controller.js';
import { createDistributorSchema, listDistributorsSchema } from './distributor.schemas.js';

export const distributorsRouter = Router();

distributorsRouter.use(authenticate, requireRole('ADMIN'));
distributorsRouter.get('/', validateQuery(listDistributorsSchema), listDistributorsController);
distributorsRouter.post('/', validateBody(createDistributorSchema), createDistributorController);
