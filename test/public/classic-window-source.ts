import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 把 TS ESM + window 垫片还原成可被 Playwright addScriptTag / vm 执行的经典脚本。
 * 页面从 i18n.ts 引入文案时，这里把语言模块内联进去，测试里默认仍是中文。
 */

const I18N_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../src/public/js/i18n.ts');
const I18N_IMPORT_RE = /^import\s*\{([^}]+)\}\s*from\s*['"](?:\.\.\/)*\.\/i18n(?:\.ts)?['"];?\r?\n/m;

function stripModuleSyntax(src: string): string {
  return src
    .replace(/^\/\/ @ts-nocheck\r?\n/, '')
    .replace(/^export const /gm, 'var ')
    .replace(/^export async function /gm, 'async function ')
    .replace(/^export function\b/gm, 'function')
    .replace(/^export \{[\s\S]*?\};?\s*/gm, '');
}

let i18nBody: string | null = null;

function i18nBundleBody(): string {
  if (!i18nBody) i18nBody = stripModuleSyntax(readFileSync(I18N_PATH, 'utf-8'));
  return i18nBody;
}

function i18nPrelude(names: string[]): string {
  const assigns = names.map((name) => `var ${name} = __iceI18n.${name};`).join('\n');
  return `var __iceI18n = (typeof window !== 'undefined' && window.__iceI18nBundle) || (function () {
  var bundle = (function () {
${i18nBundleBody()}
    return { t: t, getLocale: getLocale, setLocale: setLocale, intlLocale: intlLocale };
  })();
  if (typeof window !== 'undefined') window.__iceI18nBundle = bundle;
  return bundle;
})();
${assigns}
`;
}

// 旧版页面测试直接向 VM / Playwright 注入经典脚本。只编译被引用的独立 TS 模块，
// 各模块保留自己的作用域，共享页面的 i18n 实例，避免在测试里重写业务逻辑。
const moduleCache = new Map<string, string>();
const moduleImport = /^import\s*\{([^}]+)\}\s*from\s*['"]\.\/(models|views)\/([\w-]+)\.ts['"];?\r?$/gm;

function compileModule(source: string): string {
  const ts = createRequire(import.meta.url)('typescript') as typeof import('typescript');
  return ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
}

function inlineModule(_: string, bindings: string, dir: string, name: string): string {
  const file = path.join(path.dirname(I18N_PATH), dir, name + '.ts');
  let body = moduleCache.get(file);
  if (body == null) {
    const js = compileModule(readFileSync(file, 'utf-8'));
    body = stripModuleSyntax(js.replace(/^import\s*\{([^}]+)\}\s*from\s*['"]\.\.\/i18n\.ts['"];?\r?$/m,
      'const {$1} = __iceI18n;')).replace(/^import\s*\{([^}]+)\}\s*from\s*['"]\.\.\/(models|views)\/([\w-]+)\.ts['"];?\r?$/gm, inlineModule);
    moduleCache.set(file, body);
  }
  return `var {${bindings}} = (function () {\n${body}\nreturn {${bindings}};\n})();`;
}

export function classicWindowSource(src: string): string {
  const match = src.match(I18N_IMPORT_RE);
  let body = src;
  const names: string[] = [];
  if (match) {
    match[1].split(',').forEach((part) => {
      const name = part.trim();
      if (name) names.push(name);
    });
    body = body.replace(I18N_IMPORT_RE, '');
  }
  // 引用视图或模型的入口本身也可能有泛型，须在注入浏览器前一起编译。
  if (body.search(moduleImport) !== -1) body = compileModule(body);
  const out = stripModuleSyntax(body).replace(moduleImport, inlineModule);
  if (!names.length) return out;
  return i18nPrelude(names) + out;
}

export function readClassicWindowSource(filePath: string): string {
  return classicWindowSource(readFileSync(filePath, 'utf-8'));
}
