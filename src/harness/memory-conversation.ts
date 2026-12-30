import type { UnifiedMessage } from '../llm/types.js';
import { userRequestText } from './harness-message-utils.js';
import { tokenize } from '../memory/file-memory/memory-tokenizer.js';
import { isSyntheticUserBlockContent } from './compaction-strategy.js';
import { isMemoryToolPath, shellCommandTargetsMemoryWrite } from '../memory/file-memory/memory-write-pipeline.js';
import { EXTRACTION_MAX_CHUNKS_PER_RUN } from '../memory/file-memory/memory-config.js';

/** 话题切换 Jaccard 阈值 */
const TOPIC_SHIFT_JACCARD_THRESHOLD = 0.2;
/** 提取消息分块大小 */
export const EXTRACTION_CHUNK_SIZE = 20;
/** 单次提取参与 LLM 的最大 user/assistant 条数（含早期首条用户锚定）。ICE_EXTRACTION_MAX_MESSAGES */
const EXTRACTION_MAX_MESSAGES = (() => {
  const raw = process.env.ICE_EXTRACTION_MAX_MESSAGES;
  if (raw === undefined || raw === '') return 80;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 20 ? n : 80;
})();

/** 提取游标：仅统计 user/assistant（与 _doExtract 切片轴一致，勿用 messages.length） */
export function countExtractionConversationMessages(messages: UnifiedMessage[]): number {
  let count = 0;
  for (const msg of messages) {
    if (msg.role === 'user' || msg.role === 'assistant') count++;
  }
  return count;
}

function extractToolMemoryPath(args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  for (const key of ['file_path', 'filePath', 'path']) {
    const v = args[key];
    if (typeof v === 'string' && v.trim()) return v;
  }
  return undefined;
}

function toolMemoryWriteAttemptSucceeded(toolResult: UnifiedMessage): boolean {
  const recorded = toolResult.toolResultMeta?.memoryWriteSucceeded;
  if (recorded !== undefined) return recorded;
  const content = typeof toolResult.content === 'string' ? toolResult.content : '';
  if (!content.trim()) return false;
  if (/工具执行错误|工具调用被拒绝|Tool execution error|Tool .* failed|remember_required:|policy_block|\[(?:HostGuard|Sandbox)\s\/\sBlocked\]/i.test(content)) {
    return false;
  }
  if (/(?:\bsuccess|成功)["']?\s*:\s*false/i.test(content)) return false;
  return true;
}

const FILE_WRITES = new Set(['write_file', 'edit_file', 'append_file', 'patch_file', 'batch_edit_file']);

/** 按 user/assistant 游标定位新调用，只接受其后同 ID 的成功结果。 */
export function hasMemoryWritesSince(
  messages: UnifiedMessage[],
  conversationStartIndex: number,
  workspaceRoot: string,
): boolean {
  const pending = new Set<string>();
  let index = 0;
  for (const msg of messages) {
    if (msg.role === 'tool' && msg.toolCallId && pending.delete(msg.toolCallId)) {
      if (toolMemoryWriteAttemptSucceeded(msg)) return true;
    }
    if (msg.role !== 'assistant' && msg.role !== 'user') continue;
    if (index++ < conversationStartIndex || msg.role !== 'assistant') continue;
    for (const call of msg.toolCalls ?? []) {
      if (call.name === 'remember_project') { pending.add(call.id); continue; }
      const args = call.arguments;
      if (!args) continue;
      if (FILE_WRITES.has(call.name)) {
        const filePath = extractToolMemoryPath(args);
        if (filePath && isMemoryToolPath(filePath, workspaceRoot)) pending.add(call.id);
      } else if (call.name === 'run_command' && shellCommandTargetsMemoryWrite(String(args.command ?? args.cmd ?? ''))) {
        pending.add(call.id);
      }
    }
  }
  return false;
}

export function countToolCallsSince(messages: UnifiedMessage[], sinceIndex: number): number {
  let count = 0;
  for (let i = sinceIndex; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === 'assistant' && msg.toolCalls) {
      count += msg.toolCalls.length;
    }
  }
  return count;
}

export function hasToolCallsInLastAssistantTurn(messages: UnifiedMessage[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') {
      return !!(messages[i].toolCalls && messages[i].toolCalls!.length > 0);
    }
  }
  return false;
}

// ─── 话题切换检测 ───

/**
 * 检测两条用户消息之间是否发生了话题切换。
 *
 * 使用 token 重叠度（Jaccard 系数）判断：
 * - 重叠度 < 0.2 → 话题切换（几乎没有共同词汇）
 * - 重叠度 >= 0.2 → 同一话题
 *
 * 支持中英文混合：英文按空格分词，中文用 bigram 滑动窗口。
 * 不需要额外 LLM 调用，纯本地计算。
 */
