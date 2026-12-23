/**
 * Dedicated TypeScript language service. Reuse parsed source files across queries;
 * synchronous compiler APIs never run on the HTTP or Harness event loop.
 */
import ts from 'typescript';
import path from 'node:path';
import { statSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import type { CodeQuery } from './code-intelligence.js';

const root: string = workerData.root;
const host = ts.sys;
const inside = (file: string) => {
  const rel = path.relative(root, file);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
};
const relative = (file: string) => path.relative(root, file).split(path.sep).join('/');
const projectFile = (file: string) => inside(file) && !/(^|[\\/])(?:node_modules|\.git|dist|build)[\\/]/.test(relative(file));
const flatten = (d: ts.Diagnostic) => ts.flattenDiagnosticMessageText(d.messageText, ' ').slice(0, 440);
function version(file: string): string {
  const st = statSync(file, { throwIfNoEntry: false });
  return st ? [st.mtimeMs, st.ctimeMs, st.size].join('/') : '-';
}

function configFor(file: string) {
  for (let dir = path.dirname(file); inside(dir); dir = path.dirname(dir)) {
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      const config = path.join(dir, name);
      if (host.fileExists(config)) return config;
    }
    if (dir === path.dirname(dir)) break;
  }
  return '';
}

let cached: { key: string; service: ts.LanguageService; roots: Set<string>; refresh: () => void } | undefined;
function languageService(file: string) {
  const config = configFor(file);
  const revision = config + ':' + (config ? version(config) : root);
  const options: ts.CompilerOptions = { noEmit: true, allowJs: true, skipLibCheck: true };
  const roots = new Set<string>();
  if (config) {
    const raw = ts.readConfigFile(config, host.readFile);
    if (raw.error) throw new Error(flatten(raw.error));
    const parsed = ts.parseJsonConfigFileContent(raw.config, host, path.dirname(config), { noEmit: true }, config);
    Object.assign(options, parsed.options);
    for (const name of parsed.fileNames) if (projectFile(name)) roots.add(name);
  } else {
    Object.assign(options, { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.ReactJSX, checkJs: true });
    for (const name of host.readDirectory(root, ['.ts','.tsx','.mts','.cts','.js','.jsx','.mjs','.cjs'],
      ['**/node_modules/**','**/.git/**','**/dist/**','**/build/**','**/coverage/**'], ['**/*'], 16)) {
      if (projectFile(name)) roots.add(name);
    }
  }
  roots.add(file);
  if (roots.size > 8000) throw new Error('More than 8000 project files. Use a narrower tsconfig.json or grep.');
  const key = revision + JSON.stringify(options);
  if (cached?.key === key && cached.roots.size === roots.size && [...roots].every(f => cached!.roots.has(f))) {
    cached.refresh();
    return cached.service;
  }
  cached?.service.dispose();
  cached = undefined;

  const versions = new Map<string, string>();
  const serviceHost: ts.LanguageServiceHost = {
    getCompilationSettings: () => options,
    getScriptFileNames: () => [...roots],
    getScriptVersion: f => {
      let v = versions.get(f);
      if (!v) { v = version(f); versions.set(f, v); }
      return v;
    },
    getScriptSnapshot: f => {
      const v = host.readFile(f);
      return v == null ? undefined : ts.ScriptSnapshot.fromString(v);
    },
    getCurrentDirectory: () => root,
    getDefaultLibFileName: ts.getDefaultLibFilePath,
    useCaseSensitiveFileNames: () => host.useCaseSensitiveFileNames,
    readFile: host.readFile, fileExists: host.fileExists, directoryExists: host.directoryExists,
    realpath: host.realpath, readDirectory: host.readDirectory, getDirectories: host.getDirectories,
  };
  const service = ts.createLanguageService(serviceHost);
  cached = { key, roots, service, refresh: () => versions.clear() };
  return service;
}

