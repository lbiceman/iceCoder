import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolveGitExecutable } from './git-tool.js';
import { GitWorkspaceError } from './git-review-errors.js';

export const digest = (s: string) => createHash('sha256').update(s).digest('hex');
export const changed = () => new GitWorkspaceError('workspace_changed');

/** All arguments are argv. Patches are always regenerated from Git, never sent by the client. */
export function git(cwd: string, args: string[], input?: string, allowDiffExit = false): Promise<string> {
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
          ? new GitWorkspaceError('workspace_missing')
          : new GitWorkspaceError('git_missing'));
      } else if (/^fatal: not a git repository/im.test(stderr)) {
        reject(new GitWorkspaceError('not_repository'));
      } else if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        reject(new GitWorkspaceError('diff_size'));
      } else if (args[0] === 'check-ref-format' && error.code === 1) {
        reject(new GitWorkspaceError('invalid_branch'));
      } else if (args[0] === 'merge' && /not possible to fast-forward/i.test(stderr)) {
        reject(new GitWorkspaceError('ff_only'));
      } else if (args[0] === 'push' && /\[rejected\].*\((?:non-fast-forward|fetch first)\)/i.test(stdout + stderr)) {
        reject(new GitWorkspaceError('push_rejected'));
      } else if (/^fatal: (?:unable to auto-detect email address|no email was given)/im.test(stderr)) {
        reject(new GitWorkspaceError('identity_missing'));
      } else if (/^fatal: a branch named .* already exists/im.test(stderr)) {
        reject(new GitWorkspaceError('branch_exists'));
      } else {
        const text = stderr.trim().replace(/(https?:\/\/)[^\s/]+@/gi, '$1***@').slice(0, 500);
        reject(text ? new Error(text) : new GitWorkspaceError('git_failed'));
      }
    });
    child.stdin?.on('error', () => { /* Git reports failure via exit status. */ });
    child.stdin?.end(input);
  });
}

export async function requireRoot(root: string) {
  if ((await git(root, ['rev-parse', '--show-prefix'])).trim()) {
    throw new GitWorkspaceError('not_root');
  }
}
