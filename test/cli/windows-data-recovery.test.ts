import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensureDataDir, resolveDataPaths } from '../../src/cli/paths.js';
import { probeDirAtomicWrite } from '../../src/cli/ensure-dir-writable.js';
import { updateMainConfig } from '../../src/config/main-config.js';
import { appendDataLog, seedDataFile, writeFileAtomic } from '../../src/runtime/data-write.js';
import { prepareDataFile } from '../../src/runtime/windows-data-access.js';
import { repairDataPermissions } from '../../src/cli/data-permissions.js';

let root: string;
let config: string;
const original = '{"providers":[],"sandboxEnabled":true,"custom":"保留已有内容"}';
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'ice-权限 测试-'));
  config = path.join(root, 'config.json');
  vi.stubEnv('ICE_DATA_DIR', root);
  vi.stubEnv('ICE_SHELL_IDENTITY_DIR', path.join(root, 'identity'));
  for (const [key, sub] of Object.entries({
    CONFIG_PATH:'config.json', MCP_CONFIG_PATH:'mcp.json', SYSTEM_PROMPT_PATH:'system-prompt.md',
    AGENTS_DIR:'agents', SKILLS_DIR:'skills', SESSIONS_DIR:'sessions', MEMORY_DIR:'memory-files',
    USER_MEMORY_DIR:'user-memory', OUTPUT_DIR:'output', MCP_CACHE_DIR:'mcpCache',
  })) vi.stubEnv('ICE_' + key, path.join(root, sub));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root,{recursive:true,force:true,maxRetries:4});
});

it('seed creation cannot overwrite an existing config even if another instance wins the race', async () => {
  const attempts = await Promise.all([seedDataFile(config, original), seedDataFile(config, original)]);
  expect(attempts.sort()).toEqual([false,true]);
  expect(await seedDataFile(config, '{}')).toBe(false);
  expect(await fs.readFile(config,'utf8')).toBe(original);
});

it('publishes a complete configuration before other first-launch readers can observe the name', async () => {
  const link = fs.link.bind(fs);
  let ready = false;
  vi.spyOn(fs,'link').mockImplementation(async (src,dst) => {
    expect(await fs.readFile(src,'utf8')).toBe(original);
    await expect(fs.stat(dst)).rejects.toMatchObject({code:'ENOENT'});
    ready = true;
    await link(src,dst);
  });
  expect(await seedDataFile(config, original)).toBe(true);
  expect(ready).toBe(true);
  expect(await fs.readdir(root)).toEqual(['config.json']);
});

it('retains exclusive creation on volumes without hard links and cleans up on errors', async () => {
  vi.spyOn(fs,'link').mockRejectedValue(Object.assign(Error('unsupported'),{code:'ENOTSUP'}));
  const attempts = await Promise.all(Array.from({length:5},(_,i)=>seedDataFile(config,JSON.stringify({i}))));
  expect(attempts.filter(Boolean)).toHaveLength(1);
  expect(JSON.parse(await fs.readFile(config,'utf8')).i).toBe(attempts.indexOf(true));
  expect(await fs.readdir(root)).toEqual(['config.json']);
  vi.spyOn(fs,'copyFile').mockRejectedValue(Object.assign(Error('denied'),{code:'EACCES'}));
  await expect(seedDataFile(path.join(root,'mcp.json'),original)).rejects.toMatchObject({code:'EACCES'});
  expect(await fs.readdir(root)).toEqual(['config.json']);
});

it('a failed replacement keeps the original and cleans up only its own temporary file', async () => {
  await fs.writeFile(config,original);
  vi.spyOn(fs,'rename').mockRejectedValue(Object.assign(new Error('busy'),{code:'EBUSY'}));
  await expect(updateMainConfig(config, c => { c.providers = []; })).rejects.toMatchObject({code:'EBUSY'});
  expect(await fs.readFile(config,'utf8')).toBe(original);
  expect(await fs.readdir(root)).toEqual(['config.json']);
});

