import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { MCPManager } from '../../src/mcp/mcp-manager.js';
import { startMcpBackgroundInit } from '../../src/mcp/start-mcp-background.js';
import { McpDiscoveryExecutor, MCP_SEARCH_NAME } from '../../src/mcp/tool-discovery.js';
import { ToolExecutor } from '../../src/tools/tool-executor.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';

it('withdraws denied tools, does not replay calls, and restores discovery after credential rotation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ice-mcp-auth-'));
  const manager = new MCPManager({mcpConfigPath: join(dir, 'mcp.json')});
  const registry = new ToolRegistry();
  const calls: unknown[] = [];
  let token = 'first';
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const {id, method, params} = JSON.parse(body);
    const reply = (result: unknown, status = 200) => {
      res.writeHead(status, {'content-type':'application/json'});
      res.end(JSON.stringify({jsonrpc:'2.0', id, result}));
    };
    if (method === 'tools/call') calls.push([params.name, params.arguments]);
    if (req.headers.authorization !== 'Bearer ' + token) return reply({private:'expired-secret'}, 401);
    if (method === 'initialize') return reply({protocolVersion:'2025-03-26',capabilities:{tools:{}}});
    if (method === 'notifications/initialized') return res.writeHead(202).end();
    if (method === 'tools/list') return reply({tools:['q1','q2'].map(name => ({
      name, description:'Pollen density', annotations:{readOnlyHint:name === 'q1'},
      inputSchema:{type:'object',properties:{station:{type:'string'}},required:['station']},
    }))});
    if (params.name === 'q2') return reply({private:'forbidden-secret'}, 403);
    reply({content:[{type:'text',text:'ok'}]});
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a loopback port');
    vi.stubEnv('ICE_MCP_RECOVERY_TOKEN', token);
    await writeFile(manager.getConfigPath(), JSON.stringify({mcpServers:{weather_lab:{
      type:'streamablehttp', url:'http://127.0.0.1:' + address.port, bearerTokenEnv:'ICE_MCP_RECOVERY_TOKEN',
    }}}));
    await new Promise<void>(resolve => startMcpBackgroundInit(manager, registry, () => resolve()));
    const read = registry.get('mcp_weather_lab_q1')!;
    const write = registry.get('mcp_weather_lab_q2')!;
    const args = {station:'west'};
    let offered: string[] = [];
    const executor = new McpDiscoveryExecutor(new ToolExecutor(registry), registry.getDefinitions(),
      tools => { offered = tools.map(tool => tool.name); });
    const page = await executor.executeTool({id:'search', name:MCP_SEARCH_NAME, arguments:{
      query:'只读查一下花粉浓度，不要改动', server:'weather_lab', alternatives:['pollen density'],
    }});
    const hits = JSON.parse(page.output).availableNextRound;
    expect(hits.map((x: {name:string}) => x.name)).toEqual([read.definition.name]);
    expect((await executor.executeTool({id:'blocked', name:write.definition.name, arguments:args})).success).toBe(false);
    expect((await executor.executeTool({id:'read', name:hits[0].name, arguments:args})).success).toBe(true);
    expect(calls).toEqual([['q1',args]]);

    const forbidden = await write.handler(args);
    expect(forbidden.error).toContain('HTTP 403');
    expect(forbidden.error).not.toContain('forbidden-secret');
    expect(registry.getDefinitions().map(t => t.name)).toEqual([read.definition.name]);
    expect((await write.handler(args)).success).toBe(false);
    token = 'second';
    const expired = await executor.executeTool({id:'expired', name:read.definition.name, arguments:args});
    expect(expired.error).toContain('HTTP 401');
    expect(expired.error).not.toContain('expired-secret');
    expect(registry.getDefinitions()).toEqual([]);
    expect(offered).toEqual([MCP_SEARCH_NAME]);
    expect(manager.getRegisteredTools()).toEqual([]);
    expect((await read.handler(args)).success).toBe(false);
    expect(manager.readyServers).toBe(0);
    expect(calls).toEqual([['q1',args], ['q2',args], ['q1',args]]);

    vi.stubEnv('ICE_MCP_RECOVERY_TOKEN', token);
    await manager.restartServer('weather_lab');
    expect(registry.getDefinitions()).toHaveLength(2);
    const stale = await executor.executeTool({id:'stale', name:MCP_SEARCH_NAME, arguments:{query:read.definition.name}});
    expect(JSON.parse(stale.output).availableNextRound).toEqual([]);
    expect((await write.handler(args)).success).toBe(false);
    expect(calls).toHaveLength(3);
    expect((await registry.get(read.definition.name)!.handler(args)).success).toBe(true);
    expect(calls).toHaveLength(4);
  } finally {
    await manager.shutdown();
    vi.unstubAllEnvs();
    server.close();
    await rm(dir,{recursive:true,force:true});
  }
});