function query(request: CodeQuery) {
  const file = path.resolve(root, request.path);
  const service = languageService(file);
  const program = service.getProgram();
  const source = program?.getSourceFile(file);
  if (!program || !source) throw new Error('No source file in language service. Check project configuration.');
  const rows: string[] = [];
  const location = (name: string, start: number) => {
    const src = program.getSourceFile(name);
    if (!src) return relative(name);
    const pos = src.getLineAndCharacterOfPosition(start);
    return relative(name) + ':' + (pos.line + 1) + ':' + (pos.character + 1);
  };
  const limit = Math.min(100, Math.max(1, Number(request.limit) || 40));
  let total = 0;
  const add = (s: string) => { if (++total <= limit) rows.push(s.slice(0, 480)); };
  if (request.action === 'diagnostics') {
    for (const d of [...service.getSyntacticDiagnostics(file), ...service.getSemanticDiagnostics(file)]) {
      add(location(file, d.start || 0) + ' TS' + d.code + ' ' + flatten(d));
    }
  } else if (request.action === 'symbols') {
    if (request.query?.trim()) {
      for (const hit of service.getNavigateToItems(request.query, limit + 1, undefined, true, true)) {
        if (projectFile(hit.fileName)) add(location(hit.fileName, hit.textSpan.start) + ' ' + hit.kind + ' ' + hit.name);
      }
    } else {
      const visit = (item: ts.NavigationTree) => {
        if (item.spans[0]) add(location(file, item.spans[0].start) + ' ' + item.kind + ' ' + item.text);
        item.childItems?.forEach(visit);
      };
      service.getNavigationTree(file).childItems?.forEach(visit);
    }
  } else {
    const line = Number(request.line) - 1, column = Number(request.column) - 1;
    const lineStarts = source.getLineStarts();
    if (!Number.isInteger(line) || !Number.isInteger(column) || line < 0 || line >= lineStarts.length
      || column < 0 || lineStarts[line] + column >= (lineStarts[line + 1] ?? source.text.length)) {
      throw new Error('Use a valid 1-based line and column on the target identifier.');
    }
    const pos = lineStarts[line] + column;
    if (request.action === 'callers' || request.action === 'callees') {
      const target = service.getDefinitionAtPosition(file,pos)?.find(d=>projectFile(d.fileName));
      const at = target?.fileName ?? file;
      const offset = target?.textSpan.start ?? pos;
      const calls = request.action === 'callers'
        ? service.provideCallHierarchyIncomingCalls(at,offset).map(c=>({node:c.from,count:c.fromSpans.length}))
        : service.provideCallHierarchyOutgoingCalls(at,offset).map(c=>({node:c.to,count:c.fromSpans.length}));
      for (const {node,count} of calls) {
        if (projectFile(node.file)) add(location(node.file,node.selectionSpan.start)+' '+node.name+' ×'+count);
      }
    } else if (request.action === 'impact') {
      const groups = new Map<string,{first:number;count:number;writes:number}>();
      for (const r of service.getReferencesAtPosition(file,pos) ?? []) {
        if (!projectFile(r.fileName)) continue;
        const entry = groups.get(r.fileName) ?? {first:r.textSpan.start,count:0,writes:0};
        entry.count++;
        if (r.isWriteAccess) entry.writes++;
        groups.set(r.fileName,entry);
      }
      for (const [name,item] of [...groups.entries()].sort((a,b)=>b[1].count-a[1].count)) {
        add(location(name,item.first)+' references='+item.count+' writes='+item.writes);
      }
    } else if (request.action === 'hover') {
      const info = service.getQuickInfoAtPosition(file, pos);
      if (info) add(location(file, info.textSpan.start) + ' ' + ts.displayPartsToString(info.displayParts)
        + ' ' + ts.displayPartsToString(info.documentation));
    } else {
      const hits = request.action === 'references' ? service.getReferencesAtPosition(file, pos)
        : request.action === 'implementations' ? service.getImplementationAtPosition(file, pos)
        : service.getDefinitionAtPosition(file, pos);
      for (const hit of hits ?? []) {
        if (!projectFile(hit.fileName)) continue;
        const src = program.getSourceFile(hit.fileName);
        const start = hit.textSpan.start;
        const snippet = src ? src.text.slice(Math.max(src.text.lastIndexOf('\n', start - 1) + 1, start - 90), start + 175).split('\n')[0].trim() : '';
        add(location(hit.fileName, start) + ' ' + snippet);
      }
    }
  }
  return { rows, total, truncated: total > rows.length, project: configFor(file) ? relative(configFor(file)) : 'inferred' };
}

parentPort!.on('message', ({ id, request }) => {
  try { parentPort!.postMessage({ id, value: query(request) }); }
  catch (err) { parentPort!.postMessage({ id, error: (err as Error).message }); }
});
