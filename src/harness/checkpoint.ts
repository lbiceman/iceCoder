import { bindContinuity, continuityOf, sameWorkspace } from './checkpoint-continuity.js';
import { inputDigest, verificationReceipt } from './verified-inputs.js';
import type { UnifiedMessage, ToolCall } from '../llm/types.js';
import type { LoopState, StopReason } from './types.js';
import type { TaskStateSnapshot, RepoContextSnapshot } from '../types/runtime-snapshot.js';
import { engineeringTestTargetPaths } from './document-deliverable.js';
import { checkpointHasPendingWork } from './incomplete-completion.js';
import { buildCheckpointResumeSummary, sanitizeCheckpointGoal } from './checkpoint-resume-compact.js';
import { redactToolCalls } from '../tools/tool-argument-redaction.js';
import {
  isProjectCheckpointV3,
  type ProjectCheckpointV3,
} from '../types/runtime-checkpoint.js';
import { ProjectCheckpointStore } from './project-checkpoint-store.js';
import { CompletionFactsView } from './completion-facts-view.js';
import type { CompletionCondition } from './completion-condition.js';
import type {
  CompletionReason,
  CompletionStatus,
} from './completion-state.js';
import type { OperationOutcome } from './operation-outcome.js';
import type { VerificationPlan } from './verification-plan.js';
import {
  createVerificationRuntimeState,
  type VerificationRuntimeState,
} from './verification-state.js';

export type TaskCheckpointStatus = 'running' | 'paused' | 'completed' | 'failed' | 'aborted';

export interface TaskCheckpoint {
  version: 1;
  taskId: string;
  status: TaskCheckpointStatus;
  userGoal: string;
  phase: string;
  lastCompletedStep?: string;
  nextSuggestedStep?: string;
  taskState: TaskStateSnapshot;
  repoContext: RepoContextSnapshot;
  failedToolCalls: string[];
  stopReason?: StopReason;
  messageCount: number;
  loop: {
    currentRound: number;
    totalToolCalls: number;
    totalInputTokens: number;
    totalOutputTokens: number;
  };
  createdAt: string;
  updatedAt: string;
}

export interface TaskCheckpointUpdate {
  status: TaskCheckpointStatus;
  pendingEffects?: string[];
  pendingTargets?: string[];
  userGoal: string;
  taskState: TaskStateSnapshot;
  repoContext: RepoContextSnapshot;
  loopState: LoopState;
  messages: UnifiedMessage[];
  failedToolCalls?: string[];
  stopReason?: StopReason;
  completion?: {
    conditions: CompletionCondition[];
    operationOutcomes: OperationOutcome[];
    verificationPlan?: VerificationPlan;
    verificationState?: VerificationRuntimeState;
    status?: CompletionStatus;
    reason?: CompletionReason;
    continuationCount: number;
    blockingSignature?: string;
  };
  resumableExecution?: {
    failedToolCallSignatures?: Record<string, number>;
  };
}

export class TaskCheckpointManager {
  readonly checkpointPath: string;
  private readonly store: ProjectCheckpointStore;
  workspaceRoot?: string;
  team?: import('./agents/team-board.js').TeamBoard;

  constructor(sessionDir: string, sessionId = 'default') {
    this.store = new ProjectCheckpointStore({ sessionDir, sessionId });
    this.checkpointPath = this.store.checkpointPath;
  }

  async loadProject(): Promise<ProjectCheckpointV3 | null> {
    return this.store.load();
  }

  /** A user or another process may edit the workspace while the model is
   * drafting its answer. Reuse the saved scan, never rebase a prior pass. */
  async matchesVerification(state: VerificationRuntimeState): Promise<boolean> {
    if (!this.workspaceRoot) return false;
    const saved = await this.store.load();
    if (!saved || saved.extensions.recoveredPrevious || !sameWorkspace(saved,this.workspaceRoot)) return false;
    const baseline = continuityOf(saved)?.inputs;
    if (!baseline?.digest || baseline.receipt !== verificationReceipt(state)) return false;
    return await inputDigest(this.workspaceRoot,baseline.checkpoint) === baseline.digest;
  }

