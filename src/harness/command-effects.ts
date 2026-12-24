import { splitShellCommandSegments, tokenizeShellCommand } from '../tools/shell-command-parser.js';

function looksLikePathToken(raw: string): boolean {
  const t = raw.trim().replace(/^['"]|['"]$/g, '');
  if (!t || t.length > 260) return false;
  if (/^(?:-|\/|con|nul|null|true|false|\d+)$/i.test(t)) return false;
  if (t.includes('*') || t.includes('?')) return false;
  if (t === '&1' || t === '&2') return false;
  return /[\w.-]+\.\w{1,12}$/.test(t) || /[\\/]/.test(t) || /^[\w.-]+$/.test(t);
}

function normalizeCommandPath(raw: string): string | null {
  const t = raw.trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/');
  if (!looksLikePathToken(t)) return null;
  return t.replace(/^\/+/, '');
}

/** 从 shell 命令里抽出很可能被写入/删除的路径（重定向、rm/cp/mv、PowerShell）。 */
export function extractLikelyWritePathsFromCommand(command: string): string[] {
  if (!command?.trim()) return [];
  const paths = new Set<string>();
  const add = (raw: string | undefined) => {
    if (!raw) return;
    const normalized = normalizeCommandPath(raw);
    if (normalized) paths.add(normalized);
  };

  const redir = /(?:^|[\s])(?:\d*)>>?\s*(?!\&)(['"][^'"]+['"]|[^\s&|<>]+)/g;
  let match: RegExpExecArray | null;
  while ((match = redir.exec(command))) add(match[1]);

  const tee = /\btee(?:\s+-a)?\s+(['"][^'"]+['"]|[^\s&|<>]+)/gi;
  while ((match = tee.exec(command))) add(match[1]);

  const rm = /\b(?:rm|del|remove-item)\b(?:\s+-\w+)+\s+|\b(?:rm|del|Remove-Item)\b\s+/i;
  if (rm.test(command)) {
    const after = command.replace(/^[\s\S]*?\b(?:rm|del|Remove-Item)\b/i, '');
    for (const token of after.split(/\s+/)) {
      if (token.startsWith('-')) continue;
      add(token);
      break;
    }
  }

  const copyMove = /\b(?:cp|mv|copy|move|Copy-Item|Move-Item)\b/i;
  if (copyMove.test(command)) {
    const tokens = command.split(/\s+/).filter((t) => t && !t.startsWith('-') && !copyMove.test(t));
    add(tokens[tokens.length - 1]);
  }

  const filePathFlag = /(?:-FilePath|-Path|-LiteralPath)\s+(['"][^'"]+['"]|[^\s]+)/gi;
  while ((match = filePathFlag.exec(command))) add(match[1]);

  const touch = /\b(?:touch|New-Item)\b[\s\S]*?\s+(['"][^'"]+['"]|[^\s&|<>]+)\s*$/i;
  const touchMatch = command.match(touch);
  if (touchMatch) add(touchMatch[1]);

  return [...paths];
}

/**
 * 只打印、不写文件的命令。`.git` 不在清单里，只动 `.git` 的 git 子命令也算。
 * 不认识的命令一律不算，交给前后清单对比。
 */
const READ_ONLY_EXECUTABLES = new Set([
  'ls', 'dir', 'pwd', 'cd', 'cat', 'type', 'head', 'tail', 'wc', 'echo', 'stat', 'file', 'du', 'df',
  'which', 'where', 'whoami', 'hostname', 'uname', 'printenv',
  'rg', 'grep', 'egrep', 'fgrep', 'findstr', 'find', 'tree',
  'get-childitem', 'gci', 'get-content', 'gc', 'get-item', 'gi', 'get-location', 'gl',
  'select-string', 'sls', 'test-path', 'resolve-path', 'get-command', 'gcm', 'measure-object', 'measure',
]);

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status', 'log', 'diff', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'blame', 'grep',
  'describe', 'shortlog', 'cat-file', 'branch', 'tag', 'remote',
]);

const VERSION_PROBE_EXECUTABLES = new Set([
  'node', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'deno', 'python', 'python3', 'py', 'pip', 'pip3',
  'tsc', 'java', 'go', 'cargo', 'rustc', 'dotnet', 'git',
]);

/** 这些参数会让本来只读的命令写文件或执行别的程序。 */
const WRITING_ARGS: Record<string, RegExp> = {
  find: /^-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/i,
  rg: /^--pre(?:=|$)/,
  tree: /^-o$/,
  git: /^(?:--output(?:=|$)|--ext-diff$|-O|--open-files-in-pager)/,
};

function executableName(token: string): string {
  const base = token.replace(/\\/g, '/').split('/').pop() ?? '';
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
}

function gitSubcommand(args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-C') {
      i++;
      continue;
    }
    if (arg === '--no-pager' || arg === '-P' || /^--(?:git-dir|work-tree)=/.test(arg)) continue;
    if (arg.startsWith('-')) return null;
    return arg.toLowerCase();
  }
  return null;
}

function isReadOnlySegment(segment: string): boolean {
  const tokens = tokenizeShellCommand(segment).map(t => t.value);
  if (tokens.length === 0) return true;
  if (tokens[0].includes('=')) return false;
  const exe = executableName(tokens[0]);
  const args = tokens.slice(1);
  if (
    VERSION_PROBE_EXECUTABLES.has(exe)
    && args.length === 1
    && ['--version', '-v', '-V'].includes(args[0])
  ) {
    return true;
  }
  const writing = WRITING_ARGS[exe];
  if (writing && args.some(arg => writing.test(arg))) return false;
  if (exe === 'git') {
    const sub = gitSubcommand(args);
    return sub !== null && READ_ONLY_GIT_SUBCOMMANDS.has(sub);
  }
  return READ_ONLY_EXECUTABLES.has(exe);
}

/** 命令能确定不改工作区文件时返回 true；拿不准一律 false。 */
export function isWorkspaceReadOnlyShellCommand(command: string): boolean {
  if (!command?.trim()) return false;
  if (command.includes('`') || command.includes('$(')) return false;
  const withoutHarmlessRedirects = command
    .replace(/\s*\d?>&\d/g, ' ')
    .replace(/\s*\d?>\s*(?:nul|\/dev\/null|\$null)(?=\s|$|[;&|])/gi, ' ');
  if (/[<>]/.test(withoutHarmlessRedirects)) return false;
  return splitShellCommandSegments(withoutHarmlessRedirects).every(isReadOnlySegment);
}
export function isShellWorkspaceTouchTool(
  toolName: string,
  args: Record<string, unknown> | undefined,
): boolean {
  if (!args || typeof args !== 'object') return false;
  if (toolName === 'shell_exec') {
    return typeof (args.command ?? args.cmd) === 'string';
  }
  if (toolName !== 'run_command') return false;
  const action = String(args.action || '').toLowerCase();
  if (action === 'check' || action === 'list' || action === 'stop') return false;
  return true;
}
