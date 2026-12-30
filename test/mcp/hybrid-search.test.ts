import { expect, it, vi } from 'vitest';
import { registeredDefinition } from '../../src/mcp/tool-catalog.js';
import { ToolExecutor } from '../../src/tools/tool-executor.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';
import { createMcpSearch, McpDiscoveryExecutor, MCP_SEARCH_NAME } from '../../src/mcp/tool-discovery.js';
import { selectNeighbors, selectSemanticMatches, semanticPassages, type SemanticSearch } from '../../src/mcp/semantic-search.js';

it('projects distinctive nested inputs when a catalog has only a shared description',()=>{
  const tools = ['voltageLimit','supplyCurrent'].map((field,i)=>registeredDefinition('meter',{},{
    name:'record'+i, inputSchema:{type:'object',properties:{
      account:{type:'string',description:'shared account'}, payload:{type:'object',properties:{
        [field]:{type:'number',examples:[83727],description:'measured '+field},
      }},
    }},
  },'Resolve an envelope'));
  const docs=semanticPassages(tools);
  expect(docs[0].label).toContain('voltage Limit');
  expect(docs[1].label).toContain('supply Current');
  expect(JSON.stringify(docs)).not.toMatch(/83727|shared account/);
});

it('distinguishes colliding descriptions with schema fields without incorporating example values',()=>{
  const make = (id:number,field:string)=>registeredDefinition('lab',{},{
    name:'get_op'+id,inputSchema:{type:'object',properties:{key:{type:'string',default:'private'}}},
    outputSchema:{type:'object',properties:{[field]:{type:'string',examples:['secret']}}},
  },'Get a measurement');
  const first = make(1,'temperatureDelta'), next = make(2,'humidityRange');
  const unique = read('distinct');
  const docs = semanticPassages([first,next,unique]);
  expect(docs[0].detail).toContain('temperature Delta');
  expect(docs[1].detail).toContain('humidity Range');
  expect(docs[1].label).toBe('humidity Range');
  expect(docs[0].label).not.toEqual(docs[1].label);
  // A translation matching only a distinctive field can still resolve
  // an opaque operation even when the optional encoder is unavailable.
  expect(createMcpSearch([first,next,unique])('相对湿度区间','',5,['humidity range']).ranked[0]).toBe(next);
  expect(JSON.stringify(docs)).not.toMatch(/secret|private/);
  expect(docs[2]).toEqual(semanticPassages([unique])[0]);
});

function read(name:string,server='lab',available?:()=>boolean) {
  return registeredDefinition(server,{},{
    name:'get_'+name, annotations:{readOnlyHint:true}, inputSchema:{type:'object'},
  },'Get '+name.replaceAll('_',' '),available);
}

it('projects nested array leaves through local references without following examples or external references', () => {
  const docs = ['transitTime','departureTime'].map((key,i) => registeredDefinition('fleet',{},{
    name:i ? 'lookup_beta' : 'lookup_alpha',annotations:{readOnlyHint:true},inputSchema:{type:'object'},
    outputSchema:{type:'object',properties:{payload:{type:'array',items:{$ref:'#/$defs/record'}}},
      $defs:{record:{type:'object',properties:{
        [key]:{type:'string',description:i ? 'Time of departure' : 'Length of transit',examples:['private']},
        next:{$ref:'#/$defs/record'},extra:{$ref:'https://example.invalid/private'},
      }},unused:{description:'private'}}},
  },'Read a vehicle record'));
  const projected = semanticPassages(docs);
  expect(projected[0].label).toBe('transit Time Length of transit');
  expect(projected[1].prose).toBe('Time of departure');
  expect(JSON.stringify(projected)).not.toMatch(/private|payload/);
  for (const catalog of [docs, [...docs].reverse()]) {
    const find = createMcpSearch(catalog);
    expect(find('车几点出发','',5,['vehicle departure time']).ranked[0]).toBe(docs[1]);
  }
});

it('uses output field documentation when operation text repeats without exposing sample data',()=>{
  const tools = ['signal strength in dBm','air pressure'].map((description,i) =>
    registeredDefinition('lab',{},{
      name:'get_'+i,inputSchema:{type:'object',properties:{customer:{type:'string'}}},
      outputSchema:{type:'object',properties:{value:{type:'number',description,default:999,examples:[888]}}},
    },'Lookup a value'));
  const docs = semanticPassages(tools);
  expect(docs.map(doc=>doc.label)).toEqual(['value signal strength in dBm','value air pressure']);
  expect(docs[0].detail).toContain('signal strength in dBm');
  expect(JSON.stringify(docs)).not.toMatch(/999|888/);
});

