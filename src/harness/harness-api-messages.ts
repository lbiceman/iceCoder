import type { UnifiedMessage } from '../llm/types.js';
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
  /** 本轮稳定的工作区、角色说明和记忆。每次裁剪之后重新附加并纳入预算。 */
  sessionContext?: string | null;
  blocks?: string[];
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
  appendEphemeral(view, ephemeral);

  const wire = view.map((m) => ({
    ...m,
    content: m.apiSealedContent ?? m.content,
  }));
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
