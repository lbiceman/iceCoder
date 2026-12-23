/**
 * 聊天消息持久化 API（多会话模式）。
 * 消息存储在 data/sessions/{id}.json，元数据索引在 data/sessions/index.json。
 * 用于 PC 端和移动端的聊天记录同步。
 */

import { Router, type Request, type Response } from 'express';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import path from 'path';
import '../../cli/paths.js';
import { isPlausibleWorkspaceRoot } from '../../harness/workspace-lock.js';
import { contextInsights } from '../context-insights.js';
import { inspectCode } from '../../tools/builtin/code-intelligence.js';
import { changeReview, compareReview, reviewDiff, reviewStatus, reviewWorktrees } from '../../tools/builtin/git-review.js';
import { createDraft, readDelivery } from '../../tools/builtin/github-delivery.js';
import { isSessionRuntimeBusy } from '../session-runtime-busy.js';
import { resolveEffectiveWorkspaceRoot, saveSessionWorkspace } from '../../harness/session-workspace-store.js';
import { getRuntimeRestoreCoordinator } from '../../harness/runtime-restore-coordinator.js';
import { getDefaultWorkDir } from '../../cli/paths.js';
import { backfillPlaceholderSessionTitles } from '../session-title.js';
import {
  resolveSessionImageFile,
} from '../images-cache.js';
import { readStructuredMessagesFile } from '../session-structured-io.js';
import { enqueueFileWrite, writeJsonArrayAtomic } from '../session-json-file.js';
import {
  collectWorkspaceRoots,
  readToolTraceDiffIndex,
  resolveToolDiffForSession,
} from '../session-tool-trace-diffs.js';
import { isSafeSessionId } from '../session-id-guard.js';
import { resolveBootstrapActiveSessionId } from '../last-active-session.js';
import {
  DEFAULT_SESSION_ID,
  loadSessionIndex,
  mutateSessionIndex,
  type SessionMeta,
} from '../session-index-store.js';
import {
  backfillScheduledTaskSessionMarks,
  buildScheduledTaskSessionStates,
  type ScheduledTaskSessionLink,
  type ScheduledTaskSessionSource,
  type ScheduledTaskSessionState,
} from '../scheduled-task-session-index.js';
import { getTaskQueueManager } from '../../session/task-queue.js';
import {
  readSessionBgTasks,
  syncSessionBgTasksFromManager,
} from '../../session/bg-tasks-store.js';
import { isSafeIntentMessageId, loadCheckpointIndex } from '../../harness/intent-checkpoint-store.js';
import {
  readChapterScene,
  readChapterSceneDiff,
  readChapterScenes,
} from '../../harness/chapter-scene-read.js';
import { readUiSessionMessages } from '../../harness/intent-checkpoint-capture.js';
import { buildCheckpointChangedFiles, type CheckpointChangedFile } from '../session-changed-files.js';
import { openWorkspaceChangedFile } from '../open-workspace-file.js';
import { purgeSessionDiskFiles } from '../session-file-purge.js';
import { buildShellCollabActiveIndex } from '../../session/shell-collab-store.js';
import { buildAgentModeIndex } from '../../session/agent-mode-store.js';
import {
  isValidAgentId,
  listAgentMetas,
  loadAgentMessages,
  loadAgentMeta,
  normalizeInterruptedAgentMeta,
  toAgentView,
} from '../../harness/agents/agent-store.js';
import type { AgentSpawner } from '../../harness/agents/agent-spawner.js';

/** WS 运行时未挂载（纯 REST 测试）时返回 undefined。 */
async function liveAgentSpawner(sessionId: string): Promise<AgentSpawner | undefined> {
  try {
    const { getSessionAgentSpawner } = await import('../chat-ws.js');
    return getSessionAgentSpawner(sessionId);
  } catch {
    return undefined;
  }
}

const SESSIONS_DIR = path.resolve(process.env.ICE_SESSIONS_DIR!);
const SESSION_ID = DEFAULT_SESSION_ID;

/**
 * 一次性迁移：把全局 `session-notes.md`（多会话改造前的旧布局）改名为
 * `default.session-notes.md`，避免新会话与旧会话共享同一份 fence。
 *
 * 仅当目标文件不存在时执行；幂等。
 */
async function migrateLegacySessionNotes(): Promise<void> {
  const legacy = path.join(SESSIONS_DIR, 'session-notes.md');
  const target = path.join(SESSIONS_DIR, `${SESSION_ID}.session-notes.md`);
  try {
    await fs.access(target);
    return; // 已迁移
  } catch { /* not exist, continue */ }
  try {
    await fs.access(legacy);
  } catch { return; /* nothing to migrate */ }
  try {
    await fs.rename(legacy, target);
    console.log('[sessions] migrated legacy session-notes.md → default.session-notes.md');
  } catch (err) {
    console.warn('[sessions] migrate legacy session-notes failed:', err);
  }
}

