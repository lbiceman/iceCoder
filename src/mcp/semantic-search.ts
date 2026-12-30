import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { ToolDefinition } from '../llm/types.js';
import { catalogFields, schemaLabels } from './tool-catalog.js';

export type SemanticSearch = (query:string, tools:ToolDefinition[], signal?:AbortSignal) => Promise<ToolDefinition[]>;

interface SemanticPassage { detail: string; label: string; prose?: string }

function passage(tool:ToolDefinition): SemanticPassage {
  const fields = catalogFields(tool);
  const name = (fields.operation ?? tool.name).replace(/([a-z])([A-Z])/g,'$1 $2').replace(/[_-]+/g,' ');
  const description = fields.description.replace(/^\[MCP:[^\]]+\]\s*/i,'').trim();
  // Keep machine identifiers intact for exact search, but avoid embedding
  // arbitrary digit sequences when a natural-language description is present.
  const label = description ? name.split(/\s+/).filter(t => /^\p{L}+$/u.test(t)).join(' ') : name;
  // Long examples frequently describe other operations. Embed a concise
  // description and keep a separate label for tools with noisy descriptions.
  const lead = description.slice(0,160).split(/(?<=[。.?!])\s/,1)[0];
  const detail = [label, fields.title, lead, fields.aliases?.slice(0,3).join(' '),
    !description && fields.schema?.slice(0,96)].filter(Boolean).join('. ').slice(0,512);
  return {detail,label:label.slice(0,128) || detail};
}

/** Generated catalogs often share one generic description and differ only in
 * their schemas. Resolve collisions without adding vectors or changing the
 * search threshold. catalogFields excludes argument values and examples. */
export function semanticPassages(tools: ToolDefinition[]): SemanticPassage[] {
  const docs = tools.map(passage);
  // Generated operations can have unique names but identical descriptions.
  // Compare prose without the server prefix, retaining operation names below.
  const keys = tools.map((tool,i) => tool.description?.replace(/^\[MCP:[^\]]+\]\s*/i,'').trim()
    .replace(/\s+/g, ' ').toLowerCase() || docs[i].detail);
  const counts = new Map<string,number>();
  for (const key of keys) counts.set(key,(counts.get(key) ?? 0)+1);
  if (counts.size === tools.length) return docs;
  const labels = schemaLabels(tools,keys);
  return docs.map((doc,i) => {
    if (counts.get(keys[i]) === 1) return doc;
    const fields = catalogFields(tools[i]).schema?.replace(/\s+/g,' ').trim();
    if (!fields) return doc;
    // Compare the output schema separately from the common operation
    // description, reusing the same two cached vectors.
    const {label,prose} = labels[i];
    // Put the distinctive field before common parameter names and instructions.
    const detail = (label && prose ? label : fields).slice(0,180) + '. ' + doc.detail;
    return {detail: detail.slice(0,512), label:label || doc.label, prose};
  });
}

// E5 similarities are concentrated even on unrelated text. Require both an
// absolute floor and separation from the rest of this eligible catalog.
export function selectNeighbors(tools:ToolDefinition[], scores:number[]) {
  if (!scores.length || scores.length !== tools.length || !scores.every(Number.isFinite)) return [];
  const ranked = tools.map((tool,i) => ({tool,score:scores[i]}))
    .sort((a,b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name,'en'));
  const best = ranked[0].score;
  const median = ranked[Math.floor(ranked.length/2)].score;
  // A lower absolute similarity is useful only for a unique outlier.
  // Apply the standard upper IQR fence on a sufficiently populated catalog.
  const q3 = ranked[Math.floor(ranked.length/4)].score;
  const q1 = ranked[Math.floor(3*ranked.length/4)].score;
  const isolated = ranked.length >= 8 && best - ranked[1].score > 0.012 && best > q3 + 1.5*(q3 - q1);
  if (best < (isolated ? 0.80 : 0.84) || (ranked.length >= 5 && best - median < 0.05)) return [];
  if (best < 0.86 && ranked.length > 1 && best - ranked[1].score < 0.005) return [];
  return ranked.slice(0,3).filter(row => row.score >= best - 0.012).map(row => row.tool);
}