it('distinguishes field matches even when the request or a rewrite also matches boilerplate', () => {
  const tools = ['report_date','harvest_date','crystal_lattice','wind_speed','fuel_density'].map((field,i) =>
    registeredDefinition('lab',{},{
      name:'get_op'+i, annotations:{readOnlyHint:true}, inputSchema:{type:'object'},
      outputSchema:{type:'object',properties:{[field]:{type:'string'}}},
    },'Lookup an item using a reference'));
  for (const catalog of [tools, [...tools].reverse()]) {
    const find = createMcpSearch(catalog);
    expect(find('查收获日期','',5,['harvest date']).ranked[0]).toBe(tools[1]);
    // An explicit write verb still disables alternate expansion.
    expect(find('轮换密钥','',5,['harvest date']).ranked).toEqual(find('轮换密钥','').ranked);
    expect(find('晶格','',5,['material reference','crystal lattice dimensions']).ranked[0]).toBe(tools[2]);
  }
});

it('keeps stronger primary field evidence but lets a rewrite clarify a shared field', () => {
  const tools = ['orchard_yield_mass','orchard_branch_count','delta_density','station_height','dash_latency','queue_depth']
    .map((field,i) => registeredDefinition('lab',{},{
      name:'get_op'+i, annotations:{readOnlyHint:true}, inputSchema:{type:'object'},
      outputSchema:{type:'object',properties:{[field]:{type:'number'}}},
    },'Lookup an item using a reference'));
  for (const catalog of [tools, [...tools].reverse()]) {
    const find = createMcpSearch(catalog);
    expect(find('orchard yield mass','',5,['orchard branch unknown']).ranked[0]).toBe(tools[0]);
    expect(find('orchard','',5,['orchard branch count']).ranked[0]).toBe(tools[1]);
  }
});

it('does not confuse an unsupported object with an unrelated tool on a generic question word',async()=>{
  const unrelated=read('attachment_size');
  const actual=read('frame_dimensions');
  const find=createMcpSearch([unrelated,actual],async()=>[]);
  const phrase='新买的相框实际有多大';
  expect(find(phrase,'')).toMatchObject({ranked:[],refine:true});
  expect((await find.hybrid(phrase,'',5,['frame dimensions'])).ranked[0]).toBe(actual);
  expect(find('attachment size','').ranked[0]).toBe(unrelated);
});

it('distinguishes a returned attribute from a command in translation without activating writes',()=>{
  const make=(id:string,readonly:boolean,description:string) => registeredDefinition('lab',{},{
    name:'get_'+id,annotations:{readOnlyHint:readonly},inputSchema:{type:'object'},
    outputSchema:{type:'object',properties:{value:{type:'number',description}}},
  },'Lookup by reference');
  const info='Monthly grain export volume';
  const expected=make('a',true,info), other=make('b',false,info), weak=make('c',true,'Monthly volume');
  const find=createMcpSearch([other,weak,expected]);
  const q='这个月粮食往国外卖了多少';
  expect(find(q,'',5,['grain export volume']).ranked).toEqual([expected]);
  expect(find(q,'',5,['export grain volume']).ranked).toEqual([]);
  expect(find(q,'',5,['grain export']).ranked).toEqual([]);
  expect(find(q,'other',5,['grain export volume']).ranked).toEqual([]);
});

it('requires agreement for an isolated return description when operation descriptions collide',()=>{
  const tools=Array.from({length:6},(_,i)=>registeredDefinition('survey',{},{
    name:'get_'+i,inputSchema:{type:'object'},outputSchema:{type:'object',
      properties:{record:{type:'string',description:'Field description '+i}}},
  },'Lookup'));
  const labels=[0.90,0.76,0.73,0.73,0.72,0.72];
  const pick=(a:number,b:number)=>selectSemanticMatches(tools,[a,b,0.79,0.79,0.78,0.78,...labels]);
  expect(pick(0.82,0.80)).toEqual([tools[0]]);
  expect(pick(0.80,0.82)).toEqual([]);
  expect(pick(0.82,0.82)).toEqual([]);
});

