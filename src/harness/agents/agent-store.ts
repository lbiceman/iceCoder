/**
 * 子 Agent 记录：`{sessionsDir}/{parentSessionId}/agents/`
 *
 * - `{agentId}.meta.json`：类型、描述、prompt、归属消息、状态、统计、最终报告
 * - `agent-{agentId}.structured.json`：子 Harness 的完整结构化消息
 * - 子 Harness 自身的 checkpoint / 遥测文件（sessionId = `agent-{agentId}`）
 *
 * 该目录位于父会话目录内，删除会话时随现有清理一起删除。
 */

import { promises as fs } from 'node:fs';
import { writeFileAtomic } from '../../runtime/data-write.js';
import path from 'node:path';

import type { UnifiedMessage } from '../../llm/types.js';
import type {
  AgentCommandConflict,
  AgentCommandRecord,
  AgentFileChange,
  AgentLeaseReject,
  AgentView,
} from './agent-result.js';

export interface AgentMetaRecord extends AgentView {
  parentSessionId: string;
  childSessionId: string;
  prompt: string;
  report?: string;
  statusReason?: string;
  fileChangeDetails?: AgentFileChange[];
  commandRecords?: AgentCommandRecord[];
  leaseRejectRecords?: AgentLeaseReject[];
  commandConflicts?: AgentCommandConflict[];
  workspaceRoot?: string;
  ownerPid?: number;
  pendingOutput?: string;
  undelivered?: import('./team-board.js').TeamNote[];
  resumedFrom?: string;
  updatedAt: number;
}

/** Bound each field before encoding. A long report or path must not cut
 * off later conflicts or leave the successor with a partial JSON record. */
export function agentHandoff(prior: AgentMetaRecord, goal:string) {
  const excerpt = (text:string, max:number) => typeof text !== 'string' ? '' :
    text.length <= max ? text : text.slice(0, max/2) + ' … ' + text.slice(-max/2);
  const changed = Array.isArray(prior.filesChanged) ? prior.filesChanged : [];
  const unread = Array.isArray(prior.undelivered) ? prior.undelivered : [];
  const conflicts = Array.isArray(prior.worktreeConflicts) ? prior.worktreeConflicts : [];
  return JSON.stringify({
    agent:prior.agentId, status:prior.status,
    previousGoal:prior.prompt && prior.prompt !== goal ? excerpt(prior.prompt,1200) : undefined,
    report:excerpt(prior.report || prior.reportPreview || '',2000),
    retainedWorktree:prior.worktreeRoot,
    conflicts:conflicts.slice(0,8).map(p=>excerpt(p,180)),
    unread:unread.slice(0,4).map(m=>({from:excerpt(m?.from,64),text:excerpt(m?.text,360)})),
    files:changed.slice(0,16).map(f=>excerpt(f?.path,160)),
    omitted:{files:Math.max(0,changed.length-16),messages:Math.max(0,unread.length-4),conflicts:Math.max(0,conflicts.length-8)},
  });
}

export function agentsDirFor(sessionsDir: string, parentSessionId: string): string {
  return path.join(sessionsDir, parentSessionId, 'agents');
}

export function childSessionIdFor(agentId: string): string {
  return `agent-${agentId}`;
}

const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidAgentId(agentId: string): boolean {
  return AGENT_ID_RE.test(agentId);
}

function metaPath(sessionsDir: string, parentSessionId: string, agentId: string): string {
  return path.join(agentsDirFor(sessionsDir, parentSessionId), `${agentId}.meta.json`);
}

function messagesPath(sessionsDir: string, parentSessionId: string, agentId: string): string {
  return path.join(
    agentsDirFor(sessionsDir, parentSessionId),
    `${childSessionIdFor(agentId)}.structured.json`,
  );
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, JSON.stringify(value));
}

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf-8')) as T;
  } catch {
    return null;
  }
}

export async function saveAgentMeta(sessionsDir: string, meta: AgentMetaRecord): Promise<void> {
  if (!isValidAgentId(meta.agentId)) return;
  await writeJsonAtomic(metaPath(sessionsDir, meta.parentSessionId, meta.agentId), meta);
}

export async function saveAgentMessages(
  sessionsDir: string,
  parentSessionId: string,
  agentId: string,
  messages: UnifiedMessage[],
): Promise<void> {
  if (!isValidAgentId(agentId)) return;
  await writeJsonAtomic(messagesPath(sessionsDir, parentSessionId, agentId), messages);
}

export function agentMessagesPath(sessionsDir: string, parentSessionId: string, agentId: string): string {
  return messagesPath(sessionsDir, parentSessionId, agentId);
}

export async function loadAgentMeta(
  sessionsDir: string,
  parentSessionId: string,
  agentId: string,
): Promise<AgentMetaRecord | null> {
  if (!isValidAgentId(agentId)) return null;
  return readJson<AgentMetaRecord>(metaPath(sessionsDir, parentSessionId, agentId));
}

