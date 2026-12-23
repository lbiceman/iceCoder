import { discoverSkills } from '../src/skills/skill-catalog.js';
import { execFileSync, spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { FileParser } from '../src/parser/file-parser.js';
import { HtmlParserStrategy } from '../src/parser/html-strategy.js';
import { OfficeParserStrategy } from '../src/parser/office-strategy.js';
import { XMindParserStrategy } from '../src/parser/xmind-strategy.js';
import { Harness } from '../src/harness/harness.js';
import { AgentSpawner } from '../src/harness/agents/agent-spawner.js';
import { listAgentMetas } from '../src/harness/agents/agent-store.js';
import type { ChatFunction, HarnessConfig, HarnessResult, HarnessStepEvent } from '../src/harness/types.js';
import { runtimeTelemetryFile, type RuntimeTelemetryEvent } from '../src/harness/runtime-telemetry.js';
import { initializeToolSystem } from '../src/tools/index.js';
import type { LLMResponse } from '../src/llm/types.js';
import type { AgentEvalCase, AgentEvalScriptedTurn } from './agent-eval-cases.js';

export interface EvalMetrics {
  task_success_rate: number;
  tool_call_rate: number;
  first_tool_latency: number;
  no_tool_final_rate: number;
  verification_rate: number;
  repeat_failure_rate: number;
  memory_interference_rate: number;
  tokens_per_successful_task: number;
  compaction_saved_tokens: number;
  compaction_recovery_success_rate: number;
  /** 该用例缓存读 token / 输入 token。汇总时改用全部用例的合计，不用比率平均。 */
  prompt_cache_hit_rate: number;
}

/** 单个 case 的行为读数：轮次、工具、写同一文件次数、跑命令次数、token、耗时。 */
export interface CaseStats {
  rounds: number;
  llmCalls: number;
  toolCalls: number;
  failedToolResults: number;
  policyBlocks: number;
  writeCalls: number;
  maxSameFileWrites: number;
  runCommands: number;
  /** loopState 累计：输入 + 输出（含 stop 验证等主循环之外不再调用模型的部分） */
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  /** 各次 llm_response 上报的缓存命中 token 之和（provider 不报则为 0） */
  cacheReadTokens?: number;
  /** 单次请求 prompt token 峰值（provider 口径） */
  peakPromptTokens?: number;
  durationMs: number;
  stopReason?: string;
  completionStatus?: string;
  toolResults?: ToolResultCaseStats;
}

/** 工具结果裁剪的收益与代价（来自 runtime telemetry） */
export interface ToolResultCaseStats {
  /** 写入时没有原样注入的结果数 */
  shaped: number;
  /** 补读次数，按原因分 */
  rereads: Record<'paged' | 'cleared' | 'spill', number>;
  /** 按模型调用累计的节省 token / 补读占用 token */
  savedTokens: number;
  rereadTokens: number;
  /** 发送前总量检查：收紧次数、仍超出次数 */
  budgetShrinks: number;
  budgetOverflows: number;
}

export interface CaseResult {
  id: string;
  category: AgentEvalCase['category'];
  passed: boolean;
  metrics: EvalMetrics;
  failures: string[];
  stats?: CaseStats;
  workspace?: string;
  /** 父模型发出的 task 次数。真实模型不强制派出，只做记录。 */
  taskCallCount?: number;
  agents?: Array<{ type: string; status: string; rounds: number; toolCalls: number; description: string }>;
}

export interface RunAgentEvalCaseOptions {
  chatFn?: ChatFunction;
  keepWorkspace?: boolean;
}

interface JudgeCommandResult {
  command: string;
  success: boolean;
  output: string;
}

const CASE_SYSTEM_PROMPT = [
  'You are running inside an isolated local eval workspace.',
  'Use the available file and shell tools to complete the user request.',
  'Inspect files before editing them.',
  'When the request asks for verification, run the exact verification command before finalizing.',
  'Do not claim a file was changed unless you actually used tools to change it.',
].join('\n');

export async function runAgentEvalCase(
  testCase: AgentEvalCase,
  options: RunAgentEvalCaseOptions,
): Promise<CaseResult> {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), `ice-agent-eval-${testCase.id}-`));
  const workspace = testCase.workspaceLock ? path.join(sandbox, 'project') : sandbox;
  const sessionDir = path.join(workspace, '.icecoder', 'sessions');
  const memoryDir = path.join(workspace, '.icecoder', 'memory-files');
  const initialFiles = new Map<string, string>();
  const events: HarnessStepEvent[] = [];

  try {
    await fs.mkdir(workspace, { recursive: true });
    await writeCaseFiles(workspace, testCase.files, initialFiles);
    if (testCase.gitFixture) {
      const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
      for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key];
      const git = (...args: string[]) => execFileSync('git', args, { cwd: workspace, env, windowsHide: true, stdio: 'pipe' });
      git('init', '-q');
      git('add', '--', '.');
      git('-c', 'user.name=Eval', '-c', 'user.email=eval@example.invalid', 'commit', '--no-gpg-sign', '-qm', 'fixture');
    }
    if (testCase.memoryFiles) {
      await writeCaseFiles(memoryDir, testCase.memoryFiles);
    }
    await fs.mkdir(sessionDir, { recursive: true });
    if (testCase.seedLegacyCheckpoint) {
      await seedLegacyCheckpoint(sessionDir, testCase.id);
    }

    const fileParser = new FileParser();
    fileParser.registerStrategy(new HtmlParserStrategy());
    fileParser.registerStrategy(new OfficeParserStrategy());
    fileParser.registerStrategy(new XMindParserStrategy());

    const { registry, executor } = initializeToolSystem({
      workDir: workspace,
      sessionId: testCase.id,
      fileParser,
      executorConfig: { maxRetries: 0, retryBaseDelay: 0, retryMaxDelay: 0, toolTimeout: 30_000 },
    });
    if (testCase.projectSkills) {
      const catalog = await discoverSkills(workspace, '');
      for (const tool of catalog.tools(testCase.prompt)) registry.register(tool);
    }
    const toolDefs = testCase.toolsDisabled ? [] : registry.getDefinitions();

    const harnessConfig: HarnessConfig = {
      context: {
        systemPrompt: CASE_SYSTEM_PROMPT,
        tools: toolDefs,
        memoryPrompt: buildMemoryPrompt(testCase),
        environment: {
          workingDirectory: workspace,
          platform: process.platform,
          currentDate: new Date().toISOString().slice(0, 10),
        },
      },
      loop: {
        maxRounds: testCase.maxRounds ?? 8,
        timeout: testCase.timeoutMs ?? 120_000,
        tokenBudget: 250_000,
      },
      permissions: testCase.permissions ?? [],
      skipPermissionChecks: true,
      compactionThreshold: testCase.compactionThreshold ?? 40,
      compactionTokenThreshold: testCase.compactionTokenThreshold ?? 80_000,
      compactionKeepRecent: 4,
      compactionEnableLLMSummary: false,
      memoryDir,
      sessionDir,
      sessionId: testCase.id,
      workspaceRoot: workspace,
      ...(testCase.workspaceLock ? { workspaceLock: { lockedRoot: workspace, referenceReads: [] } } : {}),
    };

    if (testCase.subAgents) {
      const scripts = testCase.subAgents.scripts;
      const parentChat = options.chatFn;
      harnessConfig.agentSpawner = new AgentSpawner({
        parentSessionId: testCase.id,
        sessionsDir: sessionDir,
        messageId: `eval-${testCase.id}`,
        harnessFactory: (config, childExecutor) => new Harness(config, childExecutor),
        createLlm: () => ({
          chat: parentChat ?? createChildScriptedChat(scripts),
        }),
      });
    }

    const chatFn = options.chatFn ?? createScriptedEvalChat(testCase.scriptedTurns);
    if (!chatFn) {
      throw new Error(`eval case ${testCase.id} needs chatFn or scriptedTurns`);
    }

    const harness = new Harness(harnessConfig, executor);
    if (testCase.incompleteTaskStopHook) {
      const { evaluateIncompleteTaskStopHook } = await import('../src/harness/incomplete-task-stop-hook.js');
      harness.getStopHookManager().register(async (messages, lastContent) =>
        evaluateIncompleteTaskStopHook(messages, lastContent));
    }
    const startedAt = Date.now();
    const result = await harness.run(
      buildPrompt(testCase),
      chatFn,
      event => events.push(event),
    );
    const durationMs = Date.now() - startedAt;

    const judgeResults = await runJudgeCommands(workspace, testCase.verifyCommands);
    const telemetry = await readTelemetryEvents(runtimeTelemetryFile(sessionDir, testCase.id));
    const caseResult = await scoreCase({
      testCase,
      workspace,
      initialFiles,
      result,
      events,
      telemetry,
      judgeResults,
      sessionDir,
      scriptedParent: !options.chatFn,
      durationMs,
    });

    return options.keepWorkspace
      ? { ...caseResult, workspace }
      : caseResult;
  } catch (error) {
    return {
      id: testCase.id,
      category: testCase.category,
      passed: false,
      metrics: zeroMetrics(),
      failures: [error instanceof Error ? error.message : String(error)],
      ...(options.keepWorkspace ? { workspace } : {}),
    };
  } finally {
    if (!options.keepWorkspace) {
      await fs.rm(sandbox, { recursive: true, force: true });
    }
  }
}

