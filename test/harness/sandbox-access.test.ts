import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { executeToolCallsStreaming } from '../../src/harness/harness-tool-executor.js';
import { LoopController } from '../../src/harness/loop-controller.js';
import { createFileTools } from '../../src/tools/builtin/file-tools.js';
import { fileSandboxError, approvedCommandDirectories, withSandboxGrant } from '../../src/tools/sandbox/policy.js';
import { prepareShellLaunch } from '../../src/tools/sandbox/launch.js';
import { createToolConfirmHandler, setSessionUnattended } from '../../src/web/chat-ws-confirm.js';
import type { ToolCall } from '../../src/llm/types.js';

let base:string,root:string,other:string,target:string;
beforeEach(()=>{
  base=realpathSync.native(mkdtempSync(path.join(tmpdir(),'ice-access-')));
  root=path.join(base,'project');
  other=path.join(base,'second project');
  target=path.join(other,'hello.txt');
  mkdirSync(root);mkdirSync(other);
  vi.stubEnv('ICE_CONFIG_PATH',path.join(base,'config.json'));
  writeFileSync(process.env.ICE_CONFIG_PATH!,'{"sandboxEnabled":true,"skipPermissionChecks":true}');
});
afterEach(()=>{
  vi.unstubAllEnvs();
  rmSync(base,{recursive:true,force:true,maxRetries:4});
});

async function execute(name:string,args:Record<string,unknown>,onConfirm?: (name:string,args:Record<string,unknown>)=>Promise<boolean>) {
  const executeTool = vi.fn(async (tc:ToolCall)=>{
    if (name==='run_command') {
      expect(approvedCommandDirectories(root)).toEqual([other]);
      return {success:true,output:'ok'};
    }
    const tool=createFileTools(root,'access').find(t=>t.definition.name===name)!;
    expect(fileSandboxError(root,path.join(other,'other.txt'))).toBeTruthy();
    return tool.handler(tc.arguments);
  });
  await executeToolCallsStreaming({
    toolExecutor:{ executeTool } as never,loopController:new LoopController({maxRounds:1}),
    permissionRules:[],skipPermissionChecks:true,onConfirm,workspaceRoot:root,lockedWorkspaceRoot:root,sessionId:'access',
  },{toolCalls:[{id:'access-call',name,arguments:args}],messages:[],logger:{toolCall(){},toolResult(){}} as never});
  return executeTool;
}

it('requests only the exact file, even if ordinary confirmation is skipped, and never persists a grant',async()=>{
  const approve=vi.fn(async()=>true);
  const args={path:target,content:'allowed'};
  await execute('write_file',args,approve);
  expect(approve).toHaveBeenCalledWith('sandbox_access',expect.objectContaining({mode:'write',paths:[target]}),undefined);
  expect(readFileSync(target,'utf8')).toBe('allowed');
  expect(fileSandboxError(root,target)).toBeTruthy();
  expect(await execute('write_file',{path:target,content:'denied'},async()=>false)).not.toHaveBeenCalled();
  expect(readFileSync(target,'utf8')).toBe('allowed');
});

it('fails closed without approval or if the destination changes into a link',async()=>{
  const args={path:target,content:'denied'};
  expect(await execute('write_file',args)).not.toHaveBeenCalled();
  const hidden=path.join(base,'hidden');mkdirSync(hidden);
  await execute('write_file',args,async()=>{
    rmSync(other,{recursive:true});
    symlinkSync(hidden,other,process.platform==='win32'?'junction':'dir');
    return true;
  });
  expect(existsSync(target)).toBe(false);
});

it('uses a separate, command-scoped directory for a detected redirect or an explicit script request',async()=>{
  for (const args of [{command:'echo ok > "'+target+'"'},{command:'node export.js',write_directory:other}]) {
    const approve=vi.fn(async()=>true);
    expect(await execute('run_command',args,approve)).toHaveBeenCalledOnce();
    expect(approve).toHaveBeenCalledWith('sandbox_access',expect.objectContaining({mode:'command',paths:[other]}),undefined);
    expect(approvedCommandDirectories(root)).toEqual([]);
  }
});

it('does not treat unattended task auto-approval as permission to expand the sandbox',async()=>{
  setSessionUnattended('access',true,true);
  try { expect(await createToolConfirmHandler('access')('sandbox_access',{})).toBe(false); }
  finally { setSessionUnattended('access',false); }
});

it('authorizes a recursive copy without authorizing the rest of the destination project',async()=>{
  const src = path.join(root,'src');
  const dest = path.join(other,'export');
  mkdirSync(src);
  writeFileSync(path.join(src,'entry.txt'),'copied');
  const approve = vi.fn(async()=>true);
  await execute('fs_operation',{operation:'copy',path:src,target:dest},approve);
  expect(approve).toHaveBeenCalledWith('sandbox_access',expect.objectContaining({paths:[dest]}),undefined);
  expect(readFileSync(path.join(dest,'entry.txt'),'utf8')).toBe('copied');
  expect(fileSandboxError(root,path.join(dest,'entry.txt'))).toBeTruthy();
});

it('does not start a previously approved sandbox command on the host if the switch changes',()=>{
  withSandboxGrant({workspace:root,files:[target],directories:[other]},()=>{
    writeFileSync(process.env.ICE_CONFIG_PATH!,'{"sandboxEnabled":false}');
    expect(fileSandboxError(root,target)).toMatch(/授权已失效/);
    expect(()=>prepareShellLaunch({file:'cmd.exe',args:[],cwd:root,env:{}},root)).toThrow(/授权已失效/);
  });
});
