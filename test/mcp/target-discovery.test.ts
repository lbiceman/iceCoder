import { expect, it } from 'vitest';
import { registeredDefinition } from '../../src/mcp/tool-catalog.js';
import { createMcpSearch } from '../../src/mcp/tool-discovery.js';

it('distinguishes individual objects, collections and self from adjacent operations', () => {
  const tools = [
    ['get_file_contents','Get file contents'], ['invoice_read','Get invoice details'],
    ['list_contributors','List contributors'], ['list_collaborators','List collaborators'],
    ['get_profile','Get my user profile'], ['search_users','Search users'],
    ['update_user','Update a user profile'], ['get_version_by_tag','Get version by tag'],
    ['list_tags','List tags'], ['get_table_schema','Get table fields and types'],
  ].map(([name, description]) => registeredDefinition('studio', {}, {name,inputSchema:{type:'object'}}, description));
  for (const catalog of [tools,[...tools].reverse()]) {
    const search = createMcpSearch(catalog);
    for (const [query,expected] of [
      ['只读查看第7号发票的详细内容','invoice_read'], ['查看本人资料','get_profile'],
      ['列出项目里的贡献者','list_contributors'], ['项目的协作人有哪些','list_collaborators'],
      ['List version tags','list_tags'], ['Search by username','search_users'],
      ['只看这个表有哪些字段','get_table_schema'],
    ]) {
      const ranked = search(query,'').ranked.map(t => t.name);
      expect(ranked[0],query).toBe('mcp_studio_' + expected);
      expect(ranked).not.toContain('mcp_studio_update_user');
    }
  }
});

it('keeps state-changing controls out of read queries and identifies new product names', () => {
  const tools = [
    ['dismiss_alert','Dismiss an alert'], ['mark_alert_read','Mark an alert as read'],
    ['get_alert','Get an alert'], ['manage_alert_subscription','Manage subscriptions'],
    ['list_notebooks','List notebooks'], ['list_nimbuses','List Nimbuses'],
    ['get_nimbus','Get a Nimbus'], ['get_file','Get file content'], ['get_nimbus_file','Get a Nimbus file'],
    ['merge_request_changes','Merge a pending change'], ['list_merge_requests','List merge requests'],
  ].map(([name,description])=>registeredDefinition('sky',{}, {name,inputSchema:{type:'object'}},description));
  const search = createMcpSearch(tools);
  const rows = search('阅读告警详情','').ranked.map(t=>t.name);
  expect(rows).toEqual(['mcp_sky_get_alert']);
  expect(search('获取 Nimbus 的文件内容','').ranked[0]?.name).toBe('mcp_sky_get_nimbus_file');
  expect(search('获取 Nimbus 明细','').ranked[0]?.name).toBe('mcp_sky_get_nimbus');
  expect(search('list merge requests','').ranked.map(t=>t.name)).toEqual(['mcp_sky_list_merge_requests']);
});

it('distinguishes a requested resource from lookup keys across unrelated providers', () => {
  const tools = [
    ['get_file_checksum','Look up a file checksum by filename'],
    ['list_files','List available files'],
    ['get_contract_expiration','Get expiration of a contract by account'],
    ['list_contracts','List all contracts for one account'],
    ['list_accounts','List accounts'],
    ['get_warehouse_stock','Read inventory for a product in a warehouse'],
    ['list_warehouses','List warehouses'],
    ['delete_contract','Delete a contract'],
  ].map(([name,description]) => registeredDefinition('external',{}, {name, inputSchema:{type:'object'}},description));
  for (const catalog of [tools,[...tools].reverse()]) {
    const search = createMcpSearch(catalog);
    for (const [query,expected] of [
      ['查询文件的校验和','get_file_checksum'], ['只看账户对应的合同有效期','get_contract_expiration'],
      ['contract expiration by account','get_contract_expiration'], ['看看仓库商品库存','get_warehouse_stock'],
    ]) {
      const result = search(query,'').ranked.map(t => t.name);
      expect(result[0],query).toBe('mcp_external_' + expected);
      expect(result).not.toContain('mcp_external_delete_contract');
    }
  }
});
