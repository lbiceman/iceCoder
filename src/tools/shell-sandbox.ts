/** Non-optional safety checks. Process isolation lives in sandbox/launch.ts. */
import { analyzeShellHostSafety } from './shell-host-guard.js';
import { collectExpandedShellCommands } from './shell-command-parser.js';

export const SHELL_HARD_BLOCK_PATTERNS: ReadonlyArray<{
  label: string;
  re: RegExp;
}> = [
  {
    label: 'rm_recursive_force_root',
    re: /(?:^|[;&|]\s*)(?:sudo\s+)?rm\s+(?=[^;&|\r\n]*?(?:-(?!-)[^\s;&|]*r[^\s;&|]*|--recursive)(?:\s|$))(?=[^;&|\r\n]*?(?:-(?!-)[^\s;&|]*f[^\s;&|]*|--force)(?:\s|$))(?:--?[^\s;&|]+\s+)*(?:--\s+)?["']?\/(?:\*+)?["']?(?=\s*(?:$|[;&|\r\n]))/i,
  },
  {
    label: 'format_drive',
    re: /(?:^|[;&|]\s*)format(?:\.com)?\s+[a-z]:(?:\s|$)/i,
  },
];

export interface ShellSandboxResult {
  blocked: boolean;
  message?: string;
  matchLabel?: string;
  reason?: 'hard_block' | 'host_kill';
}

/** 去掉成对分组括号，避免 `(rm -rf /)` 一类包装绕过锚定 hard block。 */
function unwrapShellGrouping(segment: string): string {
  let current = segment.trim();
  for (let i = 0; i < 4; i++) {
    if (
      (current.startsWith('(') && current.endsWith(')'))
      || (current.startsWith('{') && current.endsWith('}'))
      || (current.startsWith('[') && current.endsWith(']'))
    ) {
      current = current.slice(1, -1).trim();
      continue;
    }
    break;
  }
  return current.replace(/^[(\[{]+\s*/, '');
}

export function findShellHardBlockMatch(
  command: string,
): { matched: boolean; label?: string } {
  for (const segment of collectExpandedShellCommands(command)) {
    const candidates = [segment, unwrapShellGrouping(segment)];
    for (const candidate of candidates) {
      for (const pattern of SHELL_HARD_BLOCK_PATTERNS) {
        if (pattern.re.test(candidate)) {
          return { matched: true, label: pattern.label };
        }
      }
    }
  }
  return { matched: false };
}

/**
 * 分析 run_command 是否应被沙箱拦截。
 */
export function analyzeShellSandbox(
  command: string,
  options?: { workDir?: string },
): ShellSandboxResult {
  const trimmed = command.trim();
  if (!trimmed) return { blocked: false };

  const hardBlock = findShellHardBlockMatch(trimmed);
  if (hardBlock.matched) {
    return {
      blocked: true,
      reason: 'hard_block',
      matchLabel: hardBlock.label,
      message: `[Sandbox / Hard Block] Catastrophic command rejected (${hardBlock.label}).`,
    };
  }

  // 整条先查一遍：按 `|` 拆段后，`Get-Process node | Stop-Process` 这类管道写法会被拆散。
  for (const segment of [trimmed, ...collectExpandedShellCommands(trimmed)]) {
    const hostResult = analyzeShellHostSafety(segment, { workDir: options?.workDir });
    if (hostResult.blocked) {
      return {
        blocked: true,
        reason: 'host_kill',
        matchLabel: hostResult.matchLabel,
        message: hostResult.message,
      };
    }
  }

  return { blocked: false };
}
