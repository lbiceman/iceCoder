import { expect, it, vi } from 'vitest';
import type { ToolDefinition } from '../../src/llm/types.js';
import { createMcpSearch, MCP_SEARCH_NAME, McpDiscoveryExecutor, shouldDeferMcp } from '../../src/mcp/tool-discovery.js';
import { registeredDefinition, selectServerTools } from '../../src/mcp/tool-catalog.js';
import { validateMcpServerConfig } from '../../src/mcp/persist-mcp-config.js';
import { ToolExecutor } from '../../src/tools/tool-executor.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';
import { buildMcpRuntimeContext } from '../../src/mcp/mcp-runtime-context.js';
import type { MCPManager } from '../../src/mcp/mcp-manager.js';
import transfer from '../../scripts/discovery-transfer.json';
import base from '../../scripts/discovery-eval-cases.json';

const tool = (name: string, description = name, properties = {}) =>
  ({name, description, parameters: {type: 'object', properties}});

function setup(catalog: ToolDefinition[], contextTokens?: number) {
  const inner = new ToolExecutor(new ToolRegistry());
  const execute = vi.spyOn(inner, 'executeTool');
  let offered: string[] = [];
  const executor = new McpDiscoveryExecutor(inner, catalog, next => { offered = next.map(t => t.name); }, contextTokens);
  const search = async (args: Record<string, unknown>) => {
    const response = await executor.executeTool({name: MCP_SEARCH_NAME, id: 'test', arguments: args});
    expect(response.success, response.error).toBe(true);
    const page = JSON.parse(response.output);
    const names = page.availableNextRound.map((t: ToolDefinition) => t.name);
    expect(names.every((n: string) => offered.includes(n))).toBe(true);
    return {...page, names, offered};
  };
  return {execute, executor, search};
}

it('uses translations after a miss, retaining the Chinese restrictions and server scope', async () => {
  const {search, executor} = setup([tool('mcp_lab_read_pollen'), tool('mcp_lab_delete_pollen'), tool('mcp_else_read_pollen')]);
  const page = await search({server:'lab',query:'只读，不要删除，花粉粒度', alternatives:['pollen']});
  expect(page.matchedQuery).toBe('pollen');
  expect(page.names).toEqual(['mcp_lab_read_pollen']);
  expect((await search({query:'不要删除',alternatives:['pollen']})).names).toEqual([]);
  const direct = await search({query:'mcp_else_read_pollen', alternatives:['pollen']});
  expect(direct.names).toEqual(['mcp_else_read_pollen']);
  expect(direct.matchedQuery).toBeUndefined();
  const invalid = await executor.executeTool({name:MCP_SEARCH_NAME,id:'bad',arguments:{query:'a',alternatives:[1]}});
  expect(invalid.success).toBe(false);
});

it('refines a server-only match without crossing servers or weakening the original exclusions', async () => {
  const {search} = setup([
    tool('mcp_acme_get_rain'), tool('mcp_acme_list_pollen'), tool('mcp_acme_update_pollen'),
    tool('mcp_other_list_pollen'), tool('mcp_acme_get_pollen_logs'),
  ]);
  await search({query:'mcp_acme_update_pollen'});
  const refined = await search({query:'只读看一下 Acme 的花粉浓度，不要日志', alternatives:['pollen']});
  expect(refined.matchedQuery).toBe('pollen');
  expect(refined.names).toEqual(['mcp_acme_list_pollen']);
  expect(refined.offered).not.toContain('mcp_acme_update_pollen');
  const specific = await search({query:'get acme rain', alternatives:['pollen']});
  expect(specific.matchedQuery).toBeUndefined();
  expect(specific.names[0]).toBe('mcp_acme_get_rain');
});

it('scopes by exact server, does not publish alias metadata and can browse after a miss', async () => {
  const local = registeredDefinition('acme_ops', {toolAliases: {q1: ['查发货批次']}},
    {name: 'q1', inputSchema: {type: 'object'}}, 'Find shipments');
  expect(JSON.stringify(local)).not.toContain('查发货批次');
  const {search, execute} = setup([local, tool('mcp_acme_find_shipments')]);
  expect((await search({server:'acme_ops', query:'查发货批次'})).names).toEqual([local.name]);
  expect((await search({server:'acme', query:local.name})).names).not.toContain(local.name);
  const miss = await search({query:'天气预报'});
  expect(miss.servers).toEqual(['acme_ops','acme']);
  expect((await search({server:'acme_ops'})).names).toEqual([local.name]);
  expect(execute).not.toHaveBeenCalled();
});

it('indexes schemas only when a purpose is searched and reuses the same snapshot', () => {
  const fields = vi.fn(() => ({priority: {type:'number'}}));
  const unused = tool('mcp_metrics_series');
  Object.defineProperty(unused.parameters, 'properties', {get: fields});
  // Exercise lookup in isolation. Activation also reads schemas for token estimation.
  const search = createMcpSearch([unused, tool('mcp_news_headlines')]);
  search('mcp_news_headlines', '');
  search('', 'news');
  expect(fields).not.toHaveBeenCalled();
  expect(search('priority', '').ranked).toEqual([unused]);
  search('series', '');
  expect(fields).toHaveBeenCalledTimes(1);
});

it('finds unfamiliar operations through local schema variants without indexing unused definitions', () => {
  const item = tool('mcp_local_q1','Find records');
  Object.assign(item.parameters, {
    properties:{ filters:{ items:{ anyOf:[{type:'null'},{$ref:'#/$defs/part~1id'}] } } },
    $defs:{
      'part/id': { allOf:[{ properties:{ detector:{description:'光谱校准系数',default:'privatefield'} } },
        {$ref:'#/$defs/part~1id'}] },
      unused: {description:'unrelatedfield'},
    },
  });
  const search = createMcpSearch([tool('mcp_local_q0','Find records'),item]);
  expect(search('光谱校准系数','').ranked[0]).toBe(item);
  for (const term of ['privatefield','unrelatedfield']) expect(search(term,'').ranked).toEqual([]);
});

