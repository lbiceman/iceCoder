import type { ToolCall, ToolDefinition } from '../llm/types.js';
import { ToolExecutor } from '../tools/tool-executor.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import type { ToolOutputCallback, ToolResult } from '../tools/types.js';
import { rankCapabilities } from '../core/discovery-ranking.js';

export const MCP_DIRECT_LIMIT = 20;
export const MCP_SEARCH_NAME = 'search_mcp_tools';

const searchTool: ToolDefinition = {
  name: MCP_SEARCH_NAME,
  description: 'Find MCP integrations by server, tool name, or purpose. Up to five matches become callable with their full schemas in the next round. Search again to switch tools.',
  parameters: {
    type: 'object', properties: {
      query: { type:'string', description:'Chinese or English purpose, keyword or exact tool name' },
      offset: { type:'integer',minimum:0,description:'Use nextOffset from a previous search to load more results' },
    },
    required: ['query'],
  },
};

/** The catalog is built after role and session filtering. Never look up a wider registry. */
export class McpDiscoveryExecutor extends ToolExecutor {
  private readonly active: ToolDefinition[] = [];
  private readonly local: ToolDefinition[];
  private readonly catalog: ToolDefinition[];

  constructor(private inner: ToolExecutor, offered: ToolDefinition[], private publish: (tools: ToolDefinition[]) => void) {
    super(new ToolRegistry());
    this.catalog = offered.filter(t => t.name.startsWith('mcp_'));
    this.local = [...offered.filter(t => !t.name.startsWith('mcp_')), searchTool];
    this.publish(this.local);
  }

  override async executeTool(call: ToolCall, onOutput?: ToolOutputCallback, signal?: AbortSignal): Promise<ToolResult> {
    if (call.name !== MCP_SEARCH_NAME) return this.inner.executeTool(call, onOutput, signal);
    if (signal?.aborted) return { success: false, output: '', error: 'Search cancelled' };
    const query = typeof call.arguments.query === 'string' ? call.arguments.query.trim() : '';
    if (!query) return { success: false, output: '', error: 'Provide a non-empty MCP search query' };
    const exact = this.catalog.find(t => t.name === query);
    const offset=call.arguments.offset??0;
    if (!Number.isSafeInteger(offset)||offset<0||offset>this.catalog.length) {
      return {success:false,output:'',error:'Invalid search offset'};
    }
    const ranked = exact ? [exact] : rankCapabilities(this.catalog, query, t => [t.name, t.description ?? ''], offset+6);
    const matches=ranked.slice(offset,offset+5);
    for (const t of matches) {
      const index = this.active.indexOf(t);
      if (index >= 0) this.active.splice(index, 1);
      this.active.push(t);
    }
    this.active.splice(0, Math.max(0, this.active.length - 10));
    this.publish([...this.local, ...this.active]);
    return { success: true, effect: 'observe', output: JSON.stringify({
      availableNextRound: matches.map(t => ({ name: t.name, description: t.description?.slice(0, 240) })),
      catalogSize: this.catalog.length,
      nextOffset:ranked.length>offset+5?offset+5:null,
      ...(matches.length?{}:{hint:'Try a shorter purpose, an English keyword or the server name.'}),
    }) };
  }
}