export function hasTopicShifted(previousMessage: string, currentMessage: string): boolean {
  if (!previousMessage || !currentMessage) return false;

  // minWordLength: 2 — 中文词通常 2 个字（如"前端"、"组件"）
  const prevTokens = tokenize(previousMessage, { minWordLength: 2 });
  const currTokens = tokenize(currentMessage, { minWordLength: 2 });

  // 任一消息 token 太少（< 3），不做判断
  if (prevTokens.size < 3 || currTokens.size < 3) return false;

  // Jaccard 系数 = |A ∩ B| / |A ∪ B|
  let intersection = 0;
  for (const token of currTokens) {
    if (prevTokens.has(token)) intersection++;
  }
  const union = prevTokens.size + currTokens.size - intersection;
  const jaccard = union > 0 ? intersection / union : 0;

  return jaccard < TOPIC_SHIFT_JACCARD_THRESHOLD;
}

/**
 * 判断一条 user 消息的 content 是否应视为「真实用户话」（用于召回 query / 话题切换）。
 * 跳过压缩锚点、恢复注入、记忆与会话笔记包装等。
 */
export function isEligibleLatestUserMessageContent(content: string): boolean {
  if (content.startsWith('[System')) return false;
  if (content.startsWith('<session-notes>')) return false;
  if (isSyntheticUserBlockContent(content)) return false;
  return true;
}

/**
 * 从消息历史中提取最近一条用户消息的文本内容。
 * 跳过注入块（记忆、摘要、压缩锚点、文件恢复等）。
 */
export function getLatestUserMessage(messages: UnifiedMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'user') continue;
    const content = userRequestText(msg);
    if (!content.trim() || !isEligibleLatestUserMessageContent(content)) continue;
    return content;
  }
  return '';
}

/** Auxiliary requests should not replay system prompts, injected memory,
 * attached binaries, tool arguments or a second copy of the whole conversation. */
export function selectMemoryText(messages: UnifiedMessage[], limit = 12_000): UnifiedMessage[] {
  return selectMemoryTextWithCoverage(messages, limit).messages;
}

/** The notes cursor may only advance if the visible conversation fit without truncation. */
export function selectMemoryTextWithCoverage(messages: UnifiedMessage[], limit: number) {
  const result: UnifiedMessage[] = [];
  const anchor = messages.findIndex(m => m.role === 'user' && isEligibleLatestUserMessageContent(userRequestText(m).trim()));
  const anchorText = anchor >= 0 ? userRequestText(messages[anchor]).trim() : '';
  const first = anchorText.slice(0, Math.min(limit, 1600));
  let complete = first.length === anchorText.length;
  limit -= first.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (i === anchor) continue;
    const msg = messages[i];
    if (msg.role !== 'user' && msg.role !== 'assistant') continue;
    const text = (msg.role === 'user' ? userRequestText(msg)
      : typeof msg.content === 'string' ? msg.content : '').trim();
    if (!text || (msg.role === 'user' && !isEligibleLatestUserMessageContent(text))) continue;
    const cap = Math.min(2000, limit);
    if (text.length > cap) complete = false;
    if (!cap) break;
    const content = text.length <= cap ? text : cap < 30 ? text.slice(-cap)
      : text.slice(0, Math.floor(cap / 2)) + ' … ' + text.slice(-(Math.ceil(cap / 2) - 3));
    limit -= content.length;
    result.push({role: msg.role, content});
  }
  if (first) result.push({ role: 'user', content: first });
  return { messages: result.reverse(), complete };
}

export function sanitizeConversationPrefix(messages: UnifiedMessage[]): UnifiedMessage[] {
  return messages
    .filter(m => m.role === 'system' || m.role === 'user' || m.role === 'assistant')
    .map(m => {
      if (m.role === 'assistant') {
        // 移除 reasoningContent 和 toolCalls，只保留纯文本内容
        const { reasoningContent, toolCalls, ...rest } = m;
        return rest;
      }
      return m;
    })
    // 过滤掉没有内容的 assistant 消息（纯 tool_calls 的 assistant 消息 content 可能为空）
    .filter(m => m.role !== 'assistant' || (m.content && m.content !== ''));
}

/**
 * 限制单次提取参与的 user/assistant 条数：保留首条实质用户消息 + 最近窗口。
 */
export function clipMessagesForExtraction(msgs: UnifiedMessage[]): UnifiedMessage[] {
  // 游标覆盖整批消息，先按实际可执行分块的容量裁剪，以免丢失最新一轮。
  const max = Math.min(EXTRACTION_MAX_MESSAGES, EXTRACTION_CHUNK_SIZE * EXTRACTION_MAX_CHUNKS_PER_RUN);
  if (msgs.length <= max) return msgs;
  const first = msgs.findIndex(msg => msg.role === 'user' && !!userRequestText(msg).trim());
  if (first < 0 || first >= msgs.length - max) return msgs.slice(-max);
  return [msgs[first], ...msgs.slice(1 - max)];
}
