import { describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '../../src/llm/types.js';
import { RepoContext } from '../../src/harness/repo-context.js';
import {
  isFreshQueryMessage,
  syncHydratedTaskState,
} from '../../src/harness/resume-task-state.js';
import { TaskState } from '../../src/harness/task-state.js';
import {
  isPoisonedGoal,
  resolveCheckpointUserGoal,
  resolveSessionGoalAnchor,
} from '../../src/harness/session-goal-anchor.js';
import type { HarnessRunState } from '../../src/harness/harness-run-state.js';

describe('session-goal-anchor', () => {
  it('treats short continuation text as poisoned', () => {
    expect(isPoisonedGoal('江西v')).toBe(true);
    expect(isPoisonedGoal('继续')).toBe(true);
  });

  it('treats background task status blocks as poisoned goals', () => {
    expect(isPoisonedGoal('[Background Task Status]\n- bg_abc: running\n[/Background Task Status]')).toBe(true);
  });

  it('treats harness diagnostics as poisoned goals', () => {
    expect(isPoisonedGoal('[Runtime Self-Review] 同一工具调用连续失败 2 次，建议切换策略')).toBe(true);
    expect(isPoisonedGoal('[Failure Evidence — 4 consecutive all-failed rounds]\nAnalyze the evidence')).toBe(true);
    expect(isPoisonedGoal('[Verification digest]\nCommand: git status')).toBe(true);
  });

  it('resolveSessionGoalAnchor prefers substantial persisted goal', () => {
    const anchor = resolveSessionGoalAnchor(
      '继续',
      [{ role: 'user', content: 'implement-spellbrigade-survivor: build a Phaser game with npm run build verification and e2e tests covering all scenes' }],
      'implement-spellbrigade-survivor: build a Phaser game with npm run build verification and e2e tests covering all scenes',
    );
    expect(anchor).toMatch(/implement-spellbrigade-survivor/);
  });

  it('treats placeholder checkpoint goals as poisoned', () => {
    expect(isPoisonedGoal('(checkpoint goal unavailable)')).toBe(true);
    expect(isPoisonedGoal('(task goal unavailable)')).toBe(true);
  });

  it('resolveSessionGoalAnchor does not accept placeholder persisted goals', () => {
    const substantial = 'implement-spellbrigade-survivor-second: npm ci, npm run build, npm run test:e2e must exit 0';
    const anchor = resolveSessionGoalAnchor(
      '继续',
      [{ role: 'user', content: substantial }],
      '(checkpoint goal unavailable)',
    );
    expect(anchor).toBe(substantial);
  });

  it('resolveSessionGoalAnchor scans history when persisted goal is poisoned', () => {
    const substantial = 'implement-spellbrigade-survivor-second: complete all scenes, npm ci, npm run build, npm run test:e2e must exit 0';
    const anchor = resolveSessionGoalAnchor(
      '江西v',
      [{ role: 'user', content: substantial }],
      '江西v',
    );
    expect(anchor).toBe(substantial);
  });

  it('resolveCheckpointUserGoal uses sessionGoalAnchor over fallback', () => {
    const taskState = new TaskState('江西v');
    const state = {
      sessionGoalAnchor: 'implement benchmark goal with npm run build verification',
      taskState,
    } as HarnessRunState;
    expect(resolveCheckpointUserGoal(state, '江西v')).toMatch(/implement benchmark goal/);
  });

  it('syncHydratedTaskState rebinds when sessionGoalAnchor is poisoned but history is substantial', () => {
    const substantial = 'implement-spellbrigade-survivor-second: npm ci, npm run build, npm run test:e2e must exit 0';
    const taskState = new TaskState('江西v');
    const repoContext = new RepoContext();
    const messages: UnifiedMessage[] = [
      { role: 'user', content: substantial },
      { role: 'user', content: '继续' },
    ];
    const anchor = syncHydratedTaskState(
      '继续',
      messages,
      taskState,
      repoContext,
      '江西v',
    );
    expect(anchor).toBe(substantial);
    expect(taskState.snapshot().goal).toBe(substantial);
    expect(isPoisonedGoal(taskState.snapshot().goal)).toBe(false);
  });
});

describe('isFreshQueryMessage / sticky-state isolation on topic switch', () => {
  const editGoal =
    'implement-spellbrigade-survivor: build a Phaser game with npm run build verification and e2e tests';

  it('flags an unrelated casual query as fresh', () => {
    expect(isFreshQueryMessage('使用 git diff 分析刚才的变动', editGoal)).toBe(true);
    expect(isFreshQueryMessage('为什么我今天这么困', editGoal)).toBe(true);
  });

  it('does not flag resume continuation as fresh', () => {
    expect(isFreshQueryMessage('继续', editGoal)).toBe(false);
    expect(isFreshQueryMessage('continue', editGoal)).toBe(false);
  });

  it('does not flag follow-up edit requests as fresh', () => {
    expect(isFreshQueryMessage('再实现一下 Boss 关卡', editGoal)).toBe(false);
  });

  it('syncHydratedTaskState drops stale filesChanged on topic switch', () => {
    const taskState = new TaskState(editGoal);
    const repoContext = new RepoContext();
    // 模拟上一轮 hydrate 后的 sticky 状态
    taskState.applySnapshot({
      ...taskState.snapshot(),
      filesChanged: ['src/foo.ts', 'src/bar.ts'],
    });

    const newMsg = '使用 git diff 分析刚才的变动';
    taskState.recordCommandWorkspaceMutation(['packages/lib/package.json']);
    repoContext.applySnapshot({...repoContext.snapshot(), filesChanged:['src/old.ts'], recentDiagnostics:['old failure']});
    expect(syncHydratedTaskState(newMsg, [], taskState, repoContext, editGoal)).toBe(newMsg);

    const snap = taskState.snapshot();
    expect(snap.goal).toBe(newMsg);
    expect(snap.intent === 'question' || snap.intent === 'inspect').toBe(true);
    expect(snap.filesChanged).toEqual([]);
    expect(snap.workspaceMutationVersion).toBe(0);
    expect(snap.fileDeliverableWriteVersions).toBeUndefined();
    expect(repoContext.hasContent()).toBe(false);
    syncHydratedTaskState('继续', [], taskState, repoContext, newMsg);
    expect(taskState.verificationTargets()).toEqual([]);
  });

  it('syncHydratedTaskState 不因 read-before-edit 软错误强制 verification failed', () => {
    const taskState = new TaskState(editGoal);
    const repoContext = new RepoContext();
    repoContext.applySnapshot({
      filesRead: [],
      filesChanged: ['data/session-notes.md'],
      commandsRun: [],
      testCommands: [],
      recentDiagnostics: [
        'edit_file: read-before-edit: read_file "data/session-notes.md" in this session before editing.',
      ],
    });
    taskState.applySnapshot({
      ...taskState.snapshot(),
      filesChanged: ['data/session-notes.md'],
    });

    const turn3 = '记住，Git commit message 一律用中文，subject 不超过 50 字。';
    syncHydratedTaskState(turn3, [], taskState, repoContext, editGoal);

    expect(taskState.snapshot().goal).toBe(turn3);
  });

  it('syncHydratedTaskState keeps sticky state when resume continuation', () => {
    const taskState = new TaskState(editGoal);
    const repoContext = new RepoContext();
    taskState.applySnapshot({
      ...taskState.snapshot(),
      filesChanged: ['src/foo.ts'],
    });

    syncHydratedTaskState('继续', [], taskState, repoContext, editGoal);

    expect(taskState.snapshot().filesChanged).toContain('src/foo.ts');
  });
});
