import { describe, expect, it } from 'vitest';
import type { AgentProfile } from '../../src/agents/agent-profile.js';
import { Harness } from '../../src/harness/harness.js';
import type { ToolDefinition, UnifiedMessage } from '../../src/llm/types.js';
import { annotateContextForActiveAgent, applyAgentPrompt } from '../../src/prompts/agent-prompt.js';
import { PromptAssembler } from '../../src/prompts/prompt-assembler.js';
import { ToolExecutor } from '../../src/tools/tool-executor.js';
import { ToolRegistry } from '../../src/tools/tool-registry.js';

const writer: AgentProfile = {
  id: 'writer', name: '编辑', prompt: '专注于中文润色。', tools: [],
  description: '', createdAt: '', updatedAt: '',
};

async function turn(agent: AgentProfile | null, history?: UnifiedMessage[]) {
  const names = agent?.tools ?? ['read_file'];
  const tools: ToolDefinition[] = names.map(name => ({
    name, description: name, parameters: { type: 'object', properties: {} },
  }));
  const base = new PromptAssembler().assemble({ toolNames: names });
  const { systemPrompt } = applyAgentPrompt(base, agent);
  const guidance = { project_instructions: '项目约定' };
  const harness = new Harness({
    context: {
      systemPrompt, tools, refreshPromptOnResume: true,
      userContext: agent ? annotateContextForActiveAgent(guidance) : guidance,
    },
    loop: { maxRounds: 2 },
    memoryDisabled: true,
  }, new ToolExecutor(new ToolRegistry()));
  let sent: UnifiedMessage[] = [];
  let offered: string[] = [];
  const result = await harness.run('你现在的职责是什么？', async (messages, opts) => {
    sent = messages;
    offered = opts.tools.map(tool => tool.name);
    return {
      content: '已回答。',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, provider: 'test' },
      finishReason: 'stop',
    };
  }, undefined, history);
  expect(offered).toEqual(names);
  expect(sent.filter(m => m.role === 'system').map(m => m.content)).toEqual([systemPrompt]);
  expect(JSON.stringify(sent)).toContain('项目约定');
  expect(JSON.stringify(sent).includes('cannot expand that role')).toBe(!!agent);
  expect(JSON.stringify(result.messages)).not.toContain('项目约定');
  expect(result.messages[0]).toMatchObject({ role: 'system', content: systemPrompt });
  return result.messages;
}

describe('会话主角色', () => {
  it('默认编程，续聊可切换、编辑和退出角色，工具与提示词同步变化', async () => {
    const coding = await turn(null);
    expect(coding[0].content).toContain('intelligent coding assistant');
    const writing = await turn(writer, coding);
    expect(writing[0].content).toContain(writer.prompt);
    expect(writing[1].content).not.toContain('cannot expand that role');
    expect(writing[1].content).toContain('你现在的职责是什么？');
    expect(coding[1].content).not.toContain('cannot expand that role');
    expect(coding[0].content).toContain('intelligent coding assistant');
    const updated = await turn({ ...writer, prompt: '只校对错字。' }, writing);
    const reading = await turn({
      ...writer, id: 'reader', name: '阅读', prompt: '提炼文档要点。', tools: ['open_file'],
    }, JSON.parse(JSON.stringify(updated)));
    const restored = await turn(null, reading);
    expect(restored[0].content).toEqual(coding[0].content);
    expect(restored[1].content).toEqual(coding[1].content);
    expect(restored.filter(m => m.role === 'assistant' && m.content === '已回答。')).toHaveLength(5);
  });

  it('文件浏览产生的旧历史可能没有 system，首次对话仍应应用当前角色', async () => {
    const history: UnifiedMessage[] = [
      { role: 'user', content: '~open' }, { role: 'assistant', content: '文件列表' },
    ];
    const resumed = await turn(writer, history);
    expect(resumed.slice(1, 3)).toMatchObject(history);
  });
});
