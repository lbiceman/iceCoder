import { features, readActions, writeActions } from './terms.js';
import { leadingAction, parseQuery, type SearchIntent } from './query-intent.js';

const byName = new Intl.Collator('en', {numeric: true});

export interface CapabilityFields {
  name: string;
  description: string;
  /** Local name without the server namespace, when known. */
  operation?: string;
  aliases?: readonly string[];
  schema?: string;
  destructive?: boolean;
}

function indexEntry<T>(entry: T, fields: CapabilityFields) {
  const name = fields.name.slice(0, 512);
  const desc = fields.description.slice(0, 2048);
  const operation = fields.operation ?? name.replace(/^mcp_[^_]+_/, '');
  const primary = leadingAction(operation, desc);
  const named = features(name);
  const described = features(desc);
  const aliases = (fields.aliases ?? []).slice(0, 32)
    .map(a => a.slice(0, 160).normalize('NFKC').trim().toLowerCase()).filter(Boolean);
  const alternate = aliases.length ? features(aliases.join(' ')) : undefined;
  const schema = fields.schema ? features(fields.schema.slice(0, 2048)) : undefined;
  const terms = new Map<string, number>();
  // Field-weighted term frequencies for BM25. Parameter text is weak evidence.
  for (const [source, weight] of [[named, 4], [alternate, 3], [described, 2], [schema, 0.7]] as const) {
    if (source) for (const term of source.tokens) terms.set(term, (terms.get(term) ?? 0) + weight);
  }
  const mutating = fields.destructive || (primary ? writeActions.includes(primary) :
    writeActions.some(group => named.has(group) || alternate?.has(group) || described.has(group)));
  return {
    entry, name: name.toLowerCase(), desc: desc.toLowerCase(), named, described, aliases, alternate,
    schema, primary, mutating, terms, destructive: fields.destructive,
  };
}

type Document<T> = ReturnType<typeof indexEntry<T>>;

function excluded<T>(doc: Document<T>, intent: SearchIntent) {
  if (intent.inspecting && doc.mutating) return true;
  // An operation being undone is the object, not another requested side effect.
  // Only expose inverse actions and observations until a forward action is requested separately.
  if (doc.mutating && doc.primary && intent.verbs.some(verb=>inverseActions.has(verb[0])) &&
      (!inverseActions.has(doc.primary[0]) || !intent.verbs.includes(doc.primary))) return true;
  if (doc.destructive && !intent.verbs.some(verb => writeActions.includes(verb)) &&
      doc.name !== intent.positive.toLowerCase() && !doc.aliases.includes(intent.positive.toLowerCase())) return true;
  // A noun-only MCP search must not activate deletion as a side effect of
  // matching the resource. Apply the same rule to alternative queries.
  if (doc.name.startsWith('mcp_') && doc.primary && destructiveActions.has(doc.primary[0])
      && !intent.verbs.some(verb => destructiveActions.has(verb[0])) && doc.name !== intent.positive.toLowerCase()
      && !doc.aliases.includes(intent.positive.toLowerCase())) return true;
  for (const term of intent.blockedTerms) {
    if (doc.named.matches(term) || doc.alternate?.matches(term) || doc.described.matches(term)) return true;
  }
  for (const group of intent.blocked) {
    if (doc.named.has(group) || doc.primary === group || doc.alternate?.has(group) ||
        (!doc.primary && doc.described.has(group))) return true;
  }
  return false;
}

const destructiveActions = new Set(['remove','purge','erase']);
const inverseActions = new Set(['rollback','restore','cancel']);

