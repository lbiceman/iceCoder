import { it, expect } from 'vitest';
import { rankCapabilities } from '../../src/core/discovery-ranking.js';
import { McpDiscoveryExecutor, MCP_SEARCH_NAME } from '../../src/mcp/tool-discovery.js';
import { ToolExecutor } from '../../src/tools/tool-executor.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';
import fixture from '../../scripts/discovery-eval-cases.json';
it('paginates a broad query and evicts the oldest schemas',async()=>{
  const catalog=Array.from({length:24},(_,i)=>({name:'mcp_demo_ticket_'+i,description:'ticket',parameters:{type:'object',properties:{}}}));
  let shown:string[]=[];
  const executor=new McpDiscoveryExecutor(new ToolExecutor(new ToolRegistry()),catalog,tools=>{shown=tools.map(t=>t.name);});
  const page=async(offset:number)=>executor.executeTool({name:MCP_SEARCH_NAME,id:'search',arguments:{query:'工单',offset}});
  expect(JSON.parse((await page(0)).output).nextOffset).toBe(5);
  await page(5);
  await page(10);
  expect(shown).toHaveLength(11);
  expect(shown).not.toContain(catalog[0].name);
  expect(shown).toContain(catalog[14].name);
  expect((await page(-1)).success).toBe(false);
});
const labels=['get_pull_request_checks','search_customer_tickets','list_calendar_events',
  'download_build_artifact','list_project_issues','create_pull_request','delete_calendar_event',
  'check_service','get_user_profile','download_customer_invoice','list_build_logs','search_repository'];
const search=(q:string)=>rankCapabilities(labels,q,s=>[s,''],5);
it.each([
  ['查看合并请求的检查结果',0],['搜索客户工单',1],['列出下周日程',2],['下载构建产物',3],
  ['查询客户支持工单',1],['查看 PR checks',0],['列出项目问题',4],['新建拉取请求',5],
  ['get_user_profile',8],['download build artifacts',3]
] as const)('finds %s', (query, i)=>expect(search(query)[0]).toBe(labels[i]));
it('does not invent matches for unrelated requests',()=>{
  expect(search('今天的食谱')).toEqual([]);
  expect(search('connection')).toEqual([]);
  expect(search('查看当地气温')).toEqual([]);
  expect(search('list restaurants')).toEqual([]);
  expect(search('create playlist')).toEqual([]);
  expect(search('搜索电影票')).toEqual([]);
  expect(search('list')).toContain('list_calendar_events');
});

it('distinguishes nearby actions independent of catalog order', () => {
  const names = ['mcp_chat_delete_message', 'mcp_chat_search_messages', 'mcp_chat_send_message',
    'mcp_github_get_pull_request_checks', 'mcp_github_get_pull_request'];
  for (const tools of [names, [...names].reverse()]) {
    const first = (query: string) => rankCapabilities(tools, query, name => [name, ''], 1)[0];
    expect(first('找一下聊天消息')).toBe('mcp_chat_search_messages');
    expect(first('发送消息')).toBe('mcp_chat_send_message');
    expect(first('get pull request')).toBe('mcp_github_get_pull_request');
  }
});

it('keeps inspection requests separate from edits and matches whole English tokens', () => {
  const entries = [
    ['edit_file', 'For multiple changes use batch_edit_file.'],
    ['review_changes', 'Read-only Git review of staged and unstaged changes.'],
    ['notebook_read', 'Read a notebook file.'],
  ] as const;
  const ranked = (query: string) => rankCapabilities(entries, query, ([name, text]) => [name, text], 5);
  expect(ranked('查看未提交的修改')[0][0]).toBe('review_changes');
  expect(ranked('book a restaurant')).toEqual([]);
  expect(ranked('修改文件')[0][0]).toBe('edit_file');
});

it('checks all 52 targets and excluded candidates in both catalog orders', () => {
  const { entries, queries } = fixture;
  expect(new Set(queries.map(q => q.expected).filter(Boolean))).toEqual(new Set(entries.map(e => e.name)));
  for (const catalog of [entries, [...entries].reverse()]) {
    for (const row of queries) {
      const page = rankCapabilities(catalog, row.query, e => [e.name, e.description], 5).map(e => e.name);
      if (row.expected === null) expect(page, row.query).toEqual([]);
      else expect(page[0], row.query).toBe(row.expected);
      for (const name of row.exclude ?? []) expect(page, row.query).not.toContain(name);
    }
  }
});

it.each([
  ['请勿删除分支，仅列出所有分支', 'github_list_branches', 'github_delete_branch'],
  ['别删文件，列一下目录里的文件', 'files_list_files', 'files_delete_file'],
  ['不要删除分支，只列出来', 'github_list_branches', 'github_delete_branch'],
  ['show me branches without deleting them', 'github_list_branches', 'github_delete_branch'],
  ['列出代码仓库而不是创建一个', 'github_list_repositories', 'github_create_repository'],
  ['只读查看所有日程', 'calendar_list_events', 'calendar_delete_event'],
  ['只列出 GitLab 流水线，别查日志', 'gitlab_list_pipelines', 'gitlab_get_pipeline_logs'],
  ['显示文档，禁止删除', 'docs_search_documents', 'docs_delete_document'],
])('respects exclusions in %s', (query, target, unwanted) => {
  const hits = rankCapabilities(fixture.entries, query, e => [e.name, e.description], 52);
  expect(hits[0]?.name).toBe('mcp_' + target);
  expect(hits.map(h => h.name)).not.toContain('mcp_' + unwanted);
});

it('does not load an excluded operation into the deferred catalog, including opaque IDs', async () => {
  const catalog = [
    ['mcp_disk_op1', 'Deletes a file from disk'],
    ['mcp_disk_op2', 'List files. To remove one, use delete_file.'],
    ['mcp_disk_delete_file', 'File operation'],
  ].map(([name, description]) => ({ name, description, parameters: { type: 'object' as const, properties: {} } }));
  let shown: string[] = [];
  const executor = new McpDiscoveryExecutor(new ToolExecutor(new ToolRegistry()), catalog,
    tools => { shown = tools.map(t => t.name); });
  const result = await executor.executeTool({
    name: MCP_SEARCH_NAME, id: 'test', arguments: { query: 'list files, do not delete' },
  });
  expect(result.success).toBe(true);
  expect(shown).toEqual([MCP_SEARCH_NAME, 'mcp_disk_op2']);
  expect(JSON.parse(result.output).nextOffset).toBeNull();
});

it('does not treat an abbreviation as a substring or 识别 as a negation', () => {
  const names = ['mcp_pricing_get_price', 'mcp_git_get_pull_request', 'mcp_win_screen_ocr'];
  const ranked = (query: string) => rankCapabilities(names, query, s => [s, ''], 5);
  expect(ranked('pr')).toEqual([names[1]]);
  expect(ranked('识别屏幕文字')[0]).toBe(names[2]);
});
