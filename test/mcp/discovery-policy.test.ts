import { expect, it, vi } from 'vitest';
import type { ToolDefinition } from '../../src/llm/types.js';
import { createMcpSearch, MCP_SEARCH_NAME, McpDiscoveryExecutor, shouldDeferMcp } from '../../src/mcp/tool-discovery.js';
import { registeredDefinition, selectServerTools } from '../../src/mcp/tool-catalog.js';
import { scopeMcpCatalog } from '../../src/mcp/tool-discovery.js';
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

it('reuses the same active schema snapshot across long overlapping searches', async () => {
  const tools = Array.from({length:7}, (_,i) => tool('mcp_lab_probe_' + i, 'Probe details '.repeat(10)));
  const publish = vi.fn();
  const executor = new McpDiscoveryExecutor(new ToolExecutor(new ToolRegistry()), tools, publish);
  const find = async (query:string, id:number) => {
    const result = await executor.executeTool({name:MCP_SEARCH_NAME, id:String(id), arguments:{query}});
    expect(result.success).toBe(true);
    return JSON.parse(result.output).availableNextRound;
  };
  for (const [i,t] of tools.entries()) expect((await find(t.name,i))[0].description).toBeTruthy();
  const initial = publish.mock.calls.at(-1)![0];
  for (let i=0; i<32; i++) {
    const name = tools[i % tools.length].name;
    expect(await find(name,i+10)).toEqual([{name}]);
  }
  expect(publish).toHaveBeenCalledTimes(1+tools.length);
  expect(publish.mock.calls.at(-1)![0]).toBe(initial);
  expect(initial.slice(1)).toEqual(tools);
});

it('pages bulky search matches without hiding later candidates or shrinking server browsing', async () => {
  const catalog = Array.from({length:5}, (_,i) => tool('mcp_lab_sample_' + i, 'sample data '.repeat(70)));
  const {search} = setup(catalog);
  const first = await search({query:'sample'});
  expect(first.names.length).toBeGreaterThan(0);
  expect(first.names.length).toBeLessThan(5);
  const names = [...first.names];
  let offset = first.nextOffset;
  while (offset !== null) {
    expect(offset).toBe(names.length);
    const page = await search({query:'sample',offset});
    names.push(...page.names);
    expect(names.length).toBeGreaterThan(offset);
    offset = page.nextOffset;
  }
  expect(names.sort()).toEqual(catalog.map(t=>t.name));
  expect((await search({server:'lab'})).names).toHaveLength(5);
});

it('keeps a stable published prefix after a repeated lookup while refreshing eviction order', async () => {
  const names = Array.from({length:11}, (_,i) => 'mcp_lab_probe_' + i);
  const {search} = setup(names.map(name => tool(name)));
  for (const query of names.slice(0,10)) await search({query});
  const refreshed = await search({query:names[0]});
  expect(refreshed.offered).toEqual([MCP_SEARCH_NAME,...names.slice(0,10)]);
  const added = await search({query:names[10]});
  expect(added.evicted).toEqual([names[1]]);
  expect(added.offered).toEqual([MCP_SEARCH_NAME,names[0],...names.slice(2)]);
});

it('matches translated action and object together without trusting a provider prefix or a destructive hint', async () => {
  const sample = (name:string, destructiveHint = false) => registeredDefinition('report', {}, {
    name, annotations:{readOnlyHint:false, destructiveHint}, inputSchema:{type:'object'},
  }, 'Generate document');
  const report = sample('generate_report');
  const {search} = setup([report, sample('generate_ticket'), sample('generate_report_full',true)]);
  expect((await search({query:'生成报告'})).names).toEqual([report.name]);
  for (const query of ['生成', '只读查看报告', '报告，不要生成', '报告']) {
    expect((await search({query})).names, query).toEqual([]);
  }
});

it('ranks separated and joined resource names without activating unrelated actions', async () => {
  const {search} = setup([tool('mcp_press_list_fileversions'),tool('mcp_press_list_file'),
    tool('mcp_press_list_versions'),tool('mcp_press_delete_fileversions')]);
  const result = await search({query:'只读列出文件的所有版本'});
  expect(result.names[0]).toBe('mcp_press_list_fileversions');
  expect(result.names).not.toContain('mcp_press_delete_fileversions');
});

