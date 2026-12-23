/**
 * Offline runtime regression workloads. Scores are pass fractions on these
 * fixtures, not agent capability scores. No credentials or external services.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Harness } from '../src/harness/harness.js';
import { ContextCompactor } from '../src/harness/context-compactor.js';
import { runWithContextWindow } from '../src/harness/context-window-tier.js';
import { fitRequestWindow } from '../src/harness/request-window.js';
import type { LLMResponse, UnifiedMessage } from '../src/llm/types.js';
import { estimateMessagesTokens, estimateToolsTokens } from '../src/llm/token-estimator.js';
import { recallRelevantMemories, drainRecallMetadata } from '../src/memory/file-memory/memory-recall.js';
import { ToolExecutor } from '../src/tools/tool-executor.js';
import { ToolRegistry } from '../src/tools/tool-registry.js';

const seed = Number(process.argv.find(a => a.startsWith('--seed='))?.slice(7) ?? 20261222);
assert(Number.isSafeInteger(seed), 'Expected an integer --seed');
let rng = seed >>> 0;
function pick(n: number) {
  rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
  return Math.floor(rng / 4294967296 * n);
}
const sections = ['harness', 'context', 'compression', 'memory'] as const;
type Module = typeof sections[number];
const cases: Array<{module: Module; name: string; error?: string}> = [];
async function check(module: Module, name: string, test: () => Promise<void> | void) {
  try {
    await test();
    cases.push({module, name});
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    cases.push({module, name, error: error.slice(0, 400) || 'unknown failure'});
  }
}

const tools = [{name: 'read_file', description: 'Read file by path', parameters: {type: 'object' as const,
  properties: {path: {type: 'string'}}}}];
function history(n: number, length: number) {
  const messages: UnifiedMessage[] = [];
  for (let i = 0; i < length; i++) {
    const calls = Array.from({length: 1 + pick(3)}, (_, j) =>
      ({id: [n, i, j].join('-'), name: 'read_file', arguments: {path: 'src/' + i + '-' + j + '.ts'}}));
    messages.push({role:'assistant', content:'', toolCalls:calls});
    for (const call of calls) messages.push({
      role:'tool', toolCallId:call.id, content: call.id + (pick(2) ? '变量' : 'test value ').repeat(30 + pick(170)),
    });
  }
  return messages;
}
function assertPairs(messages: UnifiedMessage[]) {
  const pending = new Set<string>();
  for (const msg of messages) {
    if (msg.role === 'tool') {
      assert(msg.toolCallId && pending.delete(msg.toolCallId), 'orphan tool result');
      continue;
    }
    assert.equal(pending.size, 0, 'interrupted tool exchange');
    for (const call of msg.toolCalls ?? []) pending.add(call.id);
  }
  assert.equal(pending.size, 0, 'missing tool result');
}

async function harnessCases(root: string) {
  for (const window of [4096, 8192, 16384, 32000, 128000]) {
    for (const mode of ['tool', 'rejected', 'cancelled', 'timeout', 'stream']) {
      await check('harness', mode + '-' + window, async () => {
        const controller = new AbortController();
        const registry = new ToolRegistry();
        const nonce = 'tool-result-' + pick(1e7);
        let runs = 0;
        registry.register({definition: tools[0], handler: async () => {
          runs++;
          return {success:true, output:nonce};
        }});
        const agent = new Harness({
          context: {systemPrompt:'Use the tool result to answer.',tools},
          loop: {maxRounds:5, maxContextTokens:window, signal:controller.signal, timeout:mode === 'timeout' ? 100 : 5000},
          workspaceRoot:root, memoryDisabled:true, compactionEnableLLMSummary:false,
        }, new ToolExecutor(registry));
        const done: LLMResponse = {content:'ok', finishReason:'stop',
          usage:{inputTokens:60, outputTokens:5, totalTokens:65, provider:'offline'}};
        let calls = 0;
        const task = 'Read src/values.txt for ' + nonce.slice(-4);
        try {
          const response = await agent.run(task, async (messages, opts) => {
            calls++;
            assertPairs(messages);
            assert(JSON.stringify(messages).includes(task), 'lost task');
            assert(opts.maxTokens && estimateMessagesTokens(messages) + estimateToolsTokens(opts.tools) + opts.maxTokens <= window);
            if (mode === 'timeout' || mode === 'cancelled') {
              if (mode === 'cancelled') queueMicrotask(() => controller.abort());
              return new Promise<LLMResponse>(resolve => setTimeout(() => resolve(done), 350));
            }
            if (mode === 'rejected' && calls === 2) throw new Error('context_length_exceeded');
            if (calls === 1) return {...done, content:'', finishReason:'tool_calls', toolCalls:[
              {id:'r1', name:'read_file', arguments:{path:'src/values.txt'}}]};
            assert(messages.some(m => m.role === 'tool' && String(m.content).includes(nonce)), 'lost tool output on retry');
            return done;
          }, undefined, undefined, mode === 'stream' ? async () => { throw new Error('Failed to deserialize'); } : undefined);
          const expected = mode === 'timeout' ? 'timeout' : mode === 'cancelled' ? 'user_abort' : 'model_done';
          assert.equal(response.loopState.stopReason, expected);
          assert.equal(runs, expected === 'model_done' ? 1 : 0);
          assert.equal(calls, expected !== 'model_done' ? 1 : mode === 'rejected' ? 3 : 2);
        } finally { await agent.drainMemory(); }
      });
    }
  }
}

async function contextCases() {
  for (const window of [4096, 8192, 16384, 32000, 64000, 128000]) {
    for (let i = 0; i < 8; i++) await check('context', window + '-' + i, () => {
      const messages: UnifiedMessage[] = [
        {role:'system', content:'policy-A'}, {role:'user',content:'Initial task'},
        ...history(i, 12 + pick(80)),
        {role:'user', content:[{type:'text', text:'latest-request'}, {type:'image',imageUrl:'data:image/png;base64,xyz'}]},
        {role:'user',content:'user-correction', alsoNote:true, preserveOnCompaction:true},
        ...history(i + 10, 2),
      ];
      const before = JSON.stringify(messages.map(m => m.content));
      const calibration = [1, 1.2, 1.45, 1.6][i % 4];
      const output = Math.min(8192, Math.floor(window / 3));
      const fit = fitRequestWindow({messages, blocks:['runtime-status'], tools, window, output, calibration});
      assert.equal(fit.budget.overflowTokens, 0, 'unexpected overflow');
      const observed = Math.ceil((estimateMessagesTokens(fit.normalized) + estimateToolsTokens(tools)) * calibration);
      assert(observed + fit.maxTokens <= window, 'request exceeds window');
      assert(fit.maxTokens > 0 && fit.maxTokens <= output);
      assert.equal(JSON.stringify(messages.map(m => m.content)), before, 'canonical content changed');
      const wire = JSON.stringify(fit.normalized);
      for (const marker of ['latest-request', 'image/png', 'policy-A', 'runtime-status', 'user-correction']) {
        assert(wire.includes(marker), 'missing ' + marker);
      }
      assertPairs(fit.normalized);
    });

    for (let i = 0; i < 4; i++) await check('compression', window + '-' + i, () =>
      runWithContextWindow(window, undefined, async () => {
        const compactor = new ContextCompactor({keepRecent:8,enableLLMSummary:false});
        let messages: UnifiedMessage[] = [
          {role:'system',content:'project-policy'}, {role:'system',content:'user-rules'},
          {role:'user',content:'Implement offline search and verify results'},
          {role:'user',content:'no extra dependencies', preserveOnCompaction:true, alsoNote:true},
        ];
        for (let step = 0; step < 6; step++) {
          const latest = 'corrected-path-' + step + '.tsx';
          messages.push({role:'user',content: latest}, ...history(step, 25 + pick(30)));
          const input = estimateMessagesTokens(messages);
          messages = step % 2 ? compactor.compactForCheckpointResume(messages,
            {role:'user',content:'<resume-checkpoint>continue</resume-checkpoint>'}, {aggressive:true})
            : await compactor.compact(messages, undefined, undefined, {forceFullCompact:true});
          const wire = JSON.stringify(messages);
          for (const marker of ['project-policy','user-rules','no extra dependencies',latest]) {
            assert(wire.includes(marker), 'lost ' + marker + ' at step ' + step);
          }
          assert(estimateMessagesTokens(messages) < input, 'failed to compress');
          assertPairs(messages);
        }
      }));
  }
}

// No shared keywords are required between each English and Chinese question.
// A decoy workspace has the same terms, higher confidence and a different answer.
const topics = [
  ['Run Vitest for unit tests with pnpm. 单元测试使用 pnpm。', 'vitest', 'Which runner handles unit tests?', '单元测试命令'],
  ['Production release uses a signed tag. 生产发布需要签名标签。', 'release', 'release signing rules', '生产发布要求'],
  ['Database migrations run with Alembic. 数据库迁移工具。', 'alembic', 'How are migrations applied?', '数据库迁移规范'],
  ['Cache invalidation follows Redis key expiration. 缓存过期策略。', 'redis', 'Redis timeout', '缓存有效期'],
  ['Browser end-to-end checks use Playwright. 浏览器端到端检查。', 'playwright', 'Which browser checks do we run?', '端到端测试'],
  ['HTTP authentication uses a session cookie. 身份认证依赖会话。', 'cookie', 'authentication policy', '身份认证流程'],
  ['The retry budget is three attempts. 网络重试上限三次。', 'backoff', 'retry attempts limit', '网络重试几次'],
  ['Build the desktop application with Electron. 桌面打包流程。', 'electron', 'desktop builds', '桌面客户端打包'],
  ['Tracing uses OpenTelemetry. 链路追踪采样率。', 'observability', 'observability', '链路追踪配置'],
  ['Object storage uses S3. 对象存储接口。', 's3', 'object storage API', '对象存储用什么'],
  ['Continuous integration runs on Linux. 持续集成使用 Linux。', 'ci', 'CI platform', '持续集成环境'],
  ['Schema changes require review. 表结构变更需要评审。', 'schema', 'schema review process', '表结构变更'],
] as const;

async function memoryCases(root: string) {
  for (const [i, [description, tag]] of topics.entries()) {
    for (const project of ['云端', '云端服务']) {
      const target = project === '云端';
      const filename = (target ? 'local' : 'foreign') + i + '.md';
      await writeFile(path.join(root, filename), [
        '---', 'type: project', 'description: ' + description, 'confidence: ' + (target ? '0.85' : '0.99'),
        'tags: project:' + project + ', topic:' + tag, '---', '',
        description + (target ? ' Active.' : ' DECOY.'),
      ].join('\n'));
    }
  }
  for (const [i, label] of ['old', 'corrected', 'inferred'].entries()) {
    const file = path.join(root, label + '.md');
    await writeFile(file, [
      '---', 'type: feedback', 'level: preference',
      'evidenceStrength: ' + (i === 2 ? 'inferred' : 'explicit'),
      'tags: project:云端, pref:branch', 'confidence: ' + (i === 1 ? '0.78' : '0.97'),
      'description: branch convention 分支命名约定', '---', '',
      label + ' branch convention for this repository',
    ].join('\n'));
    const t = Date.now() / 1000 - 60 + i;
    await utimes(file, t, t);
  }
  const recall = (query: string) => recallRelevantMemories(query, root, null, new Set(), 3, new Set(),
    false, {workspaceRoot:path.join(root, '云端'), relaxed:true});
  for (const [i, [,,en,zh]] of topics.entries()) {
    for (const query of [en,zh]) await check('memory',query, async () => {
      const result = await recall(query);
      assert.equal(result.memories[0]?.filename, 'local' + i + '.md');
      assert(!result.memories.some(row => row.filename.startsWith('foreign')), 'workspace leak');
      assert(result.facts.every(f => !f.factText.includes('DECOY')), 'foreign fact returned');
    });
  }
  for (const [i, [,, english]] of topics.entries()) {
    await check('memory', 'noise-' + i, async () => {
      const results = await recall(english);
      // Other project memories with no shared search terms should not be expanded by project tag alone.
      for (const item of results.memories.slice(1)) {
        const words = english.toLowerCase().match(/[a-z]{2,}/g) ?? [];
        const haystack = [item.description, item.contentPreview, ...item.tags].join(' ').toLowerCase();
        assert(words.some(w => haystack.includes(w)), 'irrelevant extra ' + item.filename + ' for ' + english);
      }
    });
  }
  for (const query of ['branch convention','分支命名约定']) {
    await check('memory', query, async () => {
      const result = await recall(query);
      assert.equal(result.memories[0]?.filename, 'corrected.md');
      const excluded = new Set([path.join(root, 'corrected.md')]);
      const repeat = await recallRelevantMemories(query, root, null, excluded, 3, new Set(), false,
        {workspaceRoot:path.join(root, '云端'), relaxed:true});
      assert(!repeat.memories.length, 'superseded preference resurfaced');
    });
  }
  for (const query of ['unrelated nebula', '明天天气', 'baseball score', '午饭吃什么']) {
    await check('memory', query, async () => assert.equal((await recall(query)).memories.length, 0));
  }
}

async function main() {
  process.env.ICE_EVAL_MODE = '1';
  delete process.env.ICE_CONTEXT_WINDOW;
  const root = await mkdtemp(path.join(tmpdir(), 'ice-runtime-eval-'));
  process.env.ICE_USER_MEMORY_DIR = path.join(root, 'empty-user');
  const log = console.log;
  if (!process.argv.includes('--verbose')) console.log = console.warn = console.debug = console.error = () => {};
  try {
    await harnessCases(root);
    await contextCases();
    await memoryCases(root);
  } finally {
    await drainRecallMetadata();
    await rm(root, {recursive:true, force:true});
  }
  const results = sections.map(module => {
    const subset = cases.filter(c => c.module === module);
    const passed = subset.filter(c => !c.error).length;
    return {module, passed, total: subset.length, score: Number((10 * passed / subset.length).toFixed(2))};
  });
  const failures = cases.filter(c => c.error);
  log(JSON.stringify({suite:'runtime-v1', seed, mode:'offline', results, failures}, null, 2));
  if (failures.length) process.exitCode = 1;
}

main().catch(error => {
  process.stderr.write(String(error?.stack ?? error) + '\n');
  process.exitCode = 1;
});
