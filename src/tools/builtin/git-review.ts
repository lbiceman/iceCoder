import { githubRepository } from './github-origin.js';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { supportsCodeQuery } from './lsp-client.js';
import { beginWorkspaceOperation } from '../../core/workspace-coordinator.js';

export interface ReviewFile {
  path: string;
  status: string;
  staged: boolean;
}

export { GitWorkspaceError } from './git-review-errors.js';
import { GitWorkspaceError, gitErrorMessage, type GitLocale } from './git-review-errors.js';
import { git, digest, changed, requireRoot } from './git-review-runner.js';

/** Git status --porcelain=v2 -z --no-renames. Skip only the metadata
 * columns so leading whitespace and newlines in the path survive. */
function collectFile(row: string, files: ReviewFile[]) {
  if (row.startsWith('? ')) {
    files.push({path:row.slice(2), staged:false, status:'?'});
    return;
  }
  const conflict = row.startsWith('u ');
  if (!conflict && !row.startsWith('1 ')) throw changed();
  let start = 0;
  for (let fields = conflict ? 10 : 8; fields > 0; fields--) {
    start = row.indexOf(' ', start) + 1;
    if (!start) throw changed();
  }
  const path = row.slice(start);
  if (!path) throw changed();
  if (conflict) files.push({path, staged:false, status:'U'});
  else {
    if (row[2] !== '.') files.push({path, staged:true, status:row[2]});
    if (row[3] !== '.') files.push({path, staged:false, status:row[3]});
  }
}

/** Read branch, commit and paths from the same snapshot. Only the review
 * path needs file details and the separate staged-index fingerprint. */
async function statusSnapshot(root: string, files?: ReviewFile[]) {
  await requireRoot(root);
  const raw = await git(root, ['--no-optional-locks','status','--porcelain=v2','-z',
    '--branch','--no-ahead-behind','--no-renames','-uall']);
  let head = '', branch = '', changed = 0;
  for (const row of raw.split('\0')) {
    if (row.startsWith('# branch.oid ')) head = row.slice(13);
    else if (row.startsWith('# branch.head ')) branch = row.slice(14);
    else if (row && !row.startsWith('# ')) {
      changed++;
      if (files) collectFile(row, files);
    }
  }
  return {branch: !branch || branch === '(detached)' ? 'HEAD' : branch,
    head: head === '(initial)' ? '' : head, changed, revision:digest(raw)};
}

export function deliveryStatus(root: string) {
  return statusSnapshot(root);
}

export async function reviewOverview(root: string) {
  const {branch,changed} = await deliveryStatus(root);
  return {branch,changed};
}

export async function reviewStatus(root: string) {
  const files: ReviewFile[] = [];
  const { branch, head, revision: fileListId } = await statusSnapshot(root, files);
  const index = await git(root, ['diff', '--cached', '--raw', '--no-abbrev', '--no-renames', '-z']);
  return { branch, head, files, fileListId, workspaceId: digest(root), revision: digest([root, branch, head, index].join('\0')) };
}

/** Resolve exactly the origin associated with the checkout under review. */
export async function reviewOrigin(root:string) {
  const url = (await git(root,['remote','get-url','origin']).catch(() => {
    throw new GitWorkspaceError('origin_missing');
  })).trim();
  const repo = await githubRepository(url);
  if (!repo) throw new GitWorkspaceError('unsupported_remote');
  return repo;
}

export async function reviewDiff(root: string, file: string, staged: boolean) {
  const status = await reviewStatus(root);
  const entry = status.files.find(item => item.path === file && item.staged === staged);
  if (!entry) throw changed();
  if (entry.status === 'U') throw new GitWorkspaceError('file_conflict');
  const untracked = entry.status === '?';
  const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/'];
  if (untracked) {
    const stat = await fs.lstat(path.join(root, file));
    if (!stat.isFile() || stat.size > 3 * 1024 * 1024) throw new GitWorkspaceError('file_size');
    args.push('--no-index', '--', '/dev/null', file);
  } else {
    if (staged) args.push('--cached');
    args.push('--', file);
  }
  const patch = await git(root, args, undefined, untracked);
  const [header, ...hunks] = patch.split(/(?=^@@ -\d)/m);
  const writable = !!patch && !patch.includes('\uFFFD') && !/^Binary files |^Submodule |^index .*160000|^[-+]Subproject commit /m.test(patch);
  const partial = writable && entry.status === 'M' && hunks.length > 0 && !/^old mode /m.test(header);
  return { header, hunks, writable, partial, diagnostics: supportsCodeQuery(file), version: digest(JSON.stringify([status.revision, file, staged, patch])) };
}

