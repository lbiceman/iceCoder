import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { promises as fs, accessSync, constants, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { CodeQuery, CodeResponse } from './code-intelligence.js';
import { symbolSearch } from './symbol-search.js';

const languages: Record<string, string> = {
  py: 'python', pyi: 'python', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin',
  c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', hpp: 'cpp', cs: 'csharp', rb: 'ruby',
  php: 'php', swift: 'swift', vue: 'vue', svelte: 'svelte', lua: 'lua', dart: 'dart',
  cxx:'cpp', hxx:'cpp', hh:'cpp', kts:'kotlin', sh:'shellscript', bash:'shellscript',
  yaml:'yaml', yml:'yaml', json:'json', html:'html', htm:'html', css:'css', scss:'scss', less:'less',
};

// Only the host environment selects an executable, never repository or model input.
const known:Record<string,string[]> = {
  python:['pylsp','pyright-langserver','basedpyright-langserver'], go:['gopls'], rust:['rust-analyzer'],
  c:['clangd'],cpp:['clangd'],lua:['lua-language-server'],swift:['sourcekit-lsp'],
  ruby:['ruby-lsp'],php:['intelephense'],vue:['vue-language-server'],svelte:['svelteserver'],
  dart:['dart'], shellscript:['bash-language-server'], yaml:['yaml-language-server'],
  json:['vscode-json-language-server'], html:['vscode-html-language-server'],
  css:['vscode-css-language-server'], scss:['vscode-css-language-server'], less:['vscode-css-language-server'],
};
export function findHostServer(language:string,root:string,searchPath = process.env.PATH ?? '') {
  if (process.env.ICE_LSP_AUTO === '0' || !Object.hasOwn(known,language)) return;
  for(const dir of searchPath.split(path.delimiter).slice(0,128)) {
    if(!path.isAbsolute(dir))continue;
    for(const name of known[language]) {
      try {
        const target=realpathSync.native(path.join(dir,name+(process.platform==='win32'?'.exe':'')));
        const rel=path.relative(root,target);
        if(!(path.isAbsolute(rel)||rel.startsWith('..'+path.sep))) continue;
        if(!statSync(target).isFile())continue;
        accessSync(target,constants.X_OK);
        if(name==='dart')return [target,'language-server','--protocol=lsp'];
        if(name==='bash-language-server')return [target,'start'];
        return [target,...(/langserver|language-server$|intelephense|svelteserver/.test(name) && name!=='lua-language-server'?['--stdio']:[])];
      } catch { /* Not installed in this host directory. */ }
    }
  }
}
function serverFor(file: string,root?:string) {
  const language = languages[path.extname(file).slice(1).toLowerCase()];
  if (!language) return;
  try {
    const config = JSON.parse(process.env.ICE_LSP_SERVERS || '{}');
    const cmd: unknown = Object.hasOwn(config,language) ? config[language] : root ? findHostServer(language,root) : undefined;
    if (Array.isArray(cmd) && cmd.length && cmd.every(s => typeof s === 'string') && path.isAbsolute(cmd[0])) {
      return { language, cmd: cmd as string[] };
    }
  } catch { /* Invalid host settings do not enable a server. */ }
}

export function supportsCodeQuery(file: string): boolean {
  const language = languages[path.extname(file).slice(1).toLowerCase()];
  return /\.[cm]?[tj]sx?$/i.test(file) || !!serverFor(file)
    || (process.env.ICE_LSP_AUTO!=='0' && Object.hasOwn(known,language));
}

interface Point { line: number; character: number }
interface Entry {
  name?: string; message?: string; code?: string | number; uri?: string; targetUri?: string;
  containerName?: string;
  range?: { start: Point }; selectionRange?: { start: Point }; targetSelectionRange?: { start: Point };
  location?: Entry; children?: Entry[];
}

/** Resolve an exact declaration in the already-open document and use its
 * selectionRange for navigation. Never guess between overloads or files. */
function symbolPosition(outline: Entry[], file: string, query: string, lines: string[]): Point {
  const matches = new Map<string, Point>();
  const wanted = query.replaceAll('::','.');
  const pending = outline.map(item => ({item,parent:''}));
  while (pending.length) {
    const {item,parent} = pending.pop()!;
    const entry = item.location ?? item;
    if (entry.uri) {
      try { if (path.relative(file, fileURLToPath(entry.uri))) continue; }
      catch { continue; }
    }
    const qualified = [item.containerName || parent,item.name].filter(Boolean).join('.');
    for (const child of item.children ?? []) pending.push({item:child,parent:qualified});
    if (qualified !== wanted && item.name !== wanted) continue;
    const point = (entry.selectionRange ?? entry.range)?.start;
    if (!point || !Number.isInteger(point.line) || !Number.isInteger(point.character)) continue;
    const line = lines[point.line];
    if (!line || point.character < 0 || point.character >= line.length) continue;
    // Flat SymbolInformation can point to the whole statement. Prefer the
    // identifier on that line rather than querying the declaration keyword.
    if (!entry.selectionRange && item.name) {
      const character = line.indexOf(item.name,point.character);
      if (character < 0) continue;
      matches.set(point.line + ':' + character,{line:point.line,character});
    } else matches.set(point.line + ':' + point.character,point);
  }
  if (matches.size !== 1) throw new Error('Expected one exact document symbol. Qualify the name or provide line and column.');
  return [...matches.values()][0];
}

function format(root: string, uri: string, request: CodeQuery, entries: Entry[], language: string): CodeResponse {
  const rows: string[] = [];
  const locations: CodeResponse['locations'] = [];
  const seen = new Set<string>();
  const limit = Math.min(100, Math.max(1, Number(request.limit) || 40));
  let total = 0;
  const add = (item: Entry) => {
    const at = item.location || item;
    const target = at.uri || at.targetUri || uri;
    if (!target.startsWith('file:')) return;
    const rel = path.relative(root, fileURLToPath(target));
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel) || /(^|[\\/])(?:node_modules|\.git)[\\/]/.test(rel)) return;
    const start = (at.selectionRange || at.targetSelectionRange || at.range)?.start;
    const label = item.message ?? item.name ?? '';
    if (start && !item.children?.length) {
      const key = JSON.stringify([rel,start.line,start.character,item.code,label]);
      if (seen.has(key)) return;
      seen.add(key);
    }
    if (start && total < limit) locations.push({
      path: rel.split(path.sep).join('/'), line: start.line + 1, column: start.character + 1, label: label.slice(0, 140),
    });
    if (++total <= limit) rows.push([
      rel.split(path.sep).join('/') + (start ? ':' + (start.line + 1) + ':' + (start.character + 1) : ''),
      item.code, label.replace(/\s+/g, ' '),
    ].filter(v => v !== undefined && v !== '').join(' ').slice(0, 480));
    item.children?.forEach(add);
  };
  entries.forEach(add);
  return { rows, locations, total, truncated: total > rows.length, project: language + ' · LSP' };
}

