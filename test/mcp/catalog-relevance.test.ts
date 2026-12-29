import { expect, it } from 'vitest';
import { registeredDefinition } from '../../src/mcp/tool-catalog.js';
import { createMcpSearch, scopeMcpCatalog } from '../../src/mcp/tool-discovery.js';

const entry = (server:string, name:string, description:string, readOnlyHint=true, destructiveHint=false) =>
  registeredDefinition(server, {}, { name, annotations:{readOnlyHint,destructiveHint},
    inputSchema:{type:'object', properties:{}} }, description);

it('distinguishes a provider from its boilerplate, and leaves ambiguous providers searchable', async () => {
  const other = entry('other','get_camera_image','Get image');
  const target = entry('moonbeam-prod','get_image','Get a frame');
  const distractor = entry('moonbeam-prod','list_reports','List MoonBeam reports for MoonBeam');
  for (const catalog of [[other,distractor,target],[target,distractor,other]]) {
    const search = createMcpSearch(catalog,async () => [other,target]);
    expect(search('查看 MoonBeam 的图片','').ranked).toEqual([target]);
    expect(search('查 MoonBeam 中的法线','').ranked).toEqual([]);
    expect((await search.hybrid('查 MoonBeam 中的法线','')).ranked).toEqual([target]);
    expect(search('查看 MoonBeam 的图片','other').ranked).toEqual([other]);
  }
  const catalog = [target,distractor,other];
  expect(createMcpSearch(catalog)('查询 MoonBeam 的光场','',5,['get image MoonBeam']).ranked).toEqual([target]);
  const second = entry('moonbeam-west','get_image','Get image');
  const find = createMcpSearch([other,target,second]);
  expect(find('MoonBeam 的图片','').ranked).toEqual(expect.arrayContaining([target,second]));
  expect(find('MoonBeam-West 的图片','').ranked).toEqual([second]);
  expect(find('images of other objects','').ranked).toContain(second);
});

it('does not displace a complete operation with a less precise paraphrase', () => {
  const exact = entry('tundra','read_soil_profile','Read soil profile');
  const generic = entry('tundra','get_profile','Get profile by location');
  const search = createMcpSearch([generic,exact]);
  expect(search('read soil profile of station Boron','',5,['get profile']).ranked[0]).toBe(exact);
  const guarded = entry('tundra','act_on_reports','Apply action to reports',false,true);
  const result = createMcpSearch([guarded])('查看可用选项','tundra',5,['list reports']);
  expect(result.restricted).toBe(true);
  expect(result.ranked).toEqual([]);
});

it('distinguishes read-only prose from a write action, without trusting misleading hints', () => {
  const a = entry('spectra','polarization','Polarization results if the filter is set.');
  const b = entry('spectra','luminance','Luminance results (see `update` for input format).');
  const bad = [
    entry('spectra','delete_luminance','Luminance results'),
    entry('spectra','q1','Luminance results. Writes an audit record.'),
    entry('spectra','q2','Luminance results',true,true),
    entry('spectra','q3','Luminance results',false),
    entry('spectra','q4','Update luminance results'),
  ];
  expect(scopeMcpCatalog([a,b,...bad],'只读查询光谱')).toEqual([a,b]);
});

it('applies negative actions to later browsing and exact lookups, without offering other writes', () => {
  const list = entry('atlas','list_projects','List projects');
  const close = entry('atlas','close_project','Close project',false,true);
  const create = entry('atlas','create_project','Create project',false);
  const all = [list,close,create];
  const scoped = scopeMcpCatalog(all,'查看打开的项目，不要关闭项目');
  expect(scoped).toEqual([list]);
  expect(createMcpSearch(scoped)(close.name,'').ranked).toEqual([]);
  expect(createMcpSearch(all)('open project','').ranked).not.toContain(create);
  const blocked = createMcpSearch([close])('只读查看项目','');
  expect(blocked.ranked).toEqual([]);
  expect(blocked.restricted).toBe(true);
});

it('ranks collection qualifiers and required array inputs without promoting an unrelated bulk tool', () => {
  const single = entry('vendor','read_report','Read the report');
  const many = entry('vendor','read_reports','Read the reports');
  many.parameters = {type:'object',properties:{names:{type:'array'}},required:['names']};
  const other = entry('vendor','read_invoices','Read invoices');
  other.parameters = many.parameters;
  const plain = entry('vendor','list_reports','List reports');
  const filtered = entry('vendor','list_archived_reports','List reports');
  for (const catalog of [[plain,filtered],[filtered,plain]]) {
    expect(createMcpSearch(catalog)('list reports for my team','').ranked[0]).toBe(plain);
    expect(createMcpSearch(catalog)('list archived reports for my team','').ranked[0]).toBe(filtered);
  }
  const extra = entry('vendor','list_reports_with_prices','List reports and prices');
  const search = createMcpSearch([single,many,other,plain,extra]);
  expect(search('读取三份报告','').ranked[0]).toBe(many);
  expect(search('读取单份报告','').ranked[0]).toBe(single);
  expect(search('列出报告与价格','').ranked[0]).toBe(extra);
});
