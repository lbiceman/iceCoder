import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { ChatFunction } from '../src/harness/types.js';
import { AGENT_EVAL_SUITES, agentEvalCases, type AgentEvalCase } from './agent-eval-cases.js';
import type { CaseStats } from './agent-eval-runner.js';

interface EvalMetrics {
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
  /** 缓存读 token / 输入 token。脚本化评测的假用量没有缓存，真实模型才有数。 */
  prompt_cache_hit_rate: number;
}

interface CaseResult {
  id: string;
  category: AgentEvalCase['category'];
  passed: boolean;
  metrics: EvalMetrics;
  failures: string[];
  stats?: CaseStats;
  workspace?: string;
  taskCallCount?: number;
  agents?: Array<{ type: string; status: string; rounds: number; toolCalls: number; description: string }>;
}

const METRIC_KEYS: Array<keyof EvalMetrics> = [
  'task_success_rate',
  'tool_call_rate',
  'first_tool_latency',
  'no_tool_final_rate',
  'verification_rate',
  'repeat_failure_rate',
  'memory_interference_rate',
  'tokens_per_successful_task',
  'compaction_saved_tokens',
  'compaction_recovery_success_rate',
  'prompt_cache_hit_rate',
];

interface CliArgs {
  mode: 'real' | 'mock' | 'local';
  caseId?: string;
  category?: string;
  suite?: string;
  repeat: number;
  /** 写进历史记录，区分新旧版本 */
  label?: string;
  format: 'json' | 'markdown';
  keepWorkspaces: boolean;
  help: boolean;
}

/** 真实模式用的模型；只记录 id / model，绝不记录密钥 */
interface EvalModelInfo {
  providerId: string;
  model: string;
}

async function main(): Promise<void> {
  const args = parseArgs();
  if (args.help) {
    printHelp();
    return;
  }

  const selectedCases = args.mode === 'local'
    ? selectLocalCases(selectCases(args.caseId, args.category, args.suite))
    : selectCases(args.caseId, args.category, args.suite);
  const real = args.mode === 'real' ? await createRealChatFunction() : undefined;
  let failed = false;
  for (let run = 1; run <= args.repeat; run++) {
    if (args.repeat > 1) console.error(`[agent-eval] repeat ${run}/${args.repeat}`);
    const results = real
      ? await runRealEval(selectedCases, args, real.chatFn)
      : args.mode === 'local'
        ? await runLocalEval(selectedCases, args)
        : await runMockEval(selectedCases, args);
    const metrics = aggregate(results);
    const report = {
      timestamp: new Date().toISOString(),
      mode: args.mode,
      ...(args.label ? { label: args.label } : {}),
      ...(args.suite ? { suite: args.suite } : {}),
      ...(args.repeat > 1 ? { run, repeat: args.repeat } : {}),
      ...(real ? { model: real.model } : {}),
      ...(process.env.ICE_CONTEXT_WINDOW ? { contextWindow: Number(process.env.ICE_CONTEXT_WINDOW) } : {}),
      caseCount: selectedCases.length,
      metrics,
      results,
    };

    console.log(formatReport(report, args.format));
    await appendHistory(report);

    const includesCompressionCase = results.some(result => result.category === 'compression');
    if (results.some(result => !result.passed)
      || metrics.task_success_rate < 1
      || (includesCompressionCase && metrics.compaction_recovery_success_rate < 0.95)
      || metrics.no_tool_final_rate > 0
      || metrics.memory_interference_rate > 0) {
      failed = true;
    }
  }
  if (failed) process.exitCode = 1;
}

