import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SYSTEM_PROMPT } from '../../src/cli/paths.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ContextAssembler } from '../../src/harness/context-assembler.js';
import { fitRequestWindow } from '../../src/harness/request-window.js';
import { userRequestText } from '../../src/harness/harness-message-utils.js';
import { buildToolPlan, formatToolPlan } from '../../src/harness/tool-planner.js';
import type { ToolDefinition, UnifiedMessage } from '../../src/llm/types.js';
import { loadAssembledChatPrompt } from '../../src/prompts/load-chat-prompt.js';
import { PromptAssembler } from '../../src/prompts/prompt-assembler.js';
import { buildTurnContext } from '../../src/prompts/turn-context.js';

const tool = (name: string): ToolDefinition => ({
  name, description: name, parameters: { type: 'object', properties: {} },
});
const writer = {
  id: 'writer', name: '编辑', description: '', prompt: '只润色文稿', createdAt: '', updatedAt: '', tools: [],
};

describe('最终模型请求', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), 'ice-turn-context-')); });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  function config(patch: Partial<Parameters<typeof buildTurnContext>[0]> = {}) {
    return buildTurnContext({
      assembled: new PromptAssembler().assemble({}),
      workspaceRoot: dir, memoryDir: path.join(dir, 'memory'), tools: [tool('read_file')],
      subAgents: false, toolsDisabled: false, ...patch,
    });
  }
  function send(ctx: ContextAssembler, messages: UnifiedMessage[], window = 32000) {
    return fitRequestWindow({
      messages, blocks: [], tools: ctx.getTools(), window, output: 800, calibration: 1,
      sessionContext: ctx.buildDynamicContextMessage(),
    });
  }

  it('新旧默认模板都保留编程助手，显式覆盖和实际工作区生效', async () => {
    vi.stubEnv('ICE_DATA_DIR', dir);
    vi.stubEnv('ICE_SYSTEM_PROMPT_PATH', undefined);
    const file = path.join(dir, 'system-prompt.md');
    const workspaceRoot = path.join(dir, 'checkout');
    const load = () => loadAssembledChatPrompt({ workspaceRoot });
    const legacy = '你是 **iceCoder**，一个拥有跨会话记忆能力的智能助手。\r\n回答使用与用户相同的语言。\r\n';
    for (const template of [legacy, DEFAULT_SYSTEM_PROMPT.replace(/\n/g, '\r\n')]) {
      await writeFile(file, template);
      const base = await load();
      expect(base.systemPrompt).toContain('intelligent coding assistant');
      expect(base.harnessOverlay?.environment?.workingDirectory).toBe(workspaceRoot);
    }
    await writeFile(file, 'custom system');
    expect((await load()).systemPrompt).toBe('custom system');
    await writeFile(file, legacy);
    vi.stubEnv('ICE_SYSTEM_PROMPT_PATH', file);
    expect((await load()).systemPrompt).toBe(legacy.trim());
  });

  it('图文首轮、同角色更新、移除规则、记忆读写与重启恢复都以本轮为准', async () => {
    const project = path.join(dir, 'AGENTS.md');
    const load = async (remember: boolean) => {
      const assembled = await loadAssembledChatPrompt({ workspaceRoot: dir });
      return new ContextAssembler(await config({
        assembled, tools: remember ? [tool('read_file'), tool('remember_project')] : [tool('read_file')],
      }));
    };
    await writeFile(project, 'PROJECT_ALPHA');
    const first = await load(false);
    const image = { type: 'image' as const, imageUrl: 'data:image/png;base64,abc' };
    const blocks = [{ type: 'text' as const, text: '请看截图' }, image];
    const original = first.assembleInitialMessages(blocks);
    const firstWire = send(first, original).normalized;
    expect(firstWire[1].content).toEqual([
      { type: 'text', text: expect.stringContaining('PROJECT_ALPHA') }, image,
    ]);
    expect(userRequestText(firstWire[1])).toBe('请看截图');
    expect(JSON.stringify(firstWire)).toContain('no writable memory tool');
    expect(original[1].content).toEqual(blocks);
    expect(firstWire).toEqual(send(first, original).normalized);

    await writeFile(project, 'PROJECT_BETA');
    const next = await load(true);
    expect(next.buildSystemPrompt()).toBe(first.buildSystemPrompt());
    const history: UnifiedMessage[] = JSON.parse(JSON.stringify(original));
    history.push({ role: 'assistant', content: '已读' }, { role: 'user', content: '请记住这个项目的约定' });
    next.syncSessionPrompt(history);
    const updated = JSON.stringify(send(next, history).normalized);
    expect(updated).toContain('PROJECT_BETA');
    expect(updated).not.toContain('PROJECT_ALPHA');
    expect(updated).toContain('call remember_project once');
    expect(updated).not.toContain('no writable memory tool');
    await rm(project);
    const restored = await load(false);
    const final = JSON.stringify(send(restored, history).normalized);
    expect(final).not.toMatch(/PROJECT_BETA|call remember_project once/);
    expect(final).toContain('no writable memory tool');
    expect(history[1].content).toEqual(blocks);
  });

  it('旧前缀只迁移一次，发送窗口裁剪后仍含最新规则和用户要求', async () => {
    const old = new ContextAssembler({ systemPrompt: 'old', tools: [], userContext: { rule: 'OLD_RULE' } });
    const before = old.assembleInitialMessages('首条原文');
    const current = new ContextAssembler(await config({
      assembled: new PromptAssembler().assemble({ userRules: 'NEW_RULE' }),
    }));
    const history = before.slice();
    current.syncSessionPrompt(history);
    expect(history[1].content).toBe('首条原文');
    expect(before[1].content).toContain('OLD_RULE');
    history.push({ role: 'assistant', content: 'prior'.repeat(8000) }, { role: 'user', content: '最新要求' });
    const reduced = send(current, history, 4096);
    expect(reduced.removed).toBeGreaterThan(0);
    const wire = JSON.stringify(reduced.normalized);
    expect(wire.match(/NEW_RULE/g)).toHaveLength(1);
    expect(wire).toContain('最新要求');
    expect(wire).not.toContain('OLD_RULE');
  });

  it('旧式自定义 system 不与选中角色争夺身份，公共规则仍生效', async () => {
    const assembled = new PromptAssembler().assemble({ customSystemPrompt: 'OLD_IDENTITY' });
    const plain = await config({ assembled });
    expect(plain.systemPrompt).toContain('OLD_IDENTITY');
    expect(plain.systemPrompt).toContain('Do not bypass permissions');
    const writing = await config({ assembled, tools: [], agent: writer });
    expect(writing.systemPrompt).toContain(writer.prompt);
    expect(writing.systemPrompt).toContain('No tools are available');
    expect(writing.systemPrompt).toContain('Do not bypass permissions');
    expect(writing.systemPrompt).not.toMatch(/OLD_IDENTITY|force-push|coding assistant|run_command/);
  });

  it('Shell 协作隔离编程策略，禁用工具时也不注入 MCP 或派工提示', async () => {
    const options = { shellCollabActive: true, subAgents: true, mcpRuntimeContext: { name: 'example' } };
    const shell = await config(options);
    expect(shell.systemPrompt).toContain('Shell Copilot Mode');
    expect(shell.systemPrompt).not.toMatch(/coding assistant|checklist of 3|# Sub-agents/);
    expect(shell.memoryPrompt).toBeUndefined();
    expect(shell.systemContext).toBeUndefined();
    const disabled = await config({ ...options, toolsDisabled: true });
    expect(disabled.tools).toEqual([]);
    expect(disabled.systemPrompt).not.toMatch(/Shell Copilot Mode|# Sub-agents|read_file/);
    expect(disabled.systemContext).toBeUndefined();
  });

  it('工具建议不越过本轮能力，MCP 写入结果不明时要求先核验', async () => {
    const plan = buildToolPlan('修复这个函数');
    expect(formatToolPlan(plan, [tool('read_file')])).not.toMatch(/edit_file|run_command|grep/);
    expect(formatToolPlan(plan, [])).toBe('');
    const ctx = await config({ tools: [tool('mcp_docs_edit')] });
    expect(ctx.systemPrompt).toContain('Never repeat a write unless you know it did not take effect');
    expect(ctx.systemPrompt).not.toContain('# Shell');
  });
});
