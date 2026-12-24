import { discoverSkills } from '../skills/skill-catalog.js';
import type { FileParser } from '../parser/file-parser.js';
import type { LLMAdapterInterface, ToolDefinition } from '../llm/types.js';
import type { MCPManager } from '../mcp/mcp-manager.js';
import { registerMcpToolsOnRegistry } from '../mcp/start-mcp-background.js';
import { initializeToolSystem } from '../tools/index.js';
import { collectSessionProvidedTools } from '../tools/session-tool-providers.js';
import type { ToolExecutor } from '../tools/tool-executor.js';
import type { ToolRegistry } from '../tools/tool-registry.js';
import { createRememberProjectTool } from '../tools/builtin/remember-project.js';
import { hasExplicitRememberWriteRequest } from '../memory/file-memory/memory-write-pipeline.js';
import {
  applyUserMessageWorkspaceLock,
  type ApplyWorkspaceLockResult,
} from './session-workspace-store.js';

export interface ResolveWorkspaceToolContextParams {
  sessionDir: string;
  sessionId: string;
  userMessage: string;
  defaultWorkDir: string;
  defaultToolExecutor: ToolExecutor;
  defaultToolRegistry: ToolRegistry;
  fileParser: FileParser;
  llmAdapter?: LLMAdapterInterface;
  /** 传入后会把已就绪的 MCP 工具合并进本次 run 的 registry */
  mcpManager?: MCPManager;
}

export interface ResolvedWorkspaceToolContext {
  workspace: ApplyWorkspaceLockResult;
  effectiveWorkspaceRoot: string;
  toolExecutor: ToolExecutor;
  toolRegistry: ToolRegistry;
  toolDefs: ToolDefinition[];
  skillContext?: string;
}

/** Web/CLI 共用：解析锁定目录并按需重建 ToolSystem（cwd 与 guard 一致）。 */
export async function resolveWorkspaceToolContext(
  params: ResolveWorkspaceToolContextParams,
): Promise<ResolvedWorkspaceToolContext> {
  const workspace = await applyUserMessageWorkspaceLock({
    sessionDir: params.sessionDir,
    sessionId: params.sessionId,
    userMessage: params.userMessage,
  });

  const effectiveWorkspaceRoot = workspace.state.lockedRoot ?? params.defaultWorkDir;
  const toolSystem = initializeToolSystem({
    workDir: effectiveWorkspaceRoot,
    sessionId: params.sessionId,
    fileParser: params.fileParser,
    llmAdapter: params.llmAdapter,
  });

  if (hasExplicitRememberWriteRequest(params.userMessage)) {
    toolSystem.registry.register(createRememberProjectTool(effectiveWorkspaceRoot, params.sessionId));
  }
  const catalog = await discoverSkills(effectiveWorkspaceRoot);
  for (const tool of catalog.tools(params.userMessage)) toolSystem.registry.register(tool);
  const skillContext = await catalog.explicitContext(params.userMessage);

  for (const tool of await collectSessionProvidedTools({ sessionId: params.sessionId })) {
    toolSystem.registry.register(tool);
  }

  if (params.mcpManager) {
    await params.mcpManager.whenReady();
    registerMcpToolsOnRegistry(toolSystem.registry, params.mcpManager);
  }

  return {
    workspace,
    skillContext,
    effectiveWorkspaceRoot,
    toolExecutor: toolSystem.executor,
    toolRegistry: toolSystem.registry,
    toolDefs: toolSystem.registry.getDefinitions(),
  };
}