async function runMockEval(cases: AgentEvalCase[], args: CliArgs): Promise<CaseResult[]> {
  const scripted = cases.filter(testCase => (testCase.scriptedTurns?.length ?? 0) > 0);
  const smoke = cases.filter(testCase => (testCase.scriptedTurns?.length ?? 0) === 0);
  const smokeResults = smoke.map((testCase, index) => {
    const metrics: EvalMetrics = {
      task_success_rate: 1,
      tool_call_rate: testCase.expected.requiresTool ? 1 : 0,
      first_tool_latency: testCase.expected.requiresTool ? 1 + index : 0,
      no_tool_final_rate: testCase.expected.requiresTool ? 0 : 0,
      verification_rate: testCase.expected.requiresVerification ? 1 : 0,
      repeat_failure_rate: testCase.category === 'tool-failure' ? 0 : 0,
      memory_interference_rate: testCase.category === 'memory-conflict' ? 0 : 0,
      tokens_per_successful_task: 1000 + index * 100,
      compaction_saved_tokens: testCase.category === 'compression' ? 5000 : 0,
      compaction_recovery_success_rate: testCase.category === 'compression' ? 1 : 0,
      prompt_cache_hit_rate: 0,
    };
    return { id: testCase.id, category: testCase.category, passed: true, metrics, failures: [] };
  });
  if (scripted.length === 0) return smokeResults;
  return [...smokeResults, ...await runLocalEval(scripted, args)];
}

async function runLocalEval(cases: AgentEvalCase[], args: CliArgs): Promise<CaseResult[]> {
  if (cases.length === 0) {
    throw new Error('No scripted local-eval cases selected. Add scriptedTurns or pass a local case id.');
  }
  await ensureWebStreamsGlobals();
  const { runAgentEvalCase } = await import('./agent-eval-runner.js');
  const results: CaseResult[] = [];
  const previousEvalMode = process.env.ICE_EVAL_MODE;
  process.env.ICE_EVAL_MODE = '1';
  try {
    for (const testCase of cases) {
      console.error(`[agent-eval] local ${testCase.id}`);
      results.push(await runAgentEvalCase(testCase, {
        keepWorkspace: args.keepWorkspaces,
      }));
    }
  } finally {
    if (previousEvalMode === undefined) {
      delete process.env.ICE_EVAL_MODE;
    } else {
      process.env.ICE_EVAL_MODE = previousEvalMode;
    }
  }
  return results;
}

function selectLocalCases(cases: AgentEvalCase[]): AgentEvalCase[] {
  const local = cases.filter(testCase => (testCase.scriptedTurns?.length ?? 0) > 0);
  if (cases.length > 0 && local.length === 0) {
    throw new Error(
      `No scriptedTurns on selected case(s). Local mode only runs real-workspace scripted cases. Available: ${
        agentEvalCases.filter(testCase => testCase.scriptedTurns?.length).map(testCase => testCase.id).join(', ')
      }`,
    );
  }
  return local;
}

async function runRealEval(cases: AgentEvalCase[], args: CliArgs, chatFn: ChatFunction): Promise<CaseResult[]> {
  await ensureWebStreamsGlobals();
  const { runAgentEvalCase } = await import('./agent-eval-runner.js');
  const results: CaseResult[] = [];
  const previousEvalMode = process.env.ICE_EVAL_MODE;
  // Agent 回归不评测后台记忆提取；关闭它可避免额外模型调用和临时沙箱删除后的悬挂写入。
  process.env.ICE_EVAL_MODE = '1';
  try {
    for (const testCase of cases) {
      console.error(`[agent-eval] running ${testCase.id}`);
      results.push(await runAgentEvalCase(testCase, {
        chatFn,
        keepWorkspace: args.keepWorkspaces,
      }));
    }
  } finally {
    if (previousEvalMode === undefined) {
      delete process.env.ICE_EVAL_MODE;
    } else {
      process.env.ICE_EVAL_MODE = previousEvalMode;
    }
  }
  return results;
}

function aggregate(results: CaseResult[]): EvalMetrics {
  const aggregateMetrics = zeroMetrics();
  for (const key of METRIC_KEYS) {
    if (key === 'compaction_recovery_success_rate' || key === 'prompt_cache_hit_rate') continue;
    aggregateMetrics[key] = average(results.map(result => result.metrics[key]));
  }
  const compressionResults = results.filter(result => result.category === 'compression');
  aggregateMetrics.compaction_recovery_success_rate = average(
    compressionResults.map(result => result.metrics.compaction_recovery_success_rate),
  );
  aggregateMetrics.prompt_cache_hit_rate = pooledCacheHitRate(results);
  return aggregateMetrics;
}

