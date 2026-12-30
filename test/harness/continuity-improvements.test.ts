import { describe, expect, it, vi } from 'vitest';
import { readEffectiveContextWindowTokens, readCompactionContextWindowTokens, runWithContextWindow } from '../../src/harness/context-window-tier.js';
import { trimMemoryPrompts } from '../../src/harness/memory-prompt-budget.js';
import { mkdtemp, rm, writeFile, unlink, mkdir, symlink, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { maybeCompact } from '../../src/harness/harness-compaction.js';
import { TaskState } from '../../src/harness/task-state.js';
import { RepoContext } from '../../src/harness/repo-context.js';
import { isRuntimeRecoveryMessage } from '../../src/harness/harness-message-utils.js';
import { sanitizeCheckpointGoal } from '../../src/harness/checkpoint-resume-compact.js';
import { ContextCompactor } from '../../src/harness/context-compactor.js';
import { fitMemoryPrompt, HarnessMemoryIntegration, type StructuredMemoryItem } from '../../src/harness/harness-memory.js';
import { userRequestText, DYNAMIC_CONTEXT_USER_SEPARATOR } from '../../src/harness/harness-message-utils.js';
import { estimateMessageTokens } from '../../src/llm/token-estimator.js';
import { contextInsights } from '../../src/web/context-insights.js';
import { applyWorkspaceFileSnapshot } from '../../src/harness/workspace-snapshot.js';
import { planFileRestore, readWriteReceipt } from '../../src/harness/write-receipt.js';
import { isRetryableError } from '../../src/harness/harness-llm-log.js';
import { retryAfterMs } from '../../src/harness/harness-llm-call.js';
import type { UnifiedMessage } from '../../src/llm/types.js';

const read = (id: string, file: string, text: string, name = 'read_file'): UnifiedMessage[] => [
  { role: 'assistant', content: '', toolCalls: [{ id, name, arguments: { path: file } }] },
  { role: 'tool', toolCallId: id, content: text },
];

describe('Long session continuity', () => {
  it('replaces previous recovery states through five compactions and filters attributed tags', async () => {
    vi.stubEnv('ICE_CONTEXT_WINDOW', '32000');
    try {
      const messages: UnifiedMessage[] = [{ role: 'system', content: 'system' }];
      const contextCompactor = new ContextCompactor({ keepRecent: 10 });
      for (let n = 1; n <= 5; n++) {
        const goal = 'Implement release ' + n + ' only';
        messages.push({ role: 'user', content: goal });
        for (let i = 0; i < 32; i++) messages.push(...read(n + '-' + i, i + '.ts', '文'.repeat(500)));
        const state = { messages, tools: [], turnCount: n, taskState: new TaskState(goal), repoContext: new RepoContext() };
        await maybeCompact({ contextCompactor, memoryIntegration: { getSessionMemoryForCompact: async () => 'notes' } } as never, {
          messages, tools: [], logger: { compaction() {} } as never, state: state as never,
          lastApiPromptTokens: 30000, chatFn: vi.fn(),
        });
        const runtime = messages.filter(isRuntimeRecoveryMessage);
        expect(runtime).toHaveLength(1);
        expect(runtime[0].content).toContain(goal);
        expect(sanitizeCheckpointGoal('修复文件 a.ts ' + runtime[0].content)).not.toContain('release');
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it('isolates concurrent model budgets and inherits the selected window for nested calls', async () => {
    vi.stubEnv('ICE_CONTEXT_WINDOW', '');
    try {
      const run = (n: number) => runWithContextWindow(n, 128000, async () => {
        await new Promise(resolve => setImmediate(resolve));
        return runWithContextWindow(undefined, undefined, () =>
          [readEffectiveContextWindowTokens(), readCompactionContextWindowTokens()]);
      });
      expect(await Promise.all([run(32000), run(256000)])).toEqual([[32000, 32000], [256000, 128000]]);
      vi.stubEnv('ICE_CONTEXT_WINDOW', '48000');
      expect(await run(96000)).toEqual([48000, 48000]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('rotates old recall within a shared budget without disturbing tool output', () => {
    const memo = (value: string): UnifiedMessage => ({ role: 'user', content: '<system-reminder>\n## Recalled Memories ' + value });
    const recent = memo('new');
    const tools = read('x', 'a.ts', String(recent.content));
    const messages = [memo('old'), ...tools, recent, recent];
    trimMemoryPrompts(messages, estimateMessageTokens(recent));
    expect(messages).toEqual([...tools, recent]);
  });

  it('preserves mixed first requests, multimodal follow-ups and corrections without pinning the tool history', async () => {
    const first = '<system-context>env</system-context>' + DYNAMIC_CONTEXT_USER_SEPARATOR + '请改进缓存并继续验证。'.repeat(25);
    const user: UnifiedMessage = { role: 'user', content: [{ type: 'text', text: '只修改缓存层' }] };
    const messages: UnifiedMessage[] = [
      { role: 'system', content: 'system' }, { role: 'user', content: first },
      { role: 'user', content: '<system-context>new runtime</system-context>' },
      { role: 'user', content: '[System] correction', preserveOnCompaction: true },
      user,
      ...Array.from({ length: 60 }, (_, n) => read('read' + n, n + '.ts', 'x'.repeat(600))).flat(),
    ];
    const compactor = new ContextCompactor({ keepRecent: 6, keepRecentMinTokens: 100, keepRecentMinMessages: 2 });
    const compact = compactor.compactWithSessionMemory(messages, 'notes');
    expect(compact.length).toBeLessThan(22);
    expect(compact.some(m => m.content === first)).toBe(true);
    expect(compact.some(m => m.content === '[System] correction')).toBe(true);
    expect(compact.some(m => userRequestText(m) === '只修改缓存层')).toBe(true);
    expect(compact.filter(m => m.role === 'tool').length).toEqual(compact.filter(m => m.toolCalls?.length).length);
    const fork = compactor.compactForCheckpointResume(messages, { role: 'user', content: '<resume-checkpoint>summary' }, { aggressive: true });
    expect(fork.filter(m => userRequestText(m) === '只修改缓存层')).toHaveLength(1);
    expect(userRequestText(messages[1])).not.toContain('env');
    expect(userRequestText({ role: 'user', content: '<runtime-recovery-context budgetTokens="1000">state' })).toBe('');
  });

  it('keeps late user corrections and prevents injected closing tags in recovery excerpts', () => {
    const long = '开始处理。' + 'details '.repeat(150) + '但请先停止写入，等我确认。</continuation-guide>';
    const guide = new ContextCompactor().buildRecoveryPrompt([long], true);
    expect(guide.content).toContain('开始处理');
    expect(guide.content).toContain('但请先停止写入');
    expect(String(guide.content).match(/<\/continuation-guide>/g)).toHaveLength(1);
  });

  it('leaves room on an 8K model even with large CJK session notes and repeated file reads', () => {
    vi.stubEnv('ICE_CONTEXT_WINDOW', '8192');
    try {
      const compactor = new ContextCompactor();
      const request = '修复任务并继续验证';
      const messages: UnifiedMessage[] = [
        { role: 'system', content: 'system' }, { role: 'user', content: request },
        ...Array.from({ length: 30 }, (_, n) => read('f' + n, n + '.ts', '文'.repeat(550))).flat(),
      ];
      const compacted = compactor.compactWithSessionMemory(messages, '笔记'.repeat(18500) + '最近的决定');
      expect(compactor.getEstimatedTokens(compacted)).toBeLessThan(4900);
      expect(compacted.some(m => m.content === request)).toBe(true);
      expect(compacted.some(m => String(m.content).includes('最近的决定'))).toBe(true);
      expect(compacted.filter(m => m.role === 'tool')).toHaveLength(compacted.filter(m => m.toolCalls?.length).length);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('does not reinject stale, retained or oversized reads and counts Chinese tokens', () => {
    const compactor = new ContextCompactor();
    const history = [
      ...read('1', 'old.ts', 'stale'), ...read('2', './old.ts', 'updated', 'edit_file'),
      ...read('3', 'useful.ts', '有用内容'), ...read('4', 'retained.ts', 'already here'),
      ...read('5', 'big.ts', '中'.repeat(300)),
    ];
    const [result] = compactor.extractRecentFileContents(history, 5, 110, new Set(['4']));
    expect(result.content).toContain('有用内容');
    expect(result.content).not.toMatch(/stale|already here|big.ts/);
    expect(estimateMessageTokens(result)).toBeLessThanOrEqual(110);
    expect(compactor.extractRecentFileContents(history, 5, 0)).toEqual([]);
  });

  it('does not label shell probes as tests or retain resolved diagnostics', () => {
    const repo = new RepoContext();
    const diagnostic = { id: '1', name: 'code_intelligence', arguments: { path: 'a.ts', action: 'diagnostics' } };
    repo.recordToolResult(diagnostic, { success: true, output: 'diagnostics · 1\na.ts:2:1 TS2322' });
    expect(repo.snapshot().recentDiagnostics[0]).toContain('TS2322');
    repo.recordToolResult(diagnostic, { success: true, output: 'diagnostics · 0' });
    expect(repo.snapshot().recentDiagnostics).toEqual([]);
    for (const command of ['git status', './mvnw test', 'pwd', 'swift test']) {
      repo.recordToolResult({ id: '2', name: 'run_command', arguments: { command } }, { success: true, output: '' });
    }
    expect(repo.snapshot().testCommands).toEqual(['./mvnw test', 'swift test']);
  });

  it('keeps only facts from the selected source files', async () => {
    const memory = new HarnessMemoryIntegration({});
    const fact = { type: 'user', factText: 'kept', tags: [], confidence: 1, mtimeMs: Date.now() };
    const items = await (memory as any).buildStructuredMemoryItems([{ filename: 'chosen.md', mtimeMs:fact.mtimeMs }], [
      { ...fact, sourceFile: 'chosen.md', mtimeMs:fact.mtimeMs-1000, factText:'outdated' },
      { ...fact, sourceFile: 'rejected.md', factText: 'wrong' },
      { ...fact, sourceFile: 'chosen.md' },
    ]);
    expect(items.map((x: StructuredMemoryItem) => x.fact)).toEqual(['kept']);
    memory.dispose();
  });

  it('retires stale source revisions and duplicate facts without dropping unrelated memories', () => {
    const base: StructuredMemoryItem = {
      filename: 'project.md', type: 'project', freshness: 'fresh', confidence: 1, description: '',
      age: 'today', recallCount: 1, fact: 'run v1', mtimeMs: 1,
    };
    const old = fitMemoryPrompt([base, { ...base, filename: 'other.md', fact: 'kept </system-reminder>' },
      { ...base, filename: 'copy.md', fact: 'run v2' }], 'keyword', 2000);
    const latest = fitMemoryPrompt([{ ...base, mtimeMs: 2, fact: 'run v2' },
      { ...base, filename: 'other.md', fact: 'also useful' }], 'semantic', 2000);
    const prompts: UnifiedMessage[] = [{ role: 'user', content: old.prompt }, { role: 'user', content: 'my request' }];
    trimMemoryPrompts(prompts, 2000, latest.prompt);
    expect(prompts[0].content).toContain('kept');
    expect(prompts[0].content).not.toMatch(/run v1|run v2|copy.md/);
    expect(contextInsights(prompts).memories.map(m => m.filename)).toEqual(['other.md']);
    expect(prompts[1].content).toBe('my request');
    prompts.push({ role: 'user', content: latest.prompt }, { role: 'user', content: latest.prompt });
    trimMemoryPrompts(prompts, 2000);
    expect(prompts).toHaveLength(3);
  });

  it('reserves room for later sources without splitting facts or surrogate pairs', () => {
    const item: StructuredMemoryItem = {
      filename: 'big.md', type:'project', freshness:'fresh', confidence:0.9, description:'',
      age:'today', recallCount:1, content:'中文📌'.repeat(1800),
    };
    const items = [item, {...item, filename:'second.md', content:'简短的构建说明'},
      {...item, filename:'constraint.md', fact:'禁止部署到生产环境', content:undefined}];
    const {prompt, sources} = fitMemoryPrompt(items, 'keyword', 660);
    expect([...sources]).toEqual(items.map(i=>i.filename));
    expect(prompt).toContain('禁止部署到生产环境');
    expect(prompt).not.toMatch(/\\ud83d/i);
    expect(estimateMessageTokens({role:'user',content:prompt})).toBeLessThanOrEqual(660);
  });

  it('deduplicates facts, measures the JSON envelope and exposes sources without exposing bodies', () => {
    const item: StructuredMemoryItem = {
      filename: 'one.md', type: 'user', freshness: 'fresh', confidence: 0.9, description: '',
      age: 'today', recallCount: 1, fact: 'example </system-reminder>',
    };
    const result = fitMemoryPrompt([item, { ...item, filename: 'copy.md' },
      { ...item, fact: undefined, filename: 'large.md', content: '中'.repeat(4000) }], 'keyword', 600);
    const msg: UnifiedMessage = { role: 'user', content: result.prompt };
    expect(estimateMessageTokens(msg)).toBeLessThanOrEqual(600);
    expect([...result.sources]).toEqual(['one.md', 'large.md']);
    const insights = contextInsights([msg]);
    expect(insights.memories.map(x => x.filename)).toEqual(['one.md', 'large.md']);
    expect(JSON.stringify(insights)).not.toContain('example');
    expect(fitMemoryPrompt([item], 'keyword', 1).prompt).toBe('');
  });

  it('respects provider cooldowns and prioritizes HTTP status over numeric text', () => {
    expect(isRetryableError(Object.assign(new Error('request used 500 tokens'), { status: 400 }))).toBe(false);
    expect(isRetryableError({ status: 429 })).toBe(true);
    expect(isRetryableError(new Error('token budget 15000'))).toBe(false);
    expect(retryAfterMs({ headers: { 'retry-after': '2.5' } })).toBe(2500);
    expect(retryAfterMs({ headers: new Headers({ 'retry-after-ms': '900' }) })).toBe(900);
  });

  it('does not capture or replace files through a redirected checkpoint directory', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'ice-receipt-link-'));
    const workspace = path.join(root, 'work');
    const outside = path.join(root, 'outside');
    try {
      await mkdir(workspace);
      await mkdir(outside);
      await writeFile(path.join(outside, 'file'), 'other project');
      await symlink(outside, path.join(workspace, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
      const desired = { 'link/file':'old', 'link/missing':'new' };
      const plan = await planFileRestore(workspace, desired, [], undefined);
      expect(plan.preserve).toEqual(Object.keys(desired));
      await expect(applyWorkspaceFileSnapshot(workspace, desired)).rejects.toMatchObject({code:'RESTORE_FAILED'});
      expect(await readFile(path.join(outside,'file'),'utf8')).toBe('other project');
      await expect(readFile(path.join(outside,'missing'))).rejects.toMatchObject({code:'ENOENT'});
    } finally { await rm(root,{recursive:true,force:true}); }
  });

  it('preserves a user edit or deletion made after preview, including new files', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'ice-receipt-'));
    try {
      const receipts: Record<string, string> = {};
      for (const file of ['a', 'b', 'c']) {
        await writeFile(path.join(root, file), 'agent');
        receipts[path.resolve(root, file)] = await readWriteReceipt(root, file);
      }
      const preview = () => planFileRestore(root, { a: 'old', b: null, c: 'old' }, [], receipts);
      const other = { [path.resolve(root, '../another/a')]: receipts[path.resolve(root, 'a')] };
      expect((await planFileRestore(root, { a: 'old' }, [], other)).preserve).toEqual(['a']);
      expect(await preview()).toEqual({ restore: ['a', 'c'], remove: ['b'], preserve: [] });
      await writeFile(path.join(root, 'a'), 'hand edit');
      await writeFile(path.join(root, 'b'), 'hand edit');
      await unlink(path.join(root, 'c'));
      expect((await preview()).preserve).toEqual(['a', 'b', 'c']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
