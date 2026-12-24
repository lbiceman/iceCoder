import { describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  buildAddedFileUnifiedDiff,
  collectWorkspaceRoots,
  persistToolTraceDiff,
  readToolTraceDiffIndex,
  removeToolTraceDiffEntries,
  resolveToolDiffForSession,
} from '../../src/web/session-tool-trace-diffs.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe('session-tool-trace-diffs', () => {
  it('serializes simultaneous additions and deletes, and preserves a damaged index', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ice-trace-test-'));
    try {
      const insert = (id:string) => persistToolTraceDiff(dir,'s',id,'+'+id);
      await Promise.all([insert('a'),insert('b'),removeToolTraceDiffEntries(dir,'s',['a']),insert('c')]);
      expect(await readToolTraceDiffIndex(dir,'s')).toEqual({ b:'+b', c:'+c' });
      const file = path.join(dir,'s.tool-trace-diffs.json');
      await fs.writeFile(file,'{broken');
      await expect(insert('d')).rejects.toThrow();
      expect(await fs.readFile(file,'utf8')).toBe('{broken');
      await fs.writeFile(file,'{}');
      await insert('e');
      expect(await readToolTraceDiffIndex(dir,'s')).toEqual({e:'+e'});
    } finally { await fs.rm(dir,{force:true,recursive:true}); }
  });
  it('buildAddedFileUnifiedDiff formats new file diff', () => {
    const diff = buildAddedFileUnifiedDiff('src/a.ts', 'line1\nline2');
    expect(diff).toContain('--- /dev/null');
    expect(diff).toContain('+++ src/a.ts');
    expect(diff).toContain('+line1');
  });

  it('persist and read tool trace diff index', async () => {
    const dir = path.join(__dirname, '../tmp-tool-diffs');
    await fs.mkdir(dir, { recursive: true });
    const sessionId = 'test-diff-idx';
    await persistToolTraceDiff(dir, sessionId, 'call_1', '--- a\n+++ b\n@@\n+x');
    const index = await readToolTraceDiffIndex(dir, sessionId);
    expect(index.call_1).toContain('+x');
  });

  it('removeToolTraceDiffEntries deletes selected ids and removes empty file', async () => {
    const dir = path.join(__dirname, '../tmp-tool-diffs-remove');
    await fs.mkdir(dir, { recursive: true });
    const sessionId = 'test-diff-remove';
    const { removeToolTraceDiffEntries } = await import('../../src/web/session-tool-trace-diffs.js');
    await persistToolTraceDiff(dir, sessionId, 'call_1', '--- a\n+++ b\n@@\n+x');
    await persistToolTraceDiff(dir, sessionId, 'call_2', '--- c\n+++ d\n@@\n+y');

    await removeToolTraceDiffEntries(dir, sessionId, ['call_1']);
    const partial = await readToolTraceDiffIndex(dir, sessionId);
    expect(partial.call_1).toBeUndefined();
    expect(partial.call_2).toContain('+y');

    await removeToolTraceDiffEntries(dir, sessionId, ['call_2']);
    await expect(fs.access(path.join(dir, `${sessionId}.tool-trace-diffs.json`))).rejects.toThrow();
  });

  it('collectWorkspaceRoots infers root from fs_operation when workspace.json missing', async () => {
    const dir = path.join(__dirname, '../tmp-tool-diffs-fsop');
    const sessionId = 'fsop1';
    const root = path.join(dir, 'workspace');
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(
      path.join(dir, `${sessionId}.json`),
      JSON.stringify([
        {
          role: 'tool_trace',
          parentId: 'a1',
          toolName: 'fs_operation',
          detail: root,
          status: 'success',
        },
      ]),
      'utf-8',
    );
    const roots = await collectWorkspaceRoots(dir, sessionId, path.join(dir, 'wrong-cwd'));
    expect(roots).toContain(path.resolve(root));
  });

  it('resolveToolDiffForSession reads workspace file for write_file path', async () => {
    const dir = path.join(__dirname, '../tmp-tool-diffs-ws');
    const sessionId = 'ws1';
    const root = path.join(dir, 'workspace');
    const rel = 'proj/hello.txt';
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fs.writeFile(path.join(root, rel), 'hello\n', 'utf-8');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, `${sessionId}.workspace.json`),
      JSON.stringify({ lockedRoot: root }),
      'utf-8',
    );
    const diff = await resolveToolDiffForSession({
      sessionsDir: dir,
      sessionId,
      defaultWorkDir: root,
      relPath: rel,
      toolName: 'write_file',
    });
    expect(diff).toContain('+hello');
  });
});
