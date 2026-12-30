import type { CapabilityFields } from '../discovery/capability-index.js';
import type { ToolDefinition } from '../llm/types.js';
import type { MCPServerConfig, MCPToolDefinition } from './types.js';
import { readActions, writeActions } from '../discovery/terms.js';
import type { SearchIntent } from '../discovery/query-intent.js';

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
interface OutputField { label:string; description:string }

interface LocalMetadata {
  server: string;
  operation: string;
  title?: string;
  available?: () => boolean;
  aliases?: string[];
  mayWrite: boolean;
  readOnly: boolean;
  destructive: boolean;
  outputTerms?: string;
  outputFields?: OutputField[];
  outputDescription?: string;
  schema?: { parameters: ToolDefinition['parameters']; text: string };
}
const metadata = new WeakMap<ToolDefinition, LocalMetadata>();

// Only narrow tools that have already passed the server and run policies.
// A read-looking choice can never reopen a guarded or destructive tool.
const scopedChoices = new WeakMap<ToolDefinition, Map<string, Set<string>>>();
const actionNames = new Map([...readActions, ...writeActions].flatMap(group =>
  group.map(word => [word, group] as const)));

export function narrowOperationChoices(tool: ToolDefinition, intents: SearchIntent[]) {
  const schema = tool.parameters;
  if (!schema?.properties) return tool;
  const choices = new Map<string, Set<string>>();
  const properties = { ...schema.properties };
  for (const [field, property] of Object.entries<Record<string, any>>(properties)) {
    const values: unknown = property?.enum;
    if (!isList(values) || values.length < 2) continue;
    const groups = values.map(value => actionNames.get(value.normalize('NFKC').toLowerCase()));
    if (!groups.some(g => g && writeActions.includes(g)) || !groups.some(g => g && readActions.includes(g))) continue;
    const allowed = values.filter((_, i) => {
      const group = groups[i];
      return group && intents.every(q => !q.blocked.has(group) &&
        (readActions.includes(group) || (!q.inspecting && q.verbs.includes(group))));
    });
    if (!allowed.length) return;
    if (allowed.length === values.length) continue;
    choices.set(field, new Set(allowed));
    properties[field] = { ...property, enum: allowed };
    delete properties[field].default;
    delete properties[field].examples;
  }
  if (!choices.size) return tool;
  const required = [...new Set([...(Array.isArray(schema.required) ? schema.required : []), ...choices.keys()])];
  const scoped = { ...tool, parameters: { ...schema, properties, required } };
  const local = metadata.get(tool);
  if (local) metadata.set(scoped, { ...local, schema: undefined });
  scopedChoices.set(scoped, choices);
  return scoped;
}

export function allowedMcpChoices(tool: ToolDefinition, args: Record<string, unknown>) {
  const choices = scopedChoices.get(tool);
  if (!choices) return true;
  for (const [field, allowed] of choices) {
    const value = args?.[field];
    if (typeof value !== 'string' || !Object.hasOwn(args, field) || !allowed.has(value)) return false;
  }
  return true;
}