it('recognizes unfamiliar operations without treating possibly mutating tools as lookups', async () => {
  const calibrate = (name:string, destructiveHint?:boolean) => registeredDefinition('optics', {}, {
    name, annotations:{readOnlyHint:false, destructiveHint}, inputSchema:{type:'object'},
  }, 'Calibrate the lens array');
  const lens = calibrate('instrument_calibrate_lens');
  const {search, execute} = setup([lens, calibrate('other_calibrate_lens', true), calibrate('probe_lens')]);
  expect((await search({query:'optics calibrate my lens'})).names).toEqual([lens.name]);
  for (const query of ['lens', 'calibrate', 'read only calibrate lens', 'lens without calibrate', '只读查看镜头']) {
    const result = await search({query, alternatives:['calibrate lens']});
    expect(result.names, query).toEqual([]);
    expect(result.offered, query).not.toContain(lens.name);
  }
  expect(execute).not.toHaveBeenCalled();
});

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

it('refines incidental context matches and honors local titles without exporting them',async()=>{
  const opaque = registeredDefinition('museum',{}, {name:'q7',title:'藏品评级',
    inputSchema:{type:'object'}},'Get a collection grade');
  const provider = registeredDefinition('museum',{}, {name:'v2',annotations:{title:'馆藏年代'},
    inputSchema:{type:'object'}},'Get the period');
  const {search} = setup([tool('mcp_museum_get_project'),tool('mcp_museum_get_provenance'),
    tool('mcp_museum_delete_provenance'),tool('mcp_other_get_provenance'),opaque,provider]);
  const refined = await search({query:'只读查看项目的来源谱系',server:'museum', alternatives:['get provenance']});
  expect(refined.names).toEqual(['mcp_museum_get_provenance']);
  expect(refined.matchedQuery).toBe('get provenance');
  expect((await search({query:'查看藏品评级'})).names[0]).toBe(opaque.name);
  expect((await search({query:'馆藏年代'})).names[0]).toBe(provider.name);
  expect(JSON.stringify([opaque,provider])).not.toMatch(/藏品评级|馆藏年代/);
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

it('finds an opaque operation by its returned fields without sending output metadata to the model', () => {
  const opaque = registeredDefinition('lab', {}, { name:'v27', inputSchema:{type:'object'},
    outputSchema:{type:'object',properties:{reading:{title:'悬浮颗粒折射率',examples:['sampleOnlyValue']}}} }, 'Get record');
  const search = createMcpSearch([tool('mcp_lab_v26', 'Get record'),opaque]);
  expect(search('只看悬浮颗粒折射率','').ranked[0]).toBe(opaque);
  expect(search('sampleOnlyValue','').ranked).toEqual([]);
  expect(JSON.stringify(opaque)).not.toContain('折射率');
});

it('does not bind an unfamiliar query to an incidental cross-server match', async () => {
  const {search} = setup([tool('mcp_team_get_item','Get project details'),
    tool('mcp_lab_get_refraction','Get refraction coefficients')]);
  const query = '查看项目里的折射率校正系数';
  expect((await search({query})).names[0]).toBe('mcp_team_get_item');
  expect((await search({query, alternatives:['get refraction coefficients']})).names[0]).toBe('mcp_lab_get_refraction');
  expect((await search({query, server:'team', alternatives:['get refraction coefficients']})).names)
    .not.toContain('mcp_lab_get_refraction');
});

it('constrains mixed operations for a single run and checks actual arguments at dispatch', async () => {
  const schema = {type:'string',enum:['view','delete','create','unknownMode'],default:'delete'};
  const mixed = tool('mcp_lab_get_record','Get records',{procedure:schema});
  const denied = registeredDefinition('lab', {}, { name:'danger', annotations:{destructiveHint:true},
    inputSchema:{type:'object', properties:{procedure:schema}} }, 'Get records');
  const scoped = scopeMcpCatalog([mixed,denied],'只读查看记录');
  expect(scoped).toHaveLength(1);
  expect(scoped[0].parameters.properties.procedure).toEqual({type:'string',enum:['view']});
  expect(scoped[0].parameters.required).toEqual(['procedure']);
  expect(mixed.parameters.properties.procedure.default).toBe('delete');
  const {search,executor,execute} = setup(scoped);
  await search({query:mixed.name});
  for (const args of [{},{procedure:'unknownMode'},{procedure:'delete'},{procedure:'create'}]) {
    expect((await executor.executeTool({name:mixed.name,id:'bad',arguments:args})).success).toBe(false);
  }
  expect(execute).not.toHaveBeenCalled();
  await executor.executeTool({name:mixed.name,id:'ok',arguments:{procedure:'view'}});
  expect(execute).toHaveBeenCalledTimes(1);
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
