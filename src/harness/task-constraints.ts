import type { UnifiedMessage } from '../llm/types.js';
import { estimateMessageTokens } from '../llm/token-estimator.js';
import { userRequestText } from './harness-message-utils.js';

// Keep original user messages in chronological order. This makes deletion, replay
// and subsequent corrections work without a second persistent source of truth.
const DIRECTIVE = /禁止|不得|不能|不要|不允许|不准|别再|必须|务必|只(?:能|改|允许|修改|读|用)|保持.{0,30}兼容|改用|修正|纠正|撤销|取消.{0,16}限制|允许.{0,12}(?:提交|推送|修改)|\b(?:must|never|do not|don't|only (?:edit|change|use|modify)|instead of|keep .{0,30}compatible|use .{1,32} instead|no longer)\b/i;
const RESET = /^(?:新任务[：:，,\s]|换个任务|另一个任务|开始新任务|忽略上个任务|new task\b|switch tasks\b)/i;

/** Keep a verbatim window around the last correction in an oversized user turn. */
export function directiveExcerpt(text: string) {
  if (text.length <= 240) return;
  let index = -1;
  for (const match of text.matchAll(new RegExp(DIRECTIVE, 'ig'))) index = match.index;
  if (index < 0) return;
  const start = Math.max(0, index - 64);
  return text.slice(start, start + 240).replace(/\s+/g, ' ').trim();
}

function startsNewTask(msg: UnifiedMessage, text: string) {
  return msg.taskBoundary || RESET.test(text) || String(msg.content).startsWith('[System / Workspace Change]');
}

export function lastTaskBoundary(history: readonly UnifiedMessage[]) {
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg.role === 'user' && startsNewTask(msg, userRequestText(msg).trim())) return i;
  }
  return -1;
}

export function taskConstraints(history: readonly UnifiedMessage[], window: number) {
  const selected = new Set<UnifiedMessage>();
  const seen = new Set<string>();
  let available = Math.min(4096, Math.max(512, Math.floor(window * 0.08)));
  for (let i = history.length - 1; i >= 0; i--) {
    const msg = history[i];
    if (msg.role !== 'user') continue;
    const text = userRequestText(msg).trim();
    if (text && !seen.has(text) && (msg.alsoNote || DIRECTIVE.test(text))) {
      const cost = estimateMessageTokens(msg);
      if (cost <= available) {
        selected.add(msg);
        seen.add(text);
        available -= cost;
      }
    }
    if (startsNewTask(msg, text)) break;
  }
  return selected;
}