/** 对账磁盘 `{id}.json` 后返回 index；空 index 且无会话文件时才引导 default。 */
async function ensureDefaultInIndex(): Promise<SessionMeta[]> {
  await migrateLegacySessionNotes();
  return loadSessionIndex();
}

/** 进程/页面冷启动时选用最近工作的会话（见 last-active-session.ts）。 */
export async function bootstrapActiveSessionIdFromIndex(): Promise<string> {
  const index = await ensureDefaultInIndex();
  return resolveBootstrapActiveSessionId(index);
}

/** 会话列表第一项（与侧栏/抽屉渲染顺序一致）。扫码连入默认订阅此项。 */
export async function readFirstSessionIdFromIndex(): Promise<string> {
  const index = await ensureDefaultInIndex();
  return index[0]?.id || SESSION_ID;
}

interface ChatMessage {
  role: string;
  content: string;
  id?: string;
  images?: string[];
  sentAt?: number;
  completedAt?: number;
  turnTokenUsage?: { inputTokens: number; outputTokens: number };
  usedModel?: string;
}

/** 确保目录存在 */
async function ensureDir(): Promise<void> {
  await fs.mkdir(SESSIONS_DIR, { recursive: true });
}

async function buildWorkspaceIndex(sessionIds: string[]): Promise<{
  defaultWorkDir: string;
  workspaces: Record<string, string>;
}> {
  const defaultWorkDir = getDefaultWorkDir();
  const workspaces: Record<string, string> = {};
  await Promise.all(
    sessionIds.map(async (id) => {
      const ws = await resolveEffectiveWorkspaceRoot(SESSIONS_DIR, id, defaultWorkDir);
      workspaces[id] = ws.workspaceRoot;
    }),
  );
  return { defaultWorkDir, workspaces };
}

const CHECKPOINT_PREVIEW_MAX = 140;

export interface CheckpointTimelineEntry {
  messageId: string;
  userMessageTime: number | null;
  createdAt: string;
  preview: string;
  isCursor: boolean;
  /** 已回滚到此节点（再回滚是空操作）；仅发消息落到 cursor 时为 false。 */
  isRestoredCursor: boolean;
}

/** 读取 Intent Checkpoint 索引，附带用户消息摘要（供状态快照 Tab 时间轴）。 */
export async function readCheckpointTimeline(sessionId: string): Promise<{
  cursorMessageId: string | null;
  cursorRestored: boolean;
  entries: CheckpointTimelineEntry[];
  changedFiles: CheckpointChangedFile[];
}> {
  const index = await loadCheckpointIndex(SESSIONS_DIR, sessionId);
  const uiMessages = await readUiSessionMessages(SESSIONS_DIR, sessionId);
  const uiById = new Map(uiMessages.filter((m) => m.id).map((m) => [m.id!, m]));
  const cursorRestored = !!index.cursorRestored;

  const entries: CheckpointTimelineEntry[] = index.entries.map((entry) => {
    const ui = uiById.get(entry.messageId);
    const raw = typeof ui?.content === 'string' ? ui.content.trim() : '';
    const preview = raw.length > CHECKPOINT_PREVIEW_MAX
      ? `${raw.slice(0, CHECKPOINT_PREVIEW_MAX)}…`
      : raw;
    const isCursor = entry.messageId === index.cursorMessageId;
    return {
      messageId: entry.messageId,
      userMessageTime: entry.userMessageTime,
      createdAt: entry.createdAt,
      preview: preview || '（无消息摘要）',
      isCursor,
      isRestoredCursor: isCursor && cursorRestored,
    };
  });

  entries.sort((a, b) => {
    const ta = a.userMessageTime ?? Date.parse(a.createdAt) ?? 0;
    const tb = b.userMessageTime ?? Date.parse(b.createdAt) ?? 0;
    if (ta !== tb) return ta - tb;
    return a.createdAt.localeCompare(b.createdAt);
  });

  return {
    cursorMessageId: index.cursorMessageId,
    cursorRestored,
    entries,
    changedFiles: buildCheckpointChangedFiles(index.sessionTouchedPaths, uiMessages),
  };
}