// A borderline score on a short multilingual query needs corroboration.
// Require the *same* clear winner on the description and the operation,
// never just two copies of the same text. Do not broaden a tie.
export function selectSemanticMatches(tools:ToolDefinition[], scores:number[], docs?:ReturnType<typeof semanticPassages>) {
  const n = tools.length;
  const detail = scores.slice(0,n);
  const primary = selectNeighbors(tools,detail);
  if (primary.length || scores.length !== n * 2) return primary;
  const names = scores.slice(n);
  const labels = selectNeighbors(tools,names);
  // A schema often contains qualifiers as well as the requested object.
  // It may support the top description, never overrule it on its own.
  const i = names.indexOf(Math.max(...names));
  if (i < 0 || !scores.every(Number.isFinite)) return [];
  const doc = (docs ?? semanticPassages(tools))[i];
  const fromSchema = doc.label !== passage(tools[i]).label;
  if (labels.length === 1 && !fromSchema) return labels;
  if (n < 5 || labels.length > 1 || detail[i] !== Math.max(...detail)) return [];
  if (doc.detail === (doc.prose || doc.label)) return [];
  // For colliding operations, compare independent prose to the keyed schema.
  // A strongly isolated prose winner still needs the same clear winner in
  // the full projection. A lone field match or a tie is insufficient.
  if (fromSchema && doc.prose && labels.length === 1 && detail[i] >= 0.80 &&
      detail.every((s,j) => j === i || detail[i] - s >= 0.012)) return labels;
  // For a schema-only label, require a full separation on the field
  // names. An incidental field mention must not win a close race.
  for (const view of [detail,names]) {
    const sorted = [...view].sort((a,b) => b-a);
    if (sorted[0] < 0.80 || sorted[0]-sorted[1] < 0.012 ||
        sorted[0]-sorted[Math.floor(n/2)] < (view === names && fromSchema ? 0.05 : 0.04)) return [];
  }
  return [tools[i]];
}

/** One bounded, optional CPU worker per process. A slow or failed model can
 * only remove a ranking signal. It never blocks startup or tool execution. */
export function localEncoder(root:string) {
  let worker: Worker | undefined;
  let nextId = 0, retryAt = 0;
  const pending = new Map<number, (scores:number[]) => void>();
  let idle: NodeJS.Timeout | undefined;
  function start() {
    const dev = import.meta.url.endsWith('.ts');
    const w = new Worker(new URL(dev ? './embedding-worker.ts' : './embedding-worker.js',import.meta.url),{
      workerData:{root}, execArgv:dev ? ['--import','tsx'] : [],
    });
    w.on('message', ({id,scores}) => {
      if (worker !== w) return;
      pending.get(id)?.(scores);
      if (!pending.size) {
        idle = setTimeout(() => {
          if (worker === w && !pending.size) {
            worker = undefined;
            void w.terminate();
          }
        }, 300_000).unref();
      }
    });
    w.on('error', () => { /* exit resolves any waiters */ });
    w.on('exit', () => {
      if (worker !== w) return;
      worker = undefined;
      retryAt = Date.now()+60_000;
      for (const resolve of pending.values()) resolve([]);
    });
    // Only the bounded foreground wait may keep a CLI process alive.
    w.unref();
    return w;
  }

  async function run(tools:ToolDefinition[],query?:string,signal?:AbortSignal) {
    if (!tools.length || tools.length > 4096 || signal?.aborted || pending.size >= 4 || Date.now()<retryAt) return [];
    try {
      const docs = semanticPassages(tools);
      const passages = docs.map(doc=>doc.detail);
      // Stay inside the worker's existing vector cache and use one query
      // encoding and one timeout for both views.
      if (docs.length <= 2048) passages.push(...docs.map(doc=>doc.prose || doc.label));
      clearTimeout(idle);
      const w = worker ??= start();
      const scores = await new Promise<number[]>(resolve => {
        const id = ++nextId;
        // Stop waiting quickly, but count queued jobs until the worker
        // actually completes them so a busy encoder cannot grow its queue.
        const abort = () => resolve([]);
        const wait = query ? setTimeout(abort,500) : undefined;
        const watchdog = setTimeout(() => void w.terminate(),60_000).unref();
        pending.set(id,scores => {
          clearTimeout(watchdog);
          clearTimeout(wait);
          signal?.removeEventListener('abort',abort);
          pending.delete(id);
          resolve(scores);
        });
        signal?.addEventListener('abort',abort,{once:true});
        w.postMessage({id,query:query?.slice(0,512),passages});
      });
      return !query || signal?.aborted ? [] : selectSemanticMatches(tools,scores,docs);
    } catch {
      retryAt = Date.now()+60_000;
      return [];
    }
  }
  const search:SemanticSearch = (query,tools,signal) => run(tools,query,signal);
  return {search, warm:(tools:ToolDefinition[]) => run(tools)};
}

// Runtime code is loaded only from the user-installed component, never from
// the current project, server metadata or an MCP response.
const root = join(homedir(),'.iceCoder','models','mcp-e5-v1');
const encoder = process.env.ICE_MCP_SEMANTIC !== '0' && existsSync(join(root,'installed.json'))
  ? localEncoder(root) : undefined;
export const semanticMatches = encoder?.search;
export const warmMcpIndex = encoder?.warm;