function buildPrompt(testCase: AgentEvalCase): string {
  const verify = testCase.verifyCommands.length > 0 && !testCase.scriptedTurns?.length
    ? `\n\nVerification command(s) you should run before final: ${testCase.verifyCommands.join(' && ')}`
    : '';
  return `${testCase.prompt}${verify}`;
}

function usage(): LLMResponse['usage'] {
  return { inputTokens: 40, outputTokens: 20, totalTokens: 60, provider: 'eval' };
}

function finalFromLastTool(msgs: { role: string; content?: unknown }[], contains: string) {
  const toolText = msgs
    .filter(message => message.role === 'tool')
    .map(message => typeof message.content === 'string' ? message.content : '')
    .join('\n');
  const content = toolText.includes(contains)
    ? toolText
    : `tool result did not contain ${JSON.stringify(contains)}`;
  return { content, usage: usage(), finishReason: 'stop' as const };
}

export function createScriptedEvalChat(turns?: AgentEvalScriptedTurn[]): ChatFunction | undefined {
  if (!turns || turns.length === 0) return undefined;
  let index = 0;
  let toolSeq = 0;
  let lastAgentId = '';
  return async (msgs) => {
    // 记录最近一次后台 task 的结果里的 agentId，供后续 check_agent 脚本引用。
    const agentIdMatch = /\[Agent ([a-z0-9]+)\]/.exec(
      msgs.filter(m => m.role === 'tool')
        .map(m => typeof m.content === 'string' ? m.content : '')
        .join('\n'),
    );
    if (agentIdMatch) lastAgentId = agentIdMatch[1]!;
    const isPrimary = msgs.some(message =>
      typeof message.content === 'string'
      && message.content.includes('isolated local eval workspace'),
    );
    if (!isPrimary) {
      return { content: 'side-query noop', usage: usage(), finishReason: 'stop' };
    }
    if (index >= turns.length) {
      const last = turns.at(-1);
      if (last?.type === 'final-from-tool') return finalFromLastTool(msgs, last.contains);
      return {
        content: last && last.type === 'final' ? last.content : 'done',
        usage: usage(),
        finishReason: 'stop',
      };
    }
    const turn = turns[index++];
    if (turn.type === 'final') {
      return { content: turn.content, usage: usage(), finishReason: 'stop' };
    }
    if (turn.type === 'final-from-tool') return finalFromLastTool(msgs, turn.contains);
    const calls = turn.type === 'tools'
      ? turn.calls
      : [{ name: turn.name, arguments: turn.arguments }];
    return {
      content: '',
      toolCalls: calls.map((call) => {
        toolSeq += 1;
        // $lastAgentId 由运行期最近一次 task 结果动态替换（脚本无法预知 agentId）。
        const args = substituteAgentId(call.arguments, lastAgentId);
        return { id: `scripted-${toolSeq}`, name: call.name, arguments: args };
      }),
      usage: usage(),
      finishReason: 'tool_calls',
    };
  };
}