/**
 * 删除会话相关文件族 + 通知 chat-ws 清理进程内缓存。
 *
 * 文件族（全部存在则删除，缺失静默忽略）：
 *  - `{id}.json`                 UI 展示消息
 *  - `{id}.structured.json`      LLM 结构化历史
 *  - `{id}.checkpoint.json`      TaskCheckpoint（断点恢复）
 *  - `{id}.workspace.json`       工作区锁定
 *  - `{id}.session-notes.md`     会话笔记（含 runtime fence）
 *  - `{id}/` 会话目录（checkpoints、后台任务等）
 */
type SessionCleanupHook = (sessionId: string) => void | Promise<void>;
let sessionCleanupHook: SessionCleanupHook | null = null;

export function registerSessionCleanupHook(hook: SessionCleanupHook | null): void {
  sessionCleanupHook = hook;
}

type SessionListLiveSync = {
  getRunStates: () => unknown[];
  notifyIndexUpdated: () => void;
};

let sessionListLiveSync: SessionListLiveSync | null = null;

/** 由 chat-ws 入口注入：REST 列表带上运行态圆点，CRUD 后通知 PC/手机刷新。 */
export function registerSessionListLiveSync(sync: SessionListLiveSync | null): void {
  sessionListLiveSync = sync;
}

async function purgeSessionFiles(sessionId: string): Promise<void> {
  // 先停 harness / 取消刷盘定时器，避免删文件后又被异步写入 resurrect
  if (sessionCleanupHook) {
    try {
      await sessionCleanupHook(sessionId);
    } catch (err) {
      console.warn('[sessions] cleanup hook failed:', err);
    }
  }
  await purgeSessionDiskFiles(SESSIONS_DIR, sessionId);
}

function rejectUnsafeSessionId(res: Response, sessionId: string): boolean {
  if (isSafeSessionId(sessionId)) return false;
  res.status(400).json({ error: 'invalid session id' });
  return true;
}

/** 新建空会话并写入 index（REST 与定时任务共用）。 */
export async function createSessionRecord(title: string, workspaceRoot?: string): Promise<SessionMeta> {
  const id = randomUUID().slice(0, 8);
  const now = Date.now();
  const meta: SessionMeta = { id, title, createdAt: now, updatedAt: now, messageCount: 0 };
  await mutateSessionIndex(async (index) => {
    index.unshift(meta);
    await ensureDir();
    if (workspaceRoot) await saveSessionWorkspace(SESSIONS_DIR, id, {
      lockedRoot: workspaceRoot, lockedAt: new Date().toISOString(), changeCount: 0, referenceReads: [],
    });
    await writeJsonArrayAtomic(path.join(SESSIONS_DIR, `${id}.json`), []);
    return index;
  });
  sessionListLiveSync?.notifyIndexUpdated();
  return meta;
}

/** 侧栏会话列表需要刷新（如定时任务启停、下次执行时间变化）。 */
export function notifySessionListChanged(): void {
  sessionListLiveSync?.notifyIndexUpdated();
}

/** 把会话标记为定时任务专属会话（侧栏归入「任务会话」分组）。 */
export async function markScheduledTaskSession(sessionId: string, taskId: string): Promise<void> {
  let changed = false;
  await mutateSessionIndex((index) => {
    const entry = index.find((s) => s.id === sessionId);
    if (entry && entry.scheduledTaskId !== taskId) {
      entry.scheduledTaskId = taskId;
      changed = true;
    }
    return index;
  });
  if (changed) notifySessionListChanged();
}

/** 启动时给标记功能之前创建的任务会话补标记。 */
export async function backfillScheduledTaskSessions(tasks: ScheduledTaskSessionLink[]): Promise<void> {
  let changed = false;
  await mutateSessionIndex((index) => {
    changed = backfillScheduledTaskSessionMarks(index, tasks);
    return index;
  });
  if (changed) notifySessionListChanged();
}

async function buildScheduledTaskIndex(
  index: SessionMeta[],
  listScheduledTasks: (() => Promise<ScheduledTaskSessionSource[]>) | undefined,
): Promise<Record<string, ScheduledTaskSessionState>> {
  if (!listScheduledTasks) return buildScheduledTaskSessionStates(index, []);
  try {
    return buildScheduledTaskSessionStates(index, await listScheduledTasks());
  } catch (err) {
    console.warn('[sessions] 读取定时任务失败，本次列表不带任务状态:', err);
    return {};
  }
}

/** 删除会话（index + 文件族 + 进程内缓存）；会话不存在时返回 false。 */
export async function deleteSessionRecord(sessionId: string): Promise<boolean> {
  if (!isSafeSessionId(sessionId)) return false;
  let found = false;
  await mutateSessionIndex(async (index) => {
    found = index.some(s => s.id === sessionId);
    if (!found) return index;
    // 先摘掉消息文件，避免并发 GET 对账时把已删会话补回 index
    await fs.unlink(path.join(SESSIONS_DIR, `${sessionId}.json`)).catch(() => {});
    return index.filter(s => s.id !== sessionId);
  });
  if (!found) return false;
  await purgeSessionFiles(sessionId);
  sessionListLiveSync?.notifyIndexUpdated();
  return true;
}

