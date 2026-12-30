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
  it('isolates cancelled readers and refreshes the next query after an equal-length edit', async () => {
    const source = path.join(root,'recent.ts');
    await writeFile(source,'export const activeRate = 1;');
    const request = {action:'symbols' as const,query:'activeRate'};
    const cancel = new AbortController();
    const readers = Array.from({length:12},(_,i)=>inspectCode(root,request,i===3?cancel.signal:undefined));
    cancel.abort();
    const results = await Promise.allSettled(readers);
    expect(results.filter(r=>r.status==='rejected')).toHaveLength(1);
    expect(results[3].status).toBe('rejected');
    for (const r of results) if (r.status==='fulfilled') expect(r.value.locations[0].path).toBe('recent.ts');
    await writeFile(source,'export const stableRate = 1;');
    expect((await inspectCode(root,request)).locations).toHaveLength(0);
    expect((await inspectCode(root,{...request,query:'stableRate'})).locations[0].path).toBe('recent.ts');
  },30000);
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
  it('prefers local exact symbols before truncating without losing other files',async () => {
    await writeFile(path.join(root,'x.ts'),'export class Lookup { retrieveLater(){} retrieve(){} }');
    await writeFile(path.join(root,'y.ts'),'export class Lookup { retrieve(){} }');
    const ask = {path:'y.ts',action:'symbols' as const,query:'Lookup::retrieve'};
    const result = await inspectCode(root,{...ask,limit:1});
    expect(result.rows[0]).toContain('y.ts:');
    expect(result.truncated).toBe(true);
    expect((await inspectCode(root,ask)).rows.join(' ')).toContain('x.ts:');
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
  it('uses declaration names directly and returns reusable locations, even after new files appear', async () => {
    const lookup = { action: 'callers', query: 'calculate' } as const;
    await writeFile(path.join(root, 'math.ts'), 'export function calculate(){ return 1; }');
    await writeFile(path.join(root, 'invoice.ts'), "import {calculate as cost} from './math';\nexport function invoice(){\n  return cost();\n}");
    const tool = createCodeIntelligenceTool(root);
    const result = await tool.handler(lookup);
    expect(result.success).toBe(true);
    expect(result.output).toContain('invoice.ts:2:17 invoice ×1 @ invoice.ts:3:10');
    expect((await inspectCode(root, {action:'symbols', query:'calculate'})).rows[0]).toContain('math.ts:1:17');
    expect((await inspectCode(root, {action:'symbols', path:'math.ts'})).rows[0]).toContain('math.ts:1:17');
    await writeFile(path.join(root, 'other.ts'), 'export class Other { calculate() {} }');
    await expect(inspectCode(root, lookup)).rejects.toThrow(/Ambiguous[\s\S]*other.ts:1:22/);
    for (const action of ['symbols', 'definition'] as const) {
      expect((await inspectCode(root, {action, query:'Other.calculate'})).rows[0]).toContain('other.ts:1:22');
    }
    expect((await inspectCode(root, {...lookup, path:'math.ts'})).rows.join()).toContain('invoice');
    expect((await inspectCode(root, {...lookup, path:'other.ts'})).total).toBe(0);
    await expect(inspectCode(root, {...lookup, query:'calcu'})).rejects.toThrow(/exact/);
    await expect(inspectCode(root, {action:'diagnostics'})).rejects.toThrow(/path/);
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
  it('uses an exact qualified LSP declaration in one session, never guessing between names', async () => {
    const config = process.env.ICE_LSP_SERVERS;
    const rpc = createRequire(import.meta.url).resolve('vscode-jsonrpc/node.js');
    const script = [
      'const rpc = require(' + JSON.stringify(rpc) + ');',
      'const c = rpc.createMessageConnection(process.stdin, process.stdout);',
      'c.onRequest("initialize", () => ({capabilities:{documentSymbolProvider:true}}));',
      'c.onRequest("textDocument/documentSymbol", () => ["A","B"].map((name,i)=>({name,children:[',
      '{name:"compute", selectionRange:{start:{line:i*2+1,character:8}}}]})));',
      'c.onRequest("textDocument/references", ({textDocument,position}) => {',
      ' const ref={uri:textDocument.uri,range:{start:position}};return [ref,ref];}); c.listen();',
    ].join(' ');
    try {
      await writeFile(path.join(root,'core.py'),'class A:\n    def compute(): pass\nclass B:\n    def compute(): pass');
      process.env.ICE_LSP_SERVERS = JSON.stringify({python:[process.execPath,'--input-type=commonjs','-e',script]});
      const request = {path:'core.py',action:'references' as const,query:'B.compute'};
      expect((await inspectCode(root,{...request,action:'symbols',query:'B::compute'})).rows).toEqual(['core.py:4:9 compute']);
      expect((await inspectCode(root,request)).rows).toEqual(['core.py:4:9']);
      expect((await inspectCode(root,{...request,action:'impact'})).rows).toEqual(['core.py:4:9 references=1']);
      await expect(inspectCode(root,{...request,query:'compute'})).rejects.toThrow(/exact/);
    } finally {
      if (config === undefined) delete process.env.ICE_LSP_SERVERS;
      else process.env.ICE_LSP_SERVERS = config;
    }
  });

  it('validates inputs and supports cancellation', async () => {
    await expect(inspectCode(root, { action: 'symbols', path: '../outside.ts' })).rejects.toThrow(/within/);
    await expect(inspectCode(root, { ...target, action: 'hover', column: 0 })).rejects.toThrow(/1-based/);
    await expect(inspectCode(root, { ...target, action: 'definition' }, AbortSignal.abort())).rejects.toThrow();
    const tool = createCodeIntelligenceTool(root);
    expect((await tool.handler({ path: 'caller.ts', action: 'unknown' })).success).toBe(false);
  });
});