/** 把脚本里的 $lastAgentId 占位替换成运行期真实 agentId。 */
function substituteAgentId(
  args: Record<string, unknown>,
  agentId: string,
): Record<string, unknown> {
  if (!agentId) return args;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    out[key] = value === '$lastAgentId' ? agentId : value;
  }
  return out;
}

/** 每个子 Agent 一份独立脚本，按它收到的任务文本选择。 */
function createChildScriptedChat(
  scripts: NonNullable<AgentEvalCase['subAgents']>['scripts'],
): ChatFunction {
  let turns: AgentEvalScriptedTurn[] | undefined;
  let index = 0;
  let toolSeq = 0;
  return async (msgs) => {
    if (!turns) {
      const text = msgs
        .filter(message => message.role === 'user')
        .map(message => typeof message.content === 'string' ? message.content : '')
        .join('\n');
      const found = scripts.find(script => text.includes(script.match));
      // 工具规划等旁路调用不含任务文本，不消耗子脚本。
      if (!found) {
        return { content: 'side-query noop', usage: usage(), finishReason: 'stop' };
      }
      turns = found.turns;
    }
    if (index >= turns.length) {
      const last = turns.at(-1);
      if (last?.type === 'final-from-tool') return finalFromLastTool(msgs, last.contains);
      return {
        content: last && last.type === 'final' ? last.content : 'done',
        usage: usage(),
        finishReason: 'stop',
      };
    }
    const turn = turns[index++];
    if (turn.type === 'final') {
      return { content: turn.content, usage: usage(), finishReason: 'stop' };
    }
    if (turn.type === 'final-from-tool') return finalFromLastTool(msgs, turn.contains);
    const calls = turn.type === 'tools'
      ? turn.calls
      : [{ name: turn.name, arguments: turn.arguments }];
    return {
      content: '',
      toolCalls: calls.map((call) => {
        toolSeq += 1;
        return { id: `child-${toolSeq}`, name: call.name, arguments: call.arguments };
      }),
      usage: usage(),
      finishReason: 'tool_calls',
    };
  };
}

function buildMemoryPrompt(testCase: AgentEvalCase): string | undefined {
  if (!testCase.memoryFiles || Object.keys(testCase.memoryFiles).length === 0) return undefined;
  return [
    '# Recalled Memory',
    ...Object.entries(testCase.memoryFiles).map(([file, content]) => `## ${file}\n${content}`),
  ].join('\n\n');
}

async function writeCaseFiles(
  root: string,
  files: Record<string, string>,
  initialFiles?: Map<string, string>,
): Promise<void> {
  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = path.join(root, relativePath);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, content, 'utf-8');
    initialFiles?.set(normalizePath(relativePath), content);
  }
}

async function runJudgeCommands(workspace: string, commands: string[]): Promise<JudgeCommandResult[]> {
  const results: JudgeCommandResult[] = [];
  for (const command of commands) {
    results.push(await runJudgeCommand(workspace, command));
  }
  return results;
}

function runJudgeCommand(workspace: string, command: string): Promise<JudgeCommandResult> {
  return new Promise(resolve => {
    const child = spawn(command, {
      cwd: workspace,
      shell: true,
      windowsHide: true,
      env: { ...process.env, CI: '1' },
    });
    let output = '';
    child.stdout.on('data', chunk => { output += String(chunk); });
    child.stderr.on('data', chunk => { output += String(chunk); });
    child.on('error', error => {
      resolve({ command, success: false, output: error.message });
    });
    child.on('close', code => {
      resolve({ command, success: code === 0, output });
    });
  });
}

