import { getLocale } from '../i18n.ts';

const label = (zh: string, en: string) => getLocale() === 'en' ? en : zh;
const format = 'icecoder.mcp.v1';
const keys = ['enabled_tools','disabled_tools','toolAliases'] as const;
const pinned = /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)@(\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?)$/i;
type Data = Record<string, unknown>;

function object(value: unknown): value is Data {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parse(text: string) {
  if (text.length > 65536) throw Error(label('配置包不能超过 64K 字符','Maximum package size is 64K characters'));
  const value = JSON.parse(text);
  if (!object(value)) throw Error(label('需要 JSON 对象','Expected a JSON object'));
  return value;
}

function policy(data: Data) {
  const out: Data = {};
  const list = (v: unknown) => Array.isArray(v) && v.every(s => typeof s === 'string' && s.trim() && s.trim() === s && s.length <= 256);
  for (const key of keys) {
    const value = data[key];
    if (value === undefined) continue;
    if (key === 'toolAliases' ? !object(value) || Object.entries(value).some(([k,v]) => !k.trim() || !list(v)) : !list(value)) {
      throw Error(label('无效的工具策略字段 ', 'Invalid tool policy field ') + key);
    }
    out[key] = value;
  }
  return out;
}

function packageName(data: Data): string | undefined {
  if (data.command !== 'npx' || !Array.isArray(data.args)) return;
  const args = data.args;
  const spec = args[0] === '-y' || args[0] === '--yes' ? args[1] : args[0];
  return typeof spec === 'string' && pinned.test(spec) ? spec : undefined;
}

function preview(data: Data, input: Data, draft: boolean) {
  if (input.format !== format || Object.keys(input).some(k => !['format', 'package', ...keys].includes(k))) {
    throw Error(label('只接受 icecoder.mcp.v1 格式的包名与工具策略','Expected an icecoder.mcp.v1 package and tool policy'));
  }
  const changes = policy(input);
  const spec = input.package;
  if (spec !== undefined) {
    if (typeof spec !== 'string' || !pinned.test(spec)) throw Error(label('请指定准确的 npm 版本','Pin an exact npm version'));
    const old = packageName(data);
    if (!draft && (!old || old.match(pinned)?.[1] !== spec.match(pinned)?.[1])) {
      throw Error(label('只能更新同名且已锁定版本的 npx 包。请在新增服务中导入其他包。','Only update the same pinned package. Add a server for other packages.'));
    }
    if (draft) data = { command: 'npx', args: ['-y',spec] };
    else {
      const args = [...data.args as string[]];
      args[args[0] === old ? 0 : 1] = spec;
      data = { ...data, args };
    }
  } else if (!Object.keys(changes).length) {
    throw Error(label('没有可导入的工具策略','No tool policy to import'));
  }
  // Importing is a draft edit. Never carry forward approval on an extension change.
  return { ...data, ...changes, disabled: true, autoApprove: [] };
}

export function bindMcpPackage(root: HTMLElement, draft: boolean) {
  const editor = root.querySelector<HTMLTextAreaElement>('#mcp-config-editor');
  if (!editor) return;
  const group = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = label('导入、更新或导出扩展','Import, update or export extension');
  const help = document.createElement('p');
  help.textContent = label('仅分享工具别名、启用与禁用列表、锁定版本的 npx 包名。导入后先核对 JSON，再保存。服务将停用并清空自动批准。','Only tool aliases, lists and pinned npx package names are shared. Review JSON before saving. Imports disable the server and reset automatic approvals.');
  const text = document.createElement('textarea');
  text.className = 'mcp-config-editor';
  text.rows = 5;
  text.spellcheck = false;
  text.placeholder = '{"format":"icecoder.mcp.v1","toolAliases":{"get_file_info":["文件属性"]}}';
  text.setAttribute('aria-label', label('扩展配置包','Extension package'));
  const status = document.createElement('p');
  status.setAttribute('role','status');
  const make = (caption: string, action: () => void) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'skills-btn';
    button.textContent = caption;
    button.onclick = () => {
      try { action(); } catch (error) {
        status.textContent = error instanceof SyntaxError ? label('请检查 JSON 格式','Check JSON syntax') : (error as Error).message;
      }
    };
    return button;
  };
  const share = make(label('生成分享文本','Generate package'), () => {
    const data = parse(editor.value);
    const spec = packageName(data);
    const fields = policy(data);
    if (!spec && !Object.keys(fields).length) throw Error(label('此配置没有工具策略或锁定版本的 npx 包。','No tool policy or pinned npx package to export.'));
    text.value = JSON.stringify({ format, package: spec, ...fields }, null, 2);
    text.select();
    status.textContent = label('已选中分享文本，复制前请检查别名。','Package selected. Review aliases before copying.');
  });
  const apply = make(label('预览到编辑器','Preview in editor'), () => {
    const data = parse(editor.value);
    const next = preview(data, parse(text.value), draft);
    editor.value = JSON.stringify(next, null, 2);
    editor.dispatchEvent(new Event('input', {bubbles:true}));
    status.textContent = label('待保存 · ', 'Unsaved · ') + (packageName(data) ?? '') + (packageName(next) ? ' → ' + packageName(next) : label('工具策略','Tool policy'));
  });
  group.append(summary,help,text,share,apply,status);
  editor.before(group);
  const hint = document.createElement('p');
  hint.textContent = label('远端授权可在 JSON 填写 "bearerTokenEnv": "ICE_MCP_DEMO_TOKEN"。在服务端设置对应环境变量，重启后生效。','For remote authorization use "bearerTokenEnv": "ICE_MCP_DEMO_TOKEN". Set it on the host and restart.');
  editor.after(hint);
}
