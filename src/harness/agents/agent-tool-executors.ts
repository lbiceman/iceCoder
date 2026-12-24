/**
 * 子 Agent 相关的 ToolExecutor 包装。
 *
 * - AgentAwareToolExecutor：主 Harness 本轮使用，拦截 `task` 调用交给 AgentSpawner；
 *   其它工具原样转发。`task` 标记为并发安全，同一回复里的多个 task 由 StreamingToolExecutor 并行执行。
 * - AgentRecordingToolExecutor：子 Harness 使用，转发到主会话同一个 ToolExecutor，
 *   并在执行前后回调记录写入与命令（结果汇总只采信这些记录）。
 */

import type { ToolCall } from '../../llm/types.js';
import { ToolExecutor } from '../../tools/tool-executor.js';
import { ToolRegistry } from '../../tools/tool-registry.js';
import type { ToolOutputCallback, ToolResult } from '../../tools/types.js';
import { CHECK_AGENT_TOOL_NAME, TASK_TOOL_NAME } from './task-tool.js';
import { teamTool } from './team-board.js';

export type TaskToolHandler = (toolCall: ToolCall) => Promise<ToolResult>;
export type CheckAgentToolHandler = (toolCall: ToolCall) => Promise<ToolResult>;

export class AgentAwareToolExecutor extends ToolExecutor {
  constructor(
    private readonly inner: ToolExecutor,
    private readonly onTask?: TaskToolHandler,
    private readonly onCheckAgent?: CheckAgentToolHandler,
    private readonly aroundParent?: (call: ToolCall, execute: () => Promise<ToolResult>) => Promise<ToolResult>,
  ) {
    super(new ToolRegistry());
  }

  override async executeTool(
    toolCall: ToolCall,
    onOutput?: ToolOutputCallback,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    const handler = toolCall.name === TASK_TOOL_NAME
      ? this.onTask
      : toolCall.name === CHECK_AGENT_TOOL_NAME || toolCall.name === teamTool.name ? this.onCheckAgent : undefined;
    if (handler) {
      try {
        return await handler(toolCall);
      } catch (err) {
        return {
          success: false,
          output: '',
          error: `${toolCall.name} failed: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    const execute = () => this.inner.executeTool(toolCall, onOutput, signal);
    return this.aroundParent ? this.aroundParent(toolCall, execute) : execute();
  }
}

export interface AgentToolRecorder {
  beforeTool(toolCall: ToolCall): Promise<void>;
  /** 返回 ToolResult 时替换原结果交给子 Harness。 */
  afterTool(toolCall: ToolCall, result: ToolResult): void | ToolResult | Promise<void | ToolResult>;
}

export class AgentRecordingToolExecutor extends ToolExecutor {
  constructor(
    private readonly inner: ToolExecutor,
    private readonly recorder: AgentToolRecorder,
    private readonly onTeam?: TaskToolHandler,
  ) {
    super(new ToolRegistry());
  }

  override async executeTool(
    toolCall: ToolCall,
    onOutput?: ToolOutputCallback,
    signal?: AbortSignal,
  ): Promise<ToolResult> {
    if (toolCall.name === teamTool.name && this.onTeam) return this.onTeam(toolCall);
    await this.recorder.beforeTool(toolCall);
    const result = await this.inner.executeTool(toolCall, onOutput, signal);
    return (await this.recorder.afterTool(toolCall, result)) ?? result;
  }
}
