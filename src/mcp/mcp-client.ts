/**
 * MCP Client — 与单个 MCP Server 通信。
 *
 * 传输：
 * - stdio：启动子进程，裸 JSON 行 / Content-Length 分帧
 * - Streamable HTTP：POST JSON-RPC 到远程 url（Cursor 的 type:streamablehttp）
 *
 * 协议：stdio 优先探测 MCP 2026-07-28 server/discover，失败则 initialize；
 * HTTP 使用 initialize（默认 2025-06-18）。
 *
 * 参考 MCP 规范：https://modelcontextprotocol.io/specification
 */

import { McpReferenceTools } from './mcp-reference-tools.js';
import { canPromptMcp, confirmMcpInput } from './tool-input.js';
import { spawn, type ChildProcess } from 'node:child_process';
import { resolveMcpServerLaunch } from './resolve-mcp-command.js';
import { StreamableHttpSession } from './mcp-streamable-http.js';
import {
  resolveMcpHttpUrl,
  mcpHttpHeaders,
  resolveMcpTransportKind,
} from './mcp-transport.js';
import type {
  MCPServerConfig,
  MCPDiscoverResult,
  MCPProtocolMode,
  MCPToolDefinition,
  MCPToolResult,
  JsonRpcRequest,
  JsonRpcResponse,
} from './types.js';

/** 请求超时（毫秒） */
const REQUEST_TIMEOUT = 60_000;
const MODERN_PROTOCOL_VERSIONS = ['2026-07-28'] as const;
const LEGACY_PROTOCOL_VERSION = '2024-11-05';
/** Streamable HTTP 初始化优先声明的协议版本 */
const HTTP_PROTOCOL_VERSION = '2025-06-18';
const CLIENT_INFO = { name: 'ice-coder', version: '1.0.0' } as const;

/** 现代协议探测需快速失败，避免旧 Server 忽略未知请求时长时间阻塞启动。 */
const DISCOVER_TIMEOUT = (() => {
  const raw = process.env.ICE_MCP_DISCOVER_TIMEOUT_MS;
  if (raw === undefined || raw === '') return 3_000;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 250 ? n : 3_000;
})();

/** 初始化超时（毫秒）；Puppeteer 等首次 npx 拉包可能较慢，可由 ICE_MCP_INIT_TIMEOUT_MS 覆盖 */
const INIT_TIMEOUT = (() => {
  const raw = process.env.ICE_MCP_INIT_TIMEOUT_MS;
  if (raw === undefined || raw === '') return 120_000;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 15_000 ? n : 120_000;
})();

class MCPRequestError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(`MCP error [${code}]: ${message}`);
    this.name = 'MCPRequestError';
  }
}

/** 2026-07-28 规范定义的现代协议专用错误；收到任一项都不能回退 legacy。 */
function isRecognizedModernError(err: unknown): err is MCPRequestError {
  return err instanceof MCPRequestError
    && (err.code === -32020 || err.code === -32021 || err.code === -32022);
}

/**
 * 单个 MCP Server 的客户端连接。
 */
