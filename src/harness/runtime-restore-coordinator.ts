/**
 * RuntimeRestoreCoordinator — 统一协调 Runtime Restore。
 *
 * 顺序：Idle 校验 → Restoring → 加载 Checkpoint → Workspace → Runtime → Conversation → 截断检查点 → Idle
 * 对话会去掉被回滚的那条用户消息（及之后内容），避免再进入模型上下文；界面只追加回滚记录。
 * 任一步失败：回滚至 Restore 前状态，不留下半恢复。
 */

import { planFileRestore, snapshotReceipt, writeReceiptKey, type RestorePreview } from './write-receipt.js';
import { promises as fs } from 'node:fs';
import { writeSessionFileAtomic } from '../runtime/data-write.js';
import { beginWorkspaceOperation } from '../core/workspace-coordinator.js';
import path from 'node:path';

import type { UnifiedMessage } from '../llm/types.js';
import type { IntentCheckpointArchive } from '../types/intent-checkpoint.js';
import { CheckpointEngine } from './checkpoint-engine.js';
import {
  canSessionRestore,
  markSessionRestoring,
} from './harness-runtime-registry.js';
import {
  collectTrackedPathsAfterMessage,
  loadCheckpointIndex,
  loadIntentCheckpoint,
  loadSessionTouchedPaths,
  readSessionCheckpointJson,
  truncateCheckpointsFrom,
  writeSessionCheckpointJson,
} from './intent-checkpoint-store.js';
import {
  truncateConversationBeforeUserMessage,
} from './conversation-delete.js';
import { saveSessionWorkspace } from './session-workspace-store.js';
import {
  applyWorkspaceFileSnapshot,
  snapshotTarget,
  captureWorkspaceFilesForPaths,
  collectPathsToDeleteOnRestore,
  mergeTrackedPathSets,
  remapPathToWorkspace,
  RestoreFailedError,
} from './workspace-snapshot.js';
import {
  writeSessionNotesContent,
  writeToolTraceDiffsRaw,
  writeUiSessionMessages,
  readUiSessionMessages,
} from './intent-checkpoint-capture.js';
import {
  buildSessionWorkspaceRestoreSnapshot,
  collectExistedRelPathsAtCheckpoint,
  collectWrittenRelPathsAfterMessage,
} from './session-workspace-restore.js';
import { ProjectCheckpointStore } from './project-checkpoint-store.js';
import { bumpSessionContextWriteEpoch } from './session-context-write-gate.js';
import type { CheckpointSnapshot } from './checkpoint-snapshot.js';
import { deleteAgentRecordsForMessages } from './agents/agent-store.js';

interface IntentRestoreMaterial {
  checkpoint: CheckpointSnapshot | null;
  workspaceRoot: string;
  workspaceFiles: Record<string, string | null>;
  pathsToDelete: string[];
}

async function writeStructuredMessages(
  sessionDir: string,
  sessionId: string,
  messages: UnifiedMessage[],
): Promise<void> {
  const file = path.join(sessionDir, `${sessionId}.structured.json`);
  await fs.mkdir(sessionDir, { recursive: true });
  await writeSessionFileAtomic(file, JSON.stringify(messages));
}

