import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client/index';
import { Pool } from 'pg';
import { env } from '../config/env.js';
import { logger } from './logger.js';

const databaseUrl = new URL(env.DATABASE_URL);
const pool = new Pool({
  connectionString: env.DATABASE_URL,
  connectionTimeoutMillis: 10_000,
  idleTimeoutMillis: 30_000,
  max: 15,
});

pool.on('error', (err: Error) => {
  logger.error({ err }, 'Unexpected idle PostgreSQL pool client error');
});

const adapter = new PrismaPg(
  pool,
  databaseUrl.searchParams.get('schema')
    ? { schema: databaseUrl.searchParams.get('schema') ?? undefined }
    : undefined,
);

export const prisma = new PrismaClient({ adapter });
