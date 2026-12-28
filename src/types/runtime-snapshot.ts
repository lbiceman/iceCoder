/**
 * Harness 运行时快照的共享数据结构。
 *
 * 供 TaskState / RepoContext 与 session-memory（持久化解析）共用，避免 memory ↔ harness 循环依赖。
 */

export type TaskIntent = 'question' | 'inspect' | 'edit' | 'debug' | 'test' | 'refactor' | 'docs';

export type TaskPhase = 'intent' | 'context' | 'editing' | 'verification' | 'final';

/** 与 TaskState.snapshot() 形状一致 */
export interface TaskStateSnapshot {
  goal: string;
  intent: TaskIntent;
  phase: TaskPhase;
  filesRead: string[];
  filesChanged: string[];
  /** Engineering inputs changed by shell or filesystem operations, including deletions. */
  verificationPaths?: string[];
  commandsRun: string[];
  /** 本任务内成功落地的工作区变更次数；只增不减并饱和于安全整数上限 */
  workspaceMutationVersion: number;
  /** file_deliverable 写后版本（归一化路径 → 版本号） */
  fileDeliverableWriteVersions?: Record<string, number>;
  /** file_deliverable 确认时对应的写版本 */
  fileDeliverableConfirmVersions?: Record<string, number>;
}

/** 与 RepoContext.snapshot() 形状一致 */
export interface RepoContextSnapshot {
  filesRead: string[];
  filesChanged: string[];
  commandsRun: string[];
  testCommands: string[];
  recentDiagnostics: string[];
}

/** session-notes 中 icecoder-runtime 代码块内的新写 schema 版本 */
export const PERSIST_RUNTIME_SCHEMA_VERSION = 2 as const;

/** 持久化到会话笔记的运行时载荷（版本化以便未来迁移） */
export interface PersistedRuntimeV2 {
  version: typeof PERSIST_RUNTIME_SCHEMA_VERSION;
  task: TaskStateSnapshot;
  repo: RepoContextSnapshot;
}
