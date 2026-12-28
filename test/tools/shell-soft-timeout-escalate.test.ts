import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

import { createShellTool } from '../../src/tools/builtin/shell-tool.js';
import { BackgroundTaskManager, disposeBackgroundTaskManagerForSession } from '../../src/tools/background-task-manager.js';
import { killShellProcessTree } from '../../src/tools/shell-process-kill.js';

const isWindows = process.platform === 'win32';

/** 跨平台 sleep（秒）命令 — 在 cmd.exe / sh 里都能跑。 */
function sleepCmd(seconds: number): string {
  if (isWindows) {
    // ping with localhost timeouts; -n N waits N-1 seconds approx
    return `ping -n ${seconds + 1} 127.0.0.1 > nul`;
  }
  return `sleep ${seconds}`;
}

describe('BackgroundTaskManager.adopt() — unit', () => {
  let workDir: string;
  let mgr: BackgroundTaskManager;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'ice-adopt-'));
    mgr = new BackgroundTaskManager(workDir);
  });

  afterEach(() => {
    mgr.dispose();
  });

  it('adopts a running child and returns taskId', async () => {
    const shell = isWindows ? 'cmd.exe' : '/bin/sh';
    const args = isWindows ? ['/c', sleepCmd(2)] : ['-c', sleepCmd(2)];
    const child = spawn(shell, args, { cwd: workDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

    const result = mgr.adopt(child, {
      command: 'sleep 2',
      label: 'sleep test',
      prefixOutput: 'prior line 1\nprior line 2',
      hardTimeoutMs: 60_000,
      reason: 'soft_timeout',
    });

    expect(result.taskId).toMatch(/^bg_/);
    expect(result.error).toBeUndefined();

    const status = mgr.getStatus(result.taskId);
    expect(status?.status).toBe('running');
    expect(status?.label).toBe('sleep test');

    // prefix output present in buffer
    const out = mgr.getOutput(result.taskId, 100);
    expect(out).toMatch(/prior line/);

    // wait for natural completion
    await new Promise((r) => setTimeout(r, 4_000));

    const finalStatus = mgr.getStatus(result.taskId);
    expect(['completed', 'failed']).toContain(finalStatus?.status);
  }, 15_000);

  it('refuses adopt when MAX_CONCURRENT reached', () => {
    // Fill up with 8 running adopts of `sleep 30`
    for (let i = 0; i < 8; i++) {
      const shell = isWindows ? 'cmd.exe' : '/bin/sh';
      const args = isWindows ? ['/c', sleepCmd(30)] : ['-c', sleepCmd(30)];
      const c = spawn(shell, args, { cwd: workDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const r = mgr.adopt(c, { command: 'sleep 30', hardTimeoutMs: 60_000 });
      expect(r.error).toBeUndefined();
    }

    // 9th must fail
    const shell = isWindows ? 'cmd.exe' : '/bin/sh';
    const args = isWindows ? ['/c', sleepCmd(30)] : ['-c', sleepCmd(30)];
    const extra = spawn(shell, args, { cwd: workDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const r = mgr.adopt(extra, { command: 'sleep 30', hardTimeoutMs: 60_000 });
    expect(r.taskId).toBe('');
    expect(r.error).toMatch(/上限/);

    // The rejected child is not manager-owned; clean it separately.
    killShellProcessTree(extra.pid ?? null, extra);

    // dispose owns adopted children and must stay fast/idempotent even at capacity.
    const disposeStartedAt = Date.now();
    mgr.dispose();
    mgr.dispose();
    expect(Date.now() - disposeStartedAt).toBeLessThan(isWindows ? 4_000 : 1_000);
  }, 20_000);

  it('hard timeout in adopt kills the child eventually', async () => {
    const shell = isWindows ? 'cmd.exe' : '/bin/sh';
    const args = isWindows ? ['/c', sleepCmd(10)] : ['-c', sleepCmd(10)];
    const child = spawn(shell, args, { cwd: workDir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

    const result = mgr.adopt(child, {
      command: 'sleep 10',
      hardTimeoutMs: 1_000,  // 1s
      reason: 'soft_timeout',
    });
    expect(result.taskId).toBeTruthy();

    // wait > hard timeout + kill grace
    await new Promise((r) => setTimeout(r, 4_500));

    const status = mgr.getStatus(result.taskId);
    expect(status?.status === 'timeout' || status?.status === 'failed').toBe(true);
  }, 10_000);
});

describe('shell-tool — auto waits in foreground by default', () => {
  let workDir: string;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'ice-escalate-'));
    delete process.env.ICE_SHELL_SOFT_ESCALATE;
  });

  afterEach(() => {
    disposeBackgroundTaskManagerForSession('default');
    disposeBackgroundTaskManagerForSession('yield-cap');
    disposeBackgroundTaskManagerForSession('check-floor');
  });

  it('waits for a 12s auto command instead of escalating at 8s', async () => {
    const tool = createShellTool(workDir);

    const start = Date.now();
    const result = await tool.handler({ command: sleepCmd(12), timeout: 20_000 });
    const elapsed = Date.now() - start;

    expect(result.success).toBe(true);
    expect(elapsed).toBeGreaterThan(11_000);
    expect(elapsed).toBeLessThan(18_000);
    expect(result.output).not.toMatch(/"mode":\s*"escalated"/);
  }, 25_000);

  it('does NOT escalate a short command (< 8s)', async () => {
    const tool = createShellTool(workDir);

    const start = Date.now();
    const result = await tool.handler({ command: sleepCmd(2) });
    const elapsed = Date.now() - start;

    expect(result.success).toBe(true);
    expect(elapsed).toBeLessThan(7_000);
    expect(result.output).not.toMatch(/"mode":\s*"escalated"/);
  }, 15_000);

  it('does NOT escalate when background:false is explicit (forces sync wait)', async () => {
    const tool = createShellTool(workDir);

    const start = Date.now();
    const result = await tool.handler({
      command: sleepCmd(3),
      background: false,
      timeout: 10_000,
    });
    const elapsed = Date.now() - start;

    expect(result.success).toBe(true);
    expect(elapsed).toBeGreaterThan(2_500);
    expect(result.output).not.toMatch(/"mode":\s*"escalated"/);
  }, 15_000);

  it('action:"check" blocks until the background process exits', async () => {
    const tool = createShellTool(workDir);

    const startResult = await tool.handler({ command: sleepCmd(3), background: true });
    const startParsed = JSON.parse(startResult.output);
    expect(startParsed.taskId).toMatch(/^bg_/);

    const started = Date.now();
    const checkResult = await tool.handler({ action: 'check', task_id: startParsed.taskId });
    const elapsed = Date.now() - started;

    expect(elapsed).toBeGreaterThan(1_500);
    expect(elapsed).toBeLessThan(8_000);
    expect(checkResult.output).toMatch(/completed|failed/);
    expect(checkResult.output).not.toMatch(/Still running after this/);
  }, 20_000);

  it('a short check timeout is raised to 5s and does not kill the process', async () => {
    const tool = createShellTool(workDir, 'check-floor');

    const startResult = await tool.handler({ command: sleepCmd(20), background: true });
    const startParsed = JSON.parse(startResult.output);

    const started = Date.now();
    const checkResult = await tool.handler({
      action: 'check',
      task_id: startParsed.taskId,
      timeout: 1_000,
    });
    const elapsed = Date.now() - started;

    expect(elapsed).toBeGreaterThan(4_500);
    expect(elapsed).toBeLessThan(8_000);
    const parsed = JSON.parse(checkResult.output);
    expect(parsed.status).toBe('running');
    expect(parsed.yieldMs).toBe(5_000);
    expect(parsed.hint).toMatch(/5 minutes/);
  }, 20_000);

  it('yields an auto command still running at the wait cap without killing it', async () => {
    const tool = createShellTool(workDir, 'yield-cap');

    const started = Date.now();
    const result = await tool.handler({ command: sleepCmd(6), timeout: 1_500 });
    const elapsed = Date.now() - started;

    expect(result.success).toBe(true);
    expect(elapsed).toBeGreaterThan(1_200);
    expect(elapsed).toBeLessThan(3_500);
    const parsed = JSON.parse(result.output);
    expect(parsed.mode).toBe('yielded');
    expect(parsed.status).toBe('running');
    expect(parsed.taskId).toMatch(/^bg_/);

    const checkStarted = Date.now();
    const checkResult = await tool.handler({ action: 'check', task_id: parsed.taskId });
    expect(Date.now() - checkStarted).toBeLessThan(8_000);
    expect(checkResult.output).toMatch(/completed|failed/);
  }, 20_000);

  it('explicit background:false still kills when the foreground timeout fires', async () => {
    const tool = createShellTool(workDir);

    const started = Date.now();
    const result = await tool.handler({
      command: sleepCmd(6),
      background: false,
      timeout: 1_500,
    });
    const elapsed = Date.now() - started;

    expect(result.success).toBe(false);
    expect(elapsed).toBeGreaterThan(1_200);
    expect(elapsed).toBeLessThan(4_000);
    expect(result.error).toMatch(/timed out/i);
    expect(result.output).not.toMatch(/"mode":\s*"yielded"/);
  }, 15_000);
});

describe('shell-tool — opt-in soft timeout escalate', () => {
  let workDir: string;
  const prevEscalate = process.env.ICE_SHELL_SOFT_ESCALATE;

  beforeEach(() => {
    workDir = mkdtempSync(join(tmpdir(), 'ice-escalate-optin-'));
    process.env.ICE_SHELL_SOFT_ESCALATE = '1';
  });

  afterEach(() => {
    if (prevEscalate === undefined) delete process.env.ICE_SHELL_SOFT_ESCALATE;
    else process.env.ICE_SHELL_SOFT_ESCALATE = prevEscalate;
    disposeBackgroundTaskManagerForSession('default');
  });

  it('escalates a 12s sleep to background after ~8s when ICE_SHELL_SOFT_ESCALATE=1', async () => {
    const tool = createShellTool(workDir);

    const start = Date.now();
    const result = await tool.handler({ command: sleepCmd(12) });
    const elapsed = Date.now() - start;

    expect(result.success).toBe(true);
    expect(elapsed).toBeGreaterThan(7_000);
    expect(elapsed).toBeLessThan(11_000);

    const parsed = JSON.parse(result.output);
    expect(parsed.mode).toBe('escalated');
    expect(parsed.taskId).toMatch(/^bg_/);
    expect(parsed.reason).toBe('soft_timeout');
    expect(parsed.hint).toMatch(/check/i);
  }, 20_000);
});
