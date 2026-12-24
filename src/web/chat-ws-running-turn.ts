/**
 * chat-ws 运行中回合快照：F5 / 扫码后还原 ETL / 冰豆 / 工具时间线。
 */

import { extractDiffSource } from './tool-display-extract.js';
import {
  capToolTraceDiffSource,
  persistToolTraceDiff,
} from './session-tool-trace-diffs.js';
import {
  formatToolArgsDetailPreview,
  resolveToolCallInitialStatus,
  resolveToolTraceResultStatus,
} from './tool-trace-format.js';
import { registerSessionRuntimeBusyProbe } from './session-runtime-busy.js';
import type { AgentView } from '../harness/agents/agent-result.js';
import {
  SESSIONS_DIR,
  hasActiveSessionRun,
  isSessionProcessing,
  isSessionTombstoned,
  sessionActiveBatchCounts,
} from './chat-ws-runtime.js';

export interface RunningTurnSnapshot {
  isProcessing: boolean;
  runId: number;
  iteration: number;
  streamingText: string;
  /** 当轮思考流（仅 UI，不入库） */
  streamingReasoningText: string;
  toolTimeline: { toolName: string; detail: string; status: string; toolCallId?: string; diffSource?: string | null }[];
  petState: string;
  petBubble: string;
  petStatusText: string;
  lastInputTokens: number;
  lastOutputTokens: number;
  lastEffectiveUsed: number;
  contextWindow: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  startedAt: number;
  /** 重放的工作台 step 事件（execution_plan_clear），前端按现有 bridge 喂回即可重建 UI */
  planEvents: Array<{ type: string; [k: string]: unknown }>;
  /** 本轮子 Agent：卡片视图 + 各自的工具时间线（按 agentId） */
  agents: Record<string, RunningAgentSnapshot>;
}

export interface RunningAgentSnapshot {
  view: AgentView;
  toolTimeline: RunningTurnSnapshot['toolTimeline'];
  streamingText: string;
}

const AGENT_TIMELINE_MAX = 300;
const AGENT_STREAM_MAX_CHARS = 8000;

const runningTurns = new Map<string, RunningTurnSnapshot>();
let nextRunningTurnId = 1;

registerSessionRuntimeBusyProbe({
  getRunningTurn: (sessionId) => runningTurns.get(sessionId) ?? null,
  getPendingBatchCount: (sessionId) => sessionActiveBatchCounts.get(sessionId) ?? 0,
});

function createEmptyRunningTurn(): RunningTurnSnapshot {
  return {
    isProcessing: true,
    runId: nextRunningTurnId++,
    iteration: 0,
    streamingText: '',
    streamingReasoningText: '',
    toolTimeline: [],
    petState: 'running',
    petBubble: '',
    petStatusText: '',
    lastInputTokens: 0,
    lastOutputTokens: 0,
    lastEffectiveUsed: 0,
    contextWindow: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    startedAt: Date.now(),
    planEvents: [],
    agents: {},
  };
}

export function getRunningTurn(sessionId: string): RunningTurnSnapshot | undefined {
  return runningTurns.get(sessionId);
}

export function hasRunningTurn(sessionId: string): boolean {
  return runningTurns.has(sessionId);
}

export function ensureRunningTurn(sessionId: string): RunningTurnSnapshot {
  let t = runningTurns.get(sessionId);
  if (!t) {
    t = createEmptyRunningTurn();
    runningTurns.set(sessionId, t);
  }
  return t;
}

export function snapshotRunningTurn(sessionId: string): RunningTurnSnapshot | null {
  const t = runningTurns.get(sessionId);
  if (!t) return null;
  return {
    ...t,
    toolTimeline: t.toolTimeline.map((row) => ({ ...row })),
    planEvents: t.planEvents.map((ev) => ({ ...ev })),
    agents: Object.fromEntries(Object.entries(t.agents).map(([id, a]) => [id, {
      view: { ...a.view },
      toolTimeline: a.toolTimeline.map((row) => ({ ...row })),
      streamingText: a.streamingText,
    }])),
  };
}

