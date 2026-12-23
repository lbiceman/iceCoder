import { describe, expect, it } from 'vitest';
import { scheduledTaskLlmSucceeded } from '../../src/session/scheduled-task-events.js';

describe('scheduledTaskLlmSucceeded', () => {
  it('只接受正常完成的回复，停止和未验收状态不报成功', () => {
    expect(scheduledTaskLlmSucceeded('model_done', '完成', 'completed')).toBe(true);
    for (const reason of ['timeout', 'max_rounds', 'circuit_breaker', 'completion_failed', 'completion_paused', 'user_abort', 'token_budget'] as const) {
      expect(scheduledTaskLlmSucceeded(reason, '已完成')).toBe(false);
    }
    for (const status of ['completed_unverified', 'failed', 'paused']) {
      expect(scheduledTaskLlmSucceeded('model_done', '已完成', status)).toBe(false);
    }
  });

  it('没有正文不算成功，正常收口也不例外', () => {
    expect(scheduledTaskLlmSucceeded('model_done', undefined)).toBe(false);
    expect(scheduledTaskLlmSucceeded('model_done', '  ')).toBe(false);
    expect(scheduledTaskLlmSucceeded('completion_paused', undefined)).toBe(false);
    expect(scheduledTaskLlmSucceeded('completion_failed', '  ')).toBe(false);
    expect(scheduledTaskLlmSucceeded('user_checkpoint', undefined)).toBe(false);
    expect(scheduledTaskLlmSucceeded('timeout', undefined)).toBe(false);
  });

  it('调用出错不算成功，即使带了错误文本', () => {
    expect(scheduledTaskLlmSucceeded('error', 'LLM 调用错误: invalid api key')).toBe(false);
    expect(scheduledTaskLlmSucceeded(undefined, '半截回复')).toBe(false);
  });
});
