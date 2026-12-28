import { realpathSync, statSync } from 'node:fs';
import { readClaims, tryClaim } from './process-claims.js';
import path from 'node:path';

export interface WriteLeaseHolder {
  agentId: string;
  description: string;
  lastWriteAt: number;
  sessionId?: string;
}

interface RecordView extends WriteLeaseHolder {
  absPath: string;
  fileIdentity?: string;
  kind: 'file' | 'command' | 'exclusive';
}
interface Lease extends RecordView {
  owner: symbol;
  release: () => void;
}
export type WriteLeaseAcquireResult =
  | { ok: true; refreshed: boolean }
  | { ok: false; holder: WriteLeaseHolder };

// Scope by the physical checkout, never by Git common-dir (worktrees are independent).
// Resolve the nearest existing ancestor so a new file under a symlink is protected too.
function canonical(root: string, file = '.') {
  const target = path.resolve(root, file);
  let parent = target;
  let absolute = target;
  while (true) {
    try {
      absolute = path.resolve(realpathSync.native(parent), path.relative(parent, target));
      break;
    } catch {
      if (parent === path.dirname(parent)) break;
      parent = path.dirname(parent);
    }
  }
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

function contains(parent: string, child: string) {
  const rel = path.relative(parent, child);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}
function fileIdentity(file: string) {
  try {
    const stat = statSync(file, {bigint:true});
    if (stat.isFile() && stat.ino !== 0n) return String(stat.dev) + ':' + stat.ino;
  } catch (err) {
    if (!['ENOENT','ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
  }
}
function overlaps(a: Pick<RecordView,'absPath'|'fileIdentity'>, b: RecordView) {
  // A directory rename or deletion also touches all files below it.
  return (a.fileIdentity !== undefined && a.fileIdentity === b.fileIdentity)
    || contains(a.absPath, b.absPath) || contains(b.absPath, a.absPath);
}
function info({agentId, description, sessionId, lastWriteAt}: WriteLeaseHolder): WriteLeaseHolder {
  return { agentId, description, lastWriteAt, ...(sessionId ? {sessionId} : {}) };
}
const files = new Map<string, Lease>();
const exclusive = new Map<string, Lease>();
const commands = new Set<Lease>();
const group = 'workspace-v1';

function claim(view: RecordView) {
  return tryClaim(group, {...view, description:view.description.slice(0,180)}, other => {
    if (view.kind === 'file' && other.kind === 'file') return overlaps(view,other);
    if (view.kind !== 'exclusive' && other.kind !== 'exclusive') return false;
    const [root, target] = view.kind === 'exclusive' ? [view, other] : [other, view];
    return overlaps(root,target);
  });
}

export class WorkspaceBusyError extends Error {}

/** Synchronous check and claim. Hold through rollback on failure. */
export function beginWorkspaceOperation(root: string, description: string, sessionId?: string) {
  const key = canonical(root);
  const conflict = [...exclusive.values()].find(e => contains(e.absPath, key) || contains(key, e.absPath))
    ?? [...files.values()].find(e => overlaps({absPath:key},e))
    ?? [...commands].find(e => contains(key, e.absPath) || contains(e.absPath, key));
  const view: RecordView = {kind:'exclusive',absPath:key,description,sessionId,agentId:'workspace',lastWriteAt:Date.now()};
  const result = conflict ? {ok:false as const,conflict} : claim(view);
  if (!result.ok) {
    const owner = result.conflict.sessionId ? '会话 ' + result.conflict.sessionId + ' · ' : '';
    throw new WorkspaceBusyError(owner + result.conflict.description + ' 正在修改工作区。请等待任务结束或使用独立工作树。');
  }
  const token = Symbol();
  exclusive.set(key, {...view,owner:token,release:result.release});
  return () => {
    if (exclusive.get(key)?.owner !== token) return;
    result.release();
    exclusive.delete(key);
  };
}

/** Each run/session has a private release capability, including when two sessions reuse an agent ID. */
export class WriteLeaseRegistry {
  private readonly owner = Symbol();
  constructor(private readonly sessionId?: string) {}

  /** A shell command has no reliable write set. Don't race a restore or index change. */
  trackCommand(root: string, agentId: string): string | undefined {
    const absPath = canonical(root);
    const busy = [...exclusive.values()].find(e => contains(e.absPath, absPath) || contains(absPath, e.absPath));
    if (busy) return busy.description + ' 正在修改工作区，请稍后重试。';
    for (const entry of commands) {
      if (entry.owner === this.owner && entry.agentId === agentId && entry.absPath === absPath) return;
    }
    const view: RecordView = {kind:'command',absPath,agentId,sessionId:this.sessionId,lastWriteAt:Date.now(),description:'命令'};
    const result = claim(view);
    if (!result.ok) return result.conflict.description + ' 正在修改工作区，请稍后重试。';
    commands.add({...view,owner:this.owner,release:result.release});
  }

  acquire(root: string, file: string, agent: Pick<WriteLeaseHolder,'agentId'|'description'>,
    now = Date.now()): WriteLeaseAcquireResult {
    const key = canonical(root, file);
    const target = {absPath:key, fileIdentity:fileIdentity(key)};
    const existing = [...exclusive.values()].find(e => overlaps(target,e))
      ?? [...files.values()].find(e => (e.owner !== this.owner || e.agentId !== agent.agentId) && overlaps(target,e))
      ?? files.get(key);
    if (existing && (existing.owner !== this.owner || existing.agentId !== agent.agentId)) {
      return {ok:false, holder:info(existing)};
    }
    if (existing) {
      existing.lastWriteAt = now;
      existing.description = agent.description;
      return {ok:true, refreshed:true};
    }
    const view: RecordView = { kind:'file',agentId:agent.agentId,description:agent.description,
      sessionId:this.sessionId,...target,lastWriteAt:now };
    const result = claim(view);
    if (!result.ok) return {ok:false,holder:info(result.conflict)};
    files.set(key, {...view,owner:this.owner,release:result.release});
    return {ok:true, refreshed:false};
  }

  release(root: string, file: string, agentId: string) {
    const key = canonical(root,file);
    const held = files.get(key);
    if (held?.owner === this.owner && held.agentId === agentId) {
      held.release();
      files.delete(key);
    }
  }

  holderOf(root: string, file: string) {
    const key = canonical(root,file);
    const target = {absPath:key,fileIdentity:fileIdentity(key)};
    const lease = files.get(key) ?? [...files.values(), ...exclusive.values()].find(e => overlaps(target,e))
      ?? readClaims<RecordView>(group).find(e => e.kind !== 'command' && overlaps(target,e));
    return lease && info(lease);
  }

  leasesHeldByOthers(agentId: string, root?: string) {
    const base = root && canonical(root);
    const external = base ? readClaims<RecordView>(group).filter(e => e.kind === 'file' && contains(base,e.absPath)) : [];
    return [...files.values()].filter(e =>
      (base ? contains(base,e.absPath) : e.owner === this.owner) &&
      (e.owner !== this.owner || e.agentId !== agentId)
    ).map(e => ({ absPath: e.absPath, holder: info(e) }))
      .concat(external.map(e => ({absPath:e.absPath,holder:info(e)})));
  }

  releaseAgent(agentId: string) {
    for (const e of commands) if (e.owner === this.owner && e.agentId === agentId) {
      e.release();
      commands.delete(e);
    }
    for (const [key,e] of files) if (e.owner === this.owner && e.agentId === agentId) {
      e.release();
      files.delete(key);
    }
  }

  size() { return [...files.values()].filter(e => e.owner === this.owner).length; }
}
