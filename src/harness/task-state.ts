import type { ToolCall } from '../llm/types.js';
import type { ToolResult } from '../tools/types.js';
import {
  classifyChangedFiles,
  engineeringTestTargetPaths,
  extractDeletedPathsFromCommand,
  deliverableVersionFromMap,
  gateConfirmationPaths,
  hasUnconfirmedFileDeliverables,
  isFileDeliverableConfirmationTool,
  isMissingFileToolResult,
  isNonEmptyFileInfoOutput,
  isNonEmptyReadOutput,
  missingChangedFilePaths,
  normalizeDeliverablePath,
  pathsReferToSameFile,
  writeConfirmationPaths,
  type DeliverableKind,
} from './document-deliverable.js';
import { classifyRunCommandResult } from './run-command-result.js';
import type {
  TaskIntent,
  TaskPhase,
  TaskStateSnapshot,
} from '../types/runtime-snapshot.js';

export type {
  TaskIntent,
  TaskPhase,
  TaskStateSnapshot,
} from '../types/runtime-snapshot.js';

const FILE_READ_TOOLS = new Set(['read_file', 'open_file', 'glob', 'grep', 'code_intelligence', 'review_changes', 'git', 'file_info']);
const FILE_WRITE_TOOLS = new Set(['write_file', 'edit_file', 'append_file', 'batch_edit_file', 'patch_file']);
const FS_MUTATING_OPERATIONS = new Set(['create_dir', 'delete', 'move', 'copy']);

export class TaskState {
  private goal: string;
  private intent: TaskIntent;
  private phase: TaskPhase = 'intent';
  private filesRead = new Set<string>();
  private filesChanged = new Set<string>();
  private verificationPaths = new Set<string>();
  private commandsRun: string[] = [];
  /** 成功落地到工作区的任务级变更版本；与文件交付物确认版本相互独立。 */
  private workspaceMutationVersion = 0;
  /** 文件交付物写操作版本（归一化路径 → 版本号，写后递增） */
  private fileDeliverableWriteVersion = new Map<string, number>();
  /** 文件交付物确认时对应的写版本（须与 writeVersion 一致才算验收） */
  private fileDeliverableConfirmVersion = new Map<string, number>();

  constructor(goal: string) {
    this.goal = goal;
    this.intent = inferIntent(goal);
  }

  recordToolResult(toolCall: ToolCall, result: ToolResult): void {
    if (toolCall.name === 'run_command') {
      const args = (toolCall.arguments ?? {}) as Record<string, unknown>;
      const command = String(args.command ?? args.cmd ?? '');
      const rawOutput = `${result.output ?? ''}`;
      const classified = classifyRunCommandResult(args, rawOutput, result.success);
      const effectiveCommand = classified?.command ?? command;
      if (effectiveCommand) {
        this.commandsRun.push(effectiveCommand);
        if (result.success) {
          for (const deletedPath of extractDeletedPathsFromCommand(effectiveCommand)) {
            this.removeChangedFileDeliverable(deletedPath);
          }
        }
      }
      return;
    }

    if (toolCall.name === 'fs_operation') {
      const op = String(toolCall.arguments?.operation ?? '');
      if (result.success && FS_MUTATING_OPERATIONS.has(op)) {
        this.bumpWorkspaceMutationVersion();
        const from = extractPathLikeArg(toolCall.arguments);
        const to = toolCall.arguments?.target;
        if (from && (op === 'move' || op === 'delete')) this.noteVerificationPaths([from]);
        if (typeof to === 'string' && (op === 'move' || op === 'copy')) this.noteVerificationPaths([to]);
      }
      if (op === 'delete' && result.success) {
        const path = extractPathLikeArg(toolCall.arguments);
        if (path) this.removeChangedFileDeliverable(path);
      }
      return;
    }

    if (toolCall.name === 'undo_edit') {
      if (result.success && toolCall.arguments?.listHistory !== true) {
        this.bumpWorkspaceMutationVersion();
      }
      return;
    }

    if (toolCall.name === 'interactive_shell') {
      const action = String(toolCall.arguments?.action ?? '').toLowerCase();
      const startsCommand = action === 'start'
        && typeof toolCall.arguments?.command === 'string'
        && toolCall.arguments.command.trim().length > 0;
      if (result.success && (action === 'write' || startsCommand)) {
        this.bumpWorkspaceMutationVersion();
      }
      return;
    }

    if (toolCall.name === 'shell_send_keys') {
      if (result.success) this.bumpWorkspaceMutationVersion();
      return;
    }

    const path = extractPathLikeArg(toolCall.arguments);
    if (
      !result.success
      && path
      && FILE_READ_TOOLS.has(toolCall.name)
      && isMissingFileToolResult(result)
    ) {
      this.removeChangedFileDeliverable(path);
      return;
    }

    if (!result.success) return;

    if (FILE_READ_TOOLS.has(toolCall.name)) {
      this.phase = this.phase === 'intent' ? 'context' : this.phase;
      if (path) {
        this.filesRead.delete(path);
        this.filesRead.add(path);
        this.tryConfirmFileDeliverable(toolCall.name, path, result);
      }
    }

    if (FILE_WRITE_TOOLS.has(toolCall.name)) {
      this.phase = 'editing';
      this.bumpWorkspaceMutationVersion();
      if (path) {
        this.filesChanged.delete(path);
        this.filesChanged.add(path);
        this.bumpFileDeliverableWriteVersion(path);
      }
    }
  }

