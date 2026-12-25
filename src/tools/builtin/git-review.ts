import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { supportsCodeQuery } from './lsp-client.js';
import { resolveGitExecutable } from './git-tool.js';
import { beginWorkspaceOperation } from '../../core/workspace-coordinator.js';

export interface ReviewFile {
  path: string;
  status: string;
  staged: boolean;
}

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const changed = () => new Error('工作区已变化，请刷新后重新审查。');

export class GitWorkspaceError extends Error {
  constructor(readonly code: 'not_repository' | 'not_root' | 'workspace_missing' | 'git_missing' | 'unsupported_remote', message: string) {
    super(message);
  }
}

/** All arguments are argv. Patches are always regenerated from Git, never sent by the client. */
function git(cwd: string, args: string[], input?: string, allowDiffExit = false): Promise<string> {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete (env as NodeJS.ProcessEnv)[key];
  return new Promise((resolve, reject) => {
    const child = execFile(resolveGitExecutable(), ['--literal-pathspecs', '-c', 'core.quotepath=false', ...args], {
      cwd, env, timeout: 30000, maxBuffer: 3 * 1024 * 1024, windowsHide: true, encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (!error || (allowDiffExit && error.code === 1 && stdout.startsWith('diff --git '))) {
        resolve(stdout);
      } else if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        // execFile reports ENOENT for both a missing executable and a missing cwd.
        reject(error.code === 'ENOTDIR' || !existsSync(cwd)
          ? new GitWorkspaceError('workspace_missing', '当前项目目录不存在，请重新打开项目。')
          : new GitWorkspaceError('git_missing', '找不到 Git。请确认 git --version 可用，检查 PATH 或 ICE_GIT_EXECUTABLE，然后重启 iceCoder。'));
      } else if (/^fatal: not a git repository/im.test(stderr)) {
        reject(new GitWorkspaceError('not_repository', '当前目录不是 Git 仓库，请打开包含 .git 的项目根目录。'));
      } else {
        reject(new Error(error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
          ? '差异超过 3 MB，请使用本地编辑器查看。'
          : stderr.trim().slice(0, 500) || '无法执行 Git，请检查仓库和 Git 安装。'));
      }
    });
    child.stdin?.on('error', () => { /* Git reports failure via exit status. */ });
    child.stdin?.end(input);
  });
}

async function requireRoot(root: string) {
  if ((await git(root, ['rev-parse', '--show-prefix'])).trim()) {
    throw new GitWorkspaceError('not_root', '请打开 Git 仓库的根目录，再审查变更。');
  }
}

