import type { HarnessStepEvent } from '../src/harness/types.js';
import { classifyRunCommandResult, verificationEvidenceKeys } from '../src/harness/run-command-result.js';
import { isIntentCheckpointWriteTool } from '../src/harness/intent-checkpoint-turn-snapshot.js';

export function matchesCheck(command: string, expected: string, success = false) {
  const cwd = process.cwd();
  const key = verificationEvidenceKeys(expected,cwd,false)[0];
  return !!command.trim() && !!expected.trim() && verificationEvidenceKeys(command,cwd,success).includes(key);
}

export function checkResult(event: HarnessStepEvent, commands: string[]) {
  if (event.type !== 'tool_result' || event.toolName !== 'run_command' ||
      event.toolOutcome === 'policy_block' || event.toolOutcome === 'user_denied') return;
  const result = classifyRunCommandResult(event.toolArgs ?? {},event.toolOutput ?? '',event.toolSuccess === true);
  if (!result || result.kind === 'background_start' || result.kind === 'background_running') return;
  const passed = result.kind === 'foreground' ? result.foregroundSuccess : result.kind === 'background_completed';
  if (!passed && result.exitCode === undefined) return;
  if (commands.some(command => matchesCheck(result.command,command,passed))) return {passed};
}

/** Validate result ordering, not only counts. Intermediate failures are allowed. */
export function checkedEdits(events: HarnessStepEvent[], commands: string[], minimum: number) {
  let pending = false, writes = 0, passed = false;
  for (const event of events) {
    if (event.type !== 'tool_result' || event.agentId) continue;
    if (event.toolSuccess && isIntentCheckpointWriteTool(event.toolName ?? '')) {
      if (pending) return false;
      pending = true;
      passed = false;
      writes++;
    }
    const check = checkResult(event, commands);
    if (check) {
      pending = false;
      passed = check.passed;
    }
  }
  return writes >= minimum && !pending && passed;
}
