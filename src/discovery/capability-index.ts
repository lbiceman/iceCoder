import { features, readActions, words, writeActions } from './terms.js';
import { leadingAction, parseQuery, type SearchIntent } from './query-intent.js';

const byName = new Intl.Collator('en', {numeric: true});

export interface CapabilityFields {
  name: string;
  description: string;
  title?: string;
  /** Local name without the server namespace, when known. */
  operation?: string;
  aliases?: readonly string[];
  schema?: string;
  batchInput?: boolean;
  mayWrite?: boolean;
  readOnly?: boolean;
  destructive?: boolean;
}

function indexEntry<T>(entry: T, fields: CapabilityFields) {
  const name = fields.name.slice(0, 512);
  const desc = fields.description.slice(0, 2048);
  const operation = fields.operation ?? name.replace(/^mcp_[^_]+_/, '');
  const primary = leadingAction(operation, desc);
  const named = features(name);
  const operationWords = words(operation);
  const qualifier = operationWords.search(/ (?:by|via|using|for|with) /);
  const objectWords = qualifier < 0 ? undefined : operationWords.slice(0,qualifier+1);
  const actionSuffix = / (?:list|read|get|search|browse) $/.test(operationWords);
  // A localized title is search evidence, never an exact alias or permission.
  const described = features(fields.title ? fields.title + ' ' + desc : desc);
  const aliases = (fields.aliases ?? []).slice(0, 32)
    .map(a => a.slice(0, 160).normalize('NFKC').trim().toLowerCase()).filter(Boolean);
  const alternate = aliases.length ? features(aliases.join(' ')) : undefined;
  const schema = fields.schema ? features(fields.schema.slice(0, 2048)) : undefined;
  const terms = new Map<string, number>();
  // Field-weighted term frequencies for BM25. Parameter text is weak evidence.
  for (const [source, weight] of [[named, 4], [alternate, 3], [described, 2], [schema, 0.7]] as const) {
    if (source) for (const term of source.tokens) terms.set(term, (terms.get(term) ?? 0) + weight);
  }
  const guarded = fields.destructive || fields.mayWrite;
  // Code references and passive parameter conditions are not actions. Keep
  // them searchable, but don't treat a mention as the tool's own verb.
  // Require a read hint for this distinction. Never override the operation,
  // leading verb, destructive flag or an explicit write in the prose.
  const actionText = fields.readOnly && !primary
    ? features((fields.title ?? '') + ' ' + desc
        .replace(/\b(?:as|like|see|using|from|via)\s+`[^`\n]{1,96}`/gi, ' ')
        .replace(/\b(?:if|when|unless)\s+(?:the\s+)?`?[\w.-]+`?\s+(?:is|are)\s+set\b/gi, ' '))
    : described;
  const mutating = guarded || (primary ? writeActions.includes(primary) :
    writeActions.some(group => named.has(group) || alternate?.has(group) || actionText.has(group)));
  // For an unfamiliar action require the description's leading word and the
  // complete operation suffix after it. A provider or resource alone won't do.
  const lead = fields.mayWrite && !fields.destructive && !primary
    ? desc.replace(/^\[MCP:[^\]]+\]\s*/i, '').match(/^[a-z]{3,}\b/i)?.[0].toLowerCase() : undefined;
  const start = lead ? operationWords.indexOf(' ' + lead + ' ') : -1;
  const operationTerms = start >= 0 ? operationWords.slice(start).trim().split(' ') : [];
  return {
    entry, name: name.toLowerCase(), desc: desc.toLowerCase(), named, described, aliases, alternate,
    schema, primary, mutating, terms, operationWords, objectWords, actionSuffix, guarded, operationTerms,
    batchInput: fields.batchInput, destructive: fields.destructive, readOnly: fields.readOnly,
  };
}

type Document<T> = ReturnType<typeof indexEntry<T>>;

function excluded<T>(doc: Document<T>, intent: SearchIntent) {
  if (intent.inspecting && doc.mutating) return true;
  // An operation being undone is the object, not another requested side effect.
  // Only expose inverse actions and observations until a forward action is requested separately.
  if (doc.mutating && doc.primary && intent.verbs.some(verb=>inverseActions.has(verb[0])) &&
      (!inverseActions.has(doc.primary[0]) || !intent.verbs.includes(doc.primary))) return true;
  const exact = doc.name === intent.positive.toLowerCase() || doc.aliases.includes(intent.positive.toLowerCase());
  // A request for one mutation doesn't authorize unrelated guarded actions.
  if (doc.guarded && !exact && doc.primary && writeActions.includes(doc.primary) &&
      !intent.verbs.includes(doc.primary)) return true;
  if (doc.guarded && !exact && !intent.verbs.some(verb => writeActions.includes(verb))) {
    if (doc.destructive) return true;
    // Require both action and object. The provider prefix is not an object.
    const translated = doc.primary && intent.verbs.includes(doc.primary) &&
      intent.nouns.some(group => group.some(t => doc.operationWords.includes(' ' + t + ' ')));
    const literal = doc.operationTerms.length >= 2 && doc.operationTerms.every(intent.query.matches);
    if (!translated && !literal) return true;
  }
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
  // Prefer the requested action and object in order over a qualified
  // variant that inserts an unrequested modifier between them.
  if (intent.inspecting && primary && verbs.includes(primary) &&
      doc.operationWords.trim().includes(' ') && intent.operationPhrase.includes(doc.operationWords)) score += 3;
  // Match adjacent words against a joined identifier without needing a
  // vocabulary of compound nouns. Never join across punctuation or clauses.
  if (intent.compounds.some(c => doc.operationWords.includes(c.phrase))) {
    relevant = true;
    score += 18;
  }
  // Prefer an explicit operation token over a match buried in schema text.
  // Keep the bonus bounded and IDF-weighted so the server prefix cannot win.
  let coveredSubjects = 0;
  for (const term of intent.identifiers) {
    if (doc.operationWords.includes(' ' + term + ' ') || doc.operationWords.includes(' ' + term + 's ')) {
      score += Math.min(19, 5 * (idf.get(term) ?? idf.get(term + 's') ?? 0));
      if (nouns.length) coveredSubjects++;
      relevant = true;
      break;
    }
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
  let namesTarget = false;
  for (const group of nouns) {
    // “构建详情”“流水线信息”里资源才是目标，通用修饰语不能让无关的元数据工具胜出。
    if (group[0] === 'metadata' && nouns.length > 1
        && !['metadata', 'stat', '元数据', '属性'].some(query.matches)) continue;
    if (group[0] === 'content' && nouns.length > 1 && !nouns.some(n=>n[0] === 'file')) continue;
    const self = group[0] === 'whoami' && / (?:me|self|whoami) $/.test(doc.operationWords);
    const direct = self || named.has(group);
    const detail = described.has(group);
    const weight = direct ? 10 : alternate?.has(group) ? 8 : detail ? 5 : schema?.has(group) ? 3 : 0;
    if (!weight) continue;
    if (direct || detail || alternate?.has(group)) coveredSubjects++;
    relevant = true;
    score += nouns.length > 1 && group[0] === 'code' && !verbs.some(g=>g[0]==='search') ? 2 : weight;
    // In "get X by Y", Y is a lookup key. Do not promote it over X merely
    // because it happens to be the last word in the operation.
    if (direct && doc.objectWords && intent.inspecting &&
        !group.some(t=>doc.objectWords?.includes(' '+t+' '))) score -= 6;
    if (direct && detail) score += 2;
    if (intent.anchor === group && direct) score += 14;
    // For a read with multiple subjects, prefer a resource named by the tool
    // over a matching generic verb with that resource only in the description.
    if (direct && intent.inspecting && nouns.length > 1) score += 3;
    if (direct && group.some(t => named.phrase.startsWith(' mcp ' + t + ' '))) score++;
    // In a qualified name, the final resource is stronger than the server
    // prefix. For example list_alerts and list_alert_rules return different things.
    if (direct && group.some(t => named.phrase.endsWith(' ' + t + ' ') ||
        (/^[a-z]{3,}$/.test(t) && named.phrase.endsWith(' ' + t + 's ')))) {
      score += nouns.length > 1 ? 6 : 1.5;
      if (intent.focus.includes(group)) namesTarget = true;
    }
    // Resource-first names often expose a whole class of resources under
    // one read action. The description disambiguates their return types.
    if (intent.inspecting && detail && doc.actionSuffix && primary && readActions.includes(primary) &&
        (direct || primary[0] === 'list')) score += 6;
    if (group.some(t => needle.startsWith(t))) score += 3;
    if (group.some(t => needle.endsWith(t))) score += 2;
  }
  // A read matching both the object and its context is more specific than
  // matching a generic verb and one noun. Ignore schema-only coincidences.
  if (intent.inspecting && coveredSubjects >= 2) score += 8;
  if (namesTarget && coveredSubjects >= 2 && !doc.mutating) score += 10;
  // Cardinality breaks ties between a single result and its collection.
  // It cannot make an unrelated operation relevant.
  if (intent.inspecting && coveredSubjects && intent.quantity) {
    const singular = intent.nouns.some(group => group.some(t => /^[a-z]{3,}$/.test(t) &&
      group.includes(t + 's') && doc.operationWords.endsWith(' ' + t + ' ')));
    if (intent.quantity === 'one' && singular) score += 9;
    if (intent.quantity === 'many' && doc.batchInput) score += 18;
  }
  // "read" and "get" both describe retrieval of a single object.
  if (intent.inspecting && primary?.[0] === 'get' && verbs.some(g=>g[0]==='read')) score += 8;
  if (intent.inspecting && primary && readActions.includes(primary)) score++;
  // Collection requests prefer collection tools. Keep a single-resource
  // schema/detail lookup discoverable when it is the only useful match.
  if (intent.inspecting && verbs.some(g => g[0] === 'list') && ['get','read'].includes(primary?.[0] ?? '')) score *= 0.72;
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
  // Measure coverage of the original request, not just presence of one noun.
  // A provider name or incidental parameter mention cannot anchor a match.
  const providers = new Map<string,ReturnType<typeof features>>();
  function coverage(entry:T, intent:SearchIntent, namespace:string, includeFields = false) {
    const doc = lookup.get(entry);
    if (!doc) return 0;
    if (doc.aliases.some(a=>intent.query.matches(a))) return 1;
    let provider = providers.get(namespace);
    if (!provider) {
      provider = features(namespace);
      providers.set(namespace,provider);
    }
    const joinedWords = new Set<string>();
    for (const {left,right,phrase} of intent.compounds) {
      if (doc.operationWords.includes(phrase)) {
        joinedWords.add(left);
        joinedWords.add(right);
      }
    }
    // For a translation, distinctive schema terms are weak evidence. Common
    // parameter names cannot act as a provider or grant access to a write.
    const fieldHit = (token:string) => includeFields && doc.schema?.matches(token)
      && (docs.length === 1 || (idf.get(token) ?? 0) > Math.LN2);
    let hit = 0, total = 0;
    for (const group of intent.nouns) {
      if (provider.has(group)) continue;
      total++;
      if (group.some(term => joinedWords.has(term)) || doc.named.has(group) || doc.described.has(group) || doc.alternate?.has(group)) hit++;
      else if (includeFields && group.some(fieldHit)) hit += 0.5;
    }
    for (const token of intent.query.tokens) {
      if (provider.matches(token) || intent.nouns.some(group => group.includes(token))) continue;
      // Overlapping bigrams are correlated. Count them less than whole words.
      const weight = /\p{Script=Han}/u.test(token) ? 0.25 : 1;
      total += weight;
      if (joinedWords.has(token) || doc.named.matches(token) || doc.alternate?.matches(token) || doc.described.matches(token)) hit += weight;
      else if (fieldHit(token)) hit += weight / 2;
    }
    return total ? hit / total : 0;
  }
  function canExpand(entry:T, alreadyMatched = false) {
    const doc = lookup.get(entry);
    return !!doc && !doc.mutating && !!(alreadyMatched || doc.readOnly || (doc.primary && readActions.includes(doc.primary)));
  }
  // A focused resource is stronger than a translated qualifier. Only use
  // the operation itself here, not the provider name or a parameter label.
  function anchor(entry:T, intent:SearchIntent) {
    const doc = lookup.get(entry);
    if (!doc) return;
    const named = (g:string[]) => g.some(term => doc.operationWords.includes(' ' + term + ' '));
    if (intent.anchor && named(intent.anchor)) return 'target';
    if (doc.primary && intent.verbs.length === 1 && intent.verbs[0] === doc.primary) {
      // A complete, qualified operation in the original request is more
      // specific than a shorter paraphrase with incidental description hits.
      if (intent.operationPhrase.includes(doc.operationWords) &&
          doc.operationWords.trim().split(' ').length >= 3) return 'target';
      if (intent.focus.some(named)) return 'target';
      if (intent.nouns.length && intent.nouns.every(named)) return 'operation';
    }
    if ([...intent.query.tokens].some(t => doc.operationWords.includes(' ' + t + ' '))) return 'literal';
  }
  // Report only the restriction, never publish the name or schema. A
  // provider prefix, shared action or a prose mention isn't enough.
  const destructive = docs.filter(doc => doc.destructive);
  function restrictedMatch(intent: SearchIntent, scope: (entry:T) => boolean, best?: T) {
    const top = best === undefined ? undefined : lookup.get(best);
    return destructive.some(doc => scope(doc.entry) && excluded(doc,intent) &&
      intent.nouns.some(group => !intent.blocked.has(group) && group.some(term =>
        doc.operationWords.endsWith(' ' + term + ' ') && !top?.operationWords.includes(' ' + term + ' '))));
  }
  return { search, retentionFilter, coverage, canExpand, anchor, restrictedMatch };
}