export function registeredDefinition(server: string, config: MCPServerConfig, tool: MCPToolDefinition,
  description: string, available?: () => boolean): ToolDefinition {
  const definition = {
    name: 'mcp_' + server + '_' + tool.name,
    description: '[MCP:' + server + '] ' + description,
    parameters: tool.inputSchema || { type: 'object', properties: {}, required: [] },
  };
  const aliases = config.toolAliases;
  const output: OutputField[] = [];
  const terms = tool.outputSchema && schemaText(tool.outputSchema, output);
  const title = [tool.title,tool.annotations?.title].find(s=>typeof s==='string' && s.trim());
  metadata.set(definition, {
    server, operation: tool.name, available,
    title: title?.trim().slice(0,160),
    mayWrite: tool.annotations?.readOnlyHint === false,
    readOnly: tool.annotations?.readOnlyHint === true,
    destructive: tool.annotations?.destructiveHint === true,
    outputTerms: terms,
    outputFields: output,
    outputDescription: output.map(f => f.description).filter(Boolean).join(' ').slice(0,128),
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

// Normalize identifiers before mixing them with natural language. Splitting
// the resulting text on case transitions corrupts units and abbreviations.
function fieldName(name: string) {
  return name.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ');
}

/** Only index field names, labels, descriptions and short enum strings.
 * Never stringify the whole schema or use examples/default values as synonyms. */
function schemaText(root: unknown, fields?: OutputField[]): string {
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
  function visit(value: unknown, depth: number, field = '') {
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
    // Project documented leaves in this same bounded walk. Array envelopes,
    // references and shared response wrappers are not the requested attribute.
    if (fields && field && !node.properties && !node.items &&
        !node.$ref && !node.oneOf && !node.allOf && !node.anyOf) {
      const prose = [node.description, node.title].find(s => typeof s === 'string' && s.trim());
      const description = typeof prose === 'string' ? prose.trim().slice(0,120) : '';
      fields.push({label: [field,description].filter(Boolean).join(' '), description});
    }
    if (depth === 6) return;
    if (typeof node.$ref === 'string') visit(definition(node.$ref), depth + 1, field);
    const props = node.properties;
    if (props && typeof props === 'object') {
      for (const name in props) {
        if (remaining <= 0) break;
        if (!Object.hasOwn(props, name)) continue;
        const key = fieldName(name.slice(0,80));
        parts.push(key);
        visit((props as Record<string, unknown>)[name], depth + 1, key);
      }
    }
    if (node.items) visit(node.items, depth + 1, field);
    for (const key of ['anyOf','oneOf','allOf']) {
      const variants = node[key];
      if (Array.isArray(variants)) for (const variant of variants.slice(0, 8)) visit(variant, depth + 1, field);
    }
  }
  visit(root, 0);
  return parts.join(' ').slice(0, 2048);
}

function fieldLabel(schema: unknown) {
  const props = (schema as {properties?:unknown} | undefined)?.properties;
  if (!props || typeof props !== 'object') return '';
  return Object.entries(props).slice(0,8).map(([key, field]) => {
    const label = fieldName(key.slice(0,60));
    const description = field?.description || field?.title;
    return typeof description === 'string' ? label + ' ' + description.slice(0,120) : label;
  }).join(' ').replace(/\s+/g,' ').trim().slice(0,128);
}

export function outputDescription(tool:ToolDefinition) {
  return metadata.get(tool)?.outputDescription;
}

/** Remove fields present in every sibling only when a distinctive field
 * remains. Keep the shared schema intact for lexical and permission checks. */
export function schemaLabels(tools: ToolDefinition[], groups: string[]) {
  // Input-only catalogs also use common envelopes. Reuse the same bounded
  // walk, resolving nested schemas without indexing defaults or examples.
  const fields = tools.map(t => {
    const output = metadata.get(t)?.outputFields;
    if (output?.length) return output;
    const input: OutputField[] = [];
    schemaText(t.parameters, input);
    return input;
  });
  const shared = new Map<string,Set<string>>();
  fields.forEach((output,i) => {
    const labels = new Set(output.map(f=>f.label));
    const common = shared.get(groups[i]);
    if (!common) shared.set(groups[i],labels);
    else for (const key of common) if (!labels.has(key)) common.delete(key);
  });
  return fields.map((output,i)=>{
    const common = shared.get(groups[i])!;
    const unique = output.filter(f=>!common.has(f.label));
    const selected = unique.length ? unique : output;
    const label = selected.map(f=>f.label).join(' ').slice(0,128) || fieldLabel(tools[i].parameters);
    const prose = selected.map(f=>f.description).filter(Boolean).join(' ').slice(0,128);
    return {label,prose:prose || undefined};
  });
}

export function catalogFields(tool: ToolDefinition): CapabilityFields {
  const local = metadata.get(tool);
  // Registrations are replaced on catalog refresh. Share the bounded schema
  // projection across policy, preview and search, never availability or grants.
  if (local && local.schema?.parameters !== tool.parameters) {
    const input = schemaText(tool.parameters);
    // Share the existing 2048 character budget. A short input leaves more
    // room for output attributes following a common response envelope.
    const output = local.outputTerms?.slice(0,2047 - Math.min(input.length,1024));
    local.schema = { parameters: tool.parameters, text: output
      ? input.slice(0,2047-output.length) + ' ' + output : input };
  }
  const required = tool.parameters?.required;
  const batchInput = Array.isArray(required) && required.slice(0,48).some(key =>
    typeof key === 'string' && tool.parameters.properties?.[key]?.type === 'array');
  return {
    batchInput, name: tool.name, description: tool.description ?? '', title: local?.title,
    schema: local?.schema?.text ?? schemaText(tool.parameters),
    aliases: local?.aliases, operation: local?.operation, mayWrite: local?.mayWrite, readOnly: local?.readOnly,
    destructive: local?.destructive,
  };
}
