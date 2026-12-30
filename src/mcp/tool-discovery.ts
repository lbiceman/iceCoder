import type { ToolCall, ToolDefinition } from '../llm/types.js';
import { estimateToolsTokens } from '../llm/token-estimator.js';
import { ToolExecutor } from '../tools/tool-executor.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import type { ToolOutputCallback, ToolResult } from '../tools/types.js';
import { createCapabilityIndex } from '../discovery/capability-index.js';
import { parseQuery } from '../discovery/query-intent.js';
import { writeActions } from '../discovery/terms.js';
import { allowedMcpChoices, catalogFields, isToolAvailable, namespaceOf, narrowOperationChoices } from './tool-catalog.js';
import { createMcpSearch, type McpSearchResult } from './tool-search.js';
export { createMcpSearch } from './tool-search.js';

export const MCP_DIRECT_LIMIT = 20;
export const MCP_SEARCH_NAME = 'search_mcp_tools';
const MAX_SCHEMA_TOKENS = 4096;
const PAGE_SIZE = 5;
const SEARCH_PAGE_TOKENS = 512;
const ACTIVE_LIMIT = 10;

function schemaBudget(contextTokens?: number) {
  return Math.max(512, Math.min(MAX_SCHEMA_TOKENS, Math.floor((contextTokens || 81920) / 20)));
}

export function shouldDeferMcp(tools: readonly (string | ToolDefinition)[], contextTokens?: number) {
  const nameOf = (t: string | ToolDefinition) => typeof t === 'string' ? t : t.name;
  if (tools.some(t => nameOf(t) === MCP_SEARCH_NAME)) return false;
  const mcp = tools.filter(t => nameOf(t).startsWith('mcp_'));
  return mcp.length > MCP_DIRECT_LIMIT ||
    estimateToolsTokens(mcp.filter((t): t is ToolDefinition => typeof t !== 'string')) > schemaBudget(contextTokens);
}

const searchTool: ToolDefinition = {
  name: MCP_SEARCH_NAME,
  description: 'Find MCP tools by purpose or exact name. availableNextRound lists active matches, best first. Call the best suitable tool once. Use nextOffset for more or browse a server without a query.',
  parameters: {
    type: 'object', properties: {
      query: { type: 'string', description: 'Action and resource with original exclusions, or exact tool name. Save search values for the actual tool.' },
      alternatives: { type: 'array', maxItems: 3, items: {type:'string', maxLength:160},
        description: 'For non-English queries include the English object + precise attribute or action. Add an alternate short field label if ambiguous. Omit IDs and values.' },
      server: { type: 'string', description: 'Exact server name, without mcp_ prefix.' },
      offset: { type: 'integer', minimum: 0, description: 'Use nextOffset from a previous search.' },
    },
  },
};

const failure = (error: string): ToolResult => ({success: false, output: '', error});

/** Narrow the run's catalog before exact-name lookup, server browsing or
 * model-generated synonyms. An inferred question alone is not a global ban. */
export function scopeMcpCatalog(tools: ToolDefinition[], request: string, goal?: string) {
  const catalog = tools.filter(t => t.name.startsWith('mcp_'));
  if (!catalog.length) return tools;
  const constraints = [request, ...(goal && goal !== request ? [goal] : [])]
    .map(text => parseQuery(text.slice(0, 4096)))
    .filter(q => q.readOnly || writeActions.some(group => q.blocked.has(group)));
  if (!constraints.length) return tools;
  const index = createCapabilityIndex(catalog, catalogFields);
  const filters = constraints.map(q => index.retentionFilter(q));
  return tools.flatMap(t => {
    if (!t.name.startsWith('mcp_')) return [t];
    if (!filters.every(keep => keep(t))) return [];
    const scoped = narrowOperationChoices(t, constraints);
    return scoped ? [scoped] : [];
  });
}

/** One executor per run. Only role- and session-filtered tools enter this snapshot. */
export class McpDiscoveryExecutor extends ToolExecutor {
  private active: ToolDefinition[] = [];
  private published: ToolDefinition[] = [];
  private readonly local: ToolDefinition[];
  private readonly catalog: ToolDefinition[];
  private readonly search;
  private readonly pages = new Map<string,McpSearchResult>();
  private readonly budget: number;
  private readonly remainingContext: number;
  private readonly costs = new Map<ToolDefinition, number>();

  constructor(private inner: ToolExecutor, offered: ToolDefinition[], private publish: (tools: ToolDefinition[]) => void,
    contextTokens?: number) {
    super(new ToolRegistry());
    this.catalog = offered.filter(t => t.name.startsWith('mcp_'));
    this.local = [...offered.filter(t => !t.name.startsWith('mcp_')), searchTool];
    this.search = createMcpSearch(this.catalog);
    this.budget = schemaBudget(contextTokens);
    // Even a single schema plus the always-on tools must fit. Leave the rest
    // of the request (messages, response reserve) to the actual request guard.
    this.remainingContext = contextTokens && contextTokens > 0
      ? Math.max(0, contextTokens - estimateToolsTokens(this.local)) : Infinity;
    this.publish(this.local);
  }

  private cost(tool: ToolDefinition) {
    if (!this.costs.has(tool)) this.costs.set(tool, estimateToolsTokens([tool]));
    return this.costs.get(tool)!;
  }