  /**
   * 记录单条成功 shell 命令通过清单差异产生的工作区变更。
   * 一条命令无论触及多少路径都只递增一次。
   */
  recordCommandWorkspaceMutation(paths: readonly string[]): void {
    if (!paths.some(path => typeof path === 'string' && path.trim().length > 0)) return;
    this.noteVerificationPaths(paths);
    this.bumpWorkspaceMutationVersion();
  }

  /** A recovered target may have been written before the process recorded the result.
   * Include it in verification without claiming a successful edit. */
  noteVerificationPaths(paths: readonly string[]) {
    for (const file of engineeringTestTargetPaths(paths)) {
      this.verificationPaths.delete(file);
      this.verificationPaths.add(file);
    }
  }

  verificationTargets(): string[] {
    return engineeringTestTargetPaths([...new Set([...this.filesChanged, ...this.verificationPaths])]);
  }

  deliverableKind(): DeliverableKind {
    return classifyChangedFiles([...this.filesChanged]);
  }

  /** filesChanged 中缺少 writeVersion 的路径补版本（checkpoint 恢复或历史审计遗留） */
  reconcileOrphanFileDeliverableWriteVersions(workspaceRoot?: string): number {
    let fixed = 0;
    for (const path of gateConfirmationPaths(
      [...this.filesChanged],
      workspaceRoot,
      mapToVersionRecord(this.fileDeliverableWriteVersion),
      mapToVersionRecord(this.fileDeliverableConfirmVersion),
    )) {
      const norm = normalizeDeliverablePath(path);
      if ((this.fileDeliverableWriteVersion.get(norm) ?? 0) !== 0) continue;
      this.fileDeliverableWriteVersion.set(
        norm,
        resolveOrphanWriteVersion(this.fileDeliverableConfirmVersion, path),
      );
      fixed++;
    }
    return fixed;
  }

  /** 续跑时覆盖被「继续」污染的 goal/intent */
  rebindGoal(goal: string): void {
    this.goal = goal;
    this.intent = inferIntent(goal);
  }

  areAllFileDeliverablesConfirmed(workspaceRoot?: string): boolean {
    return !hasUnconfirmedFileDeliverables(
      [...this.filesChanged],
      mapToVersionRecord(this.fileDeliverableWriteVersion),
      mapToVersionRecord(this.fileDeliverableConfirmVersion),
      workspaceRoot,
    );
  }

  /**
   * 清理已删除的变更路径（cleanup 脚本 / fs delete 后磁盘不存在）。
   * 返回移除的路径数。
   */
  reconcileMissingChangedFiles(workspaceRoot?: string): number {
    const missing = missingChangedFilePaths(
      [...this.filesChanged],
      workspaceRoot,
      mapToVersionRecord(this.fileDeliverableWriteVersion),
      mapToVersionRecord(this.fileDeliverableConfirmVersion),
    );
    let removed = 0;
    for (const path of missing) {
      if (this.removeChangedFileDeliverable(path)) removed++;
    }
    return removed;
  }

