import { constants, accessSync, existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { approvedCommandDirectories, checkFileBoundary, sandboxEnabled, sandboxRoot, within } from './policy.js';
import { bashCandidates, isExecutableFile, resolveGitExecutable } from '../shell-spawn-env.js';
import { windowsLaunch } from './windows.js';

export interface ShellLaunch {
  file: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export function sandboxEnvironment(env:NodeJS.ProcessEnv) {
  const safe:NodeJS.ProcessEnv = {};
  for (const [key,value] of Object.entries(env)) {
    if (value && /^(path|pathext|systemroot|windir|comspec|programfiles(?:\(x86\))?|programw6432|localappdata|processor_architecture|number_of_processors|lang|lc_all|term|colorterm|tz)$/i.test(key)) {
      safe[key] = value;
    }
  }
  // Prefer the shell host's augmented PATH over an inherited Path. Check the
  // plain copy because Windows process.env itself ignores key casing.
  if (safe.PATH) {
    for (const key of Object.keys(safe)) {
      if (key !== 'PATH' && key.toLowerCase() === 'path') delete safe[key];
    }
  }
  return safe;
}

export function linuxArguments(root:string, cwd:string, shell:string, args:string[], interactive:boolean, extras:string[] = []) {
  const system = ['/usr','/bin','/sbin','/lib','/lib64','/etc/ld.so.cache','/etc/passwd','/etc/group','/etc/localtime','/etc/alternatives'];
  return [
    '--die-with-parent','--unshare-all','--cap-drop','ALL',...(interactive ? [] : ['--new-session']),
    ...system.flatMap(p=>['--ro-bind-try',p,p]),
    '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--dir','/tmp/home',
    '--bind',root,root,...extras.flatMap(p=>['--bind',p,p]),'--chdir',cwd,'--',shell,...args,
  ];
}

/** The launcher itself is not the prompt displayed inside the terminal. */
function executable(file: string) {
  try { accessSync(file,constants.X_OK); return true; } catch { return false; }
}

export function sandboxInteractiveShell(platform = process.platform, available = executable) {
  if (platform === 'win32') return 'cmd.exe';
  const shell = ['/bin/bash','/usr/bin/bash','/bin/sh','/usr/bin/sh'].find(available);
  if (!shell) throw Error('找不到沙箱可用的 Bash 或 sh，命令未执行。');
  return shell;
}

export function windowsBashExecutables(root: string) {
  const candidates = new Set<string>();
  for (const file of bashCandidates(resolveGitExecutable(), process.env.PATH ?? '', true)) {
    if (!/^[a-z]:\\/i.test(file) || !isExecutableFile(file)) continue;
    try {
      const real = realpathSync.native(file);
      if (/^[a-z]:\\/i.test(real) && !within(root, real)) candidates.add(real);
    } catch { /* Stale PATH entry. */ }
  }
  return candidates;
}

export function prepareShellLaunch(input:ShellLaunch, workDir:string, interactive=false):
    ShellLaunch & {sandboxed:boolean;cleanup?:()=>void} {
  const extras = interactive ? [] : approvedCommandDirectories(workDir);
  if (!sandboxEnabled()) {
    if (extras.length) throw Error('沙箱授权已失效。');
    return {...input, sandboxed:false};
  }
  const root = sandboxRoot(workDir);
  const cwd = realpathSync.native(input.cwd);
  checkFileBoundary(root,cwd);
  const env = sandboxEnvironment(input.env);
  env.npm_config_offline = 'true';
  env.npm_config_update_notifier = 'false';
  if (process.platform==='win32') {
    const git = resolveGitExecutable();
    const key = Object.keys(env).find(k=>k.toLowerCase()==='path') || 'PATH';
    const dirs: string[] = [];
    if (path.isAbsolute(git) && existsSync(git) && !within(root, realpathSync.native(git))) {
      dirs.push(path.dirname(git));
    }
    const [bash] = windowsBashExecutables(root);
    if (bash) dirs.push(path.dirname(bash));
    if (dirs.length) env[key] = [...new Set([...dirs, env[key]].filter(Boolean))].join(';');
    return {...windowsLaunch(root,cwd,interactive ? undefined : input.args.at(-1),extras),env,sandboxed:true};
  }
  // Avoid user startup files, inherited agent sockets and executable search
  // paths referring to host home directories.
  env.PATH = '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
  function isolatedHome(home: string) {
    env.HOME = home;
    env.TMPDIR = home;
    env.XDG_CACHE_HOME = home + '/.cache';
    env.npm_config_cache = home + '/.npm';
  }
  const shell = sandboxInteractiveShell();
  const args = interactive ? (shell.endsWith('bash') ? ['--noprofile','--norc','-i'] : ['-i']) : input.args;
  if (process.platform==='linux') {
    isolatedHome('/tmp/home');
    const file = ['/usr/bin/bwrap','/bin/bwrap'].find(executable);
    if (!file) throw Error('Linux 沙箱需要 bubblewrap。请安装后重试，命令未执行。');
    return {file,args:linuxArguments(root,cwd,shell,args,interactive,extras),cwd,env,sandboxed:true};
  }
  if (process.platform==='darwin' && existsSync('/usr/bin/sandbox-exec')) {
    const additional = extras.map((_,i)=>'(subpath (param "EXTRA'+i+'"))').join('');
    const profile = '(version 1)(deny default)(allow process-exec process-fork sysctl-read mach-lookup file-read-metadata)' +
      '(allow file-read* (subpath "/usr")(subpath "/bin")(subpath "/sbin")(subpath "/System")(subpath "/Library")(subpath "/private/etc")(subpath "/dev"))' +
      '(allow file-read* file-write* (subpath (param "ROOT"))(subpath (param "TMP"))(literal "/dev/null")(literal "/dev/tty")'+additional+')';
    const temp = mkdtempSync(path.join(realpathSync.native(tmpdir()),'ice-shell-'));
    isolatedHome(temp);
    return {file:'/usr/bin/sandbox-exec',args:['-D','ROOT='+root,'-D','TMP='+temp,...extras.flatMap((p,i)=>['-D','EXTRA'+i+'='+p]),'-p',profile,shell,...args],cwd,env,sandboxed:true,
      cleanup:()=>{ try { rmSync(temp,{recursive:true,force:true}); } catch { /* in use */ } }};
  }
  throw Error('当前系统没有可用的进程沙箱，命令未执行。');
}
