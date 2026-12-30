/** Opt-in low-token pass over the fixtures without scripted turns. No user workspaces or history. */
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { shapeToolResult } from '../src/harness/tool-result-budget.js';
import { estimateMessagesTokens, estimateToolsTokens } from '../src/llm/token-estimator.js';
import { agentEvalCases } from './agent-eval-cases.js';
import type { ChatFunction } from '../src/harness/types.js';
import type { UnifiedMessage, ToolDefinition } from '../src/llm/types.js';

const args = process.argv.slice(2);
const option = (name: string) => args.find(a => a.startsWith('--' + name + '='))?.slice(name.length + 3);
const provider = option('provider');
const model = option('model');
const limit = Number(option('tokens') ?? 90000);
const caseLimit = Number(option('case-tokens') ?? 24000);
const ids = option('cases')?.split(',');
const cases = agentEvalCases.filter(c => !c.scriptedTurns && (!ids || ids.includes(c.id)));
if (!args.includes('--live') || !provider || !model || !cases.length || (ids && ids.length !== cases.length)
    || !Number.isSafeInteger(caseLimit) || caseLimit < 1000 || caseLimit > 50000
    || !Number.isSafeInteger(limit) || limit < 1000 || limit > 250000) {
  throw new Error('Use --live --provider=ID --model=NAME [--tokens=90000] [--case-tokens=24000] [--cases=id,id]');
}

// Limit repeated logs in API requests without changing the receipts, the judge
// or the sealed history. Use the same diagnostic sampler as the normal runtime.
function compactCommands(messages: UnifiedMessage[]) {
  const commands = new Set(messages.flatMap(m => m.toolCalls ?? [])
    .filter(call => call.name === 'run_command').map(call => call.id));
  const isCommand = (message: UnifiedMessage) => message.role === 'tool' &&
    (message.toolResultMeta?.toolName === 'run_command' || commands.has(message.toolCallId ?? ''));
  let last = messages.length - 1;
  while (last >= 0 && !isCommand(messages[last])) last--;
  return messages.map((message, index) => {
    if (!isCommand(message)) return message;
    const output = message.apiSealedContent ?? message.content;
    // Preserve the newest diagnostic. Repeated old logs quickly dominate
    // the input cost on long runs, even when the model has finished editing.
    const capChars = index === last ? 800 : 320;
    if (typeof output !== 'string' || output.length <= capChars) return message;
    const { view } = shapeToolResult({
      output, toolName: 'run_command', budget: { cls: 'command', capChars, source: 'chars' },
    });
    return { ...message, content:view, apiSealedContent:view };
  });
}

// Only the model-facing schemas and views are shortened. The same Harness, tool handlers,
// workspace fixtures, independent judge and pass/fail criteria run in both modes.
function smallTools(tools: ToolDefinition[], commands: string[], delegate: boolean) {
  const shapes: Record<string, [string, string, string]> = {
    read_file: ['Read a relative file, optional 1-based lines.', 'path', 'offset limit'],
    edit_file: ['Replace exact text after reading the file.', 'path search replace', ''],
    glob: ['List matching project paths.', 'pattern', ''],
    grep: ['Find text. Use output_mode=content and context_lines=0 for matching lines.', 'pattern', 'path glob output_mode context_lines'],
  };
  if (commands.length) shapes.run_command = ['Run a fixture check.', 'command', ''];
  if (delegate) shapes.task = ['Delegate and wait for a general agent.', 'description prompt subagent_type', ''];
  return tools.filter(t => Object.hasOwn(shapes,t.name)).map(({name}) => {
    const [description, fields, extras] = shapes[name];
    const properties = Object.fromEntries((fields + ' ' + extras).trim().split(' ').map(field => [
      field, field === 'command' ? {type:'string', enum:commands}
        : field === 'subagent_type' ? {type:'string', enum:['general']}
        : {type: ['offset','limit','context_lines'].includes(field) ? 'integer' : 'string'},
    ]));
    return {name, description, parameters:{type:'object', properties, required:fields.split(' ')}};
  });
}

