import { describe, expect, it } from 'vitest';
import path from 'node:path';
import {
  formatNormalizedCommandOutput,
  normalizeRunCommand,
  windowsDirectoryListing,
} from '../../src/tools/builtin/shell-command-normalizer.js';

const workDir = 'D:\\work\\self\\iceCoder';

it.each([
  ['ls -la', 'dir /a'],
  ['ls -alh src/', 'dir /a src\\'],
  ['ls -la src/ test/ && echo /ok', 'dir /a src\\ test\\ && echo /ok'],
  ['ls -l "my folder/sub" src/*.ts', 'dir "my folder\\sub" src\\*.ts'],
  ['ls -1 -R src/components', 'dir /b /s src\\components'],
  ['ls -l "two words" && echo ok', 'dir "two words" && echo ok'],
  ['ls -a | more', 'dir /a | more'],
  ['ls.exe -la', 'ls.exe -la'],
  ['echo "ls -la"', 'echo "ls -la"'],
])('maps Windows directory listing %s', (input, expected) => {
  expect(windowsDirectoryListing(input)).toBe(expected);
});

describe('normalizeRunCommand', () => {
  it('resolves relative command prefixes from the session workspace', () => {
    const root = path.resolve('custom workspace');
    const result = normalizeRunCommand('cd "packages/sum" && npm test', { workDir: root });
    expect(result.cwd).toBe(path.join(root, 'packages', 'sum'));
  });

  it('extracts quoted Windows cd prefix', () => {
    const raw = 'cd "E:\\test\\agentToolTest\\multi-file-order-pipeline-01" && npx vitest run 2>&1';
    const result = normalizeRunCommand(raw, { workDir });

    expect(result.command).toBe('npx vitest run 2>&1');
    expect(result.cwd).toBe(path.resolve(workDir, 'E:\\test\\agentToolTest\\multi-file-order-pipeline-01'));
    expect(result.fixes).toContain('removed quotes from cd path');
    expect(result.fixes).toContain('extracted cd → cwd=E:\\test\\agentToolTest\\multi-file-order-pipeline-01');
  });

  it('extracts unquoted cd prefix', () => {
    const raw = 'cd E:\\test\\proj && npm test';
    const result = normalizeRunCommand(raw, { workDir });

    expect(result.command).toBe('npm test');
    expect(result.cwd).toBe(path.resolve(workDir, 'E:\\test\\proj'));
    expect(result.fixes).toEqual(['extracted cd → cwd=E:\\test\\proj']);
  });

  it('extracts cd /d prefix', () => {
    const raw = 'cd /d D:\\proj && npm run build';
    const result = normalizeRunCommand(raw, { workDir });

    expect(result.command).toBe('npm run build');
    expect(result.cwd).toBe(path.resolve(workDir, 'D:\\proj'));
  });

  it('leaves commands without leading cd unchanged', () => {
    const raw = 'npm test';
    const result = normalizeRunCommand(raw, { workDir });

    expect(result).toEqual({ command: 'npm test', cwd: path.resolve(workDir), fixes: [] });
  });

  it('does not rewrite cd inside strings', () => {
    const raw = 'node -e "console.log(\'cd foo && bar\')"';
    const result = normalizeRunCommand(raw, { workDir });

    expect(result.command).toBe(raw);
    expect(result.cwd).toBe(path.resolve(workDir));
    expect(result.fixes).toEqual([]);
  });

  it('rewrites ls/grep on Windows', () => {
    if (process.platform !== 'win32') return;

    const lsResult = normalizeRunCommand('ls public/assets/', { workDir });
    expect(lsResult.command).toMatch(/^dir\b/);
    expect(lsResult.fixes).toContain('ls→dir');

    const grepResult = normalizeRunCommand(
      'grep -r "btn-start" dist/src/scenes/MapSelectScene.js',
      { workDir },
    );
    expect(grepResult.command).toMatch(/findstr \/s \/i/);
    expect(grepResult.fixes).toContain('grep -r→findstr /s /i');
  });
});

describe('formatNormalizedCommandOutput', () => {
  it('prefixes auto-fix notes when fixes exist', () => {
    const output = formatNormalizedCommandOutput(['extracted cd → cwd=E:\\proj'], 'ok');
    expect(output).toBe('[auto-fix] extracted cd → cwd=E:\\proj\n\nok');
  });

  it('returns output unchanged when no fixes', () => {
    expect(formatNormalizedCommandOutput([], 'ok')).toBe('ok');
  });
});