let active = 0;

/** Fresh stdio session per query. No edit, install or execute-command methods. */
export async function inspectWithLsp(root: string, file: string, request: CodeQuery, signal?: AbortSignal) {
  const server = serverFor(file,root);
  if (!server) throw new Error('No language server configured for this extension. Use grep or configure ICE_LSP_SERVERS.');
  const { language, cmd } = server;
  const text = await fs.readFile(file, 'utf8');
  const position = { line: Number(request.line) - 1, character: Number(request.column) - 1 };
  const byName = request.action !== 'diagnostics' && request.action !== 'symbols' &&
    request.line == null && request.column == null && request.query?.trim();
  if (!byName && request.action !== 'diagnostics' && request.action !== 'symbols') {
    const line = text.split(/\r?\n/)[position.line];
    if (!line || !Number.isInteger(position.character) || position.character < 0 || position.character >= line.length) {
      throw new Error('Use a valid 1-based line and column on the target identifier.');
    }
  }
  const rpc: typeof import('vscode-jsonrpc/node.js') = createRequire(import.meta.url)('vscode-jsonrpc/node.js');
  signal?.throwIfAborted();
  if (active >= 2) throw new Error('Language services are busy. Retry shortly.');
  const child = spawn(cmd[0], cmd.slice(1), { cwd: root, windowsHide: true, shell: false, stdio: 'pipe' });
  child.stderr.resume();
  const connection = rpc.createMessageConnection(child.stdout, child.stdin);
  active++;
  const uri = pathToFileURL(file).href, rootUri = pathToFileURL(root).href;
  const workspaceFolders = [{ uri: rootUri, name: path.basename(root) }];
  let abort: () => void;
  let timer: NodeJS.Timeout;
  let settle: NodeJS.Timeout | undefined;
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(new Error('Query cancelled.'));
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => reject(new Error('Language server timed out without a result.')), 25000);
    child.once('error', reject);
    child.once('exit', () => reject(new Error('Language server exited before returning a result.')));
    connection.onClose(() => reject(new Error('Language server disconnected.')));
  });
  const published = new Promise<Entry[]>(resolve => {
    connection.onNotification('textDocument/publishDiagnostics', (event: { uri: string; diagnostics: Entry[] }) => {
      if (!Array.isArray(event.diagnostics)) return;
      // Windows servers may encode the drive colon and normalize its case.
      try { if (path.relative(file, fileURLToPath(event.uri))) return; }
      catch { return; }
      clearTimeout(settle);
      settle = setTimeout(() => resolve(event.diagnostics), 350);
    });
  });
  connection.onRequest('workspace/configuration', (params: { items: unknown[] }) => params.items.map(() => null));
  connection.onRequest('workspace/workspaceFolders', () => workspaceFolders);
  connection.onRequest('workspace/applyEdit', () => ({ applied: false }));
  connection.listen();

  async function run() {
    const init = await connection.sendRequest<{ capabilities: {
      diagnosticProvider?: unknown; workspaceSymbolProvider?: unknown; documentSymbolProvider?: unknown;
    } }>('initialize', {
      processId: process.pid, rootUri, workspaceFolders,
      capabilities: { workspace: { workspaceFolders: true, configuration: true }, general: { positionEncodings: ['utf-16'] },
        textDocument:{callHierarchy:{dynamicRegistration:false},documentSymbol:{hierarchicalDocumentSymbolSupport:true}} },
    });
    await connection.sendNotification('initialized', {});
    await connection.sendNotification('workspace/didChangeConfiguration', { settings: {} });
    await connection.sendNotification('textDocument/didOpen', { textDocument: { uri, languageId: language, version: 1, text } });
    const textDocument = { uri };
    const action = request.action;
    if (byName) {
      const outline = await connection.sendRequest<Entry[] | null>('textDocument/documentSymbol',{textDocument});
      Object.assign(position,symbolPosition(outline ?? [], file, byName, text.split(/\r?\n/)));
    }
    if (action === 'diagnostics') {
      const items = init.capabilities.diagnosticProvider
        ? (await connection.sendRequest<{ items: Entry[] }>('textDocument/diagnostic', { textDocument })).items
        : await published;
      return format(root, uri, request, items, language);
    }
    if (action === 'hover') {
      type Part = string | { value: string };
      const hover = await connection.sendRequest<{ contents: Part | Part[] } | null>('textDocument/hover', { textDocument, position });
      const message = [hover?.contents ?? ''].flat().map(c => typeof c === 'string' ? c : c.value).join(' ');
      return format(root, uri, request, message ? [{ message, range: { start: position } }] : [], language);
    }
    if(action==='callers'||action==='callees'){
      const targets=await connection.sendRequest<Entry[]|null>('textDocument/prepareCallHierarchy',{textDocument,position});
      const entries:Entry[]=[];
      for(const item of targets?.slice(0,5)??[]){
        const inbound=action==='callers';
        const hits=await connection.sendRequest<Array<{from:Entry;to:Entry}>|null>(
          inbound?'callHierarchy/incomingCalls':'callHierarchy/outgoingCalls',{item});
        for(const hit of hits??[])entries.push(inbound?hit.from:hit.to);
      }
      return format(root,uri,request,entries,language);
    }
    if(action==='impact'){
      const locations=await connection.sendRequest<Entry[]|null>('textDocument/references',
        {textDocument,position,context:{includeDeclaration:true}});
      const counts=new Map<string,{first:Entry;count:number}>();
      const references = new Set<string>();
      for(const point of locations??[]){
        if(!point.uri)continue;
        const start = point.range?.start;
        const key = JSON.stringify([point.uri,start?.line,start?.character]);
        if (start && references.has(key)) continue;
        references.add(key);
        const group=counts.get(point.uri)??{first:point,count:0};
        group.count++;
        counts.set(point.uri,group);
      }
      return format(root,uri,request,[...counts.values()].sort((a,b)=>b.count-a.count)
        .map(g=>({...g.first,name:'references='+g.count})),language);
    }
    if (action === 'symbols' && request.query) {
      const caps = init.capabilities;
      const {member,container,needle,score} = symbolSearch(request.query);
      const rank = (s:Entry) => score(s.name ?? '',(s.location?.uri ?? s.uri ?? uri) === uri);
      const sort = (entries:Entry[]) => entries.sort((a,b)=>rank(b)-rank(a));
      if (caps.workspaceSymbolProvider || !caps.documentSymbolProvider) {
        try {
          const symbols = await connection.sendRequest<Entry[] | null>('workspace/symbol', {query:member});
          const hits = (symbols ?? []).filter(s => !container || s.containerName === container);
          const result = format(root,uri,request,sort(hits),language);
          if (result.total || !caps.documentSymbolProvider) return result;
        } catch (err) {
          if ((err as {code?:number}).code !== -32601) throw err;
        }
      }
      // DocumentSymbol is a tree. Keep matching children of unmatched parents
      // and count only matches before applying the caller's result limit.
      const outline = await connection.sendRequest<Entry[] | null>('textDocument/documentSymbol', {textDocument});
      const matches: Entry[] = [];
      const pending = (outline ?? []).map(item=>({item,parent:''})).reverse();
      while (pending.length) {
        const {item,parent} = pending.pop()!;
        const {children, ...symbol} = item;
        const owner = symbol.containerName || parent;
        if ((!container || owner === container) && symbol.name?.toLowerCase().includes(needle)) matches.push(symbol);
        const qualified = [owner,symbol.name].filter(Boolean).join('.');
        if (children) for (let i=children.length-1;i>=0;i--) pending.push({item:children[i],parent:qualified});
      }
      return format(root, uri, request, sort(matches), language + ' · document only');
    }
    const method = action === 'symbols' ? 'textDocument/documentSymbol'
      : 'textDocument/' + (action === 'implementations' ? 'implementation' : action);
    const params = action === 'symbols' ? { textDocument }
      : { textDocument, position, ...(action === 'references' ? { context: { includeDeclaration: true } } : {}) };
    const result = await connection.sendRequest<Entry | Entry[] | null>(method, params);
    return format(root, uri, request, result ? [result].flat() : [], language);
  }
  try {
    return await Promise.race([run(), interrupted]);
  } finally {
    clearTimeout(timer!);
    clearTimeout(settle);
    signal?.removeEventListener('abort', abort!);
    active--;
    connection.dispose();
    child.kill();
  }
}