  toActiveCheckpoint(project: ProjectCheckpointV3): TaskCheckpoint | null {
    const checkpoint = projectToLegacyCheckpoint(project);
    if (project.extensions.recoveredPrevious === true) return { ...checkpoint, status: 'paused' };
    if (checkpoint.status === 'failed') return null;
    if (checkpoint.status === 'completed') {
      if (!checkpointHasPendingWork(project)) return null;
      return { ...checkpoint, status: 'paused' };
    }
    return checkpoint;
  }

  async loadActive(): Promise<TaskCheckpoint | null> {
    const project = await this.store.load();
    return project ? this.toActiveCheckpoint(project) : null;
  }

  setPersistBlocked(blocked: boolean): void {
    this.store.setPersistBlocked(blocked);
  }

  async save(
    update: TaskCheckpointUpdate,
    decorate?: (project: ProjectCheckpointV3) => ProjectCheckpointV3,
  ): Promise<TaskCheckpoint> {
    const durable = await this.store.load();
    const existingProject = durable && this.workspaceRoot && !sameWorkspace(durable, this.workspaceRoot)
      ? null : durable;
    const now = new Date().toISOString();
    const completionFacts = CompletionFactsView.fromCompletionSnapshot({
      conditions: update.completion?.conditions ?? existingProject?.completion.conditions ?? [],
      operationOutcomes: update.completion?.operationOutcomes
        ?? existingProject?.completion.operationOutcomes
        ?? [],
    });
    const view = toTaskCheckpointView(update, existingProject, now, completionFacts);
    const built = buildNativeProjectCheckpoint(
      update,
      existingProject,
      view,
      this.store,
      now,
      completionFacts,
    );
    const projectCheckpoint = decorate ? decorate(built) : built;
    if (this.team) {
      const board=this.team.snapshot();
      if (board) projectCheckpoint.extensions.teamBoard=board;
      else delete projectCheckpoint.extensions.teamBoard;
    }
    if (durable && !existingProject) projectCheckpoint.snapshotMeta.sequence = durable.snapshotMeta.sequence;
    if (this.workspaceRoot) await bindContinuity(projectCheckpoint, this.workspaceRoot, update.pendingEffects ?? [], existingProject, this.checkpointPath, update.pendingTargets);
    if (this.store.isPersistBlocked()) throw new Error('Checkpoint blocked by an active tool batch');
    await this.store.save(projectCheckpoint);
    return view;
  }

  buildResumeMessage(checkpoint: TaskCheckpoint): UnifiedMessage {
    return {
      role: 'user',
      content: buildCheckpointResumeSummary(checkpoint),
      preserveOnCompaction: true,
    };
  }

}

