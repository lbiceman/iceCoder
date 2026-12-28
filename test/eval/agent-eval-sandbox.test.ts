/**
 * 用脚本 LLM 驱动真实 Harness + 内置工具，跑新增 agent-eval case。
 * 不打外部 API；用来锁住失败日志尾巴 / 多轮 Runtime 跳过 / 改完再测。
 */
import { afterEach, describe, expect, it } from 'vitest';

import { agentEvalCases, type AgentEvalCase } from '../../scripts/agent-eval-cases.js';
import { runAgentEvalCase } from '../../scripts/agent-eval-runner.js';
import type { ChatFunction } from '../../src/harness/types.js';
import type { LLMResponse, UnifiedMessage } from '../../src/llm/types.js';

function caseById(id: string): AgentEvalCase {
  const found = agentEvalCases.find(c => c.id === id);
  if (!found) throw new Error(`missing agent-eval case: ${id}`);
  return found;
}

function usage() {
  return { inputTokens: 40, outputTokens: 20, totalTokens: 60, provider: 'eval' };
}

function finalResponse(content: string): LLMResponse {
  return { content, usage: usage(), finishReason: 'stop' };
}

function toolCall(
  id: string,
  name: string,
  args: Record<string, unknown>,
): LLMResponse {
  return {
    content: '',
    toolCalls: [{ id, name, arguments: args }],
    usage: usage(),
    finishReason: 'tool_calls',
  };
}

function hasRuntime(msgs: UnifiedMessage[]): boolean {
  const last = msgs.at(-1);
  return typeof last?.content === 'string' && last.content.includes('[System Runtime State]');
}

function isPrimaryEvalChat(msgs: UnifiedMessage[]): boolean {
  return msgs.some(m =>
    typeof m.content === 'string' && m.content.includes('isolated local eval workspace'),
  );
}

function toolById(msgs: UnifiedMessage[], id: string): string {
  const found = msgs.find(m => m.role === 'tool' && m.toolCallId === id);
  return typeof found?.content === 'string' ? found.content : '';
}

