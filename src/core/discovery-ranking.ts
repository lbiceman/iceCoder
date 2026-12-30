import { createCapabilityIndex } from '../discovery/capability-index.js';

/** One-off lookup. Long-lived catalogs retain their own index instead. */
export function rankCapabilities<T>(
  entries: readonly T[], query: string, fields: (entry: T) => [string, string], limit: number,
): T[] {
  return createCapabilityIndex(entries, entry => {
    const [name, description] = fields(entry);
    return { name, description };
  }).search(query, limit);
}
