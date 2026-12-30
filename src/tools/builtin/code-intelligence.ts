import { Worker } from 'node:worker_threads';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { inspectWithLsp, supportsCodeQuery } from './lsp-client.js';
import type { RegisteredTool } from '../types.js';

const actions = ['symbols','definition','references','implementations','hover','diagnostics','callers','callees','impact'] as const;
export interface CodeQuery {
  path?: string;
  action: typeof actions[number];
  line?: number;
  column?: number;
  query?: string;
  limit?: number;
}
export interface CodeLocation { path: string; line: number; column: number; label?: string }
export interface CodeResponse { rows: string[]; locations: CodeLocation[]; total: number; truncated: boolean; project: string }

type Reply = { id: number; error?: string; value?: CodeResponse };
interface Workspace {
  worker: Worker;
  pending: Map<number, (reply: Reply) => void>;
  queued: Map<string, Set<(reply: Reply) => void>>;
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
  const scope: Workspace = { worker, pending: new Map(), queued: new Map() };
  live.set(root, scope);
  worker.on('message', (reply: Reply) => scope.pending.get(reply.id)?.(reply));
  worker.on('error', err => close(root, scope, (err as Error).message));
  worker.on('exit', () => close(root, scope, 'Language service exited.'));
  worker.unref();
  return scope;
}

/** Bounded read-only project queries. Requests cannot set compiler flags or load plugins. */
export async function inspectCode(root: string, request: CodeQuery, signal?: AbortSignal): Promise<CodeResponse> {
  signal?.throwIfAborted();
  if (!actions.includes(request.action) || (request.query != null &&
    (typeof request.query !== 'string' || request.query.length > 256))) {
    throw new Error('Use a supported code action and a symbol name of at most 256 characters.');
  }
  const byName = request.query?.trim() && request.action !== 'diagnostics'
    && request.line == null && request.column == null;
  if (request.path === undefined && !byName) throw new Error('Provide a source path or search JS/TS symbols with query.');
  const base = await fs.realpath(root);
  if (request.path === undefined) return inspectTypeScript(base, request, signal);
  if (typeof request.path !== 'string' || !supportsCodeQuery(request.path)) {
    throw new Error('Use a supported action on JS/TS or configure ICE_LSP_SERVERS for this language. Otherwise use grep.');
  }
  const file = await fs.realpath(path.resolve(base, request.path));
  const rel = path.relative(base, file);
  if (path.isAbsolute(rel) || rel.startsWith('..' + path.sep) || /(^|[\\/])(?:\.git|node_modules)[\\/]/.test(rel)) {
    throw new Error('Choose a source file within this project.');
  }
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error('Choose a source file under 2 MB.');
  signal?.throwIfAborted();
  if (!/\.[cm]?[tj]sx?$/i.test(file)) return inspectWithLsp(base, file, request, signal);
  return inspectTypeScript(base, { ...request, path: rel }, signal);
}

function inspectTypeScript(base: string, request: CodeQuery, signal?: AbortSignal): Promise<CodeResponse> {
  signal?.throwIfAborted();
  const scope = getService(base);
  // Only share requests waiting for the current filesystem burst. Once
  // dispatched, a new query must observe any edits made during the first one.
  const key = JSON.stringify([request.action,request.path,request.query,request.line,request.column,request.limit]);
  let group = scope.queued.get(key);
  if (!group && scope.pending.size >= 12) throw new Error('Too many pending language queries.');
  if (group && group.size >= 12) throw new Error('Too many pending language queries.');
  clearTimeout(scope.timer);
  if (!group) {
    const listeners = group = new Set<(reply: Reply) => void>();
    scope.queued.set(key, listeners);
    const id = ++counter;
    const timer = setTimeout(() => close(base, scope, 'Language service timed out.'), 25000);
    scope.pending.set(id, reply => {
      clearTimeout(timer);
      scope.pending.delete(id);
      for (const done of listeners) done(reply);
      if (!scope.pending.size && live.get(base) === scope) {
        scope.timer = setTimeout(() => close(base, scope, 'Idle'), 60000);
        scope.timer.unref();
      }
    });
    const snapshot = {...request};
    setTimeout(() => {
      scope.queued.delete(key);
      if (!scope.pending.has(id)) return;
      if (!listeners.size) return scope.pending.get(id)?.({id,error:'Query cancelled.'});
      try { scope.worker.postMessage({ id, request:snapshot }); }
      catch (err) { scope.pending.get(id)?.({id,error:(err as Error).message}); }
    }, 2);
  }
  const listeners = group;
  return new Promise((resolve, reject) => {
    const abort = () => {
      listeners.delete(done);
      reject(new Error('Query cancelled.'));
    };
    const done = ({value,error}:Reply) => {
      signal?.removeEventListener('abort',abort);
      if (value) resolve(listeners.size > 1 ? structuredClone(value) : value);
      else reject(new Error(error || 'No language service response.'));
    };
    listeners.add(done);
    signal?.addEventListener('abort',abort,{once:true});
  });
}

export function createCodeIntelligenceTool(root: string): RegisteredTool {
  return {
    definition: {
      name: 'code_intelligence',
      description: 'Find symbols or outline a file. For definition, references, implementations, hover, callers, callees or impact use an exact query (Class.method) or path + 1-based line/column. Outside JS/TS provide the declaration file and an available LSP. Diagnostics by path. Grep for plain text.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Source file. Omit for a root JS/TS project search.' },
          action: { type: 'string', enum: [...actions] },
          line: { type: 'integer', minimum: 1 }, column: { type: 'integer', minimum: 1 },
          query: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 100 },
        },
        required: ['action'],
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