/** Read only the summary for the welcome page. Avoid building patches and index hashes. */
export async function reviewOverview(root: string) {
  await requireRoot(root);
  const [branch, changes] = await Promise.all([
    git(root, ['branch', '--show-current']),
    git(root, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--no-renames', '-uall']),
  ]);
  return { branch: branch.trim() || 'HEAD', changed: changes.split('\0').filter(Boolean).length };
}

export async function reviewStatus(root: string) {
  await requireRoot(root);
  const raw = await git(root, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--no-renames', '-uall']);
  const files: ReviewFile[] = [];
  for (const line of raw.split('\0')) {
    if (!line) continue;
    const file = line.slice(3);
    if (/^(?:DD|AU|UD|UA|DU|AA|UU)/.test(line)) {
      files.push({ path: file, staged: false, status: 'U' });
      continue;
    }
    if (line[0] !== ' ' && line[0] !== '?') files.push({ path: file, staged: true, status: line[0] });
    if (line[1] !== ' ') files.push({ path: file, staged: false, status: line[1] });
  }
  const branch = (await git(root, ['branch', '--show-current'])).trim() || 'HEAD';
  const head = (await git(root, ['rev-parse', '--verify', 'HEAD']).catch(() => '')).trim();
  const index = await git(root, ['diff', '--cached', '--raw', '--no-abbrev', '--no-renames', '-z']);
  return { branch, head, files, workspaceId: digest(root), revision: digest([root, branch, head, index].join('\0')) };
}

/** Resolve exactly the origin associated with the checkout under review. */
export async function reviewOrigin(root:string) {
  const url = (await git(root,['remote','get-url','origin']).catch(() => {
    throw new Error('无法读取 origin 远端。请先配置 GitHub 仓库并推送当前分支。仍可在“工作树”里比较本地提交。');
  })).trim();
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([a-z0-9_-]+\/[a-z0-9_.-]+?)(?:\.git)?$/i.exec(url);
  if (!match || match[1].split('/').some(part=>/^\.+$/.test(part))) {
    throw new GitWorkspaceError('unsupported_remote', 'PR / CI 目前仅支持 github.com 仓库。当前项目仍可使用代码审查和工作树。');
  }
  return match[1];
}

export async function reviewDiff(root: string, file: string, staged: boolean) {
  const status = await reviewStatus(root);
  const entry = status.files.find(item => item.path === file && item.staged === staged);
  if (!entry) throw changed();
  if (entry.status === 'U') throw new Error('此文件有合并冲突，请先在编辑器中解决。');
  const untracked = entry.status === '?';
  const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/'];
  if (untracked) {
    const stat = await fs.lstat(path.join(root, file));
    if (!stat.isFile() || stat.size > 3 * 1024 * 1024) throw new Error('仅支持预览 3 MB 以内的普通新增文件。');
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
  const flags = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];
  const parts = (await git(root, [...flags, '--name-status', '-z', base, head, '--'])).split('\0');
  const files: ReviewFile[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    if (parts[i] && parts[i + 1]) files.push({ path: parts[i + 1], status: parts[i], staged: false });
  }
  if (file !== undefined) {
    if (version !== revision || !files.some(f => f.path === file)) throw changed();
    const patch = await git(root, [...flags, '--src-prefix=a/', '--dst-prefix=b/', base, head, '--', file]);
    const [header, ...hunks] = patch.split(/(?=^@@ -\d)/m);
    return { header, hunks, writable: false, partial: false, diagnostics: false, version: revision };
  }
  const [branch, commits, stat] = await Promise.all([
    git(root, ['branch', '--show-current']),
    git(root, ['log', '-n', '51', '--no-show-signature', '--format=%h %s', ref.head + '..' + head, '--']),
    git(root, [...flags, '--shortstat', base, head, '--']),
  ]);
  return {
    branch: branch.trim() || 'HEAD', head, files, revision,
    comparison: { base, target: ref.name, targetHead: ref.head, stat: stat.trim(),
      commits: commits.split('\n').filter(Boolean).map(s => s.slice(0, 250)) },
  };
}

// Keep the index and the working copy separate. Never enumerate the contents of untracked files.
async function trackedChanges(root: string) {
  const flags = ['--binary', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/'];
  const [index, files] = await Promise.all([
    git(root, ['diff', ...flags, '--cached', 'HEAD', '--']),
    git(root, ['diff', ...flags, '--']),
  ]);
  if ([index, files].some(p => p.includes('\uFFFD') || /^[-+]Subproject commit |^diff --cc |^diff --combined /m.test(p))) {
    throw new Error('含冲突、子模块或无法解码的改动，不能自动复制。');
  }
  return { index, files, token: digest(index + '\0' + files) };
}

export async function reviewWorktrees(root: string) {
  const status = await reviewStatus(root);
  const [trees, branches] = await Promise.all([listTrees(root), localBranches(root)]);
  let carryToken = '', warning = '';
  if (status.head && status.files.some(f => f.status !== '?')) {
    try {
      if (status.files.some(f => f.status === 'U')) throw new Error('请先处理合并冲突。');
      carryToken = (await trackedChanges(root)).token;
    } catch (e) { warning = (e as Error).message; }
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
  if (!status.head) throw new Error('请先完成首次提交。');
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
      throw new Error('已创建 ' + directory + '，改动未完全复制，原目录未变。请刷新工作树列表并检查。' + (err as Error).message);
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
        if (!message || message.length > 4000 || !status.files.some(f => f.staged)) throw new Error('请先暂存改动并输入提交说明。');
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
            throw Error('提交期间 HEAD 已变化，请刷新并核对历史，避免重复提交。');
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
    if (action === 'discard' && !diff.partial) throw new Error('仅支持撤销已跟踪文件中的文本修改。');
    const patch = diff.header + (hunk !== undefined ? diff.hunks[hunk] : diff.hunks.join(''));
    const flags = action === 'stage' ? ['--cached'] : action === 'unstage' ? ['--cached', '--reverse'] : ['--reverse'];
    await git(root, ['apply', '--whitespace=nowarn', ...flags, '-'], patch);
    return { ok: true };
  } finally {
    release();
  }
}
