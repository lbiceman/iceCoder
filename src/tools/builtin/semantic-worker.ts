/**
 * Dedicated TypeScript language service. Reuse parsed source files across queries;
 * synchronous compiler APIs never run on the HTTP or Harness event loop.
 */
import ts from 'typescript';
import path from 'node:path';
import { homedir } from 'node:os';
import { realpathSync, statSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import type { CodeQuery, CodeLocation } from './code-intelligence.js';

// Node's native TypeScript worker does not rewrite relative .js imports.
const {symbolSearch}: typeof import('./symbol-search.js') =
  await import(import.meta.url.endsWith('.ts') ? './symbol-search.ts' : './symbol-search.js');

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
  for (let dir = file ? path.dirname(file) : root; inside(dir); dir = path.dirname(dir)) {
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
    if (!path.relative(homedir(), root) || root === path.parse(root).root) {
      throw new Error('Open a project directory or use grep instead of scanning the whole home directory or drive.');
    }
    Object.assign(options, { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.ReactJSX, checkJs: true });
    for (const name of host.readDirectory(root, ['.ts','.tsx','.mts','.cts','.js','.jsx','.mjs','.cjs'],
      ['**/node_modules/**','**/.git/**','**/dist/**','**/build/**','**/coverage/**'], ['**/*'], 16)) {
      if (projectFile(name)) roots.add(name);
    }
  }
  if (file) roots.add(file);
  if (roots.size > 8000) throw new Error('More than 8000 project files. Use a narrower tsconfig.json or grep.');
  const key = revision + JSON.stringify(options);
  if (cached?.key === key && cached.roots.size === roots.size && [...roots].every(f => cached!.roots.has(f))) {
    cached.refresh();
    return cached.service;
  }
  cached?.service.dispose();
  cached = undefined;

  const versions = new Map<string, string>();
  let revisionNumber = 0;
  const serviceHost: ts.LanguageServiceHost = {
    // A query can call several compiler APIs. Recheck files only between requests.
    getProjectVersion: () => String(revisionNumber),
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
  cached = { key, roots, service, refresh: () => { versions.clear(); revisionNumber++; } };
  return service;
}

// NavigateTo spans cover whole declarations (including decorators and "export").
// Resolve the actual name so every returned coordinate can be queried directly.
function symbolStart(source: ts.SourceFile, hit: ts.NavigateToItem) {
  const { start, length } = hit.textSpan;
  function visit(node: ts.Node): number | undefined {
    if (node.pos > start || node.end < start + length) return;
    if (node.end === start + length && node.getStart(source) === start) {
      const name = ts.getNameOfDeclaration(node as ts.Declaration);
      if (name) return name.getStart(source);
    }
    return ts.forEachChild(node, visit);
  }
  return visit(source) ?? start;
}

function query(request: CodeQuery) {
  let file = request.path ? path.resolve(root, request.path) : '';
  const service = languageService(file);
  const program = service.getProgram();
  if (!program || (file && !program.getSourceFile(file))) throw new Error('No source file in language service. Check project configuration.');
  const allowed = new Map<string, boolean>();
  const visible = (name: string) => {
    if (!allowed.has(name)) {
      try { allowed.set(name, projectFile(name) && projectFile(realpathSync.native(name))); }
      catch { allowed.set(name, false); }
    }
    return allowed.get(name);
  };
  const rows: string[] = [];
  const locations: CodeLocation[] = [];
  const term = request.query?.trim();
  const limit = Math.min(100, Math.max(1, Number(request.limit) || 40));
  function findSymbols(name: string, exact: boolean) {
    // TypeScript's fuzzy matcher may discard qualified names even when the
    // returned item has the exact container. Match that field ourselves.
    const {container,member,score} = symbolSearch(name);
    const hits = service.getNavigateToItems(member, undefined, exact && file ? file : undefined, true, true)
      .filter(hit => (!container || hit.containerName === container) && (!exact || hit.name === member));
    if (exact) return hits;
    return hits.map(hit => ({hit, rank:score(hit.name,!!file && path.relative(file,hit.fileName)==='')}))
      .sort((a,b)=>b.rank-a.rank).map(row=>row.hit);
  }
  const location = (name: string, start: number, label?: string, primary = true) => {
    const src = program.getSourceFile(name);
    if (!src) return relative(name);
    const pos = src.getLineAndCharacterOfPosition(start);
    if (primary && rows.length < limit) {
      locations.push({ path: relative(name), line: pos.line + 1, column: pos.character + 1, label: label?.slice(0, 140) });
    }
    return relative(name) + ':' + (pos.line + 1) + ':' + (pos.character + 1);
  };
  const describe = (hit: ts.NavigateToItem) => {
    const pos = symbolStart(program.getSourceFile(hit.fileName)!, hit);
    const name = hit.containerName ? hit.containerName + '.' + hit.name : hit.name;
    return location(hit.fileName, pos) + ' ' + hit.kind + ' ' + name;
  };
  let total = 0;
  const add = (s: string) => { if (++total <= limit) rows.push(s.slice(0, 480)); };
  if (request.action === 'diagnostics') {
    for (const d of [...service.getSyntacticDiagnostics(file), ...service.getSemanticDiagnostics(file)]) {
      add(location(file, d.start || 0) + ' TS' + d.code + ' ' + flatten(d));
    }
  } else if (request.action === 'symbols') {
    if (term) {
      for (const hit of findSymbols(term, false)) {
        if (!visible(hit.fileName)) continue;
        add(describe(hit));
        if (total > limit) break;
      }
    } else {
      const visit = (item: ts.NavigationTree) => {
        if (item.spans[0]) add(location(file, item.nameSpan?.start ?? item.spans[0].start) + ' ' + item.kind + ' ' + item.text);
        item.childItems?.forEach(visit);
      };
      service.getNavigationTree(file).childItems?.forEach(visit);
    }
  } else {
    let pos: number;
    if (term && request.line == null && request.column == null) {
      const matches = findSymbols(term, true).filter(hit => visible(hit.fileName));
      if (!matches.length) throw new Error('No exact declaration here. Try symbols with query, or grep and use path + line/column.');
      if (matches.length > 1) {
        throw new Error('Ambiguous symbol. Specify a declaration path or line/column:\n' + matches.slice(0, 6).map(describe).join('\n'));
      }
      file = matches[0].fileName;
      pos = symbolStart(program.getSourceFile(file)!, matches[0]);
    } else {
      const source = program.getSourceFile(file)!;
      const line = Number(request.line) - 1, column = Number(request.column) - 1;
      const lineStarts = source.getLineStarts();
      if (!Number.isInteger(line) || !Number.isInteger(column) || line < 0 || line >= lineStarts.length
        || column < 0 || lineStarts[line] + column >= (lineStarts[line + 1] ?? source.text.length)) {
        throw new Error('Use a valid 1-based line and column on the target identifier.');
      }
      pos = lineStarts[line] + column;
    }
    if (request.action === 'callers' || request.action === 'callees') {
      const target = service.getDefinitionAtPosition(file,pos)?.find(d=>visible(d.fileName));
      const at = target?.fileName ?? file;
      const offset = target?.textSpan.start ?? pos;
      const calls = request.action === 'callers'
        ? service.provideCallHierarchyIncomingCalls(at,offset).map(c=>({node:c.from,site:c.from.file,spans:c.fromSpans}))
        : service.provideCallHierarchyOutgoingCalls(at,offset).map(c=>({node:c.to,site:at,spans:c.fromSpans}));
      for (const {node,site,spans} of calls) {
        if (!visible(node.file)) continue;
        const where = spans.length ? ' @ ' + location(site, spans[0].start, undefined, false) : '';
        add(location(node.file,node.selectionSpan.start,node.name)+' '+node.name+' ×'+spans.length+where);
      }
    } else if (request.action === 'impact') {
      const groups = new Map<string,{first:number;count:number;writes:number}>();
      for (const r of service.getReferencesAtPosition(file,pos) ?? []) {
        if (!visible(r.fileName)) continue;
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
        if (!visible(hit.fileName)) continue;
        const src = program.getSourceFile(hit.fileName);
        const start = hit.textSpan.start;
        const snippet = src ? src.text.slice(Math.max(src.text.lastIndexOf('\n', start - 1) + 1, start - 90), start + 175).split('\n')[0].trim() : '';
        add(location(hit.fileName, start, snippet) + ' ' + snippet);
      }
    }
  }
  return { rows, locations, total, truncated: total > rows.length, project: configFor(file) ? relative(configFor(file)) : 'inferred' };
}

parentPort!.on('message', ({ id, request }) => {
  try { parentPort!.postMessage({ id, value: query(request) }); }
  catch (err) { parentPort!.postMessage({ id, error: (err as Error).message }); }
});
