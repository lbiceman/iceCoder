import { tokenize } from './memory-tokenizer.js';
import type { MemoryHeader } from './types.js';

// Remove framing before taking Chinese bigrams, otherwise e.g. "我喜欢"
// links every unrelated preference. Keep product names and identifiers.
const framing = /我(?:们)?(?:的|平时|现在|个人)?|自己|用户|喜欢|偏好|习惯|以后|下次|今后|改用|改成|改为|默认|通常|一般|怎么|什么|这个|本次|每次|应该|请问|项目|仓库|帮忙|帮我|使用|给我|一[个下条句段份篇次]|需要|不要|必须|总是|可以|之前|目前|还是|然后|进行|相关/gu;
const fillers = /\b(?:a|an|the|to|as|my|our|and|can|this|that|is|it|in|for|on|use|please|how|what|do|should|you|your|prefer|like|always|project|repo|repository|default|with|from|now|instead)\b/gi;

export function topicTokens(text: string): Set<string> {
  const subject = text.normalize('NFKC').replace(framing, ' ').replace(fillers, ' ');
  return tokenize(subject, { includeSingleChar:false });
}

export function topicScore(query: ReadonlySet<string>, row: Pick<MemoryHeader,'name'|'description'|'contentPreview'>): number {
  if (!query.size) return 0;
  const title = topicTokens(row.name ?? '');
  const detail = topicTokens((row.description ?? '') + ' ' + (row.contentPreview ?? ''));
  let score = 0;
  for (const token of query) {
    if (title.has(token)) score += 3;
    else if (detail.has(token)) score++;
  }
  return score;
}

/** A lightweight expansion for related developer concepts. Used only for
 * topical fallback, never to authorize a write or merge two memories. */
export function relatedTopics(text: string): Set<string> {
  const topics = topicTokens(text);
  for (const group of [
    ['验证','验收','测试','回归','test','tests','verify','validation','checks'],
    ['构建','编译','build','compile'], ['发布','部署','上线','release','deploy'],
    ['提交','commit','commits'], ['依赖','包管理','dependencies','packages'],
    ['文档','说明书','docs','documentation'], ['分支','branch','branches'],
    ['格式化','排版','format','formatter'], ['终端','命令行','terminal','shell'],
  ]) {
    if (group.some(t => topics.has(t) || (/\p{Script=Han}/u.test(t) && text.includes(t)))) {
      for (const t of group) topics.add(t);
    }
  }
  return topics;
}

export function isPreferenceStatement(text: string): boolean {
  return /(?:我|我们)(?:的|平时|现在|一直|通常|以后|更|个人|一般|比较|都|写.{1,18}){0,2}(?:喜欢|习惯|偏好|倾向|常用)|(?:以后|今后|从现在|改为|改用|不对|更正|下次)|\b(?:i (?:now |usually )?(?:prefer|like|use)|my preference|from now on|going forward|instead of)\b/i.test(text);
}
