import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sandboxRoot } from '../../src/tools/sandbox/policy.js';
import { terminalDirectory } from '../../src/web/workspace-terminal-directory.js';

let base: string, home: string, data: string, project: string, config: string;

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'ice-pty-dir-')));
  home = path.join(base, 'home');
  data = path.join(home, '.iceCoder');
  project = path.join(home, '我的项目');
  config = path.join(data, 'config.json');
  mkdirSync(data, { recursive: true });
  mkdirSync(project);
  vi.stubEnv(process.platform === 'win32' ? 'USERPROFILE' : 'HOME', home);
  vi.stubEnv('ICE_CONFIG_PATH', config);
  writeFileSync(config, '{"sandboxEnabled":true}');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true, maxRetries: 3 });
});

it('preserves the selected project and does not redirect a local terminal', () => {
  expect(terminalDirectory(project, data, 'default')).toEqual({ cwd: project, sandbox: true, standalone: false });
  writeFileSync(config, '{"sandboxEnabled":false}');
  expect(terminalDirectory(home, data, 'default')).toEqual({ cwd: home, sandbox: false, standalone: false });
});

it('keeps the desktop default away from host data and reuses one private directory per session', () => {
  const first = terminalDirectory(data, data, 'default');
  expect(first).toMatchObject({ sandbox: true, standalone: true });
  expect(path.dirname(first.cwd)).toBe(path.join(home, 'iceCoder-workspaces'));
  expect(sandboxRoot(first.cwd)).toBe(first.cwd);
  writeFileSync(path.join(first.cwd, 'receipt'), 'ok');
  for (const root of [data, home, path.parse(home).root]) {
    expect(() => sandboxRoot(root)).toThrow();
    const { cwd } = terminalDirectory(root, data, 'default');
    expect(readFileSync(path.join(cwd, 'receipt'), 'utf8')).toBe('ok');
  }
  expect(terminalDirectory(data, data, 'other').cwd).not.toBe(first.cwd);
  expect(terminalDirectory(data, project, 'default').cwd).not.toBe(first.cwd);
});

it('does not follow a redirected terminal folder or hide invalid settings or missing projects', () => {
  const { cwd } = terminalDirectory(home, data, 'default');
  rmSync(cwd, { recursive: true });
  symlinkSync(project, cwd, process.platform === 'win32' ? 'junction' : 'dir');
  expect(() => terminalDirectory(data, data, 'default')).toThrow(/独立终端目录/);
  expect(() => terminalDirectory(path.join(home, 'gone'), data, 'default')).toThrow(/ENOENT/);
  writeFileSync(config, '{');
  expect(() => terminalDirectory(data, data, 'default')).toThrow(/沙箱设置/);
});
