interface PlanStep {
  id?: string;
  status?: string;
  title?: string;
  evidence?: string;
  phase?: string;
  isVerification?: boolean;
  requiresTool?: boolean;
  startedAt?: number;
  endedAt?: number;
}

export interface ExecutionPlan {
  goal?: string;
  createdAt?: number;
  updatedAt?: number;
  intent?: string;
  planId?: string;
  activeStepId?: string;
  progress?: number;
  steps: readonly PlanStep[];
}

function finished(step: PlanStep): boolean {
  return step.status === 'done' || step.status === 'failed' || step.status === 'skipped';
}

export function countFinished(steps: readonly PlanStep[]): number {
  return steps.reduce((count, step) => count + Number(finished(step)), 0);
}

export function hasSafePlanShape(plan: unknown): plan is ExecutionPlan {
  if (!plan || typeof plan !== 'object' || !('steps' in plan) || !Array.isArray(plan.steps)) return false;
  for (const step of plan.steps) {
    if (!step || typeof step !== 'object') return false;
  }
  return true;
}

// 完成进度和计时状态各自独立，进度 100% 时仍可能等待执行中的步骤收尾。
export function isPlanComplete(plan: ExecutionPlan | null): boolean {
  if (!plan || (typeof plan.progress === 'number' && plan.progress >= 100)) return true;
  return !!plan.steps?.length && plan.steps.every(finished);
}

export function pickActiveStep(plan: ExecutionPlan | null): PlanStep | null {
  const steps = plan?.steps;
  if (!steps?.length) return null;
  const active = plan.activeStepId ? steps.find(step => step.id === plan.activeStepId) : null;
  return active ?? steps.find(step => step.status === 'running')
    ?? steps.find(step => step.status === 'pending') ?? steps[steps.length - 1];
}

export function hasRunningStep(plan: ExecutionPlan | null): boolean {
  return !!plan?.steps?.some(step => step.status === 'running'
    && typeof step.startedAt === 'number' && typeof step.endedAt !== 'number');
}