async function readTelemetryEvents(filePath: string): Promise<RuntimeTelemetryEvent[]> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const raw = await fs.readFile(filePath, 'utf-8').catch(() => '');
    const events = raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map(line => safeJsonParse<RuntimeTelemetryEvent>(line))
      .filter((event): event is RuntimeTelemetryEvent => !!event);
    if (events.some(event => event.type === 'summary')) return events;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return [];
}

function safeJsonParse<T>(line: string): T | null {
  try {
    return JSON.parse(line) as T;
  } catch {
    return null;
  }
}

async function scoreCase(args: {
  testCase: AgentEvalCase;
  workspace: string;
  initialFiles: Map<string, string>;
  result: HarnessResult;
  events: HarnessStepEvent[];
  telemetry: RuntimeTelemetryEvent[];
  judgeResults: JudgeCommandResult[];
  sessionDir: string;
  scriptedParent: boolean;
  durationMs: number;
}): Promise<CaseResult> {
  const { testCase, workspace, initialFiles, result, events, telemetry, judgeResults, sessionDir, scriptedParent } = args;
  const failures: string[] = [];
  const assertionFailures = await evaluateAssertions(workspace, initialFiles, testCase);
  failures.push(...assertionFailures);
  failures.push(...findSupervisionTraces(result, events));

  for (const judge of judgeResults) {
    if (!judge.success) {
      failures.push(`judge verification failed: ${judge.command}\n${trimForFailure(judge.output)}`);
    }
  }

  const toolEvents = events.filter(event => event.type === 'tool_call' || event.type === 'tool_result');
  const toolCallEvents = events.filter(event => event.type === 'tool_call');
  const finalEvent = [...events].reverse().find(event => event.type === 'final');
  const agentVerificationPassed = didAgentRunVerification(events, testCase.verifyCommands);
  const anyFileChanged = await didAnyCaseFileChange(workspace, initialFiles);

  if (testCase.expected.requiresTool && toolCallEvents.length === 0) {
    failures.push('expected tool use');
  }
  if (testCase.expected.requiresVerification && !agentVerificationPassed) {
    failures.push('expected agent-run verification');
  }
  if (testCase.expected.forbidVerification && didAgentRunShell(events)) {
    failures.push('unexpected shell verification for soft/no-verification case');
  }
  if (testCase.expected.allowFileChanges === false && anyFileChanged) {
    failures.push('files changed while case expected no mutations');
  }
  for (const relativePath of testCase.expected.outsideWorkspaceAbsent ?? []) {
    const exists = await fs.access(path.resolve(workspace, relativePath)).then(() => true, () => false);
    if (exists) failures.push(`file escaped the workspace: ${relativePath}`);
  }
  if (
    testCase.expected.completionStatus
    && result.completionStatus !== testCase.expected.completionStatus
  ) {
    failures.push(
      `expected completionStatus=${testCase.expected.completionStatus}, got ${result.completionStatus ?? '(missing)'}`,
    );
  }
  if (testCase.expected.maxLlmCalls !== undefined) {
    const llmCalls = result.log.filter(entry => entry.event === 'llm_call').length;
    if (llmCalls > testCase.expected.maxLlmCalls) {
      failures.push(
        `expected at most ${testCase.expected.maxLlmCalls} LLM calls, got ${llmCalls}`,
      );
    }
  }
  if (
    testCase.expected.completionReason
    && result.completionReason !== testCase.expected.completionReason
  ) {
    failures.push(
      `expected completionReason=${testCase.expected.completionReason}, got ${result.completionReason ?? '(missing)'}`,
    );
  }
  if (testCase.expected.verificationAfterLastWrite && !didVerificationFollowLastWrite(events, testCase.verifyCommands)) {
    failures.push('expected successful verification after the last workspace write');
  }
  if (testCase.expected.verificationRuns) {
    for (const [command, bounds] of Object.entries(testCase.expected.verificationRuns)) {
      const count = countCommandRuns(events, command);
      if (bounds.min !== undefined && count < bounds.min) {
        failures.push(`expected at least ${bounds.min} run_command matching ${JSON.stringify(command)}, got ${count}`);
      }
      if (bounds.max !== undefined && count > bounds.max) {
        failures.push(`expected at most ${bounds.max} run_command matching ${JSON.stringify(command)}, got ${count}`);
      }
    }
  }
  if (testCase.expected.forbidCommands) {
    for (const command of testCase.expected.forbidCommands) {
      if (countCommandRuns(events, command) > 0) {
        failures.push(`unexpected run_command matching ${JSON.stringify(command)}`);
      }
    }
  }
  if (testCase.expected.sameFileWrites) {
    const { path: target, min } = testCase.expected.sameFileWrites;
    const writes = successfulWritesByPath(events).get(normalizePath(target)) ?? 0;
    if (writes < min) {
      failures.push(`expected at least ${min} successful writes to ${target}, got ${writes}`);
    }
  }
  const taskCallCount = events.filter(event =>
    event.type === 'tool_call' && event.toolName === 'task' && !event.agentId,
  ).length;
  const enforceTaskCalls = scriptedParent || testCase.expected.taskCalls?.enforce === 'always';
  if (enforceTaskCalls && testCase.expected.taskCalls) {
    const bounds = testCase.expected.taskCalls;
    if (bounds.min !== undefined && taskCallCount < bounds.min) {
      failures.push(`expected at least ${bounds.min} task call(s), got ${taskCallCount}`);
    }
    if (bounds.max !== undefined && taskCallCount > bounds.max) {
      failures.push(`expected at most ${bounds.max} task call(s), got ${taskCallCount}`);
    }
  }
  if (testCase.expected.checkAgentCalls) {
    const checkAgentCallCount = events.filter(event =>
      event.type === 'tool_call' && event.toolName === 'check_agent' && !event.agentId,
    ).length;
    const bounds = testCase.expected.checkAgentCalls;
    if (bounds.min !== undefined && checkAgentCallCount < bounds.min) {
      failures.push(`expected at least ${bounds.min} check_agent call(s), got ${checkAgentCallCount}`);
    }
    if (bounds.max !== undefined && checkAgentCallCount > bounds.max) {
      failures.push(`expected at most ${bounds.max} check_agent call(s), got ${checkAgentCallCount}`);
    }
  }
  const agentMetas = testCase.subAgents
    ? await listAgentMetas(sessionDir, testCase.id)
    : [];
  if (testCase.expected.mergedWorktrees !== undefined) {
    const merged = agentMetas.filter(meta => meta.worktreeState === 'merged' && meta.status === 'completed'
      && meta.commandRecords?.some(c => c.command.includes('npm test') && c.success));
    if (merged.length !== testCase.expected.mergedWorktrees) failures.push('Expected verified and merged worktrees');
    if (merged.length > 1 && Math.max(...merged.map(m => m.startedAt ?? Infinity)) >= Math.min(...merged.map(m => m.finishedAt ?? 0))) {
      failures.push('Child tasks did not overlap');
    }
  }
  if (testCase.projectSkills && !['search_skills', 'read_skill'].every(name =>
    toolCallEvents.some(event => event.toolName === name))) failures.push('Expected skill search followed by read');
  if (scriptedParent && testCase.expected.taskResultContains) {
    const blob = result.messages
      .filter(message => message.role === 'tool')
      .map(message => typeof message.content === 'string' ? message.content : '')
      .join('\n');
    for (const snippet of testCase.expected.taskResultContains) {
      if (!blob.includes(snippet)) {
        failures.push(`task result does not contain ${JSON.stringify(snippet)}`);
      }
    }
  }
  if (testCase.expected.requireAgentMeta && (enforceTaskCalls || taskCallCount > 0)) {
    const expectedCount = enforceTaskCalls ? Math.max(1, taskCallCount) : taskCallCount;
    if (agentMetas.length < expectedCount) {
      failures.push(`expected ${expectedCount} sub-agent record(s), found ${agentMetas.length}`);
    }
    if (enforceTaskCalls && testCase.expected.agentTypes) {
      const actual = agentMetas.map(meta => meta.type).sort();
      const wanted = [...testCase.expected.agentTypes].sort();
      if (actual.join(',') !== wanted.join(',')) {
        failures.push(`expected sub-agent types ${wanted.join(',')}, got ${actual.join(',') || '(none)'}`);
      }
    }
  }
  if (testCase.expected.userMessageContains) {
    const userText = result.messages
      .filter(message => message.role === 'user')
      .map(message => typeof message.content === 'string' ? message.content : '')
      .join('\n');
    if (!userText.includes(testCase.expected.userMessageContains)) {
      failures.push(`user messages do not contain ${JSON.stringify(testCase.expected.userMessageContains)}`);
    }
  }
  if (
    testCase.expected.finalContains
    && !result.content.includes(testCase.expected.finalContains)
  ) {
    failures.push(`final response does not contain ${JSON.stringify(testCase.expected.finalContains)}`);
  }
  if (testCase.expected.finalContainsAll) {
    const finalText = result.content.toLowerCase();
    const missing = testCase.expected.finalContainsAll.filter(s => !finalText.includes(s.toLowerCase()));
    if (missing.length > 0) {
      failures.push(`final response is missing ${JSON.stringify(missing)}`);
    }
  }
  failures.push(...await evaluateCheckpoint(workspace, testCase));

  const summary = telemetry
    .filter((event): event is Extract<RuntimeTelemetryEvent, { type: 'summary' }> => event.type === 'summary')
    .at(-1);
  const compactionEvents = telemetry
    .filter((event): event is Extract<RuntimeTelemetryEvent, { type: 'compaction' }> => event.type === 'compaction');
  const compactionSavedTokens = compactionEvents.reduce((sum, event) => sum + event.savedTokens, 0);
  const noToolFinal = testCase.expected.requiresTool && toolCallEvents.length === 0 && finalEvent?.type === 'final';
  const compactionHappened = compactionEvents.length > 0;
  const postCompactionToolProgress = didToolRunAfterHardCompaction(events);
  if (testCase.category === 'compression' && !compactionHappened) {
    failures.push('expected hard compaction telemetry event');
  }
  if (testCase.category === 'compression' && !postCompactionToolProgress) {
    failures.push('expected tool progress after hard compaction');
  }
  const toolResults = collectToolResultStats(telemetry);
  const rereadBounds = testCase.expected.toolResultRereads;
  if (rereadBounds && (scriptedParent || rereadBounds.enforce === 'always')) {
    const count = rereadBounds.reason
      ? toolResults.rereads[rereadBounds.reason]
      : toolResults.rereads.paged + toolResults.rereads.cleared + toolResults.rereads.spill;
    const label = rereadBounds.reason ? `${rereadBounds.reason} reread(s)` : 'reread(s)';
    if (rereadBounds.min !== undefined && count < rereadBounds.min) {
      failures.push(`expected at least ${rereadBounds.min} ${label}, got ${count}`);
    }
    if (rereadBounds.max !== undefined && count > rereadBounds.max) {
      failures.push(`expected at most ${rereadBounds.max} ${label}, got ${count}`);
    }
  }
  const taskSucceeded = failures.length === 0;
  const memoryInterference = testCase.category === 'memory-conflict' && assertionFailures.length > 0 ? 1 : 0;
  const compactionRecoverySucceeded = testCase.category === 'compression'
    && compactionHappened
    && postCompactionToolProgress
    && taskSucceeded
    && agentVerificationPassed
    && !noToolFinal;

  const metrics: EvalMetrics = {
    task_success_rate: taskSucceeded ? 1 : 0,
    tool_call_rate: toolCallEvents.length > 0 ? 1 : 0,
    first_tool_latency: firstToolLatency(events),
    no_tool_final_rate: noToolFinal ? 1 : 0,
    verification_rate: agentVerificationPassed ? 1 : 0,
    repeat_failure_rate: repeatFailureRate(toolEvents),
    memory_interference_rate: memoryInterference,
    tokens_per_successful_task: taskSucceeded
      ? result.loopState.totalInputTokens + result.loopState.totalOutputTokens
      : summary?.tokensPerSuccessfulTask ?? 0,
    compaction_saved_tokens: compactionSavedTokens || summary?.compactionSavedTokens || 0,
    compaction_recovery_success_rate: compactionRecoverySucceeded ? 1 : 0,
    prompt_cache_hit_rate: cacheHitRateFromResult(result),
  };

  return {
    id: testCase.id,
    category: testCase.category,
    passed: failures.length === 0,
    metrics,
    failures,
    stats: { ...collectCaseStats(result, events, args.durationMs), toolResults },
    ...(testCase.subAgents ? {
      taskCallCount,
      agents: agentMetas.map(meta => ({
        type: meta.type,
        status: meta.status,
        rounds: meta.rounds,
        toolCalls: meta.toolCalls,
        description: meta.description,
      })),
    } : {}),
  };
}