/** 子 Agent 事件只进它自己的快照，不混进主 Agent 的流 / 时间线 / 冰豆状态。 */
function foldAgentStep(sessionId: string, t: RunningTurnSnapshot, event: any): void {
  const agentId = String(event.agentId);
  if (event.type === 'agent_update' && event.agent) {
    const existing = t.agents[agentId];
    t.agents[agentId] = {
      view: { ...event.agent },
      toolTimeline: existing?.toolTimeline ?? [],
      streamingText: existing?.streamingText ?? '',
    };
    return;
  }
  const a = t.agents[agentId];
  if (!a) return;
  switch (event.type) {
    case 'stream_delta':
      if (typeof event.delta === 'string') {
        a.streamingText = (a.streamingText + event.delta).slice(-AGENT_STREAM_MAX_CHARS);
      }
      break;
    case 'thinking':
    case 'stream_retry_discard':
      a.streamingText = '';
      break;
    case 'tool_call':
      if (event.toolName) {
        a.toolTimeline.push({
          toolName: String(event.toolName),
          detail: toolArgsDetailPreview(String(event.toolName), event.toolArgs),
          status: resolveToolCallInitialStatus(String(event.toolName), event.toolArgs),
          toolCallId: typeof event.toolCallId === 'string' ? event.toolCallId : '',
          diffSource: extractDiffSource(String(event.toolName), undefined, event.toolArgs as Record<string, unknown> | undefined),
        });
        if (a.toolTimeline.length > AGENT_TIMELINE_MAX) {
          a.toolTimeline.splice(0, a.toolTimeline.length - AGENT_TIMELINE_MAX);
        }
        a.streamingText = '';
      }
      break;
    case 'tool_result':
      if (event.toolName && typeof event.toolCallId === 'string') {
        const row = [...a.toolTimeline].reverse().find(r => r.toolCallId === event.toolCallId);
        if (row) {
          row.status = toolResultStatusPreview(
            String(event.toolName),
            event.toolSuccess,
            event.toolOutcome,
            event.toolOutput,
          );
          const fromOutput = extractDiffSource(
            String(event.toolName),
            typeof event.toolOutput === 'string' ? event.toolOutput : undefined,
            event.toolArgs as Record<string, unknown> | undefined,
          );
          if (fromOutput) {
            row.diffSource = fromOutput;
            recordPersistedToolTraceDiff(sessionId, row.toolCallId, fromOutput);
          }
        }
      }
      break;
    default:
      break;
  }
}

export function clearRunningTurn(sessionId: string): void {
  runningTurns.delete(sessionId);
}

/** 正在执行任务的会话 id 列表（供 bootstrap 优先选中「最近工作」会话）。 */
export function getProcessingSessionIds(): string[] {
  const ids: string[] = [];
  for (const [sid, snap] of runningTurns) {
    if (snap.isProcessing) ids.push(sid);
  }
  return ids;
}

/**
 * hasBusySessionRun 需要 runningTurns，不能放进 runtime（runtime 禁止 import 其它 chat-ws-*）。
 */
export function hasBusySessionRun(sessionId: string): boolean {
  return isSessionProcessing(sessionId)
    || hasActiveSessionRun(sessionId)
    || runningTurns.has(sessionId);
}

export function toolArgsDetailPreview(toolName: string, toolArgs: Record<string, unknown> | undefined): string {
  return formatToolArgsDetailPreview(toolName, toolArgs);
}

export function toolResultStatusPreview(
  toolName: string,
  toolSuccess: boolean | undefined,
  toolOutcome: string | undefined,
  toolOutput: string | undefined,
): string {
  return resolveToolTraceResultStatus(toolName, toolSuccess, toolOutcome, toolOutput);
}

export function recordPersistedToolTraceDiff(
  sessionId: string,
  toolCallId: string | undefined,
  diffSource: string | null | undefined,
): void {
  if (!toolCallId || !diffSource || isSessionTombstoned(sessionId)) return;
  void persistToolTraceDiff(SESSIONS_DIR, sessionId, toolCallId, diffSource).catch(error => {
    console.warn('[chat-ws] 保存工具差异失败', sessionId, (error as Error).message);
  });
}