it('scores every rewrite, including when the original recognizes only part of a request', () => {
  const narrow = read('project');
  const target = read('refraction_index');
  const elsewhere = read('refraction_index','other');
  const alternatives = ['project obscure particles','refraction index'];
  for (const items of [[narrow,target,elsewhere],[elsewhere,target,narrow]]) {
    const find = createMcpSearch(items);
    const phrase = '只读查看项目的折射率详情';
    const first = find(phrase,'lab',5,alternatives);
    expect(first.ranked[0]).toBe(target);
    expect(first.matchedQuery).toBe('refraction index');
    expect(first.ranked).not.toContain(elsewhere);
    expect(find(phrase,'lab',5,[...alternatives].reverse()).ranked).toEqual(first.ranked);
    expect(find(phrase,'lab',5,[alternatives[0],...alternatives]).ranked).toEqual(first.ranked);
  }
});

it('recognizes a compound in an unfamiliar operation without a translation table', () => {
  for (const [first,second] of [['crystal','lattice'],['mango','nectar'],['galaxy','cluster']]) {
    const target = read(first+second);
    const lookup = createMcpSearch([read(first),read(second),target]);
    expect(lookup('get '+first+' '+second,'').ranked[0]).toBe(target);
  }
});

it('requires independent agreement for borderline semantic evidence and preserves restrictions',()=>{
  const tools=['amethyst','gold','silver','platinum','bronze'].map(n=>read(n));
  const near=[0.825,0.8,0.782,0.777,0.75];
  const labels=[0.822,0.793,0.776,0.774,0.74];
  expect(selectSemanticMatches(tools,[...near,...labels])).toEqual([tools[0]]);
  expect(selectSemanticMatches(tools,[...near,...labels.reverse()])).toEqual([]);
  const find=createMcpSearch([read('sample','first'),read('humidity','other')]);
  const text='只读查看 sample 当时测得的相对湿度是多少';
  expect(find(text,'',5,['get humidity']).ranked[0]?.name).toBe('mcp_other_get_humidity');
  expect(find(text,'first',5,['get humidity']).ranked.every(t=>t.name.startsWith('mcp_first_'))).toBe(true);
  expect(find(text+'，不要 other','',5,['get humidity']).ranked.some(t=>t.name.startsWith('mcp_other_'))).toBe(false);
});

it('keeps original exclusions, server boundaries, and actual availability during inference', async () => {
  let available = true;
  const revoked = read('zenith','lab',()=>available);
  const expected = read('azimuth');
  const excluded = read('archive');
  const other = read('horizon','elsewhere');
  const write = registeredDefinition('lab',{},{
    name:'apply_azimuth', annotations:{readOnlyHint:false}, inputSchema:{type:'object'},
  },'Adjust orientation');
  const semantic:SemanticSearch = async (text,tools) => {
    expect(text).not.toContain('archive');
    expect(tools).toEqual([revoked,expected]);
    available = false;
    // Even a stale or malformed provider response cannot introduce a tool.
    return [write,excluded,revoked,other,read('foreign'),expected,expected];
  };
  const find=createMcpSearch([revoked,write,expected,other,excluded],semantic);
  expect((await find.hybrid('只读查看方位角，不要 archive','lab')).ranked).toEqual([expected]);
});

it('keeps exact, explicitly negated and write operations away from semantic expansion',async()=>{
  const semantic = vi.fn<SemanticSearch>().mockResolvedValue([]);
  const t=read('citrine');
  const find=createMcpSearch([t],semantic);
  expect((await find.hybrid(t.name,'')).ranked).toEqual([t]);
  expect((await find.hybrid('','lab')).ranked).toEqual([t]);
  expect((await find.hybrid('不要删除','',5,['citrine'])).ranked).toEqual([]);
  expect((await find.hybrid('删除旧晶体','',5,['get citrine'])).ranked).toEqual([]);
  expect(semantic).not.toHaveBeenCalled();
});

