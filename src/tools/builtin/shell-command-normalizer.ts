/**
 * run_command 命令预处理：提取 leading cd、修正 Windows 路径引号、Unix→Windows 命令映射。
 */

import path from 'node:path';

import { parseLeadingCdCommand } from '../shell-cd-parser.js';

export interface NormalizeRunCommandOptions {
  workDir: string;
}

export interface NormalizedRunCommand {
  command: string;
  cwd: string;
  fixes: string[];
}

/** Translate only leading ls flags understood by dir. Preserve the rest of the shell line. */
export function windowsDirectoryListing(command: string): string {
  const match = /^\s*[lL][sS](?=\s|$|[|&>])((?:\s+-[laAh1R]+(?=\s|$|[|&>]))*)/.exec(command);
  if (!match) return command;
  const flags = match[1];
  const switches = [
    /[aA]/.test(flags) ? ' /a' : '',
    flags.includes('1') ? ' /b' : '',
    flags.includes('R') ? ' /s' : '',
  ].join('');
  // cmd treats forward slashes in a bare directory argument as switches.
  const rest = command.slice(match[0].length).replace(
    /^(?:[ \t]+(?:[.\p{L}\p{N}_-][.\p{L}\p{N}_/*?-]*|"[^"\r\n]*")(?=\s|$|[|&>]))+/u,
    paths => paths.replaceAll('/', '\\'),
  );
  return 'dir' + switches + rest;
}

/** Windows cmd 下常见 Unix 命令 → 可执行替代。 */
function rewriteUnixCommandsForWindows(command: string): { command: string; fixes: string[] } {
  const fixes: string[] = [];
  let out = command;

  const listing = windowsDirectoryListing(out);
  if (listing !== out) {
    out = listing;
    fixes.push('ls→dir');
  }

  if (/\bgrep\s+-r\b/i.test(out)) {
    out = out.replace(/\bgrep\s+-r\b/gi, 'findstr /s /i');
    fixes.push('grep -r→findstr /s /i');
  } else if (/\bgrep\b/i.test(out)) {
    out = out.replace(/\bgrep\b/gi, 'findstr /i');
    fixes.push('grep→findstr /i');
  }

  if (/^\s*rm\s+-rf\b/i.test(out)) {
    out = out.replace(/^\s*rm\s+-rf\b/i, 'rmdir /s /q');
    fixes.push('rm -rf→rmdir /s /q');
  }

  return { command: out, fixes };
}

export function normalizeRunCommand(
  rawCommand: string,
  options: NormalizeRunCommandOptions,
): NormalizedRunCommand {
  const workDir = path.resolve(options.workDir);
  const trimmed = rawCommand.trim();
  if (!trimmed) {
    return { command: trimmed, cwd: workDir, fixes: [] };
  }

  const parsed = parseLeadingCdCommand(trimmed);
  if (!parsed) {
    if (process.platform === 'win32') {
      const win = rewriteUnixCommandsForWindows(trimmed);
      return { command: win.command, cwd: workDir, fixes: win.fixes };
    }
    return { command: trimmed, cwd: workDir, fixes: [] };
  }

  const fixes: string[] = [];
  if (parsed.quotedPath) {
    fixes.push('removed quotes from cd path');
  }
  fixes.push(`extracted cd → cwd=${parsed.cdPath}`);

  let remainder = parsed.remainder;
  if (process.platform === 'win32') {
    const win = rewriteUnixCommandsForWindows(remainder);
    remainder = win.command;
    fixes.push(...win.fixes);
  }

  return {
    command: remainder,
    cwd: path.resolve(workDir, parsed.cdPath),
    fixes,
  };
}

export function formatNormalizedCommandOutput(fixes: string[], output: string): string {
  if (fixes.length === 0) return output;
  return `[auto-fix] ${fixes.join('; ')}\n\n${output}`;
}
