import type { Request, Response } from 'express';
import type { CreateDistributorInput, ListDistributorsInput } from './distributor.schemas.js';
import { createDistributor, listDistributors } from './distributor.service.js';

export const listDistributorsController = async (
  request: Request,
  response: Response,
): Promise<void> => {
  const query = (request.validatedQuery ?? request.query) as unknown as ListDistributorsInput;
  const distributors = await listDistributors(query);
  response.status(200).json({ distributors });
};

export const createDistributorController = async (
  request: Request<unknown, unknown, CreateDistributorInput>,
  response: Response,
): Promise<void> => {
  const distributor = await createDistributor(request.body);
  response.status(201).json({ distributor });
};
