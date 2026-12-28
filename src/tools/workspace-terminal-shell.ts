import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { augmentPathForShellSpawn, bashCandidates, isExecutableFile, resolveGitExecutable } from './shell-spawn-env.js';
import { sandboxEnvironment, windowsBashExecutables, type ShellLaunch } from './sandbox/launch.js';
import { windowsLaunch } from './sandbox/windows.js';

function executable(file: string) {
  if (!isExecutableFile(file)) return false;
  try { accessSync(file, constants.X_OK); return true; } catch { return false; }
}

function installedBash() {
  return bashCandidates(resolveGitExecutable(), process.env.PATH ?? '', process.platform === 'win32');
}

// Git Bash may exist and still fail during MSYS initialization in an
// AppContainer. Never probe on the host or give the container extra access.
export async function windowsSandboxBash(root: string): Promise<string | undefined> {
  if (process.platform !== 'win32') return;
  const candidates = windowsBashExecutables(root);
  if (!candidates.size) return;
  const launch = windowsLaunch(root, root, { probeBash: true });
  const deadline = Date.now() + 3000;
  for (const file of candidates) {
    const timeout = deadline - Date.now();
    if (timeout <= 0) break;
    const available = await new Promise<boolean>(resolve => {
      execFile(launch.file, [...launch.args, file], {
        cwd: launch.cwd, env: sandboxEnvironment(process.env), windowsHide: true, timeout, maxBuffer: 65536,
      }, (error, stdout) => {
        if (error?.killed) launch.cleanup();
        resolve(!error && /^ICE_BASH_\d+\./m.test(stdout));
      });
    });
    if (available) return file;
  }
}

/** Only called after the shared launch policy has selected an unsandboxed PTY. */
export function launchWorkspaceShell<T>(system: ShellLaunch, spawn: (shell: ShellLaunch) => T) {
  const windows = process.platform === 'win32';
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: augmentPathForShellSpawn(process.env.PATH), TERM:'xterm-256color', COLORTERM:'truecolor' };
  // The desktop backend uses Electron as Node. This is not a user preference.
  delete env.ELECTRON_RUN_AS_NODE;
  const candidates = installedBash();
  for (const bash of candidates) {
    if (!executable(bash)) continue;
    const shell = { cwd:system.cwd, file:bash, args:windows ? ['--login','-i'] : ['-i'],
      env: windows ? { ...env, CHERE_INVOKING:'1' } : env };
    try { return { proc:spawn(shell), file:bash }; }
    catch { /* The executable may have disappeared, or its runtime may be missing. */ }
  }
  const fallback = !windows && (candidates.includes(system.file) || !executable(system.file))
    ? { file:'/bin/sh', args:['-i'] }
    : system;
  return { proc:spawn({ ...fallback, cwd:system.cwd, env }), file:fallback.file };
}
