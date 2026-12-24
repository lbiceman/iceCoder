import { afterEach, describe, expect, it, vi } from 'vitest';
import { sourceSyntax } from '../../src/public/js/models/source-syntax.ts';
import { fileQuery, rememberDock, restorableAddress, takeDock } from '../../src/public/js/models/workspace-history.ts';

describe('workspace navigation state', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('splits a file location into a query and a one-based line', () => {
    expect(fileQuery('src/main.ts:13:4')).toEqual({query:'src/main.ts',line:13});
    expect(fileQuery('src/main.ts#L7')).toEqual({query:'src/main.ts',line:7});
    expect(fileQuery('D:\\main.ts')).toEqual({query:'D:\\main.ts',line:undefined});
    expect(fileQuery('test:0').line).toBeUndefined();
  });

  it('only keeps previously validated loopback paths without query or fragment', () => {
    vi.stubGlobal('location', new URL('http://127.0.0.1:2777'));
    expect(restorableAddress('http://localhost:5173/a?q=secret#token')).toBe('http://localhost:5173/a');
    for (const address of ['localhost:5173', 'http://127.0.0.1:2777/', 'http://localhost:2777/',
      'https://user:secret@localhost:3000/', 'https://example.com/']) {
      expect(restorableAddress(address)).toBeUndefined();
    }
  });

  it('restores positions, scopes them to the session and project, then consumes them', () => {
    const tabs = [{tool:'file' as const, file:'src/index.ts', position:{top:210,line:19,folded:[3,7]}}];
    rememberDock('session-1/project-1', true, tabs, 0);
    expect(takeDock('session-2/project-1')).toBeUndefined();
    expect(takeDock('session-1/project-2')).toBeUndefined();
    expect(takeDock('session-1/project-1')).toEqual({visible:true,tabs,selected:0});
    expect(takeDock('session-1/project-1')).toBeUndefined();
  });

  it('keeps the active file when bounding a large workspace', () => {
    const tabs = Array.from({length:50}, (_, i) => ({tool:'file' as const,file:i+'.ts'}));
    rememberDock('large',false,tabs,48);
    const state = takeDock('large')!;
    expect(state.tabs).toHaveLength(24);
    expect(state.tabs[state.selected].file).toBe('48.ts');
    expect(state.visible).toBe(false);
  });
});

describe('read-only source rendering', () => {
  it.each([
    ['main.ts', 'export function twice(n: number) {\n  return 2 * n;\n}'],
    ['main.py', 'def count():\n    n = 1\n    return n'],
    ['data.json', '{\n "a": "b"\n}'],
    ['index.html', '<main>\n<p>Item</p>\n</main>'],
    ['styles.css', 'body {\n color: red;\n}'],
    ['Sample.java', 'class Sample {\n int answer = 42;\n}'],
    ['sample.cpp','int main() {\n return 0;\n}'],
    ['sample.rs','fn main() {\n let n = 42;\n}'],
  ])('highlights and folds a multiline block in %s', async (path, text) => {
    const lines = text.split('\n');
    const {tokens, ends} = await sourceSyntax(path, lines);
    expect(tokens.size).toBeGreaterThan(0);
    expect(ends.get(0)).toBe(2);
    for (const [row, list] of tokens) for (const tok of list) {
      expect(tok.to).toBeLessThanOrEqual(lines[row].length);
      expect(tok.from).toBeLessThan(tok.to);
    }
  });

  it('keeps large minified files and unknown formats in plain text mode', async () => {
    expect((await sourceSyntax('big.js', ['let x=1;'.repeat(3000)])).tokens.size).toBe(0);
    expect((await sourceSyntax('note.txt', ['<script>'])).tokens.size).toBe(0);
  });
});