export interface SessionsRouterDeps {
  listScheduledTasks?: () => Promise<ScheduledTaskSessionSource[]>;
}

export function createSessionsRouter(deps: SessionsRouterDeps = {}): Router {
  const router = Router();

  /**
   * GET /api/sessions - 返回会话列表（读 index.json）
   */
  router.get('/', async (_req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    let index = await ensureDefaultInIndex();
    index = await backfillPlaceholderSessionTitles(index);
    const sessionIds = index.map((s) => s.id);
    const [{ defaultWorkDir, workspaces }, shellCollabActive, agentMode, activeSessionId, scheduledTasks] = await Promise.all([
      buildWorkspaceIndex(sessionIds),
      buildShellCollabActiveIndex(sessionIds, SESSIONS_DIR),
      buildAgentModeIndex(sessionIds, SESSIONS_DIR),
      bootstrapActiveSessionIdFromIndex(),
      buildScheduledTaskIndex(index, deps.listScheduledTasks),
    ]);
    let localUser = '';
    try { localUser = os.userInfo().username || ''; } catch { /* 无用户信息时侧栏用本地昵称 */ }
    res.json({
      sessions: index,
      localUser,
      defaultWorkDir,
      workspaces,
      shellCollabActive,
      agentMode,
      scheduledTasks,
      activeSessionId,
      sessionRunStates: sessionListLiveSync ? sessionListLiveSync.getRunStates() : [],
    });
  });

  /**
   * POST /api/sessions - 创建新会话
   */
  router.post('/', async (req: Request, res: Response): Promise<void> => {
    const project = req.body?.project;
    if (project !== undefined && (typeof project !== 'string' || !path.isAbsolute(project)
      || !isPlausibleWorkspaceRoot(project) || !(await fs.stat(project).catch(() => null))?.isDirectory())) {
      res.status(400).json({ error: '请选择存在的项目目录，并使用完整路径。' });
      return;
    }
    const meta = await createSessionRecord((req.body?.title as string) || '新会话', project);
    res.json({ success: true, session: meta });
  });

  router.get('/:id/context-insights', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (rejectUnsafeSessionId(res, req.params.id)) return;
    res.json(contextInsights(await readStructuredMessagesFile(SESSIONS_DIR, req.params.id) ?? []));
  });

  router.route('/:id/review').get(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const id = String(req.params.id);
    if (rejectUnsafeSessionId(res, id)) return;
    const { workspaceRoot } = await resolveEffectiveWorkspaceRoot(SESSIONS_DIR, id);
    try {
      if (req.query.view === 'compare' && typeof req.query.branch === 'string') {
        res.json(await compareReview(workspaceRoot, req.query.branch,
          typeof req.query.path === 'string' ? req.query.path : undefined,
          typeof req.query.revision === 'string' ? req.query.revision : undefined));
        return;
      }
      if (req.query.view === 'delivery') {
        res.json(await readDelivery(workspaceRoot));
        return;
      }
      if (req.query.view === 'worktrees') {
        res.json(await reviewWorktrees(workspaceRoot));
        return;
      }
      if (req.query.view === 'diagnostics' && typeof req.query.path === 'string') {
        const status = await reviewStatus(workspaceRoot);
        const file = status.files.find(f => f.path === req.query.path && f.status !== 'D');
        if (!file) throw new Error('请刷新变更列表。');
        res.json(await inspectCode(workspaceRoot, { path: file.path, action: 'diagnostics', limit: 15 }));
        return;
      }
      res.json(typeof req.query.path === 'string'
        ? await reviewDiff(workspaceRoot, req.query.path, req.query.staged === '1')
        : await reviewStatus(workspaceRoot));
    } catch (err) {
      res.status(409).json({ error: (err as Error).message });
    }
  }).post(async (req, res) => {
    const id = String(req.params.id);
    if (rejectUnsafeSessionId(res, id)) return;
    if (!req.is('application/json') || req.get('X-Ice-Review') !== '1' || !req.body?.version) {
      res.status(400).json({ error: 'Invalid review request' });
      return;
    }
    if (isSessionRuntimeBusy(id)) {
      res.status(409).json({ error: '正在执行任务，请在完成后操作。' });
      return;
    }
    const { workspaceRoot } = await resolveEffectiveWorkspaceRoot(SESSIONS_DIR, id);
    try {
      if (req.body.action === 'createDraft') {
        if (req.body.confirm !== true) throw new Error('请先确认创建草稿 PR。');
        res.json(await createDraft(workspaceRoot,req.body));
        return;
      }
      const result = await changeReview(workspaceRoot, req.body);
      if (result.directory && result.branch) {
        const session = await createSessionRecord(result.branch, result.directory);
        res.json({ ...result, session });
      } else res.json(result);
    } catch (err) {
      res.status(409).json({ error: (err as Error).message });
    }
  });

  /**
   * GET /api/sessions/workspace/:id - 获取会话有效工作目录
   * 使用 /workspace/:id 避免与 /:id 动态段冲突；须在 /:id 之前注册。
   */
  router.get('/workspace/:id', async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    const id = String(req.params.id || SESSION_ID);
    if (rejectUnsafeSessionId(res, id)) return;
    const defaultWorkDir = getDefaultWorkDir();
    const workspace = await resolveEffectiveWorkspaceRoot(SESSIONS_DIR, id, defaultWorkDir);
    res.json(workspace);
  });

  /**
   * PATCH /api/sessions/:id - 重命名，或置顶 / 取消置顶。
   * 置顶只写 pinnedAt，不改 updatedAt，避免打乱未置顶会话的时间顺序。
   */
  router.patch('/:id', async (req: Request, res: Response): Promise<void> => {
    const sessionId = String(req.params.id);
    if (rejectUnsafeSessionId(res, sessionId)) return;
    const body = req.body as { title?: string; pinned?: boolean };
    const hasTitle = typeof body.title === 'string' && body.title.length > 0;
    const hasPinned = typeof body.pinned === 'boolean';
    if (!hasTitle && !hasPinned) {
      res.status(400).json({ error: 'title or pinned required' });
      return;
    }
    let entry: SessionMeta | undefined;
    await mutateSessionIndex((index) => {
      entry = index.find(s => s.id === sessionId);
      if (!entry) return index;
      if (hasTitle) {
        entry.title = body.title as string;
        entry.updatedAt = Date.now();
      }
      if (hasPinned) {
        if (body.pinned) {
          if (typeof entry.pinnedAt !== 'number') entry.pinnedAt = Date.now();
        } else {
          delete entry.pinnedAt;
        }
      }
      return index;
    });
    if (!entry) { res.status(404).json({ error: 'not found' }); return; }
    sessionListLiveSync?.notifyIndexUpdated();
    res.json({ success: true, session: entry });
  });

  /**
   * DELETE /api/sessions/:id - 删除会话（含 default）
   *
   * 注意：调用方应先在客户端切到其它会话（前端 `chat-session-store.deleteSession`
   * 会先发 `switch_session`），否则 chat-ws 进程内 `activeSessionId` 仍指向被删 id。
   */
  router.delete('/:id', async (req: Request, res: Response): Promise<void> => {
    const sessionId = String(req.params.id);
    if (rejectUnsafeSessionId(res, sessionId)) return;
    if (!(await deleteSessionRecord(sessionId))) { res.status(404).json({ error: 'not found' }); return; }
    res.json({ success: true });
  });

  /**
   * GET /api/sessions/:id/images/:fileName - 会话 imagesCache 图片（UI 刷新后展示）
   */
  router.get('/:id/images/:fileName', async (req: Request, res: Response): Promise<void> => {
    const sessionId = String(req.params.id || SESSION_ID);
    if (rejectUnsafeSessionId(res, sessionId)) return;
    const fileName = String(req.params.fileName || '');
    const abs = resolveSessionImageFile(sessionId, fileName);
    if (!abs) {
      res.status(400).json({ error: 'invalid image path' });
      return;
    }
    try {
      await fs.access(abs);
    } catch {
      res.status(404).json({ error: 'not found' });
      return;
    }
    res.setHeader('Cache-Control', 'private, max-age=86400');
    res.sendFile(abs);
  });

  /**
   * GET /api/sessions/:id/plan
   * 结构化步骤计划已不再持久化。保留此路由，避免工作台重同步打到 404；
   * 旧 session-notes 里的 icecoder-plan fence 不再读取。
   * 必须在 /:id 之前注册。
   */
  router.get('/:id/plan', (req: Request, res: Response): void => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    const id = String(req.params.id || SESSION_ID);
    if (rejectUnsafeSessionId(res, id)) return;
    res.json({ plan: null });
  });

  /**
   * GET /api/sessions/:id/checkpoints - Intent Checkpoint 时间轴
   */
  router.get('/:id/checkpoints', async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    const id = String(req.params.id || SESSION_ID);
    if (rejectUnsafeSessionId(res, id)) return;
    const timeline = await readCheckpointTimeline(id);
    res.json(timeline);
  });

  /**
   * GET /api/sessions/:id/chapter-scenes
   * 每一章的文件数和测试结果。由相邻检查点哈希现算，不落盘。
   */
  router.get('/:id/chapter-scenes', async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    const id = String(req.params.id || SESSION_ID);
    if (rejectUnsafeSessionId(res, id)) return;
    const chapters = await readChapterScenes(SESSIONS_DIR, id);
    res.json({ chapters });
  });

  /** Preview the same file plan used by WebSocket restore, without changing the session. */
  router.get('/:id/chapters/:messageId/restore-preview', async (req, res): Promise<void> => {
    res.setHeader('Cache-Control', 'no-store');
    const id = String(req.params.id);
    if (rejectUnsafeSessionId(res, id)) return;
    const messageId = String(req.params.messageId);
    if (!isSafeIntentMessageId(messageId)) {
      res.status(400).json({ error: 'invalid message id' });
      return;
    }
    try {
      res.json(await getRuntimeRestoreCoordinator().preview({
        requireWriteReceipts: true,
        sessionDir: SESSIONS_DIR, sessionId: id, messageId, defaultWorkDir: getDefaultWorkDir(),
      }));
    } catch {
      res.status(409).json({ error: 'Cannot read checkpoint' });
    }
  });

  router.get('/:id/chapters/:messageId/scene', async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    const id = String(req.params.id || SESSION_ID);
    if (rejectUnsafeSessionId(res, id)) return;
    const messageId = String(req.params.messageId || '');
    if (!isSafeIntentMessageId(messageId)) {
      res.status(400).json({ error: 'invalid message id' });
      return;
    }
    const scene = await readChapterScene(SESSIONS_DIR, id, messageId);
    if (!scene) {
      res.status(404).json({ error: 'chapter not found' });
      return;
    }
    res.json(scene);
  });

  /**
   * GET /api/sessions/:id/chapters/:messageId/scene/diff?path=
   * 展开某一个文件时才读正文。
   */
  router.get('/:id/chapters/:messageId/scene/diff', async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    const id = String(req.params.id || SESSION_ID);
    if (rejectUnsafeSessionId(res, id)) return;
    const messageId = String(req.params.messageId || '');
    if (!isSafeIntentMessageId(messageId)) {
      res.status(400).json({ error: 'invalid message id' });
      return;
    }
    const relPath = typeof req.query.path === 'string' ? req.query.path : '';
    const diff = await readChapterSceneDiff(SESSIONS_DIR, id, messageId, relPath);
    if (!diff) {
      res.status(404).json({ error: 'diff not found' });
      return;
    }
    res.json(diff);
  });

  /**
   * POST /api/sessions/:id/open-file - 在文件管理器中打开所在文件夹并定位本会话变更文件
   */
  router.post('/:id/open-file', async (req: Request, res: Response): Promise<void> => {
    const sessionId = String(req.params.id || SESSION_ID);
    if (rejectUnsafeSessionId(res, sessionId)) return;
    const relPath = typeof req.body?.path === 'string' ? req.body.path : '';
    const result = await openWorkspaceChangedFile({
      sessionsDir: SESSIONS_DIR,
      sessionId,
      relPath,
    });
    res.status(result.status).json({
      ok: result.ok,
      error: result.error,
    });
  });

  /**
   * GET /api/sessions/:id/tool-trace-diffs - toolCallId → diff 索引（不受 structured 压缩影响）
   */
  router.get('/:id/tool-trace-diffs', async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    const sessionId = String(req.params.id || SESSION_ID);
    if (rejectUnsafeSessionId(res, sessionId)) return;
    const index = await readToolTraceDiffIndex(SESSIONS_DIR, sessionId);
    res.json({ index });
  });

  /**
   * GET /api/sessions/:id/tool-diff - 按 toolCallId / 相对路径解析 diff（含工作区读文件回退）
   */
  router.get('/:id/tool-diff', async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    const sessionId = String(req.params.id || SESSION_ID);
    if (rejectUnsafeSessionId(res, sessionId)) return;
    const toolCallId = typeof req.query.toolCallId === 'string' ? req.query.toolCallId : '';
    const relPath = typeof req.query.path === 'string' ? req.query.path : '';
    const toolName = typeof req.query.toolName === 'string' ? req.query.toolName : 'write_file';
    const structuredRaw = await readStructuredMessagesFile(SESSIONS_DIR, sessionId);
    const structured = structuredRaw?.map((m) => ({
      role: m.role,
      toolCallId: m.toolCallId,
      content: typeof m.content === 'string' ? m.content : undefined,
    }));
    const roots = await collectWorkspaceRoots(SESSIONS_DIR, sessionId, getDefaultWorkDir());
    const workspaceOverride = typeof req.query.workspaceRoot === 'string'
      ? req.query.workspaceRoot.trim()
      : '';
    let safeOverride: string | undefined;
    if (workspaceOverride) {
      const resolvedOverride = path.resolve(workspaceOverride);
      const inKnownRoots = roots.some((r) => path.resolve(r) === resolvedOverride);
      if (inKnownRoots) {
        safeOverride = resolvedOverride;
      } else {
        try {
          const st = await fs.stat(resolvedOverride);
          if (st.isDirectory()) safeOverride = resolvedOverride;
        } catch {
          /* ignore invalid override */
        }
      }
    }
    const diffSource = await resolveToolDiffForSession({
      sessionsDir: SESSIONS_DIR,
      sessionId,
      defaultWorkDir: getDefaultWorkDir(),
      toolCallId: toolCallId || undefined,
      relPath: relPath || undefined,
      toolName,
      structured,
      workspaceRootOverride: safeOverride,
    });
    if (!diffSource) {
      res.json({ diffSource: null });
      return;
    }
    res.json({ diffSource });
  });

  /**
   * GET /api/sessions/:id/bg-tasks - 当前会话 running 后台 shell 任务（跨端同步）
   */
  router.get('/:id/bg-tasks', async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    const sessionId = String(req.params.id || SESSION_ID);
    if (rejectUnsafeSessionId(res, sessionId)) return;
    try {
      const workspace = await resolveEffectiveWorkspaceRoot(SESSIONS_DIR, sessionId, getDefaultWorkDir());
      const tasks = await syncSessionBgTasksFromManager(SESSIONS_DIR, sessionId, workspace.workspaceRoot);
      res.json({ ok: true, tasks });
    } catch {
      const tasks = await readSessionBgTasks(SESSIONS_DIR, sessionId);
      res.json({ ok: true, tasks });
    }
  });

  /**
   * GET /api/sessions/:id/task-queue - 返回待执行队列
   */
  router.get('/:id/task-queue', async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    const sessionId = String(req.params.id || SESSION_ID);
    if (rejectUnsafeSessionId(res, sessionId)) return;
    const items = await getTaskQueueManager(SESSIONS_DIR).list(sessionId);
    res.json({ ok: true, items });
  });

  /**
   * DELETE /api/sessions/:id/task-queue/:taskId - 删除排队任务
   */
  router.delete('/:id/task-queue/:taskId', async (req: Request, res: Response): Promise<void> => {
    const sessionId = String(req.params.id || SESSION_ID);
    if (rejectUnsafeSessionId(res, sessionId)) return;
    const taskId = String(req.params.taskId || '').trim();
    if (!taskId) {
      res.status(400).json({ ok: false, error: 'taskId required' });
      return;
    }
    const manager = getTaskQueueManager(SESSIONS_DIR);
    const removed = await manager.removeById(sessionId, taskId);
    if (!removed) {
      res.status(404).json({ ok: false, error: 'not found' });
      return;
    }
    const items = await manager.list(sessionId);
    res.json({ ok: true, items });
    try {
      const { notifyTaskQueueUpdated } = await import('../chat-ws.js');
      void notifyTaskQueueUpdated(sessionId);
    } catch {
      /* WS 未挂载时忽略广播 */
    }
  });

  /**
   * GET /api/sessions/:id/agents - 该会话的子 Agent 列表（卡片还原用；可按 messageId 过滤）
   */
  router.get('/:id/agents', async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    const sessionId = String(req.params.id || SESSION_ID);
    if (rejectUnsafeSessionId(res, sessionId)) return;
    const messageId = typeof req.query.messageId === 'string' ? req.query.messageId.trim() : '';
    const spawner = await liveAgentSpawner(sessionId);
    const liveViews = new Map((spawner?.listViews() ?? []).map((v) => [v.agentId, v]));
    const metas = await listAgentMetas(SESSIONS_DIR, sessionId);
    const views = metas
      .map((meta) => normalizeInterruptedAgentMeta(meta, (id) => spawner?.isLive(id) ?? false))
      .map((meta) => liveViews.get(meta.agentId) ?? toAgentView(meta));
    for (const [agentId, view] of liveViews) {
      if (!metas.some((m) => m.agentId === agentId)) views.push(view);
    }
    res.json({
      ok: true,
      agents: messageId ? views.filter((v) => v.messageId === messageId) : views,
    });
  });

  router.post('/:id/agents/:agentId/messages', async (req: Request, res: Response): Promise<void> => {
    const id = String(req.params.id);
    const target = String(req.params.agentId);
    if (rejectUnsafeSessionId(res,id)) return;
    const text=req.body?.text;
    const messageId=req.body?.messageId;
    if(!req.is('application/json') || req.get('X-Ice-Team')!=='1' || !isValidAgentId(target)
      || typeof text!=='string' || !text.trim() || text.length>1200 || typeof messageId!=='string' || !isValidAgentId(messageId)){
      res.status(400).json({error:'Invalid team message'});
      return;
    }
    const spawner=await liveAgentSpawner(id);
    const {workspaceRoot}=await resolveEffectiveWorkspaceRoot(SESSIONS_DIR,id);
    if(!spawner?.isLive(target)) {
      res.status(409).json({error:'Agent is no longer running'});
      return;
    }
    const result=await spawner.coordinate(workspaceRoot,'parent',{id:'ui-'+messageId,name:'agent_team',arguments:{action:'send',target,text}});
    if(!result.success)res.status(409).json({error:result.error});
    else res.json({queued:true});
  });

  /**
   * GET /api/sessions/:id/agents/:agentId - 单个子 Agent 详情（含 prompt、完整报告、改动与命令）
   */
  router.get('/:id/agents/:agentId', async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    const sessionId = String(req.params.id || SESSION_ID);
    if (rejectUnsafeSessionId(res, sessionId)) return;
    const agentId = String(req.params.agentId || '');
    if (!isValidAgentId(agentId)) {
      res.status(400).json({ ok: false, error: 'invalid agentId' });
      return;
    }
    const spawner = await liveAgentSpawner(sessionId);
    const meta = await loadAgentMeta(SESSIONS_DIR, sessionId, agentId);
    if (!meta) {
      res.status(404).json({ ok: false, error: 'not found' });
      return;
    }
    const normalized = normalizeInterruptedAgentMeta(meta, (id) => spawner?.isLive(id) ?? false);
    const live = spawner?.listViews().find((v) => v.agentId === agentId);
    res.json({ ok: true, agent: { ...normalized, ...(live ?? {}) } });
  });

  /**
   * GET /api/sessions/:id/agents/:agentId/messages - 子 Agent 结构化消息（子会话抽屉）
   */
  router.get('/:id/agents/:agentId/messages', async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    const sessionId = String(req.params.id || SESSION_ID);
    if (rejectUnsafeSessionId(res, sessionId)) return;
    const agentId = String(req.params.agentId || '');
    if (!isValidAgentId(agentId)) {
      res.status(400).json({ ok: false, error: 'invalid agentId' });
      return;
    }
    const spawner = await liveAgentSpawner(sessionId);
    const messages = await loadAgentMessages(SESSIONS_DIR, sessionId, agentId);
    res.json({ ok: true, live: spawner?.isLive(agentId) ?? false, messages: messages ?? [] });
  });

  /**
   * GET /api/sessions/:id/structured - harness 结构化消息（UI diff 历史还原）
   */
  router.get('/:id/structured', async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    const sessionId = String(req.params.id || SESSION_ID);
    if (rejectUnsafeSessionId(res, sessionId)) return;
    const messages = await readStructuredMessagesFile(SESSIONS_DIR, sessionId);
    res.json({ messages: messages ?? [] });
  });

  /**
   * GET /api/sessions/:id - 获取会话消息
   */
  router.get('/:id', async (req: Request, res: Response): Promise<void> => {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    const sessionId = String(req.params.id || SESSION_ID);
    if (rejectUnsafeSessionId(res, sessionId)) return;
    const file = path.join(SESSIONS_DIR, `${sessionId}.json`);
    try {
      const data = await fs.readFile(file, 'utf-8');
      res.json({ messages: JSON.parse(data) });
    } catch {
      res.json({ messages: [] });
    }
  });

  /**
   * PUT /api/sessions/:id - 保存会话消息（前端全量覆盖）
   */
  router.put('/:id', async (req: Request, res: Response): Promise<void> => {
    const sessionId = String(req.params.id || SESSION_ID);
    if (rejectUnsafeSessionId(res, sessionId)) return;
    const file = path.join(SESSIONS_DIR, `${sessionId}.json`);
    const { messages } = req.body as { messages: ChatMessage[] };
    if (!Array.isArray(messages)) {
      res.status(400).json({ success: false, error: 'messages 必须是数组' });
      return;
    }
    await ensureDir();
    await enqueueFileWrite(file, () => writeJsonArrayAtomic(file, messages, { replaceCorrupt: true }));
    res.json({ success: true });
  });

  return router;
}
