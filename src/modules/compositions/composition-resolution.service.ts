import { Prisma, type $Enums, type CompositionSalt } from '@prisma/client/index';
import { AppError } from '../../common/errors/app-error.js';
import { normalizeSaltName } from '../../common/salt.utils.js';
import {
  canonicalizeVerifiedSpelling,
  normalizeSaltNameForResolution,
} from '../ocr/ocr-composition-resolver.service.js';
import {
  formatCompositionDisplayText,
  formatSaltAmount,
  getCanonicalCompositionKey,
  type SaltStrengthItem,
} from './composition.utils.js';

export type BulkSaltInputItem = {
  saltId?: string;
  name?: string;
  saltName?: string;
  amount: number;
  unit: $Enums.CompositionSaltUnit;
};

export interface ResolvedSaltEntry {
  id: string;
  name: string;
  amount: number;
  unit: $Enums.CompositionSaltUnit;
  isNewlyCreated: boolean;
}

export interface BulkSaltResolutionOptions {
  /**
   * When true, falls back to verified pharmacopoeial spelling equivalents
   * (e.g. Amoxycillin <-> Amoxicillin) using at most a single active-salt fetch
   * per call (never inside a loop).
   */
  enableVerifiedSpellingMatch: boolean;
  /**
   * When true (composition.service behavior), supplying an unknown saltId throws
   * immediately instead of falling back to name resolution.
   */
  strictSaltIdLookup: boolean;
  /**
   * Caller-specific error code for inactive salt references.
   */
  inactiveSaltErrorCode: 'INACTIVE_SALT' | 'INACTIVE_SALT_REFERENCE';
  /**
   * Caller-specific error message builder for inactive salt references.
   */
  inactiveSaltMessage: (saltName: string) => string;
}

type SaltRef = { id: string; name: string; active: boolean };
type CompSaltRow = {
  id: string;
  saltId: string;
  amount: CompositionSalt['amount'];
  unit: $Enums.CompositionSaltUnit;
};

const compSaltLookupKey = (
  saltId: string,
  amount: number | string | Prisma.Decimal,
  unit: string,
): string => `${saltId}:${formatSaltAmount(amount)}:${unit.toUpperCase().trim()}`;

/**
 * Acquires PostgreSQL transaction-scoped advisory locks in deterministic sorted order
 * in a single database round-trip. Prevents concurrent duplicate Salt, CompositionSalt,
 * and Composition creation without requiring schema migrations or risking deadlocks.
 *
 * No-ops gracefully when running against lightweight unit-test mock transactions
 * that do not implement `$executeRaw`.
 */
