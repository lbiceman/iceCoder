import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { resolveMainConfigPath } from '../../config/main-config.js';

export function sandboxEnabled(configPath = resolveMainConfigPath()): boolean {
  try {
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    if (!config || Array.isArray(config) || typeof config !== 'object' ||
        ('sandboxEnabled' in config && typeof config.sandboxEnabled !== 'boolean')) throw Error();
    return config.sandboxEnabled === true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw Error('无法读取沙箱设置，已停止执行。请检查配置文件。');
  }
}

export function within(root: string, file: string): boolean {
  const rel = path.relative(root,file);
  return rel !== '..' && !rel.startsWith('..'+path.sep) && !path.isAbsolute(rel);
}

/** Resolve parents of new paths too. Reject dangling links and special devices. */
export function physicalPath(file: string): string {
  let parent = path.resolve(file);
  const missing: string[] = [];
  for (;;) {
    try {
      lstatSync(parent);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path.dirname(parent)) throw err;
      missing.unshift(path.basename(parent));
      parent = path.dirname(parent);
      continue;
    }
    return path.join(realpathSync.native(parent),...missing);
  }
}

export function windowsSandboxCache(): string {
  const local = process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local');
  return physicalPath(path.join(local, 'iceCoder', 'sandbox'));
}

export function sandboxRoot(workDir: string) {
  const root = realpathSync.native(workDir);
  if (root === path.parse(root).root || within(root,physicalPath(homedir())) ||
      within(root,physicalPath(tmpdir())) || within(root,physicalPath(resolveMainConfigPath())) ||
      (process.platform === 'win32' && (!/^[a-z]:\\/i.test(root) ||
        within(root,physicalPath(process.env.SystemRoot || 'C:\\Windows'))))) {
    throw Error('沙箱需要独立的项目目录，不能使用磁盘根目录、主目录或包含宿主配置的目录。');
  }
  if (process.platform === 'win32') {
    const cache = windowsSandboxCache();
    if (within(root, cache) || within(cache, root)) throw Error('请在沙箱运行目录之外选择工作区。');
  }
  return root;
}

export function checkFileBoundary(root: string, candidate: string) {
  if (process.platform === 'win32' && /[:]/.test(candidate.slice(path.parse(candidate).root.length))) {
    throw Error('沙箱拒绝设备路径或备用数据流。');
  }
  if (!within(root,physicalPath(candidate))) throw Error('沙箱只允许访问当前工作区内的文件。');
  if (existsSync(candidate)) {
    const stat = statSync(candidate);
    if (stat.isFile() && stat.nlink > 1) throw Error('沙箱拒绝操作多重硬链接文件。');
  }
}

/** File tools execute in the service. Apply this even with permission prompts disabled. */
export function fileSandboxError(workDir:string, ...targets:string[]): string | undefined {
  try {
    if (!sandboxEnabled()) return;
    const root = sandboxRoot(workDir);
    for (const target of targets) checkFileBoundary(root,path.resolve(workDir,target));
  } catch (err) { return '[Sandbox] '+(err as Error).message; }
}