export class MCPClient {
  private serverName: string;
  private config: MCPServerConfig;
  private process: ChildProcess | null = null;
  private http: StreamableHttpSession | null = null;
  private nextId = 1;
  private pendingRequests = new Map<
    number | string,
    { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private buffer = '';
  private _ready = false;
  private tools: MCPToolDefinition[] = [];
  onToolsChanged?: () => void;
  private capabilities: Record<string, unknown> = {};
  private readonly references = new McpReferenceTools((method, params, signal) =>
    this.sendRequest(method, params, REQUEST_TIMEOUT, undefined, signal));
  private protocolMode: MCPProtocolMode = 'legacy';
  private negotiatedVersion = LEGACY_PROTOCOL_VERSION;

  constructor(serverName: string, config: MCPServerConfig) {
    this.serverName = serverName;
    this.config = config;
  }

  /** 启动 MCP Server 进程（stdio）或远程会话（Streamable HTTP），并完成协议握手。 */
  async start(): Promise<void> {
    const transport = resolveMcpTransportKind(this.config);
    if (transport === 'sse') {
      throw new Error(
        `MCP 服务器 ${this.serverName} 使用 type:"sse"（旧版 HTTP+SSE），当前仅支持 stdio 与 Streamable HTTP（type:"streamablehttp" + url）`,
      );
    }
    if (transport === 'streamable-http') {
      await this.startHttp();
      return;
    }

    const plan = resolveMcpServerLaunch(this.config);

    if (plan.launchMode === 'bundled') {
      console.log(`[mcp:${this.serverName}] 使用安装包内 MCP 模块启动（免 npx）`);
    }

    this.process = spawn(plan.command, plan.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: plan.env,
      cwd: plan.cwd,
      shell: process.platform === 'win32' && plan.launchMode === 'npx',
      windowsHide: true,
    });

    // 监听 stdout（JSON-RPC 消息）
    this.process.stdout!.setEncoding('utf8');
    this.process.stdout!.on('data', (chunk: string) => {
      this.handleData(chunk);
    });

    // 监听 stderr（日志，不处理）
    this.process.stderr!.on('data', (chunk: Buffer) => {
      const msg = chunk.toString().trim();
      if (msg) {
        console.log(`[mcp:${this.serverName}:stderr] ${msg.substring(0, 200)}`);
      }
    });

    // 监听进程退出
    this.process.on('exit', (code, signal) => {
      console.log(`[mcp:${this.serverName}] 进程退出 code=${code} signal=${signal}`);
      this._ready = false;
      // 拒绝所有待处理请求
      for (const [, pending] of this.pendingRequests) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`MCP server ${this.serverName} 进程退出`));
      }
      this.pendingRequests.clear();
    });

    this.process.on('error', (err) => {
      console.error(`[mcp:${this.serverName}] 进程错误:`, err.message);
    });

    await this.negotiateProtocol();
  }

  /** 远程 Streamable HTTP：不 spawn 子进程，直接 initialize。 */
  private async startHttp(): Promise<void> {
    const url = resolveMcpHttpUrl(this.config);
    this.http = new StreamableHttpSession({
      url,
      headers: mcpHttpHeaders(this.config),
      serverName: this.serverName,
    });
    console.log(`[mcp:${this.serverName}] 使用 Streamable HTTP: ${url.origin}${url.pathname}`);
    await this.initializeHttp();
  }

  private async initializeHttp(): Promise<void> {
    const result = await this.sendRequest('initialize', {
      protocolVersion: HTTP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    }, INIT_TIMEOUT);

    const negotiated = typeof result?.protocolVersion === 'string' && result.protocolVersion.trim()
      ? result.protocolVersion.trim()
      : HTTP_PROTOCOL_VERSION;
    this.http?.setProtocolVersion(negotiated);
    this.capabilities = result?.capabilities ?? {};

    await this.sendNotification('notifications/initialized', {});

    this.protocolMode = 'legacy';
    this.negotiatedVersion = negotiated;
    this._ready = true;
    console.log(`[mcp:${this.serverName}] 协议: streamable-http (${negotiated})`);
  }

  /**
   * 优先用 server/discover 探测现代协议；非现代错误或短超时按规范回退旧握手。
   * UnsupportedProtocolVersionError 是明确的现代响应，绝不能回退 initialize。
   */
  private async negotiateProtocol(): Promise<void> {
    const preferredVersion = MODERN_PROTOCOL_VERSIONS[0];
    let discoveryResult: MCPDiscoverResult;

    try {
      discoveryResult = await this.sendRequest(
        'server/discover',
        {},
        DISCOVER_TIMEOUT,
        preferredVersion,
      ) as MCPDiscoverResult;
    } catch (err) {
      if (err instanceof MCPRequestError && err.code === -32022) {
        const supported = this.readSupportedVersions(err.data);
        const selected = this.selectModernVersion(supported);
        if (!selected) {
          throw new Error(
            `MCP server ${this.serverName} 是现代协议服务器，但不支持客户端版本 ${MODERN_PROTOCOL_VERSIONS.join(', ')}`
            + (supported.length > 0 ? `；服务器支持: ${supported.join(', ')}` : ''),
          );
        }

        const result = await this.sendRequest(
          'server/discover',
          {},
          DISCOVER_TIMEOUT,
          selected,
        ) as MCPDiscoverResult;
        this.activateModernProtocol(result, selected);
        return;
      }

      if (isRecognizedModernError(err)) {
        throw new Error(
          `MCP server ${this.serverName} 返回现代协议错误，不能回退 legacy: ${err.message}`,
          { cause: err },
        );
      }

      console.log(
        `[mcp:${this.serverName}] 未检测到现代协议，回退 legacy initialize`
        + ` (${err instanceof Error ? err.message : String(err)})`,
      );
      await this.initializeLegacy();
      return;
    }

    // 能返回 server/discover 成功结果的服务器已经明确属于现代代际；
    // 结果结构或版本不兼容时应直接报错，不能误回退 initialize。
    this.activateModernProtocol(discoveryResult);
  }

  private activateModernProtocol(result: MCPDiscoverResult, requestedVersion?: string): void {
    this.assertModernResultType('server/discover', result, ['complete']);
    const supported = Array.isArray(result?.supportedVersions)
      ? result.supportedVersions.filter((version): version is string => typeof version === 'string')
      : [];
    const selected = this.selectModernVersion(supported)
      ?? (requestedVersion && supported.includes(requestedVersion) ? requestedVersion : undefined);

    if (!selected) {
      throw new Error(
        `MCP server ${this.serverName} 的 server/discover 未返回共同支持的现代协议版本`
        + (supported.length > 0 ? `（服务器支持: ${supported.join(', ')}）` : ''),
      );
    }

    this.capabilities = result.capabilities ?? {};
    this.protocolMode = 'modern';
    this.negotiatedVersion = selected;
    this._ready = true;
    console.log(`[mcp:${this.serverName}] 协议: modern (${selected})`);
  }

  private selectModernVersion(supported: string[]): string | undefined {
    return MODERN_PROTOCOL_VERSIONS.find((version) => supported.includes(version));
  }

  private readSupportedVersions(data: unknown): string[] {
    if (!data || typeof data !== 'object') return [];
    const supported = (data as { supported?: unknown }).supported;
    return Array.isArray(supported)
      ? supported.filter((version): version is string => typeof version === 'string')
      : [];
  }

  /** 旧版 MCP initialize 握手。 */
  private async initializeLegacy(): Promise<void> {
    const result = await this.sendRequest('initialize', {
      protocolVersion: LEGACY_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: CLIENT_INFO,
    }, INIT_TIMEOUT);

    // 发送 initialized 通知
    await this.sendNotification('notifications/initialized', {});

    this.protocolMode = 'legacy';
    this.capabilities = result?.capabilities ?? {};
    this.negotiatedVersion = result?.protocolVersion || LEGACY_PROTOCOL_VERSION;
    this._ready = true;
    console.log(`[mcp:${this.serverName}] 协议: legacy (${this.negotiatedVersion})`);
  }

  /**
   * 获取服务器提供的工具列表。
   */
  async listTools(): Promise<MCPToolDefinition[]> {
    const tools = new Map<string, MCPToolDefinition>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    const referenceOnly = !this.capabilities.tools && (this.capabilities.prompts || this.capabilities.resources);
    while (!referenceOnly) {
      const page = await this.sendRequest('tools/list', cursor === undefined ? {} : { cursor });
      if (this.protocolMode === 'modern') this.assertModernResultType('tools/list', page, ['complete']);
      if (!Array.isArray(page?.tools)) throw new Error('Invalid MCP tools/list page');
      for (const tool of page.tools) {
        if (typeof tool?.name !== 'string' || !tool.name.trim()) throw new Error('Invalid MCP tool name');
        if (!tools.has(tool.name)) tools.set(tool.name, tool);
        if (tools.size > 10000) throw new Error('MCP tool catalog exceeds 10000 tools');
      }
      if (page.nextCursor == null || page.nextCursor === '') break;
      if (typeof page.nextCursor !== 'string' || seen.has(page.nextCursor) || seen.size >= 99) {
        throw new Error('Invalid or repeated MCP tools/list cursor, or page limit exceeded');
      }
      cursor = page.nextCursor as string;
      seen.add(cursor);
    }
    // Publish only complete snapshots. A broken later page leaves the previous snapshot intact.
    this.tools = this.references.build(this.capabilities, [...tools.values()]);
    console.log(`[mcp:${this.serverName}] 发现 ${this.tools.length} 个工具`);
    return this.tools;
  }

  /**
   * 调用 MCP 工具。
   *
   * 部分 MCP Server（如 Puppeteer）会把工具执行失败当作 JSON-RPC error 返回，
   * 而非 result.isError；此处转为 MCPToolResult，避免 Manager 误判为服务器故障。
   */
  async callTool(toolName: string, args: Record<string, any>, signal?: AbortSignal,
    stillAvailable?: () => boolean): Promise<MCPToolResult> {
    try {
      const reference = this.references.get(toolName);
      if (reference) return await reference(args, signal);
      const transport = this.http ?? this.process;
      const original = { name: toolName, arguments: structuredClone(args) };
      let params: Record<string, unknown> = original;
      for (let round = 0; ; round++) {
        const result = await this.sendRequest('tools/call', params, REQUEST_TIMEOUT, undefined, signal);
        if (this.protocolMode !== 'modern') return result as MCPToolResult;
        this.assertModernResultType('tools/call', result, ['complete', 'input_required']);
        if (result.resultType === 'complete') return result as MCPToolResult;
        const reply = round < 3 && await confirmMcpInput(this.serverName, toolName, result, signal);
        signal?.throwIfAborted();
        if (!reply || transport !== (this.http ?? this.process) || stillAvailable?.() === false) {
          const text = round >= 3 ? 'MCP 输入请求超过 3 轮，已停止。'
            : reply === undefined ? '当前会话尚未支持 MRTR 的此类输入请求 (input_required)。'
            : 'MCP 输入未获确认或连接已更换，已停止。';
          return { content: [{ type: 'text', text }], isError: true };
        }
        params = { ...original, ...reply };
      }
    } catch (err) {
      // 协议版本失配属于连接级兼容故障，不能伪装成普通工具执行错误。
      if (err instanceof MCPRequestError && err.code === -32022) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      if (message.startsWith('MCP error [')) {
        return {
          content: [{ type: 'text', text: message }],
          isError: true,
        };
      }
      throw err;
    }
  }

  private assertModernResultType(
    method: string,
    result: unknown,
    allowed: readonly string[],
  ): asserts result is Record<string, any> {
    const resultType = result && typeof result === 'object'
      ? (result as { resultType?: unknown }).resultType
      : undefined;
    if (typeof resultType !== 'string' || !allowed.includes(resultType)) {
      throw new Error(
        `MCP server ${this.serverName} 的 ${method} 返回无效 resultType: ${String(resultType)}`,
      );
    }
  }

  /**
   * 发送 JSON-RPC 请求并等待响应。
   *
   * 发送格式：裸 JSON + 换行符（大多数 MCP Server 使用此格式）。
   */
  private sendRequest(
    method: string,
    params: Record<string, any>,
    timeout = REQUEST_TIMEOUT,
    forceModernVersion?: string,
    signal?: AbortSignal,
  ): Promise<any> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.http) {
      return this.sendHttpRequest(method, params, timeout, forceModernVersion, signal);
    }

    return new Promise((resolve, reject) => {
      if (!this.process || !this.process.stdin) {
        reject(new Error(`MCP server ${this.serverName} 未启动`));
        return;
      }

      const id = this.nextId++;
      const request: JsonRpcRequest = {
        jsonrpc: '2.0',
        id,
        method,
        params: this.withRequestMetadata(params, forceModernVersion),
      };

      const message = JSON.stringify(request) + '\n';
      const cancel = (reason: unknown) => {
        if (!this.pendingRequests.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(reason);
        if (method === 'tools/call') {
          void this.sendNotification('notifications/cancelled', { requestId: id }).catch(() => {});
        }
      };
      const onAbort = () => cancel(signal?.reason);
      const timer = setTimeout(() => cancel(
        new Error(`MCP server ${this.serverName} 请求超时: ${method} (${timeout}ms)`),
      ), timeout);
      signal?.addEventListener('abort', onAbort, {once: true});
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.pendingRequests.delete(id);
      };
      this.pendingRequests.set(id, {
        resolve: value => { cleanup(); resolve(value); },
        reject: error => { cleanup(); reject(error); },
        timer,
      });
      try {
        this.process.stdin.write(message, err => {
          if (err) {
            cleanup();
            reject(new Error(`MCP server ${this.serverName} 写入失败: ${err.message}`));
          }
        });
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  private async sendHttpRequest(
    method: string,
    params: Record<string, any>,
    timeout: number,
    forceModernVersion?: string,
    signal?: AbortSignal,
  ): Promise<any> {
    if (!this.http) {
      throw new Error(`MCP server ${this.serverName} 未启动`);
    }
    const id = this.nextId++;
    const request: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      params: this.withRequestMetadata(params, forceModernVersion),
    };
    const http = this.http;
    const msg = await http.request(request, timeout, signal).catch(error => {
      if (signal?.aborted && method === 'tools/call') {
        void http.notify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } }).catch(() => {});
      }
      throw error;
    });
    if (msg.error) {
      throw new MCPRequestError(msg.error.code, msg.error.message, msg.error.data);
    }
    return msg.result;
  }

  /** 为现代协议请求合并必需元数据；调用方已有的非保留 _meta 字段会被保留。 */
  private withRequestMetadata(params: Record<string, any>, forceModernVersion?: string): Record<string, any> {
    const version = forceModernVersion
      ?? (this.protocolMode === 'modern' ? this.negotiatedVersion : undefined);
    if (!version) return params;

    const existingMeta = params._meta && typeof params._meta === 'object'
      ? params._meta as Record<string, any>
      : {};

    return {
      ...params,
      _meta: {
        ...existingMeta,
        'io.modelcontextprotocol/protocolVersion': version,
        'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
        'io.modelcontextprotocol/clientCapabilities': params.arguments && canPromptMcp()
          ? { elicitation: { form: {} } } : {},
      },
    };
  }

  /**
   * 发送 JSON-RPC 通知（无需响应）。
   */
  private async sendNotification(method: string, params: Record<string, any>): Promise<void> {
    if (this.http) {
      await this.http.notify({ jsonrpc: '2.0', method, params });
      return;
    }
    if (!this.process || !this.process.stdin) return;

    const notification = {
      jsonrpc: '2.0',
      method,
      params,
    };

    const message = JSON.stringify(notification) + '\n';
    this.process.stdin.write(message);
  }

  /**
   * 处理从 stdout 接收的数据。
   *
   * 支持两种格式：
   * 1. Content-Length 分帧（LSP 风格）
   * 2. 裸 JSON 行（每行一个 JSON 对象，大多数 MCP Server 使用此格式）
   */
  private handleData(data: string): void {
    this.buffer += data;
    this.processBuffer();
  }

  /**
   * 处理缓冲区中的消息。
   */
  private processBuffer(): void {
    while (this.buffer.length > 0) {
      // 跳过前导空白和换行
      const trimmedStart = this.buffer.search(/\S/);
      if (trimmedStart === -1) {
        this.buffer = '';
        return;
      }
      if (trimmedStart > 0) {
        this.buffer = this.buffer.substring(trimmedStart);
      }

      // 检测格式：Content-Length 头 或 裸 JSON
      if ('Content-Length:'.startsWith(this.buffer)) return;
      if (this.buffer.startsWith('Content-Length:')) {
        // LSP 风格分帧
        if (!this.tryParseContentLength()) return;
      } else if (this.buffer.startsWith('{')) {
        // 裸 JSON 行
        if (!this.tryParseJsonLine()) return;
      } else {
        // 未知内容，跳到下一个 { 或 Content-Length
        const nextJson = this.buffer.indexOf('{', 1);
        const nextHeader = this.buffer.indexOf('Content-Length:', 1);

        let skipTo = -1;
        if (nextJson !== -1 && nextHeader !== -1) {
          skipTo = Math.min(nextJson, nextHeader);
        } else if (nextJson !== -1) {
          skipTo = nextJson;
        } else if (nextHeader !== -1) {
          skipTo = nextHeader;
        }

        if (skipTo === -1) {
          // 没有可识别的内容，清空缓冲区
          this.buffer = '';
          return;
        }
        this.buffer = this.buffer.substring(skipTo);
      }
    }
  }

  /**
   * 尝试解析 Content-Length 分帧的消息。
   * 返回 true 表示成功解析了一条消息，false 表示数据不完整需要等待。
   */
  private tryParseContentLength(): boolean {
    const headerEnd = this.buffer.indexOf('\r\n\r\n');
    if (headerEnd === -1) return false;

    const header = this.buffer.substring(0, headerEnd);
    const match = header.match(/Content-Length:\s*(\d+)/i);
    if (!match) {
      // 无效头，跳过这一行
      this.buffer = this.buffer.substring(headerEnd + 4);
      return true;
    }

    const contentLength = parseInt(match[1]);
    const bodyStart = headerEnd + 4;

    const remaining = Buffer.from(this.buffer.slice(bodyStart), 'utf8');
    if (remaining.length < contentLength) return false;
    const body = remaining.subarray(0, contentLength).toString('utf8');
    this.buffer = remaining.subarray(contentLength).toString('utf8');
    this.handleMessage(body);
    return true;
  }

  /**
   * 尝试解析裸 JSON 行。
   * 使用括号匹配找到完整的 JSON 对象。
   * 返回 true 表示成功解析了一条消息，false 表示数据不完整需要等待。
   */
  private tryParseJsonLine(): boolean {
    let depth = 0;
    let inString = false;
    let escape = false;

    for (let i = 0; i < this.buffer.length; i++) {
      const ch = this.buffer[i];

      if (escape) {
        escape = false;
        continue;
      }

      if (ch === '\\' && inString) {
        escape = true;
        continue;
      }

      if (ch === '"' && !escape) {
        inString = !inString;
        continue;
      }

      if (inString) continue;

      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          const jsonStr = this.buffer.substring(0, i + 1);
          this.buffer = this.buffer.substring(i + 1);
          this.handleMessage(jsonStr);
          return true;
        }
      }
    }

    // JSON 对象不完整，等待更多数据
    return false;
  }

  /**
   * 处理单条 JSON-RPC 消息。
   */
  private handleMessage(body: string): void {
    try {
      const msg = JSON.parse(body) as JsonRpcResponse;

      // 响应消息（有 id）— 服务端可能以 number 或十进制 string 回显
      if (msg.id !== undefined && msg.id !== null) {
        const idNum = typeof msg.id === 'number'
          ? msg.id
          : typeof msg.id === 'string' && /^\d+$/.test(msg.id)
            ? Number.parseInt(msg.id, 10)
            : NaN;
        const pending = Number.isFinite(idNum) ? this.pendingRequests.get(idNum) : undefined;
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingRequests.delete(idNum);

          if (msg.error) {
            pending.reject(new MCPRequestError(msg.error.code, msg.error.message, msg.error.data));
          } else {
            pending.resolve(msg.result);
          }
        }
      }
      if (msg.id == null) {
        const method = (msg as { method?: string }).method;
        if (method === 'notifications/tools/list_changed') this.onToolsChanged?.();
        if (method === 'notifications/resources/list_changed') this.references.invalidate('resources');
        if (method === 'notifications/prompts/list_changed') this.references.invalidate('prompts');
      }
    } catch (err) {
      console.error(`[mcp:${this.serverName}] JSON 解析失败:`, body.substring(0, 200));
    }
  }

  /**
   * 停止 MCP Server 进程或关闭远程 HTTP 会话。
   */
  async stop(): Promise<void> {
    this._ready = false;

    if (this.http) {
      try {
        await this.http.close();
      } catch {
        /* ignore */
      }
      this.http = null;
    }

    if (this.process) {
      const child = this.process;

      // stdio 规范以关闭 stdin/EOF 作为首选的可移植优雅退出信号。
      // notifications/cancelled 只能引用仍在执行的 requestId，不能用空参数代替 shutdown。
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(termTimer);
          clearTimeout(killTimer);
          resolve();
        };
        const termTimer = setTimeout(() => {
          if (!settled) {
            child.kill('SIGTERM');
          }
        }, 500);
        const killTimer = setTimeout(() => {
          if (!settled) {
            child.kill('SIGKILL');
            finish();
          }
        }, 5000);

        child.once('exit', finish);

        if (typeof child.exitCode === 'number' || child.signalCode != null) {
          finish();
          return;
        }

        try {
          if (child.stdin && !child.stdin.destroyed) {
            child.stdin.end();
          } else {
            child.kill('SIGTERM');
          }
        } catch {
          child.kill('SIGTERM');
        }
      });

      this.process = null;
    }

    // 清理待处理请求
    for (const [, pending] of this.pendingRequests) {
      clearTimeout(pending.timer);
      pending.reject(new Error('MCP client stopped'));
    }
    this.pendingRequests.clear();
  }

  get isReady(): boolean {
    return this._ready;
  }

  get name(): string {
    return this.serverName;
  }

  get cachedTools(): MCPToolDefinition[] {
    return this.tools;
  }
}
