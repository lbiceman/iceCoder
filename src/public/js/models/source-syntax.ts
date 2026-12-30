import type { Parser } from '@lezer/common';
import { classHighlighter, highlightTree } from '@lezer/highlight';

type Token = { from: number; to: number; css: string };
export type Syntax = { tokens: Map<number, Token[]>; ends: Map<number, number> };

async function language(ext: string): Promise<Parser | undefined> {
  if (/^[cm]?[jt]sx?$/.test(ext)) {
    const {parser} = await import('@lezer/javascript');
    return parser.configure({ dialect: [ext.includes('ts') ? 'ts' : '', ext.endsWith('x') ? 'jsx' : ''].join(' ').trim() });
  }
  if (ext === 'py') return (await import('@lezer/python')).parser;
  if (/^html?$/.test(ext)) return (await import('@lezer/html')).parser;
  if (ext === 'css') return (await import('@lezer/css')).parser;
  if (ext === 'json') return (await import('@lezer/json')).parser;
  if (ext === 'java') return (await import('@lezer/java')).parser;
  if (/^(c|cpp|cc|cxx|h|hpp)$/.test(ext)) return (await import('@lezer/cpp')).parser;
  if (ext === 'rs') return (await import('@lezer/rust')).parser;
}

export async function sourceSyntax(file: string, lines: string[]): Promise<Syntax> {
  const tokens = new Map<number, Token[]>(), ends = new Map<number, number>();
  const text = lines.join('\n');
  if (text.length > 180000 || lines.some(line => line.length > 12000)) return {tokens, ends};
  const parser = await language(file.split('.').pop()?.toLowerCase() || '');
  if (!parser) return {tokens, ends};
  const tree = parser.parse(text);
  const starts = [0];
  for (const line of lines) starts.push(starts[starts.length - 1] + line.length + 1);
  function row(at: number) {
    let lo = 0, hi = lines.length;
    while (hi - lo > 1) {
      const mid = (hi + lo) >> 1;
      if (starts[mid] <= at) lo = mid;
      else hi = mid;
    }
    return lo;
  }
  highlightTree(tree, classHighlighter, (a, b, css) => {
    for (let n = row(a); n < lines.length && starts[n] < b; n++) {
      const from = Math.max(a - starts[n], 0), to = Math.min(b - starts[n], lines[n].length);
      if (to <= from) continue;
      const list = tokens.get(n) || [];
      list.push({from, to, css});
      tokens.set(n, list);
    }
  });
  tree.iterate({ enter(node) {
    if (!/^(?:Block|ClassBody|InterfaceBody|EnumBody|Body|BlockComment|Object|ObjectType|Array|Element|DeclarationList|FieldDeclarationList|CompoundStatement|InitializerList|DictionaryExpression|ArrayExpression)$/.test(node.name)) return;
    const first = row(node.from), last = row(node.to - 1);
    if (last > first && (ends.get(first) ?? first) < last) ends.set(first, last);
  }});
  return {tokens, ends};
}
