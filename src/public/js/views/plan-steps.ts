import type { ExecutionPlan } from '../models/plan-progress.ts';
import { t } from '../i18n.ts';
import { countFinished, isPlanComplete, pickActiveStep } from '../models/plan-progress.ts';
import { formatClock, formatStepDuration } from '../models/plan-format.ts';
import { clamp40 } from '../models/tool-activity.ts';

interface PlanStepsContext {
  readonly currentPlan: ExecutionPlan | null;
  readonly listEl: HTMLElement | null;
  readonly taskOverviewEl: HTMLElement | null;
  readonly currentStepEl: HTMLElement | null;
  readonly PHASE_LABELS: Record<string,string>;
  estimateRemainingSeconds(plan: ExecutionPlan): number | null;
  listSep(): string;
  safeWarn(where: string, error: unknown): void;
}

export function createPlanSteps(ctx: PlanStepsContext) {
  // Observer 必须同步、快速返回；异常大的计划不应把浏览器事件循环拖死。
  const MAX_RENDER_STEPS = 500;

  const STATE_LABELS = {
    get pending() { return t('etl.state.pending'); },
    get running() { return t('etl.state.running'); },
    get done() { return t('etl.state.done'); },
    get failed() { return t('etl.state.failed'); },
    get skipped() { return t('etl.state.skipped'); },
    get fallback() { return t('etl.state.fallback'); },
  };

  const STATE_ICONS = {
    pending: '⬜',
    running: '🔄',
    done: '✅',
    failed: '❌',
    skipped: '⏭️',
    fallback: '🔀',
  };

  const INTENT_LABELS = {
    get edit() { return t('etl.intent.edit'); },
    get debug() { return t('etl.intent.debug'); },
    get test() { return t('etl.intent.test'); },
    get refactor() { return t('etl.intent.refactor'); },
    get inspect() { return t('etl.intent.inspect'); },
    get docs() { return t('etl.intent.docs'); },
    get question() { return t('etl.intent.question'); },
  };

  function renderCurrentStep() {
    if (!ctx.currentStepEl) return;
    if (!ctx.currentPlan || !ctx.currentPlan.steps || !ctx.currentPlan.steps.length) {
      ctx.currentStepEl.innerHTML = '';
      ctx.currentStepEl.classList.add('hidden');
      return;
    }
    ctx.currentStepEl.classList.remove('hidden');

    const steps = ctx.currentPlan.steps;
    const total = steps.length;
    const active = pickActiveStep(ctx.currentPlan);
    const idx = active ? steps.indexOf(active) : -1;
    const stepNo = idx >= 0 ? idx + 1 : countFinished(steps);
    const done = countFinished(steps);
    const pct = total ? Math.round((done / total) * 100) : 0;
    const statusLabel = active ? (STATE_LABELS[active.status] || active.status) : '';
    const icon = active ? (STATE_ICONS[active.status] || '') : '';
    const dur = active ? formatStepDuration(active) : '';
    const title = active ? clamp40(active.title) : '';
    const complete = isPlanComplete(ctx.currentPlan);

    ctx.currentStepEl.innerHTML = '';

    const head = document.createElement('div');
    head.className = 'etl-cs-head';
    const titleSpan = document.createElement('span');
    titleSpan.className = 'etl-cs-title';
    titleSpan.textContent = t('etl.stepTitle', { no: stepNo, total, title });
    const elapsed = document.createElement('span');
    elapsed.className = 'etl-cs-elapsed';
    elapsed.textContent = dur;
    head.appendChild(titleSpan);
    head.appendChild(elapsed);
    ctx.currentStepEl.appendChild(head);

    const bar = document.createElement('div');
    bar.className = 'etl-cs-progress';
    const fill = document.createElement('div');
    fill.className = 'etl-cs-bar';
    fill.style.width = `${pct}%`;
    bar.appendChild(fill);
    ctx.currentStepEl.appendChild(bar);

    const statusRow = document.createElement('div');
    statusRow.className = 'etl-cs-status status-' + (active ? active.status : 'pending');
    statusRow.textContent = complete
      ? t('etl.doneTime', { time: formatPlanTotalTime() })
      : (icon ? `${icon} ` : '') + statusLabel;
    ctx.currentStepEl.appendChild(statusRow);

    if (active && active.evidence) {
      const ev = document.createElement('div');
      ev.className = 'etl-cs-evidence';
      ev.textContent = clamp40(active.evidence);
      ev.title = active.evidence;
      ctx.currentStepEl.appendChild(ev);
    }
  }

  // ── 渲染：执行计划列表 ──

  function renderStepNode(step, isActive) {
    const li = document.createElement('li');
    const branchClass = step.isFallback ? ' exec-plan-step--fallback' : (step.isResumed ? ' exec-plan-step--resumed' : '');
    li.className = 'exec-plan-step status-' + step.status + (isActive ? ' active' : '') + branchClass;
    li.dataset.stepId = step.id;
    if (step.isFallback) li.dataset.branch = 'fallback';
    else if (step.isResumed) li.dataset.branch = 'resumed';

    const head = document.createElement('div');
    head.className = 'exec-plan-step-head';
    const titleSpan = document.createElement('span');
    titleSpan.className = 'exec-plan-step-title';
    titleSpan.textContent = clamp40(step.title);
    const badge = document.createElement('span');
    badge.className = 'exec-plan-step-badge';
    badge.textContent = STATE_LABELS[step.status] || step.status;
    const dur = document.createElement('span');
    dur.className = 'exec-plan-step-dur';
    dur.textContent = formatStepDuration(step);
    head.appendChild(titleSpan);
    head.appendChild(badge);
    head.appendChild(dur);
    li.appendChild(head);

    if (step.suggestedTools && step.suggestedTools.length > 0) {
      const tools = document.createElement('div');
      tools.className = 'exec-plan-step-tools';
      tools.textContent = t('etl.suggestedTools', { list: step.suggestedTools.join(ctx.listSep()) });
      li.appendChild(tools);
    }

    if (step.evidence) {
      const ev = document.createElement('div');
      ev.className = 'exec-plan-step-evidence';
      ev.textContent = t('etl.evidence', { text: clamp40(step.evidence) });
      ev.title = step.evidence;
      li.appendChild(ev);
    }

    if (step.status === 'failed' && step.error) {
      const err = document.createElement('div');
      err.className = 'exec-plan-step-error';
      err.textContent = step.error;
      err.title = step.error;
      li.appendChild(err);
    }

    return li;
  }

  function renderList() {
    if (!ctx.listEl || !ctx.currentPlan) return;
    ctx.listEl.innerHTML = '';
    const steps = ctx.currentPlan.steps || [];
    if (!Array.isArray(steps) || steps.length > MAX_RENDER_STEPS) return;
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (!step || typeof step !== 'object') continue;
      const isActive = step.id === ctx.currentPlan.activeStepId;
      ctx.listEl.appendChild(renderStepNode(step, isActive));
    }
  }

  function applyPatchToStep(stepEl, patch) {
    if (!stepEl) return;
    if (patch.status) {
      stepEl.classList.remove('status-pending', 'status-running', 'status-done', 'status-failed', 'status-skipped', 'status-fallback');
      stepEl.classList.add(`status-${patch.status}`);
      const badge = stepEl.querySelector('.exec-plan-step-badge');
      if (badge) badge.textContent = STATE_LABELS[patch.status] || patch.status;
    }
    const durEl = stepEl.querySelector('.exec-plan-step-dur');
    if (durEl) {
      const stepId = stepEl.dataset.stepId;
      const stepObj = ctx.currentPlan && ctx.currentPlan.steps
        ? ctx.currentPlan.steps.find((s) =>  s.id === stepId)
        : null;
      if (stepObj) durEl.textContent = formatStepDuration(stepObj);
    }
    if (patch.evidence !== undefined) {
      let evEl = stepEl.querySelector('.exec-plan-step-evidence');
      if (!evEl) {
        evEl = document.createElement('div');
        evEl.className = 'exec-plan-step-evidence';
        stepEl.appendChild(evEl);
      }
      evEl.textContent = t('etl.evidence', { text: clamp40(patch.evidence) });
      evEl.title = patch.evidence;
    }
    if (patch.error) {
      let errEl = stepEl.querySelector('.exec-plan-step-error');
      if (!errEl) {
        errEl = document.createElement('div');
        errEl.className = 'exec-plan-step-error';
        stepEl.appendChild(errEl);
      }
      errEl.textContent = patch.error;
      errEl.title = patch.error;
    }
  }

  // ── 渲染：Footer ──

  function formatPlanTotalTime() {
    if (!ctx.currentPlan || !ctx.currentPlan.steps || !ctx.currentPlan.steps.length) {
      if (ctx.currentPlan && typeof ctx.currentPlan.createdAt === 'number') {
        const endc = isPlanComplete(ctx.currentPlan) && typeof ctx.currentPlan.updatedAt === 'number'
          ? ctx.currentPlan.updatedAt : Date.now();
        return formatClock(endc - ctx.currentPlan.createdAt);
      }
      return '00:00';
    }
    let start = null;
    let end = null;
    let running = false;
    const steps = ctx.currentPlan.steps;
    for (let i = 0; i < steps.length; i++) {
      const st = steps[i];
      if (typeof st.startedAt === 'number') {
        if (start === null || st.startedAt < start) start = st.startedAt;
      }
      if (typeof st.endedAt === 'number') {
        if (end === null || st.endedAt > end) end = st.endedAt;
      }
      if (st.status === 'running' && typeof st.startedAt === 'number' && typeof st.endedAt !== 'number') {
        running = true;
      }
    }
    if (start === null) {
      if (typeof ctx.currentPlan.createdAt === 'number') start = ctx.currentPlan.createdAt;
      else return '00:00';
    }
    let e;
    if (isPlanComplete(ctx.currentPlan)) {
      e = typeof ctx.currentPlan.updatedAt === 'number'
        ? ctx.currentPlan.updatedAt
        : (end !== null ? end : Date.now());
    } else {
      e = running ? Date.now() : (end !== null ? end : Date.now());
    }
    return formatClock(e - start);
  }

  /** 检查点序号右侧：最近一次对话从发出到做完的耗时。 */

  function buildTaskOverviewSkeleton() {
    ctx.taskOverviewEl.innerHTML = '';
    const label = document.createElement('div');
    label.className = 'etl-overview-label';
    label.textContent = t('etl.currentGoal');
    ctx.taskOverviewEl.appendChild(label);

    const head = document.createElement('div');
    head.className = 'etl-overview-head';
    const goal = document.createElement('div');
    goal.className = 'etl-overview-goal';
    goal.id = 'etl-overview-goal';
    head.appendChild(goal);
    ctx.taskOverviewEl.appendChild(head);

    const progressWrap = document.createElement('div');
    progressWrap.className = 'etl-overview-progress';
    const bar = document.createElement('div');
    bar.className = 'etl-overview-bar';
    const fill = document.createElement('div');
    fill.className = 'etl-overview-bar-fill';
    fill.id = 'etl-overview-bar-fill';
    bar.appendChild(fill);
    const progressMeta = document.createElement('div');
    progressMeta.className = 'etl-overview-progress-meta';
    progressMeta.id = 'etl-overview-progress-meta';
    progressWrap.appendChild(bar);
    progressWrap.appendChild(progressMeta);
    ctx.taskOverviewEl.appendChild(progressWrap);

    const intentEl = document.createElement('div');
    intentEl.className = 'etl-overview-intent hidden';
    intentEl.id = 'etl-overview-intent';
    ctx.taskOverviewEl.appendChild(intentEl);
  }

  function formatGoalDisplay(goal, active) {
    const fallback = t('etl.currentTask');
    const raw = goal || (active && active.title) || fallback;
    if (!raw || raw === fallback || raw === '当前任务' || raw === 'Current task') return fallback;
    const skillMatch = raw.match(/\[Active Skill:\s*([^\]]+)\]/);
    if (skillMatch) {
      return `[Active Skill: ${skillMatch[1].trim()}]`;
    }
    if (raw.length > 240) {
      let trimmed = raw.slice(0, 240);
      trimmed = trimmed.replace(/\s+\S*$/, '');
      return `${trimmed}…`;
    }
    return raw;
  }

  function renderTaskOverview() {
    if (!ctx.taskOverviewEl) return;
    try {
      if (!ctx.currentPlan) {
        ctx.taskOverviewEl.innerHTML = '';
        ctx.taskOverviewEl.classList.add('hidden');
        return;
      }
      if (!ctx.taskOverviewEl.querySelector<HTMLElement>('#etl-overview-goal')) {
        buildTaskOverviewSkeleton();
      }

      const steps = ctx.currentPlan.steps || [];
      const total = steps.length;
      const done = countFinished(steps);
      const pct = total ? Math.round((done / total) * 100) : (ctx.currentPlan.progress || 0);
      const active = pickActiveStep(ctx.currentPlan);
      const intent = INTENT_LABELS[ctx.currentPlan.intent] || ctx.currentPlan.intent || '';
      const remainSec = ctx.estimateRemainingSeconds(ctx.currentPlan);

      const goalEl = ctx.taskOverviewEl.querySelector<HTMLElement>('#etl-overview-goal');
      if (goalEl) {
        goalEl.textContent = formatGoalDisplay(ctx.currentPlan.goal, active);
      }

      const fillEl = ctx.taskOverviewEl.querySelector<HTMLElement>('#etl-overview-bar-fill');
      if (fillEl) fillEl.style.width = `${Math.max(0, Math.min(100, pct))}%`;
      const progressMetaEl = ctx.taskOverviewEl.querySelector<HTMLElement>('#etl-overview-progress-meta');
      if (progressMetaEl) {
        let progressText = total ? t('etl.stepProgress', { done, total }) : t('etl.pctProgress', { pct });
        if (remainSec !== null && !isPlanComplete(ctx.currentPlan)) {
          progressText += t('etl.eta', { n: remainSec });
        } else if (isPlanComplete(ctx.currentPlan)) {
          progressText += t('etl.progressDone');
        }
        progressMetaEl.textContent = progressText;
      }

      const intentEl = ctx.taskOverviewEl.querySelector<HTMLElement>('#etl-overview-intent');
      if (intentEl) {
        if (intent) {
          const phase = active && active.phase ? (ctx.PHASE_LABELS[active.phase] || active.phase) : t('etl.phaseEnded');
          intentEl.textContent = t('etl.intentPhase', { intent, phase });
          intentEl.classList.remove('hidden');
        } else {
          intentEl.textContent = '';
          intentEl.classList.add('hidden');
        }
      }

      ctx.taskOverviewEl.classList.remove('hidden');
    } catch (e) {
      ctx.safeWarn('renderTaskOverview', e);
    }
  }

  /**
   * 偏好变化后的公开刷新入口。仅重绘依赖偏好的独立区块；
   * 不修改计划或完成态，供 EtlPrefs 全局变更广播统一调用。
   */

  return {
    renderCurrentStep, renderList, applyPatchToStep, renderTaskOverview,
  };
}
