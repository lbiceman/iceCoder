import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withStoreClaim } from '../../core/process-claims.js';
import { resolveGitExecutable } from '../../tools/builtin/git-tool.js';
import type { AgentFileChange } from './agent-result.js';

export class WorktreeConflict extends Error {
  constructor(message: string, readonly files: string[]) { super(message); }
}

export interface AgentWorktree {
  parent: string;
  root: string;
  base: string;
  paths: string[];
  context?: { paths:string[]; patch:Buffer; baseline:string };
}

function git(cwd: string, args: string[], stdin?: Buffer, index?: string): Promise<Buffer> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key];
  if (index) env.GIT_INDEX_FILE = index;
  return new Promise((resolve, reject) => {
    const child = execFile(resolveGitExecutable(), ['--literal-pathspecs', ...args], {
      cwd, env, encoding: 'buffer', windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.toString().trim().slice(0, 800) || error.message));
      else resolve(stdout);
    });
    child.stdin?.on('error', () => { /* execFile reports early exits */ });
    child.stdin?.end(stdin);
  });
}

export function validWritePath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 512
    && !/[\x00-\x1f\\:*?"<>|]/.test(value)
    && value.split('/').every(part => !!part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git');
}

async function contextPatch(parent:string, base:string, paths:string[]) {
  const files = splitZero(await git(parent,['ls-tree','-z',base,'--',...paths]));
  if (files.length !== paths.length || files.some(entry=>!/^100(?:644|755) blob /.test(entry)
      || !paths.includes(entry.slice(entry.indexOf('\t')+1)))) throw new Error('Context paths must be tracked regular files');
  const patch = await git(parent,['diff','--no-ext-diff','--no-textconv','--binary','--full-index','--no-renames',
    '--src-prefix=a/','--dst-prefix=b/',base,'--',...paths]);
  if (/^(?:deleted file mode|new mode 120000|new file mode)/m.test(patch.toString())) {
    throw new Error('Removed or replaced context file');
  }
  return patch;
}

export async function createAgentWorktree(parent: string, paths: string[], contextPaths:string[]=[]): Promise<AgentWorktree> {
  if (!paths.length || paths.length > 64 || !paths.every(validWritePath)) throw new Error('Invalid worktree paths');
  if(contextPaths.length>64 || contextPaths.some(p=>!validWritePath(p)||paths.includes(p))) throw new Error('Invalid context paths');
  const top = (await git(parent, ['rev-parse', '--show-toplevel'])).toString().trim();
  if (path.relative(await fs.realpath(parent), await fs.realpath(top))) throw new Error('Use the repository root for worktree isolation');
  const base = (await git(parent, ['rev-parse', '--verify', 'HEAD'])).toString().trim();
  const patch=contextPaths.length?await contextPatch(parent,base,contextPaths):undefined;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ice-agent-'));
  let ready=false;
  try {
    await serializeRepositoryChange(parent, () => git(parent, ['worktree', 'add', '--detach', root, base]));
    ready=true;
    if(patch){
      if(patch.length)await git(root,['apply','--index','--whitespace=nowarn','-'],patch);
      const baseline=(await git(root,['write-tree'])).toString().trim();
      return {parent,root,base,paths,context:{paths:contextPaths,patch,baseline}};
    }
    return { parent, root, base, paths };
  } catch (err) {
    if(ready)await removeAgentWorktree({parent,root,base,paths}).catch(()=>undefined);
    else await fs.rmdir(root).catch(() => undefined);
    throw err;
  }
}

const merges = new Map<string, Promise<void>>();

/** Git enumerates sibling registrations on add/remove. Protect incomplete
 * worktree metadata and final parent edits, while child commands run in parallel. */
async function serializeRepositoryChange<T>(parent: string, apply: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const key = await fs.realpath(parent);
  const prior = merges.get(key) ?? Promise.resolve();
  // Queue siblings locally and protect the final check/apply across app
  // processes. The shared claim lives outside the checkout.
  // A merge holds the claim across several Git processes and two parent
  // checks. Give it the same wait budget as a Git command, without ever
  // revoking a live owner's claim or applying a cancelled merge.
  const current = prior.then(() => withStoreClaim(path.join(key, '.git'), apply, {timeoutMs:60_000, signal}));
  const done = current.then(() => {}, () => {});
  merges.set(key, done);
  try { return await current; }
  finally { if (merges.get(key) === done) merges.delete(key); }
}

function splitZero(bytes: Buffer): string[] {
  return bytes.toString('utf8').split('\0').filter(Boolean);
}

const patchOptions = ['--no-ext-diff','--no-textconv','--no-renames','--binary','--full-index','--src-prefix=a/','--dst-prefix=b/'];

// Merge only ordinary text edits. Both worktrees and the real staging area remain
// untouched until we have a clean patch against the current parent's content.
async function mergeTextEdits(parent:string, base:string, names:string[], local:Buffer, incoming:Buffer) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ice-merge-'));
  const index = path.join(dir, 'index');
  const run = (args:string[], input?:Buffer) => git(parent, args, input, index);
  try {
    await run(['read-tree', base]);
    await run(['apply','--cached','--whitespace=nowarn','-'], local);
    const snapshot = (await run(['write-tree'])).toString().trim();
    await run(['apply','--cached','--3way','--whitespace=nowarn','-'], incoming);
    const diff = ['diff','--cached', ...patchOptions, snapshot, '--', ...names];
    const patch = await run(diff);
    const stats = splitZero(await run(['diff','--cached','--no-renames','--no-textconv','--numstat','-z',snapshot,'--',...names]));
    return {patch,stats};
  } finally {
    await fs.rm(index, {force:true});
    await fs.rm(index+'.lock', {force:true});
    await fs.rmdir(dir);
  }
}

