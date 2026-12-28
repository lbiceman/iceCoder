import type { CapabilityFields } from '../discovery/capability-index.js';
import type { ToolDefinition } from '../llm/types.js';
import type { MCPServerConfig, MCPToolDefinition } from './types.js';

function isList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(s => typeof s === 'string' && s.trim() && s === s.trim());
}

export function validateToolPolicy(config: MCPServerConfig) {
  for (const key of ['enabled_tools', 'disabled_tools'] as const) {
    if (config[key] !== undefined && !isList(config[key])) throw new Error(key + ' 必须是有效的工具名称数组');
  }
  const aliases = config.toolAliases;
  if (aliases !== undefined && (!aliases || typeof aliases !== 'object' || Array.isArray(aliases)
    || Object.entries(aliases).some(([key, list]) => !key.trim() || !isList(list)))) {
    throw new Error('toolAliases 必须将工具名映射到搜索短语数组');
  }
}

/** Filter the entire snapshot, including synthesized reference tools, before publication. */
export function selectServerTools(config: MCPServerConfig, tools: MCPToolDefinition[]) {
  const enabled = config.enabled_tools && new Set(config.enabled_tools);
  const disabled = new Set(config.disabled_tools);
  return tools.filter(t => (!enabled || enabled.has(t.name)) && !disabled.has(t.name));
}

// Keep local search metadata out of provider payloads. Lifetimes follow each registry snapshot.
interface LocalMetadata {
  server: string;
  operation: string;
  available?: () => boolean;
  aliases?: string[];
  destructive: boolean;
}
const metadata = new WeakMap<ToolDefinition, LocalMetadata>();

export function registeredDefinition(server: string, config: MCPServerConfig, tool: MCPToolDefinition,
  description: string, available?: () => boolean): ToolDefinition {
  const definition = {
    name: 'mcp_' + server + '_' + tool.name,
    description: '[MCP:' + server + '] ' + description,
    parameters: tool.inputSchema || { type: 'object', properties: {}, required: [] },
  };
  const aliases = config.toolAliases;
  metadata.set(definition, {
    server, operation: tool.name, available,
    destructive: tool.annotations?.destructiveHint === true || tool.annotations?.readOnlyHint === false,
    aliases: aliases && Object.hasOwn(aliases, tool.name) ? aliases[tool.name] : undefined,
  });
  return definition;
}

/** A run may lose access to an existing tool, but never gains tools from a different snapshot. */
export function isToolAvailable(tool: ToolDefinition): boolean {
  return metadata.get(tool)?.available?.() ?? true;
}

export function namespaceOf(tool: ToolDefinition) {
  return metadata.get(tool)?.server ?? tool.name.split('_', 3)[1];
}

/** Only index field names, labels, descriptions and short enum strings.
 * Never stringify the whole schema or use examples/default values as synonyms. */
function schemaText(root: unknown): string {
  const parts: string[] = [];
  const seen = new Set<object>();
  let remaining = 48;
  // Follow only referenced, local schema definitions. Do not fetch external
  // schemas or walk unrelated $defs, credentials in examples, or recursive cycles.
  function definition(ref: string) {
    if (ref.length > 512 || !/^#\/(?:\$defs|definitions)\//.test(ref)) return;
    let node = root;
    for (const segment of ref.slice(2).split('/')) {
      const key = segment.replaceAll('~1','/').replaceAll('~0','~');
      if (!node || typeof node !== 'object' || !Object.hasOwn(node,key)) return;
      node = (node as Record<string, unknown>)[key];
    }
    return node;
  }
  function visit(value: unknown, depth: number) {
    if (--remaining < 0 || !value || typeof value !== 'object' || depth > 6 || seen.has(value)) return;
    seen.add(value);
    const node = value as Record<string, unknown>;
    for (const key of ['title','description']) {
      const s = node[key];
      if (typeof s === 'string') parts.push(s.slice(0, 120));
    }
    if (Array.isArray(node.enum)) {
      for (const s of node.enum.slice(0, 10)) if (typeof s === 'string') parts.push(s.slice(0, 48));
    }
    if (depth === 6) return;
    if (typeof node.$ref === 'string') visit(definition(node.$ref), depth + 1);
    const props = node.properties;
    if (props && typeof props === 'object') {
      for (const name in props) {
        if (remaining <= 0) break;
        if (!Object.hasOwn(props, name)) continue;
        parts.push(name.slice(0, 80));
        visit((props as Record<string, unknown>)[name], depth + 1);
      }
    }
    if (node.items) visit(node.items, depth + 1);
    for (const key of ['anyOf','oneOf','allOf']) {
      const variants = node[key];
      if (Array.isArray(variants)) for (const variant of variants.slice(0, 8)) visit(variant, depth + 1);
    }
  }
  visit(root, 0);
  return parts.join(' ').slice(0, 2048);
}

export function catalogFields(tool: ToolDefinition): CapabilityFields {
  const local = metadata.get(tool);
  return {
    name: tool.name, description: tool.description ?? '', schema: schemaText(tool.parameters),
    aliases: local?.aliases, operation: local?.operation, destructive: local?.destructive,
  };
}