  // Keep LRU eviction independent of the schema prefix sent to the provider.
  private publishActive() {
    if (this.active.length === this.published.length && this.active.every(t => this.published.includes(t))) return;
    const retained = this.published.filter(t => this.active.includes(t));
    this.published = [...retained, ...this.active.filter(t => !retained.includes(t))];
    this.publish([...this.local, ...this.published]);
  }

  private dropUnavailable() {
    const kept = this.active.filter(isToolAvailable);
    if (kept.length === this.active.length) return;
    this.active = kept;
    this.publishActive();
  }

  override async executeTool(call: ToolCall, onOutput?: ToolOutputCallback, signal?: AbortSignal): Promise<ToolResult> {
    if (call.name !== MCP_SEARCH_NAME) {
      if (!call.name.startsWith('mcp_')) return this.inner.executeTool(call, onOutput, signal);
      this.dropUnavailable();
      const active = this.active.find(t => t.name === call.name);
      if (!active) {
        return failure('MCP tool is not active. Search for its exact name before calling it.');
      }
      if (!allowedMcpChoices(active, call.arguments)) return failure('Choose an operation permitted by the current tool schema.');
      try {
        return await this.inner.executeTool(call, onOutput, signal);
      } finally {
        this.dropUnavailable();
      }
    }
    if (signal?.aborted) return failure('Search cancelled');
    const {query = '', server = '', offset = 0, alternatives = []} = call.arguments;
    if (typeof query !== 'string' || typeof server !== 'string' || (!query.trim() && !server.trim())) {
      return failure('Provide a non-empty MCP search query or server.');
    }
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > this.catalog.length) {
      return failure('Invalid search offset');
    }
    if (!Array.isArray(alternatives) || alternatives.length > 3 ||
        alternatives.some(a => typeof a !== 'string' || a.length > 160 || !a.trim()) ||
        (alternatives.length && !query.trim())) return failure('Invalid MCP search alternatives');
    // A model may warm up between pages. Pin the order within a run but
    // recheck live availability immediately before publishing each entry.
    const key = JSON.stringify([query.trim(),server.trim(),alternatives]);
    const result = (offset ? this.pages.get(key) : undefined) ??
      await this.search.hybrid(query.trim(),server.trim(),this.catalog.length,alternatives,signal);
    if (signal?.aborted) return failure('Search cancelled');
    const {ranked,keep,matchedQuery} = result;
    const matches: ToolDefinition[] = [];
    const tooLarge: {name: string; schemaTokens: number}[] = [];
    // Leave room for independent lookups. Page large schemas instead of
    // injecting every weak match into each subsequent model request.
    const pageBudget = Math.min(this.budget, this.remainingContext, query.trim() ? SEARCH_PAGE_TOKENS : Infinity);
    let used = 0, skipped = 0;
    for (const item of ranked.slice(offset)) {
      if (matches.length + tooLarge.length >= PAGE_SIZE) break;
      if (!isToolAvailable(item)) { skipped++; continue; }
      // An oversized tool can still be reached on its own. Never skip or split a schema.
      const cost = this.cost(item);
      if (cost >= this.remainingContext) {
        tooLarge.push({name:item.name, schemaTokens:cost});
        continue;
      }
      if (matches.length && used + cost > pageBudget) break;
      used += cost;
      matches.push(item);
    }
    const previous = this.active;
    this.active = previous.filter(t => isToolAvailable(t) && !matches.includes(t) && keep(t));
    used += this.active.reduce((n, t) => n + this.cost(t), 0);
    this.active.push(...matches);
    while (this.active.length > 1 && (this.active.length > ACTIVE_LIMIT || used > Math.min(this.budget,this.remainingContext))) {
      used -= this.cost(this.active.shift()!);
    }
    const evicted = previous.filter(t => !this.active.includes(t)).map(t => t.name);
    this.publishActive();
    const end = offset + skipped + matches.length + tooLarge.length;
    // Independent tool searches can interleave. Bound unfinished cursors per run.
    this.pages.delete(key);
    if (ranked.length > end) {
      this.pages.set(key,result);
      if (this.pages.size > 4) this.pages.delete(this.pages.keys().next().value!);
    }
    return {success: true, effect: 'observe', output: JSON.stringify({
      // Activated schemas carry the full descriptions in the next request.
      availableNextRound: matches.map(t => previous.includes(t) ? {name:t.name} : {
        name: t.name, description:t.description?.replace(/^\[MCP:[^\]]+\]\s*/i,'').slice(0,112),
      }),
      catalogSize: this.catalog.length,
      ...(tooLarge.length ? {tooLarge, budgetHint:'These schemas cannot fit this model context. Choose a smaller tool or a larger context.'} : {}),
      ...(matchedQuery ? {matchedQuery} : {}),
      ...(result.refine && !alternatives.length && !offset && {
        refinement: 'Check the object and requested field. If missing, keep query and add both in English to alternatives.',
      }),
      ...(result.restricted ? {
        restriction: 'A related tool is marked potentially destructive and was excluded. Do not bypass this restriction or substitute an unrelated tool.',
      } : {}),
      nextOffset: ranked.length > end ? end : null,
      ...(evicted.length ? {evicted} : {}),
      ...(matches.length || tooLarge.length ? {} : {
        servers: [...new Set(this.catalog.filter(isToolAvailable).map(namespaceOf))].slice(0, 32),
        ...(!result.restricted && (!result.refine || alternatives.length || offset) && {hint: 'Try another keyword or browse one server by name. Do not guess a tool name.'}),
      }),
    })};
  }
}
