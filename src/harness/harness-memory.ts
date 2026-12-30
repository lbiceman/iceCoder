/** Coordinates request-scoped recall, session notes and long-term extraction. */
import path from 'node:path';
import { currentTurnMessages, sessionMemoryRuntime, type SessionMemoryRuntime } from './session-memory-runtime.js';
import { updateSessionNotes } from './session-notes-writer.js';
import { projectMemory, type RequestMemory } from './request-memory.js';
import { independentObservation, revisionTargets, trackExtraction, waitForRelatedExtraction } from './memory-learning.js';
import { readNotesVersion } from './notes-coverage.js';
import { writeFileAtomic } from '../memory/file-memory/atomic-write.js';
import { existsSync, promises as fs } from 'node:fs';
import type { HarnessStepEvent, MemoryStepKind, StopReason } from './types.js';
import type { UnifiedMessage } from '../llm/types.js';
import type { LLMAdapterInterface } from '../llm/types.js';
import type { FileMemoryManager } from '../memory/file-memory/file-memory-manager.js';
import type { MemoryHeader } from '../memory/file-memory/types.js';
import { scanMemoryFiles } from '../memory/file-memory/index.js';
import { getScannerCache } from '../memory/file-memory/memory-scanner-cache.js';
import { recallRelevantMemories, filterByContextRelevance, filterByBudget, invalidateRescueCache, scanRecallSources, dedupeConflictingMemories, LLM_RECALL_TIMEOUT_MS } from '../memory/file-memory/memory-recall.js';
import { isMemoryLookupOnly } from '../memory/file-memory/memory-lookup.js';
import { LLMMemoryExtractor } from '../memory/file-memory/memory-llm-extractor.js';
import { autoExtractionLimit } from '../memory/file-memory/memory-config.js';
import { MemoryDream } from '../memory/file-memory/memory-dream.js';
import { scheduleAutoDream } from '../memory/file-memory/memory-dream-runner.js';
import { getMemoryTelemetry } from '../memory/file-memory/memory-telemetry.js';
import {
  EMPTY_RECALL_COOLDOWN_ROUNDS,
  EMPTY_RECALL_STREAK_BEFORE_COOLDOWN,
} from './harness-constants.js';
import type { MemoryTelemetry, RecallTelemetry } from '../memory/file-memory/memory-telemetry.js';
import { estimateMessageTokens, estimateMessagesTokens } from '../llm/token-estimator.js';
import {
  clipMessagesForExtraction, countToolCallsSince, EXTRACTION_CHUNK_SIZE,
  getLatestUserMessage, hasMemoryWritesSince, hasTopicShifted, selectMemoryText,
} from './memory-conversation.js';
import { buildStructuredMemoryItems, filterMemoriesForExecutionIntent, fitMemoryPrompt } from './memory-recall-view.js';
export { countExtractionConversationMessages, hasTopicShifted, isEligibleLatestUserMessageContent } from './memory-conversation.js';
export { fitMemoryPrompt } from './memory-recall-view.js';
export type { StructuredMemoryItem } from './memory-prompt-budget.js';
import { isMemoryPrompt, memoryPromptBudget, refreshMemoryPrompts, parseMemoryPrompt, trimMemoryPrompts, type StructuredMemoryItem } from './memory-prompt-budget.js';
import { readEffectiveContextWindowTokens } from './context-window-tier.js';
import { evaluateMemoryExtractionGate, type MemoryExtractionGateResult } from './memory-extraction-gate.js';
import {
  isSessionContextWriteStale,
} from './session-context-write-gate.js';
import {
  MEMORY_MAX_RELEVANT,
  SESSION_MAX_EXTRACT_WRITES,
  EXTRACTION_MAX_CHUNKS_PER_RUN,
  DEFAULT_LLM_EXTRACTION_CONFIG,
  resolveUserMemoryDir,
} from '../memory/file-memory/memory-config.js';
import {
  registerAgentMemoryWriteGuard,
  createRememberSignalWriteGuard,
  hasExplicitRememberWriteRequest,
  declinesMemoryWrite,
  getOrCreateSessionLongTermMemoryWriteCap,
  releaseRememberGuard,
  type LongTermMemoryWriteCap,
} from '../memory/file-memory/memory-write-pipeline.js';

function formatMemoryFilenameListForPet(memories: { filename: string }[], maxNames: number): string {
  if (!memories.length) return '';
  const parts = memories.slice(0, maxNames).map(m => m.filename.replace(/\.md$/i, ''));
  let s = parts.join('、');
  if (memories.length > maxNames) s += ` 等共 ${memories.length} 条`;
  return s;
}

/**
 * 生成冰豆气泡文案：明确表示记忆已作为本轮 **发给模型的 user 消息** 注入上下文（`buildCoNMemoryPrompt`）。
 * 与回合末 WebSocket `memory_notice`（💾 被动提取写入磁盘）区分。
 *
 * @param phase `coarse` = 首轮 LLM 前粗召回；`standard` = 标准召回
 */
export function formatMemoryInjectionPetMessage(
  memories: { filename: string }[],
  phase: 'standard' | 'coarse',
  maxNames = 3,
): string {
  const list = formatMemoryFilenameListForPet(memories, maxNames);
  const head =
    phase === 'coarse'
      ? '首轮已把记忆并入本回合提示'
      : '已把记忆并入本回合提示';
  if (!list) return `${head}（模型将参考这些记忆）`;
  return `${head}：${list}`;
}

function emitMemoryStep(
  onStep: ((event: HarnessStepEvent) => void) | undefined,
  memoryKind: MemoryStepKind,
  memoryDetail?: string,
): void {
  if (!onStep) return;
  onStep({
    type: 'memory_event',
    memoryKind,
    memoryDetail,
  });
}
/** 粗召回倍数 */
const COARSE_RECALL_MULTIPLIER = 6;
/** 回退召回倍数 */
const FALLBACK_RECALL_MULTIPLIER = 2;
/** 标准召回最短间隔（毫秒）；同样 manifest + 用户问题且上轮已注入时跳过。0=禁用。ICE_STANDARD_RECALL_COOLDOWN_SEC */
const STANDARD_RECALL_COOLDOWN_MS = (() => {
  const raw = process.env.ICE_STANDARD_RECALL_COOLDOWN_SEC;
  if (raw === undefined || raw === '') return 5 * 60 * 1000;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return 5 * 60 * 1000;
  if (n <= 0) return 0;
  return n * 1000;
})();
function standardRecallCooldownKey(manifestHash: string, userMsg: string, topicSwitched: boolean): string {
  return `${manifestHash}\n${userMsg}\n${topicSwitched ? '1' : '0'}`;
}

import {
  sequential,
  drainExtractions,
  type ExtractionQueueContext,
} from '../memory/file-memory/memory-concurrency.js';
import {
  getCasualExtractionConfig,
  getExtractionConfig,
  getRecallConfig,
  getRelevanceGateConfig,
  getFeedbackConfig,
} from '../memory/file-memory/memory-remote-config.js';
import {
  getSessionMemoryContent,
  truncateSessionMemoryForCompact,
  isSessionMemoryEmpty,
  parsePersistedRuntime,
  type SessionMemoryState,
} from '../memory/file-memory/session-memory.js';
import type { TaskIntent, TaskStateSnapshot, RepoContextSnapshot } from '../types/runtime-snapshot.js';
import type { TaskState } from './task-state.js';
import type { RepoContext } from './repo-context.js';

/**
 * HarnessMemoryIntegration 配置。
 */
export interface HarnessMemoryConfig {
  onNotice?: (notice: string) => void;
  readOnly?: boolean;
  memoryDir?: string;
  fileMemoryManager?: FileMemoryManager;
  /** 会话数据目录（会话笔记） */
  sessionDir?: string;
  /** 会话 id（用于 session-notes 隔离；未提供回退 'default'） */
  sessionId?: string;
  /** 工作区根目录（用于 package.json 锚定） */
  workspaceRoot?: string;
  /** 为 true 时不注入召回记忆（子 Agent） */
  disabled?: boolean;
}