it('uses schema hints without indexing arbitrary examples and defaults', async () => {
  const {search} = setup([
    tool('mcp_acme_q1','Find records', {range: {properties:{warehouseZone: {description:'装卸区域'}}}}),
    tool('mcp_acme_q2','Find records', {mode: {enum:['priorityDelivery'], default:'privatestring', examples:['fakevalue']}}),
  ]);
  for (const query of ['按装卸区域查找','warehouse zone']) {
    expect((await search({query})).names).toEqual(['mcp_acme_q1']);
  }
  expect((await search({query:'priority delivery'})).names).toEqual(['mcp_acme_q2']);
  for (const query of ['privatestring','fakevalue']) expect((await search({query})).names).toEqual([]);
});

it('evicts previous writes on inspection, including opaque tools, and blocks inactive direct dispatch', async () => {
  const erase = registeredDefinition('docs', {}, {name:'q9', annotations:{destructiveHint:true},
    inputSchema:{type:'object'}}, 'Process files');
  const {search, execute, executor} = setup([
    tool('mcp_docs_delete_file'), tool('mcp_docs_read_file'), tool('mcp_docs_q1', '[MCP:docs] Deletes a file'), erase,
  ]);
  await search({query:'mcp_docs_delete_file'});
  await search({query:erase.name});
  const read = await search({query:'只读查看文件'});
  expect(read.offered).toEqual([MCP_SEARCH_NAME,'mcp_docs_read_file']);
  expect(read.evicted).toEqual(['mcp_docs_delete_file', erase.name]);
  for (const name of [erase.name, 'mcp_docs_hidden']) {
    expect((await executor.executeTool({id:'call', name, arguments:{}})).success).toBe(false);
  }
  expect(execute).not.toHaveBeenCalled();
});

it('pages within the schema budget, never truncates a tool, and reports an accurate cursor', async () => {
  const catalog = Array.from({length: 4}, (_, i) => tool('mcp_books_list_'+i, 'x'.repeat(5500)));
  expect(shouldDeferMcp(catalog)).toBe(true);
  expect(shouldDeferMcp(catalog.slice(0,1))).toBe(false);
  const {search} = setup(catalog, 8000);
  for (let i = 0; i < catalog.length; i++) {
    const page = await search({server:'books', offset:i});
    expect(page.nextOffset).toBe(i === catalog.length - 1 ? null : i + 1);
    expect(page.offered).toEqual([MCP_SEARCH_NAME,catalog[i].name]);
  }
});

it('uses tool policy before registration and omits filtered tools from the runtime description', () => {
  const items = ['q1','q2','q3'].map(name => ({name, inputSchema:{type:'object' as const}}));
  expect(selectServerTools({enabled_tools:[]}, items)).toEqual([]);
  expect(selectServerTools({enabled_tools:['q1','q2'],disabled_tools:['q1']}, items)).toEqual([items[1]]);
  expect(() => validateMcpServerConfig({command:'node', disabled_tools:'q1'})).toThrow('disabled_tools');
  expect(() => validateMcpServerConfig({command:'node', toolAliases:{q1:'hint'}})).toThrow('toolAliases');
  const manager = {getServerInfos: () => [{name:'x',tools:items,status:'ready'}]} as unknown as MCPManager;
  const ctx = buildMcpRuntimeContext(manager, [tool('mcp_x_q1')]);
  expect(ctx.mcpServers).toContain('mcp_x_q1');
  expect(ctx.mcpServers).not.toContain('mcp_x_q2');
  const deferred = buildMcpRuntimeContext(manager, [tool('mcp_x_q1', 'x'.repeat(20000))]);
  expect(deferred.mcpServers).toContain(MCP_SEARCH_NAME);
  expect(deferred.mcpServers).not.toContain('mcp_x_q1');
});

it('keeps bilingual and paraphrased targets discoverable as similar tools are added', async () => {
  const entries = [...base.entries, ...transfer.regression, ...transfer.additional].map(e => tool(e.name, e.description));
  for (const order of [entries, entries.slice().reverse()]) {
    const {search} = setup(order);
    for (const target of [...transfer.regression, ...transfer.additional]) {
      for (const query of [target.zh, target.paraphrase]) {
        const page = await search({query});
        expect(page.names, query).toContain(target.name);
        if (query === target.zh) expect(page.names[0], query).toBe(target.name);
      }
    }
  }
});

it('defers tools on small windows and skips impossible schemas without hiding usable matches', async () => {
  const giant = tool('mcp_books_oversized', '中'.repeat(9000));
  const small = tool('mcp_books_read');
  expect(shouldDeferMcp([tool('mcp_books_info','字'.repeat(1400))], 4096)).toBe(true);
  const { search, execute, executor } = setup([giant,small], 4096);
  const page = await search({server:'books'});
  expect(page.offered).toEqual([MCP_SEARCH_NAME,small.name]);
  expect(page.tooLarge[0].name).toBe(giant.name);
  expect(page.nextOffset).toBeNull();
  const exact = await search({query:giant.name});
  expect(exact.names).toEqual([]);
  expect(exact.budgetHint).toContain('larger context');
  expect((await executor.executeTool({id:'call',name:giant.name,arguments:{}})).success).toBe(false);
  expect(execute).not.toHaveBeenCalled();
});
