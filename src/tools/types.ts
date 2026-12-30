/**
 * 工具系统的类型定义。
 * 定义工具接口、工具执行结果、工具注册表接口。
 */

import type { ToolDefinition } from '../llm/types.js';

export type ToolResultStatus = 'completed' | 'pending' | 'failed' | 'awaiting_approval';
export type ToolEffect = 'observe' | 'local_change' | 'external_change' | 'execute';
export type ToolRisk = 'low' | 'high';

export interface ToolReceipt {
  operationId?: string;
  /** Verified predecessor of a resumed worker in this workspace. */
  resumedFrom?: string;
  target?: string;
  exitCode?: number;
  version?: string;
  summary?: string;
}

/**
 * 工具执行结果。
 */
export interface ToolResult {
  success: boolean;
  output: string;
  error?: string;
  /** 通用收尾协议字段；旧工具可省略，由 Harness 归一化。 */
  status?: ToolResultStatus;
  /** Transport failed after a request may have reached its destination. */
  uncertain?: boolean;
  effect?: ToolEffect;
  risk?: ToolRisk;
  receipt?: ToolReceipt;
  /** read_file 实际返回的行范围；Harness 据此记录省略区间、分页与重读 */
  readRange?: import('./read-file-page.js').ReadFileRange;
  /** read_file 显式范围超过 token 上限被拒（用于观测） */
  readRangeRejected?: { path: string; startLine: number; endLine: number; requestedTokens: number; capTokens: number };
}

/**
 * 工具输出流回调（用于实时推送命令输出）。
 */
export type ToolOutputCallback = (chunk: string) => void;

/**
 * 工具处理器函数类型。
 * onOutput 可选回调，支持实时输出流。
 * signal 在超时或用户中止时触发；长时间运行的工具应据此停止子进程 / IO。
 */
export type ToolHandler = (
  args: Record<string, any>,
  onOutput?: ToolOutputCallback,
  signal?: AbortSignal,
) => Promise<ToolResult>;

/**
 * 已注册的工具，包含定义和处理器。
 */
export interface RegisteredTool {
  definition: ToolDefinition;
  handler: ToolHandler;
}

/**
 * 工具注册表接口。
 */
export interface ToolRegistry {
  register(tool: RegisteredTool): void;
  get(name: string): RegisteredTool | undefined;
  getAll(): RegisteredTool[];
  getDefinitions(): ToolDefinition[];
  has(name: string): boolean;
}

/**
 * 工具执行器配置。
 * 注意：循环控制（maxRounds 等）由 Harness 层负责，不在这里。
 */
export interface ToolExecutorConfig {
  /** 单个工具调用的最大重试次数 */
  maxRetries: number;
  /** 重试基础延迟（毫秒） */
  retryBaseDelay: number;
  /** 重试最大延迟（毫秒） */
  retryMaxDelay: number;
  /** 单个工具调用超时（毫秒） */
  toolTimeout: number;
}
