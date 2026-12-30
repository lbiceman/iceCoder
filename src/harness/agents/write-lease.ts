import type { WriteLeaseHolder } from '../../core/workspace-coordinator.js';
export { WriteLeaseRegistry, type WriteLeaseHolder, type WriteLeaseAcquireResult } from '../../core/workspace-coordinator.js';

export function formatLeaseRejectMessage(relPath: string, holder: WriteLeaseHolder): string {
  return [
    `[Harness / Write Lease] \`${relPath}\` is being modified by sub-agent "${holder.description}"` +
      (holder.sessionId ? ` in session ${holder.sessionId}.` : '.'),
    'Do not modify this file. If you really need a change there, describe the exact change in your final report instead.',
  ].join('\n');
}

export function formatCommandLeaseViolationMessage(
  violations: ReadonlyArray<{ path: string; holder: WriteLeaseHolder }>,
): string {
  return [
    '[Harness / Write Lease] This command modified files that another sub-agent is working on:',
    ...violations.map(v => `- \`${v.path}\` (held by sub-agent "${v.holder.description}")`),
    'Treat this command as failed. Do not run commands that rewrite these files; '
      + 'describe the change they need in your final report instead.',
  ].join('\n');
}
