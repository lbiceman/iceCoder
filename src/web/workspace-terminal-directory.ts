import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { sandboxEnabled, sandboxRoot, UnsafeSandboxRootError } from '../tools/sandbox/policy.js';

// A session can default to the desktop server's own data directory. Never
// grant that directory to AppContainer or change the agent's workspace.
export function terminalDirectory(workspace: string, sessionsDir: string, id: string) {
  if (!sandboxEnabled()) return { cwd: workspace, sandbox: false, standalone: false };
  try {
    return { cwd: sandboxRoot(workspace), sandbox: true, standalone: false };
  } catch (error) {
    // A missing project, an unreadable config or a filesystem error must
    // remain visible. Only a known policy rejection gets a separate folder.
    if (!(error instanceof UnsafeSandboxRootError)) throw error;
  }
  const key = createHash('sha256').update(path.resolve(sessionsDir)).update('\0').update(id).digest('hex').slice(0, 16);
  const base = privateDirectory(realpathSync.native(homedir()), 'iceCoder-workspaces');
  const cwd = privateDirectory(base, 'terminal-' + key);
  return { cwd: sandboxRoot(cwd), sandbox: true, standalone: true };
}

function privateDirectory(parent: string, name: string) {
  const dir = path.join(parent, name);
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const info = lstatSync(dir);
  if (info.isSymbolicLink() || !info.isDirectory() || path.relative(dir, realpathSync.native(dir))) {
    throw Error('独立终端目录不可用，请打开项目后重试。');
  }
  return dir;
}
