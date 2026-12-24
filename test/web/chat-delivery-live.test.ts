import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it, expect } from 'vitest';

it('uses real WebSockets to retry a lost receipt without re-running the command', async () => {
  const root = await mkdtemp(path.join(tmpdir(),'ice-delivery-'));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('ICE_')) delete env[key];
  try {
    const { stdout } = await promisify(execFile)(process.execPath, ['--import','tsx','test/fixtures/chat-delivery-live.mjs'], {
      env: {...env, ICE_DATA_DIR:root, ICE_DEFAULT_WORK_DIR:root, ICE_CONFIG_PATH:path.join(root,'config.json')},
      timeout:40_000, windowsHide:true,
    });
    expect(stdout).toContain('reconnected and delivered once');
  } finally {
    await rm(root,{recursive:true,force:true,maxRetries:5});
  }
},45_000);
