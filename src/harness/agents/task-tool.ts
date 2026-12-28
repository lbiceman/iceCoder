/**
 * `task` 工具：主 Agent 派出子 Agent 的唯一入口。
 *
 * - 默认前台：工具结果就是子 Agent 的最终报告（AgentSpawner 同步返回）。
 * - `run_in_background`：立即返回 agentId，主 Agent 继续工作；结果用 `check_agent` 取，
 *   或由主 Agent 下一轮自动注入。
 *
 * `check_agent` 是配套的查询/有界等待工具，只对后台子 Agent 有意义。
 */

import { validWritePath } from './agent-worktree.js';
import type { ToolDefinition } from '../../llm/types.js';
import { teamTool } from './team-board.js';
import { BUILTIN_AGENT_TYPES, findAgentType, type AgentTypeDefinition } from './agent-types.js';

export const TASK_TOOL_NAME = 'task';
export const CHECK_AGENT_TOOL_NAME = 'check_agent';

/** check_agent 等待上限（毫秒） */
export const CHECK_AGENT_MAX_WAIT_MS = 60_000;

export interface TaskToolInput {
  description: string;
  prompt: string;
  subagentType: AgentTypeDefinition;
  runInBackground: boolean;
  worktreePaths?: string[];
  contextPaths?: string[];
}

export interface CheckAgentInput {
  agentId?: string;
  agentIds?: string[];
  waitMs: number;
}

export function createTaskToolDefinition(
  types: readonly AgentTypeDefinition[] = BUILTIN_AGENT_TYPES,
  allowBackground = true,
): ToolDefinition {
  const typeLines = types.map(t => `- ${t.name}: ${t.whenToUse}`).join('\n');
  return {
    name: TASK_TOOL_NAME,
    description: [
      'Launch a sub-agent that works autonomously on a self-contained task and returns its final report.',
      'The sub-agent starts with an empty context: it cannot see this conversation, so the prompt must contain everything it needs.',
      'Several task calls in the same reply run in parallel. By default the call blocks the main agent until the sub-agent finishes.',
      allowBackground ? 'Set run_in_background:true to return immediately with an agentId and keep working; fetch the result with check_agent, or it will be injected into your next round automatically.'
        : 'This interface supports foreground tasks only. Submit independent tasks together.',
      'By default, general agents write in the shared workspace. Prefer isolation=worktree for independent changes based on Git HEAD. Review and verify the integrated result.',
      '',
      'Available subagent_type values:',
      typeLines,
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        description: {
          type: 'string',
          description: 'Short title (3-8 words) shown on the agent card, e.g. "Fix payment timeout retry".',
        },
        prompt: {
          type: 'string',
          description: 'Complete, self-contained instructions: goal, scope (which paths may be changed), known facts, acceptance criteria, and what the report must contain.',
        },
        subagent_type: {
          type: 'string',
          enum: types.map(t => t.name),
          description: 'Which kind of sub-agent to launch.',
        },
        resume_agent_id: {
          type: 'string',
          description: 'Continue a stopped agent in this workspace as a fresh task with its handoff. Provide a new prompt and recheck external effects before retrying.',
        },
        isolation: {
          type: 'string', enum: ['shared', 'worktree'],
          description: 'Use worktree for parallel general agents in Git. Starts from HEAD plus optional context_paths. Clean text edits can merge with unstaged changes. Review conflicts and staged targets in the retained worktree.',
        },
        context_paths: {
          type:'array', items:{type:'string'}, maxItems:64,
          description:'Optional read-only tracked files whose uncommitted changes are needed by this worktree. Must be disjoint from write_paths. Checked again on merge.',
        },
        write_paths: {
          type: 'array', items: { type: 'string' }, maxItems: 64,
          description: 'Required for worktree. Exact relative file names with forward slashes, no globs. Assign disjoint files to parallel agents.',
        },
        ...(allowBackground ? { run_in_background: {
          type: 'boolean',
          description: 'Run the sub-agent in the background: return immediately and receive its result later (via check_agent or automatic injection). Default false.',
        } } : {}),
      },
      required: ['description', 'prompt', 'subagent_type'],
    },
  };
}

export function createCheckAgentToolDefinition(): ToolDefinition {
  return {
    name: CHECK_AGENT_TOOL_NAME,
    description: [
      'Check on a sub-agent launched with `task` (mainly run_in_background:true).',
      'Returns its current status and, once it has finished, its final report.',
      'Set waitMs to wait up to that many milliseconds for it to finish (0 = check now, max 60000).',
      'Omit agentId (with waitMs 0) to list every sub-agent started in this session.',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        agentId: {
          type: 'string',
          description: 'The agentId returned when the background sub-agent was started. Omit to list all agents.',
        },
        agentIds: {
          type: 'array', items: { type: 'string' }, maxItems: 8,
          description: 'Join up to 8 agents concurrently with one shared waitMs deadline. Use instead of agentId.',
        },
        waitMs: {
          type: 'number',
          description: 'Maximum milliseconds to wait for a terminal state (default 0, max 60000).',
        },
      },
    },
  };
}

