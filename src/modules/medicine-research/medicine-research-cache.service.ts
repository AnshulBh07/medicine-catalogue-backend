import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ValidatedMedicineResearchResult } from './medicine-research-validation.js';
import type {
  CanonicalResearchIdentity,
  CanonicalResearchRoute,
} from './medicine-research-identity.js';
import type { AiMedicineForm } from '../ocr/ocr-ai-extraction.schemas.js';

export type ResearchCacheStatus = 'COMPLETE' | 'PARTIAL';
export type ResearchMatchScope = 'PRODUCT_SPECIFIC' | 'INGREDIENT_LEVEL';

export const DEFAULT_COMPLETE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const DEFAULT_PARTIAL_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const DEFAULT_MAX_CACHE_ENTRIES = 500;

export interface CachedMedicineResearchRecord {
  cacheKey: string;
  cacheVersion: string;
  canonicalIdentitySummary: string;
  dosageForm: AiMedicineForm | 'UNSPECIFIED';
  route: CanonicalResearchRoute;
  concentrationBasis: string | null;
  researchStatus: ResearchCacheStatus;
  researchScope: ResearchMatchScope;
  missingFields: string[];
  sourceUrls: string[];
  model: string;
  promptVersion: string;
  retrievedAt: string;
  cachedAt: string;
  expiresAt: string;
  research: ValidatedMedicineResearchResult;
}

export interface MedicineResearchCacheStore {
  get(
    cacheKey: string,
    expectedIdentity: CanonicalResearchIdentity,
    nowMs?: number,
    expectedPromptVersion?: string,
  ): Promise<CachedMedicineResearchRecord | null>;
  set(record: CachedMedicineResearchRecord): Promise<void>;
  delete(cacheKey: string): Promise<void>;
  clear(): Promise<void>;
  size(): Promise<number>;
}

interface CacheFileEnvelope {
  schemaVersion: number;
  entries: Record<string, CachedMedicineResearchRecord>;
}

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const DEFAULT_RESEARCH_CACHE_FILE_PATH = path.join(
  serverRoot,
  '.cache',
  'medicine-research-cache.json',
);

export function isCachedRecordCompatibleWithIdentity(
  record: CachedMedicineResearchRecord,
  identity: CanonicalResearchIdentity,
  expectedPromptVersion?: string,
): boolean {
  if (record.cacheKey !== identity.cacheKey) return false;
  if (record.cacheVersion !== identity.cacheVersion) return false;
  if (expectedPromptVersion && record.promptVersion !== expectedPromptVersion) return false;
  if (record.dosageForm !== identity.dosageForm) return false;
  if (record.route !== identity.route) return false;
  if ((record.concentrationBasis ?? null) !== (identity.concentrationBasis ?? null)) return false;
  return true;
}

/**
 * Persistent JSON file-backed cache store with atomic rename writes, TTL expiration,
 * formulation-compatibility guards, and bounded LRU/age pruning.
 *
 * Survives backend restarts with zero Prisma schema changes or unapproved migrations.
 */
export class FileBackedMedicineResearchCacheStore implements MedicineResearchCacheStore {
  private readonly filePath: string;
  private readonly maxEntries: number;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options?: { filePath?: string; maxEntries?: number }) {
    this.filePath =
      options?.filePath ??
      process.env.RESEARCH_CACHE_FILE?.trim() ??
      DEFAULT_RESEARCH_CACHE_FILE_PATH;
    this.maxEntries = options?.maxEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
  }

  private async readEnvelope(): Promise<CacheFileEnvelope> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<CacheFileEnvelope>;
      if (
        parsed &&
        parsed.schemaVersion === 1 &&
        parsed.entries &&
        typeof parsed.entries === 'object' &&
        !Array.isArray(parsed.entries)
      ) {
        return {
          schemaVersion: 1,
          entries: parsed.entries,
        };
      }
      return { schemaVersion: 1, entries: {} };
    } catch {
      return { schemaVersion: 1, entries: {} };
    }
  }

  private async writeEnvelopeAtomic(envelope: CacheFileEnvelope): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(envelope, null, 2), 'utf8');
    await fs.rename(tmpPath, this.filePath);
  }

  private enqueueWrite(task: () => Promise<void>): Promise<void> {
    const next = this.writeChain.then(task, task);
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  public async get(
    cacheKey: string,
    expectedIdentity: CanonicalResearchIdentity,
    nowMs: number = Date.now(),
    expectedPromptVersion?: string,
  ): Promise<CachedMedicineResearchRecord | null> {
    const envelope = await this.readEnvelope();
    const record = envelope.entries[cacheKey];
    if (!record) {
      return null;
    }

    const expiresAtMs = Date.parse(record.expiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
      // Expired entry — trigger refresh and prune asynchronously
      await this.delete(cacheKey);
      return null;
    }

    if (!isCachedRecordCompatibleWithIdentity(record, expectedIdentity, expectedPromptVersion)) {
      return null;
    }

    return record;
  }

  public async set(record: CachedMedicineResearchRecord): Promise<void> {
    await this.enqueueWrite(async () => {
      const envelope = await this.readEnvelope();
      const nowMs = Date.now();

      // Prune expired entries first
      for (const [k, v] of Object.entries(envelope.entries)) {
        const exp = Date.parse(v.expiresAt);
        if (!Number.isFinite(exp) || exp <= nowMs) {
          delete envelope.entries[k];
        }
      }

      envelope.entries[record.cacheKey] = record;

      // Enforce bounded cache size by evicting oldest cachedAt entries
      const keys = Object.keys(envelope.entries);
      if (keys.length > this.maxEntries) {
        const sorted = keys.sort((a, b) => {
          const ta = Date.parse(envelope.entries[a]?.cachedAt ?? '') || 0;
          const tb = Date.parse(envelope.entries[b]?.cachedAt ?? '') || 0;
          return ta - tb;
        });
        const toRemove = sorted.slice(0, keys.length - this.maxEntries);
        for (const k of toRemove) {
          delete envelope.entries[k];
        }
      }

      await this.writeEnvelopeAtomic(envelope);
    });
  }

  public async delete(cacheKey: string): Promise<void> {
    await this.enqueueWrite(async () => {
      const envelope = await this.readEnvelope();
      if (cacheKey in envelope.entries) {
        delete envelope.entries[cacheKey];
        await this.writeEnvelopeAtomic(envelope);
      }
    });
  }

  public async clear(): Promise<void> {
    await this.enqueueWrite(async () => {
      await this.writeEnvelopeAtomic({ schemaVersion: 1, entries: {} });
    });
  }

  public async size(): Promise<number> {
    const envelope = await this.readEnvelope();
    return Object.keys(envelope.entries).length;
  }
}

export const defaultMedicineResearchCacheStore = new FileBackedMedicineResearchCacheStore();