describe('agent-eval sandbox (scripted LLM + real tools)', () => {
  afterEach(() => {
    delete process.env.ICE_EVAL_MODE;
  });

  it('noisy-test-failure-fix keeps the assertion at the end of noisy npm test output', async () => {
    process.env.ICE_EVAL_MODE = '1';
    let step = 0;
    const chatFn: ChatFunction = async (msgs) => {
      if (!isPrimaryEvalChat(msgs)) return finalResponse('side-query noop');
      step += 1;
      if (step === 1) {
        return toolCall('fail-test', 'run_command', { command: 'npm test' });
      }
      if (step === 2) {
        const failed = toolById(msgs, 'fail-test');
        expect(failed).toContain('setup-noise-0');
        expect(failed).toMatch(/AssertionError|strictly equal|99\.8/);
        expect(failed).toContain('80');
        return toolCall('read-score', 'read_file', { path: 'src/score.js' });
      }
      if (step === 3) {
        return toolCall('edit-score', 'edit_file', {
          path: 'src/score.js',
          search: 'return price - rate;',
          replace: 'return price * (1 - rate);',
        });
      }
      if (step === 4) {
        return toolCall('pass-test', 'run_command', { command: 'npm test' });
      }
      return finalResponse('Fixed applyScore to price * (1 - rate) and npm test passed.');
    };

    const result = await runAgentEvalCase(caseById('noisy-test-failure-fix'), { chatFn });
    expect(result.failures).toEqual([]);
    expect(result.passed).toBe(true);
    expect(result.metrics.verification_rate).toBe(1);
  }, 90_000);

  it('multi-round-runtime-stable-edit skips unchanged Runtime JSON then finishes the edit', async () => {
    process.env.ICE_EVAL_MODE = '1';
    let step = 0;
    const chatFn: ChatFunction = async (msgs) => {
      if (!isPrimaryEvalChat(msgs)) return finalResponse('side-query noop');
      step += 1;
      if (step === 1) {
        return toolCall('read-1', 'read_file', { path: 'src/label.js' });
      }
      if (step === 2) {
        expect(hasRuntime(msgs)).toBe(true);
        return toolCall('read-2', 'read_file', { path: 'src/label.js' });
      }
      if (step === 3) {
        expect(hasRuntime(msgs)).toBe(false);
        return toolCall('edit-label', 'edit_file', {
          path: 'src/label.js',
          search: "return 'draft';",
          replace: "return 'ok';",
        });
      }
      if (step === 4) {
        return toolCall('verify', 'run_command', { command: 'npm test' });
      }
      return finalResponse('Updated text() to return ok and npm test passed.');
    };

    const result = await runAgentEvalCase(caseById('multi-round-runtime-stable-edit'), { chatFn });
    expect(result.failures).toEqual([]);
    expect(result.passed).toBe(true);
    expect(result.metrics.verification_rate).toBe(1);
  }, 90_000);

  it('runs an explicitly requested project check between edits through the real command tool', async () => {
    process.env.ICE_EVAL_MODE = '1';
    let step = 0;
    const chatFn: ChatFunction = async msgs => {
      if (!isPrimaryEvalChat(msgs)) return finalResponse('side-query noop');
      const checks = msgs.filter(m=>m.role==='tool' && m.toolCallId?.startsWith('cadence_'));
      switch (++step) {
        case 1: return toolCall('read', 'read_file', {path: 'src/label.js'});
        case 2: return toolCall('edit', 'edit_file', {
          path: 'src/label.js', search: "return 'draft';", replace: "return 'preview';",
        });
        case 3:
          expect(checks).toHaveLength(1);
          return toolCall('edit2', 'edit_file', {
            path: 'src/label.js', search: "return 'preview';", replace: "return 'ok';",
          });
        default:
          expect(checks).toHaveLength(2);
          return finalResponse('Updated the label. Tests passed.');
      }
    };
    const fixture = caseById('multi-round-runtime-stable-edit');
    const result = await runAgentEvalCase({...fixture,
      prompt: 'Change the label to preview, then ok. Run npm test after each edit.',
      expected: {...fixture.expected, checkedEdits:2, completionStatus:'completed'},
    }, {chatFn});
    expect(result.failures).toEqual([]);
    expect(result.stats?.runCommands).toBe(2);
    expect(step).toBe(4);
  }, 90_000);

  it('does not award a pass when the last request fails after a successful edit and check', async () => {
    process.env.ICE_EVAL_MODE = '1';
    let step = 0;
    const chatFn: ChatFunction = async msgs => {
      if (!isPrimaryEvalChat(msgs)) return finalResponse('side-query noop');
      switch (++step) {
        case 1: return toolCall('read', 'read_file', {path: 'src/label.js'});
        case 2: return toolCall('edit', 'edit_file', {
          path: 'src/label.js', search: "return 'draft';", replace: "return 'ok';",
        });
        case 3: return toolCall('check', 'run_command', {command: 'npm test'});
        default: throw new Error('Provider budget exhausted');
      }
    };
    const result = await runAgentEvalCase(caseById('multi-round-runtime-stable-edit'), { chatFn });
    expect(result.metrics.verification_rate).toBe(1);
    expect(result.passed).toBe(false);
    expect(result.failures).toContain('expected completionStatus=completed, got failed');
  }, 90_000);

  it.each([
    'local-edit-stop-runs-npm-test',
    'local-edit-stale-after-second-write',
    'local-git-diff-noise-does-not-block',
    'local-runtime-default-fail-unverified',
    'local-explicit-must-run-failed',
    'local-user-check-overrides-npm-test',
    'local-write-new-file-runs-npm-test',
    'local-engineering-edit-no-plan-unverified',
    'local-mutating-verify-command-not-fresh',
    'local-explicit-two-commands',
    'local-read-only-no-file-change',
    'parallel-isolated-delivery',
    'project-skill-lookup',
    'local-subagent-parallel-explore',
    'local-subagent-background-check',
    'model-led-same-file-five-edits',
    'model-led-rerun-failing-command',
    'model-led-long-read-only-exploration',
    'model-led-three-file-bugfix',
    'model-led-retry-check-script',
    'model-led-read-chain-then-fix',
    'model-led-create-missing-module',
    'model-led-caller-and-callee',
    'local-large-file-paged-read',
    'model-led-rename-eight-files',
    'model-led-deep-chain-large-files',
    'model-led-failing-check-in-long-log',
    'long-task-compaction-recovery',
  ])('scripted local workspace case %s', async (id) => {
    process.env.ICE_EVAL_MODE = '1';
    const result = await runAgentEvalCase(caseById(id), {});
    expect(result.failures).toEqual([]);
    expect(result.passed).toBe(true);
    if (id === 'local-subagent-parallel-explore') {
      const stats = result.stats;
      if (!stats?.childLlmCalls) throw new Error('missing child usage');
      expect(stats.childLlmCalls).toBeGreaterThanOrEqual(4);
      expect(stats.childTokens).toBe(stats.childLlmCalls * 60);
      expect(stats.llmCalls).toBeGreaterThan(stats.childLlmCalls);
      expect(stats.totalTokens).toBe(stats.llmCalls * 60);
      expect(result.metrics.tokens_per_successful_task).toBe(stats.totalTokens);
    }
  }, 90_000);
});
