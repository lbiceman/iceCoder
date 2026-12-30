/**
 * Harness 层类型定义。
 * Harness 是"软件 ←→ 模型"的机模交互层，
 * 负责上下文组装、工具权限、循环控制和可靠性。
 */

import type { UnifiedMessage, ToolDefinition, LLMResponse, LLMOptions } from '../llm/types.js';
import type { HarnessLogEntry } from './logger.js';
import type { FileMemoryManager } from '../memory/file-memory/file-memory-manager.js';
import type { CompletionReason, CompletionStatus } from './completion-state.js';

// ─── 上下文组装 ───

/**
 * 上下文组装配置，决定"喂什么"给模型。
 */
export interface ContextAssemblyConfig {
  /** 系统提示词（静态部分，可缓存） */
  systemPrompt: string;
  /** 主会话可切换角色时按本轮配置刷新前缀。默认保留调用方传入的历史提示词。 */
  refreshPromptOnResume?: boolean;
  /** 可用工具定义 */
  tools: ToolDefinition[];
  /** 可选：固定工作语言时注入动态层；留空则不由系统指定语种 */
  language?: string;
  /** 环境信息（OS、当前目录等） */
  environment?: Record<string, string>;
  /** 持久化记忆提示词（由 loadMemoryPrompt 生成，包含记忆指令 + MEMORY.md 内容） */
  memoryPrompt?: string;
  memoryPolicy?: import('../agents/agent-profile.js').AgentMemoryPolicy;
  /** 额外记忆片段（向后兼容） */
  memories?: string[];
  /** 用户偏好 */
  userPreferences?: Record<string, any>;
  /** 用户上下文（以 key-value 形式注入到 <system-reminder>） */
  userContext?: Record<string, string>;
  /** 易变系统上下文（工具/MCP 状态等，仅在发送管道末尾注入，不写入主历史） */
  systemContext?: Record<string, string>;
}

// ─── 权限系统 ───

/**
 * 工具权限级别。
 */
export type ToolPermission = 'allow' | 'confirm' | 'deny';

/**
 * 工具权限规则。
 */
export interface ToolPermissionRule {
  /** 工具名称或通配符模式 */
  pattern: string;
  /** 权限级别 */
  permission: ToolPermission;
  /** 规则描述 */
  reason?: string;
  message?: string;
}

/**
 * 权限检查结果。
 */
export interface PermissionCheckResult {
  allowed: boolean;
  permission: ToolPermission;
  rule?: ToolPermissionRule;
  message?: string;
}

// ─── 循环控制 ───

/**
 * 循环控制配置，决定"什么时候停"。
 */
export interface LoopControlConfig {
  /** 最大循环轮次 */
  maxRounds: number;
  /** Token 预算上限（输入+输出总计） */
  tokenBudget?: number;
  /** Runtime only. Subtasks inherit the ledger of the turn that launched them. */
  sharedBudget?: import('./token-budget.js').TokenBudgetTracker;
  /** 本轮模型的上下文窗口，包含输入与输出。 */
  maxContextTokens?: number;
  /** 续跑和紧急压缩的模型特定上限。 */
  compactionCap?: number;
  /** 单轮最大输出 token */
  maxOutputTokens?: number;
  /** 超时时间（毫秒） */
  timeout?: number;
  /** AbortSignal 用于用户中断 */
  signal?: AbortSignal;
}

/**
 * 循环停止原因。
 */
export type StopReason =
  | 'model_done'         // 模型说 done
  | 'max_rounds'         // 达到最大轮次
  | 'token_budget'       // token 预算耗尽
  | 'task_recovery'      // 压缩后失忆恢复
  | 'timeout'            // 超时
  | 'user_abort'         // 用户中断
  | 'user_checkpoint'    // 需要人工接管（旧会话兼容；Web 冰豆 crying + 固定 final 文案）
  | 'max_output_tokens'  // 输出 token 达到上限（finishReason === 'length'）
  | 'stop_hook'          // 停止钩子阻止继续（连续干预超限）
  | 'completion_paused'  // 通用收尾仍有未决操作/审批/必要回执
  | 'completion_failed'  // 通用收尾确认操作失败
  | 'circuit_breaker'    // 连续工具失败熔断
  | 'error';             // 错误

/** 推送到前端的记忆子状态（冰豆 / Web 会话指示气泡）；hit/coarse_hit 仅在已注入本轮模型上下文时发出 */
export type MemoryStepKind =
  | 'recall_coarse_hit'  // 首轮 LLM 前粗召回且已并入提示
  | 'recall_hit'         // 标准召回且已并入提示
  | 'recall_empty'       // 标准召回无结果
  | 'recall_skipped'     // 跳过（空库、过滤、去重后无条等）
  | 'session_hydrate';   // 从 session-notes 恢复运行时快照

/**
 * 循环状态跟踪。
 */