/** 记忆注入模式 */
export type InjectMemoryMode = 'default' | 'coarse_pre_llm' | 'casual_light';

/** 标准召回里的精排 / 救援最长等待。超时后用关键词结果，不再堵住主模型。 */
export const MEMORY_SIDE_QUERY_TIMEOUT_MS = LLM_RECALL_TIMEOUT_MS;

/** 侧边模型调用：到点返回 fallback，并中止尚未结束的请求。 */
export async function raceMemorySideQuery<T>(
  work: (signal: AbortSignal) => Promise<T>,
  fallback: T,
  timeoutMs = MEMORY_SIDE_QUERY_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(controller.signal),
      new Promise<T>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(fallback);
        }, timeoutMs);
      }),
    ]);
  } catch {
    return fallback;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Harness 记忆集成（v3）。
 *
 * 生命周期：
 * 1. onLoopStart(userMessage, llmAdapter) — 循环开始，启动预取
 * 2. injectMemoryContext(messages) — 工作中只读召回，不写盘
 * 3. onLoopEnd(..., { stopReason }) — 仅 model_done 后后台提取 + 会话笔记 + dream
 * 4. getSessionMemoryForCompact() — 压缩时获取会话笔记（保持连续性）
 * 5. dispose() — 清理资源
 */
export class HarnessMemoryIntegration {
  private memoryDir: string;
  private sessionId: string;
  private fileMemoryManager?: FileMemoryManager;
  private telemetry: MemoryTelemetry;

  // ── 闭包隔离的状态 ──
  private readonly runtime: SessionMemoryRuntime;
  private readonly writeGuard = createRememberSignalWriteGuard(() => this.activeUserMessageForGate());
  private readonly readOnly: boolean;
  private readonly notice?: (notice: string) => void;
  private sessionMemoryState: SessionMemoryState;

  // ── 每次 dream 使用新实例（闭包隔离） ──
  private memoryDream: MemoryDream;
  // ── 每次提取使用新实例（闭包隔离） ──
  private llmExtractor: LLMMemoryExtractor;

  // ── 运行时状态 ──
  private llmAdapter: LLMAdapterInterface | null = null;
  private currentUserMessage = '';
  /** 本轮用户原始消息（非 sessionGoalAnchor，供 E6 / Extract 门控） */
  private triggerUserMessage = '';
  /** 已展示过的记忆文件路径（跨轮次去重） */
  private surfacedMemoryPaths = new Set<string>();
  /** 上次记忆注入时的用户消息（用于话题切换检测） */
  private lastInjectionUserMessage = '';
  /** 本轮是否已注入记忆（每轮 user 消息最多注入一次） */
  private injectedForCurrentMessage = false;
  private supplements: string[] = [];
  /** 记忆目录是否存在（延迟检测，避免对不存在的目录触发提取） */
  private memoryDirExists: boolean | null = null;
  /** 被动确认队列 — 提取完成后暂存摘要，下次返回时附加给用户 */
  private notify(notice: string): void {
    if (this.notice) this.notice(notice);
    else this.runtime.notices.push(notice);
  }
  /** 会话内去重：已注入的记忆 ID 集合（manifest 变化时清空） */
  private injectedMemoryIds = new Set<string>();
  /** 上次 manifest 指纹（用于检测记忆文件变化） */
  private lastManifestHash = '';
  private refreshPending = false;
  private recallRows: MemoryHeader[] = [];
  private projecting = false;
  private recordSelected?: (rows: MemoryHeader[]) => void;
  /** 记忆目录是否有有效记忆文件（延迟检测，manifest 变化时刷新） */
  private hasMemories: boolean | null = null;
  /** 连续空召回计数（用于冷却机制） */
  private consecutiveEmptyRecalls = 0;
  /** 空召冷却剩余轮次（冷却期间跳过标准召回；首轮粗召回不受此处约束） */
  private emptyRecallCooldown = 0;
  private lastCoarsePreLlmMessage = '';
  /** 工作区根（package.json） */
  private workspaceRoot: string;
  // ── sequential 包装的函数 ──
  private sequentialExtract: (ctx: ExtractionQueueContext) => Promise<void>;
  private sequentialAdjustConfidence: (filenames: string[], delta: number) => Promise<void>;

  /** 标准召回冷却：上次完成的 query+manifest 键 */
  private lastStandardRecallCooldownKey = '';
  private lastStandardRecallCompleteAt = 0;
  private lastStandardRecallInjected = false;
  /** onLoopEnd 时任务 intent，供 casual 提取门控 */
  private loopEndTaskIntent?: TaskIntent;
  /** onLoopEnd 累计输入 token（提取 minTokens 门控） */
  private loopEndTotalInputTokens?: number;
  /** onLoopEnd 时已运行命令（ops 门控） */
  private loopEndCommandsRun: string[] = [];
  private get learningScope() {
    return JSON.stringify([path.resolve(this.memoryDir), path.resolve(this.workspaceRoot), resolveUserMemoryDir()]);
  }

  /** 本会话自动新增次数，更新已有主题不消耗新增额度。 */
  private get sessionSuccessfulExtractCount() { return this.runtime.successful; }
  private set sessionSuccessfulExtractCount(n: number) { this.runtime.successful = n; }
  /** 本会话 Extract 累计写盘条数 */
  private sessionExtractWrittenCount = 0;
  /** Only legacy file tool writes share the automatic extraction guard. */
  private sessionMemoryWriteCap!: LongTermMemoryWriteCap;
  private readonly disabled: boolean;

  constructor(config: HarnessMemoryConfig) {
    this.disabled = config.disabled === true;
    this.memoryDir = config.memoryDir || 'data/memory-files';
    this.sessionId = config.sessionId || 'default';
    this.fileMemoryManager = config.fileMemoryManager;
    this.telemetry = getMemoryTelemetry();

    this.workspaceRoot = config.workspaceRoot ?? process.cwd();

    this.runtime = sessionMemoryRuntime(config.sessionDir, this.sessionId, this.workspaceRoot, this.memoryDir);
    this.sessionMemoryState = this.runtime.notes;
    this.notice = config.onNotice;
    this.readOnly = !!config.readOnly || this.disabled;
    this.memoryDream = new MemoryDream();
    this.llmExtractor = new LLMMemoryExtractor({ enablePromptCache: true });

    this.sessionMemoryWriteCap = getOrCreateSessionLongTermMemoryWriteCap(this.sessionId);
    if (!this.readOnly) registerAgentMemoryWriteGuard(this.writeGuard, this.sessionId);
    this.sequentialExtract = ctx => this.runtime.enqueue('extract', () => this._extractMemoriesImpl(ctx));
    this.sequentialAdjustConfidence = sequential(
      async (filenames: string[], delta: number) => {
        await this._adjustConfidenceImpl(filenames, delta);
      },
    );
  }

  /** Never allow the older task goal or injected skill text to authorize writes. */
  private activeUserMessageForGate(): string {
    if (isSessionContextWriteStale(this.sessionId, this.runtime.epoch)) return '';
    return [this.triggerUserMessage, ...this.supplements].join('\n').trim();
  }

  addUserSupplement(text: string): void {
    if (!this.readOnly) this.supplements.push(text);
  }

  canRequestProjectSave(): boolean {
    return !this.readOnly && hasExplicitRememberWriteRequest(this.activeUserMessageForGate());
  }

  get enabled(): boolean {
    return !this.disabled && !!(this.memoryDir || this.fileMemoryManager);
  }

  // ─── 生命周期方法 ───

  /**
   * 循环开始时调用。保存用户消息，启动异步预取。
   * @param sessionGoalAnchor 会话级 goal（召回/任务态用，可能来自历史 Turn）
   * @param llmAdapter sideQuery 用 LLM
   * @param options.triggerUserMessage 本轮用户原始输入（E6 remember 门控必须用它）
   */
  onLoopStart(
    sessionGoalAnchor: string,
    llmAdapter: LLMAdapterInterface | null,
    options?: { triggerUserMessage?: string; messages?: UnifiedMessage[]; workspaceRoot?: string },
  ): void {
    if (options?.workspaceRoot) this.workspaceRoot = options.workspaceRoot;
    if (!this.readOnly) registerAgentMemoryWriteGuard(this.writeGuard, this.sessionId);
    this.currentUserMessage = sessionGoalAnchor;
    this.triggerUserMessage = (options?.triggerUserMessage ?? sessionGoalAnchor).trim();
    this.supplements = [];
    this.llmAdapter = llmAdapter;
    this.injectedForCurrentMessage = false;
    this.lastCoarsePreLlmMessage = '';
    this.memoryDirExists = existsSync(this.memoryDir);
    this.refreshPending = !this.disabled;
    this.hasMemories = null;
    if (this.memoryDirExists && getScannerCache().getCachedCount(this.memoryDir) === 0) {
      getScannerCache().invalidate(this.memoryDir);
    }

    // ── 用户反馈检测 ──
    if (!this.readOnly && !declinesMemoryWrite(this.triggerUserMessage) && !isMemoryLookupOnly(this.triggerUserMessage)) {
      this.detectFeedback(this.triggerUserMessage);
    }

    // 异步预取（fire-and-forget，记忆库为空时跳过）
    if (this.fileMemoryManager && this.memoryDirExists) {
      this.fileMemoryManager.prefetchMemories(this.triggerUserMessage).catch((err) => {
        console.debug('[harness-memory] prefetch failed:', err instanceof Error ? err.message : err);
      });
    }
  }

  /** Run before compaction so removed or corrected facts cannot leak into the next summary. */
  async refreshRetainedMemories(messages: UnifiedMessage[]): Promise<void> {
    if (!this.refreshPending) return;
    this.refreshPending = false;
    await waitForRelatedExtraction(this.learningScope, this.triggerUserMessage);
    const previous = new Set<string>();
    for (const msg of messages) {
      if (!isMemoryPrompt(msg) || typeof msg.content !== 'string') continue;
      for (const item of parseMemoryPrompt(msg.content)?.items ?? []) previous.add(item.filename);
    }
    let rows = await scanRecallSources(this.memoryDir, this.workspaceRoot);
    // Direct edits outside the memory manager do not invalidate its TTL cache.
    const watched = rows.filter(row => previous.has(row.filename) || row.evidenceStrength === 'explicit');
    for (let i = 0; i < watched.length; i += 16) {
      const stale = await Promise.all(watched.slice(i, i + 16).map(async row =>
        (await fs.stat(row.filePath).catch(() => null))?.mtimeMs !== (row.fileMtimeMs ?? row.mtimeMs)));
      if (!stale.some(Boolean)) continue;
      getScannerCache().invalidate(this.memoryDir);
      getScannerCache().invalidate(path.resolve(process.env.ICE_USER_MEMORY_DIR ?? 'data/user-memory'));
      rows = await scanRecallSources(this.memoryDir, this.workspaceRoot);
      break;
    }
    const current = dedupeConflictingMemories(rows.filter(row => row.confidence >= 0.2));
    const revisions = new Map(current.map(row => [row.filename, row.mtimeMs]));
    const manifest = JSON.stringify([...revisions]);
    const retained = refreshMemoryPrompts(messages, revisions);
    if (this.lastManifestHash && (manifest !== this.lastManifestHash || !retained.size)) {
      this.lastStandardRecallInjected = false;
      if (manifest !== this.lastManifestHash) {
        this.emptyRecallCooldown = 0;
        this.consecutiveEmptyRecalls = 0;
      }
    }
    if (this.lastManifestHash || previous.size) {
      this.injectedMemoryIds = retained;
      this.surfacedMemoryPaths = new Set(current.filter(row => retained.has(row.filename)).map(row => row.filePath));
    }
    this.recallRows = current;
    this.hasMemories = current.length > 0;
    this.lastManifestHash = manifest;
  }

  /**
   * 注入记忆上下文（v5 — CoN + JSON 结构化读取策略）。
   *
   * LongMemEval 论文证明 Chain-of-Note + JSON 结构化格式是最优的读取策略，
   * 比直接注入文件列表提升 ~10 个百分点的 QA 准确率。
   *
   * 改进点：
   * - 读取召回记忆的完整内容（而非仅 filename + description）
   * - 以 JSON 结构化格式呈现每条记忆的元数据和内容
   * - 附加 Chain-of-Note 指令，要求模型先提取关键信息再推理
   * - 保留话题切换检测和跨轮次去重
   */
  async injectMemoryContext(
    messages: UnifiedMessage[],
    options?: { mode?: InjectMemoryMode; onStep?: (event: HarnessStepEvent) => void;
      project?: (memory: RequestMemory) => void },
  ): Promise<void> {
    if (this.disabled) return;
    if (!this.memoryDir && !this.fileMemoryManager) return;
    await this.refreshRetainedMemories(messages);
    if (options?.project) {
      const view = messages.slice();
      this.projecting = true;
      this.recordSelected = undefined;
      try {
        await this.collectRecall(view, { mode: options.mode });
        options.project(await projectMemory(getLatestUserMessage(messages), view, this.recallRows,
          this.estimateContextWindow(), options.onStep, this.recordSelected));
      } finally {
        this.projecting = false;
      }
      return;
    }
    return this.collectRecall(messages, options);
  }

  private async collectRecall(
    messages: UnifiedMessage[],
    options?: { mode?: InjectMemoryMode; onStep?: (event: HarnessStepEvent) => void },
  ): Promise<void> {
    if (this.hasMemories === false) return;

    const latestUserMsg = getLatestUserMessage(messages) || this.currentUserMessage;
    const onStep = options?.onStep;

    if (options?.mode === 'coarse_pre_llm' || options?.mode === 'casual_light') {
      const topK = options.mode === 'casual_light' ? 2 : 3;
      const phase = options.mode === 'casual_light' ? 'casual_light' : 'coarse_pre_llm';
      await this.injectCoarseKeywordRecall(messages, latestUserMsg, onStep, topK, phase);
      return;
    }

    // 判断是否需要注入
    if (this.injectedForCurrentMessage) {
      // 已经为当前消息注入过 → 检测话题是否切换
      if (!hasTopicShifted(this.lastInjectionUserMessage, latestUserMsg)) {
        return; // 话题未变，跳过
      }
      console.debug('[harness-memory] 检测到话题切换，重新召回记忆');
    }

    // ── 空召回冷却机制 ──
    // 连续多次空召回后暂停几轮，避免无意义的重复扫描；话题切换后旧的空召回不再说明问题
    if (this.emptyRecallCooldown > 0) {
      if (hasTopicShifted(this.lastInjectionUserMessage, latestUserMsg)) {
        this.emptyRecallCooldown = 0;
        this.consecutiveEmptyRecalls = 0;
      } else {
        this.emptyRecallCooldown--;
        return;
      }
    }

    const recallCfg = getRecallConfig();
    // 二级召回：粗召回 6x，精排后取 maxResults；精排失败时 fallback 到 2x
    const finalK = recallCfg.maxResults || MEMORY_MAX_RELEVANT;
    const coarseK = finalK * COARSE_RECALL_MULTIPLIER;
    const fallbackK = finalK * FALLBACK_RECALL_MULTIPLIER;
    // 话题切换信号：用于召回阶段调整类型权重
    const topicSwitched = !!this.lastInjectionUserMessage && hasTopicShifted(this.lastInjectionUserMessage, latestUserMsg);

    let dedupCount = 0;
    const manifestHash = this.memoryDir ? (getScannerCache().getManifestHash(this.memoryDir, {root:this.workspaceRoot}) ?? '') : '';
    const recallCooldownKey = standardRecallCooldownKey(manifestHash, latestUserMsg, topicSwitched);
    const nowMs = Date.now();
    if (
      STANDARD_RECALL_COOLDOWN_MS > 0
      && this.lastStandardRecallInjected
      && nowMs - this.lastStandardRecallCompleteAt < STANDARD_RECALL_COOLDOWN_MS
      && recallCooldownKey === this.lastStandardRecallCooldownKey
    ) {
      console.debug('[harness-memory] 标准召回冷却：已注入且 manifest+query 未变，跳过扫描');
      this.injectedForCurrentMessage = true;
      this.lastInjectionUserMessage = latestUserMsg;
      return;
    }

    let didInjectThisRecall = false;
    let recallResult: Awaited<ReturnType<typeof recallRelevantMemories>> | null = null;

    try {
      // 获取预取结果（如果有的话）
      const prefetchedPaths = new Set<string>();
      if (this.fileMemoryManager) {
        try {
          const prefetched = this.fileMemoryManager.getPrefetchedMemories(latestUserMsg);
          for (const mem of prefetched) {
            prefetchedPaths.add(mem.filePath);
          }
        } catch { /* 预取结果获取失败不影响主流程 */ }
      }

      recallResult = await recallRelevantMemories(
        latestUserMsg,
        this.memoryDir,
        this.llmAdapter,
        this.surfacedMemoryPaths, // 跨轮次去重
        coarseK,
        prefetchedPaths,
        topicSwitched,
        { workspaceRoot: this.workspaceRoot, deferAccounting: this.projecting, sideQueryTimeoutMs: MEMORY_SIDE_QUERY_TIMEOUT_MS },
      );

      if (recallResult.memories.length > 0) {
        // ── 二级召回：LLM 精排 ──
        let selectedMemories = recallResult.memories;

        if (selectedMemories.length > fallbackK && this.llmAdapter) {
          // 候选数远超 finalK → 精排有价值
          selectedMemories = await this.rerankMemories(
            latestUserMsg, selectedMemories, finalK, fallbackK, topicSwitched,
          );
        } else if (selectedMemories.length > finalK) {
          // 候选数略超 finalK → 截断到 finalK，避免注入过多记忆
          selectedMemories = selectedMemories.slice(0, finalK);
          console.debug(`[harness-memory] Truncated to ${finalK} candidates`);
        }
        // else: 候选数 ≤ finalK → 直接全部注入

        // ── 相关性门控：过滤与当前对话无关的记忆 ──
        const relevanceGateCfg = getRelevanceGateConfig();
        selectedMemories = await filterByContextRelevance(
          selectedMemories,
          messages,
          this.llmAdapter,
          relevanceGateCfg,
          topicSwitched,
          MEMORY_SIDE_QUERY_TIMEOUT_MS,
        );

        selectedMemories = filterMemoriesForExecutionIntent(latestUserMsg, selectedMemories);

        if (selectedMemories.length === 0) {
          console.debug('[harness-memory] All memories filtered by relevance gate, skipping injection');
          emitMemoryStep(onStep, 'recall_skipped', '记忆与当前对话相关性不足，已跳过');
          await this.logRecallTelemetry(recallResult, latestUserMsg, 'standard', [], dedupCount);
          return;
        }

        // ── 会话内去重：过滤已注入的记忆 ──
        const recallCfgForDedup = getRecallConfig();
        if (recallCfgForDedup.dedupInSession && this.injectedMemoryIds.size > 0) {
          const beforeCount = selectedMemories.length;
          selectedMemories = selectedMemories.filter(m => !this.injectedMemoryIds.has(m.filename));
          dedupCount = beforeCount - selectedMemories.length;
          if (dedupCount > 0) {
            console.debug(`[harness-memory] In-session dedup: filtered ${dedupCount} already-injected memories`);
          }
          if (selectedMemories.length === 0) {
            console.debug('[harness-memory] All memories deduped, skipping injection');
            emitMemoryStep(onStep, 'recall_skipped', '本轮记忆已注入过');
            await this.logRecallTelemetry(recallResult, latestUserMsg, 'standard', [], dedupCount);
            return;
          }
        }

        // ── 上下文预算过滤：动态调整注入数量 ──
        const recallCfgForBudget = getRecallConfig();
        const budgetRatio = recallCfgForBudget.budgetTokenRatio || 0.05;
        const maxBudget = recallCfgForBudget.maxMemoryBudget || 3000;
        const minBudgetResults = recallCfgForBudget.minBudgetResults || 3;
        const contextWindow = this.estimateContextWindow();
        const memoryBudget = Math.min(Math.floor(contextWindow * budgetRatio), maxBudget);

        if (selectedMemories.length > minBudgetResults) {
          const budgetResult = filterByBudget(selectedMemories, memoryBudget, minBudgetResults);
          if (budgetResult.skippedCount > 0) {
            selectedMemories = budgetResult.filtered;
          }
        }

        // ── v5.1: Fact 粒度 CoN + JSON 结构化读取 ──
        const memoryItems = await this.buildStructuredMemoryItems(
          selectedMemories,
          recallResult.facts,
        );

        const method = recallResult.usedLLM ? 'LLM semantic recall + rerank' : 'keyword fallback';
        const fitted = this.fitRecall(messages, memoryItems, method);
        selectedMemories = selectedMemories.filter(m => fitted.sources.has(m.filename));
        if (!fitted.prompt) {
          await this.logRecallTelemetry(recallResult, latestUserMsg, 'standard', [], dedupCount);
          return;
        }
        // 标记为已展示
        for (const mem of selectedMemories) {
          this.surfacedMemoryPaths.add(mem.filePath);
          this.injectedMemoryIds.add(mem.filename);
        }

        const reminder = fitted.prompt;
        messages.push({ role: 'user', content: reminder });
        didInjectThisRecall = true;
        emitMemoryStep(onStep, 'recall_hit', formatMemoryInjectionPetMessage(selectedMemories, 'standard'));
        await this.logRecallTelemetry(recallResult, latestUserMsg, 'standard', selectedMemories, dedupCount);
        // 召回成功，重置空召回计数
        this.consecutiveEmptyRecalls = 0;
        this.emptyRecallCooldown = 0;
      } else {
        await this.logRecallTelemetry(recallResult, latestUserMsg, 'standard', [], dedupCount);
        // 空召回 → 累计计数，连续多次空召回后冷却若干轮
        emitMemoryStep(onStep, 'recall_empty', '未找到可注入的相关记忆');
        this.consecutiveEmptyRecalls++;
        if (this.consecutiveEmptyRecalls >= EMPTY_RECALL_STREAK_BEFORE_COOLDOWN) {
          this.emptyRecallCooldown = EMPTY_RECALL_COOLDOWN_ROUNDS;
          this.consecutiveEmptyRecalls = 0;
          console.debug(
            `[harness-memory] 连续空召回，冷却 ${EMPTY_RECALL_COOLDOWN_ROUNDS} 轮`,
          );
        }
      }
    } catch (err) {
      console.debug('[harness-memory] recall failed:', err instanceof Error ? err.message : err);
      await this.logRecallTelemetry(recallResult, latestUserMsg, 'standard', [], dedupCount);
    } finally {
      this.lastStandardRecallCooldownKey = recallCooldownKey;
      this.lastStandardRecallCompleteAt = Date.now();
      this.lastStandardRecallInjected = didInjectThisRecall;
    }

    this.injectedForCurrentMessage = true;
    this.lastInjectionUserMessage = latestUserMsg;
  }

  /**
   * 每轮 LLM 前：仅关键词召回 top-K，不调用侧边 LLM。
   * 不设置 injectedForCurrentMessage。工具轮之后仍走关键词，除非话题切换或在问约定。
   */
  private async injectCoarseKeywordRecall(
    messages: UnifiedMessage[],
    latestUserMsg: string,
    onStep?: (event: HarnessStepEvent) => void,
    topK = 3,
    recallPhase: 'coarse_pre_llm' | 'casual_light' = 'coarse_pre_llm',
  ): Promise<void> {
    if (!latestUserMsg.trim()) return;
    if (this.lastCoarsePreLlmMessage === latestUserMsg) return;

    let dedupCount = 0;
    let recallResult: Awaited<ReturnType<typeof recallRelevantMemories>> | null = null;

    try {
      const prefetchedPaths = new Set<string>();
      if (this.fileMemoryManager) {
        try {
          const prefetched = this.fileMemoryManager.getPrefetchedMemories(latestUserMsg);
          for (const mem of prefetched) {
            prefetchedPaths.add(mem.filePath);
          }
        } catch { /* ignore */ }
      }

      recallResult = await recallRelevantMemories(
        latestUserMsg,
        this.memoryDir,
        null,
        this.surfacedMemoryPaths,
        topK,
        prefetchedPaths,
        false,
        { relaxed: true, workspaceRoot: this.workspaceRoot, deferAccounting: this.projecting },
      );

      if (recallResult.memories.length === 0) {
        await this.logRecallTelemetry(recallResult, latestUserMsg, recallPhase, [], dedupCount);
        return;
      }

      let selectedMemories = filterMemoriesForExecutionIntent(latestUserMsg, recallResult.memories)
        .slice(0, topK);

      const recallCfgForDedup = getRecallConfig();
      if (recallCfgForDedup.dedupInSession && this.injectedMemoryIds.size > 0) {
        const beforeCount = selectedMemories.length;
        selectedMemories = selectedMemories.filter(m => !this.injectedMemoryIds.has(m.filename));
        dedupCount = beforeCount - selectedMemories.length;
      }
      if (selectedMemories.length === 0) {
        await this.logRecallTelemetry(recallResult, latestUserMsg, recallPhase, [], dedupCount);
        return;
      }

      const memoryItems = await this.buildStructuredMemoryItems(selectedMemories, recallResult.facts);
      const fitted = this.fitRecall(messages, memoryItems, 'keyword pre-LLM recall');
      selectedMemories = selectedMemories.filter(m => fitted.sources.has(m.filename));
      if (!fitted.prompt) {
        await this.logRecallTelemetry(recallResult, latestUserMsg, recallPhase, [], dedupCount);
        return;
      }
      for (const mem of selectedMemories) {
        this.surfacedMemoryPaths.add(mem.filePath);
        this.injectedMemoryIds.add(mem.filename);
      }
      const reminder = fitted.prompt;
      messages.push({ role: 'user', content: reminder });
      emitMemoryStep(onStep, 'recall_coarse_hit', formatMemoryInjectionPetMessage(selectedMemories, 'coarse'));
      await this.logRecallTelemetry(recallResult, latestUserMsg, recallPhase, selectedMemories, dedupCount);
    } catch (err) {
      console.debug('[harness-memory] coarse recall failed:', err instanceof Error ? err.message : err);
      await this.logRecallTelemetry(recallResult, latestUserMsg, recallPhase, [], dedupCount);
    } finally {
      this.lastCoarsePreLlmMessage = latestUserMsg;
    }
  }

  /**
   * LLM 精排：从粗召回结果中选出最相关的 top-K 记忆。
   */
  private async rerankMemories(
    query: string,
    candidates: import('../memory/file-memory/types.js').MemoryHeader[],
    topK: number,
    fallbackK: number,
    topicSwitched: boolean = false,
  ): Promise<import('../memory/file-memory/types.js').MemoryHeader[]> {
    if (!this.llmAdapter) return candidates.slice(0, fallbackK);

    // 构建候选列表摘要
    const candidateList = candidates.map((m, i) =>
      `${i + 1}. [${m.filename}] ${m.description || '(no description)'} | tags: ${m.tags.join(', ')}`
    ).join('\n');

    const topicNote = topicSwitched
      ? `\n- The conversation has shifted to a new topic. Prioritize project conventions and technical facts. Only include personal preferences if directly relevant to the query.`
      : '';

    const rerankPrompt = `User query: "${query}"

Here are ${candidates.length} memory files. Select ALL that are relevant to answering the query (typically 3-${topK}, depending on query complexity).
- Simple factual questions → select fewer (2-5)
- Questions requiring multiple facts or time ranges → select more (5-${topK})
- Maximum ${topK} selections${topicNote}
Return ONLY a JSON object: {"selected": [1, 3, 7, ...]} with the numbers of your selections.

${candidateList}`;

    try {
      const response = await raceMemorySideQuery(
        (signal) => this.llmAdapter!.chat(
          [
            { role: 'system', content: 'You are a memory relevance ranker. Select the most relevant memories for the given query. Return only JSON.' },
            { role: 'user', content: rerankPrompt },
          ],
          { tools: [], usageSource: 'memory_recall', signal },
        ),
        null,
      );
      if (!response) return candidates.slice(0, fallbackK);

      const content = response.content.trim();
      // Parse JSON response
      const jsonMatch = content.match(/\{[\s\S]*"selected"[\s\S]*\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        const indices: number[] = parsed.selected || [];
        const selected = [...new Set(indices)]
          .filter(i => Number.isInteger(i) && i >= 1 && i <= candidates.length)
          .map(i => candidates[i - 1]);
        if (selected.length > 0) {
          console.debug(`[harness-memory] Rerank: ${candidates.length} → ${selected.length} memories`);
          return selected.slice(0, topK);
        }
      }
    } catch (err) {
      console.debug('[harness-memory] Rerank failed, using coarse results:', err instanceof Error ? err.message : err);
    }

    // Fallback: return first fallbackK from coarse results
    return candidates.slice(0, fallbackK);
  }

  /**
   * 循环结束时调用。长期记忆提取 / 会话笔记 LLM / autoDream **只在 model_done 后**后台执行，
   * 不阻塞本次 run 返回。abort / 超时 / 熔断等未完成任务不写记忆。
   */
  async onLoopEnd(
    messages: UnifiedMessage[],
    turnCount: number,
    totalInputTokens?: number,
    runtimeSnapshots?: { task: TaskStateSnapshot; repo: RepoContextSnapshot },
    options?: { stopReason?: StopReason; verified?: boolean },
  ): Promise<void> {
    // Eval mode: skip all memory extraction to save tokens
    releaseRememberGuard(this.sessionId, this.writeGuard);
    if (this.readOnly || process.env.ICE_EVAL_MODE === '1') {
      return;
    }
    if (options?.stopReason !== 'model_done') {
      console.debug(
        `[harness-memory] skip persist — stopReason=${options?.stopReason ?? 'unset'} (only model_done writes memory)`,
      );
      return;
    }

    this.loopEndTaskIntent = runtimeSnapshots?.task.intent;
    this.loopEndTotalInputTokens = totalInputTokens;
    this.loopEndCommandsRun = runtimeSnapshots?.repo.commandsRun ?? [];

    // ── 主代理互斥检测 ──
    const turn = currentTurnMessages(messages);
    if (turn.length) turn[0] = { role: 'user', content: this.triggerUserMessage };
    if (options?.verified === false) {
      // Session notes may be useful on resume. Do not promote an unverified claim to a long-term fact.
      await this.logExtractSkip('unverified').catch(() => {});
    } else if (hasMemoryWritesSince(
      turn, 0, this.workspaceRoot,
    )) {
      console.debug('[harness-memory] 跳过提取 — 主代理已直接写入记忆文件');
      await this.logExtractSkip('agent_wrote').catch((e) =>
        console.debug('[harness-memory] 记忆后台副作用失败:', e instanceof Error ? e.message : e),
      );
    } else {
      // 冻结门控与游标：后台提取完成前下一 Turn 不得覆盖 triggerUserMessage / 游标
      const extractCtx: ExtractionQueueContext = {
        workspaceRoot: this.workspaceRoot,
        messages: turn,
        epoch: this.runtime.epoch,
        turnCount,
        gateUserMessage: this.activeUserMessageForGate(),
        conversationStartIndex: 0,
        taskIntent: this.loopEndTaskIntent,
        totalInputTokens: this.loopEndTotalInputTokens,
        commandsRun: [...this.loopEndCommandsRun],
      };
      void this.sequentialExtract(extractCtx).catch((err) => {
        console.debug('[harness-memory] sequentialExtract failed:', err instanceof Error ? err.message : err);
      });
    }

    // ── 会话记忆更新（后台；单次 LLM 可达 60s+，勿阻塞 loop 返回） ──
    if (totalInputTokens !== undefined) {
      const snapshot = messages.slice();
      void this.runtime.enqueue('notes', () => this.maybeUpdateSessionMemory(
        snapshot, estimateMessagesTokens(snapshot), false, runtimeSnapshots,
      )).catch((err) => {
        console.debug('[harness-memory] maybeUpdateSessionMemory failed:', err instanceof Error ? err.message : err);
      });
    }

    // ── autoDream 整合（后台，不阻塞 onLoopEnd） ──
    void this.memoryDream.recordSession().catch((err) => {
      console.debug('[harness-memory] recordSession failed:', err instanceof Error ? err.message : err);
    });
    void this.maybeDream().catch((err) => {
      console.debug('[harness-memory] maybeDream failed:', err instanceof Error ? err.message : err);
    });
  }

  /**
   * 从 session-notes.md 中的 fenced JSON 恢复 TaskState / RepoContext（续聊、进程重启后）。
   */
  async hydrateRuntimeFromSessionNotes(
    taskState: TaskState,
    repoContext: RepoContext,
    _options: { completionAuthority?: 'checkpoint' | 'legacy-notes' } = {},
  ): Promise<boolean> {
    if (this.disabled) return false;
    const raw = await getSessionMemoryContent(this.sessionMemoryState);
    const notes = raw && readNotesVersion(raw, this.workspaceRoot);
    if (!notes) return false;
    const parsed = parsePersistedRuntime(notes.body);
    if (!parsed) return false;
    taskState.applySnapshot(parsed.task);
    repoContext.applySnapshot(parsed.repo);
    console.debug('[harness-memory] 已从 session-notes 恢复运行时快照');
    return true;
  }

  /**
   * 获取会话笔记内容（用于上下文压缩后注入，保持连续性）。
   */
  async getSessionMemoryForCompact(): Promise<string | null> {
    if (this.disabled) return null;
    const content = await getSessionMemoryContent(this.sessionMemoryState);
    const notes = content && readNotesVersion(content, this.workspaceRoot);
    if (!notes || isSessionMemoryEmpty(notes.body)) return null;
    const { truncatedContent } = truncateSessionMemoryForCompact(notes.body);
    const stamp = content!.startsWith('<!-- ice-notes-v1 ') ? content!.split('\n', 1)[0] + '\n' : '';
    return stamp + truncatedContent;
  }

  /**
   * 获取并清空被动确认通知队列。
   * 调用方（harness / chat-ws）在返回最终回复时附加这些通知。
   *
   * 返回格式示例：["💾 已记住：你偏好 TypeScript + Vitest"]
   */
  flushExtractionNotices(): string[] {
    const notices = this.runtime.notices.splice(0);
    return notices;
  }

  /**
   * 清理资源。
   */
  dispose(): void {
    releaseRememberGuard(this.sessionId, this.writeGuard);
    this.supplements = [];
    this.surfacedMemoryPaths.clear();
    this.injectedMemoryIds.clear();
    this.lastManifestHash = '';
    this.llmAdapter = null;
    this.lastCoarsePreLlmMessage = '';
  }

  /**
   * 等待所有进行中的提取完成（用于优雅关闭）。
   */
  async drain(timeoutMs?: number): Promise<void> {
    await drainExtractions({ inFlightExtractions: this.runtime.pending }, timeoutMs);
  }

  // ─── 私有方法 ───

  private async logRecallTelemetry(
    recallResult: { memories: MemoryHeader[]; usedLLM: boolean; duration: number } | null,
    latestUserMsg: string,
    recallPhase: NonNullable<RecallTelemetry['recallPhase']>,
    selectedMemories: MemoryHeader[],
    dedupCount: number,
    confirmed = false,
  ): Promise<void> {
    if (this.projecting && !confirmed) {
      this.recordSelected = rows => {
        void this.logRecallTelemetry(recallResult, latestUserMsg, recallPhase, rows, dedupCount, true);
      };
      return;
    }
    await this.telemetry.logRecall({
      candidateCount: (recallResult?.memories.length ?? 0) + this.surfacedMemoryPaths.size,
      selectedCount: selectedMemories.length,
      usedLLM: recallResult?.usedLLM ?? false,
      durationMs: recallResult?.duration ?? 0,
      selectedFiles: selectedMemories.map(m => m.filename),
      queryLength: latestUserMsg.length,
      dedupCount,
      recallPhase,
    }).catch((e) => console.debug('[harness-memory] logRecall 遥测失败:', e instanceof Error ? e.message : e));
  }

  /**
   * 检测用户对被动确认的反馈（否定/肯定），调整记忆置信度。
   *
   * 超时重置：超过 maxTurnsToFeedback 轮未反馈则清除。
   */
  private detectFeedback(userMessage: string): void {
    if (!this.runtime.lastConfirmed) return;

    const fbCfg = getFeedbackConfig();
    if (!fbCfg.enabled) return;

    // 超时检查
    this.runtime.lastConfirmed.turnCount++;
    if (this.runtime.lastConfirmed.turnCount > fbCfg.maxTurnsToFeedback) {
      this.runtime.lastConfirmed = null;
      return;
    }

    // 仅当消息较短（< 50 字符）且主要意图为反馈时才触发
    const msg = userMessage.trim();
    if (msg.length > 50) return;

    const msgLower = msg.toLowerCase().replace(/[。！!.]+$/, '');
    // A substring like “对” in “对比这两个文件” is not confirmation.
    if (Date.now() - this.runtime.lastConfirmed.timestamp > 5 * 60_000) {
      this.runtime.lastConfirmed = null;
      return;
    }

    // 否定检测
    const isNegative = fbCfg.negativeKeywords.some(kw => msgLower === kw.toLowerCase());
    if (isNegative) {
      const filenames = this.runtime.lastConfirmed.filenames;
      console.debug(`[harness-memory] 用户否定反馈: ${filenames.join(', ')}`);
      this.sequentialAdjustConfidence(filenames, -0.5).catch((e) => console.debug('[harness-memory] 负反馈置信度调整失败:', e instanceof Error ? e.message : e));
      this.runtime.lastConfirmed = null;
      return;
    }

    // 肯定检测
    const isPositive = fbCfg.positiveKeywords.some(kw => msgLower === kw.toLowerCase());
    if (isPositive) {
      const filenames = this.runtime.lastConfirmed.filenames;
      console.debug(`[harness-memory] 用户肯定反馈: ${filenames.join(', ')}`);
      this.sequentialAdjustConfidence(filenames, 0.2).catch((e) => console.debug('[harness-memory] 正反馈置信度调整失败:', e instanceof Error ? e.message : e));
      this.runtime.lastConfirmed = null;
      return;
    }
  }

  /**
   * 调整记忆文件的置信度（sequential 包装，确保文件写入互斥）。
   *
   * @param filenames - 要调整的记忆文件名列表
   * @param delta - 置信度变化量（正数提升，负数降低）
   */
  private async _adjustConfidenceImpl(filenames: string[], delta: number): Promise<void> {
    for (const filename of filenames) {
      const filePath = path.resolve(this.memoryDir, filename);
      const dir = path.dirname(filePath);
      if (![path.resolve(this.memoryDir), resolveUserMemoryDir()].includes(dir)) continue;
      try {
        const content = await fs.readFile(filePath, 'utf-8');
        const match = content.match(/^confidence:\s*([\d.]+)/m);
        if (!match) continue;

        const current = parseFloat(match[1]);
        if (!Number.isFinite(current)) continue;

        // 计算新置信度：下限 0.1，上限 1.0
        let newConfidence: number;
        if (delta < 0) {
          // 否定：减半（但不超过 0.1 下限）
          newConfidence = Math.max(0.1, current * (1 + delta));
        } else {
          // 肯定：提升（上限 1.0）
          newConfidence = Math.min(1.0, current * (1 + delta));
        }
        newConfidence = Math.round(newConfidence * 100) / 100;

        const updated = content.replace(
          /^confidence:\s*[\d.]+/m,
          `confidence: ${newConfidence}`,
        );
        await writeFileAtomic(filePath, updated, 'utf-8', () =>
          !isSessionContextWriteStale(this.sessionId, this.runtime.epoch));
        getScannerCache().invalidate(dir);

        // 使扫描缓存失效（文件内容已变更）
        getScannerCache().invalidate(this.memoryDir);

        const direction = delta < 0 ? '↓' : '↑';
        console.log(`[harness-memory] 置信度调整: ${filename} ${current} ${direction} ${newConfidence}`);
      } catch (err) {
        console.debug(`[harness-memory] 置信度调整失败: ${filename}`, err instanceof Error ? err.message : err);
      }
    }
  }

  /** Replace older recall only when a fresh, relevant result actually fits. */
  private fitRecall(messages: UnifiedMessage[], items: StructuredMemoryItem[], method: string) {
    const windowSize = this.estimateContextWindow();
    const nonMemory = this.projecting ? 0 : estimateMessagesTokens(messages.filter(m => !isMemoryPrompt(m)));
    const budget = this.projecting ? memoryPromptBudget(windowSize)
      : Math.min(memoryPromptBudget(windowSize), Math.floor(windowSize * 0.85) - nonMemory);
    const fitted = fitMemoryPrompt(items, method, budget);
    if (fitted.prompt) {
      const cost = estimateMessageTokens({ role: 'user', content: fitted.prompt });
      trimMemoryPrompts(messages, budget - cost, fitted.prompt);
    }
    return fitted;
  }

  private readonly buildStructuredMemoryItems = buildStructuredMemoryItems;

  /** 与压缩器同源的生效上下文窗口（ICE_CONTEXT_WINDOW → 默认 provider → 128K） */
  private estimateContextWindow(): number {
    return readEffectiveContextWindowTokens();
  }

  /**
   * 判断是否应该触发 LLM 提取。
   *
   * 默认不写 → 信号词 / 用户 feedback → 长对话 + 工具轮 + 节流。
   * 禁止名词启发式；ops 类任务默认跳过。
   */
  private evaluateExtractDecision(ctx: ExtractionQueueContext): MemoryExtractionGateResult {
    const gateUserMessage = ctx.gateUserMessage.trim();
    if (!gateUserMessage) return { allow: false, reason: 'empty_message' };
    if (!this.memoryDirExists) return { allow: false, reason: 'memory_dir_missing' };

    const cfg = getExtractionConfig();
    const casualCfg = getCasualExtractionConfig();
    const totalToolCalls = countToolCallsSince(ctx.messages, 0);

    const gate = evaluateMemoryExtractionGate({
      turnCount: ctx.turnCount,
      currentUserMessage: gateUserMessage,
      totalInputTokens: ctx.totalInputTokens,
      sessionHasToolCalls: totalToolCalls > 0,
      toolCallsSinceLastExtract: totalToolCalls,
      extractionTurnCounter: this.runtime.throttle,
      sessionSuccessfulExtractCount: this.sessionSuccessfulExtractCount,
      sessionExtractWrittenCount: this.sessionExtractWrittenCount,
      sessionLongTermWriteCount: this.sessionMemoryWriteCap.writtenBasenames.size,
      taskIntent: ctx.taskIntent,
      commandsRun: ctx.commandsRun,
      extractionConfig: cfg,
      casualConfig: casualCfg,
      hasUpdateTarget: !!ctx.revisionTargets?.length,
      repeatedStatement: ctx.repeatedStatement,
    });

    if (gate.allow) {
      if (gate.resetTurnCounter) {
        this.runtime.throttle = 0;
      }
      return gate;
    }

    if (
      gate.reason === 'turn_throttle'
      || gate.reason === 'casual_depth_blocked'
      || gate.reason === 'min_turns'
      || gate.reason === 'min_tokens'
      || gate.reason === 'no_tool_calls'
      || gate.reason === 'tool_call_interval'
    ) {
      this.runtime.throttle++;
    }

    if (gate.reason) {
      console.debug(`[harness-memory] 跳过提取 — ${gate.reason}`);
    }
    return gate;
  }

  private async logExtractSkip(reason: string, extras?: {
    messageCount?: number;
    contextPrefixLength?: number;
    durationMs?: number;
  }): Promise<void> {
    await this.telemetry.logExtract({
      messageCount: extras?.messageCount ?? 0,
      extractedCount: 0,
      usedPromptCache: false,
      contextPrefixLength: extras?.contextPrefixLength ?? 0,
      durationMs: extras?.durationMs ?? 0,
      writtenFiles: [],
      skipReason: reason,
    });
  }

  /**
   * 实际执行 LLM 记忆提取（由 sequential 包装调用）。
   * 带 inProgress 互斥 + trailing run 机制。
   */
  private async _extractMemoriesImpl(ctx: ExtractionQueueContext): Promise<void> {
    ctx.revisionTargets = revisionTargets(ctx.gateUserMessage, this.recallRows);
    ctx.repeatedStatement = independentObservation(this.learningScope, this.sessionId, ctx.gateUserMessage);
    const decision = this.evaluateExtractDecision(ctx);
    if (!decision.allow) {
      await this.logExtractSkip(decision.reason ?? 'gate_denied').catch((e) =>
        console.debug('[harness-memory] 记忆后台副作用失败:', e instanceof Error ? e.message : e),
      );
      return;
    }
    if (!this.llmAdapter) {
      await this.logExtractSkip('no_llm').catch((e) =>
        console.debug('[harness-memory] 记忆后台副作用失败:', e instanceof Error ? e.message : e),
      );
      return;
    }

    const finished = trackExtraction(this.learningScope,ctx.gateUserMessage);
    try { await this._doExtract(ctx); } finally { finished(); }
  }

  /** 提取新消息。分块容量和会话写入上限共同限制单次工作量。 */
  private async _doExtract(ctx: ExtractionQueueContext): Promise<void> {
    if (!this.llmAdapter) return;
    const epoch = ctx.epoch ?? this.runtime.epoch;
    const active = () => !this.readOnly && !isSessionContextWriteStale(this.sessionId, epoch);
    if (!active()) return;

    const { messages, conversationStartIndex } = ctx;

    try {
      const allConversation = messages
        .filter(m => m.role === 'user' || m.role === 'assistant');

      if (allConversation.length === 0) {
        await this.logExtractSkip('empty_conversation');
        return;
      }

      // 只提取入队时冻结游标之后的新消息（勿读 this.lastExtractionMessageIndex 实时值）
      const newMessagesRaw = allConversation.slice(conversationStartIndex);
      if (newMessagesRaw.length === 0) {
        console.debug(
          `[harness-memory] 提取跳过 — 无新对话片段 (start=${conversationStartIndex}, total=${allConversation.length})`,
        );
        await this.logExtractSkip('no_new_messages');
        return;
      }

      const newMessages = clipMessagesForExtraction(selectMemoryText(newMessagesRaw));
      if (!newMessages.length) {
        await this.logExtractSkip('no_new_messages');
        return;
      }
      const clippedCount = newMessagesRaw.length - newMessages.length;
      if (clippedCount > 0) {
        console.debug(
          `[harness-memory] 提取消息裁剪: ${newMessagesRaw.length} → ${newMessages.length}（保留首条用户锚点 + 最近窗口）`,
        );
      }

      // 分块：每会话仅 1 块，且写盘条数受 SESSION_MAX_EXTRACT_WRITES 约束
      const CHUNK_SIZE = EXTRACTION_CHUNK_SIZE;
      const MAX_CHUNKS = EXTRACTION_MAX_CHUNKS_PER_RUN;
      const writeBudget = SESSION_MAX_EXTRACT_WRITES;
      if (writeBudget <= 0) {
        await this.logExtractSkip('session_extract_cap');
        return;
      }

      const chunks: UnifiedMessage[][] = [];
      for (let i = 0; i < newMessages.length && chunks.length < MAX_CHUNKS; i += CHUNK_SIZE) {
        chunks.push(newMessages.slice(i, i + CHUNK_SIZE));
      }

      let totalWritten = 0;
      let totalUpdated = 0;
      let totalDuration = 0;
      let usedPromptCache = false;
      let cacheActuallyHit = false;
      const allWrittenPaths: string[] = [];
      const allContradictions: Array<{ newFile: string; contradictsFile: string; newSummary: string }> = [];

      for (const chunk of chunks) {
        if (chunk.length === 0) continue;
        if (totalWritten >= writeBudget) break;

        this.llmExtractor.updateConfig({ maxMemories: writeBudget - totalWritten });
        if (isSessionContextWriteStale(this.sessionId, epoch)) return;

        const result = await this.llmExtractor.extract(
          chunk,
          this.memoryDir,
          this.llmAdapter,
          undefined,
          ctx.workspaceRoot ?? this.workspaceRoot,
          active,
          {
            targets: ctx.revisionTargets,
            updateOnly: this.sessionSuccessfulExtractCount >= autoExtractionLimit(),
            repeated: ctx.repeatedStatement,
          },
        );
        if (!active()) return;

        totalWritten += result.writtenPaths.length;
        totalUpdated += result.updatedPaths?.length ?? 0;
        totalDuration += result.duration;
        if (result.usedPromptCache) usedPromptCache = true;
        if (result.cacheActuallyHit) cacheActuallyHit = true;
        allWrittenPaths.push(...result.writtenPaths);
        allContradictions.push(...result.contradictions);
      }

      this.llmExtractor.updateConfig({
        maxMemories: DEFAULT_LLM_EXTRACTION_CONFIG.maxMemories,
      });

      await this.telemetry.logExtract({
        messageCount: newMessages.length,
        extractedCount: totalWritten,
        usedPromptCache,
        contextPrefixLength: 0,
        durationMs: totalDuration,
        writtenFiles: allWrittenPaths,
        skipReason: totalWritten === 0 ? 'extractor_empty' : undefined,
      }).catch((e) => console.debug('[harness-memory] 记忆后台副作用失败:', e instanceof Error ? e.message : e));

      if (totalWritten > 0) {
        if (totalWritten > totalUpdated) this.sessionSuccessfulExtractCount++;
        this.sessionExtractWrittenCount += totalWritten;
        const cacheNote = usedPromptCache
          ? `(cache ${cacheActuallyHit ? 'HIT' : 'MISS'})`
          : '';
        const chunkNote = chunks.length > 1 ? ` (${chunks.length} chunks)` : '';
        console.log(`[harness-memory] LLM 提取: ${totalWritten} 条记忆已保存${chunkNote} ${cacheNote}`);

        // 新记忆写入后清空会话内去重 Set（manifest 已变化，召回结果可能不同）
        if (this.injectedMemoryIds.size > 0) {
          console.debug(`[harness-memory] New memories extracted, clearing in-session dedup (${this.injectedMemoryIds.size} entries)`);
          this.injectedMemoryIds.clear();
          invalidateRescueCache();
        }

        // 被动确认：合并为一条通知（避免多 chunk 时刷屏）
        const filenames = allWrittenPaths.map(p => path.basename(p, '.md'));
        const summary = filenames
          .map(f => f.replace(/^(user|feedback|project|reference)_/, '').replace(/_/g, ' '))
          .join(', ');
        this.notify(totalUpdated ? `💾 已更新记忆：${summary}` : `💾 已记住：${summary}`);

        // 记录最近确认的记忆（用于反馈检测）
        this.runtime.lastConfirmed = {
          filenames: allWrittenPaths,
          timestamp: Date.now(),
          turnCount: 0,
        };
      } else {
        console.debug(
          `[harness-memory] LLM 提取完成但未写盘（0 条，gate="${ctx.gateUserMessage.slice(0, 40)}…"）`,
        );
      }

      // 矛盾通知：告知用户哪些旧记忆与新信息冲突，需要确认
      if (allContradictions.length > 0) {
        for (const c of allContradictions) {
          const oldName = c.contradictsFile.replace(/\.md$/, '').replace(/_/g, ' ');
          this.notify(
            `⚠️ 检测到矛盾：新信息 "${c.newSummary}" 与已有记忆 "${oldName}" 冲突。旧记忆已保留，新信息尚未保存。如需更新旧记忆请确认。`,
          );
        }
      }
    } catch (err) {
      console.debug('[harness-memory] extraction failed:', err instanceof Error ? err.message : err);
    }
  }

  /**
   * 条件触发 autoDream 整合（已使用 ConsolidationLock）。
   */
  private async maybeDream(): Promise<void> {
    if (!this.llmAdapter) return;

    try {
      const dreamGate = await this.memoryDream.evaluateDreamGate(this.memoryDir);
      if (!dreamGate.shouldRun) {
        let fileCountBefore = 0;
        try {
          fileCountBefore = (await scanMemoryFiles(this.memoryDir, 500)).length;
        } catch { /* ignore */ }
        await this.telemetry.logDream({
          executed: false,
          fileCountBefore,
          filesModified: 0,
          filesDeleted: 0,
          durationMs: 0,
          trigger: dreamGate.trigger ?? 'session_interval',
          skipReason: dreamGate.skipReason,
        }).catch((e) => console.debug('[harness-memory] 记忆后台副作用失败:', e instanceof Error ? e.message : e));
        // Phase 1.4: index_drift 已由 evaluateDreamGate 内部规则层重建索引，无需 LLM
        await this.evictMemoryOverCap();
        return;
      }

      let fileCountBefore = 0;
      try {
        const existing = await getScannerCache().scan(this.memoryDir, 500);
        fileCountBefore = existing.length;
      } catch (err) {
        console.debug('[harness-memory] scan before dream failed:', err instanceof Error ? err.message : err);
      }

      const accepted = scheduleAutoDream({
        memoryDir: this.memoryDir,
        llmAdapter: this.llmAdapter,
        conversationPrefix: undefined,
        dreamGateTrigger: dreamGate.trigger,
        fileCountBefore,
        onAfterDream: () => this.evictMemoryOverCap({ project: false, user: true }),
      });

      if (!accepted) {
        console.debug('[harness-memory] autoDream deferred: background consolidation already running');
      }
    } catch (err) {
      console.debug('[harness-memory] dream gate failed:', err instanceof Error ? err.message : err);
    }
  }

  private async evictMemoryOverCap(scope: { project?: boolean; user?: boolean } = {}): Promise<void> {
    const doProject = scope.project ?? true;
    const doUser = scope.user ?? true;

    if (doProject) {
      const tProj = Date.now();
      const projEvict = await this.memoryDream.evictProjectMemoryIfOverCap(this.memoryDir);
      if (projEvict.executed) {
        await this.telemetry.logMemoryCapEvict({
          scope: 'project',
          fileCountBefore: projEvict.fileCountBefore,
          filesEvicted: projEvict.evictedFiles.length,
          durationMs: Date.now() - tProj,
        }).catch((e) => console.debug('[harness-memory] 记忆后台副作用失败:', e instanceof Error ? e.message : e));
      }
    }

    if (doUser) {
      const tUser = Date.now();
      const userEvict = await this.memoryDream.evictUserMemoryIfOverCap();
      if (userEvict.executed) {
        await this.telemetry.logMemoryCapEvict({
          scope: 'user',
          fileCountBefore: userEvict.fileCountBefore,
          filesEvicted: userEvict.evictedFiles.length,
          durationMs: Date.now() - tUser,
        }).catch((e) => console.debug('[harness-memory] 记忆后台副作用失败:', e instanceof Error ? e.message : e));
      }
    }
  }

  /**
   * 条件触发会话记忆更新。
   * v3 改进：写入前验证 LLM 响应是否符合 10-section 模板格式。
   */
  async maybeUpdateSessionMemory(
    messages: UnifiedMessage[],
    currentTokenCount: number,
    force = false,
    runtimeSnapshots?: { task: TaskStateSnapshot; repo: RepoContextSnapshot },
  ): Promise<void> {
    if (!this.readOnly) await updateSessionNotes(this.runtime, this.llmAdapter, this.workspaceRoot, this.telemetry,
      messages, currentTokenCount, force, runtimeSnapshots);
  }
}
