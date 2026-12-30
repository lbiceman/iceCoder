import { createHash } from 'node:crypto';
import type { MemoryHeader } from '../memory/file-memory/types.js';
import { topicTokens, topicScore, isPreferenceStatement } from '../memory/file-memory/memory-topic.js';
import { isMemoryLookupOnly } from '../memory/file-memory/memory-lookup.js';
import { declinesMemoryWrite } from '../memory/file-memory/memory-write-pipeline.js';

const fingerprint = (s: string) => createHash('sha256').update(s).digest('hex');
const observations = new Map<string, { session: string; at: number }>();

/** A repeated standalone statement of an actual practice can justify extraction.
 * No transcript is retained. Retries, questions and instructions are not observations. */
export function independentObservation(scope: string, session: string, text: string) {
  const statement = text.normalize('NFKC').trim().replace(/[。.!]+$/, '').replace(/[ \t]+/g, ' ');
  if (!session || session === 'default' || statement.length > 180 || statement.length < 5 ||
      /[?？\n]|怎么|什么|能否|请|帮我|这次|今天|暂时|临时|\b(?:how|what|today|please|this time)\b/i.test(statement) ||
      /(?:吗|么|呢|行不行|好不好)$|是不是|能不能|可不可以|该不该/u.test(statement) ||
      declinesMemoryWrite(statement) || isMemoryLookupOnly(statement) ||
      !/^(?:我们?|本人)(?:平时|通常|一般|一直|都|常|主要)?(?:用|使用|采用|通过|选择)|^(?:we|i) (?:usually |normally )?(?:use|work with|write in)\b/i.test(statement)) return false;
  const key = fingerprint(scope + '\0' + statement);
  const before = observations.get(key);
  const at = Date.now();
  observations.delete(key);
  observations.set(key, {session,at});
  if (observations.size > 256) observations.delete(observations.keys().next().value!);
  return !!before && before.session !== session && at - before.at < 7 * 86400000;
}

/** Only an existing, visible, automatically extracted preference is eligible
 * for a revision past the creation cap. The model must still choose its exact file. */
export function revisionTargets(request: string, rows: MemoryHeader[]) {
  if (!isPreferenceStatement(request) || declinesMemoryWrite(request) || isMemoryLookupOnly(request)) return [];
  const tokens = topicTokens(request);
  const now = Date.now();
  return rows.filter(row => row.source === 'llm_extract' && (row.type === 'user' || row.type === 'feedback')
    && row.level !== 'hard_rule' && (!row.expiresAtMs || row.expiresAtMs > now))
    .map(row => ({row, score:topicScore(tokens, row)})).filter(item => item.score >= 3)
    .sort((a,b) => b.score - a.score || b.row.mtimeMs - a.row.mtimeMs)
    .slice(0,4).map(item => item.row);
}

interface Pending { scope: string; topics: Set<string>; done: Promise<void> }
const pending = new Set<Pending>();

/** Wait only for related in-flight jobs. No unverified text is exposed to another turn. */
export function trackExtraction(scope: string, request: string) {
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const job = {scope, topics:topicTokens(request.slice(0,1600)), done};
  pending.add(job);
  return () => { pending.delete(job); finish(); };
}

export async function waitForRelatedExtraction(scope: string, query: string, timeoutMs = 150) {
  if (!pending.size || !isMemoryLookupOnly(query)) return;
  const tokens = [...topicTokens(query.slice(0,1600))];
  const jobs = [...pending].filter(job => job.scope === scope && tokens.some(t => job.topics.has(t)));
  if (!jobs.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([Promise.all(jobs.map(job=>job.done)),
      new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
  } finally { clearTimeout(timer); }
}
