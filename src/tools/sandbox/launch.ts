import { constants, accessSync, existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkFileBoundary, sandboxEnabled, sandboxRoot } from './policy.js';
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
  return safe;
}

export function linuxArguments(root:string, cwd:string, shell:string, args:string[], interactive:boolean) {
  const system = ['/usr','/bin','/sbin','/lib','/lib64','/etc/ld.so.cache','/etc/passwd','/etc/group','/etc/localtime','/etc/alternatives'];
  return [
    '--die-with-parent','--unshare-all','--cap-drop','ALL',...(interactive ? [] : ['--new-session']),
    ...system.flatMap(p=>['--ro-bind-try',p,p]),
    '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--dir','/tmp/home',
    '--bind',root,root,'--chdir',cwd,'--',shell,...args,
  ];
}

export function prepareShellLaunch(input:ShellLaunch, workDir:string, interactive=false):
    ShellLaunch & {sandboxed:boolean;cleanup?:()=>void} {
  if (!sandboxEnabled()) return {...input, sandboxed:false};
  const root = sandboxRoot(workDir);
  const cwd = realpathSync.native(input.cwd);
  checkFileBoundary(root,cwd);
  const env = sandboxEnvironment(input.env);
  if (process.platform==='win32') {
    env.npm_config_offline = 'true';
    env.npm_config_update_notifier = 'false';
    return {...windowsLaunch(root,cwd,interactive ? undefined : input.args.at(-1)),env,sandboxed:true};
  }
  // Avoid user startup files, inherited agent sockets and executable search
  // paths referring to host home directories.
  env.PATH = '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
  env.HOME = '/tmp/home';
  env.TMPDIR = '/tmp';
  const shell = existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
  const args = interactive ? (shell.endsWith('bash') ? ['--noprofile','--norc','-i'] : ['-i']) : input.args;
  if (process.platform==='linux') {
    const file = ['/usr/bin/bwrap','/bin/bwrap'].find(p=>existsSync(p));
    if (!file) throw Error('Linux 沙箱需要 bubblewrap。请安装后重试，命令未执行。');
    accessSync(file,constants.X_OK);
    return {file,args:linuxArguments(root,cwd,shell,args,interactive),cwd,env,sandboxed:true};
  }
  if (process.platform==='darwin' && existsSync('/usr/bin/sandbox-exec')) {
    const profile = '(version 1)(deny default)(allow process-exec process-fork sysctl-read mach-lookup file-read-metadata)' +
      '(allow file-read* (subpath "/usr")(subpath "/bin")(subpath "/sbin")(subpath "/System")(subpath "/Library")(subpath "/private/etc")(subpath "/dev"))' +
      '(allow file-read* file-write* (subpath (param "ROOT"))(subpath (param "TMP"))(literal "/dev/null")(literal "/dev/tty"))';
    const temp = mkdtempSync(path.join(realpathSync.native(tmpdir()),'ice-shell-'));
    env.TMPDIR = temp;
    env.HOME = temp;
    return {file:'/usr/bin/sandbox-exec',args:['-D','ROOT='+root,'-D','TMP='+temp,'-p',profile,shell,...args],cwd,env,sandboxed:true,
      cleanup:()=>{ try { rmSync(temp,{recursive:true,force:true}); } catch { /* in use */ } }};
  }
  throw Error('当前系统没有可用的进程沙箱，命令未执行。');
}
