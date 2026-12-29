import type { ActivityTool } from '../models/tool-activity.ts';
import type { ExecutionPlan } from '../models/plan-progress.ts';
import { t } from '../i18n.ts';
import { isPlanComplete } from '../models/plan-progress.ts';
import { formatClock } from '../models/plan-format.ts';
import { clamp40, roundToolTitle, toolStatusClass } from '../models/tool-activity.ts';

export interface RoundRecord {
  iteration: number;
  startTs: number;
  endTs?: number;
  status: string;
  toolCallIds: string[];
  isFinal?: boolean;
  completionReason?: string;
  completionStatus?: string;
  stopReason?: string;
  branchReasons?: string[];
  activeTitle?: string;
  phase?: string;
}

interface RoundStatusContext {
  readonly toolRecordById: Record<string, ActivityTool>;
  readonly roundRecords: readonly RoundRecord[];
  readonly PHASE_LABELS: Record<string,string>;
  clauseSep(): string;
}

export function createRoundStatus(ctx: RoundStatusContext) {
  function getRoundTools(record: RoundRecord) {
    const out: ActivityTool[] = [];
    for (let i = 0; i < record.toolCallIds.length; i++) {
      const tool = ctx.toolRecordById[record.toolCallIds[i]];
      if (tool) out.push(tool);
    }
    return out;
  }

  function roundDuration(record: RoundRecord) {
    let end = typeof record.endTs === 'number' ? record.endTs : Date.now();
    const tools = getRoundTools(record);
    for (let i = 0; i < tools.length; i++) {
      if (typeof tools[i].resultTs === 'number' && tools[i].resultTs > end) end = tools[i].resultTs;
    }
    const ms = Math.max(0, end - record.startTs);
    if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
    return formatClock(ms);
  }

  function previousRoundFailed(record: RoundRecord) {
    let previous = null;
    for (let i = 0; i < ctx.roundRecords.length; i++) {
      if (ctx.roundRecords[i].iteration < record.iteration) previous = ctx.roundRecords[i];
    }
    if (!previous) return false;
    const tools = getRoundTools(previous);
    for (let j = 0; j < tools.length; j++) {
      if (toolStatusClass(tools[j].status) === 'failed') return true;
    }
    return false;
  }

  /** 任务完成时把仍在运行的历史轮统一收尾，避免遗留“进行中”状态。 */
  function markRoundsComplete(finalIteration: number) {
    for (let i = 0; i < ctx.roundRecords.length; i++) {
      const record = ctx.roundRecords[i];
      if (record.iteration <= finalIteration && record.status !== 'done') {
        record.status = 'done';
        if (typeof record.endTs !== 'number') record.endTs = Date.now();
      }
    }
  }

  const STOP_REASON_LABELS = {
    get model_done() { return t('etl.modelDone'); },
    get stop_hook() { return t('etl.stopHook'); },
    get max_output_tokens() { return t('etl.maxTokens'); },
    get completion_paused() { return t('etl.paused'); },
    get completion_failed() { return t('etl.notDone'); },
    get circuit_breaker() { return t('etl.circuitEnd'); },
    get error() { return t('etl.errorEnd'); },
  };

  function roundCompletionText(record: RoundRecord) {
    if (record.completionReason === 'verification_failed') return t('etl.verificationFailed');
    if (record.completionReason === 'operation_pending') return t('etl.receiptPending');
    if (record.completionReason === 'operation_user_denied') return t('etl.denied');
    if (record.completionReason === 'operation_policy_blocked') return t('etl.blocked');
    if (record.completionReason === 'verification_unavailable') return t('etl.checkUnavailable');
    if (record.completionStatus === 'failed') return t('etl.notDone');
    if (record.completionStatus === 'paused') return t('etl.paused');
    if (record.completionStatus === 'interrupted') return t('etl.interrupted');
    if (record.completionStatus === 'completed_unverified') {
      return t('etl.doneUnverified');
    }
    if (record.stopReason && STOP_REASON_LABELS[record.stopReason]) {
      return (record.stopReason === 'model_done' ? '✅ ' : '') + STOP_REASON_LABELS[record.stopReason];
    }
    return record.stopReason && record.stopReason !== 'model_done' ? t('etl.interrupted') : t('etl.doneVerified');
  }

  function deriveRoundReason(record: RoundRecord) {
    const parts = [];
    if (record.branchReasons && record.branchReasons.length) {
      parts.push(clamp40(record.branchReasons[record.branchReasons.length - 1]));
    }
    if (previousRoundFailed(record)) {
      parts.push(t('etl.retryStrategy'));
    }
    if (record.activeTitle) {
      const step = clamp40(record.activeTitle);
      const title = deriveRoundTitle(record);
      if (step && step !== title && title.indexOf(step) < 0) parts.push(step);
    }
    return parts.join(ctx.clauseSep());
  }

  function estimateRemainingSeconds(plan: ExecutionPlan) {
    if (!plan || !plan.steps || !plan.steps.length || isPlanComplete(plan)) return null;
    let remaining = 0;
    let samples = 0;
    let totalSampleMs = 0;
    for (let i = 0; i < plan.steps.length; i++) {
      const step = plan.steps[i];
      if (step.status === 'done' || step.status === 'failed' || step.status === 'skipped') {
        if (typeof step.startedAt === 'number' && typeof step.endedAt === 'number') {
          totalSampleMs += Math.max(0, step.endedAt - step.startedAt);
          samples++;
        }
      } else {
        remaining++;
      }
    }
    if (!remaining) return 0;
    const avg = samples ? totalSampleMs / samples : 8000;
    return Math.max(1, Math.round((avg * remaining) / 1000));
  }

  function roundVisualStatus(record: RoundRecord) {
    if (record.status === 'interrupted') return 'interrupted';
    if (record.isFinal) {
      if (record.completionStatus === 'interrupted') return 'interrupted';
      if (record.completionStatus === 'paused' || record.stopReason === 'completion_paused') return 'paused';
      if (record.completionStatus === 'failed' || record.stopReason === 'completion_failed'
        || record.completionReason === 'verification_failed' || record.stopReason === 'error') return 'failed';
      if (record.completionStatus === 'completed_unverified') return 'unverified';
      if (record.status === 'done') return 'done';
    }
    const tools = getRoundTools(record);
    for (let i = 0; i < tools.length; i++) {
      if (toolStatusClass(tools[i].status) === 'failed') return 'failed';
    }
    if (record.status === 'done') return 'done';
    return 'running';
  }

  function roundStatusLabel(status) {
    if (status === 'interrupted') return t('etl.status.interrupted');
    if (status === 'failed') return t('etl.status.failed');
    if (status === 'paused') return t('etl.status.paused');
    if (status === 'unverified') return t('etl.status.unverified');
    if (status === 'done') return t('etl.status.done');
    return t('etl.status.running');
  }

  function deriveRoundTitle(record: RoundRecord) {
    if (record.isFinal) return t('etl.phase.final');
    const tools = getRoundTools(record);
    if (tools.length > 1 && tools.every(tool => tool.toolName === 'task')) {
      return t('etl.delegateAgents', { n: tools.length });
    }
    const title = roundToolTitle(tools);
    if (title) return title;
    if (record.activeTitle) return clamp40(record.activeTitle);
    if (record.phase && ctx.PHASE_LABELS[record.phase]) return ctx.PHASE_LABELS[record.phase];
    return t('etl.roundRun', { n: record.iteration });
  }

  return {
    getRoundTools, roundDuration, markRoundsComplete, roundCompletionText, deriveRoundReason,
    estimateRemainingSeconds, roundVisualStatus, roundStatusLabel, deriveRoundTitle,
  };
}
