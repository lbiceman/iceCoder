/**
 * 工作区目录浏览 API（供聊天 @ 文件引用）。
 *
 * GET /api/workspace/browse?sessionId=&dir=
 */

import { Router, type Request, type Response } from 'express';
import path from 'node:path';
import { listWorkspaceDirectory, searchWorkspaceFiles } from '../workspace-browse.js';
import { assertWorkspacePath, isLocalWorkbenchRequest, readWorkspaceImage, readWorkspaceText } from '../workspace-access.js';
import { inspectCode } from '../../tools/builtin/code-intelligence.js';
import { resolveEffectiveWorkspaceRoot } from '../../harness/session-workspace-store.js';
import { rejectUnsafeSessionId } from '../session-id-guard.js';
import '../../cli/paths.js';
import { getRuntimeDataDir, getDefaultWorkDir } from '../../cli/paths.js';

const DEFAULT_SESSION_ID = 'default';

function getSessionsDir(): string {
  return process.env.ICE_SESSIONS_DIR || path.join(getRuntimeDataDir(), 'sessions');
}

export function createWorkspaceBrowseRouter(): Router {
  const router = Router();

  router.post(['/text', '/definition', '/image'], async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!isLocalWorkbenchRequest(req) || !req.is('application/json') || req.get('X-Ice-Workspace') !== '1') {
      res.status(403).json({ error: '请在本机窗口查看文件。' });
      return;
    }
    const id = req.body?.sessionId;
    if (rejectUnsafeSessionId(res, id)) return;
    try {
      const { workspaceRoot } = await resolveEffectiveWorkspaceRoot(getSessionsDir(), id, getDefaultWorkDir());
      if (req.path === '/image') {
        const { buffer, mime } = await readWorkspaceImage(workspaceRoot, req.body.path);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.type(mime).send(buffer);
        return;
      }
      if (req.path === '/definition') {
        const { line, column, path: file } = req.body;
        assertWorkspacePath(file);
        if (![line,column].every(n => Number.isSafeInteger(n) && n >= 1 && n <= 524288)) throw Error('无效的代码位置。');
        const controller = new AbortController();
        res.once('close', () => controller.abort());
        const result = await inspectCode(workspaceRoot, { action:'definition', path:file, line, column, limit:1 }, controller.signal);
        const location = result.rows[0]?.match(/^(.+?):(\d+):(\d+)(?:\s|$)/);
        if (location) assertWorkspacePath(location[1]);
        res.json({ definition: location ? { path:location[1], line:Number(location[2]), column:Number(location[3]) } : null });
        return;
      }
      res.json(await readWorkspaceText(workspaceRoot, req.body.path));
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  });

  router.get('/browse', async (req: Request, res: Response): Promise<void> => {
    try {
      const sessionId = String(req.query.sessionId || DEFAULT_SESSION_ID);
      if (rejectUnsafeSessionId(res, sessionId)) return;

      const dirQuery = typeof req.query.dir === 'string' ? req.query.dir : undefined;
      const defaultWorkDir = getDefaultWorkDir();
      const { workspaceRoot } = await resolveEffectiveWorkspaceRoot(
        getSessionsDir(),
        sessionId,
        defaultWorkDir,
      );

      const result = await listWorkspaceDirectory(workspaceRoot, dirQuery);
      res.json({ success: true, ...result });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      const status = message.includes('outside workspace') ? 403 : 400;
      res.status(status).json({ success: false, error: message });
    }
  });

  router.get('/search', async (req: Request, res: Response): Promise<void> => {
    try {
      const sessionId = String(req.query.sessionId || DEFAULT_SESSION_ID);
      if (rejectUnsafeSessionId(res, sessionId)) return;

      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      if (!q) {
        res.json({ success: true, entries: [], total: 0 });
        return;
      }

      const defaultWorkDir = getDefaultWorkDir();
      const { workspaceRoot } = await resolveEffectiveWorkspaceRoot(
        getSessionsDir(),
        sessionId,
        defaultWorkDir,
      );

      const entries = await searchWorkspaceFiles(workspaceRoot, q);
      res.json({
        success: true,
        entries: entries.entries,
        total: entries.entries.length,
        truncated: entries.truncated,
        scanned: entries.scanned,
        workspaceRoot,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      res.status(400).json({ success: false, error: message });
    }
  });

  return router;
}