function pooledCacheHitRate(results: CaseResult[]): number {
  let input = 0;
  let cache = 0;
  for (const result of results) {
    input += result.stats?.inputTokens ?? 0;
    cache += result.stats?.cacheReadTokens ?? 0;
  }
  return input > 0 ? cache / input : 0;
}

function zeroMetrics(): EvalMetrics {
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

function average(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

async function ensureWebStreamsGlobals(): Promise<void> {
  if (typeof globalThis.ReadableStream !== 'undefined'
    && typeof globalThis.WritableStream !== 'undefined'
    && typeof globalThis.TransformStream !== 'undefined') {
    return;
  }
  const webStreams = await import('node:stream/web');
  globalThis.ReadableStream ??= webStreams.ReadableStream as typeof globalThis.ReadableStream;
  globalThis.WritableStream ??= webStreams.WritableStream as typeof globalThis.WritableStream;
  globalThis.TransformStream ??= webStreams.TransformStream as typeof globalThis.TransformStream;
}

async function createRealChatFunction(): Promise<{ chatFn: ChatFunction; model: EvalModelInfo }> {
  await ensureWebStreamsGlobals();
  const [{ resolveDataPaths, ensureDataDir }, { loadConfig, initializeLLMAdapter }] = await Promise.all([
    import('../src/cli/paths.js'),
    import('../src/cli/bootstrap.js'),
  ]);
  const paths = await resolveDataPaths();
  await ensureDataDir(paths);
  const providers = await loadConfig(paths.configPath);
  if (providers.length === 0) {
    throw new Error('No LLM provider configured. Use --mode=mock for a no-API smoke run.');
  }
  // 固定对比用的模型：ICE_AGENT_EVAL_PROVIDER 指定 provider id，否则用配置里的默认 provider
  const pinnedId = process.env.ICE_AGENT_EVAL_PROVIDER?.trim();
  const pick = pinnedId
    ? providers.find(provider => provider.id === pinnedId)
    : providers.find(provider => provider.isDefault) ?? providers[0];
  if (!pick) {
    throw new Error(`ICE_AGENT_EVAL_PROVIDER=${pinnedId} not found. Available: ${providers.map(p => p.id).join(', ')}`);
  }
  const llmAdapter = initializeLLMAdapter(providers);
  llmAdapter.setDefaultProvider(pick.id);
  const model: EvalModelInfo = {
    providerId: pick.id,
    model: pick.activeModelName ?? pick.modelName.split(',')[0]!.trim(),
  };
  console.error(`[agent-eval] provider=${model.providerId} model=${model.model} hasKey=${Boolean(pick.apiKey)}`);
  return {
    model,
    chatFn: (messages, options) => llmAdapter.chat(messages, {
      ...options,
      requestTimeoutMs: Number(process.env.ICE_AGENT_EVAL_REQUEST_TIMEOUT_MS ?? 120_000),
    }),
  };
}

async function appendHistory(report: unknown): Promise<void> {
  const historyPath = path.resolve(process.env.ICE_AGENT_EVAL_HISTORY ?? 'data/eval/agent-eval-history.jsonl');
  await fs.mkdir(path.dirname(historyPath), { recursive: true });
  await fs.appendFile(historyPath, `${JSON.stringify(report)}\n`, 'utf-8');
}

function selectCases(caseId: string | undefined, category: string | undefined, suite?: string): AgentEvalCase[] {
  if (suite) {
    const groups = AGENT_EVAL_SUITES[suite];
    if (!groups) throw new Error(`Unknown eval suite: ${suite}. Available: ${Object.keys(AGENT_EVAL_SUITES).join(', ')}`);
    return groups.flatMap(group => group.cases).map(id => {
      const found = agentEvalCases.find(testCase => testCase.id === id);
      if (!found) throw new Error(`Suite ${suite} references unknown case ${id}`);
      return found;
    });
  }
  const byCategory = category
    ? agentEvalCases.filter(testCase => testCase.category === category)
    : agentEvalCases;
  if (category && byCategory.length === 0) {
    throw new Error(`Unknown eval category: ${category}.`);
  }
  if (!caseId) return byCategory;
  const ids = new Set(caseId.split(',').map(id => id.trim()).filter(Boolean));
  const selected = byCategory.filter(testCase => ids.has(testCase.id));
  if (selected.length !== ids.size) {
    throw new Error(`Unknown eval case: ${caseId}. Available: ${byCategory.map(testCase => testCase.id).join(', ')}`);
  }
  return selected;
}

function formatReport(report: {
  timestamp: string;
  mode: string;
  caseCount: number;
  metrics: EvalMetrics;
  results: CaseResult[];
}, format: 'json' | 'markdown'): string {
  if (format === 'json') return JSON.stringify(report, null, 2);

  const lines: string[] = [
    '# Agent Eval Report',
    '',
    `- timestamp: ${report.timestamp}`,
    `- mode: ${report.mode}`,
    `- cases: ${report.caseCount}`,
    `- task_success_rate: ${roundMetric(report.metrics.task_success_rate)}`,
    `- verification_rate: ${roundMetric(report.metrics.verification_rate)}`,
    `- no_tool_final_rate: ${roundMetric(report.metrics.no_tool_final_rate)}`,
    `- memory_interference_rate: ${roundMetric(report.metrics.memory_interference_rate)}`,
    `- compaction_recovery_success_rate: ${roundMetric(report.metrics.compaction_recovery_success_rate)}`,
    `- prompt_cache_hit_rate: ${roundMetric(report.metrics.prompt_cache_hit_rate)}`,
    '',
    'LLM calls and tokens include child agents. Rounds and tool counts refer to the parent.',
    '',
    '| case | result | rounds | LLM calls | tools | failed | blocked | writes | max same-file writes | run_command | tokens | seconds | stop |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...report.results.map(result => {
      const s = result.stats;
      if (!s) return `| ${result.id} | ${result.passed ? 'PASS' : 'FAIL'} | | | | | | | | | | | |`;
      return `| ${result.id} | ${result.passed ? 'PASS' : 'FAIL'} | ${s.rounds} | ${s.llmCalls} | ${s.toolCalls} | ${s.failedToolResults} | ${s.policyBlocks} | ${s.writeCalls} | ${s.maxSameFileWrites} | ${s.runCommands} | ${s.totalTokens} | ${(s.durationMs / 1000).toFixed(1)} | ${s.stopReason ?? ''} |`;
    }),
    '',
  ];

  for (const result of report.results) {
    lines.push(`## ${result.passed ? 'PASS' : 'FAIL'} ${result.id}`);
    lines.push('');
    lines.push(`- category: ${result.category}`);
    lines.push(`- tool_call_rate: ${roundMetric(result.metrics.tool_call_rate)}`);
    lines.push(`- verification_rate: ${roundMetric(result.metrics.verification_rate)}`);
    if (result.category === 'compression') {
      lines.push(`- compaction_recovery_success_rate: ${roundMetric(result.metrics.compaction_recovery_success_rate)}`);
    }
    lines.push(`- tokens_per_successful_task: ${roundMetric(result.metrics.tokens_per_successful_task)}`);
    const st = result.stats;
    if (st?.inputTokens !== undefined) {
      lines.push(
        `- tokens: input=${st.inputTokens} output=${st.outputTokens ?? 0} cache_read=${st.cacheReadTokens ?? 0} peak_prompt=${st.peakPromptTokens ?? 0}`,
      );
    }
    const tr = result.stats?.toolResults;
    if (tr && (tr.shaped > 0 || tr.savedTokens > 0 || tr.budgetShrinks > 0 || tr.budgetOverflows > 0)) {
      lines.push(
        `- tool_results: shaped=${tr.shaped} rereads(paged/cleared/spill)=${tr.rereads.paged}/${tr.rereads.cleared}/${tr.rereads.spill} `
        + `saved_tokens=${tr.savedTokens} reread_tokens=${tr.rereadTokens} net=${tr.savedTokens - tr.rereadTokens} `
        + `budget_shrinks=${tr.budgetShrinks} overflows=${tr.budgetOverflows}`,
      );
    }
    if (typeof result.taskCallCount === 'number') {
      lines.push(`- task_call_count: ${result.taskCallCount}`);
    }
    if (result.agents && result.agents.length > 0) {
      for (const agent of result.agents) {
        lines.push(`- agent: [${agent.type}] ${agent.description} status=${agent.status} rounds=${agent.rounds} tools=${agent.toolCalls}`);
      }
    }
    if (result.workspace) lines.push(`- workspace: ${result.workspace}`);
    if (result.failures.length > 0) {
      lines.push('- failures:');
      for (const failure of result.failures) {
        lines.push(`  - ${failure.replace(/\r?\n/g, ' ')}`);
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

function roundMetric(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function parseArgs(): CliArgs {
  const envMode = process.env.ICE_AGENT_EVAL_MODE === 'mock'
    ? 'mock'
    : process.env.ICE_AGENT_EVAL_MODE === 'local'
      ? 'local'
      : 'real';
  const modeArg = getArg('--mode') ?? envMode;
  if (modeArg !== 'real' && modeArg !== 'mock' && modeArg !== 'local') {
    throw new Error(`Invalid --mode: ${modeArg}. Expected "real", "mock", or "local".`);
  }
  const formatArg = getArg('--format') ?? 'json';
  if (formatArg !== 'json' && formatArg !== 'markdown') {
    throw new Error(`Invalid --format: ${formatArg}. Expected "json" or "markdown".`);
  }
  const repeat = Number(getArg('--repeat') ?? 1);
  if (!Number.isInteger(repeat) || repeat < 1) {
    throw new Error(`Invalid --repeat: ${getArg('--repeat')}. Expected a positive integer.`);
  }
  return {
    mode: modeArg,
    caseId: getArg('--case'),
    category: getArg('--category'),
    suite: getArg('--suite'),
    repeat,
    label: getArg('--label'),
    format: formatArg,
    keepWorkspaces: hasFlag('--keep-workspaces'),
    help: hasFlag('--help') || hasFlag('-h'),
  };
}

function printHelp(): void {
  console.log(`Agent Eval Runner

Usage:
  npm run eval:agent
  npm run eval:agent -- --mode=mock
  npm run eval:agent -- --mode=local
  npm run eval:agent -- --case=single-file-edit --format=markdown

Options:
  --mode=<real|mock|local> real drives Harness with configured LLM;
                           mock is no-API smoke, but still runs scripted local cases for real;
                           local runs only scriptedTurns cases with real tools in isolated workspaces
  --case=<id[,id...]>      run the listed case(s)
  --category=<name>        run one category (e.g. model-led)
  --suite=<name>           run a fixed comparison suite (e.g. context); overrides --case/--category
  --repeat=<n>             run the selection n times; each run is one history record
  --label=<text>           tag history records (e.g. new / base) for agent-eval-compare
  --format=<json|markdown> output format
  --keep-workspaces        keep temp workspaces for debugging
  --help, -h               show help
`);
}

function getArg(name: string): string | undefined {
  const prefix = `${name}=`;
  const found = process.argv.find(arg => arg.startsWith(prefix));
  if (found) return found.substring(prefix.length);
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

function hasFlag(name: string): boolean {
  return process.argv.includes(name);
}

main().then(
  () => process.exit(process.exitCode ?? 0),
  error => {
    console.error(error);
    process.exit(1);
  },
);