  private removeChangedFileDeliverable(path: string): boolean {
    const matched = [...this.filesChanged].find(changed => pathsReferToSameFile(changed, path));
    if (!matched) return false;

    const norm = normalizeDeliverablePath(matched);
    this.noteVerificationPaths([matched]);
    this.filesChanged.delete(matched);
    this.fileDeliverableWriteVersion.delete(norm);
    this.fileDeliverableConfirmVersion.delete(norm);

    return true;
  }

  private bumpFileDeliverableWriteVersion(path: string): void {
    const norm = normalizeDeliverablePath(path);
    const next = (this.fileDeliverableWriteVersion.get(norm) ?? 0) + 1;
    this.fileDeliverableWriteVersion.set(norm, next);
    this.fileDeliverableConfirmVersion.delete(norm);
  }

  private tryConfirmFileDeliverable(
    toolName: string,
    path: string,
    result: ToolResult,
  ): void {
    if (!isFileDeliverableConfirmationTool(toolName)) return;

    const matched = [...this.filesChanged].find(changed => pathsReferToSameFile(changed, path));
    if (!matched) return;

    const norm = normalizeDeliverablePath(matched);
    const writeVer = this.fileDeliverableWriteVersion.get(norm) ?? 0;
    if (writeVer === 0) return;

    const confirmed =
      toolName === 'file_info'
        ? isNonEmptyFileInfoOutput(result.output)
        : isNonEmptyReadOutput(result.output);
    if (!confirmed) return;

    this.fileDeliverableConfirmVersion.set(norm, writeVer);
  }

  snapshot(): TaskStateSnapshot {
    const snap: TaskStateSnapshot = {
      goal: this.goal,
      intent: this.intent,
      phase: this.phase,
      filesRead: [...this.filesRead],
      filesChanged: [...this.filesChanged],
      ...(this.verificationPaths.size ? {verificationPaths:[...this.verificationPaths]} : {}),
      commandsRun: [...this.commandsRun],
      workspaceMutationVersion: this.workspaceMutationVersion,
    };
    const writeVersions = mapToVersionRecord(this.fileDeliverableWriteVersion);
    const confirmVersions = mapToVersionRecord(this.fileDeliverableConfirmVersion);
    if (writeVersions) snap.fileDeliverableWriteVersions = writeVersions;
    if (confirmVersions) snap.fileDeliverableConfirmVersions = confirmVersions;
    return snap;
  }

  /**
   * 从持久化快照恢复（会话笔记中的 JSON）。用于长会话重启后继续同一任务。
   */
  applySnapshot(snapshot: TaskStateSnapshot): void {
    this.goal = snapshot.goal;
    this.intent = snapshot.intent;
    this.phase = snapshot.phase;
    this.filesRead = new Set(snapshot.filesRead);
    this.filesChanged = new Set(snapshot.filesChanged);
    this.verificationPaths = new Set(Array.isArray(snapshot.verificationPaths)
      ? snapshot.verificationPaths.filter(f => typeof f === 'string') : []);
    this.commandsRun = [...snapshot.commandsRun];
    this.workspaceMutationVersion = safeWorkspaceMutationVersion(
      snapshot.workspaceMutationVersion,
    );
    this.fileDeliverableWriteVersion = recordToVersionMap(snapshot.fileDeliverableWriteVersions);
    this.fileDeliverableConfirmVersion = recordToVersionMap(snapshot.fileDeliverableConfirmVersions);
    if (this.fileDeliverableWriteVersion.size === 0) {
      for (const path of writeConfirmationPaths([...this.filesChanged])) {
        const norm = normalizeDeliverablePath(path);
        this.fileDeliverableWriteVersion.set(
          norm,
          resolveOrphanWriteVersion(this.fileDeliverableConfirmVersion, path),
        );
      }
    }
    this.reconcileOrphanFileDeliverableWriteVersions();
  }

  private bumpWorkspaceMutationVersion(): void {
    if (this.workspaceMutationVersion < Number.MAX_SAFE_INTEGER) {
      this.workspaceMutationVersion += 1;
    }
  }
}

