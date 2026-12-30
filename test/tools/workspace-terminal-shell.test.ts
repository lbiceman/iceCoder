import path from 'node:path';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { bashCandidates } from '../../src/tools/shell-spawn-env.js';
import { configureIsolatedTerminal, launchWorkspaceShell } from '../../src/tools/workspace-terminal-shell.js';
import { sandboxEnvironment } from '../../src/tools/sandbox/launch.js';
import { resolveGitExecutable } from '../../src/tools/builtin/git-tool.js';

afterEach(() => vi.unstubAllEnvs());

it('only bootstraps isolated interactive Bash, without inheriting host startup commands', () => {
  const env = sandboxEnvironment({TERM:'dumb', PROMPT_COMMAND:'host-command', BASH_ENV:'host-profile'});
  const launch = {file:'launcher',args:['--noprofile','--norc','-i'],cwd:'/example',env};
  configureIsolatedTerminal(launch,'cmd.exe');
  expect(env.PROMPT_COMMAND).toBeUndefined();
  expect(env.BASH_ENV).toBeUndefined();
  configureIsolatedTerminal(launch,'/bin/sh');
  expect(env.PROMPT_COMMAND).toBeUndefined();
  for (const bash of ['D:\\Custom Git\\bin\\bash.exe','/bin/bash']) {
    const shell = {...launch,env:{...env}};
    configureIsolatedTerminal(shell,bash);
    expect(shell.env).toMatchObject({TERM:'xterm-256color',COLORTERM:'truecolor'});
    expect(shell.env.PROMPT_COMMAND).toMatch(/^unset PROMPT_COMMAND\n/);
    expect(shell.env.PROMPT_COMMAND).not.toMatch(/host-command|host-profile|\$HOME|\.bashrc|\/example/);
    expect(shell.args).toEqual(['--noprofile','--norc','-i']);
  }
});

it('uses the Git installation before PATH and excludes WSL launchers and relative paths', () => {
  const search = String.raw`C:\Windows\System32;.;C:\Users\test\AppData\Local\Microsoft\WindowsApps;"E:\alternate tools"`;
  for (const git of ['cmd/git.exe','bin/git.exe','mingw64/bin/git.exe','usr/bin/git.exe']) {
    const candidates = bashCandidates(path.win32.join('D:/my git',git),search,true);
    expect(candidates[0]).toBe('D:\\my git\\bin\\bash.exe');
    expect(candidates).toContain('D:\\my git\\usr\\bin\\bash.exe');
    expect(candidates.at(-1)).toBe('E:\\alternate tools\\bash.exe');
    expect(candidates.join(';')).not.toMatch(/System32|WindowsApps/);
  }
  expect(bashCandidates('git','.;C:\\Windows\\System32',true)).toEqual([]);
  expect(bashCandidates('git','/usr/local/bin:.:/usr/bin',false)).toEqual([
    '/usr/local/bin/bash','/usr/bin/bash','/bin/bash',
  ]);
});

it.runIf(process.platform === 'win32')('shares the review override, uses a native fallback, and preserves the cwd', () => {
  const dir = mkdtempSync(path.join(tmpdir(),'ice-shell-profile-'));
  try {
    const git = path.join(dir,'cmd','git.exe');
    const bash = path.join(dir,'bin','bash.exe');
    mkdirSync(path.dirname(git));
    mkdirSync(path.dirname(bash));
    writeFileSync(git,'');
    vi.stubEnv('PATH',dir);
    vi.stubEnv('ICE_GIT_EXECUTABLE',git);
    vi.stubEnv('ELECTRON_RUN_AS_NODE','1');
    const system = {file:'cmd.exe',args:[],cwd:dir,env:{}};
    expect(resolveGitExecutable()).toBe(git);
    expect(launchWorkspaceShell(system, profile=>profile).file).toBe('cmd.exe');
    writeFileSync(bash,'');
    const {proc} = launchWorkspaceShell(system, profile=>profile);
    expect(proc).toMatchObject({file:bash,cwd:dir,args:['--login','-i'],env:{CHERE_INVOKING:'1'}});
    expect(proc.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    const attempts:string[] = [];
    const afterError = launchWorkspaceShell(system, profile=>{
      attempts.push(profile.file);
      if (profile.file === bash) throw Error('Bash runtime unavailable');
      return profile;
    });
    expect(attempts).toEqual([bash,'cmd.exe']);
    expect(afterError.proc).toMatchObject({file:'cmd.exe',cwd:dir,args:[]});
    const alternate = path.join(dir,'usr','bin','bash.exe');
    mkdirSync(path.dirname(alternate),{recursive:true});
    writeFileSync(alternate,'');
    const retry = launchWorkspaceShell(system, profile=>{
      if (profile.file === bash) throw Error('wrapper unavailable');
      return profile;
    });
    expect(retry.file).toBe(alternate);
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
});
