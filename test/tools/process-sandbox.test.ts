import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createFileTools } from '../../src/tools/builtin/file-tools.js';
import { createShellTool } from '../../src/tools/builtin/shell-tool.js';
import { createUndoEditTool, getEditHistory } from '../../src/tools/builtin/undo-edit-tool.js';
import { findWindowsNode } from '../../src/tools/sandbox/windows.js';
import { createShellCollabTools } from '../../src/tools/shell-collab-tools.js';
import { singleProcessTestCommand } from '../../src/tools/sandbox/windows-node-test.js';
import { sandboxEnabled, sandboxRoot, checkFileBoundary } from '../../src/tools/sandbox/policy.js';
import { sandboxEnvironment, prepareShellLaunch, linuxArguments, sandboxInteractiveShell } from '../../src/tools/sandbox/launch.js';

it('resolves the sandbox terminal from executable system shells only', () => {
  expect(sandboxInteractiveShell('win32',()=>false)).toBe('cmd.exe');
  expect(sandboxInteractiveShell('linux',p=>p === '/usr/bin/bash' || p === '/bin/sh')).toBe('/usr/bin/bash');
  expect(sandboxInteractiveShell('darwin',p=>p === '/bin/sh')).toBe('/bin/sh');
  expect(()=>sandboxInteractiveShell('linux',()=>false)).toThrow(/Bash/);
});