function resolveOrphanWriteVersion(
  confirmVersions: Map<string, number>,
  path: string,
): number {
  const confirmVer = deliverableVersionFromMap(confirmVersions, path);
  // 已有 confirm 但缺 write → 升一档 write，强制重新 file_info/read（避免恢复态假确认）
  if (confirmVer > 0) return confirmVer + 1;
  return 1;
}

function mapToVersionRecord(map: Map<string, number>): Record<string, number> | undefined {
  if (map.size === 0) return undefined;
  return Object.fromEntries(map);
}

function recordToVersionMap(record: Record<string, number> | undefined): Map<string, number> {
  if (!record) return new Map();
  return new Map(Object.entries(record));
}

function safeWorkspaceMutationVersion(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

/** 纯分析/疑问口吻（无明确「请改/请跑测」侧信号） */
function isQuestionOnlyPrefix(text: string): boolean {
  const rawTrim = text.trim();
  const t = rawTrim.toLowerCase();
  return rawTrim.startsWith('分析一下')
    || rawTrim.startsWith('说明一下')
    || rawTrim.startsWith('解释一下')
    || rawTrim.startsWith('为什么')
    || rawTrim.startsWith('如何')
    || rawTrim.startsWith('怎么')
    || /^解释([\s\u3000，。、！？]|$)/.test(rawTrim)
    || /^说明([\s\u3000，。、！？]|$)/.test(rawTrim)
    || /^分析([\s\u3000，。、！？]|$)/.test(rawTrim)
    || /^(what|why|how)\b/i.test(t);
}

/** inferIntent defaults unknown requests to question. Require positive evidence
 * before treating an answer as the sole deliverable. Callers omit tool data. */
export function hasInformationGoal(text: string): boolean {
  return inferIntent(text) === 'inspect' || isQuestionOnlyPrefix(text)
    || /[?？؟]|\b(?:whether|what|why|how|where|when|which|who)\b|是否|能否|可否|如何|为什么/iu.test(text);
}

/** edit 同义：实现、新增、创建、生成（与下方 inferIntent 分支一致） */
const EDIT_GOAL_CN = /修改|改|编辑|实现|新增|创建|生成/;

/** 明确要动工具/改代码/跑测的信号（不含单独「报错」等分析词） */
export function hasExecutableSideSignal(text: string): boolean {
  const t = text.toLowerCase();
  return EDIT_GOAL_CN.test(t)
    || /运行\s*测试|跑测试|跑一下.*检查|verify|(?:^|[\s,;])run\s+tests?\b/i.test(t)
    || /\b(edit|modify|implement|create|update|fix|investigate|refactor)\b/i.test(t)
    || /\b(run|execute)\s+\S+/i.test(t);
}

/** 由用户自然语言推断任务意图（与 TaskState 构造逻辑一致，供执行计划等复用） */
export function inferIntent(text: string): TaskIntent {
  const t = text.toLowerCase();
  const rawTrim = text.trim();

  if (isQuestionOnlyPrefix(text) && !hasExecutableSideSignal(text)) {
    if (/查看|读取|搜索|解释|说明|read|search|explain|inspect/.test(t)) return 'inspect';
    return 'question';
  }

  // 实现 / 新增 / 创建 / 生成 同义 → edit（避免路径中含 test 被误判为跑测）
  if (EDIT_GOAL_CN.test(t) || /\b(edit|modify|implement|create|update)\b/.test(t)) return 'edit';
  if (/测试|运行\s*测试|跑测试|跑一下.*检查|verify|(?:^|[\s,;])run\s+tests?\b/.test(t)) {
    return 'test';
  }
  if (/修复|失败|报错|错误|debug|fix|investigate/.test(t)) return 'debug';
  if (/重构|refactor/.test(t)) return 'refactor';
  if (/文档|readme|docs?/.test(t)) return 'docs';
  if (/查看|读取|搜索|解释|说明|read|search|explain|inspect/.test(t)) return 'inspect';
  return 'question';
}

function extractPathLikeArg(args: Record<string, any>): string | undefined {
  for (const key of ['path', 'filePath', 'file_path', 'target_file', 'targetFile']) {
    const value = args?.[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}
