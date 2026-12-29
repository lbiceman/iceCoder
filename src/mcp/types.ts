/**
 * MCP (Model Context Protocol) 类型定义。
 * 定义 MCP 服务器配置、JSON-RPC 消息格式、工具定义等。
 */

/** MCP 传输类型（兼容 Cursor / VS Code / Claude Desktop 的 mcp.json）。 */
export type MCPConfigTransportType =
  | 'stdio'
  | 'sse'
  | 'http'
  | 'streamable-http'
  | 'streamablehttp';

/**
 * MCP 服务器配置（与 Kiro/Claude/Cursor 的 mcp.json 格式兼容）。
 *
 * stdio：`command` + 可选 `args`。
 * 远程 Streamable HTTP：`type: "streamablehttp"|"http"` + `url` + 可选 `headers`。
 */
export interface MCPServerConfig {
  /** Exact names as returned by tools/list. An empty allow list intentionally enables none. */
  enabled_tools?: string[];
  disabled_tools?: string[];
  /** Local search hints keyed by unprefixed tool name. */
  toolAliases?: Record<string, string[]>;
  /** 启动命令（stdio，如 npx, uvx, node） */
  command?: string;
  /** 命令参数 */
  args?: string[];
  /** 环境变量 */
  env?: Record<string, string>;
  /** 是否禁用 */
  disabled?: boolean;
  /** 自动批准的工具列表（不需要确认） */
  autoApprove?: string[];
  /** 子进程工作目录（可选） */
  cwd?: string;
  /** 传输类型；缺省时有 url 则按 Streamable HTTP，否则 stdio */
  type?: MCPConfigTransportType | string;
  /** 远程 MCP 端点（Streamable HTTP / SSE） */
  url?: string;
  /** 远程请求头（如 Authorization） */
  headers?: Record<string, string>;
  /** Name of a service-side ICE_MCP_*_TOKEN variable. Never resolved into this config. */
  bearerTokenEnv?: string;
}

/**
 * MCP 配置文件格式。
 */
export interface MCPConfig {
  mcpServers: Record<string, MCPServerConfig>;
}

/**
 * JSON-RPC 2.0 请求。
 */
export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: Record<string, any>;
}

/**
 * JSON-RPC 2.0 响应。
 */
export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string;
  result?: any;
  error?: {
    code: number;
    message: string;
    data?: any;
  };
}

/** MCP 2026-07-28 服务发现结果。 */
export interface MCPDiscoverResult {
  resultType: string;
  supportedVersions: string[];
  capabilities: Record<string, any>;
  instructions?: string;
  ttlMs: number;
  cacheScope: 'public' | 'private';
  _meta?: Record<string, any>;
}

/** 当前 stdio 连接采用的 MCP 协议代际。 */
export type MCPProtocolMode = 'legacy' | 'modern';

/**
 * JSON-RPC 2.0 通知（无 id）。
 */
export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, any>;
}

/**
 * MCP 工具定义（服务器返回的格式）。
 */
export interface MCPToolDefinition {
  name: string;
  outputSchema?: Record<string, unknown>;
  title?: string;
  description?: string;
  annotations?: { title?: string; destructiveHint?: boolean; readOnlyHint?: boolean };
  inputSchema: {
    type: 'object';
    properties?: Record<string, any>;
    required?: string[];
    [key: string]: any;
  };
}

/**
 * MCP 工具调用结果。
 */
export interface MCPContentBlock {
  type: 'text' | 'image' | 'audio' | 'resource' | 'resource_link' | string;
  text?: string;
  data?: string;
  mimeType?: string;
  name?: string;
  uri?: string;
  description?: string;
  size?: number;
  resource?: {
    uri: string;
    mimeType?: string;
    text?: string;
    blob?: string;
    [key: string]: any;
  };
  [key: string]: any;
}

export interface MCPToolResult {
  /** 旧协议结果没有该字段，按 complete 处理。 */
  resultType?: 'complete' | 'input_required' | string;
  content: MCPContentBlock[];
  structuredContent?: unknown;
  isError?: boolean;
  _meta?: Record<string, any>;
  [key: string]: any;
}

/**
 * MCP 服务器运行时状态。
 */
export type MCPServerStatus = 'starting' | 'ready' | 'error' | 'stopped' | 'disabled';

/**
 * MCP 服务器运行时信息。
 */
export interface MCPServerInfo {
  name: string;
  config: MCPServerConfig;
  status: MCPServerStatus;
  tools: MCPToolDefinition[];
  error?: string;
  /** 进程 status 之外的后端会话；仅 browsermcp 等扩展浏览器有值。 */
  backendKind?: 'none' | 'browser_extension';
  backendSession?: 'unknown' | 'attached' | 'detached';
  backendDetail?: string;
}