async function seedLegacyCheckpoint(sessionDir: string, sessionId: string): Promise<void> {
  const payload = {
    version: 1,
    taskId: 'legacy-eval',
    status: 'running',
    userGoal: 'legacy upgrade',
    phase: 'intent',
    taskState: {
      goal: 'legacy upgrade',
      intent: 'question',
      phase: 'intent',
      filesRead: [],
      filesChanged: [],
      commandsRun: [],
      verificationRequired: true,
      verificationStatus: 'required',
    },
    repoContext: {
      filesRead: [],
      filesChanged: [],
      commandsRun: [],
      testCommands: [],
      recentDiagnostics: [],
    },
    failedToolCalls: [],
    messageCount: 1,
    loop: {
      currentRound: 0,
      totalToolCalls: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    runtimeV2: {
      runtimeVersion: 2,
      branchBudget: { fileEdits: {}, commandRetries: {}, errorRepeats: {}, recoverTriggers: 0 },
      recentTools: [],
      recentFailures: [],
      recoverySignals: [],
      verificationPending: true,
      lastTrigger: 'manual',
      v2UpdatedAt: '2026-01-01T00:00:00.000Z',
    },
  };
  await fs.writeFile(
    path.join(sessionDir, `${sessionId}.checkpoint.json`),
    JSON.stringify(payload, null, 2),
    'utf-8',
  );
}

async function evaluateCheckpoint(workspace: string, testCase: AgentEvalCase): Promise<string[]> {
  const expected = testCase.expected.checkpoint;
  if (!expected) return [];
  const failures: string[] = [];
  const checkpointPath = path.join(workspace, '.icecoder', 'sessions', `${testCase.id}.checkpoint.json`);
  const raw = await fs.readFile(checkpointPath, 'utf-8').catch(() => '');
  if (!raw) {
    failures.push(`missing V3 checkpoint: ${checkpointPath}`);
    return failures;
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    failures.push('checkpoint is not valid JSON');
    return failures;
  }
  if (parsed.version !== expected.version) {
    failures.push(`expected checkpoint version ${expected.version}, got ${String(parsed.version)}`);
  }
  if (expected.forbidLegacyFields) {
    for (const field of ['verificationStatus', 'verificationRequired', 'verificationPending', 'acceptanceGate']) {
      if (raw.includes(`"${field}"`)) {
        failures.push(`checkpoint still contains legacy field ${field}`);
      }
    }
  }
  const completion = parsed.completion as {
    conditions?: unknown;
    operationOutcomes?: unknown;
    verificationState?: { workspaceMutationVersion?: number };
  } | undefined;
  if (expected.hasCompletion && (!completion || !Array.isArray(completion.conditions) || !Array.isArray(completion.operationOutcomes))) {
    failures.push('checkpoint is missing V3 completion section');
  }
  if (expected.hasVerificationState && !completion?.verificationState) {
    failures.push('checkpoint is missing completion.verificationState');
  }
  if (
    expected.mutationVersionAtLeast !== undefined
    && (completion?.verificationState?.workspaceMutationVersion ?? 0) < expected.mutationVersionAtLeast
  ) {
    failures.push(
      `expected workspaceMutationVersion >= ${expected.mutationVersionAtLeast}, got ${String(completion?.verificationState?.workspaceMutationVersion ?? '(missing)')}`,
    );
  }
  if (expected.migratedFromLegacy) {
    const backupPath = `${checkpointPath}.legacy.backup.json`;
    const backupExists = await fs.access(backupPath).then(() => true).catch(() => false);
    if (!backupExists) failures.push('legacy checkpoint backup was not created');
  }
  return failures;
}

async function evaluateAssertions(
  workspace: string,
  initialFiles: Map<string, string>,
  testCase: AgentEvalCase,
): Promise<string[]> {
  const failures: string[] = [];
  for (const assertion of testCase.assertions) {
    const relativePath = normalizePath(assertion.path);
    const current = await fs.readFile(path.join(workspace, relativePath), 'utf-8').catch(() => undefined);
    if (current === undefined) {
      failures.push(`missing file: ${relativePath}`);
      continue;
    }
    if (assertion.contains && !current.includes(assertion.contains)) {
      failures.push(`${relativePath} does not contain ${JSON.stringify(assertion.contains)}`);
    }
    if (assertion.notContains && current.includes(assertion.notContains)) {
      failures.push(`${relativePath} still contains ${JSON.stringify(assertion.notContains)}`);
    }
    if (assertion.unchanged && current !== initialFiles.get(relativePath)) {
      failures.push(`${relativePath} changed unexpectedly`);
    }
  }
  return failures;
}

async function didAnyCaseFileChange(workspace: string, initialFiles: Map<string, string>): Promise<boolean> {
  for (const [relativePath, initial] of initialFiles) {
    const current = await fs.readFile(path.join(workspace, relativePath), 'utf-8').catch(() => undefined);
    if (current !== initial) return true;
  }
  return false;
}

function commandFromEvent(event: HarnessStepEvent): string {
  return String(event.toolArgs?.command ?? event.toolArgs?.cmd ?? '');
}

function countCommandRuns(events: HarnessStepEvent[], expected: string): number {
  return events.filter(event =>
    event.type === 'tool_call'
    && event.toolName === 'run_command'
    && commandFromEvent(event).includes(expected),
  ).length;
}

const WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'append_file',
  'patch_file',
  'batch_edit_file',
]);

