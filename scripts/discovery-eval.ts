import { readFile } from 'node:fs/promises';
import { rankCapabilities } from '../src/core/discovery-ranking.js';

interface Dataset {
  entries: { name: string; description: string }[];
  queries: { query: string; expected: string | null; exclude?: string[] }[];
}

// Pure retrieval only. No provider, tool execution, network or model-generated rewrites.
const source = process.argv[2] || new URL('./discovery-eval-cases.json', import.meta.url);
const { entries, queries }: Dataset = JSON.parse(await readFile(source, 'utf8'));
if (!Array.isArray(entries) || !entries.length || !Array.isArray(queries) || !queries.length) {
  throw new Error('Provide non-empty entries and queries arrays');
}
const names = new Set(entries.map(e => e.name));
if (names.size !== entries.length || entries.some(e => typeof e.name !== 'string'
    || !e.name.trim() || typeof e.description !== 'string')) {
  throw new Error('Each entry needs a unique name and a description');
}

const reversed = [...entries].reverse();
const rows = queries.map(({ query, expected, exclude = [] }) => {
  if (typeof query !== 'string' || !query.trim() || (expected !== null && !names.has(expected))
      || !Array.isArray(exclude) || exclude.some(name => name === expected || !names.has(name))) {
    throw new Error('Invalid or missing label for ' + JSON.stringify(query));
  }
  // Count a hit only if it survives reversing the catalog. A tie at the cutoff is fragile.
  const hits = [entries, reversed].map(catalog =>
    rankCapabilities(catalog, query, e => [e.name, e.description], 5).map(e => e.name));
  const rank = expected === null ? null : Math.max(...hits.map(page =>
    page.includes(expected) ? page.indexOf(expected) + 1 : Infinity));
  const unwanted = exclude.filter(name => hits.some(page => page.includes(name)));
  return { query, expected, rank, hits, unwanted, constrained: exclude.length > 0 };
});
const positives = rows.filter(r => r.expected !== null);
const negatives = rows.filter(r => r.expected === null);
const falseSuggestions = negatives.filter(r => r.hits.some(page => page.length));
const targets = new Set(positives.map(r => r.expected));
const misses = rows.filter(r => (r.expected === null ? r.hits.some(page => page.length) : r.rank !== 1)
  || r.unwanted.length);
console.log(JSON.stringify({
  catalogSize: entries.length,
  uniqueTargets: targets.size,
  untestedTargets: [...names].filter(name => !targets.has(name)),
  positives: positives.length,
  top1: positives.filter(r => r.rank === 1).length,
  top5: positives.filter(r => r.rank !== null && r.rank <= 5).length,
  negatives: negatives.length,
  falseSuggestions: falseSuggestions.length,
  constrained: rows.filter(r => r.constrained).length,
  unwantedSuggestions: rows.filter(r => r.unwanted.length).length,
  misses,
}, null, 2));
