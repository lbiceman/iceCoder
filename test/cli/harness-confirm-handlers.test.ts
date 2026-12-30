import { describe, expect, it, vi } from 'vitest';

import {
  createCliOnConfirm,
  createCliOnShellMandatoryConfirm,
} from '../../src/cli/utils/harness-confirm-handlers.js';
import type { ShellMandatoryConfirmRequest } from '../../src/harness/harness-permission-runtime.js';

const terminal = vi.hoisted(() => ({ automatic: true, answers: [] as Array<(answer: string) => void> }));
vi.mock('node:readline', () => ({
  createInterface: () => {
    let onClose: (() => void) | undefined;
    return {
      question: (_q: string, cb: (answer: string) => void) => {
        if (terminal.automatic) cb('y');
        else terminal.answers.push(cb);
      },
      once: (_event: string, cb: () => void) => { onClose = cb; },
      close: () => { onClose?.(); },
    };
  },
}));

describe('cli harness confirm handlers', () => {
  it('serializes parallel agents and releases the next prompt on cancellation', async () => {
    terminal.automatic = false;
    try {
      const ask = createCliOnConfirm();
      const first = new AbortController();
      const a = ask('write_file', { path: 'one' }, first.signal);
      const b = ask('write_file', { path: 'two' });
      await vi.waitFor(() => expect(terminal.answers).toHaveLength(1));
      first.abort();
      await expect(a).resolves.toBe(false);
      await vi.waitFor(() => expect(terminal.answers).toHaveLength(2));
      terminal.answers[1]('yes');
      await expect(b).resolves.toBe(true);
    } finally {
      terminal.automatic = true;
      terminal.answers.length = 0;
    }
  });
  it('createCliOnConfirm resolves yes from terminal prompt', async () => {
    const spinner = { stop: vi.fn() };
    const onConfirm = createCliOnConfirm(spinner);
    await expect(onConfirm('delete_file', { path: 'x.txt' })).resolves.toBe(true);
    expect(spinner.stop).toHaveBeenCalledTimes(1);
  });

  it('createCliOnShellMandatoryConfirm resolves yes from terminal prompt', async () => {
    const spinner = { stop: vi.fn() };
    const onShellMandatoryConfirm = createCliOnShellMandatoryConfirm(spinner);
    const request = {
      toolName: 'run_command',
      args: { command: 'git reset --hard' },
      command: 'git reset --hard',
      commandDisplay: 'git reset --hard',
      taskId: '__run_command__',
      sessionId: 'sess-1',
      normalizedCommandHash: 'abc',
      risk: {
        risk: 'mandatory_confirm' as const,
        matchedPattern: 'git\\s+reset\\s+--hard',
        category: 'Git',
        impact: 'Discards local changes',
        normalized: 'git reset --hard',
      },
    } satisfies ShellMandatoryConfirmRequest;

    await expect(onShellMandatoryConfirm(request)).resolves.toBe(true);
    expect(spinner.stop).toHaveBeenCalledTimes(1);
  });
});