it('falls back on encoder failure without exposing unrelated tools or losing lexical candidates',async()=>{
  const semantic = vi.fn<SemanticSearch>().mockRejectedValue(new Error('offline'));
  const find=createMcpSearch([read('project'),read('asset')],semantic);
  const q='只读查看项目的折射率详情';
  const fallback = find(q,'');
  expect(fallback.ranked.length).toBeGreaterThan(0);
  expect((await find.hybrid(q,'')).ranked).toEqual(fallback.ranked);
  expect(semantic).toHaveBeenCalledOnce();
});

it('rejects invalid, diffuse and low similarity, breaking ties independently of registration order',()=>{
  const items=['a','b','c','d','e'].map(n=>read(n));
  for(const scores of [[1],[NaN,1,1,1,1],[0.7,0.2,0.1,0.1,0.1],[0.92,0.92,0.91,0.91,0.91]]) {
    expect(selectNeighbors(items,scores)).toEqual([]);
  }
  const scores=[0.92,0.92,0.77,0.76,0.74];
  expect(selectNeighbors(items,scores)).toEqual(items.slice(0,2));
  expect(selectNeighbors([...items].reverse(),[...scores].reverse())).toEqual(items.slice(0,2));
});

it('continues a stable page after an independent lookup and live revocations',async()=>{
  const revoked = new Set<number>();
  const items = Array.from({length:8},(_,i)=>read('horizon'+i,'lab',()=>!revoked.has(i)));
  let offered:string[]=[];
  const executor = new McpDiscoveryExecutor(new ToolExecutor(new ToolRegistry()),items,
    defs=>{offered=defs.map(t=>t.name);});
  const page = async (offset:number) => {
    const r = await executor.executeTool({id:String(offset),name:MCP_SEARCH_NAME,arguments:{server:'lab',offset}});
    expect(r.success).toBe(true);
    return JSON.parse(r.output);
  };
  const {nextOffset}=await page(0);
  expect(nextOffset).toBe(5);
  await executor.executeTool({id:'other',name:MCP_SEARCH_NAME,arguments:{query:items[1].name}});
  revoked.add(0);
  revoked.add(6);
  const last=await page(nextOffset);
  expect(last.availableNextRound.map((t:{name:string})=>t.name)).toEqual([items[5].name,items[7].name]);
  expect(last.nextOffset).toBeNull();
  for(const i of revoked) expect(offered).not.toContain(items[i].name);
});

it('does not let a shared action dominate an unknown subject when no literal evidence exists',async()=>{
  const seen:string[]=[];
  const semantic:SemanticSearch = async query => { seen.push(query); return []; };
  const find=createMcpSearch([read('orbit')],semantic);
  for (const action of ['list','describe','find']) {
    expect((await find.hybrid(action+' terrariums','')).ranked).toEqual([]);
  }
  expect(seen).toEqual(['terrariums','terrariums','terrariums']);
});

it('allows a distinct semantic outlier but rejects a tied or diffuse result at the same score',()=>{
  const tools = Array.from({length:9},(_,i)=>read(String(i)));
  expect(selectNeighbors(tools,[0.82,0.75,0.74,0.73,0.73,0.72,0.72,0.71,0.71])).toEqual([tools[0]]);
  expect(selectNeighbors(tools,[0.82,0.81,0.74,0.73,0.73,0.72,0.72,0.71,0.71])).toEqual([]);
  expect(selectNeighbors(tools,[0.82,0.79,0.78,0.76,0.74,0.73,0.72,0.71,0.70])).toEqual([]);
});

it('keeps distinctive attributes after long common response envelopes regardless of registration order',()=>{
  const common=Object.fromEntries(Array.from({length:12},(_,i)=>['meta'+i,{
    type:'string',description:'Identifier of the associated catalog and collection',
  }]));
  const docs=['material density','fracture toughness','sample volume'].map((description,i)=>
    registeredDefinition('records',{},{
      name:'op_'+i,inputSchema:{type:'object'},annotations:{readOnlyHint:true},
      outputSchema:{type:'object',properties:{...common,data:{type:'number',description,examples:['private']}}},
    },'Return one lab measurement'));
  for(const catalog of [docs,[...docs].reverse()]){
    const passages=semanticPassages(catalog);
    expect(passages[catalog.indexOf(docs[1])].prose).toBe('fracture toughness');
    expect(JSON.stringify(passages)).not.toMatch(/private|associated catalog/);
    expect(createMcpSearch(catalog)('断裂韧性','',5,['fracture toughness']).ranked[0]).toBe(docs[1]);
  }
});
