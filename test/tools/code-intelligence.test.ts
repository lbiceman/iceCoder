import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { closeLanguageServices, createCodeIntelligenceTool, inspectCode } from '../../src/tools/builtin/code-intelligence.js';

describe('code_intelligence on a real TypeScript project', () => {
  let dir: string, root: string;
  const body = 'export const x: string = sum(1,2);';
  const source = "import {sum} from './foo';\n" + body;
  const target = { path: 'caller.ts', line: 2, column: body.indexOf('sum') + 1 };
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'ice-symbols-'));
    root = path.join(dir, 'project');
    await mkdir(root);
    await writeFile(path.join(root, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { strict: true, module: 'ESNext', moduleResolution: 'Bundler' },
    }));
    await writeFile(path.join(root, 'foo.ts'), 'export function sum(a:number,b:number){return a+b;}\n');
    await writeFile(path.join(root, 'caller.ts'), source);
    await writeFile(path.join(dir, 'outside.ts'), 'export const privateValue = 0;');
  });
  afterAll(async () => {
    closeLanguageServices();
    await rm(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  it('resolves symbols, aliases, references and inferred types across files', async () => {
    const definition = await inspectCode(root, { ...target, action: 'definition' });
    expect(definition.rows[0]).toContain('foo.ts:1:17');
    const refs = await inspectCode(root, { ...target, action: 'references', limit: 1 });
    expect(refs).toMatchObject({ total: 3, truncated: true, project: 'tsconfig.json' });
    expect((await inspectCode(root, { ...target, action: 'hover' })).rows.join('')).toContain('number');
    expect((await inspectCode(root, { ...target, action: 'symbols', query: 'sum' })).rows.join('')).toContain('foo.ts');
  }, 30000);
  it('traces callers, callees and file impact across imports', async () => {
    await writeFile(path.join(root,'chain.ts'),"import {sum} from './foo';\nexport function pay(){return sum(4,1);}");
    const pay={path:'chain.ts',line:2,column:17};
    expect((await inspectCode(root,{...pay,action:'callees'})).rows.join()).toContain('foo.ts');
    expect((await inspectCode(root,{...target,action:'callers'})).rows.join()).toContain('pay');
    const impact=await inspectCode(root,{...target,action:'impact'});
    expect(impact.rows.join()).toContain('chain.ts');
    expect(impact.rows.join()).toContain('caller.ts');
    await rm(path.join(root,'chain.ts'));
  },30000);
  it('invalidates diagnostics after a same-length edit', async () => {
    expect((await inspectCode(root, { ...target, action: 'diagnostics' })).rows.join('')).toContain('TS2322');
    await writeFile(path.join(root, target.path), source.replace('string', 'number'));
    expect((await inspectCode(root, { ...target, action: 'diagnostics' })).rows).toEqual([]);
  }, 30000);
  it('supports configured stdio servers and limits output to the active project', async () => {
    const config = process.env.ICE_LSP_SERVERS;
    const rpc = createRequire(import.meta.url).resolve('vscode-jsonrpc/node.js');
    const script = [
      'const rpc = require(' + JSON.stringify(rpc) + ');',
      'const c = rpc.createMessageConnection(process.stdin, process.stdout);',
      'c.onRequest("initialize", () => ({ capabilities: {} }));',
      'const range = { start: {line: 2, character: 3} };',
      'c.onRequest("textDocument/documentSymbol", () => [{name:"Parent",range,children:[{name:"Sum",range},{name:"Other",range}]}]);',
      'c.onNotification("textDocument/didOpen", ({textDocument}) => {',
      ' c.sendNotification("textDocument/publishDiagnostics", {uri:textDocument.uri, diagnostics:[{message:"mismatch",range}]});',
      '});',
      'c.onRequest("textDocument/definition", ({textDocument}) => [',
      ' {uri: textDocument.uri,range}, {uri:new URL("../private.py", textDocument.uri).href,range}',
      ']); c.listen();',
    ].join('\n');
    try {
      await writeFile(path.join(root, 'sum.py'), 'x = 1');
      process.env.ICE_LSP_SERVERS = JSON.stringify({ python: ['relative'] });
      await expect(inspectCode(root, { path: 'sum.py', action: 'symbols' })).rejects.toThrow(/ICE_LSP/);
      process.env.ICE_LSP_SERVERS = JSON.stringify({ python: [process.execPath, '--input-type=commonjs', '-e', script] });
      expect((await inspectCode(root, { path: 'sum.py', action: 'definition', line: 1, column: 1 })).rows)
        .toEqual(['sum.py:3:4']);
      expect((await inspectCode(root, { path: 'sum.py', action: 'diagnostics' })).rows).toEqual(['sum.py:3:4 mismatch']);
      const symbols = await inspectCode(root, { path:'sum.py', action:'symbols', query:'sum' });
      expect(symbols.rows).toEqual(['sum.py:3:4 Sum']);
      expect(symbols.project).toContain('document only');
      process.env.ICE_LSP_SERVERS = JSON.stringify({ python: [process.execPath, '-e', 'process.exit(1)'] });
      await expect(inspectCode(root, { path: 'sum.py', action: 'diagnostics' })).rejects.toThrow();
    } finally {
      if (config === undefined) delete process.env.ICE_LSP_SERVERS;
      else process.env.ICE_LSP_SERVERS = config;
    }
  }, 15000);
  it('validates inputs and supports cancellation', async () => {
    await expect(inspectCode(root, { action: 'symbols', path: '../outside.ts' })).rejects.toThrow(/within/);
    await expect(inspectCode(root, { ...target, action: 'hover', column: 0 })).rejects.toThrow(/1-based/);
    await expect(inspectCode(root, { ...target, action: 'definition' }, AbortSignal.abort())).rejects.toThrow();
    const tool = createCodeIntelligenceTool(root);
    expect((await tool.handler({ path: 'caller.ts', action: 'unknown' })).success).toBe(false);
  });
});
