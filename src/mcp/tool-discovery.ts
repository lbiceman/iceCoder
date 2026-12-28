import type { ToolCall, ToolDefinition } from '../llm/types.js';
import { estimateToolsTokens } from '../llm/token-estimator.js';
import { ToolExecutor } from '../tools/tool-executor.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import type { ToolOutputCallback, ToolResult } from '../tools/types.js';
import { createCapabilityIndex } from '../discovery/capability-index.js';
import { parseQuery } from '../discovery/query-intent.js';
import { catalogFields, isToolAvailable, namespaceOf } from './tool-catalog.js';

export const MCP_DIRECT_LIMIT = 20;
export const MCP_SEARCH_NAME = 'search_mcp_tools';
const MAX_SCHEMA_TOKENS = 4096;
const PAGE_SIZE = 5;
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
  description: 'Find MCP tools by purpose or exact name. Use one search per intent, with alternatives for synonyms. Only availableNextRound entries are newly activated, best match first. Try the best suitable tool once. If its result answers the request, respond directly. Refine only for missing evidence. Use nextOffset for more or browse a server without a query.',
  parameters: {
    type: 'object', properties: {
      query: { type: 'string', description: 'Purpose, keywords or exact tool name. Include the action and object.' },
      alternatives: { type: 'array', maxItems: 3, items: {type:'string', maxLength:160},
        description: 'Translations or synonyms for unfamiliar tools. Tried in order on no hits or a server-name-only match. Keep original restrictions in query.' },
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
  const intent = [request, ...(goal && goal !== request ? [goal] : [])]
    .map(text => parseQuery(text.slice(0, 4096))).find(query => query.readOnly);
  if (!intent) return tools;
  const keep = createCapabilityIndex(catalog, catalogFields).retentionFilter(intent);
  return tools.filter(t => !t.name.startsWith('mcp_') || keep(t));
}

/** A read-only lookup, shared by the settings preview and the run-local executor. */
export function createMcpSearch(catalog: ToolDefinition[]) {
  // Most turns never search. Exact names and server browsing do not need schema indexing either.
  let index: ReturnType<typeof createCapabilityIndex<ToolDefinition>> | undefined;
  function search(text: string, namespace: string, limit = PAGE_SIZE, alternatives: string[] = []) {
    const scope = (tool: ToolDefinition) => isToolAvailable(tool) && (!namespace || namespaceOf(tool) === namespace);
    if (!text) return {ranked: catalog.filter(scope).slice(0, limit), keep: () => true};
    const exact = catalog.find(t => t.name === text && scope(t));
    if (exact) return {ranked: [exact], keep: () => true};
    index ??= createCapabilityIndex(catalog, catalogFields);
    const intent = parseQuery(text.trim().slice(0, 4096));
    const keep = index.retentionFilter(intent);
    const ranked = index.search(intent, limit, scope);
    if (alternatives.length && intent.positive) {
      // A weak match may be refined within that provider, never redirected to another one.
      const server = ranked.length ? namespaceOf(ranked[0]) : namespace;
      if (ranked.length && !index.matchesOnlyNamespace(ranked[0], intent, server)) return {ranked, keep};
      for (const alt of alternatives) {
        const matchedQuery = alt.trim();
        if (!matchedQuery || matchedQuery === text) continue;
        const found = index.search(matchedQuery, limit, item => scope(item) && (!server || namespaceOf(item) === server) && keep(item));
        if (found.length) return {ranked:found, keep, matchedQuery};
      }
    }
    return {ranked, keep};
  }
  return search;
}

/** One executor per run. Only role- and session-filtered tools enter this snapshot. */
export class McpDiscoveryExecutor extends ToolExecutor {
  private active: ToolDefinition[] = [];
  private readonly local: ToolDefinition[];
  private readonly catalog: ToolDefinition[];
  private readonly search;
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

  private dropUnavailable() {
    const kept = this.active.filter(isToolAvailable);
    if (kept.length === this.active.length) return;
    this.active = kept;
    this.publish([...this.local, ...kept]);
  }

  override async executeTool(call: ToolCall, onOutput?: ToolOutputCallback, signal?: AbortSignal): Promise<ToolResult> {
    if (call.name !== MCP_SEARCH_NAME) {
      if (!call.name.startsWith('mcp_')) return this.inner.executeTool(call, onOutput, signal);
      this.dropUnavailable();
      if (!this.active.some(t => t.name === call.name)) {
        return failure('MCP tool is not active. Search for its exact name before calling it.');
      }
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
    const {ranked, keep, matchedQuery} = this.search(query.trim(), server.trim(), offset + PAGE_SIZE + 1, alternatives);
    const matches: ToolDefinition[] = [];
    const tooLarge: {name: string; schemaTokens: number}[] = [];
    let used = 0;
    for (const item of ranked.slice(offset, offset + PAGE_SIZE)) {
      // An oversized tool can still be reached on its own. Never skip or split a schema.
      const cost = this.cost(item);
      if (cost >= this.remainingContext) {
        tooLarge.push({name:item.name, schemaTokens:cost});
        continue;
      }
      if (matches.length && used + cost > Math.min(this.budget,this.remainingContext)) break;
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
    this.publish([...this.local, ...this.active]);
    const end = offset + matches.length + tooLarge.length;
    return {success: true, effect: 'observe', output: JSON.stringify({
      availableNextRound: matches.map(t => ({name: t.name, description: t.description?.slice(0, 240)})),
      catalogSize: this.catalog.length,
      ...(tooLarge.length ? {tooLarge, budgetHint:'These schemas cannot fit this model context. Choose a smaller tool or a larger context.'} : {}),
      ...(matchedQuery ? {matchedQuery} : {}),
      nextOffset: ranked.length > end ? end : null,
      ...(evicted.length ? {evicted} : {}),
      ...(matches.length || tooLarge.length ? {} : {
        servers: [...new Set(this.catalog.filter(isToolAvailable).map(namespaceOf))].slice(0, 32),
        hint: 'Try another keyword or browse one server by name. Do not guess a tool name.',
      }),
    })};
  }
}
