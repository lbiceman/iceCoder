import { describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { MCPManager } from '../../src/mcp/mcp-manager.js';
import { Harness } from '../../src/harness/harness.js';
import { MCPClient } from '../../src/mcp/mcp-client.js';
import { ToolExecutor } from '../../src/tools/tool-executor.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';
import type { LLMResponse } from '../../src/llm/types.js';

describe('MCP catalog', () => {
  it('runs a local stdio server with byte frames, optional references, hot reload and concurrent restarts', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ice-stdio-'));
    const config = path.join(dir, 'mcp.json');
    const server = path.join(dir, 'server.cjs');
    const manager = new MCPManager({ mcpConfigPath: config });
    try {
      await fs.writeFile(server, [
        "require('node:fs').appendFileSync('starts.txt', 's');",
        "const lines = require('node:readline').createInterface({input:process.stdin});",
        "function send(msg) { const body = JSON.stringify({jsonrpc:'2.0', ...msg});",
        " const frame = Buffer.from('Content-Length: '+Buffer.byteLength(body)+'\\r\\n\\r\\n'+body);",
        " const split = frame.indexOf('工') + 1;",
        " process.stdout.write(frame.subarray(0,split)); process.stdout.write(frame.subarray(split)); }",
        "let changed = false;",
        "lines.on('line', line => { const {id,method,params}=JSON.parse(line); if (id==null) return;",
        "const result = data => send({id,result:data});",
        "if(method==='server/discover') return send({id,error:{code:-32601,message:'unsupported'}});",
        "if(method==='initialize') return result({protocolVersion:'2025-06-18',capabilities:{tools:{listChanged:true},resources:{},prompts:{}}});",
        "if(method==='tools/list') { const name = params.cursor ? 'next' : changed ? 'fresh' : 'old';",
        "return result({tools:[{name,description:'工具',inputSchema:{type:'object'}}],nextCursor:params.cursor ? undefined : '2'}); }",
        "if(method==='resources/list') return result({resources:[{name:'manual',uri:'local://manual'}]});",
        "if(method==='resources/read') return result({contents:[{uri:params.uri,text:'manual text'}]});",
        "if(method==='prompts/list') return result({prompts:[{name:'guide'}]});",
        "if(method==='prompts/get') return result({messages:[{role:'user',content:{type:'text',text:'guide text'}}]});",
        "if(method==='tools/call') { changed=true; result({content:[{type:'text',text:'ok'}]}); send({method:'notifications/tools/list_changed'}); }",
        "});",
      ].join('\n'));
      await fs.writeFile(config, JSON.stringify({ mcpServers: { demo: { command: process.execPath, args: [server], cwd: dir } } }));
      await manager.initialize();
      const get = (name: string) => manager.getRegisteredTools().find(t => t.definition.name === 'mcp_demo_' + name)!;
      expect(get('next').definition.description).toContain('工具');
      expect((await get('read_resource').handler({ uri: 'file:///unlisted' })).success).toBe(false);
      expect((await get('list_resources').handler({})).output).toContain('local://manual');
      expect((await get('read_resource').handler({ uri: 'local://manual' })).output).toContain('manual text');
      expect((await get('list_prompts').handler({})).output).toContain('guide');
      expect((await get('get_prompt').handler({ name: 'guide' })).output).toContain('guide text');
      const old = get('old');
      expect((await old.handler({})).success).toBe(true);
      await vi.waitFor(() => expect(get('fresh')).toBeDefined(), { timeout: 5000 });
      expect(get('old')).toBeUndefined();
      expect((await old.handler({})).success).toBe(false);
      const stale = get('fresh');
      await fs.writeFile(config, JSON.stringify({mcpServers:{demo:{command:process.execPath,args:[server],cwd:dir,
        enabled_tools:['old','next','fresh'], disabled_tools:['next','fresh']}}}));
      await manager.reload();
      expect(manager.getServerInfos()[0].tools.map(t=>t.name)).toEqual(['old']);
      expect(get('read_resource')).toBeUndefined();
      expect((await stale.handler({})).success).toBe(false);
      expect((await get('old').handler({})).success).toBe(true);
      await vi.waitFor(() => expect(manager.totalTools).toBe(0), { timeout: 5000 });
      expect(get('fresh')).toBeUndefined();
      await Promise.all(Array.from({ length: 8 }, () => manager.restartServer('demo')));
      expect(await fs.readFile(path.join(dir, 'starts.txt'), 'utf8')).toBe('sss');
    } finally {
      await manager.shutdown();
      await fs.rm(dir, { recursive: true, force: true });
    }
  }, 25000);

  it('follows opaque cursors, removes duplicates and rejects loops without losing the last valid tools', async () => {
    const client = new MCPClient('example', { command: 'node', args: [] });
    const send = vi.spyOn(client as any, 'sendRequest').mockResolvedValueOnce({
      tools: [{ name: 'one' }], nextCursor: 'token==',
    }).mockResolvedValueOnce({ tools: [{ name: 'one' }, { name: 'two' }] });
    expect((await client.listTools()).map(t => t.name)).toEqual(['one', 'two']);
    expect(send.mock.calls[1][1]).toEqual({ cursor: 'token==' });
    send.mockResolvedValue({ tools: [], nextCursor: 'loop' });
    await expect(client.listTools()).rejects.toThrow('cursor');
    expect(client.cachedTools).toHaveLength(2);
  });

  it('activates a deferred tool on the next model round without exposing a hidden tool', async () => {
    const registry = new ToolRegistry();
    const executed: string[] = [];
    for (let i = 0; i < 181; i++) {
      const name = 'mcp_docs_get_' + i;
      registry.register({
        definition: { name, description: i === 147 ? '查询快递物流' : name, parameters: { type: 'object', properties: {} } },
        handler: async () => { executed.push(name); return { success: true, output: 'found' }; },
      });
    }
    const harness = new Harness({
      context: { systemPrompt: 'system', tools: registry.getDefinitions().slice(0, 180) },
      loop: { maxRounds: 6 }, memoryDisabled: true, skipCompletionGate: true,
    }, new ToolExecutor(registry));
    const seen: string[][] = [];
    const usage = { inputTokens: 11, outputTokens: 2, totalTokens: 13, provider: 'test' };
    await harness.run('查询快递', async (_, opts): Promise<LLMResponse> => {
      seen.push(opts.tools.map(t => t.name));
      const name = ['search_mcp_tools', 'mcp_docs_get_147', 'mcp_docs_get_180'][seen.length - 1];
      return name ? { usage, finishReason: 'tool_calls', content: '', toolCalls: [
        { name, id: 't' + seen.length, arguments: name === 'search_mcp_tools' ? { query: '快递物流' } : {} },
      ] } : { usage, content: 'Found', finishReason: 'stop' };
    });
    expect(seen[0]).toEqual(['search_mcp_tools']);
    expect(seen[1]).toContain('mcp_docs_get_147');
    expect(seen.flat()).not.toContain('mcp_docs_get_180');
    expect(executed).toEqual(['mcp_docs_get_147']);
  });
});