describe.runIf(process.platform === 'win32')('Windows user data recovery', () => {
  it('keeps settings, guides and sessions intact across repeated first starts and upgrades', async () => {
    const paths = await resolveDataPaths();
    expect(await ensureDataDir(paths)).toBe(true);
    const custom = new Map([
      [config, original],
      [paths.mcpConfigPath, '{"mcpServers":{"local":{"command":"example"}}}'],
      [paths.systemPromptPath, '项目约束'],
      [path.join(paths.skillsDir, 'notes.md'), '我的技能'],
      [path.join(paths.agentsDir, 'plan.json'), '{"name":"我的计划"}'],
      [path.join(paths.sessionsDir, 'active.json'), '{"messages":["hello"]}'],
    ]);
    for (const [file, value] of custom) await fs.writeFile(file, value);
    await fs.chmod(paths.mcpConfigPath, 0o444);
    for (let i = 0; i < 2; i++) {
      expect(await ensureDataDir(await resolveDataPaths())).toBe(false);
      for (const [file, value] of custom) expect(await fs.readFile(file, 'utf8')).toBe(value);
    }
    await writeFileAtomic(paths.mcpConfigPath, '{"mcpServers":{}}');
    expect(await fs.readFile(paths.mcpConfigPath, 'utf8')).toBe('{"mcpServers":{}}');
  });

  it('upgrades read-only defaults without changing values or touching unrelated user files', async () => {
    const paths = await resolveDataPaths();
    expect(await ensureDataDir(paths)).toBe(true);
    await fs.writeFile(config, original);
    const unrelated = path.join(root,'my-document.txt');
    await fs.writeFile(unrelated,'no changes');
    const files = [config,paths.mcpConfigPath,paths.systemPromptPath,path.join(paths.agentsDir,'plan.json')];
    for (const file of [...files,unrelated]) await fs.chmod(file,0o444);
    expect(await probeDirAtomicWrite(root)).toBe(true);
    expect(await ensureDataDir(paths)).toBe(false);
    for (const file of files) expect((await fs.stat(file)).mode & 0o200).toBeTruthy();
    expect((await fs.stat(unrelated)).mode & 0o200).toBe(0);
    expect(await fs.readFile(config,'utf8')).toBe(original);
    await fs.chmod(config,0o444);
    await updateMainConfig(config,c => { c.enableSubAgents = true; });
    expect(JSON.parse(await fs.readFile(config,'utf8'))).toEqual({...JSON.parse(original), enableSubAgents:true});
  });

  it('repairs only the current user on an existing read-only ACL, without touching sibling ACLs', async () => {
    const bin = path.join(process.env.SystemRoot!, 'System32');
    const sid = execFileSync(path.join(bin, 'whoami.exe'), ['/user','/fo','csv','/nh'],{encoding:'utf8',windowsHide:true}).match(/S-1-[\d-]+/)![0];
    const icacls = (file: string, ...args: string[]) => execFileSync(path.join(bin,'icacls.exe'),[file,...args],{windowsHide:true});
    const other = path.join(root, 'other.txt');
    await fs.writeFile(other,'unchanged');
    await fs.writeFile(config,original);
    const before = icacls(other);
    try {
      icacls(config,'/inheritance:r','/grant:r','*' + sid + ':R');
      await expect(fs.open(config,'r+')).rejects.toThrow();
      await prepareDataFile(config);
      await (await fs.open(config,'r+')).close();
      expect(await fs.readFile(config,'utf8')).toBe(original);
      expect(icacls(other)).toEqual(before);
      // Read/write can succeed even though atomic replacement lacks DELETE.
      // Remove DELETE_CHILD inherited by the parent from the temp folder.
      icacls(root,'/inheritance:r','/grant:r','*' + sid + ':(OI)(CI)M');
      icacls(config,'/grant:r','*' + sid + ':(R,W)');
      await (await fs.open(config,'r+')).close();
      expect(await prepareDataFile(config)).toBe('repaired');
      expect(await prepareDataFile(config)).toBe('ok');
      expect(await fs.readFile(config,'utf8')).toBe(original);
    } finally { icacls(root,'/reset'); icacls(config,'/reset'); }
  });

  it('repairs a restricted cache directory without propagating the grant to unrelated files', async () => {
    const bin = path.join(process.env.SystemRoot!, 'System32');
    const sid = execFileSync(path.join(bin, 'whoami.exe'), ['/user','/fo','csv','/nh'],{encoding:'utf8',windowsHide:true}).match(/S-1-[\d-]+/)![0];
    const icacls = (file: string, ...args: string[]) => execFileSync(path.join(bin,'icacls.exe'),[file,...args],{windowsHide:true});
    const other = path.join(root, 'other.txt');
    await fs.writeFile(other,'unchanged');
    await fs.writeFile(config,original);
    try {
      // Isolate the parent-only failure from a denial on every inherited file.
      icacls(config,'/inheritance:d');
      icacls(other,'/inheritance:d');
      icacls(root,'/inheritance:r','/grant:r','*' + sid + ':(RX)');
      const before = icacls(other);
      expect(await probeDirAtomicWrite(root)).toBe(false);
      const report = await repairDataPermissions(root,[root]);
      expect(report.failed).toEqual([]);
      expect(report.repaired).toBeGreaterThan(0);
      expect(await probeDirAtomicWrite(root)).toBe(true);
      expect(await fs.readFile(config,'utf8')).toBe(original);
      expect(icacls(other)).toEqual(before);
    } finally { icacls(root,'/reset'); }
  });

  it('reports a protected file separately when its metadata cannot be verified', async () => {
    const bin = path.join(process.env.SystemRoot!, 'System32');
    const icacls = (...args: string[]) => execFileSync(path.join(bin,'icacls.exe'),[config,...args],{windowsHide:true});
    await fs.writeFile(config,original);
    try {
      icacls('/inheritance:r');
      const report = await repairDataPermissions(root,[root]);
      expect(report.failed).toEqual([{name:'config.json',code:'denied'}]);
      expect(report.repaired).toBe(0);
    } finally { icacls('/reset'); }
    expect(await fs.readFile(config,'utf8')).toBe(original);
  });

  it('reports an actual share violation instead of changing permissions of a busy config', async () => {
    await fs.writeFile(config,original);
    const {default:koffi} = await import('koffi');
    const kernel = koffi.load('kernel32.dll');
    const open = kernel.func('intptr_t __stdcall CreateFileW(const char16_t *,uint32_t,uint32_t,void *,uint32_t,uint32_t,void *)');
    const close = kernel.func('int __stdcall CloseHandle(intptr_t)');
    const handle = open(config, 1, 1, null, 3, 0, null);
    expect(handle).not.toBe(-1);
    try {
      expect((await repairDataPermissions(root,[root])).failed).toEqual([{name:'config.json',code:'busy'}]);
      await expect(updateMainConfig(config,c=>{ c.enableSubAgents=true; })).rejects.toThrow();
    } finally { close(handle); }
    expect(await fs.readFile(config,'utf8')).toBe(original);
    expect(await fs.readdir(root)).toEqual(['config.json']);
  });

  it('repairs nested store and log on demand without following directory junctions or hard links', async () => {
    const dir = path.join(root,'sessions');
    await fs.mkdir(dir);
    const state = path.join(dir,'chat.json');
    const log = path.join(dir,'chat.telemetry.jsonl');
    await fs.writeFile(state,'old');
    await fs.writeFile(log,'old\n');
    await fs.chmod(state,0o444);
    await fs.chmod(log,0o444);
    await writeFileAtomic(state,'new');
    await appendDataLog(log,'new\n');
    expect(await fs.readFile(state,'utf8')).toBe('new');
    expect(await fs.readFile(log,'utf8')).toBe('old\nnew\n');
    await fs.symlink(dir,path.join(root,'link'),'junction');
    await fs.chmod(state,0o444);
    await prepareDataFile(path.join(root,'link','chat.json'));
    expect((await fs.stat(state)).mode & 0o200).toBe(0);
    await fs.link(state,config);
    await prepareDataFile(config);
    expect((await fs.stat(state)).mode & 0o200).toBe(0);
  });
});
