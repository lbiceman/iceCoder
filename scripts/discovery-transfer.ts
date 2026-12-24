/** Offline search only. The delegate throws if a real integration is ever invoked. */
import { readFile } from 'node:fs/promises';
import { strict as assert } from 'node:assert';
import { McpDiscoveryExecutor, MCP_SEARCH_NAME } from '../src/mcp/tool-discovery.js';
import type { ToolDefinition } from '../src/llm/types.js';
import type { ToolExecutor } from '../src/tools/tool-executor.js';

interface Target {
  name: string;
  description: string;
  en?: string;
  paraphrase?: string;
  zh: string;
  zhAlt?: string;
  readOnly?: boolean;
  exclude?: string[];
}
const read = async (name: string) => JSON.parse(await readFile(new URL(name, import.meta.url), 'utf8'));
const base = (await read('discovery-eval-cases.json')).entries as Target[];
const { regression, additional } = await read('discovery-transfer.json') as Record<string, Target[]>;
const { infrastructure, operations } = await read('discovery-operations.json') as Record<string, Target[]>;
const definition = ({name, description}: Target): ToolDefinition =>
  ({name, description, parameters: {type: 'object', properties: {}}});

function searcher(catalog: ToolDefinition[]) {
  const delegate = { executeTool() { throw new Error('Unexpected tool execution'); } } as unknown as ToolExecutor;
  let offered = new Set<string>();
  const executor = new McpDiscoveryExecutor(delegate, catalog, defs => {
    offered = new Set(defs.map(d => d.name));
  });
  return async (query: string): Promise<string[]> => {
    const result = await executor.executeTool({name: MCP_SEARCH_NAME, arguments: {query}, id: 'probe'});
    assert(result.success, result.error);
    const page = JSON.parse(result.output);
    assert.equal(page.catalogSize, catalog.length);
    const names = page.availableNextRound.map((t: ToolDefinition) => t.name);
    assert(names.every((n: string) => offered.has(n)));
    return names;
  };
}

async function measure(entries: Target[], targets: Target[], field: 'en' | 'paraphrase' | 'zh' | 'zhAlt') {
  assert.equal(new Set(entries.map(e => e.name)).size, entries.length);
  const catalog = entries.map(definition);
  const search = [searcher(catalog), searcher([...catalog].reverse())];
  let top1 = 0, top5 = 0;
  const misses = [];
  const writes = new Set(targets.filter(t => t.readOnly === false).map(t => t.name));
  const readConflicts = [];
  for (const row of targets) {
    const query = row[field];
    assert(query);
    const hits = await Promise.all(search.map(fn => fn(query)));
    if (hits.every(page => page.includes(row.name))) top5++;
    if (hits.every(page => page[0] === row.name)) top1++;
    else misses.push({ query, target: row.name, hits });
    if (hits.some(page => page.some(name => (row.readOnly && writes.has(name)) || row.exclude?.includes(name)))) {
      readConflicts.push({ query, hits });
    }
  }
  return {catalog: entries.length, field, total: targets.length, top1, top5, misses, readConflicts};
}

const mixed = [...base, ...regression];
const results = [];
const colloquial = await read('discovery-colloquial-zh.json') as {query:string; expected:string; exclude:string[]}[];
const conversational = colloquial.map(({query, expected, exclude}) => {
  const target = base.find(t => t.name === expected);
  assert(target, expected);
  return {...target, zh: query, exclude};
});
results.push(await measure(base, conversational, 'zh'));
for (const field of ['en', 'paraphrase', 'zh'] as const) results.push(await measure(mixed, regression, field));
for (const field of ['paraphrase', 'zh'] as const) results.push(await measure([...mixed, ...additional], additional, field));
const extended = [...mixed, ...additional, ...infrastructure];
for (const field of ['en', 'zh'] as const) results.push(await measure(extended, infrastructure, field));
for (const field of ['zh', 'zhAlt', 'en'] as const) {
  results.push(await measure([...extended, ...operations], operations, field));
}

// Measure the first search separately from repeated searches within the same run.
const catalog = Array.from({length: 1000}, (_, i) => ({
  ...definition(mixed[i % mixed.length]), name: mixed[i % mixed.length].name + '_' + i,
}));
const start = performance.now();
const search = searcher(catalog);
const setupMs = +(performance.now() - start).toFixed(2);
await search(regression[0].zh);
const coldMs = Math.round(performance.now() - start);
const times = [];
for (const target of [...regression, ...additional]) {
  const t = performance.now();
  await search(target.zh);
  times.push(performance.now() - t);
}
times.sort((a,b) => a - b);
console.log(JSON.stringify({results, timing: {tools: catalog.length, setupMs, coldMs,
  queries: times.length, warmP95Ms: +times[Math.ceil(times.length * 0.95) - 1].toFixed(2)}}, null, 2));

// A missed Chinese first choice or a write offered for a labeled read is a regression.
if (results.some(r => r.readConflicts.length || r.top5 < r.total ||
    (r.field.startsWith('zh') && r.top1 < r.total))) process.exitCode = 1;