describe('process isolation',()=>{
  let base:string,root:string,file:string;
  beforeEach(()=>{
    base=mkdtempSync(path.join(tmpdir(),'ice-policy-'));
    root=path.join(base,'workspace');
    mkdirSync(root);
    file=path.join(base,'config.json');
    vi.stubEnv('ICE_CONFIG_PATH',file);
    writeFileSync(file,JSON.stringify({sandboxEnabled:true,skipPermissionChecks:true}));
  });
  afterEach(()=>{
    vi.unstubAllEnvs();
    rmSync(base,{recursive:true,force:true,maxRetries:3});
  });

  it('never maps a legacy command pattern or a permission bypass to a process policy',()=>{
    expect(sandboxEnabled()).toBe(true);
    writeFileSync(file,JSON.stringify({shellBlacklist:['.*']}));
    expect(sandboxEnabled()).toBe(false);
    const input={file:'shell',args:['-c','ok'],env:{A:'1'},cwd:root};
    expect(prepareShellLaunch(input,root)).toEqual({...input,sandboxed:false});
    for (const value of ['{','{"sandboxEnabled":"false"}','[]']) {
      writeFileSync(file,value);
      expect(()=>prepareShellLaunch(input,root)).toThrow(/沙箱设置/);
    }
  });

  it('fails closed for untrusted cwd, broad roots and settings inside a project',async()=>{
    expect(()=>sandboxRoot(path.parse(base).root)).toThrow();
    expect(()=>sandboxRoot(base)).toThrow();
    expect(()=>prepareShellLaunch({file:'shell',args:['-c','echo'],env:{},cwd:base},root)).toThrow(/工作区/);
    writeFileSync(file,'{');
    const result=await createShellTool(root,'broken-config').handler({command:'echo bad > leak',background:false});
    expect(result).toMatchObject({success:false,error:expect.stringContaining('Sandbox')});
  });

  it('checks nearest existing parents, junctions, dangling symlinks and hardlinks',()=>{
    const folder=path.join(base,'outside');
    mkdirSync(folder);
    symlinkSync(folder,path.join(root,'other'),process.platform==='win32'?'junction':'dir');
    linkSync(file,path.join(root,'link'));
    const physical = sandboxRoot(root);
    expect(()=>checkFileBoundary(physical,path.join(root,'nested','new'))).not.toThrow();
    expect(()=>checkFileBoundary(physical,path.join(root,'other','new'))).toThrow();
    expect(()=>checkFileBoundary(physical,path.join(root,'link'))).toThrow();
    rmSync(folder,{recursive:true});
    expect(()=>checkFileBoundary(physical,path.join(root,'other','new'))).toThrow();
  });

  it.each(['normal','shell'])('guards source, destination and filePath aliases in %s mode',async mode=>{
    const tools=mode==='normal' ? createFileTools(root,'s') : createShellCollabTools({sessionId:'s',cwd:root});
    const call=(name:string,args:object)=>tools.find(t=>t.definition.name===name)!.handler(args);
    writeFileSync(path.join(root,'a.txt'),'sample');
    expect((await call('write_file',{path:'b.txt',content:'ok'})).success).toBe(true);
    expect((await call('read_file',{path:'../config.json'})).success).toBe(false);
    expect((await call('write_file',{filePath:file,content:'{}'})).success).toBe(false);
    for(const operation of ['copy','move']) {
      expect((await call('fs_operation',{operation,path:'a.txt',target:file,overwrite:true})).success).toBe(false);
    }
    expect(JSON.parse(readFileSync(file,'utf8')).sandboxEnabled).toBe(true);
  });

  it('prevents an undo from restoring a host file from an earlier session',async()=>{
    const outside=path.join(base,'host.txt');
    writeFileSync(outside,'original');
    await getEditHistory().saveSnapshot(outside,'write_file');
    writeFileSync(outside,'updated');
    const undo=createUndoEditTool(root);
    expect(await undo.handler({})).toMatchObject({success:false,error:expect.stringContaining('Sandbox')});
    expect(readFileSync(outside,'utf8')).toBe('updated');
    writeFileSync(file,'{"sandboxEnabled":false}');
    expect((await undo.handler({})).success).toBe(true);
    expect(readFileSync(outside,'utf8')).toBe('original');
  });

  it.runIf(process.platform==='win32')('locates a system Node for Electron without staging workspace binaries',()=>{
    writeFileSync(path.join(root,'node.exe'),'dummy');
    expect(findWindowsNode(root,'iceCoder.exe',root)).toBeUndefined();
    const dir=path.join(base,'node bin');
    mkdirSync(dir);
    writeFileSync(path.join(dir,'node.exe'),'dummy');
    expect(findWindowsNode(root,'iceCoder.exe',root+';"'+dir+'"')).toBe(path.join(dir,'node.exe'));
  });

  it('does not pass provider tokens, preload hooks or SSH sockets to a child',()=>{
    expect(sandboxEnvironment({Path:'inherited',PATH:'augmented'})).toEqual({PATH:'augmented'});
    expect(sandboxEnvironment({Path:'bin',SystemRoot:'OS',ICE_CONFIG_PATH:file,OPENAI_API_KEY:'token',
      NODE_OPTIONS:'--require=other',SSH_AUTH_SOCK:'socket',GITHUB_TOKEN:'token'})).toEqual({Path:'bin',SystemRoot:'OS'});
  });

  it('limits the Windows test runner compatibility option to plain Node test scripts', () => {
    const test = (cmd:string) => singleProcessTestCommand(root,root,cmd);
    expect(test('node --test')).toBe('node --test --experimental-test-isolation=none');
    expect(test('npm test')).toBeUndefined();
    mkdirSync(path.join(root,'my pkg'));
    const manifest = path.join(root,'my pkg','package.json');
    const command = 'cd "my pkg" && npm test';
    for (const script of ['vitest','node --test && echo ok','node --test --watch']) {
      writeFileSync(manifest,JSON.stringify({scripts:{test:script}}));
      expect(test(command)).toBeUndefined();
    }
    writeFileSync(manifest,JSON.stringify({scripts:{test:'node --test'}}));
    expect(test(command)).toBe(command+' -- --experimental-test-isolation=none');
    expect(test(command+' -- --test-concurrency=1')).toBeUndefined();
    expect(test('echo node --test')).toBeUndefined();
    writeFileSync(path.join(base,'package.json'),JSON.stringify({scripts:{test:'node --test'}}));
    expect(test('cd .. && npm test')).toBeUndefined();
  });

  it('uses an isolated network and a single writable host bind in bubblewrap',()=>{
    const args=linuxArguments('/tmp/project','/tmp/project/pkg','/bin/sh',['-c','node app'],false);
    expect(args).toContain('--unshare-all');
    expect(args).toContain('--die-with-parent');
    expect(args).not.toContain('--share-net');
    expect(args.filter(a=>a==='--bind')).toHaveLength(1);
    expect(args.slice(args.indexOf('--bind'),args.indexOf('--bind')+3)).toEqual(['--bind','/tmp/project','/tmp/project']);
    expect(args.slice(-3)).toEqual(['/bin/sh','-c','node app']);
  });
});