function relevance<T>(doc: Document<T>, intent: SearchIntent, idf: Map<string, number>, meanLength: number) {
  const {positive, verbs, nouns, query} = intent;
  const {named, described, alternate, schema, primary} = doc;
  const needle = positive.toLowerCase();
  if (doc.name === needle) return 10000;
  if (doc.aliases.includes(needle)) return 500;
  const single = /^[a-z0-9]+$/.test(needle);
  const inName = single ? named.matches(needle) : doc.name.includes(needle);
  const inDesc = single ? described.matches(needle) : doc.desc.includes(needle);
  let score = inName ? 100 : inDesc ? 30 : 0;
  let relevant = score > 0;
  if (doc.aliases.some(a => a.length >= 2 && (/[^\x00-\x7f]/.test(a) ? needle.includes(a) : query.matches(a)))) {
    score += 24;
    relevant = true;
  }

  // Saturate repeated terms and normalize for length without penalizing long schemas too heavily.
  const norm = 1.2 * (0.65 + 0.35 * doc.terms.size / meanLength);
  for (const token of query.tokens) {
    const tf = doc.terms.get(token);
    if (!tf) continue;
    relevant = true;
    score += Math.min(5, idf.get(token) ?? 0) * tf * 2.2 / (tf + norm);
  }

  for (const group of verbs) {
    const exactAction = primary === group;
    const found = named.has(group);
    score += exactAction ? 13 : found ? 9 : alternate?.has(group) ? 7 : described.has(group) ? 4 : 0;
    // An explicit mutation (e.g. rollback) should outrank a tool with a
    // different side effect matching only its object (e.g. publish release).
    if (exactAction && doc.mutating) score += 10;
    if ((found || exactAction) && ['deploy','rollback','publish'].includes(group[0])) relevant = true;
  }
  let coveredSubjects = 0;
  for (const group of nouns) {
    // “构建详情”“流水线信息”里资源才是目标，通用修饰语不能让无关的元数据工具胜出。
    if (group[0] === 'metadata' && nouns.length > 1
        && !['metadata', 'stat', '元数据', '属性'].some(query.matches)) continue;
    const direct = named.has(group);
    const detail = described.has(group);
    const weight = direct ? 10 : alternate?.has(group) ? 8 : detail ? 5 : schema?.has(group) ? 3 : 0;
    if (!weight) continue;
    if (direct || detail || alternate?.has(group)) coveredSubjects++;
    relevant = true;
    score += nouns.length > 1 && group[0] === 'code' ? 2 : weight;
    if (direct && detail) score += 2;
    // For a read with multiple subjects, prefer a resource named by the tool
    // over a matching generic verb with that resource only in the description.
    if (direct && intent.inspecting && nouns.length > 1) score += 3;
    if (direct && group.some(t => named.phrase.startsWith(' mcp ' + t + ' '))) score++;
    // In a qualified name, the final resource is stronger than the server
    // prefix. For example list_alerts and list_alert_rules return different things.
    if (direct && group.some(t => named.phrase.endsWith(' ' + t + ' '))) score += nouns.length > 1 ? 6 : 1.5;
    if (group.some(t => needle.startsWith(t))) score += 3;
    if (group.some(t => needle.endsWith(t))) score += 2;
  }
  // A read matching both the object and its context is more specific than
  // matching a generic verb and one noun. Ignore schema-only coincidences.
  if (intent.inspecting && coveredSubjects >= 2) score += 8;
  if (intent.inspecting && primary && readActions.includes(primary)) score++;
  if (/\bdeprecated\b|已废弃|已弃用/i.test(doc.desc)) score *= 0.4;
  // A verb alone should not return arbitrary tools for an unknown object.
  if (!relevant && (nouns.length || query.tokens.size)) return 0;
  return score;
}

/** Immutable per-catalog snapshot. Never share a mutable list of activations or
 * search across role/session boundaries. IDF and parsed fields are reused across pages. */
export function createCapabilityIndex<T>(entries: readonly T[], fields: (entry: T) => CapabilityFields) {
  const docs = entries.map(entry => indexEntry(entry, fields(entry)));
  const idf = new Map<string, number>();
  let length = 0;
  for (const doc of docs) {
    length += doc.terms.size;
    for (const token of doc.terms.keys()) idf.set(token, 1 + (idf.get(token) ?? 0));
  }
  for (const [term, count] of idf) idf.set(term, Math.log(1 + (docs.length - count + 0.5) / (count + 0.5)));
  const meanLength = length / docs.length || 1;

  function search(raw: string | SearchIntent, limit: number, scope?: (entry: T) => boolean) {
    if (typeof raw === 'string' && !raw.trim()) return (scope ? entries.filter(scope) : entries).slice(0, limit);
    const intent = typeof raw === 'string' ? parseQuery(raw.trim().slice(0, 4096)) : raw;
    if (!intent.positive) return [];
    const ranked = [];
    for (const doc of docs) {
      if ((scope && !scope(doc.entry)) || excluded(doc, intent)) continue;
      const score = relevance(doc, intent, idf, meanLength);
      if (score > 0) ranked.push({entry: doc.entry, score, name: doc.name});
    }
    return ranked.sort((a, b) => b.score - a.score || byName.compare(a.name, b.name))
      .slice(0, limit).map(row => row.entry);
  }
  const lookup = new Map(docs.map(doc => [doc.entry, doc]));
  function retentionFilter(raw: string | SearchIntent) {
    const intent = typeof raw === 'string' ? parseQuery(raw.trim().slice(0, 4096)) : raw;
    return (entry: T) => {
      const doc = lookup.get(entry);
      return !!doc && !excluded(doc, intent);
    };
  }
  // A provider's name shared by every operation is weak evidence for an
  // unfamiliar object. Preserve known subjects, aliases and specific tokens.
  function matchesOnlyNamespace(entry: T, intent: SearchIntent, namespace: string) {
    const doc = lookup.get(entry);
    if (!doc || !namespace || intent.nouns.length || doc.aliases.some(a => intent.query.matches(a))) return false;
    const context = features(namespace);
    if (!context.tokens.size || ![...context.tokens].every(t => intent.query.tokens.has(t))) return false;
    const rest = [...intent.query.tokens].filter(t => !context.tokens.has(t));
    return rest.length > 0 && rest.every(t => !doc.terms.has(t));
  }
  return { search, retentionFilter, matchesOnlyNamespace };
}