function toTaskCheckpointView(
  update: TaskCheckpointUpdate,
  existingProject: ProjectCheckpointV3 | null,
  now: string,
  completionFacts: CompletionFactsView,
): TaskCheckpoint {
  const existing = existingProject ? projectToLegacyCheckpoint(existingProject) : null;
  return {
    version: 1,
    taskId: existing?.taskId ?? createTaskId(update.userGoal, now),
    status: update.status,
    userGoal: update.userGoal,
    phase: update.taskState.phase,
    lastCompletedStep: inferLastCompletedStep(update.repoContext),
    nextSuggestedStep: inferNextSuggestedStep(
      update.taskState,
      update.repoContext,
      update.status,
      completionFacts,
    ),
    taskState: {
      ...update.taskState,
      goal: sanitizeCheckpointGoal(update.taskState.goal),
    },
    repoContext: update.repoContext,
    failedToolCalls: update.failedToolCalls ?? existing?.failedToolCalls ?? [],
    stopReason: update.stopReason,
    messageCount: update.messages.length,
    loop: {
      currentRound: update.loopState.currentRound,
      totalToolCalls: update.loopState.totalToolCalls,
      totalInputTokens: update.loopState.totalInputTokens,
      totalOutputTokens: update.loopState.totalOutputTokens,
    },
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

function buildNativeProjectCheckpoint(
  update: TaskCheckpointUpdate,
  existingProject: ProjectCheckpointV3 | null,
  view: TaskCheckpoint,
  store: ProjectCheckpointStore,
  now: string,
  completionFacts: CompletionFactsView,
): ProjectCheckpointV3 {
  const loopState = completeLoopState(update.loopState, update.stopReason);
  const completion: ProjectCheckpointV3['completion'] = update.completion
    ? structuredClone(update.completion)
    : existingProject
      ? structuredClone(existingProject.completion)
      : {
        conditions: completionFacts.conditionSnapshot(),
        operationOutcomes: [],
      };
  if (!completion.verificationState) {
    completion.verificationState = createVerificationRuntimeState();
    completion.verificationState.workspaceMutationVersion =
      update.taskState.workspaceMutationVersion ?? 0;
  }
  const resumable = update.resumableExecution
    ? structuredClone(update.resumableExecution)
    : existingProject?.execution.resumable
      ? structuredClone(existingProject.execution.resumable)
      : undefined;
  const extensions = {
    ...(existingProject ? structuredClone(existingProject.extensions) : {}),
    legacyApi: {
      status: view.status,
      userGoal: view.userGoal,
      ...(view.lastCompletedStep ? { lastCompletedStep: view.lastCompletedStep } : {}),
      ...(view.nextSuggestedStep ? { nextSuggestedStep: view.nextSuggestedStep } : {}),
      failedToolCalls: view.failedToolCalls,
      createdAt: view.createdAt,
      updatedAt: view.updatedAt,
    },
  };
  const project: ProjectCheckpointV3 = {
    version: 3,
    identity: {
      checkpointId: view.taskId,
      projectId: existingProject?.identity.projectId ?? store.projectId,
      sessionId: store.sessionId,
    },
    execution: {
      taskState: structuredClone(view.taskState),
      loopState,
      ...(update.stopReason !== undefined
        ? { lastStopReason: update.stopReason }
        : existingProject?.execution.lastStopReason !== undefined
          ? { lastStopReason: existingProject.execution.lastStopReason }
          : {}),
      ...(existingProject?.execution.currentStepId
        ? { currentStepId: existingProject.execution.currentStepId }
        : {}),
      ...(existingProject?.execution.currentStepTitle
        ? { currentStepTitle: existingProject.execution.currentStepTitle }
        : {}),
      ...(resumable ? { resumable } : {}),
    },
    completion,
    conversation: {
      messages: structuredClone(update.messages),
      ...(existingProject?.conversation.summary
        ? { summary: existingProject.conversation.summary }
        : {}),
    },
    workspace: {
      root: existingProject?.workspace.root ?? store.projectId,
      repoContext: structuredClone(update.repoContext),
    },
    memory: existingProject ? structuredClone(existingProject.memory) : {},
    snapshotMeta: {
      capturedAt: now,
      trigger: 'manual',
      sequence: existingProject?.snapshotMeta.sequence,
      parentGeneration: existingProject?.snapshotMeta.parentGeneration,
      producer: 'task-checkpoint-manager',
      runId: view.taskId,
      roundId: `${view.taskId}:round:${loopState.currentRound}`,
      conversationCursor: update.messages.length,
      captureReason: update.stopReason ?? update.status,
      ...(existingProject?.snapshotMeta.workspaceBaseline
        ? { workspaceBaseline: existingProject.snapshotMeta.workspaceBaseline }
        : {}),
    },
    extensions,
    migration: null,
  };
  // store.save 入口会再整体克隆一次，这里只校验。
  if (!isProjectCheckpointV3(project)) throw new TypeError('Invalid ProjectCheckpointV3');
  return project;
}

function completeLoopState(loop: LoopState, stopReason?: StopReason): LoopState {
  return {
    ...loop,
    currentRound: loop.currentRound,
    totalInputTokens: loop.totalInputTokens,
    totalOutputTokens: loop.totalOutputTokens,
    lastInputTokens: Number.isFinite(loop.lastInputTokens) ? loop.lastInputTokens : 0,
    lastOutputTokens: Number.isFinite(loop.lastOutputTokens) ? loop.lastOutputTokens : 0,
    totalToolCalls: loop.totalToolCalls,
    startTime: Number.isFinite(loop.startTime) ? loop.startTime : Date.now(),
    ...(stopReason !== undefined
      ? { stopReason }
      : loop.stopReason !== undefined ? { stopReason: loop.stopReason } : {}),
  };
}

function projectToLegacyCheckpoint(checkpoint: ProjectCheckpointV3): TaskCheckpoint {
  const compat = checkpoint.extensions.legacyApi;
  const legacy = compat !== null && typeof compat === 'object' && !Array.isArray(compat)
    ? compat as Record<string, unknown>
    : {};
  const source = checkpoint.extensions.legacySource;
  const legacySource = source !== null && typeof source === 'object' && !Array.isArray(source)
    ? source as Record<string, unknown>
    : {};
  const capturedAt = checkpoint.snapshotMeta.capturedAt;
  return {
    version: 1,
    taskId: checkpoint.identity.checkpointId,
    status: isTaskCheckpointStatus(legacy.status) ? legacy.status : 'paused',
    userGoal: typeof legacy.userGoal === 'string' ? legacy.userGoal : checkpoint.execution.taskState.goal,
    phase: checkpoint.execution.taskState.phase,
    lastCompletedStep: stringField(legacy, 'lastCompletedStep')
      ?? stringField(legacySource, 'lastCompletedStep'),
    nextSuggestedStep: stringField(legacy, 'nextSuggestedStep')
      ?? stringField(legacySource, 'nextSuggestedStep'),
    taskState: { ...checkpoint.execution.taskState },
    repoContext: checkpoint.workspace.repoContext,
    failedToolCalls: Array.isArray(legacy.failedToolCalls)
      ? legacy.failedToolCalls.filter((value): value is string => typeof value === 'string')
      : [],
    stopReason: checkpoint.execution.lastStopReason,
    messageCount: checkpoint.conversation.messages.length,
    loop: {
      currentRound: checkpoint.execution.loopState.currentRound,
      totalToolCalls: checkpoint.execution.loopState.totalToolCalls,
      totalInputTokens: checkpoint.execution.loopState.totalInputTokens,
      totalOutputTokens: checkpoint.execution.loopState.totalOutputTokens,
    },
    createdAt: typeof legacy.createdAt === 'string' ? legacy.createdAt : capturedAt,
    updatedAt: typeof legacy.updatedAt === 'string' ? legacy.updatedAt : capturedAt,
  };
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function isTaskCheckpointStatus(value: unknown): value is TaskCheckpointStatus {
  return ['running', 'paused', 'completed', 'failed', 'aborted'].includes(String(value));
}

export function summarizeToolCalls(toolCalls: ToolCall[] | undefined): string[] {
  if (!toolCalls?.length) return [];
  return (redactToolCalls(toolCalls) ?? [])
    .map(tc => `${tc.name}:${JSON.stringify(tc.arguments ?? {})}`);
}

function createTaskId(userGoal: string, isoTimestamp: string): string {
  const slug = userGoal
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'task';
  return `${isoTimestamp.replace(/[:.]/g, '-')}-${slug}`;
}

function inferLastCompletedStep(repoContext: RepoContextSnapshot): string | undefined {
  const lastTest = repoContext.testCommands.at(-1);
  if (lastTest) return `Ran verification command: ${lastTest}`;

  const lastCommand = repoContext.commandsRun.at(-1);
  if (lastCommand) return `Ran command: ${lastCommand}`;

  const lastChanged = repoContext.filesChanged.at(-1);
  if (lastChanged) return `Changed file: ${lastChanged}`;

  const lastRead = repoContext.filesRead.at(-1);
  if (lastRead) return `Read file: ${lastRead}`;

  return undefined;
}

function inferNextSuggestedStep(
  taskState: TaskStateSnapshot,
  repoContext: RepoContextSnapshot,
  status: TaskCheckpointStatus,
  completionFacts: CompletionFactsView,
): string | undefined {
  if (status === 'completed') return 'Task completed; no resume action required.';
  const testTargets = engineeringTestTargetPaths([...taskState.filesChanged, ...(taskState.verificationPaths ?? [])]);
  if (
    testTargets.length > 0
    && completionFacts.verificationSignal().status !== 'passed'
  ) {
    if (testTargets.length === 1) {
      return `Run unit tests covering: ${testTargets[0]}`;
    }
    return `Run unit tests covering ${testTargets.length} changed source files before finishing.`;
  }
  if (repoContext.recentDiagnostics.length > 0) {
    return `Investigate latest diagnostic: ${repoContext.recentDiagnostics.at(-1)}`;
  }
  if (repoContext.filesChanged.length > 0) return 'Continue implementation from changed files.';
  return 'Continue the current task from the saved conversation and session notes.';
}