export interface LoopState {
  /** 当前轮次 */
  currentRound: number;
  /** 累计输入 token（所有轮次 API 返回的 inputTokens 之和） */
  totalInputTokens: number;
  /** 累计输出 token（所有轮次 API 返回的 outputTokens 之和） */
  totalOutputTokens: number;
  /** 最后一轮 API 调用的输入 token（= 当前上下文窗口占用） */
  lastInputTokens: number;
  /** 最后一轮 API 调用的输出 token */
  lastOutputTokens: number;
  /** 累计工具调用次数 */
  totalToolCalls: number;
  /** 开始时间 */
  startTime: number;
  /** 停止原因（循环结束后设置） */
  stopReason?: StopReason;
}

// ─── Harness 核心 ───

/**
 * Harness 配置。
 */
export interface HarnessConfig {
  /** Request-scoped skill suggestions and explicit guides, separate from the user goal. */
  skillContext?: string;
  /** 上下文组装配置 */
  context: ContextAssemblyConfig;
  /** 循环控制配置 */
  loop: LoopControlConfig;
  /** 权限规则 */
  permissions?: ToolPermissionRule[];
  /**
   * 为 true 时跳过 confirm、破坏性操作确认、工作区外写入确认，
   * 以及 Shell 协作里的文件工具确认。
   * 显式 deny、Shell 硬拦截、HostGuard 和已启用的进程沙箱仍生效。
   */
  skipPermissionChecks?: boolean;
  /** 上下文压缩阈值（消息数量，向后兼容） */
  compactionThreshold?: number;
  /** 硬压缩的 token 阈值；未设置时按当前上下文窗口 × HARD_COMPACTION_RATIO 动态计算 */
  compactionTokenThreshold?: number;
  /** 上下文压缩后保留的最近消息数 */
  compactionKeepRecent?: number;
  /** 是否启用 LLM 摘要压缩（默认 false，启用后压缩质量更高但消耗额外 token） */
  compactionEnableLLMSummary?: boolean;
  /** 硬压缩后再注入的 read_file 唯一路径数上限（传入则由 Harness 交给 ContextCompactor，默认 12） */
  compactionMaxReinjectFiles?: number;
  /** confirm 权限的回调：返回 true 允许，false 拒绝 */
  onConfirm?: (toolName: string, args: Record<string, any>, signal?: AbortSignal) => Promise<boolean>;
  /** 破坏性 Shell 操作或工作区外写入需要确认时的回调。skipPermissionChecks 为 true 时不会调用。 */
  onShellMandatoryConfirm?: (
    request: import('./harness-permission-runtime.js').ShellMandatoryConfirmRequest,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  /** 当前 session 处于 Shell 协作模式时为 true */
  shellCollabActive?: boolean;
  /** 记忆文件目录路径（用于文件记忆预取，向后兼容） */
  memoryDir?: string;
  /** 文件记忆管理器（优先于 memoryDir，提供多级加载+异步预取+自动提取） */
  fileMemoryManager?: FileMemoryManager;
  /** 会话目录，用于保存任务断点 checkpoint */
  sessionDir?: string;
  /** 工作区根目录（会话笔记 package.json 锚定；未传时由 Harness 使用当前进程 cwd）。 */
  workspaceRoot?: string;
  /**
   * 写后读 Gate 豁免目录（相对工作区）；与工作区 `.icecoder.json` 合并。
   * 未设置时仅使用全局 config 与工作区项目文件。
   */
  verificationExemptDirs?: string[];
  /** 会话 ID，用于多会话 checkpoint 文件名（默认 default） */
  sessionId?: string;
  /**
   * 子 Agent 派发器。传入时向模型暴露 `task` 工具（仅 Web 默认模式注入）；
   * 不传时不暴露 task，Shell 协作 / CLI 行为不变。子 Harness 不传，禁止嵌套。
   */
  agentSpawner?: import('./agents/agent-spawner.js').AgentSpawner;
  /**
   * 写前快照、touched files 的归属会话。子 Agent 的写入记在父会话、当前用户消息名下，
   * 回滚与 diff 查看因此不需要另写一套。未设置时使用自身 sessionDir / sessionId。
   */
  checkpointOwner?: { sessionDir: string; sessionId: string };
  /** 子 Agent 专用：写租约、只读约束等执行前检查，以及命令改动的事后回调。 */
  agentScope?: AgentToolScope;
  /** 继承父会话的工作区锁定，不再从 prompt 中重新检测工作区。 */
  workspaceLock?: { lockedRoot?: string; referenceReads: string[] };
  /** 不召回、不提取长期记忆，不写会话笔记（子 Agent）。 */
  memoryDisabled?: boolean;
  /** Read recalled evidence without running automatic long-term extraction. */
  memoryReadOnly?: boolean;
  /** The user's own words, before skills and file references expand. */
  memoryUserText?: string;
  onMemoryNotice?: (notice: string) => void;
  /**
   * 定时任务：不跑收尾硬状态门禁（失败写入、未决操作、缺回执等）。
   * 回合按模型自己的回复结束；任务成败另由回复正文判断。
   */
  skipCompletionGate?: boolean;
}

/** 子 Agent 工具作用域：由 AgentSpawner 为每个子 Harness 构造。 */
export interface AgentToolScope {
  /** Restrict a report-only delegation, even when the ordinary permissions allow a write. */
  observationOnly?(call: import('../llm/types.js').ToolCall): boolean;
  mailbox?: import('./agents/team-board.js').Mailbox;
  agentId: string;
  /** 返回非空时按 Harness 策略拦截该调用（不执行）。 */
  checkBeforeTool(
    toolCall: import('../llm/types.js').ToolCall,
  ): { reason: string; message: string; accessDenied?: true } | null;
  /**
   * run_command 前后工作区清单差异（无法事先加租约，只能事后发现）。
   * 批量新建的文件不在 created 里，只给数量 bulkCreatedSkipped。
   */
  onCommandWorkspaceChange?(
    toolCall: import('../llm/types.js').ToolCall,
    paths: { created: string[]; changed: string[]; deleted: string[]; bulkCreatedSkipped?: number },
  ): void;
}

/**
 * Harness 循环中每一步的事件回调。
 *
 * `execution_plan_clear` 在每次 run 开始时发出，前端据此重置工作台。
 */
export type ToolOutcome = 'executed' | 'policy_block' | 'user_denied' | 'execution_fail';

/** step / WS 共用的 token 用量（圆环与压缩判定对齐） */
export interface TokenUsageTotals {
  inputTokens: number;
  outputTokens: number;
  /** max(本地 messages + tools 估算, 上一轮 API prompt_tokens) */
  effectiveUsed?: number;
  /** provider maxContextTokens（上下文窗口上限） */
  contextWindow?: number;
}

export interface HarnessStepEvent {
  type:
    | 'thinking'
    | 'tool_call'
    | 'tool_result'
    | 'tool_denied'
    | 'tool_confirm'
    | 'tool_progress'
    | 'compaction'
    | 'context_usage'
    | 'final'
    | 'stream_delta'
    | 'reasoning_stream_delta'
    | 'stream_retry_discard'
    | 'tool_output'
    | 'memory_event'
    | 'execution_plan_clear'
    | 'agent_update';
  /** 子 Agent 转发的事件带上来源；主 Agent 自身事件为空 */
  agentId?: string;
  /** 发起该子 Agent 的那次 `task` 调用 id */
  parentToolCallId?: string;
  /** 子 Agent 卡片状态（仅 agent_update） */
  agent?: import('./agents/agent-result.js').AgentView;
  iteration?: number;
  content?: string;
  /** 流式输出的增量文本（stream_delta / reasoning_stream_delta） */
  delta?: string;
  /** 工具执行中给用户看的提示（仅 tool_progress） */
  phase?: 'running';
  toolName?: string;
  /** 与 assistant tool_calls.id 对应，供 UI 按调用挂载 diff */
  toolCallId?: string;
  toolArgs?: Record<string, any>;
  toolSuccess?: boolean;
  toolOutput?: string;
  toolError?: string;
  /** 工具结果语义：executed=真执行；policy_block=Harness 策略拦截；user_denied=用户拒绝；execution_fail=执行器失败 */
  toolOutcome?: ToolOutcome;
  /** A definitive access decision, distinct from a conflict, failed preflight or missing approver. */
  accessDenied?: true;
  totalToolCalls?: number;
  stopReason?: StopReason;
  completionStatus?: CompletionStatus;
  completionReason?: CompletionReason;
  /** 本轮 LLM 调用的 token 用量 */
  tokenUsage?: { inputTokens: number; outputTokens: number };
  /** 累计 token 用量（含 effectiveUsed / contextWindow 供圆环对齐） */
  totalTokenUsage?: TokenUsageTotals;
  /** 记忆子状态（仅 type === 'memory_event'） */
  memoryKind?: MemoryStepKind;
  /** 恢复来源独立于本地化的展示文案。 */
  memorySource?: 'session-notes' | 'checkpoint';
  /** 给用户看的短说明（气泡） */
  memoryDetail?: string;
}

/**
 * Harness 执行结果。
 */
export interface HarnessResult {
  /** 最终响应内容 */
  content: string;
  /** 循环状态 */
  loopState: LoopState;
  /** 完整对话历史 */
  messages: UnifiedMessage[];
  /** 结构化日志 — AI 做了什么（工具调用、权限、循环控制） */
  log: HarnessLogEntry[];
  /** 通用收尾状态；与模型 finish reason 解耦。 */
  completionStatus?: CompletionStatus;
  /** 通用收尾原因；与 loop stopReason 正交。 */
  completionReason?: CompletionReason;
}

/**
 * LLM 调用函数类型。
 */
export type ChatFunction = (
  messages: UnifiedMessage[],
  options: LLMOptions & { tools: ToolDefinition[] },
) => Promise<LLMResponse>;

/**
 * LLM 流式调用函数类型。
 * callback 在每个 chunk 到达时调用，done=true 表示流结束。
 * 返回完整的 LLMResponse（包含 toolCalls、usage 等）。
 */
export type StreamFunction = (
  messages: UnifiedMessage[],
  callback: import('../llm/types.js').StreamCallback,
  options: LLMOptions & { tools: ToolDefinition[] },
) => Promise<LLMResponse>;
