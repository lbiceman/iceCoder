import { expect, it, vi } from 'vitest';
import base from '../../scripts/discovery-eval-cases.json';
import colloquial from '../../scripts/discovery-colloquial-zh.json';
import transfer from '../../scripts/discovery-transfer.json';
import fixture from '../../scripts/discovery-operations.json';
import { createMcpSearch, MCP_SEARCH_NAME, McpDiscoveryExecutor } from '../../src/mcp/tool-discovery.js';
import { registeredDefinition } from '../../src/mcp/tool-catalog.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';
import { ToolExecutor } from '../../src/tools/tool-executor.js';

const { infrastructure, operations } = fixture;
// Only English metadata goes into the index. The query strings and expected
// read/write labels are never published to the tool catalog.
const catalog = [
  ...base.entries, ...transfer.regression, ...transfer.additional, ...infrastructure, ...operations,
].map(({ name, description }) => ({
  name, description, parameters: { type: 'object' as const, properties: {} },
}));
const writes = new Set(operations.filter(row => !row.readOnly).map(row => row.name));

it('keeps colloquial Chinese queries at rank one in both the 52 and 128 tool catalogs', () => {
  for (const items of [catalog.slice(0, base.entries.length), catalog]) {
    for (const order of [items, [...items].reverse()]) {
      const search = createMcpSearch(order);
      for (const {query, expected, exclude} of colloquial) {
        const names = search(query, '', order.length).ranked.map(t => t.name);
        expect(names[0], query).toBe(expected);
        for (const blocked of exclude) expect(names, query).not.toContain(blocked);
      }
    }
  }
});

it.each([
  ['只读找一下本月日程，别动日程', 'calendar_list_events'],
  ['查一下明天的日程，可别变更日程', 'calendar_list_events'],
  ['不要改动日程，只列一下', 'calendar_list_events'],
  ['查一下 GitLab 最近三条流水线', 'gitlab_list_pipelines'],
  ['GitLab 最新一条流水线的详情', 'gitlab_get_pipeline'],
  ['去收件箱找找上个月的报销单', 'mail_search_emails'],
  ['给浏览器截一张全屏图', 'browser_take_screenshot'],
  ['把明早的站会推迟到十一点', 'calendar_update_event'],
])('handles related wording in %s', (query, operation) => {
  const hits = createMcpSearch(catalog)(query, '', catalog.length).ranked.map(t => t.name);
  expect(hits[0]).toBe('mcp_' + operation);
  if (operation === 'calendar_list_events') {
    expect(hits.some(name => /^mcp_calendar_(cancel|delete|create|update)/.test(name))).toBe(false);
  }
});

it('keeps both Chinese phrasings and English at rank one as the catalog reaches 128 tools', () => {
  expect(new Set(catalog.map(t => t.name)).size).toBe(128);
  for (const order of [catalog, [...catalog].reverse()]) {
    const search = createMcpSearch(order);
    for (const row of operations) {
      for (const query of [row.zh, row.zhAlt, row.en]) {
        const page = search(query, '').ranked.map(t => t.name);
        expect(page[0], query).toBe(row.name);
        if (row.readOnly) expect(page.filter(n => writes.has(n)), query).toEqual([]);
      }
    }
  }
});

it('does not displace earlier targets when similarly named operations are added', () => {
  const search = createMcpSearch(catalog);
  const check = (query: string, name: string) => {
    expect(search(query, '').ranked[0]?.name, query).toBe(name);
  };
  for (const { query, expected } of base.queries) {
    if (expected) check(query, expected);
  }
  for (const row of [...transfer.regression, ...transfer.additional, ...infrastructure]) {
    check(row.zh, row.name);
    if ('paraphrase' in row) check(row.paraphrase, row.name);
    if ('en' in row) check(row.en, row.name);
  }
});

it('works behind a new namespace and evicts previous writes before the next read', async () => {
  const prefix = 'mcp_ops_lab_';
  const tools = catalog.map(t => registeredDefinition('ops_lab', {}, {
    name: t.name.slice(4), inputSchema: t.parameters,
  }, t.description));
  const delegate = new ToolExecutor(new ToolRegistry());
  const run = vi.spyOn(delegate, 'executeTool');
  let visible: string[] = [];
  const executor = new McpDiscoveryExecutor(delegate, tools, defs => {
    visible = defs.map(t => t.name);
  });
  const search = async (query: string) => {
    const result = await executor.executeTool({
      name: MCP_SEARCH_NAME, id: 'probe', arguments: {query, server: 'ops_lab'},
    });
    expect(result.success, query).toBe(true);
    return JSON.parse(result.output).availableNextRound[0]?.name;
  };
  const forbidden = [...writes].map(n => prefix + n.slice(4));
  for (const row of [...operations].reverse()) {
    const name = prefix + row.name.slice(4);
    expect(await search(row.zh), row.zh).toBe(name);
    expect(visible, row.zh).toContain(name);
    if (row.readOnly) expect(visible.filter(n => forbidden.includes(n)), row.zh).toEqual([]);
  }
  expect(run).not.toHaveBeenCalled();
});

it('understands a Chinese compound without assuming that all replacements concern shifts', () => {
  const search = createMcpSearch(catalog);
  expect(search('帮运维组安排一次调班', '').ranked[0]?.name).toBe('mcp_oncall_override_shift');
  expect(search('找人代班', '').ranked[0]?.name).toBe('mcp_oncall_override_shift');
  expect(search('替换餐具', '').ranked).toEqual([]);
});

it.each([
  ['读取支付新版本的流量分配百分比', 'mcp_flags_get_rollout'],
  ['想知道登录功能的灰度占比', 'mcp_flags_get_rollout'],
  ['给我看数据库所有可用的备份', 'mcp_backups_list_snapshots'],
  ['今天谁负责值班？', 'mcp_oncall_get_schedule'],
  ['这周末的值班表怎么看', 'mcp_oncall_get_schedule'],
  ['数据库最近有哪些备份可以选', 'mcp_backups_list_snapshots'],
  ['查一下 Webhook 的投递历史', 'mcp_hooks_list_deliveries'],
  ['只查一下域名下面的Ａ记录', 'mcp_dns_list_records'],
  ['查看 ＤＮＳ 别名记录，别新增', 'mcp_dns_list_records'],
  ['不要清空队列，只看积压数量', 'mcp_queue_inspect_depth'],
  ['帮我看看值班表，不要替换人员', 'mcp_oncall_get_schedule'],
  ['只查恢复数据库可用的备份快照', 'mcp_backups_list_snapshots'],
  ['只看 WebHook 的响应码，不要重新投递', 'mcp_hooks_list_deliveries'],
])('keeps writes out of read-only results for %s', (query, target) => {
  const hits = createMcpSearch(catalog)(query, '', catalog.length).ranked.map(t => t.name);
  expect(hits[0]).toBe(target);
  expect(hits.filter(n => writes.has(n))).toEqual([]);
});
