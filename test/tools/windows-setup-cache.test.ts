import { it, vi, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { hasWindowsSandboxAccount } from '../../src/tools/sandbox/windows-setup.js';

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawnSync:vi.fn(),
}));

it.runIf(process.platform === 'win32')('refreshes incomplete installation markers without logging credentials or running setup', () => {
  const probe = vi.mocked(spawnSync);
  const installed = new Set(['WorkspaceGroup']);
  const time = vi.spyOn(Date,'now').mockReturnValue(12345);
  try {
    probe.mockImplementation((_file, args:any, options:any) => {
      expect(options).toMatchObject({windowsHide:true,stdio:'ignore'});
      return {status:installed.has(args.at(-1)) ? 0 : 1} as ReturnType<typeof spawnSync>;
    });
    expect(hasWindowsSandboxAccount()).toBe(false);
    installed.add('Identity');
    expect(hasWindowsSandboxAccount()).toBe(false);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(hasWindowsSandboxAccount(true)).toBe(true);
    installed.clear();
    time.mockReturnValue(50000);
    expect(hasWindowsSandboxAccount()).toBe(false);
  } finally {
    time.mockRestore();
  }
});
