/**
 * Normalizes a salt name for storage and display by trimming leading/trailing
 * whitespace and collapsing internal whitespace runs to a single space.
 * Preserves meaningful chemical names, capitalization choices, and distinctions.
 */
export const normalizeSaltName = (raw: string): string =>
  raw.trim().replace(/\s+/g, ' ');

/**
 * Returns the canonical case-insensitive comparison key for a salt name.
 */
export const normalizeSaltKey = (raw: string): string =>
  normalizeSaltName(raw).toLowerCase();
