import type { ToolDefinition, UnifiedMessage } from '../llm/types.js';
import { isIntentCheckpointWriteTool } from './intent-checkpoint-turn-snapshot.js';
import { automaticProjectCheck, editCheckpoint } from './verification-cadence.js';
import type { HarnessRunState } from './harness-run-state.js';
import { isLookup, terminalPage } from '../mcp/read-batch.js';
import { parseQuery } from '../discovery/query-intent.js';

// Inspect only the most recent batch. Never interpolate untrusted MCP content
// into an instruction or assume a successful response proves task completion.
export function mcpEvidenceHint(messages: UnifiedMessage[]): string | undefined {
  let i = messages.length - 1;
  const results = new Map<string, string>();
  for (; i >= 0 && messages[i].role === 'tool' && messages.length - i <= 32; i--) {
    const m = messages[i];
    if (m.toolCallId && typeof m.content === 'string' && m.content) results.set(m.toolCallId, m.content);
  }
  if (!results.size || messages[i]?.role !== 'assistant') return;
  const seen = new Map<string, Set<string>>();
  for (const call of messages[i].toolCalls ?? []) {
    const text = results.get(call.id);
    if (!call.name.startsWith('mcp_') || !text) continue;
    const outputs = seen.get(call.name) ?? new Set<string>();
    if (outputs.has(text)) return 'Multiple MCP calls returned identical data. Use the existing evidence if sufficient. Avoid overlapping searches. If a required fact is missing, request only that fact.';
    outputs.add(text);
    seen.set(call.name, outputs);
  }
  if (seen.size) return 'Check the MCP result against the requested conditions. If the evidence is sufficient, answer now. Only fetch more for missing facts or requested follow-up actions.';
}

// A request-specific view. Keep the actual registry and executor policy intact
// so that a failed check can unlock the next repair without re-registering tools.
export function roundToolView(
  state: Pick<HarnessRunState, 'tools' | 'sessionGoalAnchor' | 'verificationPlanResolution' | 'verificationState'>,
  goal: string,
  blocks: string[],
): ToolDefinition[] {
  const { tools, verificationPlanResolution: resolution, verificationState: verification } = state;
  if (!verification || !resolution || !tools.some(t => t.name === 'run_command')) return tools;
  const task = state.sessionGoalAnchor || goal;
  const check = editCheckpoint(task, resolution, verification);
  if (!check?.pending) {
    if (check && automaticProjectCheck(task,resolution)) {
      blocks.push('The user requested incremental checks. Edit one unit in a single file tool call. The runtime will run the requested project check after each successful edit. Inspect its actual result before proceeding. Do not separately repeat that check.');
    }
    return tools;
  }
  blocks.push('Verification between edits is pending. Run the required checks with run_command before another edit. Read the results, then continue. If blocked, report the blocker. Do not edit via shell.');
  return tools.filter(t => !isIntentCheckpointWriteTool(t.name));
}

export function reserveLookupAnswer(state: Pick<HarnessRunState, 'messages' | 'tools' | 'operationOutcomes'>,
  goal: string, remaining: number) {
  const last = state.messages.at(-1);
  if (remaining !== 1 || last?.role !== 'tool' || !last.toolCallId || typeof last.content !== 'string' ||
      last.toolResultMeta?.spillPath || last.apiSealedContent || !terminalPage(last.content)) return false;
  const receipt = state.operationOutcomes?.getByToolCallId(last.toolCallId);
  if (receipt?.status !== 'completed' || receipt.disposition !== 'executed' ||
      !isLookup(state.tools.find(t=>t.name===receipt.toolName)) || !parseQuery(goal).inspecting) return false;
  return true;
}
