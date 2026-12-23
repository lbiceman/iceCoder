import { Worker } from 'node:worker_threads';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { inspectWithLsp, supportsCodeQuery } from './lsp-client.js';
import type { RegisteredTool } from '../types.js';

const actions = ['symbols','definition','references','implementations','hover','diagnostics','callers','callees','impact'] as const;
export interface CodeQuery {
  path: string;
  action: typeof actions[number];
  line?: number;
  column?: number;
  query?: string;
  limit?: number;
}
export interface CodeResponse { rows: string[]; total: number; truncated: boolean; project: string }

type Reply = { id: number; error?: string; value?: CodeResponse };
interface Workspace {
  worker: Worker;
  pending: Map<number, (reply: Reply) => void>;
  timer?: NodeJS.Timeout;
}

const live = new Map<string, Workspace>();
let counter = 0;
function close(root: string, scope: Workspace, reason: string) {
  if (live.get(root) !== scope) return;
  live.delete(root);
  clearTimeout(scope.timer);
  for (const [id, done] of scope.pending) done({ id, error: reason });
  void scope.worker.terminate();
}

export function closeLanguageServices(): void {
  for (const [root, scope] of live) close(root, scope, 'Language service stopped.');
}

function getService(root: string) {
  const cached = live.get(root);
  if (cached) return cached;
  if (live.size >= 2) {
    const idle = [...live].find(([, entry]) => !entry.pending.size);
    if (!idle) throw new Error('Language services are busy. Retry shortly.');
    close(idle[0], idle[1], 'Workspace changed.');
  }
  const dev = import.meta.url.endsWith('.ts');
  const worker = new Worker(new URL(dev ? './semantic-worker.ts' : './semantic-worker.js', import.meta.url), {
    workerData: { root }, execArgv: dev ? ['--import', 'tsx'] : [],
    resourceLimits: { maxOldGenerationSizeMb: 640 },
  });
  const scope: Workspace = { worker, pending: new Map() };
  live.set(root, scope);
  worker.on('message', (reply: Reply) => scope.pending.get(reply.id)?.(reply));
  worker.on('error', err => close(root, scope, (err as Error).message));
  worker.on('exit', () => close(root, scope, 'Language service exited.'));
  worker.unref();
  return scope;
}

/** Bounded read-only project queries. Requests cannot set compiler flags or load plugins. */
export async function inspectCode(root: string, request: CodeQuery, signal?: AbortSignal): Promise<CodeResponse> {
  if (!actions.includes(request.action) || typeof request.path !== 'string'
    || !supportsCodeQuery(request.path) || (request.query != null && typeof request.query !== 'string')) {
    throw new Error('Use a supported action on JS/TS or configure ICE_LSP_SERVERS for this language. Otherwise use grep.');
  }
  const base = await fs.realpath(root);
  const file = await fs.realpath(path.resolve(base, request.path));
  const rel = path.relative(base, file);
  if (path.isAbsolute(rel) || rel.startsWith('..' + path.sep) || /(^|[\\/])(?:\.git|node_modules)[\\/]/.test(rel)) {
    throw new Error('Choose a source file within this project.');
  }
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error('Choose a source file under 2 MB.');
  signal?.throwIfAborted();
  if (!/\.[cm]?[tj]sx?$/i.test(file)) return inspectWithLsp(base, file, request, signal);
  const scope = getService(base);
  if (scope.pending.size >= 12) throw new Error('Too many pending language queries.');
  clearTimeout(scope.timer);
  return new Promise((resolve, reject) => {
    const id = ++counter;
    const timer = setTimeout(() => close(base, scope, 'Language service timed out.'), 25000);
    const abort = () => scope.pending.get(id)?.({ id, error: 'Query cancelled.' });
    signal?.addEventListener('abort', abort, { once: true });
    scope.pending.set(id, ({ value, error }) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      scope.pending.delete(id);
      if (!scope.pending.size && live.get(base) === scope) {
        scope.timer = setTimeout(() => close(base, scope, 'Idle'), 60000);
        scope.timer.unref();
      }
      if (value) resolve(value);
      else reject(new Error(error || 'No language service response.'));
    });
    scope.worker.postMessage({ id, request: { ...request, path: rel } });
  });
}

export function createCodeIntelligenceTool(root: string): RegisteredTool {
  return {
    definition: {
      name: 'code_intelligence',
      description: 'JS/TS and available host language servers. Use symbols to outline a file or search by query. Use 1-based line/column on an identifier for definition, references, implementations, hover, callers, callees or impact (reference counts by file). Run diagnostics after edits. Results exclude dependencies and may be partial. Use grep if unavailable.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Source file in the project' },
          action: { type: 'string', enum: [...actions] },
          line: { type: 'integer', minimum: 1 }, column: { type: 'integer', minimum: 1 },
          query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
        required: ['path', 'action'],
      },
    },
    handler: async (args, _out, signal) => {
      try {
        const result = await inspectCode(root, args as CodeQuery, signal);
        const title = args.action + ' · ' + result.project + ' · ' + result.total + (result.truncated ? ' (partial)' : '');
        return { success: true, output: [title, ...result.rows].join('\n'), effect: 'observe' };
      } catch (err) {
        return { success: false, output: '', error: (err as Error).message };
      }
    },
  };
}