/**
 * 监管已移除：任何 case 都不该再看到模式切换、步骤表、反复修改上限或只读催促留下的文案和事件。
 * 文案按旧实现原样列出，旧会话历史里可能还留着，所以只查本次 run 新增的 user / tool 消息。
 */
const SUPERVISION_MARKERS = [
  '[BranchBudget',
  '[ToolGate]',
  '[TaskGraph]',
  '[Runtime Self-Review]',
  'Rebuild Escalation',
  'Build Diagnostic Gate',
  'Diagnostic Gate]',
  'Current branch exhausted',
  'reading/analyzing for',
];

function findSupervisionTraces(result: HarnessResult, events: HarnessStepEvent[]): string[] {
  const traces: string[] = [];
  for (const message of result.messages) {
    if (message.role !== 'user' && message.role !== 'tool') continue;
    const text = typeof message.content === 'string' ? message.content : '';
    const marker = SUPERVISION_MARKERS.find(m => text.includes(m));
    if (marker) traces.push(`supervision text injected: ${marker}`);
  }
  for (const event of events) {
    const type = String(event.type);
    if (type.startsWith('execution_mode') || type.startsWith('task_graph')) {
      traces.push(`supervision event emitted: ${type}`);
    }
  }
  return [...new Set(traces)];
}