export async function loadAgentMessages(
  sessionsDir: string,
  parentSessionId: string,
  agentId: string,
): Promise<UnifiedMessage[] | null> {
  if (!isValidAgentId(agentId)) return null;
  const parsed = await readJson<unknown>(messagesPath(sessionsDir, parentSessionId, agentId));
  return Array.isArray(parsed) ? parsed as UnifiedMessage[] : null;
}

export async function listAgentMetas(
  sessionsDir: string,
  parentSessionId: string,
): Promise<AgentMetaRecord[]> {
  const dir = agentsDirFor(sessionsDir, parentSessionId);
  const names = await fs.readdir(dir).catch((): string[] => []);
  const out: AgentMetaRecord[] = [];
  const records = names.filter(name => name.endsWith('.meta.json'));
  for (let offset = 0; offset < records.length; offset += 16) {
    await Promise.all(records.slice(offset, offset + 16).map(async name => {
      const meta = await readJson<AgentMetaRecord>(path.join(dir, name));
      if (meta?.parentSessionId === parentSessionId && typeof meta.agentId === 'string' && isValidAgentId(meta.agentId)
          && name === `${meta.agentId}.meta.json`) out.push(meta);
    }));
  }
  return out.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
}

/** 删除一个子 Agent 的全部文件（meta、结构化消息、子 Harness 的 checkpoint / 遥测）。 */
async function deleteAgentFiles(dir: string, agentId: string): Promise<void> {
  const names = await fs.readdir(dir).catch((): string[] => []);
  const prefixes = [`${agentId}.`, `${childSessionIdFor(agentId)}.`];
  await Promise.all(names
    .filter(name => prefixes.some(p => name.startsWith(p)) || name === childSessionIdFor(agentId))
    .map(name => fs.rm(path.join(dir, name), { recursive: true, force: true }).catch(() => undefined)));
}

/** 删除 messageId 属于给定集合的子 Agent 记录；返回被删除的 agentId。 */
export async function deleteAgentRecordsForMessages(
  sessionsDir: string,
  parentSessionId: string,
  messageIds: readonly string[],
): Promise<string[]> {
  const targets = new Set(messageIds.filter(Boolean));
  if (targets.size === 0) return [];
  const dir = agentsDirFor(sessionsDir, parentSessionId);
  const metas = await listAgentMetas(sessionsDir, parentSessionId);
  const removed: string[] = [];
  for (const meta of metas) {
    if (!targets.has(meta.messageId)) continue;
    await deleteAgentFiles(dir, meta.agentId);
    removed.push(meta.agentId);
  }
  return removed;
}

export function toAgentView(meta: AgentMetaRecord): AgentView {
  return {
    agentId: meta.agentId,
    parentToolCallId: meta.parentToolCallId,
    messageId: meta.messageId,
    type: meta.type,
    description: meta.description,
    status: meta.status,
    ...(meta.startedAt !== undefined ? { startedAt: meta.startedAt } : {}),
    ...(meta.finishedAt !== undefined ? { finishedAt: meta.finishedAt } : {}),
    rounds: meta.rounds,
    toolCalls: meta.toolCalls,
    tokens: meta.tokens,
    filesChanged: meta.filesChanged ?? [],
    commands: meta.commands ?? [],
    leaseRejects: meta.leaseRejects ?? 0,
    ...(meta.currentActivity ? { currentActivity: meta.currentActivity } : {}),
    ...(meta.reportPreview ? { reportPreview: meta.reportPreview } : {}),
    ...(meta.unverified || meta.statusReason === 'completed_unverified' ? {unverified:true} : {}),
    ...(meta.error ? { error: meta.error } : {}),
    ...(meta.interrupted ? { interrupted: true } : {}),
    ...(meta.background ? { background: true } : {}),
    ...(meta.worktreeState ? { worktreeState: meta.worktreeState } : {}),
    ...(meta.worktreeRoot ? { worktreeRoot: meta.worktreeRoot } : {}),
    ...(meta.worktreeConflicts?.length ? { worktreeConflicts:meta.worktreeConflicts } : {}),
  };
}

export function agentOwnerExited(meta: AgentMetaRecord): boolean {
  const pid = meta.ownerPid;
  if (!pid || pid <= 0 || !Number.isSafeInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** 磁盘上仍为 queued/running、但当前进程并未在跑的记录：进程在子 Agent 运行中退出。 */
export function normalizeInterruptedAgentMeta(
  meta: AgentMetaRecord,
  isLive: (agentId: string) => boolean,
): AgentMetaRecord {
  if (
    (meta.status === 'running' || meta.status === 'queued')
    && (!meta.background || agentOwnerExited(meta))
    && !isLive(meta.agentId)
  ) {
    return { ...meta, status: 'cancelled', interrupted: true };
  }
  return meta;
}
