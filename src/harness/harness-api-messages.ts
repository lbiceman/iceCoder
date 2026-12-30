import type { ToolResultMeta, UnifiedMessage } from '../llm/types.js';
import { isReusableLocalRead } from '../tools/tool-metadata.js';
import { userRequestText } from './harness-message-utils.js';
import {
  finalizeMessagesForApi,
  normalizeMessages,
  prependContext,
} from './context-assembler.js';
import {
  releaseLegacyToolBudgetSeals,
  sealSubAgentResultsForApi,
} from './harness-message-budget.js';

/** 发送管道末尾注入的易变块（不进主历史） */
export interface EphemeralInjections {
  /** 会话级工作区和角色说明。每次裁剪之后重新附加并纳入预算。 */
  sessionContext?: string | null;
  /** 仅本次用户请求有效的技能、工具快照和召回记忆。 */
  turnContext?: string | null;
  blocks?: string[];
}

interface VisibleRead {
  content: string;
  lines: NonNullable<ToolResultMeta['lines']>;
  page: NonNullable<ToolResultMeta['page']>;
  rows?: string[];
}

/** A version stamp alone cannot prove what the model saw. Compare each
 * displayed line and keep the new page header, including unread/next hints. */
function coveredRead(previous: VisibleRead, current: VisibleRead): string | undefined {
  const {start, end} = current.lines;
  if (!current.page.numbered || start < previous.lines.start || end > previous.lines.end ||
      end < start || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return;
  const rows = previous.rows ??= previous.content.split('\n');
  const next = current.content.split('\n');
  const header = current.page.headerLines;
  if (!Number.isSafeInteger(header) || header < 1 || next.length - header !== end - start + 1 ||
      rows.length - previous.page.headerLines !== previous.lines.end - previous.lines.start + 1) return;
  for (let i = 0; i < next.length - header; i++) {
    const row = rows[previous.page.headerLines + (start - previous.lines.start) + i];
    if (next[header + i] !== (previous.page.numbered ? row : (start + i) + ': ' + row)) return;
  }
  const reference = next.slice(0, header).join('\n') +
    `\n[Re-read succeeded. Displayed lines match the earlier read of lines ${previous.lines.start}-${previous.lines.end}.]`;
  return reference.length < current.content.length ? reference : undefined;
}

/** Only the wire copies are mutable here. Rebuilding the view after history
 * reduction automatically restores the first surviving copy of each read. */
function referenceRepeatedReads(wire: UnifiedMessage[]) {
  const reads = new Map<string,string>();
  const files = new Map<string,VisibleRead>();
  let calls: UnifiedMessage['toolCalls'];
  for (const message of wire) {
    if (message.role === 'user' || message.role === 'system') {
      reads.clear();
      files.clear();
      calls = undefined;
    }
    if (message.role === 'assistant') calls = message.toolCalls;
    const meta = message.toolResultMeta;
    if (message.role !== 'tool' || !meta?.success ||
        message.apiSealedContent !== undefined || message.preserveOnCompaction ||
        typeof message.content !== 'string' || !isReusableLocalRead(meta.toolName,message.content.length) ||
        message.content.length !== meta.originalChars) continue;
    const full = meta.strategy === 'full' && !meta.omittedLines?.length;
    if (!full && !(meta.toolName === 'read_file' && meta.strategy === 'page' && meta.page?.numbered)) continue;
    if (meta.toolName !== 'read_file') {
      // Only confirmed, byte-identical local reads. Never fold commands,
      // remote observations or discovery results that also activate tools.
      const call = calls?.find(t => t.id === message.toolCallId && t.name === meta.toolName);
      if (!call) continue;
      const key = JSON.stringify([call.name,call.arguments]);
      if (reads.get(key) === message.content) {
        message.content = '[Same successful result as the previous identical ' + call.name + ' request above.]';
      } else reads.set(key, message.content);
      continue;
    }
    if (!meta.path || !meta.lines) continue;
    const {start,end,total} = meta.lines;
    const key = JSON.stringify([meta.path,meta.readVersion,start,end,total]);
    if (full && reads.get(key) === message.content) {
      message.content = '[Re-read succeeded. Lines ' + start + '-' + end +
        ' are identical to the previous full result for this path and range above.]';
      continue;
    }
    if (meta.page && meta.readVersion) {
      const file = JSON.stringify([meta.path,meta.readVersion,total]);
      const current = {content:message.content,lines:meta.lines,page:meta.page};
      const previous = files.get(file);
      const reference = previous && coveredRead(previous,current);
      if (reference) {
        message.content = reference;
        continue;
      }
      files.set(file,current);
    }
    if (full) reads.set(key, message.content);
  }
}

/**
 * 将易变块合并为单条 user 消息，追加到 view 末尾（独立消息，不并入 canonical 末条 user）。
 *
 * 易变块之间仍用 `\n\n` 合成一条，避免连续多条 ephemeral user；
 * 不与 canonical 最后一条 user 合并，以免 runtime 等变化时拖累记忆召回等稳定前缀的缓存命中。
 */
function appendEphemeral(view: UnifiedMessage[], ephemeral: EphemeralInjections): void {
  const blocks = (ephemeral.blocks ?? []).filter((block): block is string => Boolean(block));
  if (blocks.length === 0) return;

  view.push({
    role: 'user',
    content: blocks.join('\n\n'),
    promptCacheEphemeral: true,
  });
}

/**
 * 构建当轮 LLM API 请求的消息列表（发送管道唯一入口）。
 *
 * 主历史 `canonical` 只追加；封存字段写在 canonical 对象上；返回视图仅用于当次 API。
 * 工具结果的注入规模在写入时已定（见 tool-result-budget），这里不再按条数和字符二次裁剪。
 */
export function buildMessagesForLlm(
  canonical: UnifiedMessage[],
  ephemeral: EphemeralInjections = {},
): UnifiedMessage[] {
  releaseLegacyToolBudgetSeals(canonical);
  sealSubAgentResultsForApi(canonical);

  const view = finalizeMessagesForApi(normalizeMessages(canonical.slice()));
  // Anchor this turn's snapshot before the request. Tool exchanges can then
  // extend a common prefix without moving the snapshot or persisting it.
  if (ephemeral.turnContext) {
    let index = view.length;
    for (let i = view.length - 1; i >= 0; i--) {
      const m = view[i];
      if (m.role === 'user' && !m.alsoNote && (userRequestText(m).trim() || Array.isArray(m.content))) {
        index = i;
        break;
      }
    }
    view.splice(index, 0, {role: 'user', content: ephemeral.turnContext});
  }
  appendEphemeral(view, ephemeral);

  const wire = view.map((m) => ({
    ...m,
    content: m.apiSealedContent ?? m.content,
  }));
  referenceRepeatedReads(wire);
  const context = ephemeral.sessionContext;
  if (context) {
    let index = 0;
    while (wire[index]?.role === 'system') index++;
    const first = wire[index];
    if (first?.role === 'user') first.content = prependContext(first.content, context);
    else wire.splice(index, 0, { role: 'user', content: context });
  }
  return wire;
}

/** @visibleForTesting */
export { appendEphemeral as mergeEphemeralIntoView };