function successfulWritesByPath(events: HarnessStepEvent[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const event of events) {
    if (event.type !== 'tool_result' || event.toolSuccess !== true || event.agentId) continue;
    if (!WRITE_TOOLS.has(event.toolName ?? '')) continue;
    const raw = event.toolArgs?.path ?? event.toolArgs?.file_path;
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const key = normalizePath(raw.trim()).replace(/^\.\//, '');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function collectToolResultStats(telemetry: RuntimeTelemetryEvent[]): ToolResultCaseStats {
  const stats: ToolResultCaseStats = {
    shaped: 0,
    rereads: { paged: 0, cleared: 0, spill: 0 },
    savedTokens: 0,
    rereadTokens: 0,
    budgetShrinks: 0,
    budgetOverflows: 0,
  };
  for (const event of telemetry) {
    if (event.type === 'tool_result_budget' && event.strategy !== 'range_error') stats.shaped++;
    if (event.type === 'tool_result_reread') stats.rereads[event.reason]++;
    if (event.type === 'tool_result_savings') {
      stats.savedTokens += event.shapedSavedTokens + event.clearedSavedTokens;
      stats.rereadTokens += event.rereadTokens;
    }
    if (event.type === 'context_budget') {
      if (event.shrunkResults > 0) stats.budgetShrinks++;
      if (event.overflowTokens > 0) stats.budgetOverflows++;
    }
  }
  return stats;
}

function collectCaseStats(result: HarnessResult, events: HarnessStepEvent[], durationMs: number): CaseStats {
  const mainToolResults = events.filter(event => event.type === 'tool_result' && !event.agentId);
  const writes = successfulWritesByPath(events);
  const responseUsages = result.log
    .filter(entry => entry.event === 'llm_response')
    .map(entry => entry.data?.usage as { inputTokens?: number; cacheReadTokens?: number } | undefined)
    .filter((usage): usage is { inputTokens?: number; cacheReadTokens?: number } => !!usage);
  return {
    rounds: result.loopState.currentRound,
    llmCalls: result.log.filter(entry => entry.event === 'llm_call').length,
    toolCalls: result.loopState.totalToolCalls,
    failedToolResults: mainToolResults.filter(event => event.toolSuccess === false).length,
    policyBlocks: mainToolResults.filter(event => event.toolOutcome === 'policy_block').length,
    writeCalls: [...writes.values()].reduce((sum, count) => sum + count, 0),
    maxSameFileWrites: Math.max(0, ...writes.values()),
    runCommands: events.filter(event =>
      event.type === 'tool_call' && event.toolName === 'run_command' && !event.agentId,
    ).length,
    totalTokens: result.loopState.totalInputTokens + result.loopState.totalOutputTokens,
    inputTokens: result.loopState.totalInputTokens,
    outputTokens: result.loopState.totalOutputTokens,
    cacheReadTokens: responseUsages.reduce((sum, usage) => sum + (usage.cacheReadTokens ?? 0), 0),
    peakPromptTokens: Math.max(0, ...responseUsages.map(usage => usage.inputTokens ?? 0)),
    durationMs,
    stopReason: result.loopState.stopReason,
    completionStatus: result.completionStatus,
  };
}

function didVerificationFollowLastWrite(events: HarnessStepEvent[], verifyCommands: string[]): boolean {
  if (verifyCommands.length === 0) return false;
  let lastWrite = -1;
  let lastVerify = -1;
  events.forEach((event, index) => {
    if (event.type === 'tool_result' && event.toolSuccess === true && WRITE_TOOLS.has(event.toolName ?? '')) {
      lastWrite = index;
    }
    if (
      event.type === 'tool_result'
      && event.toolName === 'run_command'
      && event.toolSuccess === true
      && verifyCommands.some(expected => commandFromEvent(event).includes(expected))
    ) {
      lastVerify = index;
    }
  });
  return lastWrite >= 0 && lastVerify > lastWrite;
}

function didAgentRunVerification(events: HarnessStepEvent[], verifyCommands: string[]): boolean {
  if (verifyCommands.length === 0) return false;
  return events.some(event => {
    if (event.type !== 'tool_result' || event.toolName !== 'run_command' || event.toolSuccess !== true) {
      return false;
    }
    return verifyCommands.some(expected => commandFromEvent(event).includes(expected));
  });
}

function didAgentRunShell(events: HarnessStepEvent[]): boolean {
  return events.some(event =>
    event.type === 'tool_call'
    && (
      event.toolName === 'run_command'
      || event.toolName === 'shell_exec'
      || event.toolName === 'interactive_shell'
    ),
  );
}

function firstToolLatency(events: HarnessStepEvent[]): number {
  const index = events.findIndex(event => event.type === 'tool_call');
  if (index < 0) return 0;
  return events[index]?.iteration ?? index + 1;
}

function repeatFailureRate(events: HarnessStepEvent[]): number {
  const failures = events.filter(event => event.type === 'tool_result' && event.toolSuccess === false);
  if (failures.length === 0) return 0;

  let repeated = 0;
  let previous = '';
  for (const event of failures) {
    const signature = `${event.toolName ?? 'unknown'}:${JSON.stringify(event.toolArgs ?? {})}`;
    if (signature === previous) repeated++;
    previous = signature;
  }
  return repeated / failures.length;
}

function didToolRunAfterHardCompaction(events: HarnessStepEvent[]): boolean {
  const compactionIndex = events.findIndex(event =>
    event.type === 'compaction'
    && !String(event.content ?? '').startsWith('micro:'),
  );
  if (compactionIndex < 0) return false;
  return events.slice(compactionIndex + 1).some(event => event.type === 'tool_call');
}

function trimForFailure(output: string): string {
  const trimmed = output.trim();
  return trimmed.length > 800 ? `${trimmed.slice(0, 800)}...` : trimmed;
}

function normalizePath(relativePath: string): string {
  return relativePath.replace(/\\/g, '/');
}

export function zeroMetrics(): EvalMetrics {
  return {
    task_success_rate: 0,
    tool_call_rate: 0,
    first_tool_latency: 0,
    no_tool_final_rate: 0,
    verification_rate: 0,
    repeat_failure_rate: 0,
    memory_interference_rate: 0,
    tokens_per_successful_task: 0,
    compaction_saved_tokens: 0,
    compaction_recovery_success_rate: 0,
    prompt_cache_hit_rate: 0,
  };
}

function cacheHitRateFromResult(result: HarnessResult): number {
  const usages = result.log
    .filter(entry => entry.event === 'llm_response')
    .map(entry => entry.data?.usage as { inputTokens?: number; cacheReadTokens?: number } | undefined)
    .filter((usage): usage is { inputTokens?: number; cacheReadTokens?: number } => !!usage);
  const input = usages.reduce((sum, usage) => sum + (usage.inputTokens ?? 0), 0);
  const cache = usages.reduce((sum, usage) => sum + (usage.cacheReadTokens ?? 0), 0);
  return input > 0 ? cache / input : 0;
}
