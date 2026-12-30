import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  readEnableSubAgentsFromMainConfig,
  readMainConfigFile,
  readSkipPermissionChecksFromMainConfig,
  resolveEnableSubAgents,
  resolveSkipPermissionChecks,
  writeEnableSubAgentsToMainConfig,
  writeSandboxEnabledToMainConfig,
  writeSkipPermissionChecksToMainConfig,
} from '../../src/config/main-config.js';

describe('main-config', () => {
  it('旧 config.json 里残留的 supervisorMode 不影响读写其它开关', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ice-config-'));
    const configPath = path.join(dir, 'config.json');
    await fs.writeFile(
      configPath,
      JSON.stringify({ providers: [], supervisorMode: 'strict' }, null, 2),
      'utf-8',
    );

    expect(await writeSkipPermissionChecksToMainConfig(configPath, true)).toBe(true);
    expect(await readSkipPermissionChecksFromMainConfig(configPath)).toBe(true);
    expect(await readMainConfigFile(path.join(dir, 'missing.json'))).toEqual({ providers: [] });
  });

  it('resolveSkipPermissionChecks only true for literal true', () => {
    expect(resolveSkipPermissionChecks(true)).toBe(true);
    expect(resolveSkipPermissionChecks(false)).toBe(false);
    expect(resolveSkipPermissionChecks(undefined)).toBe(false);
    expect(resolveSkipPermissionChecks('true')).toBe(false);
  });

  it('readSkipPermissionChecksFromMainConfig reads skipPermissionChecks', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ice-config-'));
    const configPath = path.join(dir, 'config.json');
    await fs.writeFile(
      configPath,
      JSON.stringify({ providers: [], skipPermissionChecks: true }, null, 2),
      'utf-8',
    );

    expect(await readSkipPermissionChecksFromMainConfig(configPath)).toBe(true);
  });

  it('writeSkipPermissionChecksToMainConfig persists boolean', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ice-config-'));
    const configPath = path.join(dir, 'config.json');
    await fs.writeFile(
      configPath,
      JSON.stringify({ providers: [] }, null, 2),
      'utf-8',
    );

    expect(await writeSkipPermissionChecksToMainConfig(configPath, true)).toBe(true);
    expect(await readSkipPermissionChecksFromMainConfig(configPath)).toBe(true);
    expect(await writeSkipPermissionChecksToMainConfig(configPath, false)).toBe(false);
    expect(await readSkipPermissionChecksFromMainConfig(configPath)).toBe(false);
  });

  it('enableSubAgents 缺失时为开启，显式 false 才关闭', async () => {
    expect(resolveEnableSubAgents(undefined)).toBe(true);
    expect(resolveEnableSubAgents(true)).toBe(true);
    expect(resolveEnableSubAgents(false)).toBe(false);

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ice-config-'));
    const configPath = path.join(dir, 'config.json');
    await fs.writeFile(configPath, JSON.stringify({ providers: [] }, null, 2), 'utf-8');
    expect(await readEnableSubAgentsFromMainConfig(configPath)).toBe(true);
    expect(await writeEnableSubAgentsToMainConfig(configPath, false)).toBe(false);
    expect(await readEnableSubAgentsFromMainConfig(configPath)).toBe(false);
    expect(await writeEnableSubAgentsToMainConfig(configPath, true)).toBe(true);
    expect(await readEnableSubAgentsFromMainConfig(configPath)).toBe(true);
  });

  it('migrates old shell rules without changing unrelated preferences', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(),'ice-config-'));
    const file = path.join(dir,'config.json');
    try {
      await fs.writeFile(file,JSON.stringify({providers:[],shellBlacklist:['.*'],skipPermissionChecks:true}));
      await writeSandboxEnabledToMainConfig(file,true);
      expect(await readMainConfigFile(file)).toEqual({providers:[],sandboxEnabled:true,skipPermissionChecks:true});
      await writeSandboxEnabledToMainConfig(file,false);
      expect((await readMainConfigFile(file)).sandboxEnabled).toBe(false);
    } finally { await fs.rm(dir,{recursive:true,force:true}); }
  });
});
