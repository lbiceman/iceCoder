/**
 * 将 MCP 运行时状态注入 Harness 动态上下文，避免技能引用 mcp_* 工具时模型误判「未配置」。
 */

import { shouldDeferMcp } from './tool-discovery.js';
import type { ToolDefinition } from '../llm/types.js';
import type { MCPManager } from './mcp-manager.js';
import {
  formatMcpBackendRuntimeNote,
  isBrowserExtensionMcp,
} from './mcp-backend-session.js';

function sanitizeRuntimeName(value: string): string {
  return value.replace(/[\r\n<>`]/g, '_').slice(0, 120);
}

function sanitizeRuntimeError(value: string | undefined): string {
  return (value ?? 'unknown error')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[<>]/g, '')
    .slice(0, 500);
}

export function buildMcpRuntimeContext(
  mcpManager: MCPManager | undefined,
  registeredTools: readonly (string | ToolDefinition)[],
): Record<string, string> {
  if (!mcpManager) return {};

  const infos = mcpManager.getServerInfos();
  if (infos.length === 0) return {};

  const mcpToolNames = registeredTools.map(t => typeof t === 'string' ? t : t.name)
    .filter(name => name.startsWith('mcp_'));
  const offered = new Set(mcpToolNames);
  const deferred = shouldDeferMcp(registeredTools);
  const serverLines = infos.map((s) => {
    const serverName = sanitizeRuntimeName(s.name);
    const err = s.error ? ` — ${sanitizeRuntimeError(s.error)}` : '';
    const visible = s.tools.filter(t => offered.has(`mcp_${s.name}_${t.name}`));
    if (s.status === 'ready' && visible.length > 0) {
      const names = deferred ? "search_mcp_tools" : visible
        .map((t) => `mcp_${serverName}_${sanitizeRuntimeName(t.name)}`)
        .join(', ');
      const backendNote = formatMcpBackendRuntimeNote({
        kind: s.backendKind === 'browser_extension' ? 'browser_extension' : 'none',
        session: s.backendSession ?? 'unknown',
      });
      if (backendNote) {
        return `- ${serverName}: ready (process${backendNote}) (${visible.length} tools) → ${names}`;
      }
      return `- ${serverName}: ready (${visible.length} tools) → ${names}`;
    }
    return `- ${serverName}: ${s.status}${err}`;
  });

  const out: Record<string, string> = {
    mcpServers: [
      deferred ? 'Use search_mcp_tools per intent. Select a listed server when its purpose is clear. For non-English requests add English action + object in alternatives. Run independent reads together. When results cover the request, answer immediately without further lookups.' :
      'Configured MCP servers and registered tool names for this turn (call listed mcp_* tools directly when status is ready).',
      'ready = MCP process is up, not that every backend session is attached.',
      ...serverLines,
    ].join('\n'),
  };

  if (mcpToolNames.length > 0) {
    out.mcpToolsAvailableThisTurn = deferred
      ? `${mcpToolNames.length} MCP tools available via search_mcp_tools.`
      : mcpToolNames.join(', ');
  } else {
    out.mcpToolsAvailableThisTurn =
      '(none registered this turn — check ~/.iceCoder/mcp.json; on desktop, npx-based servers need bundled deps or system Node.js; run GET /api/mcp for status)';
  }

  const hasBrowserExt = infos.some((s) =>
    s.backendKind === 'browser_extension'
    || isBrowserExtensionMcp(s.name, s.tools.map((t) => t.name)),
  );
  const hasDetachedBrowser = infos.some((s) =>
    s.backendKind === 'browser_extension' && s.backendSession === 'detached',
  );
  if (mcpToolNames.length > 0 || hasBrowserExt || infos.some((s) => s.status === 'error')) {
    // 中文说明：重试提示只描述本轮服务器状态，不点名用户配置的具体 MCP。
    const hints: string[] = [];
    if (hasDetachedBrowser) {
      hints.push(
        'A listed browser-extension MCP is ready but its browser session is detached. Do not claim the server is unconfigured or switch to another server while this one stays ready.',
      );
    }
    if (mcpToolNames.length > 0) {
      hints.push(
        'For a transient read failure on a ready server, retry the same tool once. For writes with uncertain outcomes, verify state before retrying. Never repeat an unverified write.',
      );
    }
    if (hasBrowserExt) {
      hints.push(
        'If the error says the browser extension is not connected, ask the user to attach the extension before continuing.',
      );
    }
    if (infos.some((s) => s.status === 'error')) {
      hints.push('If a server status is error, use the error on that server. Do not invent a replacement server.');
    }
    out.mcpRetryHint = hints.join(' ');
  }

  const failed = infos.filter((s) => s.status === 'error');
  if (failed.length > 0) {
    out.mcpFailures = failed
      .map((s) => `${sanitizeRuntimeName(s.name)}: ${sanitizeRuntimeError(s.error)}`)
      .join('; ');
  }

  return out;
}
