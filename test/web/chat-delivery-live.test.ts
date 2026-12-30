import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it, expect } from 'vitest';

it('uses real WebSockets to recover lost receipts across disconnects and process restarts', async () => {
  const root = await mkdtemp(path.join(tmpdir(),'ice-delivery-'));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('ICE_')) delete env[key];
  try {
    const launch = (mode: string) => promisify(execFile)(process.execPath, ['--import','tsx','test/fixtures/chat-delivery-live.mjs',mode], {
      env: {...env, ICE_DATA_DIR:root, ICE_DEFAULT_WORK_DIR:root, ICE_CONFIG_PATH:path.join(root,'config.json')},
      timeout:40_000, windowsHide:true,
    });
    expect((await launch('retry')).stdout).toContain('reconnected and delivered once');
    await expect(launch('crash')).rejects.toMatchObject({code:73});
    expect((await launch('recover')).stdout).toContain('receipt recovered without replay');
  } finally {
    await rm(root,{recursive:true,force:true,maxRetries:5});
  }
},125_000);
