import type { ToolCall, ToolDefinition } from '../llm/types.js';
import { leadingAction, parseQuery } from '../discovery/query-intent.js';
import { catalogFields } from './tool-catalog.js';
import { invalidMcpArguments } from '../tools/tool-arguments-normalizer.js';

const independent = /分别|逐个|并行|各自|对比|比较|每个|逐一|分开|两次|多次|多组|\b(?:each|both|separately|compare|parallel|individually|twice)\b/i;

/** Planning hint only. This must never grant permission or bypass the executor. */
export function isLookup(tool: ToolDefinition | undefined): boolean {
  if (!tool?.name.startsWith('mcp_')) return false;
  const fields = catalogFields(tool);
  if (fields.destructive || fields.mayWrite) return false;
  const action = leadingAction(fields.operation ?? '', fields.description ?? '')?.[0];
  return action === 'search' || action === 'list' || action === 'get' || action === 'read';
}

function comparable(text: string) {
  return text.trim().normalize('NFKC').toLowerCase().replace(/(\p{Script=Han})\s+(?=\p{Script=Han})/gu, '$1');
}

/** Stage overlapping free-text lookups in a single batch. Keep the most
 * specific user-supplied term first. Never merge filters, IDs or pages.
 * The model gets a real result for the first query and an explicit non-run
 * notice for alternatives, which can still be requested in a later round. */
export function stagedLookupIds(calls: ToolCall[], tools: ToolDefinition[], goal: string) {
  const deferred = new Set<string>();
  if (calls.length < 2 || calls.length > 32 || !calls[0].name.startsWith('mcp_') ||
      calls.some(c => c.name !== calls[0].name) || new Set(calls.map(c=>c.id)).size !== calls.length ||
      independent.test(goal) || !parseQuery(goal).inspecting) return deferred;
  const tool = tools.find(t=>t.name === calls[0].name);
  if (!tool || !isLookup(tool)) return deferred;
  const usable = calls.filter(({arguments: args}) => typeof args?.raw !== 'string' ||
    Object.keys(args).length !== 1 || !invalidMcpArguments(args, tool.parameters ?? {}));
  if (!usable.length) return deferred;
  const key = Object.keys(usable[0].arguments ?? {})[0];
  if (!/^(?:query|q|search|searchText|keyword|keywords|term)$/i.test(key) ||
      tool.parameters?.properties?.[key]?.type !== 'string' ||
      (tool.parameters.required !== undefined && (!Array.isArray(tool.parameters.required) ||
        tool.parameters.required.some((name:unknown)=>name !== key)))) return deferred;
  const terms: string[] = [];
  for (const call of usable) {
    const term = call.arguments?.[key];
    if (typeof term !== 'string' || Object.keys(call.arguments).length !== 1 ||
        term.length > 256 || term.trim().length < 2 || !/^[\p{L}\p{N} ]+$/u.test(term)) return deferred;
    terms.push(comparable(term));
  }
  const full = terms.reduce((a,b) => b.length > a.length ? b : a);
  const original = goal.normalize('NFKC').toLowerCase();
  if (!comparable(original).includes(full) || !terms.every(term=>full.includes(term))) return deferred;
  const exact = usable.find((call,i) => terms[i] === full &&
    original.includes(call.arguments[key].trim().normalize('NFKC').toLowerCase()));
  const first = exact ?? usable[terms.indexOf(full)];
  for (const call of calls) if (call !== first) deferred.add(call.id);
  return deferred;
}

/** Only a terminal, non-empty, untruncated page can support a last-turn
 * synthesis. The model must still decide whether the records answer the goal. */
export function terminalPage(text: string) {
  if (!text || text.length > 65536 || !text.trimStart().startsWith('{')) return false;
  try {
    const page = JSON.parse(text);
    if (page.error || page.isError || page.truncated || page.partial || page.success === false ||
        page.hasMore || page.has_more || page.next || page.nextCursor || page.next_cursor ||
        page.nextPage || page.next_page || page.nextPageToken || page.next_page_token) return false;
    if (page.hasMore !== false && page.has_more !== false) return false;
    return Object.values(page).some(value => Array.isArray(value) && value.length > 0);
  } catch { return false; }
}