/** 把一条 step 事件 fold 进运行中快照，便于新订阅者重建 UI */
export function foldStepIntoRunningTurn(sessionId: string, event: any): void {
  if (!event || typeof event !== 'object') return;
  const agentId = typeof event.agentId === 'string' && event.agentId ? event.agentId : '';
  let t = runningTurns.get(sessionId);
  if (!t) {
    // 后台子 Agent 在父回合结束后仍会推事件：不得凭空重建运行中快照，
    // 否则 hasBusySessionRun 会一直为真，会话被误判为「运行中」。
    if (agentId) return;
    t = ensureRunningTurn(sessionId);
  }
  if (agentId) {
    foldAgentStep(sessionId, t, event);
    return;
  }

  if (typeof event.iteration === 'number' && event.iteration > t.iteration) {
    t.iteration = event.iteration;
  }
  if (event.totalTokenUsage) {
    if (typeof event.totalTokenUsage.inputTokens === 'number') {
      t.lastInputTokens = event.totalTokenUsage.inputTokens;
    }
    if (typeof event.totalTokenUsage.outputTokens === 'number') {
      t.lastOutputTokens = event.totalTokenUsage.outputTokens;
    }
    if (typeof event.totalTokenUsage.effectiveUsed === 'number') {
      t.lastEffectiveUsed = event.totalTokenUsage.effectiveUsed;
    }
    if (typeof event.totalTokenUsage.contextWindow === 'number') {
      t.contextWindow = event.totalTokenUsage.contextWindow;
    }
  }

  switch (event.type) {
    case 'stream_retry_discard':
      t.petState = 'recovering';
      t.streamingText = '';
      t.streamingReasoningText = '';
      break;
    case 'stream_delta':
      if (typeof event.delta === 'string') {
        t.streamingText += event.delta;
        if (t.petState !== 'tool_calling') t.petState = 'streaming';
      }
      break;
    case 'reasoning_stream_delta':
      if (typeof event.delta === 'string') {
        t.streamingReasoningText += event.delta;
        if (t.petState !== 'tool_calling') t.petState = 'running';
      }
      break;
    case 'thinking':
      if (t.petState !== 'tool_calling') t.petState = 'running';
      if (typeof event.content === 'string') t.petBubble = event.content;
      break;
    case 'tool_call':
      if (event.toolName) {
        const toolCallId = typeof event.toolCallId === 'string' ? event.toolCallId : '';
        t.toolTimeline.push({
          toolName: String(event.toolName),
          detail: toolArgsDetailPreview(String(event.toolName), event.toolArgs),
          status: resolveToolCallInitialStatus(String(event.toolName), event.toolArgs),
          toolCallId,
          diffSource: extractDiffSource(String(event.toolName), undefined, event.toolArgs as Record<string, unknown> | undefined),
        });
        t.petState = 'tool_calling';
      }
      break;
    case 'tool_result':
      t.petState = event.toolOutcome === 'policy_block' ? 'cancelling' : event.toolSuccess === false ? 'error' : 'running';
      t.petBubble = event.toolError || event.content || '';
      if (event.toolName) {
        for (let i = t.toolTimeline.length - 1; i >= 0; i--) {
          const row = t.toolTimeline[i];
          const idMatch = typeof event.toolCallId === 'string' && event.toolCallId && row.toolCallId === event.toolCallId;
          const nameMatch = row.toolName === event.toolName && (row.status === 'pending' || row.status === 'background');
          if (idMatch || (!event.toolCallId && nameMatch)) {
            row.status = toolResultStatusPreview(
              String(event.toolName),
              event.toolSuccess,
              event.toolOutcome,
              event.toolOutput,
            );
            const fromOutput = extractDiffSource(
              String(event.toolName),
              typeof event.toolOutput === 'string' ? event.toolOutput : undefined,
              event.toolArgs as Record<string, unknown> | undefined,
            );
            if (fromOutput) {
              row.diffSource = fromOutput;
              recordPersistedToolTraceDiff(sessionId, row.toolCallId, fromOutput);
            }
            break;
          }
        }
      }
      break;
    case 'tool_confirm':
    case 'tool_denied':
    case 'compaction':
      t.petState = event.type === 'tool_confirm' ? 'tool_confirm' : event.type === 'compaction' ? 'restoring' : 'error';
      t.petBubble = event.content || '';
      break;
    case 'tool_progress':
      if (typeof event.content === 'string') {
        t.petBubble = event.content;
        t.petStatusText = event.content;
      }
      t.petState = 'tool_calling';
      break;
    case 'memory_event':
      {
        const mk = event.memoryKind;
        if (mk === 'recall_hit' || mk === 'recall_coarse_hit'
          || (typeof event.memoryDetail === 'string' && event.memoryDetail.includes('记忆并入'))) {
          t.petState = 'memory';
        } else if (mk === 'recall_empty') {
          t.petState = 'memory';
        } else if (mk === 'session_hydrate') {
          t.petState = 'restoring';
        } else if (mk === 'recall_skipped') {
          t.petState = 'idle';
        }
        if (typeof event.memoryDetail === 'string' && event.memoryDetail) {
          t.petBubble = event.memoryDetail;
          t.petStatusText = event.memoryDetail;
        }
      }
      break;
    case 'execution_plan_init':
    case 'execution_plan_update':
    case 'execution_plan_clear':
      if (event.type === 'execution_plan_init') t.petState = 'planning';
      if (event.type === 'execution_plan_update') {
        const patch = event.patch?.stepPatches?.[0];
        if (patch?.status === 'failed') t.petState = 'error';
        else if (patch?.status === 'running' && t.petState !== 'tool_calling') t.petState = 'executing';
        else if (event.patch?.progress === 100) t.petState = 'clap';
      }
      t.planEvents.push({ ...event });
      if (t.planEvents.length > 200) {
        t.planEvents.splice(0, t.planEvents.length - 200);
      }
      break;
    case 'final':
      if (event.stopReason === 'user_checkpoint') {
        t.petState = 'user_checkpoint';
        t.petBubble = '已暂停，需要你介入啦';
        t.petStatusText = '已暂停，需要你介入啦';
      } else if (event.stopReason === 'task_recovery') {
        t.petState = 'recovering';
      } else if (event.stopReason === 'user_abort') {
        t.petState = 'cancelling';
      } else if (event.completionStatus === 'failed' || event.completionReason === 'verification_failed' || event.stopReason === 'error') {
        t.petState = 'error';
        t.petBubble = event.content || '';
      } else if (event.stopReason === 'model_done' && !['paused','completed_unverified'].includes(event.completionStatus)) {
        t.petState = 'clap';
        t.petBubble = '已完成';
        t.petStatusText = '已完成';
      }
      break;
    default:
      break;
  }
}

export function purgeRunningTurn(sessionId: string): void {
  runningTurns.delete(sessionId);
}

export function clearAllRunningTurns(): void {
  runningTurns.clear();
}
