import type { Router, Response } from 'express';
import { readStructuredMessagesFile } from '../session-structured-io.js';
import { resolveEffectiveWorkspaceRoot } from '../../harness/session-workspace-store.js';
import { lastRequestBudget } from '../../harness/request-budget-snapshot.js';
import { contextInsights } from '../context-insights.js';
import { inspectCode } from '../../tools/builtin/code-intelligence.js';
import { changeReview, compareReview, GitWorkspaceError, reviewDiff, reviewOverview, reviewStatus, reviewWorktrees } from '../../tools/builtin/git-review.js';
import { createDraft, readDelivery } from '../../tools/builtin/github-delivery.js';
import { isSessionRuntimeBusy } from '../session-runtime-busy.js';
import { compareCommits, gitHistory } from '../../tools/builtin/git-history.js';
import { changeRepository, isRepositoryAction, repositoryInfo } from '../../tools/builtin/git-operations.js';
import { gitErrorMessage, type GitLocale } from '../../tools/builtin/git-review-errors.js';
import { WorkspaceBusyError } from '../../core/workspace-coordinator.js';

function reviewLocale(header?: string): GitLocale {
  return /^en(?:[-,;]|$)/i.test(header || '') ? 'en' : 'zh';
}

function reviewFailure(err: unknown, locale: GitLocale) {
  if (err instanceof WorkspaceBusyError && locale === 'en') err = new GitWorkspaceError('workspace_busy');
  return { error: gitErrorMessage(err, locale), code: err instanceof GitWorkspaceError ? err.code : undefined };
}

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
    const locale = reviewLocale(req.get('Accept-Language'));
    res.setHeader('Cache-Control', 'no-store');
    const id = String(req.params.id);
    if (rejectUnsafeSessionId(res, id)) return;
    const { workspaceRoot } = await resolveEffectiveWorkspaceRoot(sessionsDir, id);
    try {
      if (req.query.view === 'overview') {
        res.json(await reviewOverview(workspaceRoot));
        return;
      }
      if (req.query.view === 'history') {
        res.json(await gitHistory(workspaceRoot, typeof req.query.start === 'string' ? req.query.start : undefined,
          Number(req.query.offset ?? 0), typeof req.query.path === 'string' ? req.query.path : undefined));
        return;
      }
      if (req.query.view === 'repository') {
        res.json(await repositoryInfo(workspaceRoot));
        return;
      }
      if (req.query.view === 'range') {
        res.json(await compareCommits(workspaceRoot, String(req.query.from || ''), String(req.query.to || ''),
          typeof req.query.path === 'string' ? req.query.path : undefined,
          typeof req.query.revision === 'string' ? req.query.revision : undefined));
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
        res.json(await reviewWorktrees(workspaceRoot, locale));
        return;
      }
      if (req.query.view === 'diagnostics' && typeof req.query.path === 'string') {
        const status = await reviewStatus(workspaceRoot);
        const file = status.files.find(f => f.path === req.query.path && f.status !== 'D');
        if (!file) throw new GitWorkspaceError('refresh_files');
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
      res.status(409).json(reviewFailure(err, locale));
    }
  }).post(async (req, res) => {
    const locale = reviewLocale(req.get('Accept-Language'));
    const id = String(req.params.id);
    if (rejectUnsafeSessionId(res, id)) return;
    if (!req.is('application/json') || req.get('X-Ice-Review') !== '1' || !req.body?.version) {
      res.status(400).json(reviewFailure(new GitWorkspaceError('invalid_request'), locale));
      return;
    }
    if (isSessionRuntimeBusy(id)) {
      res.status(409).json(reviewFailure(new GitWorkspaceError('session_busy'), locale));
      return;
    }
    const { workspaceRoot } = await resolveEffectiveWorkspaceRoot(sessionsDir, id);
    try {
      if (req.body.action === 'createDraft') {
        if (req.body.confirm !== true) throw new GitWorkspaceError('confirm_draft');
        res.json(await createDraft(workspaceRoot, req.body, undefined, id));
        return;
      }
      if (isRepositoryAction(req.body.action)) {
        res.json(await changeRepository(workspaceRoot, req.body, id));
        return;
      }
      const result = await changeReview(workspaceRoot, req.body, id);
      if (result.directory && result.branch) {
        const session = await createSessionRecord(result.branch, result.directory);
        res.json({ ...result, session });
      } else res.json(result);
    } catch (err) {
      res.status(409).json(reviewFailure(err, locale));
    }
  });
}