/** 给工具列表补上 `task` 与 `check_agent`（幂等）。 */
export function ensureTaskTool(
  tools: ToolDefinition[],
  types: readonly AgentTypeDefinition[] = BUILTIN_AGENT_TYPES,
  allowBackground = true,
): ToolDefinition[] {
  if (tools.length === 0) return tools;
  const next = tools.some(t => t.name === TASK_TOOL_NAME)
    ? tools
    : [...tools, createTaskToolDefinition(types, allowBackground)];
  const ready = next.some(t => t.name === CHECK_AGENT_TOOL_NAME)
    ? next
    : [...next, createCheckAgentToolDefinition()];
  return ready.some(t => t.name === teamTool.name) ? ready : [...ready,teamTool];
}

export function stripTaskTool(tools: ToolDefinition[]): ToolDefinition[] {
  return tools.some(t => t.name === TASK_TOOL_NAME || t.name === CHECK_AGENT_TOOL_NAME)
    ? tools.filter(t => t.name !== TASK_TOOL_NAME && t.name !== CHECK_AGENT_TOOL_NAME)
    : tools;
}

export type ParsedTaskToolInput =
  | { ok: true; input: TaskToolInput }
  | { ok: false; error: string };

export function parseTaskToolInput(args: Record<string, unknown> | undefined): ParsedTaskToolInput {
  const description = typeof args?.description === 'string' ? args.description.trim() : '';
  const prompt = typeof args?.prompt === 'string' ? args.prompt.trim() : '';
  const rawType = typeof args?.subagent_type === 'string'
    ? args.subagent_type
    : typeof args?.subagentType === 'string' ? args.subagentType : '';
  if (!prompt) return { ok: false, error: 'task requires a non-empty prompt' };
  const subagentType = findAgentType(rawType || 'general');
  if (!subagentType) {
    return {
      ok: false,
      error: `Unknown subagent_type "${rawType}". Available: ${BUILTIN_AGENT_TYPES.map(t => t.name).join(', ')}`,
    };
  }
  if (args?.isolation !== undefined && args.isolation !== 'shared' && args.isolation !== 'worktree') {
    return { ok: false, error: 'Unknown task isolation' };
  }
  const paths = args?.write_paths;
  const contextPaths = args?.context_paths;
  if(contextPaths !== undefined && (args?.isolation!=='worktree'|| !Array.isArray(contextPaths)
      || contextPaths.length>64 || !contextPaths.every(validWritePath)
      || contextPaths.some(p=>Array.isArray(paths)&&paths.includes(p)))){
    return {ok:false,error:'Use up to 64 exact, read-only context_paths separate from worktree write_paths'};
  }
  if (args?.isolation === 'worktree' && (subagentType.readOnly || !Array.isArray(paths)
      || !paths.length || paths.length > 64 || !paths.every(validWritePath))) {
    return { ok: false, error: 'Worktree tasks require a general agent and 1–64 exact relative write_paths' };
  }
  if (paths !== undefined && args?.isolation !== 'worktree') {
    return { ok: false, error: 'write_paths requires isolation=worktree' };
  }
  const runInBackground = args?.run_in_background === true || args?.runInBackground === true;
  return {
    ok: true,
    input: {
      description: (description || prompt.split('\n')[0] || subagentType.name).slice(0, 60),
      prompt,
      subagentType,
      runInBackground,
      ...(Array.isArray(paths) ? { worktreePaths: [...new Set(paths)] } : {}),
      ...(Array.isArray(contextPaths)?{contextPaths:[...new Set(contextPaths)]}:{}),
    },
  };
}

export type ParsedCheckAgentInput =
  | { ok: true; input: CheckAgentInput }
  | { ok: false; error: string };

export function parseCheckAgentInput(
  args: Record<string, unknown> | undefined,
): ParsedCheckAgentInput {
  const rawId = typeof args?.agentId === 'string' ? args.agentId.trim() : '';
  if (args?.agentIds !== undefined) {
    const ids = args.agentIds;
    if (rawId || !Array.isArray(ids) || ids.length < 1 || ids.length > 8
      || ids.some(id => typeof id !== 'string' || !id.trim())) {
      return { ok: false, error: 'Use agentId or an array of 1–8 non-empty agentIds.' };
    }
  }
  const rawWait = typeof args?.waitMs === 'number' ? args.waitMs : Number(args?.waitMs);
  const waitMs = Number.isFinite(rawWait)
    ? Math.max(0, Math.min(CHECK_AGENT_MAX_WAIT_MS, Math.floor(rawWait)))
    : 0;
  const ids = args?.agentIds as string[] | undefined;
  const agentIds = ids && [...new Set(ids.map(id => id.trim()))];
  return { ok: true, input: { ...(rawId ? { agentId: rawId } : {}), ...(agentIds ? { agentIds } : {}), waitMs } };
}