const config = process.env.ICE_CONFIG_PATH;
if (!config) throw new Error('Set ICE_CONFIG_PATH for this evaluation process.');
const scratch = await mkdtemp(path.join(tmpdir(), 'ice-compact-eval-'));
process.env.ICE_EVAL_MODE = '1';
process.env.ICE_DATA_DIR = scratch;
for (const key of ['CONFIG_PATH','SESSIONS_DIR','MEMORY_DIR','USER_MEMORY_DIR','MCP_CONFIG_PATH','TOKEN_USAGE_LOG']) {
  delete process.env['ICE_' + key];
}
try {
  const { initializeLLMAdapter, loadConfig } = await import('../src/cli/bootstrap.js');
  const { runAgentEvalCase } = await import('./agent-eval-runner.js');
  const selected = (await loadConfig(config)).find(p => p.id === provider);
  if (!selected?.apiKey) throw new Error('No configured evaluation provider');
  const adapter = initializeLLMAdapter([{...selected, modelName:model, activeModelName:model, isDefault:true}]);
  let input = 0, output = 0;
  let tokens = 0, calls = 0, passed = 0, attempted = 0, completedWithFailures = 0, cached = 0;
  let stop = '';
  for (const fixture of cases) {
    if (stop || tokens >= limit) break;
    const commands = [...fixture.verifyCommands];
    if (fixture.prompt.includes('node noisy.js')) commands.push('node noisy.js');
    const before = tokens;
    let caseBudgetHit = false;
    const chatFn: ChatFunction = async (messages, options) => {
      if (tokens >= limit) stop = 'token threshold';
      if (stop || tokens - before >= caseLimit) throw new Error('Evaluation budget reached');
      const tools = smallTools(options.tools, commands, !!fixture.subAgents && !options.agentId);
      const view = compactCommands(messages);
      const estimate = estimateMessagesTokens(view) + estimateToolsTokens(tools) + 512;
      if (tokens + estimate > limit) stop = 'token threshold';
      if (stop || tokens - before + estimate > caseLimit) {
        caseBudgetHit = true;
        throw Error('Evaluation budget reached');
      }
      const deadline = AbortSignal.timeout(45000);
      const response = await adapter.chat(view, {
        ...options, tools, maxTokens: Math.min(options.maxTokens ?? 512, 512), skipRetry:true, requestTimeoutMs:45000,
        signal:options.signal ? AbortSignal.any([options.signal,deadline]) : deadline,
      }).catch((error: unknown) => {
        stop = 'provider ' + (String(error).match(/\b[45]\d\d\b/)?.[0] ?? 'unavailable');
        throw Error(stop);
      });
      calls++;
      input += response.usage.inputTokens;
      output += response.usage.outputTokens;
      tokens = input + output;
      cached += response.usage.cacheReadTokens ?? 0;
      if (!response.usage.totalTokens) stop = 'missing usage';
      for (const call of response.toolCalls ?? []) {
        const shape = tools.find(t => t.name === call.name);
        if (!shape) throw Error('Unavailable evaluation tool');
        const keys = Object.keys(shape.parameters.properties);
        const values = Object.fromEntries(Object.entries(call.arguments).filter(([key]) => keys.includes(key)));
        if (call.name === 'run_command' && !commands.includes(values.command)) throw Error('Unexpected command');
        if (call.name === 'task' && values.subagent_type !== 'general') throw Error('Unexpected delegation');
        for (const key of ['path','glob', ...(call.name === 'glob' ? ['pattern'] : [])]) {
          const value = values[key];
          if (value && (typeof value !== 'string' || path.isAbsolute(value) || value.split(/[\\/]/).includes('..'))) {
            throw Error('Expected project-relative paths');
          }
        }
        call.arguments = values;
      }
      return response;
    };
    const result = await runAgentEvalCase(fixture, {
      chatFn, tokenBudget: Math.min(limit - before, caseLimit),
      modelTools: tools => smallTools(tools, commands, !!fixture.subAgents),
    });
    const snapshot = createHash('sha256').update(JSON.stringify(fixture)).digest('hex').slice(0,16);
    attempted++;
    const accepted = result.passed && !caseBudgetHit && !stop;
    if (accepted) passed++;
    if (!accepted && result.stats?.completionStatus === 'completed') completedWithFailures++;
    const failures = [...result.failures];
    if (caseBudgetHit || stop) failures.push(stop || 'case token threshold');
    console.log('[case]', JSON.stringify({ model, id:fixture.id, snapshot, passed:accepted,
      failures, stats:result.stats, tokens:tokens-before, caseBudgetHit }));
  }
  console.log('[summary]', JSON.stringify({model, selected:cases.length, attempted, passed, completedWithFailures,
    calls, tokens, input, output, cached, stop:stop || (attempted < cases.length ? 'token threshold' : '')}));
  if (passed !== cases.length) process.exitCode = 1;
} finally { await rm(scratch,{recursive:true,force:true,maxRetries:5}); }
