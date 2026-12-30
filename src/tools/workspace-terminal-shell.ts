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

// The isolated interactive shell skips all profiles. Bootstrap once before
// readline accepts input, without sending commands through the user's PTY.
// MSYS resolves / relative to the running Git installation. Only source
// bundled scripts, never a workspace, HOME or PATH-provided startup file.
const gitBranch = '`__git_ps1`'; // Same prompt substitution as Git for Windows.
const isolatedBashStartup = String.raw`
unset PROMPT_COMMAND
for _ice_dir in /mingw*/share/git/completion /clang*/share/git/completion /usr/share/git/completion /usr/share/git-core/contrib/completion; do
  [[ -r "$_ice_dir/git-completion.bash" ]] || continue
  . "$_ice_dir/git-completion.bash"
  [[ ! -r "$_ice_dir/git-prompt.sh" ]] || . "$_ice_dir/git-prompt.sh"
  break
done
unset _ice_dir
if ! complete -p git &>/dev/null && [[ -r /usr/share/bash-completion/completions/git ]]; then
  . /usr/share/bash-completion/completions/git
fi
if ! declare -F __git_ps1 >/dev/null && [[ -r /usr/lib/git-core/git-sh-prompt ]]; then
  . /usr/lib/git-core/git-sh-prompt
fi
PROMPT_DIRTRIM=3
PS1='\[\e[32m\]\u@\h \[\e[33m\]\w'
if declare -F __git_ps1 >/dev/null; then
  PS1+='\[\e[36m\]${gitBranch}'
fi
PS1+='\[\e[0m\]\n$ '
case "$OSTYPE" in msys*|cygwin*|linux*) alias ls='ls --color=auto' ;; esac
`.trim();

export function configureIsolatedTerminal(launch: ShellLaunch, shell: string) {
  launch.env.TERM = 'xterm-256color';
  launch.env.COLORTERM = 'truecolor';
  if (/(?:^|[\\/])bash(?:\.exe)?$/i.test(shell)) {
    launch.env.PROMPT_COMMAND = isolatedBashStartup;
  }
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
