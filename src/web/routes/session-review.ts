import type { Router, Response } from 'express';
import { readStructuredMessagesFile } from '../session-structured-io.js';
import { resolveEffectiveWorkspaceRoot } from '../../harness/session-workspace-store.js';
import { lastRequestBudget } from '../../harness/request-budget-snapshot.js';
import { contextInsights } from '../context-insights.js';
import { inspectCode } from '../../tools/builtin/code-intelligence.js';
import { changeReview, compareReview, GitWorkspaceError, reviewDiff, reviewOverview, reviewStatus, reviewWorktrees } from '../../tools/builtin/git-review.js';
import { createDraft, readDelivery } from '../../tools/builtin/github-delivery.js';
import { isSessionRuntimeBusy } from '../session-runtime-busy.js';

interface ReviewDependencies {
  sessionsDir: string;
  rejectUnsafeSessionId: (res: Response, sessionId: string) => boolean;
  createSessionRecord: (title: string, root: string) => Promise<unknown>;
}

export function registerReviewRoutes(router: Router, deps: ReviewDependencies) {
  const { sessionsDir, rejectUnsafeSessionId, createSessionRecord } = deps;
  router.get('/:id/context-insights', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (rejectUnsafeSessionId(res, req.params.id)) return;
    const persisted = contextInsights(await readStructuredMessagesFile(sessionsDir, req.params.id) ?? []);
    res.json({ ...persisted, request: lastRequestBudget(req.params.id) });
  });

  router.route('/:id/review').get(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const id = String(req.params.id);
    if (rejectUnsafeSessionId(res, id)) return;
    const { workspaceRoot } = await resolveEffectiveWorkspaceRoot(sessionsDir, id);
    try {
      if (req.query.view === 'overview') {
        res.json(await reviewOverview(workspaceRoot));
        return;
      }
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
      // A plain folder is a valid home workspace, even without a Git overview.
      const code = err instanceof GitWorkspaceError ? err.code : undefined;
      if (req.query.view === 'overview' && (code === 'not_repository' || code === 'not_root')) {
        res.json({ available: false });
        return;
      }
      res.status(409).json({ error: (err as Error).message, code });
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
    const { workspaceRoot } = await resolveEffectiveWorkspaceRoot(sessionsDir, id);
    try {
      if (req.body.action === 'createDraft') {
        if (req.body.confirm !== true) throw new Error('请先确认创建草稿 PR。');
        res.json(await createDraft(workspaceRoot, req.body, undefined, id));
        return;
      }
      const result = await changeReview(workspaceRoot, req.body, id);
      if (result.directory && result.branch) {
        const session = await createSessionRecord(result.branch, result.directory);
        res.json({ ...result, session });
      } else res.json(result);
    } catch (err) {
      res.status(409).json({ error: (err as Error).message });
    }
  });
}