type Worktree = { directory: string; head: string; branch: string; current: boolean; locked: boolean };

async function listTrees(root: string) {
  const raw = await git(root, ['worktree', 'list', '--porcelain', '-z']);
  const cwd = await fs.realpath(root);
  const trees: Worktree[] = [];
  for (const record of raw.split('\0\0')) {
    const fields = record.split('\0');
    const value = (key: string) => fields.find(f => f.startsWith(key + ' '))?.slice(key.length + 1) || '';
    const directory = value('worktree');
    if (!directory || !value('HEAD') || fields.some(f => /^prunable\b/.test(f))) continue;
    const canonical = await fs.realpath(directory).catch(() => '');
    if (!canonical) continue;
    trees.push({
      directory: canonical, head: value('HEAD'), branch: value('branch').replace(/^refs\/heads\//, ''),
      current: path.relative(cwd, canonical) === '', locked: fields.some(f => /^locked\b/.test(f)),
    });
  }
  return trees;
}

async function localBranches(root: string) {
  const refs = await git(root, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads/']);
  return refs.split('\n').filter(Boolean).map(line => ({
    head: line.split(' ')[0], name: line.slice(line.indexOf(' ') + 1).replace(/^refs\/heads\//, ''),
  }));
}

/** Compare the committed branch only. Resolve refs to object IDs before generating any preview. */
export async function compareReview(root: string, target: string, file?: string, version?: string) {
  await requireRoot(root);
  const ref = (await localBranches(root)).find(b => b.name === target);
  if (!ref) throw changed();
  const head = (await git(root, ['rev-parse', '--verify', 'HEAD'])).trim();
  const base = (await git(root, ['merge-base', ref.head, head])).trim();
  const revision = digest([root, ref.name, ref.head, base, head].join('\0'));
  return compareTrees(root, base, head, ref, revision, file, version);
}

export async function compareTrees(root: string, base: string, head: string, ref: { head: string; name: string },
  revision: string, file?: string, version?: string, exact = false) {
  const flags = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];
  const range = head === 'WORKTREE' ? [base] : [base, head];
  const parts = (await git(root, [...flags, '--name-status', '-z', ...range, '--'])).split('\0');
  const files: ReviewFile[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (parts[i] && parts[i + 1]) files.push({ path: parts[i + 1], status: parts[i], staged: false });
  }
  if (file !== undefined) {
    if (version !== revision || !files.some(f => f.path === file)) throw changed();
    const patch = await git(root, [...flags, '--src-prefix=a/', '--dst-prefix=b/', ...range, '--', file]);
    const [header, ...hunks] = patch.split(/(?=^@@ -\d)/m);
    return { header, hunks, writable: false, partial: false, diagnostics: false, version: revision };
  }
  const [branch, commits, stat] = await Promise.all([
    exact ? head.slice(0, 10) : git(root, ['branch', '--show-current']),
    exact ? '' : git(root, ['log', '-n', '51', '--no-show-signature', '--format=%h %s', ref.head + '..' + head, '--']),
    git(root, [...flags, '--shortstat', ...range, '--']),
  ]);
  return {
    branch: branch.trim() || 'HEAD', head, files, revision,
    comparison: { base, target: ref.name, targetHead: ref.head, stat: stat.trim(),
      commits: commits.split('\n').filter(Boolean).map(s => s.slice(0, 250)) },
  };
}

// Keep the index and the working copy separate. Never enumerate the contents of untracked files.
export async function trackedChanges(root: string) {
  const flags = ['--binary', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/'];
  const [index, files] = await Promise.all([
    git(root, ['diff', ...flags, '--cached', 'HEAD', '--']),
    git(root, ['diff', ...flags, '--']),
  ]);
  if ([index, files].some(p => p.includes('\uFFFD') || /^[-+]Subproject commit |^diff --cc |^diff --combined /m.test(p))) {
    throw new GitWorkspaceError('cannot_copy');
  }
  return { index, files, token: digest(index + '\0' + files) };
}

export async function reviewWorktrees(root: string, locale: GitLocale = 'zh') {
  const status = await reviewStatus(root);
  const [trees, branches] = await Promise.all([listTrees(root), localBranches(root)]);
  let carryToken = '', warning = '';
  if (status.head && status.files.some(f => f.status !== '?')) {
    try {
      if (status.files.some(f => f.status === 'U')) throw new GitWorkspaceError('unresolved');
      carryToken = (await trackedChanges(root)).token;
    } catch (e) { warning = gitErrorMessage(e, locale); }
  }
  return { trees, branches, carryToken, warning, head: status.head, revision: status.revision };
}

async function prepareWorktree(root: string, req: ReviewAction, status: Awaited<ReturnType<typeof reviewStatus>>) {
  const trees = await listTrees(root);
  if (req.action === 'openWorktree') {
    const target = trees.find(t => !t.current && t.directory === req.path && t.head === req.baseHead);
    if (!target || target.branch !== req.baseBranch) throw changed();
    await requireRoot(target.directory);
    const common = async (cwd: string) => fs.realpath((await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trimEnd());
    if (await common(root) !== await common(target.directory)) throw changed();
    return { directory: target.directory, branch: target.branch || 'HEAD ' + target.head.slice(0, 8) };
  }
  if (!status.head) throw new GitWorkspaceError('initial_commit');
  let base = status.head;
  if (req.baseBranch !== undefined) {
    const selected = (await localBranches(root)).find(b => b.name === req.baseBranch && b.head === req.baseHead);
    if (!selected) throw changed();
    base = selected.head;
  }
  const carry = req.carryToken ? await trackedChanges(root) : undefined;
  if (carry && (base !== status.head || carry.token !== req.carryToken || status.files.some(f => f.status === 'U'))) throw changed();
  const main = trees[0]?.directory || root;
  const suffix = randomUUID().slice(0, 10);
  const branch = 'icecoder/' + suffix;
  const directory = path.join(path.dirname(main), path.basename(main) + '-ice-' + suffix);
  await git(root, ['worktree', 'add', '-b', branch, directory, base]);
  if (carry) {
    try {
      if (carry.index) await git(directory, ['apply', '--index', '--whitespace=nowarn', '-'], carry.index);
      if (carry.files) await git(directory, ['apply', '--whitespace=nowarn', '-'], carry.files);
    } catch (err) {
      throw new GitWorkspaceError('partial_copy', { directory }, err);
    }
  }
  return { directory, branch };
}

export type ReviewAction = {
  action: 'stage' | 'unstage' | 'discard' | 'commit' | 'worktree' | 'openWorktree';
  baseBranch?: string;
  baseHead?: string;
  carryToken?: string;
  path?: string;
  hunk?: number;
  version: string;
  message?: string;
};

export async function changeReview(root: string, req: ReviewAction, sessionId?: string): Promise<{
  directory?: string; branch?: string; committed?: boolean; ok?: boolean;
}> {
  const cwd = await fs.realpath(root);
  const release = beginWorkspaceOperation(cwd, 'Git 操作', sessionId);
  try {
    const { action, version, hunk } = req;
    if (action === 'commit' || action === 'worktree' || action === 'openWorktree') {
      const status = await reviewStatus(root);
      if (version !== status.revision) throw changed();
      if (action === 'commit') {
        const message = typeof req.message === 'string' ? req.message.trim() : '';
        if (!message || message.length > 4000 || !status.files.some(f => f.staged)) throw new GitWorkspaceError('stage_required');
        const tree = (await git(root, ['write-tree'])).trim();
        if ((await reviewStatus(root)).revision !== version) throw changed();
        try {
          await git(root, ['commit', '-m', message]);
        } catch (err) {
          // A hook or a lost process receipt may report failure after HEAD moved.
          // Only reconcile the exact tree, first parent and message. Never retry.
          const log = await git(root, ['log','-1','--format=%H%x00%T%x00%P%x00%B']).catch(()=>'');
          const [head, committedTree, parents, body] = log.split('\0');
          if (!head || head === status.head) throw err;
          if (committedTree !== tree || parents?.split(' ')[0] !== status.head || body?.trim() !== message) {
            throw new GitWorkspaceError('head_changed');
          }
        }
        return { committed: true };
      }
      return await prepareWorktree(cwd, req, status);
    }
    if (!['stage','unstage','discard'].includes(action) || typeof req.path !== 'string') throw changed();
    const diff = await reviewDiff(root, req.path, action === 'unstage');
    if (!diff.writable || diff.version !== version) throw changed();
    if (hunk !== undefined && (!diff.partial || !Number.isInteger(hunk) || !diff.hunks[hunk])) throw changed();
    if (action === 'discard' && !diff.partial) throw new GitWorkspaceError('cannot_discard');
    const patch = diff.header + (hunk !== undefined ? diff.hunks[hunk] : diff.hunks.join(''));
    const flags = action === 'stage' ? ['--cached'] : action === 'unstage' ? ['--cached', '--reverse'] : ['--reverse'];
    await git(root, ['apply', '--whitespace=nowarn', ...flags, '-'], patch);
    return { ok: true };
  } finally {
    release();
  }
}