export const acquireAdvisoryXactLocks = async (
  tx: Prisma.TransactionClient,
  rawKeys: readonly string[],
): Promise<void> => {
  if (rawKeys.length === 0) return;
  if (typeof (tx as unknown as { $executeRaw?: unknown }).$executeRaw !== 'function') {
    return;
  }

  const sortedUniqueKeys = Array.from(new Set(rawKeys)).sort();
  if (sortedUniqueKeys.length === 0) return;

  await tx.$executeRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(k, 0))
    FROM unnest(${sortedUniqueKeys}::text[]) WITH ORDINALITY AS t(k, ord)
    ORDER BY ord
  `;
};

const normalizeRawName = (item: BulkSaltInputItem): string | undefined => {
  const raw = item.name || item.saltName;
  if (!raw) return undefined;
  const normalized = normalizeSaltName(raw);
  return normalized.length > 0 ? normalized : undefined;
};

const canonicalKeyForSaltName = (rawName: string): string => {
  const normalized = normalizeSaltNameForResolution(rawName);
  const canonical = canonicalizeVerifiedSpelling(normalized);
  return canonical || rawName.toLowerCase();
};

/**
 * Fallback sequential resolution used ONLY for lightweight unit-test mocks
 * that omit `tx.salt.findMany` or `tx.compositionSalt.findMany`.
 */
const resolveSaltsSequentialFallback = async (
  tx: Prisma.TransactionClient,
  saltInputs: readonly BulkSaltInputItem[],
  options: BulkSaltResolutionOptions,
): Promise<{
  resolvedSalts: ResolvedSaltEntry[];
  compositionSaltIds: string[];
  saltStrengthItems: SaltStrengthItem[];
  anyCompSaltNewlyCreated: boolean;
}> => {
  const resolvedSalts: ResolvedSaltEntry[] = [];

  for (const item of saltInputs) {
    const rawName = normalizeRawName(item);
    let saltRecord: SaltRef | null = null;
    let isNewlyCreated = false;

    if (item.saltId) {
      saltRecord = await tx.salt.findUnique({
        where: { id: item.saltId },
        select: { id: true, name: true, active: true },
      });
      if (!saltRecord && options.strictSaltIdLookup) {
        throw new AppError(
          404,
          'SALT_NOT_FOUND',
          `Referenced salt with ID '${item.saltId}' was not found`,
        );
      }
      if (
        !options.strictSaltIdLookup &&
        saltRecord &&
        rawName &&
        saltRecord.name.toLowerCase() !== rawName.toLowerCase()
      ) {
        saltRecord = null;
      }
    }

    if (!saltRecord && rawName) {
      saltRecord = await tx.salt.findFirst({
        where: { name: { equals: rawName, mode: 'insensitive' } },
        select: { id: true, name: true, active: true },
      });

      if (!saltRecord) {
        const res = await tx.salt.createMany({
          data: [{ name: rawName, description: null, active: true }],
          skipDuplicates: true,
        });
        isNewlyCreated = res.count > 0;
        saltRecord = await tx.salt.findFirst({
          where: { name: { equals: rawName, mode: 'insensitive' } },
          select: { id: true, name: true, active: true },
        });
      }
    }

    if (!saltRecord) {
      throw options.strictSaltIdLookup
        ? new AppError(400, 'INVALID_SALT_INPUT', 'Salt information missing')
        : new AppError(404, 'SALT_NOT_FOUND', 'salt not found');
    }

    if (!saltRecord.active) {
      throw new AppError(409, options.inactiveSaltErrorCode, options.inactiveSaltMessage(saltRecord.name));
    }

    resolvedSalts.push({
      id: saltRecord.id,
      name: saltRecord.name,
      amount: item.amount,
      unit: item.unit,
      isNewlyCreated,
    });
  }

  const seenSaltIds = new Set<string>();
  for (const salt of resolvedSalts) {
    if (seenSaltIds.has(salt.id)) {
      throw new AppError(
        400,
        'DUPLICATE_SALT_IN_COMPOSITION',
        `Duplicate salt '${salt.name}' provided in composition. Each salt in a composition must be unique`,
      );
    }
    seenSaltIds.add(salt.id);
  }

  const compositionSaltIds: string[] = [];
  let anyCompSaltNewlyCreated = false;
  for (const item of resolvedSalts) {
    let compSalt = await tx.compositionSalt.findFirst({
      where: { saltId: item.id, amount: item.amount, unit: item.unit },
      select: { id: true },
    });
    if (!compSalt) {
      compSalt = await tx.compositionSalt.create({
        data: { saltId: item.id, amount: item.amount, unit: item.unit },
        select: { id: true },
      });
      anyCompSaltNewlyCreated = true;
    }
    compositionSaltIds.push(compSalt.id);
  }

  return {
    resolvedSalts,
    compositionSaltIds,
    saltStrengthItems: resolvedSalts.map((s) => ({
      saltId: s.id,
      name: s.name,
      amount: s.amount,
      unit: s.unit,
    })),
    anyCompSaltNewlyCreated,
  };
};

/**
 * Bulk-resolves Salt records and CompositionSalt records in O(1) database round-trips
 * regardless of ingredient count (2, 5, 13, 20+ salts), preserving exact canonical
 * naming, verified spelling reuse, duplicate rejection, and concurrency safety.
 */
export const resolveSaltsAndCompositionSaltsBulk = async (
  tx: Prisma.TransactionClient,
  saltInputs: readonly BulkSaltInputItem[],
  options: BulkSaltResolutionOptions,
): Promise<{
  resolvedSalts: ResolvedSaltEntry[];
  compositionSaltIds: string[];
  saltStrengthItems: SaltStrengthItem[];
  anyCompSaltNewlyCreated: boolean;
}> => {
  if (
    typeof tx.salt?.findMany !== 'function' ||
    typeof tx.compositionSalt?.findMany !== 'function'
  ) {
    return resolveSaltsSequentialFallback(tx, saltInputs, options);
  }

  const normalizedItems = saltInputs.map((item) => {
    const rawName = normalizeRawName(item);
    return {
      item,
      saltId: item.saltId,
      rawName,
      lowerName: rawName?.toLowerCase(),
      canonicalKey: rawName ? canonicalKeyForSaltName(rawName) : undefined,
    };
  });

  // 1. Collect deduplicated IDs and names for a single bulk Salt lookup
  const uniqueIds = Array.from(
    new Set(normalizedItems.map((n) => n.saltId).filter((v): v is string => Boolean(v))),
  );
  const uniqueNamesByLower = new Map<string, string>();
  for (const n of normalizedItems) {
    if (n.rawName && n.lowerName && !uniqueNamesByLower.has(n.lowerName)) {
      uniqueNamesByLower.set(n.lowerName, n.rawName);
    }
  }
  const uniqueRawNames = Array.from(uniqueNamesByLower.values());

  const saltOrConditions: Prisma.SaltWhereInput[] = [];
  if (uniqueIds.length > 0) {
    saltOrConditions.push({ id: { in: uniqueIds } });
  }
  for (const name of uniqueRawNames) {
    saltOrConditions.push({ name: { equals: name, mode: 'insensitive' } });
  }

  const initialMatches: SaltRef[] =
    saltOrConditions.length > 0
      ? await tx.salt.findMany({
          where: { OR: saltOrConditions },
          select: { id: true, name: true, active: true },
        })
      : [];

  const byId = new Map<string, SaltRef>();
  const byLowerName = new Map<string, SaltRef>();
  for (const s of initialMatches) {
    byId.set(s.id, s);
    byLowerName.set(s.name.toLowerCase(), s);
  }

  // Match inputs against bulk-fetched salts in memory
  const matchedByIndex = new Array<SaltRef | null>(normalizedItems.length).fill(null);
  const newlyCreatedSaltIds = new Set<string>();

  for (let i = 0; i < normalizedItems.length; i++) {
    const entry = normalizedItems[i]!;
    let saltRecord: SaltRef | null = null;

    if (entry.saltId) {
      saltRecord = byId.get(entry.saltId) ?? null;
      if (!saltRecord && options.strictSaltIdLookup) {
        throw new AppError(
          404,
          'SALT_NOT_FOUND',
          `Referenced salt with ID '${entry.saltId}' was not found`,
        );
      }
      if (
        !options.strictSaltIdLookup &&
        saltRecord &&
        entry.lowerName &&
        saltRecord.name.toLowerCase() !== entry.lowerName
      ) {
        saltRecord = null;
      }
    }

    if (!saltRecord && entry.lowerName) {
      saltRecord = byLowerName.get(entry.lowerName) ?? null;
    }

    matchedByIndex[i] = saltRecord;
  }

  // 2. Identify still-unmatched inputs that have names
  const unmatchedWithNames: number[] = [];
  for (let i = 0; i < normalizedItems.length; i++) {
    if (!matchedByIndex[i] && normalizedItems[i]!.rawName) {
      unmatchedWithNames.push(i);
    }
  }

  if (unmatchedWithNames.length > 0) {
    // Acquire deterministic transaction-scoped advisory locks on missing salt keys
    // so concurrent requests cannot insert duplicate case/spelling variants.
    const lockKeys = unmatchedWithNames.flatMap((idx) => {
      const entry = normalizedItems[idx]!;
      return options.enableVerifiedSpellingMatch
        ? [`salt:${entry.lowerName!}`, `salt:${entry.canonicalKey!}`]
        : [`salt:${entry.lowerName!}`];
    });
    await acquireAdvisoryXactLocks(tx, lockKeys);

    // After acquiring locks, check existing salts ONCE:
    // - If verified spelling matching is enabled: single active-salt fetch covers both
    //   just-committed concurrent inserts AND pharmacopoeial spelling equivalents.
    // - Otherwise: single targeted bulk lookup for just-committed concurrent inserts.
    if (options.enableVerifiedSpellingMatch) {
      const allSaltsForPostLockCheck = await tx.salt.findMany({
        where: {
          OR: [
            { active: true },
            ...unmatchedWithNames.map((idx) => ({
              name: { equals: normalizedItems[idx]!.rawName!, mode: 'insensitive' as const },
            })),
          ],
        },
        select: { id: true, name: true, active: true },
      });

      const postLockByLower = new Map<string, SaltRef>();
      const activeByCanonical = new Map<string, SaltRef[]>();
      for (const s of allSaltsForPostLockCheck) {
        postLockByLower.set(s.name.toLowerCase(), s);
        if (s.active) {
          const canon = canonicalKeyForSaltName(s.name);
          const list = activeByCanonical.get(canon);
          if (list) {
            list.push(s);
          } else {
            activeByCanonical.set(canon, [s]);
          }
        }
      }

      for (const idx of unmatchedWithNames) {
        const entry = normalizedItems[idx]!;
        const exact = postLockByLower.get(entry.lowerName!);
        if (exact) {
          matchedByIndex[idx] = exact;
          continue;
        }
        const spellingMatches = activeByCanonical.get(entry.canonicalKey!) ?? [];
        if (spellingMatches.length === 1) {
          matchedByIndex[idx] = spellingMatches[0]!;
        }
      }
    } else {
      const postLockExact = await tx.salt.findMany({
        where: {
          OR: unmatchedWithNames.map((idx) => ({
            name: { equals: normalizedItems[idx]!.rawName!, mode: 'insensitive' as const },
          })),
        },
        select: { id: true, name: true, active: true },
      });
      const postLockByLower = new Map<string, SaltRef>();
      for (const s of postLockExact) {
        postLockByLower.set(s.name.toLowerCase(), s);
      }
      for (const idx of unmatchedWithNames) {
        const exact = postLockByLower.get(normalizedItems[idx]!.lowerName!);
        if (exact) {
          matchedByIndex[idx] = exact;
        }
      }
    }

    // 3. Deduplicate truly missing salts in memory (by canonical key when spelling match enabled, else lowerName)
    const missingCanonicalToName = new Map<string, string>();
    const stillUnmatchedIndices: number[] = [];
    for (const idx of unmatchedWithNames) {
      if (matchedByIndex[idx]) continue;
      stillUnmatchedIndices.push(idx);
      const entry = normalizedItems[idx]!;
      const dedupeKey = options.enableVerifiedSpellingMatch
        ? entry.canonicalKey!
        : entry.lowerName!;
      if (!missingCanonicalToName.has(dedupeKey)) {
        missingCanonicalToName.set(dedupeKey, entry.rawName!);
      }
    }

    if (missingCanonicalToName.size > 0) {
      const namesToInsert = Array.from(missingCanonicalToName.values());
      const createdByLower = new Map<string, SaltRef>();

      const saltDelegate = tx.salt as typeof tx.salt & {
        createManyAndReturn?: (args: {
          data: Array<{ name: string; description: null; active: true }>;
          skipDuplicates: true;
          select: { id: true; name: true; active: true };
        }) => Promise<SaltRef[]>;
      };

      if (typeof saltDelegate.createManyAndReturn === 'function') {
        const returned = await saltDelegate.createManyAndReturn({
          data: namesToInsert.map((name) => ({ name, description: null, active: true })),
          skipDuplicates: true,
          select: { id: true, name: true, active: true },
        });
        for (const row of returned) {
          createdByLower.set(row.name.toLowerCase(), row);
          newlyCreatedSaltIds.add(row.id);
        }
        // Only if a concurrent skipDuplicates occurred (rare, since advisory lock held), fetch skipped rows
        if (returned.length < namesToInsert.length) {
          const missingAfterInsert = namesToInsert.filter(
            (name) => !createdByLower.has(name.toLowerCase()),
          );
          if (missingAfterInsert.length > 0) {
            const refetched = await tx.salt.findMany({
              where: {
                OR: missingAfterInsert.map((name) => ({
                  name: { equals: name, mode: 'insensitive' as const },
                })),
              },
              select: { id: true, name: true, active: true },
            });
            for (const row of refetched) {
              createdByLower.set(row.name.toLowerCase(), row);
            }
          }
        }
      } else {
        await tx.salt.createMany({
          data: namesToInsert.map((name) => ({ name, description: null, active: true })),
          skipDuplicates: true,
        });
        const refetched = await tx.salt.findMany({
          where: {
            OR: namesToInsert.map((name) => ({
              name: { equals: name, mode: 'insensitive' as const },
            })),
          },
          select: { id: true, name: true, active: true },
        });
        for (const row of refetched) {
          createdByLower.set(row.name.toLowerCase(), row);
        }
      }

      for (const idx of stillUnmatchedIndices) {
        const entry = normalizedItems[idx]!;
        const dedupeKey = options.enableVerifiedSpellingMatch
          ? entry.canonicalKey!
          : entry.lowerName!;
        const canonicalInsertedName = missingCanonicalToName.get(dedupeKey);
        if (canonicalInsertedName) {
          const resolved = createdByLower.get(canonicalInsertedName.toLowerCase()) ?? null;
          matchedByIndex[idx] = resolved;
        }
      }
    }
  }

  // 4. Validate all salts resolved, active, and unique within composition
  const resolvedSalts: ResolvedSaltEntry[] = [];
  const seenSaltIds = new Set<string>();

  for (let i = 0; i < normalizedItems.length; i++) {
    const saltRecord = matchedByIndex[i];
    const item = normalizedItems[i]!.item;

    if (!saltRecord) {
      throw options.strictSaltIdLookup
        ? new AppError(400, 'INVALID_SALT_INPUT', 'Salt information missing')
        : new AppError(404, 'SALT_NOT_FOUND', 'salt not found');
    }

    if (!saltRecord.active) {
      throw new AppError(
        409,
        options.inactiveSaltErrorCode,
        options.inactiveSaltMessage(saltRecord.name),
      );
    }

    resolvedSalts.push({
      id: saltRecord.id,
      name: saltRecord.name,
      amount: item.amount,
      unit: item.unit,
      isNewlyCreated: newlyCreatedSaltIds.has(saltRecord.id),
    });
  }

  for (const salt of resolvedSalts) {
    if (seenSaltIds.has(salt.id)) {
      throw new AppError(
        400,
        'DUPLICATE_SALT_IN_COMPOSITION',
        `Duplicate salt '${salt.name}' provided in composition. Each salt in a composition must be unique`,
      );
    }
    seenSaltIds.add(salt.id);
  }

  // 5. Bulk resolve CompositionSalt rows:
  // Only query CompositionSalt for salts that ALREADY existed prior to this transaction.
  // Newly inserted Salt UUIDs cannot possibly have pre-existing CompositionSalt rows.
  const preExistingSaltItems = resolvedSalts.filter((s) => !s.isNewlyCreated);
  const compSaltMap = new Map<string, string>();

  if (preExistingSaltItems.length > 0) {
    const existingCompSalts = await tx.compositionSalt.findMany({
      where: {
        OR: preExistingSaltItems.map((s) => ({
          saltId: s.id,
          amount: s.amount,
          unit: s.unit,
        })),
      },
      select: { id: true, saltId: true, amount: true, unit: true },
    });

    for (const cs of existingCompSalts) {
      const key = compSaltLookupKey(cs.saltId, cs.amount, cs.unit);
      if (!compSaltMap.has(key)) {
        compSaltMap.set(key, cs.id);
      }
    }
  }

  let missingCompSalts = resolvedSalts.filter(
    (s) => !compSaltMap.has(compSaltLookupKey(s.id, s.amount, s.unit)),
  );
  let anyCompSaltNewlyCreated = false;

  if (missingCompSalts.length > 0) {
    // Only need advisory locks for pre-existing salts' missing CompositionSalts
    // (newly created salt UUIDs are invisible to other transactions until commit).
    const preExistingMissingCompSalts = missingCompSalts.filter((s) => !s.isNewlyCreated);
    if (preExistingMissingCompSalts.length > 0) {
      await acquireAdvisoryXactLocks(
        tx,
        preExistingMissingCompSalts.map(
          (s) => `cs:${compSaltLookupKey(s.id, s.amount, s.unit)}`,
        ),
      );

      // Re-check after lock acquisition to reuse any row committed by a concurrent transaction
      const postLockCompSalts = await tx.compositionSalt.findMany({
        where: {
          OR: preExistingMissingCompSalts.map((s) => ({
            saltId: s.id,
            amount: s.amount,
            unit: s.unit,
          })),
        },
        select: { id: true, saltId: true, amount: true, unit: true },
      });

      for (const cs of postLockCompSalts) {
        const key = compSaltLookupKey(cs.saltId, cs.amount, cs.unit);
        if (!compSaltMap.has(key)) {
          compSaltMap.set(key, cs.id);
        }
      }

      missingCompSalts = resolvedSalts.filter(
        (s) => !compSaltMap.has(compSaltLookupKey(s.id, s.amount, s.unit)),
      );
    }

    if (missingCompSalts.length > 0) {
      const compSaltDelegate = tx.compositionSalt as typeof tx.compositionSalt & {
        createManyAndReturn?: (args: {
          data: Array<{ saltId: string; amount: number; unit: $Enums.CompositionSaltUnit }>;
          select: { id: true; saltId: true; amount: true; unit: true };
        }) => Promise<CompSaltRow[]>;
      };

      if (typeof compSaltDelegate.createManyAndReturn === 'function') {
        const createdRows = await compSaltDelegate.createManyAndReturn({
          data: missingCompSalts.map((s) => ({
            saltId: s.id,
            amount: s.amount,
            unit: s.unit,
          })),
          select: { id: true, saltId: true, amount: true, unit: true },
        });
        for (const row of createdRows) {
          compSaltMap.set(compSaltLookupKey(row.saltId, row.amount, row.unit), row.id);
        }
        anyCompSaltNewlyCreated = createdRows.length > 0;
      } else {
        for (const s of missingCompSalts) {
          const created = await tx.compositionSalt.create({
            data: { saltId: s.id, amount: s.amount, unit: s.unit },
            select: { id: true },
          });
          compSaltMap.set(compSaltLookupKey(s.id, s.amount, s.unit), created.id);
        }
        anyCompSaltNewlyCreated = true;
      }
    }
  }

  const compositionSaltIds = resolvedSalts.map(
    (s) => compSaltMap.get(compSaltLookupKey(s.id, s.amount, s.unit))!,
  );

  return {
    resolvedSalts,
    compositionSaltIds,
    saltStrengthItems: resolvedSalts.map((s) => ({
      saltId: s.id,
      name: s.name,
      amount: s.amount,
      unit: s.unit,
    })),
    anyCompSaltNewlyCreated,
  };
};

/**
 * Finds an existing Composition whose exact set of linked CompositionSalt IDs
 * matches `compositionSaltIds` (order-independent).
 */
export const findExactMatchingComposition = async (
  tx: Prisma.TransactionClient,
  compositionSaltIds: readonly string[],
  excludeCompositionId?: string,
): Promise<{ id: string; displayText: string; active: boolean } | null> => {
  if (compositionSaltIds.length === 0) return null;

  const candidateCompositions = await tx.composition.findMany({
    where: {
      ...(excludeCompositionId ? { id: { not: excludeCompositionId } } : {}),
      compositionSaltLinks: {
        some: {
          compositionSaltId: { in: [...compositionSaltIds] },
        },
      },
    },
    select: {
      id: true,
      displayText: true,
      active: true,
      compositionSaltLinks: { select: { compositionSaltId: true } },
    },
  });

  const match = candidateCompositions.find((comp) => {
    if (comp.compositionSaltLinks.length !== compositionSaltIds.length) return false;
    const linkedIds = new Set(comp.compositionSaltLinks.map((l) => l.compositionSaltId));
    return compositionSaltIds.every((id) => linkedIds.has(id));
  });

  return match ? { id: match.id, displayText: match.displayText, active: match.active } : null;
};

/**
 * Resolves (or atomically creates) the canonical Composition for a list of salt inputs.
 * Used by medicine creation and editing.
 */
export const resolveOrCreateCompositionFromSaltsBulk = async (
  tx: Prisma.TransactionClient,
  saltInputs: readonly BulkSaltInputItem[],
): Promise<{ id: string; displayText: string }> => {
  const {
    resolvedSalts,
    compositionSaltIds,
    anyCompSaltNewlyCreated,
  } = await resolveSaltsAndCompositionSaltsBulk(tx, saltInputs, {
    enableVerifiedSpellingMatch: true,
    strictSaltIdLookup: false,
    inactiveSaltErrorCode: 'INACTIVE_SALT',
    inactiveSaltMessage: () => 'salt must be active',
  });

  const displayText = formatCompositionDisplayText(resolvedSalts);

  // If ANY CompositionSalt was freshly created in this transaction, no existing Composition
  // can possibly reference its newly generated UUID — skip candidate lookup entirely.
  if (!anyCompSaltNewlyCreated) {
    const existingMatch = await findExactMatchingComposition(tx, compositionSaltIds);
    if (existingMatch) {
      if (existingMatch.active === false) {
        await tx.composition.update({
          where: { id: existingMatch.id },
          data: { active: true },
        });
      }
      return { id: existingMatch.id, displayText: existingMatch.displayText ?? displayText };
    }

    // All CompositionSalts already existed, so another concurrent transaction could create
    // this exact Composition simultaneously. Lock on canonical key and re-check once.
    const canonicalKey = getCanonicalCompositionKey(
      resolvedSalts.map((s) => ({ saltId: s.id, amount: s.amount, unit: s.unit })),
    );
    await acquireAdvisoryXactLocks(tx, [`comp:${canonicalKey}`]);

    const postLockMatch = await findExactMatchingComposition(tx, compositionSaltIds);
    if (postLockMatch) {
      if (postLockMatch.active === false) {
        await tx.composition.update({
          where: { id: postLockMatch.id },
          data: { active: true },
        });
      }
      return { id: postLockMatch.id, displayText: postLockMatch.displayText ?? displayText };
    }
  }

  const newComp = await tx.composition.create({
    data: {
      displayText,
      description: null,
      active: true,
    },
    select: { id: true, displayText: true },
  });

  await tx.compositionCompositionSalt.createMany({
    data: compositionSaltIds.map((compositionSaltId) => ({
      compositionId: newComp.id,
      compositionSaltId,
    })),
  });

  return { id: newComp.id, displayText: newComp.displayText ?? displayText };
};

/**
 * Bulk-updates Composition.displayText across multiple compositions in a single
 * parameterized SQL UPDATE (per chunk of 200) inside PostgreSQL transactions,
 * avoiding N serialized per-row updates on one transaction connection.
 */
export const bulkUpdateCompositionDisplayTexts = async (
  tx: {
    $executeRaw?: Prisma.TransactionClient['$executeRaw'];
    composition?: {
      update(args: { where: { id: string }; data: { displayText: string } }): PromiseLike<unknown>;
    };
  },
  updates: ReadonlyArray<{ id: string; displayText: string }>,
): Promise<void> => {
  if (updates.length === 0) return;

  if (updates.length > 1 && typeof tx.$executeRaw === 'function') {
    const CHUNK_SIZE = 200;
    for (let i = 0; i < updates.length; i += CHUNK_SIZE) {
      const chunk = updates.slice(i, i + CHUNK_SIZE);
      const ids = chunk.map((u) => u.id);
      const texts = chunk.map((u) => u.displayText);
      await tx.$executeRaw`
        UPDATE "Composition" AS c
        SET "displayText" = v.display_text, "updatedAt" = NOW()
        FROM unnest(${ids}::uuid[], ${texts}::text[]) AS v(id, display_text)
        WHERE c.id = v.id
      `;
    }
    return;
  }

  for (const u of updates) {
    await tx.composition!.update({
      where: { id: u.id },
      data: { displayText: u.displayText },
    });
  }
};
