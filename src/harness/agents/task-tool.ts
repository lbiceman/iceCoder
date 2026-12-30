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
  resultKind?: 'execution' | 'observation';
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
      'Delegate without chat history. Batch independent calls in one reply for parallel execution. Verify integrated results.',
      allowBackground ? 'Waits by default.' : 'Foreground only.',
      typeLines,
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        description: {
          type: 'string',
          description: 'Brief card label.',
        },
        prompt: {
          type: 'string',
          description: 'Goal, allowed paths, literal user constraints, checks and expected report.',
        },
        subagent_type: {
          type: 'string',
          enum: types.map(t => t.name),
        },
        result_kind: {
          type: 'string', enum: ['execution', 'observation'],
          description: 'Use execution for any required action, even when also reporting its result. Observation is read-only. Include the exact target in both requests.',
        },
        resume_agent_id: {
          type: 'string',
          description: 'Resume a stopped worker here with a new prompt. Check prior effects first.',
        },
        isolation: {
          type: 'string', enum: ['shared', 'worktree'],
          description: 'Default shared. Worktree: general only, Git HEAD plus context_paths. Review retained conflicts.',
        },
        context_paths: {
          type:'array', items:{type:'string'}, maxItems:64,
          description:'Worktree only. Read-only tracked edits, disjoint from write_paths.',
        },
        write_paths: {
          type: 'array', items: { type: 'string' }, maxItems: 64,
          description: 'Worktree only, required there. Exact disjoint relative paths with /, no globs.',
        },
        ...(allowBackground ? { run_in_background: {
          type: 'boolean',
          description: 'Return ID immediately. Results arrive automatically or via check_agent.',
        } } : {}),
      },
      required: ['description', 'prompt', 'subagent_type'],
    },
  };
}

export function createCheckAgentToolDefinition(): ToolDefinition {
  return {
    name: CHECK_AGENT_TOOL_NAME,
    description: 'Read worker status and final report. Omit IDs to list this session.',
    parameters: {
      type: 'object',
      properties: {
        agentId: {
          type: 'string',
        },
        agentIds: {
          type: 'array', items: { type: 'string' }, maxItems: 8,
          description: 'Instead of agentId. Concurrent, shared deadline.',
        },
        waitMs: {
          type: 'number',
          description: 'Wait 0–60000 ms, default 0.',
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
  if (args?.result_kind !== undefined && args.resultKind !== undefined && args.result_kind !== args.resultKind) {
    return { ok:false, error:'Conflicting task result kinds' };
  }
  const resultKind = args?.result_kind !== undefined ? args.result_kind : args?.resultKind;
  if (resultKind !== undefined && resultKind !== 'execution' && resultKind !== 'observation') {
    return { ok:false, error:'Unknown task result_kind' };
  }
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
      ...(resultKind && { resultKind }),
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
