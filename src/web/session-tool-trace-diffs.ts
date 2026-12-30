/**
 * 会话级 toolCallId → diff 索引（不受 structured 压缩影响）。
 * 供 UI 历史区 F5 后还原 write_file / edit 等 diff。
 */

import { promises as fs } from 'node:fs';
import path from 'path';
import { extractDiffSource } from './tool-display-extract.js';
import { resolveEffectiveWorkspaceRoot } from '../harness/session-workspace-store.js';

import { capToolTraceDiffSource, readToolTraceDiffIndex } from '../session/tool-trace-store.js';
export * from '../session/tool-trace-store.js';

function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\/+/, '');
}

function isPathInsideRoot(root: string, target: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  if (resolvedTarget === resolvedRoot) return true;
  const rel = path.relative(resolvedRoot, resolvedTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function resolvePathUnderWorkspace(workspaceRoot: string, relPath: string): string | null {
  const root = path.resolve(workspaceRoot);
  const target = path.resolve(root, relPath.replace(/\//g, path.sep));
  if (!isPathInsideRoot(root, target)) return null;
  return target;
}

function isAbsoluteWorkspacePath(p: string): boolean {
  const t = p.trim();
  return /^[A-Za-z]:[\\/]/.test(t) || t.startsWith('/') || t.startsWith('\\');
}

/** 收集可能的工作区根目录（workspace.json → 会话 fs_operation → defaultWorkDir） */
export async function collectWorkspaceRoots(
  sessionsDir: string,
  sessionId: string,
  defaultWorkDir: string,
): Promise<string[]> {
  const roots: string[] = [];
  const seen = new Set<string>();
  const add = (r: string | undefined) => {
    if (!r?.trim()) return;
    const resolved = path.resolve(r.trim());
    if (seen.has(resolved)) return;
    seen.add(resolved);
    roots.push(resolved);
  };

  const ws = await resolveEffectiveWorkspaceRoot(sessionsDir, sessionId, defaultWorkDir);
  add(ws.workspaceRoot);
  add(ws.lockedRoot);

  try {
    const raw = await fs.readFile(path.join(sessionsDir, `${sessionId}.json`), 'utf-8');
    const msgs = JSON.parse(raw) as Array<{ role?: string; toolName?: string; detail?: string }>;
    for (const m of msgs) {
      if (m.role !== 'tool_trace' || !m.detail?.trim()) continue;
      const detail = m.detail.trim();
      if (m.toolName === 'fs_operation' && isAbsoluteWorkspacePath(detail)) {
        add(detail);
        break;
      }
    }
  } catch {
    /* session file may not exist */
  }

  add(defaultWorkDir);
  return roots;
}

async function tryReadWriteFileDiffFromRoots(
  roots: string[],
  rel: string,
): Promise<string | null> {
  for (const root of roots) {
    const abs = resolvePathUnderWorkspace(root, rel);
    if (!abs) continue;
    try {
      const content = await fs.readFile(abs, 'utf-8');
      return capToolTraceDiffSource(buildAddedFileUnifiedDiff(rel, content));
    } catch {
      /* try next root */
    }
  }
  return null;
}

/** 从 write_file 的 detail（相对路径）合成「全新文件」unified diff */
export function buildAddedFileUnifiedDiff(relPath: string, content: string): string {
  const norm = normalizeRelPath(relPath);
  const lines = content.split(/\r?\n/);
  const header = `--- /dev/null\n+++ ${norm}\n@@ -0,0 +1,${lines.length} @@\n`;
  return header + lines.map((line) => `+${line}`).join('\n');
}

function pathFromWriteDetail(detail: string | undefined): string {
  return normalizeRelPath((detail || '').trim());
}

function pathFromToolOutput(content: string | undefined): string {
  if (!content) return '';
  const m = /^File written:\s*(.+?)(?:\r?\n|\n|$)/m.exec(content);
  return m ? normalizeRelPath(m[1].trim()) : '';
}

/**
 * 按 toolCallId / 相对路径解析 diff：索引 → structured tool 行 → 工作区读文件。
 */
export async function resolveToolDiffForSession(opts: {
  sessionsDir: string;
  sessionId: string;
  defaultWorkDir: string;
  toolCallId?: string;
  relPath?: string;
  toolName?: string;
  structured?: { role: string; toolCallId?: string; content?: string }[];
  workspaceRootOverride?: string;
}): Promise<string | null> {
  const { sessionsDir, sessionId, defaultWorkDir, toolCallId, relPath, toolName } = opts;
  const structured = opts.structured;

  if (toolCallId) {
    const index = await readToolTraceDiffIndex(sessionsDir, sessionId);
    if (index[toolCallId]) return index[toolCallId];
  }

  if (structured && toolCallId) {
    for (const msg of structured) {
      if (msg.role !== 'tool' || msg.toolCallId !== toolCallId) continue;
      const ds = extractDiffSource(toolName || 'write_file', msg.content, undefined);
      if (ds) return capToolTraceDiffSource(ds);
    }
  }

  const rel = pathFromWriteDetail(relPath);
  if (!rel || (toolName && toolName !== 'write_file')) return null;

  const roots = await collectWorkspaceRoots(sessionsDir, sessionId, defaultWorkDir);
  if (opts.workspaceRootOverride?.trim()) {
    const override = path.resolve(opts.workspaceRootOverride.trim());
    if (!roots.includes(override)) roots.unshift(override);
    else {
      roots.splice(roots.indexOf(override), 1);
      roots.unshift(override);
    }
  }
  return tryReadWriteFileDiffFromRoots(roots, rel);
}

export function pathsMatchForToolAlign(traceDetail: string, outputContent: string | undefined): boolean {
  const tr = pathFromWriteDetail(traceDetail);
  const op = pathFromToolOutput(outputContent);
  if (!tr || !op) return true;
  return tr === op;
}
