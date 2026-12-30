import type { ToolDefinition } from '../llm/types.js';
import { createCapabilityIndex } from '../discovery/capability-index.js';
import { parseQuery } from '../discovery/query-intent.js';
import { actions, readActions, subjects, words, writeActions } from '../discovery/terms.js';
import { catalogFields, isToolAvailable, namespaceOf, outputDescription } from './tool-catalog.js';
import { semanticMatches, type SemanticSearch } from './semantic-search.js';

interface Source {
  items: ToolDefinition[];
  weight: number;
  rewrite?: string;
}

export interface McpSearchResult {
  ranked: ToolDefinition[];
  keep: (tool: ToolDefinition) => boolean;
  matchedQuery?: string;
  restricted?: boolean;
  refine?: boolean;
}

// Weighted reciprocal rank fusion. Rewrites are correlated, so only their
// strongest vote per tool counts. Repeating a synonym cannot buy more votes.
function fuse(sources: Source[], limit: number) {
  const scores = new Map<ToolDefinition, {votes:number; best:number; rewrite?:string}>();
  for (const {items, weight, rewrite} of sources) {
    items.forEach((item, i) => {
      const row = scores.get(item) ?? {votes:0, best:0};
      const vote = weight / (4 + i);
      if (!rewrite) row.votes += vote;
      else if (vote > row.best) {
        row.best = vote;
        row.rewrite = rewrite;
      }
      scores.set(item,row);
    });
  }
  const ranked = [...scores.keys()].sort((a,b) => {
    const x = scores.get(a)!, y = scores.get(b)!;
    return (y.votes + y.best) - (x.votes + x.best) || a.name.localeCompare(b.name,'en');
  }).slice(0,limit);
  return {ranked, matchedQuery: scores.get(ranked[0])?.rewrite};
}

// Scope a named integration even if a different server has a stronger
// lexical match. Don't interpret common resource words, shared prefixes or
// mentions of multiple services as an exclusive provider choice.
const generic = new Set([...actions, ...subjects].flat());
function providerLookup(catalog: ToolDefinition[]) {
  const names = new Map<string, string>();
  for (const server of new Set(catalog.map(namespaceOf))) {
    if (!server) continue;
    const full = server.normalize('NFKC').toLowerCase();
    const prefix = full.split(/[._-]/,1)[0];
    for (const key of new Set([full, ...(prefix.length >= 4 ? [prefix] : [])])) {
      if (key.length < 3 || generic.has(key)) continue;
      names.set(key, names.has(key) ? '' : server);
    }
  }
  return (positive: string, expected?: string) => {
    let match: {server:string; word:string} | undefined;
    const mixed = /\p{Script=Han}/u.test(positive);
    for (const word of positive.match(/[a-z0-9]+(?:[._-][a-z0-9]+)*/gi) ?? []) {
      const server = names.get(word.toLowerCase());
      if (server === '' || (server && match && match.server !== server)) return;
      if (server && (server === expected || mixed || /[._-]|[a-z][A-Z]/.test(word))) match = {server,word};
    }
    return match;
  };
}

/** Scope and safety are fixed by the original request. Neither an alternate
 * phrasing nor a semantic neighbor can grant access to another operation. */
