/**
 * 按 session Shell 协作状态选择 Harness ToolSystem。
 *
 * 普通 session 沿用完整 Workspace ToolSystem；Shell 协作 session 使用独立的
 * Registry + Executor，避免普通内置工具和 MCP 工具进入当前轮。
 */

import {
  resolveWorkspaceToolContext,
  type ResolveWorkspaceToolContextParams,
  type ResolvedWorkspaceToolContext,
} from '../harness/workspace-run-context.js';
import { applyUserMessageWorkspaceLock } from '../harness/session-workspace-store.js';
import { filterToolsByNames } from '../agents/agent-profile.js';
import { buildMcpRuntimeContext } from '../mcp/mcp-runtime-context.js';
import {
  createShellCollabTools,
} from '../tools/shell-collab-tools.js';
import { ToolExecutor } from '../tools/tool-executor.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { ToolValidator, createDefaultValidationRules } from '../tools/tool-validator.js';
import { getShellCollabState, loadForSession } from './shell-collab-store.js';

export interface ResolvedSessionHarnessToolContext extends ResolvedWorkspaceToolContext {
  shellCollabActive: boolean;
  /** 默认编程助手允许派工，自定义角色需勾选 task，Shell 协作不派工。 */
  enableAgentTask: boolean;
  mcpRuntimeContext: Record<string, string>;
}

export async function resolveSessionHarnessToolContext(
  params: ResolveWorkspaceToolContextParams & { agentToolNames?: readonly string[] },
): Promise<ResolvedSessionHarnessToolContext> {
  await loadForSession(params.sessionId, params.sessionDir);
  const shellCollabActive = getShellCollabState(params.sessionId)?.active === true;

  if (!shellCollabActive) {
    // 未选角色沿用默认工具集。自定义角色的空数组表示只对话。
    const { agentToolNames, ...workspaceParams } = params;
    const allowMcp = !agentToolNames || agentToolNames.some(name => name.startsWith('mcp_'));
    if (!allowMcp) workspaceParams.mcpManager = undefined;
    const wsCtx = await resolveWorkspaceToolContext(workspaceParams);
    const toolDefs = agentToolNames ? filterToolsByNames(wsCtx.toolDefs, agentToolNames) : wsCtx.toolDefs;
    return {
      ...wsCtx,
      toolDefs,
      shellCollabActive: false,
      enableAgentTask: !agentToolNames || agentToolNames.includes('task'),
      mcpRuntimeContext: buildMcpRuntimeContext(workspaceParams.mcpManager, toolDefs),
    };
  }

  const workspace = await applyUserMessageWorkspaceLock({
    sessionDir: params.sessionDir,
    sessionId: params.sessionId,
    userMessage: params.userMessage,
  });
  const effectiveWorkspaceRoot = workspace.state.lockedRoot ?? params.defaultWorkDir;

  const tools = createShellCollabTools({
    sessionId: params.sessionId,
    cwd: effectiveWorkspaceRoot,
  });

  const toolRegistry = new ToolRegistry();
  for (const tool of tools) {
    toolRegistry.register(tool);
  }

  const validator = new ToolValidator();
  for (const rule of createDefaultValidationRules()) {
    validator.addGlobalRule(rule);
  }
  const toolExecutor = new ToolExecutor(toolRegistry, undefined, validator);
  const toolDefs = toolRegistry.getDefinitions();

  return {
    workspace,
    effectiveWorkspaceRoot,
    toolExecutor,
    toolRegistry,
    toolDefs,
    shellCollabActive: true,
    enableAgentTask: false,
    mcpRuntimeContext: {},
  };
}
