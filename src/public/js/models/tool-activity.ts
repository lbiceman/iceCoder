import { t } from '../i18n.ts';

export interface ActivityTool {
  status?: string;
  resultTs?: number;
  callTs?: number;
  toolName: string;
  toolCallId?: string;
  detail?: string;
  target?: string;
}

type ToolArgs = Record<string, unknown>;
type DetailFormatter = (toolName: string, args: ToolArgs) => string;

export function clamp40(s: unknown) {
  if (!s) return '';
  const str = String(s);
  return str.length > 40 ? `${str.slice(0, 39)}…` : str;
}

function clamp24(s: unknown) {
  if (!s) return '';
  const str = String(s);
  return str.length > 24 ? `${str.slice(0, 23)}…` : str;
}

/** 路径过长时只留文件名，短路径原样保留。 */
export function shortPath(raw: unknown) {
  const s = String(raw || '').replace(/\\/g, '/').trim();
  if (!s) return '';
  if (s.length <= 32) return s;
  const base = s.slice(s.lastIndexOf('/') + 1);
  return base || clamp24(s);
}

function displayTarget(tool: ActivityTool) {
  const raw = String((tool && (tool.target || tool.detail)) || '').trim();
  if (!raw) return '';
  const name = (tool && tool.toolName) || '';
  if (name === 'run_command' || name === 'grep' || name === 'glob' || name === 'web_search' || name === 'fetch_url' || name === 'browser' || name === 'task') {
    return clamp40(raw);
  }
  return shortPath(raw);
}

export function toolStatusClass(status: string) {
  if (status === 'done' || status === 'success') return 'done';
  if (status === 'failed' || status === 'error') return 'failed';
  if (status === 'warn') return 'warn';
  if (status === 'interrupted') return 'interrupted';
  return 'running';
}

export function formatToolArgsPreview(toolName: string, args: ToolArgs, format?: DetailFormatter) {
  try {
    if (toolName === 'glob' || toolName === 'grep') {
      const searchPreview = clamp40(extractToolTarget(toolName, args));
      if (searchPreview) return searchPreview;
    }
    if (typeof format === 'function') {
      const formatted = format(toolName, args);
      if (formatted) return clamp40(formatted);
    }
    if (!args || typeof args !== 'object') return '';
    const common = args.path || args.file || args.command || args.query
      || args.pattern || args.url || args.description;
    if (common) return clamp40(common);
    return clamp40(JSON.stringify(args));
  } catch (_e) {
    return '';
  }
}

// 工具名 → 归类；供执行流轮次推导「本轮做了什么/为什么」。
const CONTEXT_READ_TOOLS: Readonly<Record<string, boolean>> = {
  read_file: true, file_info: true, notebook_read: true,
  parse_document: true, parse_pptx_deep: true, parse_doc_legacy: true,
  parse_xmind_deep: true, parse_xlsx_deep: true, open_file: true,
  read_image: true, image_read: true, xmind_parse: true, xlsx_parse: true,
  browse_directory: true, list_drives: true, diff_files: true,
};
const CONTEXT_WRITE_TOOLS: Readonly<Record<string, boolean>> = {
  write_file: true, append_file: true, edit_file: true,
  patch_file: true, batch_edit_file: true, fs_operation: true,
  apply_patch: true, undo_edit: true, create_file: true, multi_edit: true,
};
const CONTEXT_SEARCH_TOOLS: Readonly<Record<string, boolean>> = { glob: true, grep: true };

export function extractToolTarget(toolName: string, args: ToolArgs) {
  try {
    if (!args || typeof args !== 'object') return '';
    if (toolName === 'browser') return String(args.url || args.action || '');
    if (toolName === 'run_command') return String(args.command || '');
    if (Object.hasOwn(CONTEXT_SEARCH_TOOLS, toolName)) {
      const pattern = args.pattern || args.glob || args.query || '';
      const scope = args.path || args.directory || '';
      if (pattern && scope) return `${String(pattern)} · ${String(scope)}`;
      return String(pattern || scope || '');
    }
    const pathVal = args.path || args.file || args.filePath || args.filename;
    if (pathVal) return String(pathVal);
    return '';
  } catch (_e) {
    return '';
  }
}

function targetHint(tool: ActivityTool) {
  const shown = tool.target || tool.detail || '';
  return shown ? t('etl.targetHint', { text: clamp24(shown) }) : '';
}

function inferFsOperationIntent(tool: ActivityTool) {
  const detail = String(tool.detail || tool.target || '').toLowerCase();
  const hint = targetHint(tool);
  if (/\bdelete\b/.test(detail)) return t('etl.deletePath', { hint });
  if (/\b(mkdir|create_dir)\b/.test(detail)) return t('etl.mkdir', { hint });
  if (/\b(move|rename)\b/.test(detail)) return t('etl.move', { hint });
  if (/\bcopy\b/.test(detail)) return t('etl.copy', { hint });
  return t('etl.fsOp', { hint });
}

function inferMcpToolIntent(toolName: string) {
  if (!toolName.startsWith('mcp_')) return '';
  const parts = toolName.slice(4).split('_');
  if (parts.length >= 2) {
    return t('etl.callMcp', { name: parts[0] + '/' + parts.slice(1).join('_') });
  }
  return t('etl.callMcpExt', undefined);
}

