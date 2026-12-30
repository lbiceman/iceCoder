import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { AgentSpawner } from '../../../src/harness/agents/agent-spawner.js';
import { EXPLORE_AGENT_TYPE, filterToolsForAgentType } from '../../../src/harness/agents/agent-types.js';
import { Harness } from '../../../src/harness/harness.js';
import type { ChatFunction } from '../../../src/harness/types.js';
import type { LLMResponse, ToolDefinition } from '../../../src/llm/types.js';
import { allowedMcpChoices, registeredDefinition } from '../../../src/mcp/tool-catalog.js';
import { ToolExecutor } from '../../../src/tools/tool-executor.js';
import { ToolRegistry } from '../../../src/tools/tool-registry.js';

const usage = { inputTokens: 10, outputTokens: 4, totalTokens: 14, provider: 'test' };
const done: LLMResponse = { content: 'Reported.', finishReason: 'stop', usage };
function call(name: string, args: Record<string, unknown>): LLMResponse {
  return { content: '', finishReason: 'tool_calls', usage, toolCalls: [{ id: name, name, arguments: args }] };
}

const mixed = registeredDefinition('records', { command: 'test' }, {
  name: 'get_entry', inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['get', 'update'] } } },
}, 'Get entry');

async function delegate(tools: ToolDefinition[], chat: ChatFunction, requests: string[], role = 'general') {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'ice-delegate-'));
  const registry = new ToolRegistry();
  const executed: string[] = [];
  for (const definition of tools) registry.register({ definition, handler: async () => {
    executed.push(definition.name);
    return { success: true, output: 'Found' };
  } });
  const agentSpawner = new AgentSpawner({
    sessionsDir: workspaceRoot, parentSessionId: 'scope', messageId: 'turn', persist: false,
    harnessFactory: (config, executor) => new Harness(config, executor), createLlm: () => ({ chat }),
  });
  try {
    const harness = new Harness({
      agentSpawner, workspaceRoot, sessionId: 'scope', context: { systemPrompt: 'delegate', tools },
      loop: { maxRounds: 5 }, memoryDisabled: true, skipPermissionChecks: true,
    }, new ToolExecutor(registry));
    for (const request of requests) {
      let first = true;
      await harness.run(request, async () => {
        if (!first) return done;
        first = false;
        return call('task', { description: 'entry', subagent_type: role, prompt: 'Handle the entry.' });
      });
    }
    return executed;
  } finally {
    agentSpawner.dispose();
    await rm(workspaceRoot, { recursive: true, force: true });
  }
}

it('preserves parent MCP restrictions even if the worker prompt omitted them, without affecting the next run', async () => {
  const seen: unknown[] = [];
  const executed = await delegate([mixed], async (messages, { tools }) => {
    if (messages.some(m => m.role === 'tool')) return done;
    seen.push(tools.find(t => t.name === mixed.name)?.parameters.properties?.action.enum);
    return call(mixed.name, { action: 'update' });
  }, ['只读查看远程数据', '更新远程数据']);
  expect(seen).toEqual([['get'], ['get', 'update']]);
  expect(executed).toEqual([mixed.name]);
});

it('honors write and destructive annotations and limits mixed operations for read-only agents', () => {
  const unsafe = [{ readOnlyHint: false }, { readOnlyHint: true, destructiveHint: true }].map((annotations, i) =>
    registeredDefinition('records', { command: 'test' }, {
      name: 'get_record_' + i, annotations, inputSchema: { type: 'object' },
    }, 'Get record'));
  const tools = filterToolsForAgentType(EXPLORE_AGENT_TYPE, [...unsafe, mixed]);
  expect(tools.map(t => t.name)).toEqual([mixed.name]);
  expect(allowedMcpChoices(tools[0], { action: 'get' })).toBe(true);
  expect(allowedMcpChoices(tools[0], { action: 'update' })).toBe(false);
  expect(allowedMcpChoices(tools[0], {})).toBe(false);
});

it('lets an explorer search its deferred catalog and invoke the selected read operation', async () => {
  const catalog = Array.from({ length: 24 }, (_, i) => registeredDefinition('records', { command: 'test' }, {
    name: 'get_entry_' + i, annotations: { readOnlyHint: true }, inputSchema: { type: 'object' },
  }, 'Get entry ' + i));
  const target = catalog.at(-1)!.name;
  const seen: string[][] = [];
  const executed = await delegate(catalog, async (_, { tools }) => {
    seen.push(tools.map(tool => tool.name));
    if (seen.length === 1) return call('search_mcp_tools', { query: target });
    return seen.length === 2 ? call(target, {}) : done;
  }, ['只读查看远程数据'], 'explore');
  expect(seen[0]).toContain('search_mcp_tools');
  expect(seen[0]).not.toContain(target);
  expect(seen[1]).toContain(target);
  expect(executed).toEqual([target]);
});