export async function mergeAgentWorktree(
  tree: AgentWorktree,
  beforeApply: (files: AgentFileChange[]) => Promise<void>,
  signal?: AbortSignal,
): Promise<AgentFileChange[]> {
  const { root, parent, base, paths } = tree;
  signal?.throwIfAborted();
  if ((await git(root, ['rev-parse', 'HEAD'])).toString().trim() !== base) throw new Error('Child HEAD changed');
  // Limit staging to explicitly authorized files. Report any unexpected output for manual review.
  const extras = splitZero(await git(root, ['ls-files', '--others', '--exclude-standard', '-z']));
  if (extras.some(file => !paths.includes(file))) throw new Error('Untracked changes outside write_paths');
  if (extras.length) await git(root, ['add', '--', ...extras]);
  await git(root, ['add', '-u', '--', '.']);
  const diff = ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames', tree.context?.baseline ?? base];
  const names = splitZero(await git(root, [...diff, '--name-only', '-z']));
  if (names.some(file => !paths.includes(file))) throw new Error('Tracked changes outside write_paths');
  async function recheckContext(){
    if(tree.context && !(await contextPatch(parent,base,tree.context.paths)).equals(tree.context.patch)){
      throw new WorktreeConflict('Parent context changed. Recheck the dependent files before merging.',tree.context.paths);
    }
  }
  if (names.length === 0) { await recheckContext(); return []; }
  const raw = (await git(root, [...diff, '--raw', '-z'])).toString().split('\0');
  const stats = splitZero(await git(root, [...diff, '--numstat', '-z']));
  const changes = names.map((file, i): AgentFileChange => {
    const [from, to, , , status] = raw[i * 2].slice(1).split(' ');
    if (![from, to].every(mode => ['000000', '100644', '100755'].includes(mode))
        || raw[i * 2 + 1] !== file) throw new Error('Unsupported worktree entry');
    const [add, del] = stats[i].split('\t');
    return { path: file, additions: Number(add) || 0, deletions: Number(del) || 0,
      created: status === 'A', deleted: status === 'D' };
  });
  const patch = await git(root, [...diff, '--binary', '--full-index', '--src-prefix=a/', '--dst-prefix=b/']);
  return serializeRepositoryChange(parent, async () => {
    signal?.throwIfAborted();
    await beforeApply(changes);
    async function checkParent() {
      if ((await git(parent, ['rev-parse', 'HEAD'])).toString().trim() !== base) throw new Error('Parent HEAD changed');
      const staged = splitZero(await git(parent, ['diff','--cached','--no-renames','--name-only','-z',base,'--',...names]));
      if (staged.length) throw new WorktreeConflict('Concurrent staged changes: ' + staged.join(', '),staged);
    }
    await checkParent();
    const parentDiff = () => git(parent, ['diff',...patchOptions,base,'--',...names]);
    const local = await parentDiff();
    let finalPatch = patch;
    let applied = changes;
    if (local.length) {
      const concurrent = splitZero(await git(parent, ['diff','--no-renames','--name-only','-z',base,'--',...names]));
      const conflict = new WorktreeConflict('Concurrent parent edits: ' + concurrent.join(', ') + '. Review the retained worktree.',concurrent);
      const unsafe = /^(?:deleted file mode|new file mode|old mode|new mode|GIT binary patch|Binary files )/m;
      if (unsafe.test(local.toString()) || unsafe.test(patch.toString())) throw conflict;
      const attrs = splitZero(await git(parent, ['check-attr','-z','merge','--',...names]));
      if (attrs.some((v,i) => i % 3 === 2 && !['unspecified','set','text'].includes(v))) throw conflict;
      const merged = await mergeTextEdits(parent,base,names,local,patch).catch(() => { throw conflict; });
      finalPatch = merged.patch;
      applied = merged.stats.map(line => {
        const [added,removed,file] = line.split('\t');
        if (!names.includes(file) || added === '-') throw conflict;
        return { path:file, additions:Number(added), deletions:Number(removed), created:false, deleted:false };
      });
    }
    if (finalPatch.length) await git(parent, ['apply', '--check', '--whitespace=nowarn', '-'], finalPatch);
    await recheckContext();
    await checkParent();
    if (!(await parentDiff()).equals(local)) throw new WorktreeConflict('Parent edits changed during merge.',names);
    signal?.throwIfAborted();
    if (finalPatch.length) await git(parent, ['apply', '--whitespace=nowarn', '-'], finalPatch);
    return applied;
  }, signal);
}

export async function removeAgentWorktree(tree: AgentWorktree): Promise<void> {
  await serializeRepositoryChange(tree.parent, () => git(tree.parent, ['worktree', 'remove', '--force', tree.root]));
}