async function readStructuredMessagesFile(
  sessionDir: string,
  sessionId: string,
): Promise<UnifiedMessage[]> {
  try {
    const raw = await fs.readFile(path.join(sessionDir, `${sessionId}.structured.json`), 'utf-8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed as UnifiedMessage[] : [];
  } catch {
    return [];
  }
}

/** messageId 这条用户消息及其之后全部用户消息的 id（回滚时这些回合的子 Agent 记录一并清理）。 */
function userMessageIdsFrom(
  uiMessages: ReadonlyArray<{ id?: string; role?: string }>,
  messageId: string,
): string[] {
  const start = uiMessages.findIndex((m) => m.id === messageId && m.role === 'user');
  if (start < 0) return [messageId];
  return uiMessages
    .slice(start)
    .filter((m) => m.role === 'user' && typeof m.id === 'string' && m.id)
    .map((m) => m.id as string);
}

/** 以当前会话文件为准截断：该用户气泡及之后的记录都从聊天和模型上下文里删掉。 */
async function conversationBeforeRestoredTurn(
  params: RuntimeRestoreParams,
  archive: IntentCheckpointArchive,
  messageId: string,
): Promise<{
  uiMessages: IntentCheckpointArchive['uiMessages'];
  structuredMessages: UnifiedMessage[];
}> {
  const liveUi = await readUiSessionMessages(params.sessionDir, params.sessionId);
  const sourceUi = liveUi.some((m) => m.id === messageId && m.role === 'user')
    ? liveUi
    : archive.uiMessages;
  const cached = params.getStructuredMessages?.();
  const diskStructured = await readStructuredMessagesFile(params.sessionDir, params.sessionId);
  const sourceStructured = (cached && cached.length > 0)
    ? cached
    : (diskStructured.length > 0 ? diskStructured : archive.structuredMessages);
  const archivedUser = archive.uiMessages.find((m) => m.id === messageId && m.role === 'user');
  const fallbackUserContent = typeof archivedUser?.content === 'string' ? archivedUser.content : '';
  return truncateConversationBeforeUserMessage(
    sourceUi,
    sourceStructured,
    messageId,
    fallbackUserContent,
    archivedStructuredBeforeTurn(archive),
  );
}

/** 归档时的 structured 是「本轮开始前的上下文 + 本轮用户消息」。 */
function archivedStructuredBeforeTurn(archive: IntentCheckpointArchive): UnifiedMessage[] {
  const messages = archive.structuredMessages;
  return messages[messages.length - 1]?.role === 'user' ? messages.slice(0, -1) : [];
}

function sessionCheckpointPath(sessionDir: string, sessionId: string): string {
  return path.join(sessionDir, `${sessionId}.checkpoint.json`);
}

async function checkpointFileExists(sessionDir: string, sessionId: string): Promise<boolean> {
  try {
    await fs.access(sessionCheckpointPath(sessionDir, sessionId));
    return true;
  } catch {
    return false;
  }
}

export class RestoreNotAllowedError extends Error {
  readonly code = 'RESTORE_NOT_ALLOWED';
  constructor(message: string) {
    super(message);
    this.name = 'RestoreNotAllowedError';
  }
}

export { RestoreFailedError };

interface PreRestoreBackup {
  combinedCheckpoint: Awaited<ReturnType<typeof readSessionCheckpointJson>>;
  checkpointFileExisted: boolean;
  workspaceJson: string | null;
  workspaceRoot: string;
  workspaceFilesBefore: Record<string, string | null>;
  workspaceModes: Map<string, number>;
  structuredMessages: UnifiedMessage[] | undefined;
  structuredRaw: string | null;
  uiMessagesRaw: string | null;
  checkpointIndexRaw: string | null;
  sessionNotesRaw: string | null;
  toolTraceDiffsRaw: string | null;
}

export interface RuntimeRestoreParams {
  sessionDir: string;
  sessionId: string;
  messageId: string;
  defaultWorkDir: string;
  /** Protect even pre-receipt sessions when restoring through the GUI. */
  requireWriteReceipts?: boolean;
  approvedReadOnly?: string[];
  getStructuredMessages?: () => UnifiedMessage[] | undefined;
  setStructuredMessages?: (messages: UnifiedMessage[] | undefined) => void;
}

export interface RuntimeRestoreResult {
  restoredAt: string;
  userMessageTime: number | null;
  systemEventContent: string;
}

export class RuntimeRestoreCoordinator {
  private restoringSessions = new Set<string>();

  isRestoring(sessionId?: string): boolean {
    if (sessionId) return this.restoringSessions.has(sessionId);
    return this.restoringSessions.size > 0;
  }

  private async filePlan(params: RuntimeRestoreParams, material: IntentRestoreMaterial, observed?: Map<string, string>) {
    const index = await loadCheckpointIndex(params.sessionDir, params.sessionId);
    const receipts = index.writeReceipts ?? (params.requireWriteReceipts ? {} : undefined);
    return planFileRestore(material.workspaceRoot, material.workspaceFiles, material.pathsToDelete, receipts, observed);
  }

  async preview(params: RuntimeRestoreParams): Promise<RestorePreview> {
    const archive = await loadIntentCheckpoint(params.sessionDir, params.sessionId, params.messageId);
    if (!archive) throw new RestoreNotAllowedError('找不到该检查点。');
    return this.filePlan(params, await this.buildRestoreMaterial(params, archive));
  }

  async restore(params: RuntimeRestoreParams): Promise<RuntimeRestoreResult> {
    const { sessionDir, sessionId, messageId } = params;

    if (this.restoringSessions.has(sessionId)) {
      throw new RestoreNotAllowedError('该会话已有回滚操作正在进行。');
    }
    if (!canSessionRestore(sessionId)) {
      throw new RestoreNotAllowedError('运行中，无法回滚。');
    }

    this.restoringSessions.add(sessionId);
    markSessionRestoring(sessionId, true);

    let backup: PreRestoreBackup | undefined;
    let releaseWorkspace: (() => void) | undefined;
    const engine = new CheckpointEngine(sessionDir, sessionId);
    engine.setRestoreLock(true);

    try {
      const archive = await loadIntentCheckpoint(sessionDir, sessionId, messageId);
      if (!archive) {
        throw new RestoreFailedError(
          '未找到该消息的检查点。该消息可能在回滚功能启用前发送，或检查点捕获失败。',
        );
      }

      bumpSessionContextWriteEpoch(sessionId);
      const material = await this.buildRestoreMaterial(params, archive);
      // Recheck at execution time. The user can edit files while the preview is open.
      try {
        releaseWorkspace = beginWorkspaceOperation(material.workspaceRoot, '回滚操作', sessionId);
      } catch (error) {
        throw new RestoreNotAllowedError((error as Error).message);
      }
      const observed = new Map<string, string>();
      const plan = await this.filePlan(params, material, observed);
      const approved = new Set(params.approvedReadOnly);
      const skip = new Set(plan.readOnly?.filter(file => !approved.has(file)));
      if (skip.size) {
        plan.restore = plan.restore.filter(file => !skip.has(file));
        plan.remove = plan.remove.filter(file => !skip.has(file));
        plan.preserve.push(...skip);
      }
      material.workspaceFiles = Object.fromEntries(plan.restore.map(key => [key, material.workspaceFiles[key]!]));
      material.pathsToDelete = plan.remove;
      const before = await this.capturePreRestoreBackup(params, archive, material);
      const affected = [...plan.restore, ...plan.remove];
      for (const key of affected) {
        if (!Object.hasOwn(before.workspaceFilesBefore, key)
          || observed.get(key) !== snapshotReceipt(before.workspaceFilesBefore[key])) {
          throw new RestoreNotAllowedError('文件在回滚期间发生变化，请重新预览。');
        }
      }
      const receipts = Object.fromEntries(affected.map(key =>
        [writeReceiptKey(material.workspaceRoot, key), snapshotReceipt(material.workspaceFiles[key] ?? null)]));
      backup = before;
      await this.applyRestore(params, archive, material, engine);

      const discardedUserMessageIds = userMessageIdsFrom(
        await readUiSessionMessages(sessionDir, sessionId),
        messageId,
      );
      const conversation = await conversationBeforeRestoredTurn(params, archive, messageId);
      await writeUiSessionMessages(sessionDir, sessionId, conversation.uiMessages);
      await writeStructuredMessages(sessionDir, sessionId, conversation.structuredMessages);
      params.setStructuredMessages?.(conversation.structuredMessages);

      await writeSessionNotesContent(sessionDir, sessionId, archive.sessionNotesContent);
      await writeToolTraceDiffsRaw(sessionDir, sessionId, archive.toolTraceDiffsRaw);

      await truncateCheckpointsFrom(sessionDir, sessionId, messageId, receipts);
      await deleteAgentRecordsForMessages(sessionDir, sessionId, discardedUserMessageIds)
        .catch((err) => console.warn('[runtime-restore] 清理子 Agent 记录失败:', err));

      const timeLabel = archive.userMessageTime
        ? new Date(archive.userMessageTime).toLocaleString('zh-CN')
        : archive.createdAt;

      return {
        restoredAt: new Date().toISOString(),
        userMessageTime: archive.userMessageTime,
        systemEventContent:
          `已回滚至检查点：\n${timeLabel}\n\n运行时已成功恢复。` +
          (plan.preserve.length ? `\n保留了 ${plan.preserve.length} 个只读、外部改动或无法核验的文件：\n${plan.preserve.slice(0, 15).join('\n')}` : ''),
      };
    } catch (err) {
      if (backup) {
        try {
          await this.rollbackRestore(sessionDir, sessionId, backup, params);
        } catch (rollbackErr) {
          throw new RestoreFailedError(
            '回滚失败，部分状态未能还原。' + String(err) + '\n还原失败：' + String(rollbackErr),
            new AggregateError([err, rollbackErr]),
          );
        }
      }
      if (err instanceof RestoreNotAllowedError || err instanceof RestoreFailedError) {
        throw err;
      }
      throw new RestoreFailedError(
        '回滚失败：' + String(err),
        err,
      );
    } finally {
      releaseWorkspace?.();
      engine.setRestoreLock(false);
      this.restoringSessions.delete(sessionId);
      markSessionRestoring(sessionId, false);
    }
  }

  private async capturePreRestoreBackup(
    params: RuntimeRestoreParams,
    archive: IntentCheckpointArchive,
    material: IntentRestoreMaterial,
  ): Promise<PreRestoreBackup> {
    const { sessionDir, sessionId, defaultWorkDir } = params;
    const readOptional = async (p: string): Promise<string | null> => {
      try {
        return await fs.readFile(p, 'utf-8');
      } catch {
        return null;
      }
    };

    const workspaceRoot = material.workspaceRoot
      || await this.resolveCurrentWorkspaceRoot(sessionDir, sessionId, defaultWorkDir);
    // Compensation must never overwrite paths excluded by the conflict check.
    const pathsToSnapshot = [...Object.keys(material.workspaceFiles), ...material.pathsToDelete];
    const workspaceFilesBefore = await captureWorkspaceFilesForPaths(workspaceRoot, pathsToSnapshot);

    const workspaceModes = new Map<string, number>();
    for (const file of material.pathsToDelete) {
      const stat = await snapshotTarget(workspaceRoot, path.resolve(workspaceRoot, file));
      if (stat) workspaceModes.set(file, stat.mode & 0o777);
    }
    const existingCheckpoint = await readSessionCheckpointJson(sessionDir, sessionId);
    const cachedStructured = params.getStructuredMessages?.();
    return {
      combinedCheckpoint: existingCheckpoint,
      checkpointFileExisted: await checkpointFileExists(sessionDir, sessionId),
      workspaceJson: await readOptional(path.join(sessionDir, `${sessionId}.workspace.json`)),
      workspaceRoot,
      workspaceFilesBefore, workspaceModes,
      structuredMessages: Array.isArray(cachedStructured) && cachedStructured.length > 0
        ? cachedStructured.map((m) => ({ ...m }))
        : undefined,
      structuredRaw: await readOptional(path.join(sessionDir, `${sessionId}.structured.json`)),
      uiMessagesRaw: await readOptional(path.join(sessionDir, `${sessionId}.json`)),
      checkpointIndexRaw: await readOptional(path.join(sessionDir, `${sessionId}.checkpoint-index.json`)),
      sessionNotesRaw: await readOptional(path.join(sessionDir, `${sessionId}.session-notes.md`)),
      toolTraceDiffsRaw: await readOptional(path.join(sessionDir, `${sessionId}.tool-trace-diffs.json`)),
    };
  }

  private async resolveCurrentWorkspaceRoot(
    sessionDir: string,
    sessionId: string,
    defaultWorkDir: string,
  ): Promise<string> {
    try {
      const raw = await fs.readFile(path.join(sessionDir, `${sessionId}.workspace.json`), 'utf-8');
      const parsed = JSON.parse(raw) as { lockedRoot?: string };
      return parsed.lockedRoot ?? defaultWorkDir;
    } catch {
      return defaultWorkDir;
    }
  }

  private async rollbackRestore(
    sessionDir: string,
    sessionId: string,
    backup: PreRestoreBackup,
    params: RuntimeRestoreParams,
  ): Promise<void> {
    if (backup.checkpointFileExisted && backup.combinedCheckpoint) {
      await writeSessionCheckpointJson(sessionDir, sessionId, backup.combinedCheckpoint);
    } else {
      try {
        await fs.unlink(sessionCheckpointPath(sessionDir, sessionId));
      } catch {
        /* absent */
      }
      new ProjectCheckpointStore({ sessionDir, sessionId }).discardCachedLatest();
    }

    if (backup.workspaceJson != null) {
      const p = path.join(sessionDir, `${sessionId}.workspace.json`);
      await writeSessionFileAtomic(p, backup.workspaceJson);
    } else {
      await fs.unlink(path.join(sessionDir, `${sessionId}.workspace.json`)).catch(() => undefined);
    }

    // 文件回滚失败时仍要继续恢复会话文件，否则对话与索引也停在半恢复状态。
    const fileError = await applyWorkspaceFileSnapshot(
      backup.workspaceRoot,
      backup.workspaceFilesBefore,
      [], { restoreModes: backup.workspaceModes },
    ).catch((err: unknown) => err);

    if (backup.uiMessagesRaw != null) {
      const p = path.join(sessionDir, `${sessionId}.json`);
      await writeSessionFileAtomic(p, backup.uiMessagesRaw);
    }

    if (backup.checkpointIndexRaw != null) {
      const p = path.join(sessionDir, `${sessionId}.checkpoint-index.json`);
      await writeSessionFileAtomic(p, backup.checkpointIndexRaw);
    }

    if (backup.structuredMessages && backup.structuredMessages.length > 0) {
      await writeStructuredMessages(sessionDir, sessionId, backup.structuredMessages);
      params.setStructuredMessages?.(backup.structuredMessages);
    } else if (backup.structuredRaw != null) {
      const p = path.join(sessionDir, `${sessionId}.structured.json`);
      await writeSessionFileAtomic(p, backup.structuredRaw);
      try {
        const parsed = JSON.parse(backup.structuredRaw);
        if (Array.isArray(parsed)) params.setStructuredMessages?.(parsed as UnifiedMessage[]);
      } catch {
        /* keep previous cache */
      }
    }

    await writeSessionNotesContent(sessionDir, sessionId, backup.sessionNotesRaw);
    await writeToolTraceDiffsRaw(sessionDir, sessionId, backup.toolTraceDiffsRaw);
    if (fileError) throw fileError;

  }

  private async applyRestore(
    params: RuntimeRestoreParams,
    archive: IntentCheckpointArchive,
    material: IntentRestoreMaterial,
    engine: CheckpointEngine,
  ): Promise<void> {
    const { sessionDir, sessionId } = params;

    if (material.checkpoint) {
      await new ProjectCheckpointStore({ sessionDir, sessionId }).restore(
        material.checkpoint,
        { intentMessageId: archive.messageId },
      );
    } else {
      try {
        await fs.unlink(sessionCheckpointPath(sessionDir, sessionId));
      } catch {
        /* absent */
      }
      engine.resetMemory();
    }

    await saveSessionWorkspace(sessionDir, sessionId, {
      ...archive.workspace,
      lockedRoot: material.workspaceRoot || archive.workspace.lockedRoot,
    });
    await applyWorkspaceFileSnapshot(
      material.workspaceRoot,
      material.workspaceFiles,
      material.pathsToDelete,
      { approvedReadOnly: new Set(params.approvedReadOnly) },
    );
  }

  private async buildRestoreMaterial(
    params: RuntimeRestoreParams,
    archive: IntentCheckpointArchive,
  ): Promise<IntentRestoreMaterial> {
    const { sessionDir, sessionId } = params;
    // 归档里的文件快照是相对捕获时的根；会话之后切换了工作区也必须写回原根。
    const workspaceRoot = archive.workspaceRoot?.trim()
      ? path.resolve(archive.workspaceRoot)
      : await this.resolveCurrentWorkspaceRoot(sessionDir, sessionId, params.defaultWorkDir);
    const currentUi = await readUiSessionMessages(sessionDir, sessionId);
    const workspaceSnapshot = await buildSessionWorkspaceRestoreSnapshot({
      archive,
      sessionDir,
      sessionId,
      workspaceRoot,
      currentUiMessages: currentUi,
    });
    const laterPaths = await collectTrackedPathsAfterMessage(sessionDir, sessionId, archive.messageId);
    const writtenAfter = collectWrittenRelPathsAfterMessage(
      currentUi,
      archive.messageId,
      workspaceRoot,
      archive,
    );
    const liveTouched = await loadSessionTouchedPaths(sessionDir, sessionId);
    const existed = await collectExistedRelPathsAtCheckpoint({
      archive,
      sessionDir,
      sessionId,
      workspaceRoot,
      snapshot: workspaceSnapshot,
      uiMessages: currentUi,
    });
    const deleteCandidates = mergeTrackedPathSets(laterPaths, writtenAfter, liveTouched)
      .filter((raw) => {
        const key = remapPathToWorkspace(workspaceRoot, raw) ?? raw.replace(/\\/g, '/');
        return key && !existed.has(key);
      });
    return {
      checkpoint: archive.projectCheckpoint ?? null,
      workspaceRoot,
      workspaceFiles: workspaceSnapshot,
      pathsToDelete: collectPathsToDeleteOnRestore(
        workspaceSnapshot,
        deleteCandidates,
        workspaceRoot,
      ),
    };
  }
}

/** 进程级单例 */
let coordinatorInstance: RuntimeRestoreCoordinator | null = null;

export function getRuntimeRestoreCoordinator(): RuntimeRestoreCoordinator {
  if (!coordinatorInstance) {
    coordinatorInstance = new RuntimeRestoreCoordinator();
  }
  return coordinatorInstance;
}

export function resetRuntimeRestoreCoordinator(): void {
  coordinatorInstance = null;
}