export function createMcpSearch(catalog: ToolDefinition[], semantic: SemanticSearch | undefined = semanticMatches) {
  const provider = providerLookup(catalog);
  let index: ReturnType<typeof createCapabilityIndex<ToolDefinition>> | undefined;
  function plan(text: string, namespace: string, alternatives: string[]) {
    const scope = (t:ToolDefinition) => isToolAvailable(t) && (!namespace || namespaceOf(t) === namespace);
    const fixed = (ranked:ToolDefinition[]) => ({ranked, keep: () => true, restricted:false});
    if (!text) return fixed(catalog.filter(scope));
    const exact = catalog.find(t => t.name === text && scope(t));
    if (exact) return fixed([exact]);
    // An unavailable or filtered identifier is not a request for a similar tool.
    if (/^mcp_[\w.-]+$/i.test(text.trim())) return fixed([]);

    const idx = index ??= createCapabilityIndex(catalog, catalogFields);
    const originalIntent = parseQuery(text.trim().slice(0,4096));
    let intent = originalIntent;
    let query = intent.positive;
    const named = provider(query, namespace);
    if (named && (!namespace || named.server === namespace)) {
      namespace = named.server;
      // A provider should constrain the search, not count as evidence for
      // whichever description happens to repeat the brand most often.
      query = query.replaceAll(named.word, ' ').trim();
      if (query) {
        const subject = parseQuery(query);
        intent = {...originalIntent, query:subject.query, identifiers:subject.identifiers, operationPhrase:subject.operationPhrase};
      }
    }
    const keep = idx.retentionFilter(originalIntent);
    const ranked = idx.search(intent, catalog.length, scope);
    let restricted = idx.restrictedMatch(intent,scope,ranked[0]);
    if (!alternatives.length && !semantic && !/\p{Script=Han}/u.test(query)) return {ranked,keep,restricted};
    const firstServer = ranked.length ? namespaceOf(ranked[0]) : namespace;
    const coverage = ranked.length ? idx.coverage(ranked[0],intent,firstServer) : 0;
    const anchor = ranked.length ? idx.anchor(ranked[0],intent) : undefined;
    // One literal (often a qualifier or a lookup value) is not a service
    // selection in a mixed-language request. Keep the original access filter.
    const partial = /\p{Script=Han}/u.test(query) && coverage < 0.4 && (!anchor || anchor === 'literal');
    const server = namespace || (!partial && (anchor || coverage >= 0.5) ? firstServer : '');
    if (!intent.positive || coverage === 1 || anchor === 'target' || intent.verbs.some(v => writeActions.includes(v)) ||
        (ranked.length && !idx.canExpand(ranked[0],true))) {
      return {ranked,keep,restricted};
    }
    const original = new Set(ranked);
    const eligible = (t:ToolDefinition) => scope(t) && (!server || namespaceOf(t) === server)
      && keep(t) && idx.canExpand(t,original.has(t));
    const sources: Source[] = [];
    const fields: Source[] = [];
    for (const rewrite of new Set(alternatives.slice(0,3).map(a => a.trim()))) {
      if (!rewrite || rewrite === text) continue;
      const brand = provider(rewrite, server);
      if (brand && server && brand.server !== server) continue;
      const alt = parseQuery(brand ? rewrite.replaceAll(brand.word, ' ') : rewrite);
      if (!alt.positive) continue;
      const mutations = alt.verbs.filter(v => writeActions.includes(v));
      // A translated noun phrase can contain a verb in the name of a
      // returned attribute. Never let it authorize an operation. Require
      // explicit read-only metadata and corroborating output documentation.
      if (mutations.some(group => group.includes(alt.query.phrase.trim().split(' ',1)[0]))) continue;
      const items = idx.search(alt,catalog.length, t => {
        if (!eligible(t) || (brand && namespaceOf(t) !== brand.server)) return false;
        if (!mutations.length) return true;
        const prose = outputDescription(t);
        if (!prose || !catalogFields(t).readOnly) return false;
        const returned = words(prose);
        return mutations.every(group => group.some(word => alt.query.matches(word) && returned.includes(' '+word+' ')))
          && [...alt.query.tokens].filter(word => returned.includes(' '+word+' ')).length >= 2;
      });
      restricted ||= idx.restrictedMatch(alt,scope,items[0]);
      if (!items.length) continue;
      // A partial match for a generic word should not outrank a complete
      // translation just because it shares the leading verb.
      const hits = items.map((item,i) => ({item,i,score:idx.coverage(item,alt,namespaceOf(item))}));
      const schemaOnly = hits.every(h => !h.score);
      // Two operations can share the same action and resource while returning
      // different attributes. Use distinctive field evidence to resolve a tie.
      if (schemaOnly || (hits.length > 1 && hits.every(h => h.score === hits[0].score))) {
        for (const h of hits) h.score = idx.coverage(h.item,alt,namespaceOf(h.item),true);
        // In a small catalog, the same field may occur on an excluded write
        // and cancel out IDF. A unique, verbatim output phrase is still evidence.
        if (hits.length === 1 && !hits[0].score && alt.query.tokens.size >= 2 &&
            words(outputDescription(hits[0].item) ?? '').includes(alt.query.phrase)) hits[0].score = 0.5;
      }
      hits.sort((a,b) => b.score/(4+b.i) - a.score/(4+a.i));
      const strength = hits[0].score;
      if (strength > 0) (schemaOnly ? fields : sources).push({
        items:hits.filter(h => h.score >= strength / 2).map(h => h.item), weight:strength, rewrite,
      });
    }
    // A schema-only hit in the original has no subject coverage. A
    // rewrite returning the whole catalog is equally uninformative.
    // Prefer distinctive field evidence over either, never over an anchor.
    if (fields.length && !coverage && !anchor && sources.every(s => s.items.length === catalog.length)) {
      sources.splice(0, sources.length, ...fields);
      // A shorter rewrite can omit the distinguishing attribute. Compare
      // fields on the same scale and count correlated phrasings only once.
      const first = ranked[0];
      if (first && eligible(first) && intent.query.tokens.size >= 2) {
        const score = idx.coverage(first,intent,firstServer,true);
        if (fields.every(s => s.weight < score) &&
            ranked.slice(1).every(t => idx.coverage(t,intent,namespaceOf(t),true) < score)) {
          sources.push({items:[first], weight:score, rewrite:text});
        }
      }
    }
    // With no lexical overlap, a shared verb alone can dominate short
    // descriptions. Compare the subject instead, keeping the full intent
    // for the lexical ranking, server scope and exclusion checks above.
    if (!ranked.length) {
      const first = query.trim().split(/\s+/,1)[0];
      if (intent.verbs.some(group => group.includes(first.toLowerCase()))) {
        query = query.trim().slice(first.length).trim();
      }
    }
    // A translated attribute alone says nothing about the object it belongs
    // to. Keep it for corroboration, but don't activate a tool on that alone.
    const attributeOnly = partial && !anchor && !named && !intent.identifiers.length &&
      !intent.verbs.length && intent.nouns.length === 1 && ranked.length > 0 &&
      intent.nouns[0].some(term => /^(?:多|几|何|哪|什么)/u.test(term) && query.includes(term)) &&
      !/[a-z]/i.test(query) && !/[\p{Script=Han}]/u.test(catalogFields(ranked[0]).schema ?? '');
    return {ranked, keep, restricted, coverage, sources, eligible, anchor, query, partial, attributeOnly};
  }

  function finish(p:ReturnType<typeof plan>, limit:number, neighbors:ToolDefinition[] = []): McpSearchResult {
    const keep = p.keep;
    if (!p.sources || (!p.sources.length && !neighbors.length)) {
      return {ranked:p.attributeOnly ? [] : p.ranked.slice(0,limit), keep, restricted:p.restricted,
        refine: !!p.partial && !p.restricted};
    }
    const sources = [...p.sources];
    if (neighbors.length) sources.push({items:neighbors,weight:0.7});
    const bestRewrite = Math.max(0,...p.sources.map(s => s.weight));
    if (!p.attributeOnly && p.coverage && p.coverage * 2 >= bestRewrite) sources.push({items:p.ranked,weight:p.coverage + 0.15});
    const result = fuse(sources,limit);
    if (p.ranked[0] === result.ranked[0]) result.matchedQuery = undefined;
    return {...result,keep, restricted:p.restricted};
  }

  function search(text: string, namespace: string, limit = 5, alternatives: string[] = []) {
    return finish(plan(text,namespace,alternatives),limit);
  }
  async function hybrid(text:string, namespace:string, limit = 5, alternatives:string[] = [], signal?:AbortSignal) {
    const p = plan(text,namespace,alternatives);
    if (signal?.aborted) return { ranked:[], keep:p.keep, restricted:p.restricted };
    if (!p.eligible || !p.query || !semantic || p.anchor ||
        p.coverage >= 0.4 || p.sources.some(s => s.weight === 1)) return finish(p,limit);
    const allowed = catalog.filter(p.eligible);
    const eligible = new Set(allowed);
    const query = p.ranked.length && !p.attributeOnly ? p.query : subjectText(p.query);
    const hits = allowed.length ? await semantic(query,allowed,signal).catch(() => []) : [];
    // A slow encoder may finish after an abort or a server disconnect.
    if (signal?.aborted) return { ranked:[], keep:p.keep, restricted:p.restricted };
    const neighbors = [...new Set(hits)].filter(t => eligible.has(t) && isToolAvailable(t));
    p.ranked = p.ranked.filter(isToolAvailable);
    for (const src of p.sources) src.items = src.items.filter(isToolAvailable);
    return finish(p,limit,neighbors);
  }
  return Object.assign(search,{hybrid});
}

// Strip conversational framing only from the encoder input. Retain the
// original for scope, action, exclusions and literal matches.
const readPrefixes = readActions.flat().filter(s => /^\p{Script=Han}+$/u.test(s)).sort((a,b)=>b.length-a.length);
function subjectText(text:string) {
  if (!/\p{Script=Han}/u.test(text)) return text;
  let core = text.replace(/\s+/g,' ').trim()
    .replace(/^(?:请问|请|麻烦|能否|我想知道|我想了解|只读|仅需|\s)+/u,'')
    .replace(/[吗呢吧呀啊。？?！!\s]+$/u,'');
  const prefix = readPrefixes.find(word => core.startsWith(word));
  if (prefix) core = core.slice(prefix.length).replace(/^(?:一下|下)?\s*/u,'');
  return core.length >= 2 ? core : text;
}