export function inferToolIntent(tool: ActivityTool) {
  const name = tool.toolName || '';
  const target = displayTarget(tool);
  if (name === 'read_file' || name === 'open_file' || name === 'notebook_read' || name === 'file_info') {
    return target ? t('etl.readTarget', { target }) : t('etl.readFile', undefined);
  }
  if (name === 'read_image' || name === 'image_read') return target ? t('etl.readTarget', { target }) : t('etl.readImage', undefined);
  if (name === 'parse_document' || name === 'parse_doc_legacy' || name === 'parse_pptx_deep' || name === 'parse_xmind_deep' || name === 'xmind_parse' || name === 'parse_xlsx_deep' || name === 'xlsx_parse') {
    return target ? t('etl.parseTarget', { target }) : t('etl.parseFile', undefined);
  }
  if (name === 'diff_files') return target ? t('etl.diffTarget', { target }) : t('etl.diffFile', undefined);
  if (name === 'browse_directory' || name === 'list_drives') return target ? t('etl.browseTarget', { target }) : t('etl.browseDir', undefined);
  if (name === 'grep') return target ? t('etl.searchTarget', { target }) : t('etl.search', undefined);
  if (name === 'glob') return target ? t('etl.findTarget', { target }) : t('etl.findFiles', undefined);
  if (name === 'write_file' || name === 'create_file' || name === 'append_file') {
    return target ? t('etl.writeTarget', { target }) : t('etl.writeFile', undefined);
  }
  if (name === 'edit_file' || name === 'patch_file' || name === 'apply_patch' || name === 'batch_edit_file' || name === 'multi_edit') {
    return target ? t('etl.editTarget', { target }) : t('etl.editFile', undefined);
  }
  if (name === 'fs_operation') return inferFsOperationIntent(tool);
  if (name === 'undo_edit') return t('etl.undo', undefined);
  if (name === 'run_command') return target || t('etl.runCommand', undefined);
  if (name === 'browser' || name === 'fetch_url' || name === 'web_search') return target ? t('etl.queryTarget', { target }) : t('etl.queryWeb', undefined);
  if (name === 'git') return target ? `git ${target}` : 'git';
  if (name === 'task') return target ? t('etl.delegateTarget', { target }) : t('etl.delegate', undefined);
  if (name === 'env_info') return t('etl.env', undefined);
  const mcpIntent = inferMcpToolIntent(name);
  if (mcpIntent) return target ? `${mcpIntent} ${target}` : mcpIntent;
  if (Object.hasOwn(CONTEXT_READ_TOOLS, name)) return target ? t('etl.readTarget', { target }) : t('etl.readFile', undefined);
  if (Object.hasOwn(CONTEXT_SEARCH_TOOLS, name)) return target ? t('etl.searchTarget', { target }) : t('etl.search', undefined);
  if (Object.hasOwn(CONTEXT_WRITE_TOOLS, name)) return target ? t('etl.editTarget', { target }) : t('etl.editFile', undefined);
  return target ? `${humanizeToolName(name)} ${target}` : (name ? humanizeToolName(name) : t('etl.callTool', undefined));
}

export function humanizeToolName(toolName: string) {
  if (!toolName) return 'Tool';
  if (toolName === 'run_command') return 'Run Command';
  if (toolName === 'remember_project') return t('etl.rememberProject');
  if (toolName === 'read_file') return 'Read File';
  if (toolName === 'write_file' || toolName === 'edit_file') return 'Edit File';
  if (toolName === 'grep') return 'Grep';
  if (toolName === 'glob') return 'Glob';
  return toolName.replace(/_/g, ' ').replace(/\b\w/g, (c) =>  c.toUpperCase());
}

export function actionObjectText(tool: ActivityTool, count: number) {
  const target = displayTarget(tool);
  const text = target || inferToolIntent(tool);
  return count > 1 ? `${text} ×${count}` : text;
}


export function isWriteTool(name: string): boolean {
  return Object.hasOwn(CONTEXT_WRITE_TOOLS, name);
}

// 工具类别优先级和混合轮次的标题规则集中在这里，避免对每个类别重复过滤。
export function roundToolTitle(tools: readonly ActivityTool[]): string {
  if (!tools.length) return t('etl.planNext', undefined);
  if (tools.length === 1) return inferToolIntent(tools[0]);
  const categories = {
    write: { count: 0, first: null as ActivityTool | null, key: 'etl.editMany' },
    command: { count: 0, first: null as ActivityTool | null, key: 'etl.runMany' },
    read: { count: 0, first: null as ActivityTool | null, key: 'etl.readMany' },
    search: { count: 0, first: null as ActivityTool | null, key: 'etl.searchMany' },
  };
  for (const tool of tools) {
    const name = tool.toolName;
    const category = isWriteTool(name) ? categories.write
      : name === 'run_command' ? categories.command
      : Object.hasOwn(CONTEXT_READ_TOOLS, name) ? categories.read
      : Object.hasOwn(CONTEXT_SEARCH_TOOLS, name) ? categories.search : null;
    if (!category) continue;
    category.count++;
    category.first ??= tool;
  }
  for (const category of Object.values(categories)) {
    if (!category.first) continue;
    if (category.count === 1 || (category === categories.command && category.count < tools.length)) {
      return inferToolIntent(category.first);
    }
    return t(category.key, { n: category.count });
  }
  return '';
}

export function groupedRoundTools<T extends ActivityTool>(tools: readonly T[]) {
  const groups = new Map<string, { tool: T; count: number; ids: string[] }>();
  for (const tool of tools) {
    const key = actionObjectText(tool, 1);
    const group = groups.get(key) ?? { tool, count: 0, ids: [] as string[] };
    group.tool = tool;
    group.count++;
    if (tool.toolCallId) group.ids.push(tool.toolCallId);
    groups.set(key, group);
  }
  return Array.from(groups.values());
}
